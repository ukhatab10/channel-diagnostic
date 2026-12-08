// Channel Diagnostic — Cloudflare Worker
// Holds the YouTube Data API v3 key as a secret (env.YOUTUBE_API_KEY). Never put the key in the page.
// Routes: GET /audit?c=<channel link|@handle|UC id|video link>
//         GET /topic?q=<query>   (opt-in, OFF unless env.TOPIC_ENABLED = "1"; costs 100 units per query)
//         GET /thumb?id=<videoId> (thumbnail proxy so the share canvas is not CORS-tainted)
// Free stack: Workers free tier + Cache API (6h audit cache). No KV needed for launch.
// Quota: base audit 5-6 units. Topic check off by default (plan section 3).

const API = "https://www.googleapis.com/youtube/v3";
const CHECKS = [
  { id: "title",     name: "Title clarity",        weight: 14 },
  { id: "thumbnail", name: "Thumbnail readability", weight: 14 },
  { id: "upload",    name: "Upload rhythm",         weight: 10 },
  { id: "topic",     name: "Topic opportunity",     weight: 12 },
  { id: "length",    name: "Length fit",            weight: 6 },
  { id: "hook",      name: "First 30 seconds",      weight: 10 },
  { id: "niche",     name: "Niche clarity",         weight: 12 },
  { id: "reactions", name: "Reactions per 1,000 views", weight: 4 },
  { id: "outlier",   name: "Outlier strength",      weight: 18 },
];
const STOP = new Set("the a an and or of to in on for with how why what is are you your my i this that it at from by as be do does can will just not no".split(" "));

// ---------- pure helpers (unit-tested in test-worker.mjs) ----------
export function median(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b), m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
export function parseDuration(iso) { // ISO8601 PT#H#M#S -> seconds
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso || "");
  return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0;
}
// Returns {kind:'id'|'handle'|'video'|'legacy'|'unknown', value}
export function parseChannelInput(raw) {
  const s = String(raw || "").trim();
  if (!s) return { kind: "unknown", value: "" };
  if (/^UC[\w-]{22}$/.test(s)) return { kind: "id", value: s };
  if (/^@[\w.\-]{3,30}$/.test(s)) return { kind: "handle", value: s };
  let u; try { u = new URL(s.startsWith("http") ? s : "https://" + s); } catch { return { kind: "unknown", value: s }; }
  const path = u.pathname;
  let m = /\/channel\/(UC[\w-]{22})/.exec(path); if (m) return { kind: "id", value: m[1] };
  m = /\/(@[\w.\-]{3,30})/.exec(path); if (m) return { kind: "handle", value: m[1] };
  if (/^\/(c|user)\//.test(path)) return { kind: "legacy", value: s };
  const v = u.searchParams.get("v") || (/youtu\.be$/.test(u.hostname) ? path.slice(1) : null) ||
            (/\/shorts\/([\w-]{11})/.exec(path) || [])[1];
  if (v && /^[\w-]{11}$/.test(v)) return { kind: "video", value: v };
  return { kind: "unknown", value: s };
}
// Signal Score: weighted mean over measured checks only. checks: [{weight, score|null, confidence}]
export function signalScore(checks) {
  const measured = checks.filter(c => c.score != null);
  const w = measured.reduce((a, c) => a + c.weight, 0);
  if (!w) return { score: null, confidence: 0, measuredCount: 0, measuredWeight: 0 };
  const score = Math.round(measured.reduce((a, c) => a + c.score * c.weight, 0) / w);
  const confidence = Math.round(measured.reduce((a, c) => a + c.weight * (c.confidence ?? 0.8), 0));
  return { score, confidence, measuredCount: measured.length, measuredWeight: w };
}
export function band(score) {
  return score >= 85 ? "Strong" : score >= 70 ? "Solid" : score >= 50 ? "Needs work" : score >= 30 ? "Weak" : "Critical";
}
const clamp = (n, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, Math.round(n)));
const avg = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
function tokens(title) {
  return (title.toLowerCase().match(/[a-z0-9]+/g) || []).filter(t => t.length > 2 && !STOP.has(t));
}

