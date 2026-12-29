import type { Locale } from "../i18n.ts";
import { distanceMeters } from "./analytics.ts";
import type { TheftPoint } from "./theft.ts";

// Report of a theft for the police: one HTML page that prints on paper, without scripts nor
// anything loaded from elsewhere (it's opened from a file, maybe on a computer of others).

export interface Report {
	locale: Locale;
	timeZone: string;
	name: string;
	model: string;
	plate: string;
	vin: string;
	imei: string;
	startedAt: Date;
	since: Date;
	endedAt: Date | null;
	track: TheftPoint[];
	/** The last positions, newest first, with their address when known */
	last: (TheftPoint & { address: string | null })[];
	createdAt: Date;
}

const TEXTS = {
	it: {
		title: "Rapporto di furto", vehicle: "Veicolo", name: "Nome", model: "Modello", plate: "Targa", vin: "Telaio (VIN)", tracker: "IMEI del localizzatore",
		facts: "Fatti", since: "Percorso dal", declared: "Furto segnalato nell'app", ended: "Auto ritrovata", open: "Ancora in corso",
		lastKnown: "Ultima posizione nota", distance: "Distanza percorsa, circa", route: "Percorso", start: "Inizio", end: "Ultima posizione",
		noTrack: "Nessuna posizione ricevuta dall'inizio del percorso.", positions: "Ultime posizioni", time: "Data e ora", coordinates: "Coordinate (WGS84)",
		address: "Indirizzo", speed: "Velocità", none: "non disponibile",
		note: "Le posizioni arrivano dal ricevitore satellitare (GNSS) del localizzatore installato sul veicolo; gli orari sono nel fuso {zone}. Gli indirizzi sono ricavati dalle coordinate e possono non coincidere con il numero civico. Il percorso completo si può esportare dall'app in formato GPX.",
		created: "Creato il"
	},
	en: {
		title: "Theft report", vehicle: "Vehicle", name: "Name", model: "Model", plate: "Plate", vin: "Chassis number (VIN)", tracker: "IMEI of the tracker",
		facts: "Facts", since: "Route from", declared: "Theft reported in the app", ended: "Car found", open: "Still in progress",
		lastKnown: "Last known position", distance: "Distance covered, about", route: "Route", start: "Start", end: "Last position",
		noTrack: "No position received since the start of the route.", positions: "Last positions", time: "Date and time", coordinates: "Coordinates (WGS84)",
		address: "Address", speed: "Speed", none: "not available",
		note: "The positions come from the satellite receiver (GNSS) of the tracker installed in the vehicle; times are in the {zone} time zone. The addresses are derived from the coordinates and may not match the street number. The full route can be exported from the app as GPX.",
		created: "Created on"
	}
} as const;

export function escapeHtml (text: string): string {
	return text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
}

const WIDTH = 720;
const HEIGHT = 420;
const MARGIN = 28;

/** The route in scale on a plain sheet: no map, its tiles would come from the network */
export function routeSvg (track: TheftPoint[], texts: { start: string; end: string }, language: string): string {
	const first = track[0]!;
	const end = track[track.length - 1]!;
	let [south, north, west, east] = [first.lat, first.lat, first.lon, first.lon];
	for (const { lat, lon } of track) {
		south = Math.min(south, lat);
		north = Math.max(north, lat);
		west = Math.min(west, lon);
		east = Math.max(east, lon);
	}
	const shrink = Math.cos((south + north) / 2 * Math.PI / 180);
	// Degrees of latitude in the sheet; a car that stands still isn't blown up to the whole of it
	const scale = Math.min((WIDTH - 2 * MARGIN) / Math.max((east - west) * shrink, 0.002), (HEIGHT - 2 * MARGIN) / Math.max(north - south, 0.002));
	const x = (lon: number) => (WIDTH / 2 + (lon - (west + east) / 2) * shrink * scale).toFixed(1);
	const y = (lat: number) => (HEIGHT / 2 - (lat - (south + north) / 2) * scale).toFixed(1);
	const metersPerPixel = 111_320 / scale;
	const bar = [100_000, 50_000, 20_000, 10_000, 5_000, 2_000, 1_000, 500, 200, 100, 50].find(meters => meters / metersPerPixel <= 180) ?? 20;
	const number = new Intl.NumberFormat(language);
	const length = (bar / metersPerPixel).toFixed(1);
	return `<svg viewBox="0 0 ${WIDTH} ${HEIGHT}" role="img" aria-label="${texts.start}, ${texts.end}">
<rect width="${WIDTH}" height="${HEIGHT}" fill="#f3f4f1"/>
<polyline points="${track.map(point => `${x(point.lon)},${y(point.lat)}`).join(" ")}" fill="none" stroke="#0f3d3e" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>
<circle cx="${x(first.lon)}" cy="${y(first.lat)}" r="7" fill="#fff" stroke="#0f3d3e" stroke-width="3"/>
<circle cx="${x(end.lon)}" cy="${y(end.lat)}" r="8" fill="#c62828" stroke="#fff" stroke-width="2"/>
<path d="M${MARGIN} ${HEIGHT - 16}h${length}m0 -5v10M${MARGIN} ${HEIGHT - 21}v10" stroke="#0f3d3e" stroke-width="2" fill="none"/>
<text x="${MARGIN + Number(length) + 8}" y="${HEIGHT - 11}">${bar >= 1000 ? `${number.format(bar / 1000)} km` : `${bar} m`}</text>
<path d="M${WIDTH - 28} 46V20m-6 9 6-10 6 10" stroke="#0f3d3e" stroke-width="2" fill="none"/><text x="${WIDTH - 28}" y="62" text-anchor="middle">N</text>
</svg>
<p class="key"><i class="from"></i>${texts.start} <i class="to"></i>${texts.end}</p>`;
}

