"use strict";

/* Channel Diagnostic service worker.
   Static shell (index, manifest, icons) is cached for install/offline.
   Audit API responses are NEVER cached: the worker API is network-only,
   so every audit always shows fresh measured data. */

const CACHE = "channel-diagnostic-v1";
const SHELL = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./icon-192.png",
  "./icon-512.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

function isAuditApi(url) {
  /* The diagnostic worker (…workers.dev) and its routes: /audit, /topic, /thumb. */
  return url.hostname.endsWith(".workers.dev") ||
    url.pathname.endsWith("/audit") ||
    url.pathname.endsWith("/topic") ||
    url.pathname.endsWith("/thumb");
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);

  /* Audit API: network-first and never cached. */
  if (isAuditApi(url)) {
    event.respondWith(fetch(request));
    return;
  }

  /* Only handle our own origin; let everything else go to the network. */
  if (url.origin !== self.location.origin) return;

  /* Page loads: network-first so updates land immediately,
     cached shell as the offline fallback. */
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put("./index.html", copy));
          return response;
        })
        .catch(() => caches.match("./index.html"))
    );
    return;
  }

  /* Static assets (manifest, icons): cache-first, then network + cache. */
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy));
        }
        return response;
      });
    })
  );
});
