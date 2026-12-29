// Languages of the platform. The app localizes its own texts, the API errors (by code) and
// the notifications of its inbox (kind + values below); the backend writes only the text of
// the push notifications, in the language of the phone or browser (src/services/push.ts).

export const LOCALES = ["it", "en"] as const;
export type Locale = typeof LOCALES[number];
export const DEFAULT_LOCALE: Locale = "en";

export type NotificationKind =
	"motion" | "tilt" | "power_lost" | "low_battery" | "car_alarm" | "car_alarm_end" | "offline" | "online" | "geofence_enter" | "geofence_exit" |
	"phone_battery" | "long_stop" | "battery_health" | "maintenance" | "firmware" | "monthly_summary" | "platform_error" |
	"parking_prompt" | "parking_reminder" | "parking_expired" | "new_login" | "speeding" | "usage_hours" | "crash" | "push_moved" |
	"silence" | "towed" | "alarm_contact" | "alarm_seen";

export interface NotificationData {
	device: string;
	area?: string;
	/** phone_battery: % */
	battery?: number;
	/** long_stop: hours chosen by the owner */
	hours?: number;
	/** speeding: speed of the point and limit chosen by the user (km/h) */
	speed?: number;
	limit?: number;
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
	/** silence: what the tracker was doing */
	after?: "trip" | "alarm";
	/** alarm_contact: the owner who doesn't answer; alarm_seen: who saw it. Both: kind of the alarm */
	by?: string;
	alarm?: NotificationKind;
	/** Address of the position (GEOCODING_URL), when known */
	address?: string;
	time: string;
}

type PluralForms = Partial<Record<Intl.LDMLPluralRule, string>> & { other: string };

/** Singular or plural of a count, "#" replaced by the number (Intl.PluralRules of the language) */
export function plural (language: Locale, count: number, forms: PluralForms, number = String(count)): string {
	const rule = new Intl.PluralRules(language).select(count);
	return (forms[rule] ?? forms.other).replace("#", number);
}

const MAINTENANCE: Record<Locale, Record<string, string>> = {
	it: { service: "Tagliando", inspection: "Revisione", insurance: "Assicurazione", tax: "Bollo", tyres: "Cambio gomme", other: "Scadenza" },
	en: { service: "Service", inspection: "Inspection", insurance: "Insurance", tax: "Road tax", tyres: "Tyre change", other: "Deadline" }
};

function maintenanceText (language: Locale, data: NotificationData): { title: string; body: string } {
	const name = data.title || MAINTENANCE[language][data.maintenance ?? "other"] || MAINTENANCE[language].other!;
	const it = language === "it";
	const parts: string[] = [];
	if (data.days !== undefined) {
		const n = Math.abs(data.days);
		const days = plural(language, n, it ? { one: "# giorno", other: "# giorni" } : { one: "# day", other: "# days" });
		parts.push(data.days > 0
			? (it ? `tra ${days}` : `in ${days}`)
			: data.days === 0 ? (it ? "oggi" : "today") : (it ? `scaduta da ${days}` : `overdue by ${days}`));
	}
	if (data.km !== undefined) {
		const n = Math.abs(data.km).toLocaleString(it ? "it-IT" : "en-GB", { useGrouping: "always" });
		parts.push(data.km > 0 ? (it ? `tra ${n} km` : `in ${n} km`) : (it ? `superata di ${n} km` : `${n} km over`));
	}
	const title = data.due === "due" ? (it ? `Scadenza: ${name}` : `Due: ${name}`) : (it ? `Scadenza vicina: ${name}` : `Coming up: ${name}`);
	const expected = data.expected
		? new Date(`${data.expected}T12:00:00Z`).toLocaleDateString(it ? "it-IT" : "en-GB", { day: "numeric", month: "long", timeZone: "UTC" })
		: null;
	const when = expected ? (it ? ` (prevista verso il ${expected})` : ` (expected around ${expected})`) : "";
	return { title, body: `${data.device}: ${parts.join(it ? " o " : " or ")}${when}` };
}