// ---------- metrics over baseline videos ----------
// video: {id,title,views,likes,comments,durationSec,publishedAt,thumb,hasMaxres}
export function analyze(channel, allVideos, now = Date.now()) {
  const DAY = 864e5;
  const longForm = allVideos.filter(v => v.durationSec > 180);
  const shortsExcluded = allVideos.length - longForm.length;
  const mature = longForm.filter(v => now - Date.parse(v.publishedAt) >= 14 * DAY);
  const baseline = mature.slice(0, 30); // newest first from API
  const mode = baseline.length < 6 ? "starter" : baseline.length < 12 ? "early" : "full";
  const med = Math.max(10, median(baseline.map(v => v.views)));
  const withOut = baseline.map(v => ({ ...v, outlier: +(v.views / med).toFixed(2) }));
  const sorted = [...withOut].sort((a, b) => b.outlier - a.outlier);
  const best = sorted.slice(0, 5), worst = sorted.slice(-5).reverse();
  const recent6 = withOut.slice(0, 6);
  const sampleConf = Math.min(1, baseline.length / 30);

  // C1 title
  const titleScore = baseline.length ? clamp(avg(baseline.map(v => {
    const len = v.title.length;
    let s = len >= 25 && len <= 60 ? 85 : len < 25 ? 60 : len <= 75 ? 65 : 40;
    if (/\d/.test(v.title)) s += 8;
    const caps = (v.title.match(/[A-Z]/g) || []).length / Math.max(1, (v.title.match(/[A-Za-z]/g) || []).length);
    if (caps > 0.5) s -= 20;
    if ((v.title.match(/[!?]/g) || []).length > 2) s -= 10;
    return clamp(s);
  }))) : null;
  // C2 thumbnail proxy: custom high-res thumb present + title words not repeated wholesale
  const thumbScore = baseline.length ? clamp(avg(baseline.map(v => {
    let s = v.hasMaxres ? 75 : 45;
    const tw = tokens(v.title).length;
    if (tw >= 3 && tw <= 8) s += 10; if (tw > 12) s -= 10;
    return clamp(s);
  }))) : null;
  // C3 upload rhythm (all long-form, last 84 days)
  const dates = longForm.map(v => Date.parse(v.publishedAt)).sort((a, b) => a - b);
  let longestGap = 0;
  for (let i = 1; i < dates.length; i++) longestGap = Math.max(longestGap, Math.round((dates[i] - dates[i - 1]) / DAY));
  const daysSinceLast = dates.length ? Math.round((now - dates[dates.length - 1]) / DAY) : null;
  const last84 = dates.filter(d => now - d <= 84 * DAY);
  const perWeek = last84.length / 12;
  const uploadScore = dates.length > 2 ? clamp(
    (perWeek >= 1 ? 80 : perWeek >= 0.5 ? 60 : 35) - Math.min(35, Math.max(0, longestGap - 14)) -
    (daysSinceLast > 45 ? 30 : daysSinceLast > 21 ? 15 : 0)) : null;
  // C5 length fit: durations of best vs rest consistency
  const bestDur = median(best.map(v => v.durationSec)), allDur = median(baseline.map(v => v.durationSec));
  const lengthScore = baseline.length >= 6 && allDur ? clamp(90 - Math.min(60, Math.abs(bestDur - allDur) / allDur * 100)) : null;
  // C7 niche: top token concentration
  const freq = {};
  baseline.forEach(v => new Set(tokens(v.title)).forEach(t => freq[t] = (freq[t] || 0) + 1));
  const topTokens = Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 8)
    .map(([word, count]) => ({ word, count }));
  const concentration = baseline.length && topTokens.length ? topTokens[0].count / baseline.length : 0;
  const nicheScore = baseline.length >= 6 ? clamp(concentration >= 0.5 ? 85 : concentration >= 0.35 ? 70 : concentration >= 0.2 ? 55 : 38) : null;
  const repetitive = baseline.length >= 6 && concentration >= 0.8;
  // C8 reactions per 1,000 views (not CTR)
  const react = baseline.filter(v => v.likes != null && v.views > 0)
    .map(v => ((v.likes + (v.comments || 0)) / v.views) * 1000);
  const reactAvg = react.length ? avg(react) : null;
  const reactScore = reactAvg == null ? null : clamp(reactAvg >= 60 ? 85 : reactAvg >= 40 ? 70 : reactAvg >= 25 ? 55 : reactAvg >= 12 ? 42 : 28);
  // C9 outlier strength
  const share12 = baseline.length ? withOut.filter(v => v.outlier >= 1.2).length / baseline.length : 0;
  const recentAvg = avg(recent6.map(v => v.outlier));
  const outlierScore = baseline.length >= 6 ? clamp(share12 * 130 + Math.min(30, recentAvg * 18)) : null;

  const conf = base => +(base * (0.55 + 0.45 * sampleConf)).toFixed(2);
  const raw = {
    title:     [titleScore, conf(0.85), "Interpretation", `Average title length ${Math.round(avg(baseline.map(v => v.title.length)))} characters across ${baseline.length} videos.`],
    thumbnail: [thumbScore, conf(0.6), "Interpretation", `${baseline.filter(v => v.hasMaxres).length} of ${baseline.length} videos have a high-resolution custom thumbnail. Readability at small size is estimated, not measured directly.`],
    upload:    [uploadScore, conf(0.9), "Verified", `${last84.length} long-form uploads in 12 weeks. Longest gap ${longestGap} days. Last upload ${daysSinceLast} days ago.`],
    topic:     [null, 0, "Unknown", "Topic check is opt-in and off for this audit. It costs extra API quota."],
    length:    [lengthScore, conf(0.65), "Interpretation", `Best videos run about ${Math.round(bestDur / 60)} min. Typical video runs about ${Math.round(allDur / 60)} min.`],
    hook:      [null, 0, "Unknown", "The first 30 seconds cannot be measured from public data. It needs retention data from the channel owner."],
    niche:     [nicheScore, conf(0.7), "Interpretation", topTokens.length ? `Most repeated title word: "${topTokens[0].word}" in ${topTokens[0].count} of ${baseline.length} titles.${repetitive ? " Titles look repetitive; viewers may read them as the same video." : ""}` : "Not enough titles to read a niche."],
    reactions: [reactScore, conf(0.8), "Verified", reactAvg == null ? "Likes are hidden, so reactions cannot be measured." : `${reactAvg.toFixed(1)} reactions per 1,000 views (likes plus comments). This is not CTR and not satisfaction.`],
    outlier:   [outlierScore, conf(0.9), "Verified", `${withOut.filter(v => v.outlier >= 1.2).length} of ${baseline.length} videos reached at least 1.2x the median. Last 6 averaged ${recentAvg.toFixed(1)}x.`],
  };
  const checks = CHECKS.map(c => {
    const [score, confidence, tag, evidence] = raw[c.id];
    return { ...c, score: mode === "full" ? score : score, measured: score != null, confidence, tag, evidence };
  });
  const scored = mode === "full" ? signalScore(checks) : { score: null, confidence: 0, measuredCount: checks.filter(c => c.measured).length, measuredWeight: 0 };

  // fix-first engine
  const byId = Object.fromEntries(checks.map(c => [c.id, c]));
  const candidates = [];
  const push = (key, title, checkIds, control, ease, urgency, action, evidence) => {
    const cs = checkIds.map(id => byId[id]).filter(c => c.measured);
    if (!cs.length) return;
    const gap = avg(cs.map(c => 100 - c.score)) / 100;
    const weight = cs.reduce((a, c) => a + c.weight, 0);
    const confidence = Math.round(avg(cs.map(c => c.confidence)) * 100);
    candidates.push({ key, title, evidence, action, confidence,
      priority: +(gap * weight * (confidence / 100) * control * ease * urgency).toFixed(2),
      tag: cs[0].tag, success: "Success: median outlier of your next 3 videos at or above 1.2x." });
  };
  if (daysSinceLast != null && daysSinceLast > 45)
    candidates.push({ key: "restart", title: "Restart with one video this week", confidence: 90, priority: 999,
      tag: "Verified", evidence: `Last long-form upload was ${daysSinceLast} days ago.`,
      action: "Post one video on your strongest past topic. Do not change anything else yet.",
      success: "Success: median outlier of your next 3 videos at or above 1.2x." });
  push("repackage", `Repackage your last ${Math.min(6, baseline.length)} videos`, ["title", "thumbnail"], 1, 0.9, 1,
    "New title and thumbnail for each: one clear promise, few large words, no repeat of the title text on the thumbnail.",
    `Best 5 videos: ${avg(best.map(v => v.outlier)).toFixed(1)}x median. Last ${recent6.length} videos: ${recentAvg.toFixed(1)}x median.`);
  push("rhythm", "Close the upload gaps", ["upload"], 0.9, 0.6, 0.9,
    "Pick a cadence you can hold for 12 weeks and batch-film one spare video.",
    `Longest gap ${longestGap} days. ${last84.length} uploads in the last 12 weeks.`);
  push("niche", "Make the niche readable in 3 seconds", ["niche"], 0.8, 0.7, 0.7,
    "One audience, one promise, repeated in titles until a stranger can name your niche from 3 titles.",
    byId.niche.evidence);
  push("length", "Match the length of your best videos", ["length"], 0.9, 0.8, 0.6,
    `Aim near ${Math.round(bestDur / 60)} minutes, the length your best videos already use.`,
    byId.length.evidence);
  push("outlier", "Repeat your best video's topic, new angle", ["outlier"], 0.7, 0.7, 0.8,
    best.length ? `Your best video reached ${best[0].outlier}x median. Make a follow-up on the same topic with a new angle.` : "",
    byId.outlier.evidence);
  candidates.sort((a, b) => b.priority - a.priority);
  const fixes = candidates.slice(0, 3).map((f, i) => ({
    ...f, label: f.confidence < 50 ? "Test this" : i === 0 ? "Fix first" : "Next",
    why: ["Measured from public data listed in the checks below.", "One change at a time, so the next 3 videos tell you if it worked."],
    changeMind: "If the next 3 videos stay under 1.2x median, this was not the limiting factor. Re-audit and take the next fix.",
  }));
  const solid = checks.filter(c => c.measured && c.score >= 75).map(c => c.name);
  const notYet = candidates.slice(3).map(c => c.title);

  // rhythm grid: 84 days oldest->newest
  const uploadDays = new Set(dates.map(d => Math.floor((now - d) / DAY)));
  const rhythm = Array.from({ length: 84 }, (_, i) => uploadDays.has(83 - i) ? 1 : 0);
  const diffs = best.length && worst.length ? [
    `Best titles average ${Math.round(avg(best.map(v => v.title.length)))} characters. Worst average ${Math.round(avg(worst.map(v => v.title.length)))}.`,
    `Best videos average ${Math.round(avg(best.map(v => v.views))).toLocaleString("en-US")} views. Worst average ${Math.round(avg(worst.map(v => v.views))).toLocaleString("en-US")}.`,
    `Best videos run about ${Math.round(avg(best.map(v => v.durationSec)) / 60)} min. Worst run about ${Math.round(avg(worst.map(v => v.durationSec)) / 60)} min.`,
  ] : [];

  return {
    channel, mode, auditedAt: new Date(now).toISOString(),
    sampleSize: baseline.length, shortsExcluded, medianViews: med,
    score: scored.score, band: scored.score == null ? null : band(scored.score),
    confidence: scored.confidence, measuredCount: scored.measuredCount,
    checks, fixes, notYet, solid, diffs, topTokens, repetitive,
    rhythm, longestGap, daysSinceLast, uploads12w: last84.length,
    videos: [...withOut].reverse().map(v => ({ id: v.id, title: v.title, views: v.views, outlier: v.outlier, publishedAt: v.publishedAt, thumb: v.thumb })),
    best: best.map(v => ({ id: v.id, title: v.title, views: v.views, outlier: v.outlier, thumb: v.thumb })),
    worst: worst.map(v => ({ id: v.id, title: v.title, views: v.views, outlier: v.outlier, thumb: v.thumb })),
    next3: fixes.map((f, i) => ({ n: i + 1, title: f.title, action: f.action })),
    unknown: ["CTR (thumbnail click-through rate)", "Retention and average view duration", "Traffic sources", "Impressions", "Subscriber conversion per video", "First-30-seconds hook strength"],
  };
}

