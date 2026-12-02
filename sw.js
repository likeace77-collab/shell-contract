/* 앱 설치용 최소 서비스 워커 — 캐시하지 않는다 (항상 최신 버전 + 온라인 대전) */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
