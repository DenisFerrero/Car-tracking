import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ACK_EVERY_FRAMES, DEFAULT_OPTIONS } from "./gateway.ts";

// The confirmations of the gateway and the firmware that waits for them are written twice:
// a change on one side only would leave the points in the tracker or add traffic on the SIM
const FIRMWARE = path.resolve(import.meta.dirname, "../../../firmware");

function constant (file: string, pattern: RegExp): number {
	const match = fs.readFileSync(path.join(FIRMWARE, file), "utf8").match(pattern);
	assert.ok(match, `${pattern} not found in firmware/${file}`);
	return Number(match[1]);
}

const ackWindowFrames = constant("ack_window.h", /#define ACK_WINDOW_FRAMES (\d+)/);
const ackTimeoutMs = constant("uplink.cpp", /TELEMETRY_ACK_TIMEOUT_MS = (\d+);/);
const keepAliveSec = constant("configurations.h", /#define KEEP_ALIVE_SEC (\d+)/);
const batchMaxDelaySec = constant("configurations.h", /#define BATCH_MAX_DELAY_SEC (\d+)/);

test("a confirmation arrives before the window of the firmware is full", () => {
	assert.ok(ACK_EVERY_FRAMES <= ackWindowFrames / 2);
});

test("a confirmation arrives before the firmware gives the connection up", () => {
	// The oldest frame waits at most ackIntervalMs, plus the network delay
	assert.ok(DEFAULT_OPTIONS.ackIntervalMs + 20e3 <= ackTimeoutMs);
});

test("while driving the confirmations keep the connection alive without pings", () => {
	// A frame at least every BATCH_MAX_DELAY_SEC, so a confirmation is always due; the margin
	// covers the network delay of two confirmations
	assert.ok(batchMaxDelaySec * 1000 < DEFAULT_OPTIONS.ackIntervalMs);
	assert.ok(DEFAULT_OPTIONS.ackIntervalMs + 5e3 <= keepAliveSec * 1000);
	// The gateway closes the connections silent for idleMs
	assert.ok(keepAliveSec * 1000 < DEFAULT_OPTIONS.idleMs);
});