// ---------- YouTube API ----------
async function yt(env, path, params) {
  const url = new URL(API + path);
  Object.entries({ ...params, key: env.YOUTUBE_API_KEY }).forEach(([k, v]) => url.searchParams.set(k, v));
  const r = await fetch(url);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data?.error?.message || `YouTube API ${r.status}`);
  return data;
}
async function audit(env, input) {
  const parsed = parseChannelInput(input);
  if (parsed.kind === "legacy") return { error: "Paste your @handle or any video link from the channel. Old /c/ links cannot be resolved on the free quota." };
  if (parsed.kind === "unknown") return { error: "That does not look like a channel link, @handle, channel ID, or video link." };
  let units = 0, channelId = parsed.kind === "id" ? parsed.value : null;
  if (parsed.kind === "handle") {
    const d = await yt(env, "/channels", { part: "id", forHandle: parsed.value }); units += 1;
    channelId = d.items?.[0]?.id;
    if (!channelId) return { error: `No channel found for handle ${parsed.value}.` };
  }
  if (parsed.kind === "video") {
    const d = await yt(env, "/videos", { part: "snippet", id: parsed.value }); units += 1;
    channelId = d.items?.[0]?.snippet?.channelId;
    if (!channelId) return { error: "That video was not found, or it is private." };
  }
  const ch = await yt(env, "/channels", { part: "snippet,statistics,contentDetails", id: channelId }); units += 1;
  const item = ch.items?.[0];
  if (!item) return { error: "Channel not found." };
  const uploads = item.contentDetails.relatedPlaylists.uploads;
  const ids = []; let pageToken = "";
  for (let p = 0; p < 2; p++) {
    const d = await yt(env, "/playlistItems", { part: "contentDetails", playlistId: uploads, maxResults: 50, ...(pageToken && { pageToken }) });
    units += 1;
    ids.push(...(d.items || []).map(i => i.contentDetails.videoId));
    pageToken = d.nextPageToken; if (!pageToken) break;
  }
  const videos = [];
  for (let i = 0; i < ids.length; i += 50) {
    const d = await yt(env, "/videos", { part: "snippet,statistics,contentDetails", id: ids.slice(i, i + 50).join(","), maxResults: 50 });
    units += 1;
    for (const v of d.items || []) videos.push({
      id: v.id, title: v.snippet.title, publishedAt: v.snippet.publishedAt,
      views: +(v.statistics.viewCount || 0),
      likes: v.statistics.likeCount == null ? null : +v.statistics.likeCount,
      comments: v.statistics.commentCount == null ? null : +v.statistics.commentCount,
      durationSec: parseDuration(v.contentDetails.duration),
      thumb: v.snippet.thumbnails?.medium?.url || `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`,
      hasMaxres: !!v.snippet.thumbnails?.maxres,
    });
  }
  videos.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
  const channel = {
    id: channelId, name: item.snippet.title,
    handle: item.snippet.customUrl || "",
    avatar: item.snippet.thumbnails?.medium?.url || "",
    subscribers: item.statistics.hiddenSubscriberCount ? null : +(item.statistics.subscriberCount || 0),
    videoCount: +(item.statistics.videoCount || 0),
    totalViews: item.statistics.viewCount == null ? null : +(item.statistics.viewCount || 0),
  };
  return { ...analyze(channel, videos), unitsUsed: units };
}

