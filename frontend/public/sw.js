// Service worker: shows pushes, opens the app when a notification is tapped, and keeps
// the app available offline (network first, so new deploys show up right away).
// The page sends the list of files it loaded (scripts, styles, the schedule data), so
// after one visit with signal the whole app, trip planner included, works underground.
const CACHE = "subway-alerts-v2";
const SHELL = ["./", "./index.html", "./manifest.webmanifest", "./icon.svg", "./icon-192.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  if (event.data?.type !== "cache" || !Array.isArray(event.data.urls)) return;
  const urls = event.data.urls.filter((u) => {
    try {
      return new URL(u).origin === self.location.origin && !new URL(u).pathname.includes("/api/");
    } catch {
      return false;
    }
  });
  event.waitUntil(
    caches.open(CACHE).then((c) =>
      Promise.all(urls.map((u) => c.match(u).then((hit) => hit || c.add(u).catch(() => undefined)))),
    ),
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  // Only the app's own files. API calls always go to the network: stale train times are worse than none.
  if (event.request.method !== "GET" || url.origin !== self.location.origin || url.pathname.includes("/api/")) return;
  event.respondWith(
    fetch(event.request)
      .then((resp) => {
        if (resp.ok) {
          const copy = resp.clone();
          caches.open(CACHE).then((c) => c.put(event.request, copy));
        }
        return resp;
      })
      .catch(() =>
        caches
          .match(event.request, { ignoreSearch: true, ignoreVary: true })
          .then((hit) => hit || (event.request.mode === "navigate" ? caches.match("./index.html") : undefined))
          .then((hit) => hit || Response.error()),
      ),
  );
});

self.addEventListener("push", (event) => {
  let data = { title: "Subway Alerts", body: "Service change on your commute." };
  try {
    data = { ...data, ...event.data.json() };
  } catch {
    /* plain-text or empty push */
  }
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      tag: data.tag || undefined,
      renotify: Boolean(data.tag),
      icon: "./icon-192.png",
      badge: "./icon-192.png",
      data: { url: data.url || "./#commutes" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "./#commutes", self.registration.scope).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((wins) => {
      const open = wins.find((w) => w.url.startsWith(self.registration.scope));
      if (open) return open.focus().then((w) => w.navigate(target));
      return self.clients.openWindow(target);
    }),
  );
});