const MONTHS: Record<Locale, string[]> = {
	it: ["gennaio", "febbraio", "marzo", "aprile", "maggio", "giugno", "luglio", "agosto", "settembre", "ottobre", "novembre", "dicembre"],
	en: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
};

function summaryText (language: Locale, data: NotificationData): { title: string; body: string } {
	const it = language === "it";
	const format = (value: number, digits = 0) =>
		value.toLocaleString(it ? "it-IT" : "en-GB", { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: "always" });
	const name = MONTHS[language][Number(data.month!.slice(5, 7)) - 1]!;
	const trips = plural(language, data.trips ?? 0, it ? { one: "# viaggio", other: "# viaggi" } : { one: "# trip", other: "# trips" }, format(data.trips ?? 0));
	const parts = [`${format(data.distanceKm ?? 0)} km`, trips];
	if (data.cost != null) parts.push(it ? `${format(data.cost, 2)} € di costi` : `€${format(data.cost, 2)} of costs`);
	return { title: it ? `Il tuo mese di ${name}` : `Your ${name}`, body: parts.join(" · ") };
}

/** Alarm named inside the text of another notification */
function alarmName (language: Locale, { alarm, device, time }: NotificationData): string {
	return alarm ? TEXTS[language][alarm]({ device, time, clock: "" }).title : device;
}

type Texts = Record<NotificationKind, (data: NotificationData & { clock: string }) => { title: string; body: string }>;