// ---------- HTTP ----------
const hits = new Map(); // best-effort per-isolate rate limit: 3 audits/IP/day (plan 3.2)
function rateLimited(ip) {
  const day = new Date().toISOString().slice(0, 10), key = ip + day;
  const n = (hits.get(key) || 0) + 1; hits.set(key, n);
  return n > 30; // generous ceiling; tighten to 3 when traffic is real (see README)
}
export default {
  async fetch(req, env, ctx) {
    const origin = env.ALLOWED_ORIGIN || "https://ukhatab10.github.io";
    const cors = { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "GET,OPTIONS" };
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    const url = new URL(req.url);
    const json = (obj, status = 200, extra = {}) =>
      new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...cors, ...extra } });
    try {
      if (url.pathname === "/thumb") {
        const id = url.searchParams.get("id") || "";
        if (!/^[\w-]{11}$/.test(id)) return json({ error: "Bad video id." }, 400);
        const img = await fetch(`https://i.ytimg.com/vi/${id}/mqdefault.jpg`);
        return new Response(img.body, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400", ...cors } });
      }
      if (url.pathname === "/topic") {
        if (env.TOPIC_ENABLED !== "1") return json({ error: "Topic check is off. It costs 100 quota units per query and is opt-in only." }, 403);
        const q = (url.searchParams.get("q") || "").slice(0, 80);
        if (!q) return json({ error: "Missing q." }, 400);
        const d = await yt(env, "/search", { part: "snippet", type: "video", q, maxResults: 10, order: "viewCount" });
        return json({ query: q, unitsUsed: 100, results: (d.items || []).map(i => ({ title: i.snippet.title, channel: i.snippet.channelTitle })) });
      }
      if (url.pathname !== "/audit") return json({ error: "Use /audit?c=<channel link>" }, 404);
      if (!env.YOUTUBE_API_KEY) return json({ error: "Worker is not configured: YOUTUBE_API_KEY secret is missing." }, 500);
      const c = url.searchParams.get("c") || "";
      const cache = caches.default;
      const cacheKey = new Request(url.origin + "/audit?c=" + encodeURIComponent(c.trim().toLowerCase()));
      const hit = await cache.match(cacheKey);
      if (hit) { const body = await hit.json(); return json({ ...body, cached: true, unitsUsed: 0 }); }
      if (rateLimited(req.headers.get("CF-Connecting-IP") || "unknown"))
        return json({ error: "Daily audit limit reached for this connection. Try again tomorrow." }, 429);
      const result = await audit(env, c);
      if (result.error) return json(result, 400);
      ctx.waitUntil(cache.put(cacheKey, new Response(JSON.stringify(result),
        { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=21600" } })));
      return json(result);
    } catch (e) {
      const quota = /quota/i.test(e.message);
      return json({ error: quota
        ? "Today's free data quota is used up. Full audits return at 00:00 Pacific."
        : "Audit failed: " + e.message }, quota ? 503 : 500);
    }
  },
};
