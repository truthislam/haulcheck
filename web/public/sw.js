// Haulcheck offline-first shell Service Worker
const CACHE = "hc-driver-shell-v2";
const BASE = new URL("./", self.location).pathname;
const PRECACHE = [BASE, `${BASE}index.html`, `${BASE}manifest.webmanifest`, `${BASE}icon.svg`];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(PRECACHE).catch(() => undefined)).then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(BASE)) return;
  if (/^\/(rest|auth|storage|functions)\/v1\//.test(url.pathname) || url.pathname.startsWith("/@vite") || url.pathname.startsWith("/src/")) {
    return;
  }

  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(`${BASE}index.html`, copy)).catch(() => undefined);
        return res;
      }).catch(() => caches.match(`${BASE}index.html`)),
    );
    return;
  }

  if (url.pathname.startsWith(`${BASE}assets/`) || PRECACHE.includes(url.pathname)) {
    event.respondWith(
      fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => undefined);
        }
        return res;
      }).catch(() => caches.match(req)),
    );
  }
});