const TEXTS: Record<Locale, Texts> = {
	it: {
		motion: ({ device, clock }) => ({ title: "Movimento rilevato", body: `${device}, ore ${clock}` }),
		tilt: ({ device, clock }) => ({ title: "Auto sollevata o inclinata", body: `${device}, ore ${clock}` }),
		power_lost: ({ device, clock }) => ({ title: "Alimentazione scollegata", body: `${device}, ore ${clock}` }),
		low_battery: ({ device, clock }) => ({ title: "Batteria dell'auto scarica", body: `${device}, ore ${clock}` }),
		car_alarm: ({ device, clock }) => ({ title: "Antifurto dell'auto in allarme", body: `${device}, ore ${clock}` }),
		car_alarm_end: ({ device, clock }) => ({ title: "Allarme dell'auto terminato", body: `${device}, ore ${clock}` }),
		offline: ({ device, clock }) => ({ title: "Tracker non raggiungibile", body: `${device}, ultimo contatto ore ${clock}` }),
		online: ({ device, clock }) => ({ title: "Tracker di nuovo raggiungibile", body: `${device}, ore ${clock}` }),
		geofence_enter: ({ device, area, clock }) => ({ title: `${device} è arrivato`, body: `Entrato in ${area}, ore ${clock}` }),
		geofence_exit: ({ device, area, clock }) => ({ title: `${device} è partito`, body: `Uscito da ${area}, ore ${clock}` }),
		phone_battery: ({ device, battery, clock }) => ({ title: `${device}: batteria al ${battery}%`, body: `La posizione potrebbe interrompersi presto, ore ${clock}` }),
		long_stop: ({ device, hours, clock }) => ({
			title: `${device} è fermo da più di ${plural("it", hours ?? 1, { one: "un'ora", other: "# ore" })}`,
			body: `Fermo dalle ${clock}, fuori dalle tue aree`
		}),
		battery_health: ({ device, voltage, clock }) => ({
			title: "Batteria dell'auto da controllare",
			body: `${device}: tensione a riposo media ${voltage?.toFixed(2).replace(".", ",")} V (ore ${clock})`
		}),
		maintenance: data => maintenanceText("it", data),
		firmware: ({ device, version, automatic }) => ({
			title: `Nuovo firmware ${version}`,
			body: automatic ? `${device} lo installerà da solo entro un giorno` : `Installalo su ${device} dalla pagina del dispositivo`
		}),
		monthly_summary: data => summaryText("it", data),
		platform_error: ({ source, message, others }) => ({
			title: others ? `${others + 1} errori nuovi nel log` : "Errore nuovo nel log",
			body: `${source}: ${message}`
		}),
		parking_prompt: ({ device, clock }) => ({ title: `${device} parcheggiato`, body: `Ore ${clock}: tocca per impostare la sosta e il promemoria` }),
		parking_reminder: ({ device, minutes, clock }) => ({
			title: `Sosta in scadenza tra ${plural("it", minutes ?? 1, { one: "# minuto", other: "# minuti" })}`,
			body: `${device}: scade alle ${clock}`
		}),
		parking_expired: ({ device, clock }) => ({ title: "Sosta scaduta", body: `${device}: scaduta alle ${clock}` }),
		speeding: ({ device, speed, limit, clock }) => ({ title: `${device} a ${speed} km/h`, body: `Oltre il tuo limite di ${limit} km/h, ore ${clock}` }),
		usage_hours: ({ device, clock }) => ({ title: `${device} in movimento`, body: `Partito alle ${clock}, negli orari che hai scelto` }),
		crash: ({ device, clock }) => ({ title: "Possibile incidente", body: `${device}: urto forte rilevato, ore ${clock}` }),
		new_login: ({ client, agent, clock }) => ({
			title: "Nuovo accesso",
			body: `${agent || "Dispositivo sconosciuto"} (${client === "app" ? "app" : "web"}), ore ${clock}: se non sei tu, chiudi la sessione in Account`
		}),
		push_moved: () => ({
			title: "Notifiche spostate su un altro dispositivo",
			body: "Questo dispositivo non le riceve più. Se non sei stato tu, apri Account e chiudi le altre sessioni"
		}),
		silence: ({ device, after, clock }) => ({
			title: after === "alarm" ? "Tracker muto durante un allarme" : "Tracker muto durante un viaggio",
			body: `${device}, ultima posizione ore ${clock}: può essere un disturbatore, o un posto senza rete`
		}),
		towed: ({ device, clock }) => ({ title: "Auto portata via", body: `${device}, a più di 500 m da dove era parcheggiata, ore ${clock}` }),
		alarm_contact: data => ({
			title: `${data.by} non risponde a un allarme`,
			body: `${data.device}, ${alarmName("it", data).toLowerCase()}, ore ${data.clock}: controlla tu`
		}),
		alarm_seen: data => ({ title: `${data.by} ha visto l'allarme`, body: `${data.device}, ${alarmName("it", data).toLowerCase()}` })
	},
	en: {
		motion: ({ device, clock }) => ({ title: "Motion detected", body: `${device}, at ${clock}` }),
		tilt: ({ device, clock }) => ({ title: "Car lifted or tilted", body: `${device}, at ${clock}` }),
		power_lost: ({ device, clock }) => ({ title: "Power disconnected", body: `${device}, at ${clock}` }),
		low_battery: ({ device, clock }) => ({ title: "Car battery low", body: `${device}, at ${clock}` }),
		car_alarm: ({ device, clock }) => ({ title: "Car alarm sounding", body: `${device}, at ${clock}` }),
		car_alarm_end: ({ device, clock }) => ({ title: "Car alarm over", body: `${device}, at ${clock}` }),
		offline: ({ device, clock }) => ({ title: "Tracker unreachable", body: `${device}, last contact at ${clock}` }),
		online: ({ device, clock }) => ({ title: "Tracker reachable again", body: `${device}, at ${clock}` }),
		geofence_enter: ({ device, area, clock }) => ({ title: `${device} has arrived`, body: `Entered ${area} at ${clock}` }),
		geofence_exit: ({ device, area, clock }) => ({ title: `${device} has left`, body: `Left ${area} at ${clock}` }),
		phone_battery: ({ device, battery, clock }) => ({ title: `${device}: battery at ${battery}%`, body: `Location sharing may stop soon, at ${clock}` }),
		long_stop: ({ device, hours, clock }) => ({
			title: `${device} has been stopped for over ${plural("en", hours ?? 1, { one: "an hour", other: "# hours" })}`,
			body: `Stopped since ${clock}, outside your areas`
		}),
		battery_health: ({ device, voltage, clock }) => ({
			title: "Car battery needs a check",
			body: `${device}: mean resting voltage ${voltage?.toFixed(2)} V (at ${clock})`
		}),
		maintenance: data => maintenanceText("en", data),
		firmware: ({ device, version, automatic }) => ({
			title: `New firmware ${version}`,
			body: automatic ? `${device} will install it by itself within a day` : `Install it on ${device} from the page of the device`
		}),
		monthly_summary: data => summaryText("en", data),
		platform_error: ({ source, message, others }) => ({
			title: others ? `${others + 1} new errors in the log` : "New error in the log",
			body: `${source}: ${message}`
		}),
		parking_prompt: ({ device, clock }) => ({ title: `${device} parked`, body: `At ${clock}: tap to set the parking and its reminder` }),
		parking_reminder: ({ device, minutes, clock }) => ({
			title: `Parking ends in ${plural("en", minutes ?? 1, { one: "# minute", other: "# minutes" })}`,
			body: `${device}: ends at ${clock}`
		}),
		parking_expired: ({ device, clock }) => ({ title: "Parking ended", body: `${device}: ended at ${clock}` }),
		speeding: ({ device, speed, limit, clock }) => ({ title: `${device} at ${speed} km/h`, body: `Over your limit of ${limit} km/h, at ${clock}` }),
		usage_hours: ({ device, clock }) => ({ title: `${device} is moving`, body: `Left at ${clock}, in the hours you chose` }),
		crash: ({ device, clock }) => ({ title: "Possible crash", body: `${device}: strong impact detected at ${clock}` }),
		new_login: ({ client, agent, clock }) => ({
			title: "New login",
			body: `${agent || "Unknown device"} (${client === "app" ? "app" : "web"}), at ${clock}: if it wasn't you, end the session in Account`
		}),
		push_moved: () => ({
			title: "Notifications moved to another device",
			body: "This device doesn't get them any more. If it wasn't you, open Account and end the other sessions"
		}),
		silence: ({ device, after, clock }) => ({
			title: after === "alarm" ? "Tracker silent during an alarm" : "Tracker silent during a trip",
			body: `${device}, last position at ${clock}: it may be a jammer, or a place without network`
		}),
		towed: ({ device, clock }) => ({ title: "Car carried away", body: `${device}, more than 500 m from where it was parked, at ${clock}` }),
		alarm_contact: data => ({
			title: `${data.by} isn't answering an alarm`,
			body: `${data.device}, ${alarmName("en", data).toLowerCase()}, at ${data.clock}: please check`
		}),
		alarm_seen: data => ({ title: `${data.by} has seen the alarm`, body: `${data.device}, ${alarmName("en", data).toLowerCase()}` })
	}
};

export function isLocale (value: unknown): value is Locale {
	return typeof value === "string" && (LOCALES as readonly string[]).includes(value);
}

/** Text of a push notification in the language of the phone or browser; the day too, when it isn't today */
export function notificationText (locale: string | null, kind: NotificationKind, data: NotificationData, timeZone: string, now = new Date()): { title: string; body: string } {
	const language = isLocale(locale) ? locale : DEFAULT_LOCALE;
	const [region, on] = language === "it" ? ["it-IT", "del"] : ["en-GB", "on"];
	const time = new Date(data.time);
	const day = (date: Date) => date.toLocaleDateString(region, { day: "numeric", month: "long", timeZone });
	const hour = time.toLocaleTimeString(region, { hour: "2-digit", minute: "2-digit", timeZone });
	const clock = day(time) === day(now) ? hour : `${hour} ${on} ${day(time)}`;
	return TEXTS[language][kind]({ ...data, clock });
}
