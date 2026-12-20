// MKfresh – service worker pro instalovatelnou aplikaci (PWA).
// Jednoduchá strategie: statické soubory webu se ukládají do cache
// (cache-first), navigace jde přednostně na síť a při výpadku vezme
// uloženou stránku. Cizí zdroje (Supabase API, mapové dlaždice
// OpenStreetMap, fonty) se NEcachují – data zakázek a polohy musí
// být vždy čerstvá a nikdy nezůstávají v zařízení uložená přes SW.
var CACHE = "mkfresh-pwa-v2"; // v2 (20. 12. 2026): zůstatkové poukazy (schema-14) + nový kontaktní e-mail
var STATIC_FILES = [
  "./",
  "./index.html",
  "./app.js",
  "./config.js",
  "./manifest.webmanifest",
  "./icon-192.png",
  "./icon-512.png",
  "./icon-maskable-512.png"
];

self.addEventListener("install", function (e) {
  e.waitUntil(
    caches.open(CACHE).then(function (c) { return c.addAll(STATIC_FILES); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k !== CACHE; })
        .map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener("fetch", function (e) {
  if (e.request.method !== "GET") return;
  var url;
  try { url = new URL(e.request.url); } catch (err) { return; }
  if (url.origin !== self.location.origin) return; // cizí zdroje SW neřeší
  if (e.request.mode === "navigate") {
    e.respondWith(fetch(e.request).catch(function () { return caches.match("./index.html"); }));
    return;
  }
  e.respondWith(
    caches.match(e.request).then(function (hit) {
      return hit || fetch(e.request).then(function (res) {
        var copy = res.clone();
        caches.open(CACHE).then(function (c) { c.put(e.request, copy); });
        return res;
      });
    })
  );
});