export function theftReport (report: Report): string {
	const t = TEXTS[report.locale];
	const language = report.locale === "it" ? "it-IT" : "en-GB";
	const date = new Intl.DateTimeFormat(language, { dateStyle: "long", timeStyle: "medium", timeZone: report.timeZone });
	const short = new Intl.DateTimeFormat(language, { dateStyle: "short", timeStyle: "medium", timeZone: report.timeZone });
	const place = (point: TheftPoint) => `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}`;
	const row = (label: string, value: string) => `<tr><th scope="row">${label}</th><td>${escapeHtml(value || t.none)}</td></tr>`;
	let meters = 0;
	for (let i = 1; i < report.track.length; i++) {
		const [a, b] = [report.track[i - 1]!, report.track[i]!];
		meters += distanceMeters(a.lat, a.lon, b.lat, b.lon);
	}
	const [last] = report.last;
	const known = last ? `${place(last)}${last.address ? `, ${last.address}` : ""}, ${date.format(last.time)}` : "";
	return `<!DOCTYPE html>
<html lang="${report.locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${t.title} ${escapeHtml(report.plate || report.name)}</title>
<style>
body{font:15px/1.5 "Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#101818;background:#fff;max-width:760px;margin:0 auto;padding:24px 20px}
header{display:flex;flex-wrap:wrap;gap:16px;justify-content:space-between;align-items:center;border-bottom:3px solid #0f3d3e;padding-bottom:16px}
h1{font-size:28px;line-height:1.2;margin:0}
h2{font-size:18px;margin:28px 0 8px;break-after:avoid}
table{width:100%;border-collapse:collapse}
th,td{text-align:left;vertical-align:top;padding:6px 12px 6px 0;border-bottom:1px solid #dde2dd}
th[scope=row]{width:38%;font-weight:600}
td{font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
tr{break-inside:avoid}
.plate{display:inline-flex;border:2px solid #101818;border-radius:5px;overflow:hidden;font-size:30px;font-weight:700;letter-spacing:2px;line-height:1.35}
.plate b{background:#039;width:20px;print-color-adjust:exact;-webkit-print-color-adjust:exact}
.plate span{padding:0 14px}
svg{width:100%;height:auto;display:block;print-color-adjust:exact;-webkit-print-color-adjust:exact}
svg text{font-size:14px;fill:#0f3d3e}
figure{margin:0;break-inside:avoid}
.key i{display:inline-block;width:11px;height:11px;border-radius:50%;vertical-align:-1px;margin-right:6px;print-color-adjust:exact;-webkit-print-color-adjust:exact}
.key .from{border:3px solid #0f3d3e;box-sizing:border-box}
.key .to{background:#c62828;margin-left:16px}
.note{color:#4a5757;font-size:13px;margin-top:24px}
</style>
</head>
<body>
<header><h1>${t.title}</h1>${report.plate ? `<div class="plate"><b></b><span>${escapeHtml(report.plate)}</span></div>` : ""}</header>
<h2>${t.vehicle}</h2>
<table>
${row(t.name, report.name)}
${row(t.model, report.model)}
${row(t.plate, report.plate)}
${row(t.vin, report.vin)}
${row(t.tracker, report.imei)}
</table>
<h2>${t.facts}</h2>
<table>
${row(t.since, date.format(report.since))}
${row(t.declared, date.format(report.startedAt))}
${row(t.ended, report.endedAt ? date.format(report.endedAt) : t.open)}
${row(t.lastKnown, known)}
${row(t.distance, `${new Intl.NumberFormat(language, { maximumFractionDigits: 1 }).format(meters / 1000)} km`)}
</table>
<h2>${t.route}</h2>
<figure>${report.track.length > 0 ? routeSvg(report.track, t, language) : `<p>${t.noTrack}</p>`}</figure>
${report.last.length > 0 ? `<h2>${t.positions}</h2>
<table>
<tr><th scope="col">${t.time}</th><th scope="col">${t.coordinates}</th><th scope="col">${t.address}</th><th scope="col">${t.speed}</th></tr>
${report.last.map(point => `<tr><td>${short.format(point.time)}</td><td>${place(point)}</td><td>${escapeHtml(point.address ?? "")}</td><td>${point.speed === null ? "" : `${point.speed} km/h`}</td></tr>`).join("\n")}
</table>` : ""}
<p class="note">${t.note.replace("{zone}", escapeHtml(report.timeZone))}</p>
<p class="note">${t.created} ${date.format(report.createdAt)}</p>
</body>
</html>
`;
}
