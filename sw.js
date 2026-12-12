// STUDYMATE 서비스 워커: PWA 설치 + 자동 복구 오프라인 안내 + 백그라운드 앱 푸시 알림.
// 최신 코드/실시간 데이터가 우선이므로 API·SSE·HTML/JS/CSS는 절대 캐시하지 않습니다.
const CACHE = 'studymate-shell-v3';
const PUSH_META_CACHE = 'studymate-push-meta';
const OFFLINE_URL = '/offline.html';

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.add(OFFLINE_URL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== PUSH_META_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function fetchNavigateWithRetry(req) {
  try {
    const res = await fetch(req);
    if (res && res.status !== 502 && res.status !== 503 && res.status !== 504) {
      return res;
    }
  } catch (_) {}

  await new Promise((r) => setTimeout(r, 1200));
  try {
    const retryRes = await fetch(req);
    if (retryRes && retryRes.status !== 502 && retryRes.status !== 503 && retryRes.status !== 504) {
      return retryRes;
    }
  } catch (_) {}

  return caches.match(OFFLINE_URL);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  if (req.mode === 'navigate') {
    event.respondWith(fetchNavigateWithRetry(req));
  }
});

self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      let title = 'STUDYMATE';
      let body = '친구가 공부 알림을 보냈어요!';
      let roomId = null;
      let tag = 'studymate';
      try {
        const cache = await caches.open(PUSH_META_CACHE);
        const metaRes = await cache.match('/push-meta');
        if (metaRes) {
          const meta = await metaRes.json();
          if (meta && meta.subId && meta.secret) {
            const pullRes = await fetch(`/api/push/pull?subId=${encodeURIComponent(meta.subId)}&secret=${encodeURIComponent(meta.secret)}`);
            if (pullRes.ok) {
              const data = await pullRes.json();
              if (data.notification) {
                title = data.notification.title || title;
                body = data.notification.body || body;
                roomId = data.notification.roomId || null;
                tag = data.notification.tag || tag;
              }
            }
          }
        }
      } catch (_) {}
      const url = roomId ? `/?openRoom=${encodeURIComponent(roomId)}` : '/';
      return self.registration.showNotification(title, {
        body,
        icon: '/icons/icon-192.png',
        badge: '/icons/icon-192.png',
        tag,
        renotify: true,
        data: { url, roomId },
      });
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const targetUrl = data.url || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ('focus' in client) {
          if (data.roomId) client.postMessage({ type: 'open-room', roomId: data.roomId });
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
    })
  );
});
