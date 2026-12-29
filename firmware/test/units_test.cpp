// Unit tests of the plain C++ modules of the firmware: adaptive sampling, NMEA and AT+CPSI
// parsers, signature and versions of the firmware images, window of the telemetry
// confirmations, rules of the clock, session of the car alarm, harsh manoeuvres, times of the
// points, retries of an alarm not delivered, car carried away.
//
// Build: g++ -o units_test firmware/test/units_test.cpp firmware/track_filter.cpp firmware/driving_events.cpp firmware/nmea.cpp
// firmware/cell.cpp firmware/signature.cpp -lmbedcrypto (libmbedtls-dev). Exit code 0 when every
// check passes.

#include <stdio.h>
#include <string.h>
#include <math.h>
#include "../ack_window.h"
#include "../car_alarm.h"
#include "../clock.h"
#include "../point_clock.h"
#include "../retry.h"
#include "../options.h"
#include "../sim_pin.h"
#include "../tow.h"
#include "../track_filter.h"
#include "../driving_events.h"
#include "../nmea.h"
#include "../cell.h"
#include "../signature.h"

using namespace proto;

static int failures = 0;

static void check(bool condition, const char *name) {
  printf("%s %s\n", condition ? "PASS" : "FAIL", name);
  if (!condition) failures++;
}

// A sample every 5 seconds, position in meters from the origin (45N, 9E)
static Point at(uint32_t second, double northMeters, double eastMeters) {
  Point point;
  memset(&point, 0, sizeof(point));
  point.timestamp = 1763625600 + second;
  point.lat = 4500000 + (int32_t)lround(northMeters / 1.1132);
  point.lon = 900000 + (int32_t)lround(eastMeters / (1.1132 * cos(45.0 * 3.14159265358979 / 180.0)));
  return point;
}

static TrackFilterConfig config() {
  TrackFilterConfig value = {10, 15, 30, 300};
  return value;
}

static void testStraightRoad() {
  TrackFilter filter(config());
  Point out;
  int recorded = 0;
  // 2 minutes at 72 km/h (100 m every 5 s) with 3 m of GPS noise
  for (uint32_t t = 0; t <= 120; t += 5) {
    if (filter.push(at(t, t * 20.0, (t % 10 == 0) ? 3 : -3), out)) recorded++;
  }
  // The first point, then one every 30 seconds
  check(recorded == 5, "straight road: a point every 30 seconds");
}

static void testTurn() {
  TrackFilter filter(config());
  Point out;
  uint32_t vertices[8];
  int recorded = 0;
  // North for 50 seconds, then east: the corner (t = 50) must be recorded
  for (uint32_t t = 0; t <= 100; t += 5) {
    Point point = t <= 50 ? at(t, t * 20.0, 0) : at(t, 1000, (t - 50) * 20.0);
    if (filter.push(point, out) && recorded < 8) vertices[recorded++] = out.timestamp - 1763625600;
  }
  bool corner = false;
  for (int i = 0; i < recorded; i++) corner = corner || vertices[i] == 50;
  check(corner, "turn: the corner is recorded");
}

static void testStandingStill() {
  TrackFilter filter(config());
  Point out;
  int recorded = 0;
  // 10 minutes stopped with 5 m of noise: the first point and one every 5 minutes
  for (uint32_t t = 0; t <= 600; t += 5) {
    if (filter.push(at(t, (t % 3) * 5.0, 0), out)) recorded++;
  }
  check(recorded == 3, "standing still: a point every 5 minutes");
}

static void testFlushAndOrder() {
  TrackFilter filter(config());
  Point out;
  filter.push(at(0, 0, 0), out);
  check(!filter.push(at(0, 100, 0), out), "a sample older than the anchor is ignored");
  filter.push(at(5, 100, 0), out);
  filter.push(at(10, 200, 0), out);
  check(filter.flush(out) && out.timestamp == 1763625610, "flush returns the last sample");
  check(!filter.flush(out), "nothing left after the flush");
}

static bool feed(NmeaParser &parser, const char *sentence) {
  bool fix = false;
  for (const char *c = sentence; *c; c++) fix = parser.feed(*c) || fix;
  return fix;
}

