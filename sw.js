/* 심방 사역보고서 — 앱 껍데기(정적 파일)만 캐시하는 Service Worker.
 * 심방 녹음·전사문·보고서는 CacheStorage, IndexedDB, localStorage 어디에도 저장하지 않는다.
 * 여기서 다루는 것은 HTML/CSS/JS/아이콘뿐이며, 요청은 모두 같은 출처의 GET 정적 파일로 제한한다.
 * /api/process(무료 AI) 요청은 캐시하지 않고 네트워크로 바로 보낸다.
 */
'use strict';

var CACHE = 'simbang-shell-v0.9';
var SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.webmanifest',
  './icons/favicon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE)
      .then(function (cache) { return cache.addAll(SHELL); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys()
      .then(function (keys) {
        return Promise.all(keys.filter(function (k) { return k !== CACHE; })
          .map(function (k) { return caches.delete(k); }));
      })
      .then(function () { return self.clients.claim(); })
  );
});

function isShellAsset(url) {
  return /\.(?:html|css|js|webmanifest|svg|png|ico|json)$/i.test(url.pathname);
}

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;

  var url;
  try { url = new URL(req.url); } catch (e) { return; }

  // 무료 AI 서버(/api/...)는 절대 캐시하지 않고 매번 네트워크로 직행한다.
  if (url.pathname.indexOf('/api/') >= 0) return;

  // 같은 출처의 앱 파일만 다룬다. blob:, data:, 외부 요청은 건드리지 않는다.
  if (url.origin !== self.location.origin) return;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  var isNavigation = req.mode === 'navigate';
  if (!isNavigation && !isShellAsset(url)) return;

  event.respondWith(
    fetch(req)
      .then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(CACHE).then(function (cache) { cache.put(req, copy); });
        }
        return res;
      })
      .catch(function () {
        return caches.match(req, { ignoreSearch: true }).then(function (hit) {
          if (hit) return hit;
          if (isNavigation) {
            return caches.match('./index.html').then(function (page) {
              return page || new Response('오프라인입니다. 앱을 한 번 연 뒤 다시 시도해 주세요.', {
                status: 503,
                headers: { 'Content-Type': 'text/plain; charset=utf-8' }
              });
            });
          }
          return new Response('', { status: 504 });
        });
      })
  );
});
