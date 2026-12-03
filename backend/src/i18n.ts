// Languages of the platform. The app localizes its own texts, the API errors (by code) and
// the notifications (kind + values below).

export const LOCALES = ["it", "en"] as const;

export type NotificationKind =
	"motion" | "tilt" | "power_lost" | "low_battery" | "offline" | "online" | "geofence_enter" | "geofence_exit" |
	"phone_battery" | "long_stop" | "battery_health" | "maintenance" | "firmware" | "monthly_summary" | "platform_error" |
	"parking_prompt" | "parking_reminder" | "parking_expired" | "new_login";

export interface NotificationData {
	device: string;
	area?: string;
	/** phone_battery: % */
	battery?: number;
	/** long_stop: hours chosen by the owner */
	hours?: number;
	/** battery_health: mean resting voltage of the car battery */
	voltage?: number;
	/** maintenance: kind and title of the deadline, soon or passed, days and km left */
	maintenance?: string;
	title?: string;
	due?: "soon" | "due";
	days?: number;
	km?: number;
	/** maintenance by km: date expected at the average km a day (YYYY-MM-DD) */
	expected?: string;
	/** firmware: new version, installed by the tracker itself (AUTO_UPDATE) or by the owner */
	version?: string;
	automatic?: boolean;
	/** monthly_summary: month YYYY-MM and its totals */
	month?: string;
	distanceKm?: number;
	trips?: number;
	cost?: number | null;
	/** parking_reminder: minutes to the end of the parking (time: the end) */
	minutes?: number;
	/** platform_error: source and message of the first new error, how many others */
	source?: string;
	message?: string;
	others?: number;
	/** new_login: kind of session and short description of the browser ("Firefox, Windows"), empty for the app */
	client?: "web" | "app";
	agent?: string;
	time: string;
}