static void testNmea() {
  NmeaParser parser;
  check(!feed(parser, "$GNGGA,092750.00,4528.12345,N,00911.40018,E,1,08,1.01,123.4,M,47.9,M,,*43\r\n"),
        "GGA alone is not a fix");
  check(feed(parser, "$GNRMC,092751.00,A,4528.12345,N,00911.40018,E,26.998,77.52,201126,,,A*7B\r\n"),
        "RMC with status A is a fix");

  const NmeaFix &fix = parser.fix();
  check(fix.timestamp == 1795166871UL, "RMC date and time in unix seconds");
  check(fix.lat == 4546872 && fix.lon == 919000, "coordinates in 1e-5 degrees");
  check(fabs(fix.speedKmh - 50.0) < 0.1, "speed from knots to km/h");
  check(fix.hasAltitude && fix.altitude == 123 && fix.satellites == 8, "altitude and satellites from GGA");

  check(!feed(parser, "$GNRMC,092752.00,V,,,,,,,201126,,,N*6E\r\n"), "status V is not a fix");
  check(!feed(parser, "$GNRMC,092753.00,A,4528.12345,N,00911.40018,E,26.998,77.52,201126,,,A*00\r\n"),
        "wrong checksum is ignored");
  check(feed(parser, "$GPRMC,000000.00,A,3352.12800,S,15112.60000,W,0.0,,010125,,,A*74\r\n") &&
            parser.fix().lat == -3386880 && parser.fix().lon == -15121000,
        "southern and western hemispheres");
  check(parser.fixes() == 2, "fix counter");
}

static void testCell() {
  CellInfo cell;
  check(parseCpsi("\r\n+CPSI: LTE,Online,222-01,0x5A1B,26834437,123,EUTRAN-BAND3,1300,5,5,-94,-1105,-750,13\r\n\r\nOK\r\n", cell),
        "cpsi lte");
  check(cell.mcc == 222 && cell.mnc == 1 && cell.area == 0x5A1B && cell.id == 26834437, "cpsi lte values");
  check(parseCpsi("+CPSI: GSM,Online,222-88,0x1f40,12345,-70,0,0,0,0,0,0", cell), "cpsi gsm");
  check(cell.mnc == 88 && cell.area == 0x1F40 && cell.id == 12345, "cpsi gsm values");
  check(!parseCpsi("+CPSI: NO SERVICE,Online", cell), "cpsi no service");
  check(!parseCpsi("+CPSI: LTE,Online,000-00,0x0000,0,0", cell), "cpsi empty cell");
  check(!parseCpsi("ERROR", cell), "cpsi error");

  // With a fix: the first one, then every 30 minutes or in another country
  check(cellWithFixDue(1000, 0, 0, 222, 1800), "cell with fix: first");
  check(!cellWithFixDue(2000, 1000, 222, 222, 1800), "cell with fix: too early");
  check(cellWithFixDue(2800, 1000, 222, 222, 1800), "cell with fix: interval elapsed");
  check(cellWithFixDue(1010, 1000, 222, 208, 1800), "cell with fix: another country");
  check(!cellWithFixDue(990, 1000, 222, 222, 1800), "cell with fix: older point");
  check(cellWithFixDue(100, 5000, 222, 222, 1800), "cell with fix: clock jump");
  check(!cellWithFixDue(1000, 0, 0, 222, 0), "cell with fix: off");
}

static size_t fromHex(const char *hex, uint8_t *out) {
  size_t length = strlen(hex) / 2;
  for (size_t i = 0; i < length; i++) {
    unsigned int value;
    sscanf(hex + 2 * i, "%2x", &value);
    out[i] = (uint8_t)value;
  }
  return length;
}

