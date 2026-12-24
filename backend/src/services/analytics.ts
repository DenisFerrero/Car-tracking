// Analysis of a track, plain functions (tested in analytics.test.ts)

import { hasCosts, reimbursement, sumCosts, tripCost } from "./costs.ts";
import type { DeviceKind } from "./access.ts";
import type { TripCost, VehicleProfile } from "./costs.ts";

export interface TrackPoint {
	time: Date;
	lat: number | null;
	lon: number | null;
	speed: number | null;
	status: number;
	stale: boolean;
	/** EVENT_* of the tracker (driving style and crashes), when read */
	events?: number;
}

export interface Trip {
	start: Date;
	end: Date;
	startLat: number;
	startLon: number;
	endLat: number;
	endLon: number;
	distanceKm: number;
	durationMin: number;
	maxSpeed: number;
	avgSpeed: number;
	points: number;
	/** Driving style: harsh brakings, accelerations and turns, score 0-100 (100: smooth) */
	harshBrakes: number;
	harshAccels: number;
	harshTurns: number;
	score: number;
	/** Points with a crash (impact) during the trip */
	crashes: number;
}

const EARTH_RADIUS = 6371000;
const STATUS_MOVING = 0;
const STATUS_ENGINE_OFF = 1;
const STATUS_HEARTBEAT = 2;
// A gap longer than this splits two trips (the tracker was off or without network)
const MAX_GAP_MS = 10 * 60e3;
// Trips shorter than this are noise (engine started and stopped)
const MIN_TRIP_METERS = 200;
// Jumps faster than this are GNSS errors and don't count in the distance
const MAX_PLAUSIBLE_KMH = 300;

