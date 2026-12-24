// 手順11：リーダーのサービスワーカー（vite.reader.config.ts で作る。手で書き換えない）。
// リーダー自身のファイルを端末に取っておき、電波がなくても開けるようにする。ほかのサーバーには通信しない。
const CACHE = "reader-6161af367f35";
const FILES = [
  "./",
  "./assets/index-C8t5rSS_.js",
  "./icons/icon-180.png",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./index.html",
  "./manifest.webmanifest"
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  // 古い版で取っておいたファイルを消す
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("reader-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  // リーダー自身のファイルだけを扱う（ほかは何もしない）
  if (req.method !== "GET" || url.origin !== self.location.origin) return;
  if (req.mode === "navigate") {
    // 本棚・目次・本文は、どれも同じ index.html（? の後ろで画面を切り替える）
    event.respondWith(caches.match(new URL("./", self.registration.scope).href).then((r) => r || fetch(req)));
    return;
  }
  event.respondWith(caches.match(req, { ignoreSearch: true }).then((r) => r || fetch(req)));
});