static void testSignature() {
  // Made with firmware/sign.sh as the release pipeline: image of the 23 bytes "car-tracking test
  // image", variant lilygo-sim, version 2.4.0; throwaway key, only its public part is here
  uint8_t publicKey[91], sha256[32], signature[72];
  size_t keyLength = fromHex("3059301306072a8648ce3d020106082a8648ce3d03010703420004e95c1cbeefa1e1f46235e622616c39e8"
                             "8ce2667f8cc2ef6203691cfd276d40924a598dc5f85b1b18bcd366e9166729a30412fd837e9f0bfef180bf"
                             "dcf14df5ce", publicKey);
  fromHex("eb6ff89800075e620f1ef696689489ff3d0535c193a2dfacd7e7bb3fcb16f801", sha256);
  size_t signatureLength = fromHex("304402207f32be0ecb1111b8d45cc9b62a7fbeedb5d77c453094a9b89d3010cf18787ad802204616315a"
                                   "1bb2387070664c66dc227a3484f3041539515100bf769645ee943274", signature);
  check(keyLength == 91 && signatureLength == 70, "signature vector");

  char manifest[160];
  size_t manifestLength = firmwareManifest(manifest, sizeof(manifest), "lilygo-sim", "2.4.0", sha256);
  const char *expected = "car-tracking-firmware\nlilygo-sim\n2.4.0\n"
                         "eb6ff89800075e620f1ef696689489ff3d0535c193a2dfacd7e7bb3fcb16f801\n";
  check(manifestLength == strlen(expected) && strcmp(manifest, expected) == 0, "signature manifest");
  check(firmwareManifest(manifest, 40, "lilygo-sim", "2.4.0", sha256) == 0, "signature manifest too long");

  const char *variant = "lilygo-sim", *version = "2.4.0";
  check(verifyFirmwareSignature(publicKey, keyLength, variant, version, sha256, signature, signatureLength), "signature valid");
  check(!verifyFirmwareSignature(publicKey, keyLength, "lilygo-wifi-sim", version, sha256, signature, signatureLength),
        "signature other variant");
  check(!verifyFirmwareSignature(publicKey, keyLength, variant, "2.4.1", sha256, signature, signatureLength),
        "signature other version");
  check(!verifyFirmwareSignature(publicKey, keyLength, variant, "2.4", sha256, signature, signatureLength),
        "signature same version written otherwise");
  check(!verifyFirmwareSignature(publicKey, keyLength, nullptr, version, sha256, signature, signatureLength), "signature no variant");
  sha256[0] ^= 1;
  check(!verifyFirmwareSignature(publicKey, keyLength, variant, version, sha256, signature, signatureLength), "signature other image");
  sha256[0] ^= 1;
  signature[10] ^= 1;
  check(!verifyFirmwareSignature(publicKey, keyLength, variant, version, sha256, signature, signatureLength), "signature tampered");
  signature[10] ^= 1;
  check(!verifyFirmwareSignature(publicKey, keyLength, variant, version, sha256, signature, signatureLength - 1),
        "signature truncated");
  check(!verifyFirmwareSignature(publicKey, keyLength, variant, version, sha256, signature, 0), "signature empty");
  publicKey[40] ^= 1;  // a point that isn't on the curve, or another key
  check(!verifyFirmwareSignature(publicKey, keyLength, variant, version, sha256, signature, signatureLength), "signature other key");
  check(!verifyFirmwareSignature(publicKey, 10, variant, version, sha256, signature, signatureLength), "signature malformed key");
}

