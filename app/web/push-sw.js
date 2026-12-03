// Push notifications of the web app (lib/core/push_web.dart): the server sends the text
// already written in the language of the account, encrypted for this browser; the browser
// decrypts it and the worker shows it. A click brings the app to the page of the
// notification: the open tab if any, otherwise a new one.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

self.addEventListener("push", event => {
	let message;
	try {
		message = event.data.json();
	} catch {
		return;
	}
	event.waitUntil(self.registration.showNotification(message.title, {
		body: message.body,
		tag: String(message.id),
		icon: "icons/Icon-192.png",
		badge: "icons/badge-96.png",
		// The alarms of the anti-theft stay until a click
		requireInteraction: message.channel === "alarm",
		data: { route: message.route }
	}));
});

self.addEventListener("notificationclick", event => {
	event.notification.close();
	const route = event.notification.data?.route ?? "/notifications";
	event.waitUntil((async () => {
		const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
		const app = windows.find(client => new URL(client.url).origin === self.location.origin);
		if (app) {
			app.postMessage({ type: "push-open", route });
			await app.focus();
			return;
		}
		await self.clients.openWindow(new URL(`./#${route}`, self.location).href);
	})());
});
