const CACHE_NAME = "tracker-hub-static-v43";
const APP_SHELL = [
  "./index.html",
  "./style.css",
  "./app.js",
  "./manifest.json",
  "./icon.svg",
  "./database.json",
  "./server_ports_catalog.json",
].map((path) => new URL(path, self.registration.scope).href);

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key.startsWith("tracker-hub-") && key !== CACHE_NAME)
          .map((key) => caches.delete(key)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  const scopeUrl = new URL(self.registration.scope);
  if (!url.pathname.startsWith(scopeUrl.pathname)) return;
  if (request.cache === "no-store") {
    event.respondWith(
      fetch(request).then(async (response) => {
        if (response.ok) {
          const cache = await caches.open(CACHE_NAME);
          await cache.put(request, response.clone());
        }
        return response;
      }).catch(async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        throw new Error("Ресурс недоступен без подключения к сети.");
      }),
    );
    return;
  }
  if (request.mode === "navigate") {
    const indexUrl = new URL("./index.html", self.registration.scope).href;
    event.respondWith(fetch(request).catch(() => caches.match(indexUrl)));
    return;
  }
  // Скрипты и стили грузим сначала из сети: иначе старый app.js из кэша
  // надолго оставляет пользователя на старом адресе прокси (:443 вместо :8444).
  const isCodeAsset = /\.(?:js|css|html|json)(?:$|\?)/i.test(url.pathname);
  if (isCodeAsset) {
    event.respondWith(
      fetch(request).then(async (response) => {
        if (response.ok) {
          const cache = await caches.open(CACHE_NAME);
          await cache.put(request, response.clone());
        }
        return response;
      }).catch(async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        throw new Error("Ресурс недоступен без подключения к сети.");
      }),
    );
    return;
  }
  event.respondWith(caches.match(request).then((cached) => cached || fetch(request)));
});