static void testFirmwareVersions() {
  check(validFirmwareVersion("2.4.0") && validFirmwareVersion("2") && validFirmwareVersion("9999.0.0.1"), "version valid");
  check(!validFirmwareVersion("") && !validFirmwareVersion("2.") && !validFirmwareVersion(".2") && !validFirmwareVersion("2..4"),
        "version empty parts");
  check(!validFirmwareVersion("2.4.0-rc") && !validFirmwareVersion("v2.4") && !validFirmwareVersion("2.4.0\n"), "version text");
  check(!validFirmwareVersion("1.2.3.4.5") && !validFirmwareVersion("12345.0") && !validFirmwareVersion(nullptr), "version limits");

  check(firmwareNewer("2.4.0", "2.3.0") && firmwareNewer("2.10.0", "2.9.9") && firmwareNewer("3", "2.99.99"), "version newer");
  check(firmwareNewer("2.4.0.1", "2.4") && firmwareNewer("2.4.1", "2.4"), "version newer, more parts");
  check(!firmwareNewer("2.3.0", "2.4.0") && !firmwareNewer("2.9", "2.10"), "version older refused");
  check(!firmwareNewer("2.4.0", "2.4.0") && !firmwareNewer("2.4", "2.4.0") && !firmwareNewer("2.4.0", "2.4"), "version same refused");
  check(!firmwareNewer("2.5.0-rc", "2.4.0") && !firmwareNewer("", "2.4.0"), "version offered not valid");
  check(firmwareNewer("2.4.0", "dev") && !firmwareNewer("dev", "dev"), "version installed not valid");
  // Pre-releases have no official images: refused over the air, one installed over USB goes on to
  // the stable version
  check(!firmwareNewer("1.1.0-rc.1", "1.0.0") && !firmwareNewer("1.1.0-rc.2", "1.1.0-rc.1"), "version pre-release refused");
  check(firmwareNewer("1.1.0", "1.1.0-rc.1") && firmwareNewer("1.1.1", "1.1.0-rc.98"), "version stable after a pre-release");
}

static void testAckWindow() {
  AckWindow window;
  window.reset();
  // Frames 10, 11, 12 of 3, 40 and 5 points
  check(window.sent(10, 3, 1000) && window.sent(11, 40, 1100) && window.sent(12, 5, 1200), "window: frames tracked");
  check(window.frames() == 3 && window.points() == 48, "window: points in flight");
  // A late or replayed confirmation (older counter) confirms nothing
  check(window.confirm(9) == 0 && window.points() == 48, "window: old confirmation ignored");
  // Cumulative: up to 11 confirms the first two frames
  check(window.confirm(11) == 43 && window.points() == 5 && window.frames() == 1, "window: cumulative confirmation");
  check(window.confirm(11) == 0, "window: the same confirmation twice confirms nothing");
  // Overdue only after the timeout, measured from the oldest frame
  check(!window.overdue(31199, 30000) && window.overdue(31201, 30000), "window: oldest frame overdue");
  check(window.confirm(100) == 5 && window.frames() == 0 && !window.overdue(99999, 30000), "window: empty");
  // millis() wrapping around
  window.sent(101, 1, 0xFFFFFF00u);
  check(!window.overdue(0x100u, 30000) && window.overdue(30000u, 30000), "window: millis() wrapping");
  // Full: no more frames until a confirmation; a new connection forgets them
  window.reset();
  for (uint32_t i = 0; i < ACK_WINDOW_FRAMES; i++) window.sent(200 + i, 2, 0);
  check(window.full() && !window.sent(300, 2, 0) && window.points() == 2 * ACK_WINDOW_FRAMES, "window: full");
  check(window.confirm(200) == 2 && !window.full() && window.sent(300, 2, 0), "window: room after a confirmation");
  window.reset();
  check(window.frames() == 0 && window.points() == 0 && window.confirm(300) == 0, "window: reset at a new connection");
}