export function distanceMeters (lat1: number, lon1: number, lat2: number, lon2: number): number {
	const toRad = (deg: number) => deg * Math.PI / 180;
	const dLat = toRad(lat2 - lat1);
	const dLon = toRad(lon2 - lon1);
	const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
	return 2 * EARTH_RADIUS * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Driving style. Trackers: the accelerometer marks a harsh manoeuvre (event HARSH) and the
// sample before it is recorded too: the speed between the two tells a braking (slower by
// HARSH_SPEED_KMH), an acceleration (faster) or a turn. Phones: no accelerometer data, the
// speed change between close fixes (at most SPEED_STEP_MAX_S apart) above the thresholds.
const EVENT_CRASH = 0x40;
const EVENT_HARSH = 0x80;
const HARSH_SPEED_KMH = 8;
const SPEED_STEP_MAX_S = 6;
const HARSH_BRAKE_MS2 = -3.5;
const HARSH_ACCEL_MS2 = 3;
// Manoeuvres of the phones closer than this are the same one
const HARSH_GAP_MS = 10e3;
// Above this speed (the highest limit in Italy) a point counts as speeding
const SPEEDING_KMH = 130;

export interface DrivingStyle {
	harshBrakes: number;
	harshAccels: number;
	harshTurns: number;
	crashes: number;
	/** Share of the moving points above SPEEDING_KMH, 0-1 */
	speeding: number;
}

/** Harsh manoeuvres and crashes of the points of a trip (in order) */
export function drivingStyle (points: TrackPoint[], fromSpeed: boolean): DrivingStyle {
	const style = { harshBrakes: 0, harshAccels: 0, harshTurns: 0, crashes: 0, speeding: 0 };
	const count = (change: number) => {
		if (change <= -HARSH_SPEED_KMH) style.harshBrakes++;
		else if (change >= HARSH_SPEED_KMH) style.harshAccels++;
		else style.harshTurns++;
	};
	let lastHarsh = -Infinity;
	let moving = 0, fast = 0;
	for (let i = 0; i < points.length; i++) {
		const point = points[i]!;
		const previous = points[i - 1];
		const events = point.events ?? 0;
		if (events & EVENT_CRASH) style.crashes++;
		if (point.speed !== null && point.status === STATUS_MOVING) {
			moving++;
			if (point.speed > SPEEDING_KMH) fast++;
		}
		if (events & EVENT_HARSH) {
			count(previous?.speed != null && point.speed !== null ? point.speed - previous.speed : 0);
		} else if (fromSpeed && previous && previous.speed !== null && point.speed !== null) {
			const seconds = (point.time.getTime() - previous.time.getTime()) / 1000;
			if (seconds <= 0 || seconds > SPEED_STEP_MAX_S || point.time.getTime() - lastHarsh < HARSH_GAP_MS) continue;
			const acceleration = (point.speed - previous.speed) / 3.6 / seconds;
			if (acceleration <= HARSH_BRAKE_MS2) style.harshBrakes++;
			else if (acceleration >= HARSH_ACCEL_MS2) style.harshAccels++;
			else continue;
			lastHarsh = point.time.getTime();
		}
	}
	style.speeding = moving > 0 ? fast / moving : 0;
	return style;
}

/**
 * Score 0-100 of a trip: 2 points less for each harsh manoeuvre every 100 km (trips under
 * 10 km count as 10 km, one braking on a short trip is not a habit), up to 50 less for the
 * time above 130 km/h
 */
export function drivingScore (style: DrivingStyle, distanceKm: number): number {
	const harsh = style.harshBrakes + style.harshAccels + style.harshTurns;
	const per100Km = harsh * 100 / Math.max(distanceKm, 10);
	return Math.max(0, Math.min(100, Math.round(100 - 2 * per100Km - 50 * style.speeding)));
}

/**
 * Splits a chronological track in trips: consecutive driving points, closed by the engine
 * off point or by a long gap. Stale points (no fix) don't contribute to the distance.
 * [fromSpeed]: harsh manoeuvres from the speed changes (phones), else from the events.
 */
export function splitTrips (points: TrackPoint[], fromSpeed = false): Trip[] {
	const trips: Trip[] = [];
	// located: its last point with a position (looking for it each time would cost the square of the points)
	let current: { points: TrackPoint[]; distance: number; maxSpeed: number; located: TrackPoint | null } | null = null;
	let last: TrackPoint | null = null;

	const close = () => {
		if (!current) return;
		const located = current.points.filter(point => point.lat !== null && !point.stale);
		const first = located[0];
		const final = located[located.length - 1];
		if (first && final && current.distance >= MIN_TRIP_METERS) {
			const start = current.points[0]!.time;
			const end = current.points[current.points.length - 1]!.time;
			const hours = (end.getTime() - start.getTime()) / 3600e3;
			const distanceKm = Math.round(current.distance) / 1000;
			const { speeding, ...style } = drivingStyle(current.points, fromSpeed);
			trips.push({
				start,
				end,
				startLat: first.lat!,
				startLon: first.lon!,
				endLat: final.lat!,
				endLon: final.lon!,
				distanceKm,
				durationMin: Math.round(hours * 60),
				maxSpeed: current.maxSpeed,
				avgSpeed: hours > 0 ? Math.round(current.distance / 1000 / hours) : 0,
				points: current.points.length,
				...style,
				score: drivingScore({ ...style, speeding }, distanceKm)
			});
		}
		current = null;
	};

	for (const point of points) {
		const driving = point.status === STATUS_MOVING || point.status === STATUS_ENGINE_OFF;
		if (current && last && point.time.getTime() - last.time.getTime() > MAX_GAP_MS) close();

		if (driving) {
			if (!current) current = { points: [], distance: 0, maxSpeed: 0, located: null };
			const previous = current.located;
			if (previous && point.lat !== null && point.lon !== null && !point.stale) {
				const meters = distanceMeters(previous.lat!, previous.lon!, point.lat, point.lon);
				const seconds = (point.time.getTime() - previous.time.getTime()) / 1000;
				if (seconds > 0 && meters / seconds * 3.6 <= MAX_PLAUSIBLE_KMH) current.distance += meters;
			}
			current.points.push(point);
			if (point.lat !== null && !point.stale) current.located = point;
			current.maxSpeed = Math.max(current.maxSpeed, point.speed ?? 0);
			if (point.status === STATUS_ENGINE_OFF) close();
		}
		last = point;
	}
	close();
	return trips;
}

/** Trips of a tracker, or of a phone and a vehicle fed by it (no engine: stops longer than 5 minutes) */
export function tripsOfKind<T extends TrackPoint> (kind: DeviceKind, points: T[]): Trip[] {
	return kind === "tracker" ? splitTrips(points) : splitTrips(phoneTrack(points), true);
}

/** When a vehicle had a tracker in it; null: always */
export type TrackerPeriods = { since: Date; until: Date | null }[] | null;

/**
 * Trips of a vehicle over its whole history: the points of when it had a tracker with the rule of
 * the trackers, the ones of the phone with that of the phones. Mounting or removing the tracker
 * doesn't change the trips already made
 */
export function tripsOfHistory<T extends TrackPoint> (kind: DeviceKind, points: T[], periods: TrackerPeriods): Trip[] {
	if (kind === "phone" || periods === null) return tripsOfKind(kind, points);
	const runs: { kind: DeviceKind; points: T[] }[] = [];
	for (const point of points) {
		const source = periods.some(item => point.time >= item.since && (item.until === null || point.time < item.until)) ? "tracker" : "vehicle";
		if (runs.at(-1)?.kind !== source) runs.push({ kind: source, points: [] });
		runs.at(-1)!.points.push(point);
	}
	return runs.flatMap(run => tripsOfKind(run.kind, run.points));
}

/** Score of several trips, weighted by their distance; null without trips */
export function averageScore (trips: Pick<Trip, "score" | "distanceKm">[]): number | null {
	const km = trips.reduce((sum, trip) => sum + trip.distanceKm, 0);
	if (trips.length === 0) return null;
	if (km <= 0) return Math.round(trips.reduce((sum, trip) => sum + trip.score, 0) / trips.length);
	return Math.round(trips.reduce((sum, trip) => sum + trip.score * trip.distanceKm, 0) / km);
}

// A phone stopped for longer than this ends a trip (traffic lights and queues don't)
const PHONE_STOP_MS = 5 * 60e3;

/**
 * Phones have no engine: a point is "stopped" when slower than walking. Short stops stay
 * in the trip (moving), the first point of a long stop closes it (engine off), the rest
 * of the stop are heartbeats, outside of any trip.
 */
export function phoneTrack (points: TrackPoint[]): TrackPoint[] {
	const track = points.map(point => ({ ...point }));
	let i = 0;
	while (i < track.length) {
		if (track[i]!.status === STATUS_MOVING) {
			i++;
			continue;
		}
		let j = i;
		while (j < track.length && track[j]!.status !== STATUS_MOVING) j++;
		// Stop from i to j - 1: long when the next movement (or now) is far
		const until = j < track.length ? track[j]!.time.getTime() : Date.now();
		const long = until - track[i]!.time.getTime() > PHONE_STOP_MS;
		for (let k = i; k < j; k++) track[k]!.status = !long ? STATUS_MOVING : k === i ? STATUS_ENGINE_OFF : STATUS_HEARTBEAT;
		i = j;
	}
	return track;
}

const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export interface ExportPoint extends TrackPoint {
	altitude: number | null;
	accuracy: number | null;
	satellites: number | null;
	signal: number | null;
	voltage: number | null;
}

/**
 * Writer of an export, fed with the points in chronological order a page at a time: the file
 * goes out while it's read from the database, never whole in memory
 */
export interface ExportWriter {
	head (): string;
	write (points: ExportPoint[]): string;
	end (): string;
}

/** GPX 1.1: a segment per trip, the points outside of the trips are not exported */
export class GpxWriter implements ExportWriter {
	readonly #name: string;
	readonly #trips: Trip[];
	/** Current trip (the trips are disjoint and in order), its segment opened, its rows */
	#trip = 0;
	#opened = false;
	#rows = 0;

	constructor (name: string, trips: Trip[]) {
		this.#name = name;
		this.#trips = trips;
	}

	head (): string {
		return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Car Tracking" xmlns="http://www.topografix.com/GPX/1/1">
<trk><name>${xml(this.#name)}</name>
`;
	}

	#open (): string {
		if (this.#opened) return "";
		this.#opened = true;
		return `${this.#trip > 0 ? "\n" : ""}<trkseg>\n`;
	}

	/** Closes the current trip, also when none of its points had a fix (empty segment) */
	#close (): string {
		const text = `${this.#open()}\n</trkseg>`;
		this.#trip += 1;
		this.#opened = false;
		this.#rows = 0;
		return text;
	}

	write (points: ExportPoint[]): string {
		let text = "";
		for (const point of points) {
			while (this.#trip < this.#trips.length && this.#trips[this.#trip]!.end < point.time) text += this.#close();
			const trip = this.#trips[this.#trip];
			if (!trip || trip.start > point.time || point.lat === null || point.stale) continue;
			text += this.#open() + (this.#rows++ > 0 ? "\n" : "") + `<trkpt lat="${point.lat}" lon="${point.lon}">` +
				(point.altitude === null ? "" : `<ele>${point.altitude}</ele>`) + `<time>${point.time.toISOString()}</time></trkpt>`;
		}
		return text;
	}

	end (): string {
		let text = "";
		while (this.#trip < this.#trips.length) text += this.#close();
		return `${text}\n</trk>\n</gpx>\n`;
	}
}

/** CSV of all the points, a trip number for the ones inside a trip */
export class CsvWriter implements ExportWriter {
	readonly #trips: Trip[];
	#trip = 0;

	constructor (trips: Trip[]) {
		this.#trips = trips;
	}

	head (): string {
		return "time,lat,lon,altitude,speed,accuracy,satellites,signal,voltage,status,stale,trip\r\n";
	}

	write (points: ExportPoint[]): string {
		const cell = (value: number | null) => value === null ? "" : String(value);
		let text = "";
		for (const point of points) {
			while (this.#trip < this.#trips.length && this.#trips[this.#trip]!.end < point.time) this.#trip++;
			const trip = this.#trip < this.#trips.length && this.#trips[this.#trip]!.start <= point.time ? String(this.#trip + 1) : "";
			text += [point.time.toISOString(), cell(point.lat), cell(point.lon), cell(point.altitude), cell(point.speed), cell(point.accuracy),
				cell(point.satellites), cell(point.signal), cell(point.voltage), point.status, point.stale ? 1 : 0, trip].join(",") + "\r\n";
		}
		return text;
	}

	end (): string {
		return "";
	}
}

/** The whole file at once (small exports, tests) */
export function exportText (writer: ExportWriter, points: ExportPoint[]): string {
	return writer.head() + writer.write(points) + writer.end();
}

export const toGpx = (name: string, points: ExportPoint[], trips: Trip[]): string => exportText(new GpxWriter(name, trips), points);
export const toCsv = (points: ExportPoint[], trips: Trip[]): string => exportText(new CsvWriter(trips), points);

/**
 * Trip log of a period for the spreadsheets: a row per trip, totals business / personal /
 * not marked. Italian: semicolons and decimal commas (what Excel expects in Italy).
 */
export function toLogbook (trips: Trip[], tags: { start: Date; purpose: "business" | "personal" | null; note: string }[],
	locale: string | null, timeZone: string, profile: VehicleProfile | null = null, drivers: Map<number, string> = new Map(),
	addresses: Map<number, readonly [string | null, string | null]> = new Map()): string {
	const it = locale === "it";
	const separator = it ? ";" : ",";
	const number = (value: number, digits: number) => it ? value.toFixed(digits).replace(".", ",") : value.toFixed(digits);
	const quoted = (value: string) => /[;,"\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
	// Written by people (notes, names, addresses): a spreadsheet would run as a formula what starts
	// like one, the apostrophe keeps it a text
	const text = (value: string) => quoted(/^[=+\-@\t\r]/.test(value) ? `'${value}` : value);
	const date = (value: Date) => value.toLocaleDateString("sv-SE", { timeZone });
	const time = (value: Date) => value.toLocaleTimeString("it-IT", { timeZone, hour: "2-digit", minute: "2-digit" });
	const label = { business: it ? "Lavoro" : "Business", personal: it ? "Personale" : "Personal", none: "" };
	const byStart = new Map(tags.map(tag => [tag.start.getTime(), tag]));
	// Costs (litres or kWh, fuel, wear, total) when the owner entered consumption or wear;
	// the mileage allowance of the business trips when there is one
	const costs = profile !== null && hasCosts(profile) ? profile : null;
	const allowance = profile !== null && profile.rates.reimbursement.length > 0 ? profile : null;
	const quantity = profile?.fuelType === "electric" ? "kWh" : it ? "Litri" : "Litres";
	// The driver of each trip, when one is known in the month; the addresses of start and end
	// (GEOCODING_URL), the coordinates where unknown
	const withDrivers = drivers.size > 0;
	const places = addresses.size > 0;
	const where = (trip: Trip, end: boolean) => {
		const address = addresses.get(trip.start.getTime())?.[end ? 1 : 0];
		if (address) return text(address);
		return end ? `${trip.endLat.toFixed(5)} ${trip.endLon.toFixed(5)}` : `${trip.startLat.toFixed(5)} ${trip.startLon.toFixed(5)}`;
	};
	const header = [
		...it
			? ["Data", "Partenza", "Arrivo", places ? "Da" : "Da (lat, lon)", places ? "A" : "A (lat, lon)", "Km", "Durata (min)", "Tipo", "Note"]
			: ["Date", "Start", "End", places ? "From" : "From (lat, lon)", places ? "To" : "To (lat, lon)", "Km", "Duration (min)", "Purpose", "Note"],
		...withDrivers ? [it ? "Conducente" : "Driver"] : [],
		...costs ? it ? [quantity, "Carburante (€)", "Usura (€)", "Costo (€)"] : [quantity, "Fuel (€)", "Wear (€)", "Cost (€)"] : [],
		...allowance ? [it ? "Rimborso (€)" : "Allowance (€)"] : []
	];
	const money = (value: number | null) => value === null ? "" : number(value, 2);
	const costCells = (cost: TripCost | null) => cost === null ? []
		: [cost.fuelL, cost.fuelCost, cost.wearCost, cost.cost].map(value => value === null ? "" : number(value, 2));
	// Each trip with consumption, fuel price and wear of its day; the totals are sums of the trips
	const totals = { business: 0, personal: 0, none: 0 };
	const tripCosts: Record<keyof typeof totals, TripCost[]> = { business: [], personal: [], none: [] };
	const allowances: number[] = [];
	const rows = trips.map(trip => {
		const tag = byStart.get(trip.start.getTime());
		const purpose = tag?.purpose ?? "none";
		const cost = costs && tripCost(trip.distanceKm, costs, date(trip.start));
		totals[purpose] += trip.distanceKm;
		if (cost) tripCosts[purpose].push(cost);
		const refund = allowance && purpose === "business" ? reimbursement(trip.distanceKm, allowance, date(trip.start)) : null;
		if (refund !== null) allowances.push(refund);
		return [date(trip.start), time(trip.start), time(trip.end), where(trip, false), where(trip, true), number(trip.distanceKm, 1), trip.durationMin, label[purpose],
			text(tag?.note ?? ""), ...withDrivers ? [text(drivers.get(trip.start.getTime()) ?? "")] : [], ...costCells(cost),
			...allowance ? [money(refund)] : []].join(separator);
	});
	const refunds = allowances.length ? Math.round(allowances.reduce((a, b) => a + b, 0) * 100) / 100 : null;
	const total = (name: string, km: number, items: TripCost[], refund: number | null) =>
		[name, "", "", "", "", number(km, 1), "", "", "", ...withDrivers ? [""] : [], ...costCells(costs && sumCosts(items)),
			...allowance ? [money(refund)] : []].join(separator);
	return [header.map(quoted).join(separator), ...rows, "",
		total(it ? "Totale lavoro" : "Total business", totals.business, tripCosts.business, refunds),
		total(it ? "Totale personale" : "Total personal", totals.personal, tripCosts.personal, null),
		total(it ? "Non indicato" : "Not marked", totals.none, tripCosts.none, null),
		total(it ? "Totale" : "Total", totals.business + totals.personal + totals.none,
			[...tripCosts.business, ...tripCosts.personal, ...tripCosts.none], refunds)].join("\r\n") + "\r\n";
}

/** Bucket of the time series for a period: about 100-300 values per chart */
export function bucketFor (from: Date, to: Date): string {
	const hours = (to.getTime() - from.getTime()) / 3600e3;
	if (hours <= 6) return "2 minutes";
	if (hours <= 26) return "10 minutes";
	if (hours <= 24 * 8) return "1 hour";
	if (hours <= 24 * 32) return "6 hours";
	return "1 day";
}

// Bytes on the SIM besides the frame: WebSocket (6) + TLS record (29) + TCP/IP (40) +
// TCP ACK of the other side (40)
export const FRAME_OVERHEAD = 115;
// TCP + TLS handshake + WebSocket upgrade, about
export const CONNECTION_COST = 6500;
