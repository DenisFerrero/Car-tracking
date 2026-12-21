import type { Push } from "./push.ts";

// Widget of the home screen of the Android app: the phones that show a car (push_targets.
// widget_device_id) get a silent push when it changes, and the app redraws the widget also
// when it is closed. Urgent (engine off, alarms, crash, parking): at once. The rest (a car on the
// move): at most one every MIN_INTERVAL_MS, the last change always sent at the end of the window.

const MIN_INTERVAL_MS = 5 * 60e3;
// Urgent changes closer than this are one push
const URGENT_GAP_MS = 10e3;

export class WidgetUpdates {
	readonly #push: Pick<Push, "sendWidget"> | null;
	readonly #interval: number;
	readonly #urgentGap: number;
	readonly #last = new Map<number, number>();
	readonly #timers = new Map<number, NodeJS.Timeout>();

	constructor (push: Pick<Push, "sendWidget"> | null, interval = MIN_INTERVAL_MS, urgentGap = URGENT_GAP_MS) {
		this.#push = push;
		this.#interval = interval;
		this.#urgentGap = urgentGap;
	}

	/** Something of the device changed (new points, alarm, parking) */
	touch (deviceId: number, urgent = false): void {
		if (!this.#push) return;
		const since = Date.now() - (this.#last.get(deviceId) ?? 0);
		if (since >= (urgent ? this.#urgentGap : this.#interval)) {
			this.#send(deviceId);
		} else if (urgent || !this.#timers.has(deviceId)) {
			// The last change of the window goes out at its end (an urgent one sooner)
			clearTimeout(this.#timers.get(deviceId));
			this.#timers.set(deviceId, setTimeout(() => this.#send(deviceId), (urgent ? this.#urgentGap : this.#interval) - since).unref());
		}
	}

	#send (deviceId: number): void {
		clearTimeout(this.#timers.get(deviceId));
		this.#timers.delete(deviceId);
		this.#last.set(deviceId, Date.now());
		void this.#push!.sendWidget(deviceId);
	}

	close (): void {
		for (const timer of this.#timers.values()) clearTimeout(timer);
		this.#timers.clear();
	}
}