static void testClock() {
  // Unknown: any source sets it
  // A time of the GNSS wrong for a moment, forward or back, then right again; one that lasts
  ClockJump jump = {0, 0};
  check(gnssTimeTrusted(false, 0, 86400, 1, jump) && gnssTimeTrusted(true, 1000, 1000 + CLOCK_JUMP_SEC, 1, jump), "clock: GNSS trusted near the known time");
  check(!gnssTimeTrusted(true, 1000, 87400, 1, jump) && !gnssTimeTrusted(true, 1000, 87400, 3, jump) &&
        gnssTimeTrusted(true, 1000, 1001, 4, jump) && !gnssTimeTrusted(true, 1000, 87400, 14, jump), "clock: GNSS wrong for a moment ignored");
  check(!gnssTimeTrusted(true, 1000, 87401, 20, jump) && !gnssTimeTrusted(true, 1000, -87401, 21, jump) &&
        gnssTimeTrusted(true, 1000, -87401, 21 + CLOCK_JUMP_HOLD_SEC, jump), "clock: GNSS jump trusted when it lasts");
  check(utcCorrects(false, 0, 1000, UTC_SERVER), "clock: unknown, set by the server");
  // Behind: every source moves it forward, within the tolerance nothing changes
  check(utcCorrects(true, 1000, 1010, UTC_SERVER) && utcCorrects(true, 1000, 1010, UTC_SERVER_REPLY) &&
        utcCorrects(true, 1000, 1010, UTC_GNSS), "clock: behind, moved forward");
  check(!utcCorrects(true, 1000, 1002, UTC_GNSS) && !utcCorrects(true, 1000, 998, UTC_GNSS), "clock: within the tolerance");
  // Ahead: the GNSS sets it back; any frame of the server can't (an old frame replayed)
  check(utcCorrects(true, 1000, 990, UTC_GNSS), "clock: ahead, set back by the GNSS");
  check(!utcCorrects(true, 1000, 0, UTC_SERVER), "clock: ahead, not set back by any server frame");
  // A reply to this connection sets it back beyond the network delay
  check(!utcCorrects(true, 1000, 1000 - CLOCK_AHEAD_TOLERANCE_SEC, UTC_SERVER_REPLY), "clock: reply within the network delay");
  check(utcCorrects(true, 1000, 1000 - CLOCK_AHEAD_TOLERANCE_SEC - 1, UTC_SERVER_REPLY) &&
        utcCorrects(true, 1000, 1000 - 3600, UTC_SERVER_REPLY), "clock: ahead, set back by a reply");
}

static void testCarAlarm() {
  CarAlarmSession session = {0, 0, 0};
  carAlarmStep(session, false, 100, 30);
  check(session.since == 0 && carAlarmTake(session) == 0, "car alarm: nothing without pulses");

  // The first pulse starts the alarm, the next ones only keep it going
  carAlarmStep(session, true, 200, 30);
  check(session.since == 200 && carAlarmTake(session) == EVENT_CAR_ALARM, "car alarm: started by the first pulse");
  check(carAlarmTake(session) == 0, "car alarm: the event is taken once");
  carAlarmStep(session, true, 210, 30);
  carAlarmStep(session, false, 235, 30);
  check(session.since == 200 && session.lastPulse == 210 && session.unsent == 0, "car alarm: pulses and pauses of the siren");

  // Over after the time without pulses
  carAlarmStep(session, false, 240, 30);
  check(session.since == 0 && carAlarmTake(session) == EVENT_CAR_ALARM_END, "car alarm: over without pulses");

  // Start and end before a point carries them: both on the same point
  carAlarmStep(session, true, 300, 30);
  carAlarmStep(session, false, 400, 30);
  check(carAlarmTake(session) == (EVENT_CAR_ALARM | EVENT_CAR_ALARM_END), "car alarm: start and end not yet sent");
  carAlarmStep(session, false, 500, 30);
  check(session.unsent == 0, "car alarm: no end without an alarm");
}

