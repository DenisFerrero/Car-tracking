// Push notifications of the web app (lib/core/push_web.dart): the server sends the text
// already written in the language of the account, encrypted for this browser; the browser
// decrypts it and the worker shows it. A click brings the app to the page of the
// notification: the open tab if any, otherwise a new one. A car alarm has one notification
// per vehicle: its end replaces it (the browsers can't play a sound of their own).

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

self.addEventListener("push", event => {
	let message;
	try {
		message = event.data.json();
	} catch {
		return;
	}
	const carAlarm = message.deviceId != null && String(message.kind).startsWith("car_alarm");
	event.waitUntil(self.registration.showNotification(message.title, {
		body: message.body,
		tag: carAlarm ? `car_alarm_${message.deviceId}` : String(message.id),
		// An alarm nobody has seen arrives again
		renotify: carAlarm || message.incident != null,
		icon: "icons/Icon-192.png",
		badge: "icons/badge-96.png",
		// The alarms of the anti-theft stay until a click
		requireInteraction: message.channel === "alarm" || message.channel === "car_alarm",
		// The time of the event, not of its arrival
		...message.at && { timestamp: Date.parse(message.at) },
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
