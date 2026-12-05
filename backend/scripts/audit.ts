import { spawnSync } from "node:child_process";

// Known vulnerabilities of the production dependencies (CI, docs/development/releases.md): every
// advisory fails, low ones included, except those in EXCEPTIONS until their date. An exception is
// only for a fix that exists but can't be adopted yet (published less than 14 days ago): it ends
// on the day the fix can be adopted, then the check fails again until the dependency is updated.
//   node scripts/audit.ts

export interface AuditException {
	/** GHSA id of the advisory */
	id: string;
	/** Last day (YYYY-MM-DD, UTC) the advisory is accepted */
	until: string;
	reason: string;
}

export const EXCEPTIONS: AuditException[] = [
	{
		id: "GHSA-3924-r96c-gp9w",
		until: "2026-12-13",
		reason: "minimatch 11.0.9 (override, via @fastify/static > glob), low: the fix 11.0.10 was published on 2026-11-30, adoptable from 2026-12-14"
	}
];

interface Advisory { id: string; packageName: string; severity: string; title: string }

interface AuditReport {
	error?: { summary?: string };
	vulnerabilities?: Record<string, { via?: (string | { url?: string; name?: string; severity?: string; title?: string })[] }>;
}

/** Advisories of an `npm audit --json` report, once each */
export function advisories (report: AuditReport): Advisory[] {
	const found = new Map<string, Advisory>();
	for (const vulnerability of Object.values(report.vulnerabilities ?? {})) {
		for (const via of vulnerability.via ?? []) {
			// A string is a dependency that is vulnerable through another package, listed on its own
			if (typeof via === "string") continue;
			const id = via.url?.split("/").pop() ?? via.title ?? "unknown";
			found.set(id, { id, packageName: via.name ?? "?", severity: via.severity ?? "?", title: via.title ?? "" });
		}
	}
	return [...found.values()];
}

/** Problems that fail the check: advisories without a valid exception, and an audit that didn't run */
export function problems (report: AuditReport, exceptions: AuditException[], today: string): { failures: string[]; notes: string[] } {
	const failures: string[] = [];
	const notes: string[] = [];
	if (report.error) failures.push(`npm audit failed: ${report.error.summary ?? "unknown error"}`);
	else if (!report.vulnerabilities) failures.push("npm audit gave no report");
	const found = advisories(report);
	for (const advisory of found) {
		const label = `${advisory.id} (${advisory.severity}) in ${advisory.packageName}: ${advisory.title}`;
		const exception = exceptions.find(e => e.id === advisory.id);
		if (!exception) failures.push(label);
		else if (today > exception.until) failures.push(`${label}; exception expired on ${exception.until}: update the dependency`);
		else notes.push(`${label}; accepted until ${exception.until}: ${exception.reason}`);
	}
	for (const exception of exceptions) {
		if (report.vulnerabilities && !found.some(a => a.id === exception.id)) notes.push(`exception ${exception.id} no longer needed: remove it`);
	}
	return { failures, notes };
}

if (import.meta.main) {
	// npm audit exits with 1 when it finds something: the report is read in any case. A fixed
	// command line in a shell, which finds npm also on Windows (npm.cmd)
	const run = spawnSync("npm audit --omit=dev --json", { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, shell: true });
	let report: AuditReport;
	try {
		report = JSON.parse(run.stdout) as AuditReport;
	} catch {
		console.error(`npm audit gave no report: ${run.stderr || run.error?.message || "empty output"}`);
		process.exit(1);
	}
	const { failures, notes } = problems(report, EXCEPTIONS, new Date().toISOString().slice(0, 10));
	for (const note of notes) console.log(note);
	for (const failure of failures) console.error(failure);
	if (failures.length > 0) process.exit(1);
	console.log("No known vulnerabilities without an exception");
}