// Harsh manoeuvres: samples every 20 ms, 300 ms above 350 mg in the plane of the road
static void testHarsh() {
  HarshConfig config = {350, 300, 3000};
  const int16_t flat[3] = {0, 0, 1000};
  HarshDetector detector(config);
  detector.reset(flat);
  uint32_t now = 4000000000u;  // millis() about to wrap
  auto run = [&](int16_t x, int16_t y, int16_t z, uint32_t ms) {
    int events = 0;
    const int16_t sample[3] = {x, y, z};
    for (uint32_t t = 0; t < ms; t += 20) {
      if (detector.push(sample, now)) events++;
      now += 20;
    }
    return events;
  };
  check(run(0, 0, 1000, 1000) == 0, "harsh: standing still");
  check(run(-400, 0, 1000, 200) == 0, "harsh: a braking shorter than the minimum");
  check(run(0, 0, 1000, 100) == 0 && run(-400, 0, 1000, 1000) == 1, "harsh: a braking, once");
  check(run(0, 0, 1000, 100) == 0 && run(400, 0, 1000, 400) == 0, "harsh: another one within the cooldown");
  check(run(0, 0, 1000, 3000) == 0 && run(0, 450, 1000, 400) == 1, "harsh: a turn after the cooldown");
  check(run(0, 0, 1000, 4000) == 0 && run(0, 0, 1700, 1000) == 0, "harsh: a bump along the gravity");
  // A pause of the loop restarts the timing
  run(0, 0, 1000, 4000);
  run(-400, 0, 1000, 200);
  now += 2000;
  check(run(-400, 0, 1000, 200) == 0, "harsh: a gap restarts the minimum");

  // The board on its side: the gravity on y and z
  const int16_t tilted[3] = {0, 707, 707};
  detector.reset(tilted);
  check(run(0, 707, 707, 500) == 0 && run(400, 707, 707, 400) == 1, "harsh: the board in any orientation");

  // No plausible gravity, or disabled
  const int16_t none[3] = {0, 0, 0};
  detector.reset(none);
  check(run(-900, 0, 1000, 1000) == 0, "harsh: without the gravity");
  HarshConfig off = {0, 300, 3000};
  HarshDetector disabled(off);
  disabled.reset(flat);
  const int16_t hard[3] = {-900, 0, 1000};
  bool any = false;
  for (int i = 0; i < 50; i++) any = disabled.push(hard, i * 20) || any;
  check(!any, "harsh: disabled");
}

static void testPointClock() {
  check(nextPointTime(1000, 0) == 1000, "point clock: the first point");
  check(nextPointTime(1005, 1000) == 1005, "point clock: a later second");
  check(nextPointTime(1000, 1000) == 1001, "point clock: the same second moves on");
  check(nextPointTime(1000, 1002) == 1003, "point clock: after the points moved on");
  check(nextPointTime(1000, 5000) == 1000, "point clock: a clock set back is right");
}

static void testRetry() {
  RetryPlan plan = {0, 0, 0};
  time_t now = 1000;
  const int minutes[] = {1, 2, 5, 15, 30};
  bool waits = true;
  for (int i = 0; i < 5; i++) {
    retrySchedule(plan, now);
    waits = waits && plan.due == now + minutes[i] * 60;
    now = plan.due;
  }
  check(waits, "retry: 1, 2, 5, 15 and 30 minutes");
  retrySchedule(plan, now);
  check(plan.due == 0, "retry: then the heartbeat");

  // Another wake up before the attempt: its time stays
  RetryPlan waiting = {0, 0, 0};
  retrySchedule(waiting, 1000);
  retrySchedule(waiting, 1010);
  check(waiting.due == 1060 && waiting.step == 1, "retry: an attempt already planned stays");

  // New alarms start again from the short waits, within the total
  int attempts = 5;
  for (int alarm = 0; alarm < 10; alarm++) {
    retryNewAlarm(plan);
    retrySchedule(plan, now);
    if (plan.due != 0) attempts++;
    now += 3600;
  }
  check(attempts == RETRY_MAX_TOTAL, "retry: a limit whatever the alarms");
  retryDelivered(plan);
  retrySchedule(plan, now);
  check(plan.due == now + 60, "retry: after a delivery from the start");
}

static void testSimPin() {
  check(simPinMaySend(false, 3) && simPinMaySend(false, -1), "sim pin: sent the first time");
  check(!simPinMaySend(true, 3) && !simPinMaySend(true, -1), "sim pin: refused once, never again");
  check(!simPinMaySend(false, 1), "sim pin: the last attempt is left");
  check(simPinRefused(3, 2) && simPinRefused(-1, 2), "sim pin: an attempt used is a refusal");
  check(!simPinRefused(3, 3), "sim pin: SIM busy, tried again");
  check(simPinRefused(-1, -1), "sim pin: without the counter, never risked");
}

