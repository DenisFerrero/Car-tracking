import { defineConfig, devices } from "@playwright/test";

// Run by authelia/run.sh: the backend on localhost:4000, Authelia of development on
// https://127.0.0.1:9091 (self-signed certificate), the Chrome of the PC.
export default defineConfig({
	testDir: ".",
	fullyParallel: false,
	workers: 1,
	retries: 0,
	timeout: 120_000,
	expect: { timeout: 15_000 },
	outputDir: "../results/authelia",
	reporter: [["list"]],
	use: {
		...devices["Desktop Chrome"],
		channel: "chrome",
		baseURL: "http://localhost:4000",
		ignoreHTTPSErrors: true,
		actionTimeout: 15_000,
		locale: "it-IT",
		timezoneId: "Europe/Rome",
		screenshot: "only-on-failure",
		trace: "retain-on-failure"
	}
});