static void testOptions() {
  HardwareOptions wired = {true, true, true, true, 32, 33, 35, 34, 36, 5.7f, 1.03f, 11900, 11500, 300, 30};
  uint8_t data[OPTIONS_MAX_SIZE] = {0};
  encodeOptions(wired, data);
  HardwareOptions read = {};
  check(decodeOptions(data, OPTIONS_SIZE, read), "options: read back");
  uint8_t again[OPTIONS_SIZE];
  encodeOptions(read, again);
  check(memcmp(data, again, OPTIONS_SIZE) == 0, "options: every field kept");
  check(read.ignitionLow && read.pinAlarm == 36 && read.voltageCalibration == 1.03f && read.alarmEndSec == 30, "options: values");
  check(decodeOptions(data, OPTIONS_SIZE + 5, read), "options: fields of a later version ignored");

  // Refused, with what was there left alone
  HardwareOptions defaults = {false, false, false, false, 32, 33, 35, 34, 36, 5.7f, 1.0f, 11900, 11500, 300, 30};
  read = defaults;
  check(!decodeOptions(data, 0, read) && !decodeOptions(data, OPTIONS_SIZE - 1, read), "options: none or cut");
  data[2] = 5;
  check(!decodeOptions(data, OPTIONS_SIZE, read), "options: ignition on a pin that can't wake up");
  data[2] = 32;
  data[4] = 25;
  check(!decodeOptions(data, OPTIONS_SIZE, read), "options: voltage on ADC2");
  data[4] = 35;
  memset(data + 7, 0xff, 4);
  check(!decodeOptions(data, OPTIONS_SIZE, read) && !read.ignitionLow, "options: a divider that isn't a number");
  // The pin of a circuit not fitted doesn't matter
  HardwareOptions bare = defaults;
  bare.pinAlarm = bare.pinVoltage = bare.pinPowerGood = 255;
  encodeOptions(bare, data);
  check(decodeOptions(data, OPTIONS_SIZE, read) && !read.alarmInput, "options: circuits not fitted");
}

static void testTow() {
  const TowConfig config = {500, 50, 600, 21600};
  uint32_t t = 1000;

  // Shaken where it stands, then moved around a yard: never followed longer
  TowFollow yard(config, t);
  check(!yard.active(t), "tow: not at the start of an alarm");
  yard.push(0, 0, t + 10);
  check(yard.push(120, 60, t + 20) && !yard.active(t + 20), "tow: moved near its place is not carried away");

  // On a lorry for two hours, with a stop of nine minutes
  TowFollow lorry(config, t);
  uint32_t now = t;
  double away = 0;
  bool followed = true;
  for (; now < t + 7200; now += 30) {
    bool stopped = now >= t + 3600 && now < t + 3600 + 540;
    if (!stopped) away += 300;
    lorry.push(away, stopped ? 0 : 300, now);
    if (away >= 500) followed &= lorry.active(now);
  }
  check(followed, "tow: followed while it goes on, over a stop of nine minutes");
  uint32_t last = now - 30;
  // Unloaded: some metres of GNSS noise are not a movement
  check(!lorry.push(away, 20, now + 300) && lorry.active(last + 599), "tow: still followed for ten minutes after the last movement");
  check(!lorry.active(last + 600), "tow: over once it stands for ten minutes");
  check(lorry.push(away + 60, 60, last + 700) && lorry.active(last + 701), "tow: followed again when it leaves");

  // Never without an end, and not without a fix (no position is pushed)
  TowFollow far(config, t);
  for (now = t; now < t + 21600; now += 30) far.push(5000, 300, now);
  check(far.active(t + 21599) && !far.active(t + 21600), "tow: six hours at most");
  TowFollow jammed(config, t);
  jammed.push(600, 600, t + 60);
  check(jammed.active(t + 600) && !jammed.active(t + 660), "tow: without a fix it ends after ten minutes");
}

int main() {
  testTow();
  testStraightRoad();
  testTurn();
  testStandingStill();
  testFlushAndOrder();
  testNmea();
  testCell();
  testSignature();
  testFirmwareVersions();
  testAckWindow();
  testClock();
  testCarAlarm();
  testHarsh();
  testPointClock();
  testRetry();
  testSimPin();
  testOptions();
  printf(failures == 0 ? "ALL PASSED\n" : "%d FAILED\n", failures);
  return failures == 0 ? 0 : 1;
}
