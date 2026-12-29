#include <driver/rtc_io.h>
#include "configurations.h"
#include "car_alarm.h"
#include "clock.h"
#include "connections.h"
#include "coordinates.h"
#include "driving_events.h"
#include "gnss.h"
#include "modem.h"
#include "ota.h"
#include "outbox.h"
#include "point_clock.h"
#include "options.h"
#include "power.h"
#include "retry.h"
#include "spool.h"
#include "tow.h"
#include "track_filter.h"
#include "uplink.h"

using namespace proto;

// --- State kept in RTC memory across deep sleep ---
// Times use the RTC clock (clockNow()), it keeps counting in deep sleep
#define RTC_MAGIC 0x43415237
RTC_DATA_ATTR uint32_t rtcMagic = 0;
RTC_DATA_ATTR time_t rtcHeartbeatDue = 0;
// 0 = motion detection armed, otherwise the time it will be armed
RTC_DATA_ATTR time_t rtcMotionArmAt = 0;
RTC_DATA_ATTR Point rtcLastFix;
RTC_DATA_ATTR time_t rtcLastFixClock = 0;
RTC_DATA_ATTR bool rtcHasFix = false;
// Gravity vector of the parked car, measured at the arming of the motion detection
RTC_DATA_ATTR int16_t rtcTiltReference[3];
RTC_DATA_ATTR bool rtcTiltReferenceValid = false;
RTC_DATA_ATTR time_t rtcTiltCheckDue = 0;
// Commands of the server: live tracking, anti-theft pause and theft mode end at these times (0 = off),
// a position requested with LOCATE is sent at the first wake up with the modem
RTC_DATA_ATTR time_t rtcLiveUntil = 0;
RTC_DATA_ATTR time_t rtcAntitheftPausedUntil = 0;
RTC_DATA_ATTR time_t rtcTheftUntil = 0;
RTC_DATA_ATTR bool rtcLocateRequested = false;
// Last serving cell sent (UTC time, country): with a fix it travels again after
// CELL_WITH_FIX_INTERVAL_SEC or in another country
RTC_DATA_ATTR uint32_t rtcCellSentAt = 0;
RTC_DATA_ATTR uint16_t rtcCellMcc = 0;
// Alarm of the car's own anti-theft (ALARM_INPUT_SENSE), never paused
RTC_DATA_ATTR CarAlarmSession rtcCarAlarm = {0, 0, 0};
// Time of the last point queued: two points never share a second (point_clock.h)
RTC_DATA_ATTR uint32_t rtcLastPointAt = 0;
// Alarms of the tracker that found no position nor time (neither since the power on): they wait
// for the first point, with the ones of the car in rtcCarAlarm.unsent. rtcNoPoint: tried in vain,
// the next attempts follow rtcRetry instead of keeping the tracker awake
RTC_DATA_ATTR uint8_t rtcHeldEvents = 0;
RTC_DATA_ATTR bool rtcNoPoint = false;
// An alarm still in the queue, and when to wake up to try again
RTC_DATA_ATTR bool rtcAlarmQueued = false;
RTC_DATA_ATTR RetryPlan rtcRetry = {0, 0, 0};
// The car supplied the tracker the last time it was told: a cut while awake or paused isn't lost
RTC_DATA_ATTR bool rtcHadPower = true;
// Events seen during an update of the firmware, for the next wake up (right away)
RTC_DATA_ATTR uint8_t rtcPendingEvents = 0;

// Wait for the ACK and the retained commands of the server in the short wake ups
#define REGISTRATION_TIMEOUT_MS 15000
#define COMMANDS_WAIT_MS 1500
// Before the deep sleep: longest wait for the queue to be sent and confirmed (engine off,
// heartbeat, alarm); what isn't confirmed stays in the flash for the next connection
#define SLEEP_FLUSH_MS 30000
// A LOCATE older than this is not executed anymore
#define LOCATE_MAX_AGE_SEC 3600

// Without a fix: how often the modem is checked, and at most how often it's started again (up to
// half a minute without sampling)
#define MODEM_CHECK_INTERVAL_MS 60000UL
#define MODEM_RESTART_INTERVAL_MS 300000UL

#define HEARTBEAT_CRITICAL_BATTERY_SEC 86400
// Before the deep sleep the pulse of the car alarm ends (an active line would wake up at
// once); a line stuck active is checked with the timer instead
#define ALARM_INPUT_IDLE_WAIT_MS 2000
#define ALARM_INPUT_STUCK_CHECK_SEC 15
// Woken up by a pulse: the start of the ESP32 hides its first part, so the next ones of a siren
// are waited for this long and measured in full
#define ALARM_INPUT_WAKE_WATCH_MS 3000

static bool hardwareReady = false;
static bool sensorsReady = false;
static unsigned long nextConnectAttempt = 0;
static unsigned long reconnectDelay = RECONNECT_MIN_DELAY_MS;
// Timestamp of the last point that carried pressure, temperature and voltage
static uint32_t lastEnvironment = 0;
// Last time the modem was asked for the serving cell of a point with a fix
static unsigned long lastCellCheck = 0;

static bool isIgnitionOn() {
  const HardwareOptions &options = hardwareOptions();
  return digitalRead(options.pinIgnition) == (options.ignitionLow ? LOW : HIGH);
}

static bool motionArmed() {
  return rtcMotionArmAt == 0;
}

static bool liveActive() {
  return rtcLiveUntil != 0 && clockNow() < rtcLiveUntil;
}

static bool theftActive() {
  return rtcTheftUntil != 0 && clockNow() < rtcTheftUntil;
}

// Never of a stolen car: the pause may be the one of the thief
static bool antitheftPaused() {
  return !theftActive() && rtcAntitheftPausedUntil != 0 && clockNow() < rtcAntitheftPausedUntil;
}

static bool carAlarmActive() {
  return rtcCarAlarm.since != 0;
}

// The car stopped supplying the tracker since the last call, also while it was awake. During the
// pause of the owner it waits: still cut at its end, it's told then
static bool powerCut() {
  bool present = externalPowerPresent();
  if (antitheftPaused() && !present) return false;
  bool cut = rtcHadPower && !present;
  rtcHadPower = present;
  return cut;
}

// Pulses of the car alarm since the last call: start and end of the alarm wait in
// rtcCarAlarm.unsent for the next point (carAlarmTake)
static void carAlarmPoll() {
  if (!hardwareOptions().alarmInput) return;
  bool wasActive = carAlarmActive();
  carAlarmStep(rtcCarAlarm, carAlarmTakePulse(), clockNow(), hardwareOptions().alarmEndSec);
  if (!wasActive && carAlarmActive()) {
    Serial.println("[CAR ALARM] Sounding");
    // A new alarm: tried at once
    rtcNoPoint = false;
    retryNewAlarm(rtcRetry);
  }
  if (wasActive && !carAlarmActive()) Serial.println("[CAR ALARM] Over");
}

// RTC time when a period of the server (frame time + seconds) ends, 0 when already over
static time_t serverDeadline(uint32_t frameTimestamp, uint32_t seconds) {
  uint32_t end = frameTimestamp + seconds;
  uint32_t now = utcNow();
  if (now == 0) now = frameTimestamp;  // utcFromServer() already ran, defensive
  if (end <= now) return 0;
  return clockNow() + (time_t)(end - now);
}

static CommandResult onCommand(const Command &command, uint32_t frameTimestamp) {
  switch (command.id) {
    case CMD_LIVE:
      if (command.seconds == 0) {
        rtcLiveUntil = 0;
        Serial.println("[COMMAND] Live off");
        return RESULT_OK;
      }
      rtcLiveUntil = serverDeadline(frameTimestamp, command.seconds);
      if (rtcLiveUntil == 0) return RESULT_EXPIRED;
      Serial.printf("[COMMAND] Live for %lds\n", (long)(rtcLiveUntil - clockNow()));
      return RESULT_OK;

    case CMD_ANTITHEFT:
      if (command.seconds == 0) {
        rtcAntitheftPausedUntil = 0;
        Serial.println("[COMMAND] Anti-theft resumed");
        return RESULT_OK;
      }
      rtcAntitheftPausedUntil = serverDeadline(frameTimestamp, command.seconds);
      if (rtcAntitheftPausedUntil == 0) return RESULT_EXPIRED;
      Serial.printf("[COMMAND] Anti-theft paused for %lds\n", (long)(rtcAntitheftPausedUntil - clockNow()));
      return RESULT_OK;

    case CMD_LOCATE:
      if (serverDeadline(frameTimestamp, LOCATE_MAX_AGE_SEC) == 0) return RESULT_EXPIRED;
      rtcLocateRequested = true;
      Serial.println("[COMMAND] Locate");
      return RESULT_OK;

    case CMD_THEFT:
      rtcTheftUntil = command.seconds == 0 ? 0 : serverDeadline(frameTimestamp, command.seconds);
      if (command.seconds != 0 && rtcTheftUntil == 0) return RESULT_EXPIRED;
      Serial.printf("[COMMAND] Theft mode %s\n", rtcTheftUntil ? "on" : "off");
      // The pace of a parked car again (goToSleep() only shortens it)
      if (rtcTheftUntil == 0) rtcHeartbeatDue = clockNow() + HEARTBEAT_PERIOD_SEC;
      return RESULT_OK;
  }
  return RESULT_UNKNOWN_COMMAND;
}

static void ensureSensors() {
  if (sensorsReady) return;
  sensorsReady = true;
  initSensors();
}

static void rememberFix(const Point &point) {
  rtcLastFix = point;
  rtcLastFixClock = clockNow();
  rtcHasFix = true;
}

static void addEvents(Point &point, uint8_t events) {
  if (events == 0) return;
  point.events |= events;
  point.ext |= EXT_EVENTS;
}

// Every event waiting for a point, taken by the point at hand
static uint8_t takeWaitingEvents() {
  uint8_t events = rtcHeldEvents | carAlarmTake(rtcCarAlarm);
  rtcHeldEvents = 0;
  rtcNoPoint = false;
  return events;
}

// Slow changing values are sent at most every ENVIRONMENT_INTERVAL_SEC
static void limitEnvironment(Point &point) {
  bool hasEnvironment = (point.flags & (FLAG_PRESSURE | FLAG_TEMPERATURE)) || (point.ext & EXT_VOLTAGE);
  if (!hasEnvironment) return;

  if (lastEnvironment != 0 && point.timestamp - lastEnvironment < ENVIRONMENT_INTERVAL_SEC) {
    point.flags &= (uint8_t)~(FLAG_PRESSURE | FLAG_TEMPERATURE);
    point.ext &= (uint8_t)~EXT_VOLTAGE;
  } else {
    lastEnvironment = point.timestamp;
  }
}

// Low battery event on the points recorded with the engine off
static void addBatteryEvent(Point &point) {
  if ((point.ext & EXT_VOLTAGE) && point.voltage * 10UL < hardwareOptions().lowBatteryMv) addEvents(point, EVENT_LOW_BATTERY);
}

#if CELL_LOCATION
static void setCell(Point &point, const CellInfo &cell) {
  point.mcc = cell.mcc;
  point.mnc = cell.mnc;
  point.cellArea = cell.area;
  point.cellId = cell.id;
  point.ext |= EXT_CELL;
  rtcCellSentAt = point.timestamp;
  rtcCellMcc = cell.mcc;
}
#endif

// Serving cell: the server estimates the position from it when the GNSS has no fix
static void addCell(Point &point) {
#if CELL_LOCATION
  CellInfo cell;
  if (modemCellInfo(cell)) setCell(point, cell);
#else
  (void)point;
#endif
}

// Serving cell in a point with a fix, only to tell the server the country: every
// CELL_WITH_FIX_INTERVAL_SEC and when the country changes, the modem asked at most every
// CELL_FALLBACK_INTERVAL_SEC
static void addCellWithFix(Point &point) {
#if CELL_LOCATION && CELL_WITH_FIX_INTERVAL_SEC > 0
  if (point.ext & (EXT_CELL | EXT_STALE)) return;
  if (lastCellCheck != 0 && millis() - lastCellCheck < CELL_FALLBACK_INTERVAL_SEC * 1000UL) return;
  lastCellCheck = millis();
  CellInfo cell;
  if (modemCellInfo(cell) && cellWithFixDue(point.timestamp, rtcCellSentAt, rtcCellMcc, cell.mcc, CELL_WITH_FIX_INTERVAL_SEC)) {
    setCell(point, cell);
  }
#else
  (void)point;
#endif
}

// Point without a fix (garage, tunnel, GNSS jammed or broken): the last known position
// marked as stale, with the serving cell and the current readings. Without any fix since
// the power on the position is 0,0 and only the cell locates the car.
static bool stalePosition(Point &point, Status status) {
  uint32_t now = utcNow();
  if (!rtcHasFix && now == 0) return false;

  if (rtcHasFix) {
    point = rtcLastFix;
    if (now == 0) now = rtcLastFix.timestamp + (uint32_t)(clockNow() - rtcLastFixClock);
  } else {
    memset(&point, 0, sizeof(point));
  }
  point.timestamp = now;
  point.flags = status & FLAG_STATUS_MASK;
  if (rtcHasFix && (rtcLastFix.flags & FLAG_ALTITUDE)) point.flags |= FLAG_ALTITUDE;
  point.ext = EXT_STALE;
  point.events = 0;
  addReadings(point);
  addCell(point);
  return true;
}

// Current position, or a stale one when the GNSS has no fix
static bool currentPosition(Point &point, Status status, unsigned long timeoutMs) {
  if (waitForFix(point, status, timeoutMs)) {
    rememberFix(point);
    return true;
  }
  return stalePosition(point, status);
}

static bool modemStarted = false;

static void startModem() {
  modemStarted = modemPowerOn();
  if (!modemStarted) return;
#if GNSS_SOURCE == GNSS_SOURCE_MODEM
  gnssBegin();
#endif

  // The identity of the tracker, once: the modem may be starting again during a trip
  static bool uplinkStarted = false;
  if (uplinkStarted) return;
  ModemInfo info = modemReadInfo();
  if (!uplinkInit(info)) return;
  uplinkStarted = true;

  uplinkSetCommandHandler(onCommand);
  serverBegin(uplinkOnFrame);
}

static void initHardware() {
  if (hardwareReady) return;
  hardwareReady = true;

  ensureSensors();
  clearAccelInterrupt();
  spoolInit();

#if GNSS_SOURCE == GNSS_SOURCE_EXTERNAL
  gnssBegin();
#endif
  startModem();
}

// During a trip or an alarm, without a fix (or without the server, with an external GNSS) for a
// while: a modem that never started, or that restarted by itself (voltage drop), has its GNSS off
static void superviseModem() {
  static unsigned long lastRestart = 0;
  if (modemStarted && modemAlive()) {
#if GNSS_SOURCE == GNSS_SOURCE_MODEM
    if (!modemGnssOn()) {
      Serial.println("[MODEM] GNSS off, turned on again");
      gnssBegin();
    }
#endif
    return;
  }
  if (lastRestart != 0 && millis() - lastRestart < MODEM_RESTART_INTERVAL_MS) return;
  Serial.println("[MODEM] No answer, started again");
  serverDisconnect();
  startModem();
  lastRestart = millis() ? millis() : 1;
}

// One connection attempt at a time with exponential back-off: every attempt costs data.
// Connected means acknowledged: the HELLO authenticates the tracker at every connection.
//
// The search of the network stops everything else: awake for a trip or an alarm it goes by short
// steps, with the samples between one and the next (a road without coverage must not leave holes
// in the track). No data is spent looking for it: tried again soon, without the back-off.
static const unsigned long NETWORK_WAIT_MS = 60000;
static const unsigned long NETWORK_STEP_MS = 2000;
static const unsigned long NETWORK_RETRY_MS = 8000;
static bool networkBySteps = false;
static bool networkSimFirst = false;

static bool ensureConnected() {
  if (uplinkReady()) return true;
  if (millis() < nextConnectAttempt) return false;

  // The last connection worked: the short wait again. An ACK isn't enough, a server that can't save
  // answers it and closes: without the back-off, MBs of handshakes every hour
  if (uplinkTakeServerSaves()) reconnectDelay = RECONNECT_MIN_DELAY_MS;

  bool ready = false;
  if (serverConnect(networkBySteps ? NETWORK_STEP_MS : NETWORK_WAIT_MS, networkSimFirst)) {
    uint32_t now = utcNow();
    uplinkOnConnected(now != 0 ? now : (rtcHasFix ? rtcLastFix.timestamp : 0), theftActive());
    ready = uplinkWaitAck(REGISTRATION_TIMEOUT_MS);
    if (!ready) {
      Serial.println("[UPLINK] No ACK from the server");
      serverFailed();
    }
  }

  if (!ready && networkBySteps && !networkConnected()) {
    nextConnectAttempt = millis() + NETWORK_RETRY_MS;
    return false;
  }

  nextConnectAttempt = millis() + reconnectDelay;
  reconnectDelay = min(reconnectDelay * 2, (unsigned long)RECONNECT_MAX_DELAY_MS);
  return ready;
}

// Queues the points after the ones waiting (chronological order) and sends what it can: they
// leave the queue when the server confirms them (outbox.h)
static void deliver(Point *points, size_t count) {
  if (count == 0) return;
  for (size_t i = 0; i < count; i++) {
    points[i].timestamp = rtcLastPointAt = nextPointTime(points[i].timestamp, rtcLastPointAt);
    if (points[i].events & ~(EVENT_HARSH | EVENT_LOW_BATTERY)) {
      rtcAlarmQueued = true;
      retryNewAlarm(rtcRetry);
    }
  }

  // With points already waiting the loops retry the connection with their back-off
  if (outboxCount() == 0) ensureConnected();
  outboxAdd(points, count);
  outboxPump();
}

// Connection with the ACK of the HELLO: device id at the first boot and server time.
// waitCommands gives time to the pending commands to arrive.
static void connectAndRegister(bool waitCommands) {
  if (!ensureConnected()) return;
  if (waitCommands) uplinkPoll(COMMANDS_WAIT_MS);
}

// Position requested by the server with LOCATE
static void serveLocate(Status status) {
  if (!rtcLocateRequested) return;
  Point point;
  if (currentPosition(point, status, GPS_FIX_TIMEOUT_SEC * 1000UL)) {
    addCellWithFix(point);
    deliver(&point, 1);
    rtcLocateRequested = false;
  }
}

// True when the car was lifted since the arming (tow truck, jack)
static bool checkTilt() {
#if TILT_THRESHOLD_DEG > 0
  if (!rtcTiltReferenceValid) return false;
  ensureSensors();
  int16_t gravity[3];
  if (!readGravity(gravity)) return false;

  float angle = tiltDegrees(rtcTiltReference, gravity);
  Serial.printf("[TILT] %.1f degrees from the parking position\n", angle);
  return angle >= TILT_THRESHOLD_DEG;
#else
  return false;
#endif
}

static void goToSleep() {
  time_t now = clockNow();
  if (rtcMotionArmAt != 0 && rtcMotionArmAt <= now) rtcMotionArmAt = 0;
  if (rtcAntitheftPausedUntil != 0 && rtcAntitheftPausedUntil <= now) rtcAntitheftPausedUntil = 0;
  bool paused = antitheftPaused();
  bool armed = motionArmed() && !paused;

#if TILT_THRESHOLD_DEG > 0
  // The parking position is measured once the car settled (arming delay)
  if (armed && !rtcTiltReferenceValid) {
    ensureSensors();
    rtcTiltReferenceValid = readGravity(rtcTiltReference);
    rtcTiltCheckDue = now + TILT_CHECK_INTERVAL_SEC;
  }
#endif

  // A stolen car tells where it is more often, also with its battery almost flat
  if (theftActive()) {
    time_t due = now + (externalPowerPresent() ? THEFT_PARKED_INTERVAL_SEC : THEFT_BACKUP_INTERVAL_SEC);
    if (due < rtcHeartbeatDue) rtcHeartbeatDue = due;
  }

  // Next timer wake up: heartbeat, arming of the motion detection or tilt check
  time_t wakeAt = rtcHeartbeatDue;
  if (!motionArmed() && rtcMotionArmAt < wakeAt) wakeAt = rtcMotionArmAt;
  if (paused && rtcAntitheftPausedUntil < wakeAt) wakeAt = rtcAntitheftPausedUntil;
#if TILT_THRESHOLD_DEG > 0
  if (armed && rtcTiltReferenceValid && rtcTiltCheckDue < wakeAt) wakeAt = rtcTiltCheckDue;
#endif
  // The car alarm always wakes up: at its pulses, at its end and right away for its events
  // not sent yet. Its pulse ends first: an active line would wake up at once.
  const HardwareOptions &options = hardwareOptions();
  bool alarmLineIdle = carAlarmWaitIdle(ALARM_INPUT_IDLE_WAIT_MS);
  carAlarmPoll();
  if (carAlarmActive() && rtcCarAlarm.lastPulse + options.alarmEndSec < wakeAt) {
    wakeAt = rtcCarAlarm.lastPulse + options.alarmEndSec;
  }
  if (!alarmLineIdle && now + ALARM_INPUT_STUCK_CHECK_SEC < wakeAt) wakeAt = now + ALARM_INPUT_STUCK_CHECK_SEC;
  if (rtcCarAlarm.unsent && !rtcNoPoint) wakeAt = now;
  if (rtcRetry.due != 0 && rtcRetry.due < wakeAt) wakeAt = rtcRetry.due;
  // Cut while awake: the pin can't wake it up any more
  if (rtcPendingEvents || (rtcHadPower && !paused && !externalPowerPresent())) wakeAt = now;
  time_t seconds = wakeAt > now ? wakeAt - now : 1;
  esp_sleep_enable_timer_wakeup((uint64_t)seconds * 1000000ULL);

  // Ignition always wakes up the device
  if (options.ignitionLow) {
    rtc_gpio_pullup_en((gpio_num_t)options.pinIgnition);
    rtc_gpio_pulldown_dis((gpio_num_t)options.pinIgnition);
  }
  esp_sleep_enable_ext0_wakeup((gpio_num_t)options.pinIgnition, options.ignitionLow ? LOW : HIGH);

  uint64_t ext1Mask = 0;
  if (armed) {
    // A latched interrupt would wake up the device immediately
    ensureSensors();
    clearAccelInterrupt();
    ext1Mask |= 1ULL << options.pinAccel;
  }
  // Wakes up when the car stops supplying the tracker (only while it's supplying it,
  // a high level at sleep time would wake up immediately)
  if (options.powerGood && !paused && externalPowerPresent()) ext1Mask |= 1ULL << options.pinPowerGood;
  if (options.alarmInput && alarmLineIdle) ext1Mask |= 1ULL << options.pinAlarm;
  if (ext1Mask) esp_sleep_enable_ext1_wakeup(ext1Mask, ESP_EXT1_WAKEUP_ANY_HIGH);

  Serial.printf("[POWER] Deep sleep for %lds, motion detection %s\n", (long)seconds,
                armed ? "armed" : (paused ? "paused by the owner" : "paused"));
  Serial.flush();
  esp_deep_sleep_start();
}

// During an update of the firmware (minutes): what can't wait for its end. The events go on after
// the deep sleep, which starts at once; the ignition wakes the tracker up by itself
static bool updateInterrupted() {
  carAlarmPoll();
  if (powerCut()) rtcPendingEvents |= EVENT_POWER_LOST;
  if (motionArmed() && !antitheftPaused() && digitalRead(hardwareOptions().pinAccel) == HIGH) {
    rtcPendingEvents |= EVENT_MOTION;
    if (impactDetected()) rtcPendingEvents |= EVENT_CRASH;
    if (checkTilt()) rtcPendingEvents |= EVENT_TILT;
  }
  if (rtcPendingEvents || rtcCarAlarm.unsent) return true;
  if (!isIgnitionOn()) return false;
  delay(200);
  return isIgnitionOn();
}

static void sleepNow() {
  networkBySteps = false;
  if (hardwareReady) {
    // The last points (parking position, heartbeat, alarm) confirmed before closing, within a
    // limit; the RAM is lost in deep sleep: the rest goes to the flash
    if (!outboxFlush(SLEEP_FLUSH_MS)) Serial.printf("[OUTBOX] %u points wait for the next connection\n", (unsigned)outboxCount());
    outboxPersist();
    if (outboxCount() == 0) rtcAlarmQueued = false;
    // An alarm not delivered, or a firmware just installed that must reach the server
    // Neither a position nor the time yet: tried again less and less often, then at the heartbeats
    if (rtcAlarmQueued || otaUnconfirmed() || (rtcNoPoint && (rtcHeldEvents || rtcCarAlarm.unsent))) {
      retrySchedule(rtcRetry, clockNow());
    } else {
      retryDelivered(rtcRetry);
    }
    // A late confirmation would be lost in deep sleep anyway: the update doesn't wait for it
    uplinkForgetInFlight();
  }
  // Firmware update offered by the server: installed before sleeping (reboots on success). Not on a
  // stolen car: minutes without following it, the server offers it again
  if (otaPending() && !theftActive()) {
    if (sensorsReady) clearAccelInterrupt();
    if (otaRun(OTA_MAX_SEC * 1000UL, ensureConnected, updateInterrupted)) {
      otaRestart(antitheftPaused() ? (uint32_t)(rtcAntitheftPausedUntil - clockNow()) : 0);
    }
  }
  if (hardwareReady) prepareForSleep();
  gnssSleep();
  goToSleep();
}

// Deep sleep paths after a motion, tilt or power alarm: tracking already done
static void endAlarm() {
  rtcMotionArmAt = clockNow() + (theftActive() ? THEFT_COOLDOWN_SEC : ALARM_COOLDOWN_SEC);
  // Measured again at the next arming: a car left on a jack doesn't raise alarms forever
  rtcTiltReferenceValid = false;
}

static void runDriving() {
  Serial.println("[MODE] Driving");
  rtcTiltReferenceValid = false;
  // A crash latched before the trip (parked, motion detection paused) is not this trip's. Now: the
  // modem takes up to a minute to connect, and a crash meanwhile is
  ensureSensors();
  impactDetected();
  initHardware();
  networkBySteps = true;
  connectAndRegister(false);

  TrackFilterConfig filterConfig = {
    ADAPTIVE_TOLERANCE_METERS,
    THRESHOLD_DISTANCE,
#if ADAPTIVE_SAMPLING
    ADAPTIVE_MAX_INTERVAL_SEC,
#else
    0,  // Every sample farther than THRESHOLD_DISTANCE is recorded
#endif
    STATIONARY_INTERVAL_SEC
  };
  TrackFilter filter(filterConfig);

  Point batch[BATCH_SIZE];
  size_t batchSize = 0;
  unsigned long batchStartedAt = 0;
  unsigned long lastSample = 0;
  unsigned long lastTheftPoint = 0;
  unsigned long ignitionOffSince = 0;
  unsigned long lastFixAt = millis();
  unsigned long lastStaleAt = 0;
  unsigned long modemGoodAt = millis();
  bool forceSend = false;
  uint8_t pendingEvents = rtcHeldEvents;
  rtcHeldEvents = 0;
  rtcNoPoint = false;

  // Driving style: the gravity of the car standing at the start
  HarshConfig harshConfig = {HARSH_THRESHOLD_MG, HARSH_MIN_MS, 3000};
  HarshDetector harsh(harshConfig);
  int16_t gravity[3];
  if (readGravity(gravity)) harsh.reset(gravity);

  auto record = [&](Point &point) {
    addCellWithFix(point);
    limitEnvironment(point);
    if (batchSize == 0) batchStartedAt = millis();
    batch[batchSize++] = point;
    if (batchSize >= BATCH_SIZE) {
      deliver(batch, batchSize);
      batchSize = 0;
    }
  };

  while (true) {
    gnssPoll();

    // Ignition off, debounced
    if (!isIgnitionOn()) {
      if (ignitionOffSince == 0) ignitionOffSince = millis();
      if (millis() - ignitionOffSince >= IGNITION_DEBOUNCE_MS) break;
    } else {
      ignitionOffSince = 0;
    }

    // The tracker supply was cut while driving
    if (powerCut()) pendingEvents |= EVENT_POWER_LOST;

    // A crash: its point recorded and sent right away. A harsh manoeuvre: on the next point
    if (impactDetected()) {
      pendingEvents |= EVENT_CRASH;
      forceSend = true;
      lastSample = 0;
    }
    int16_t acceleration[3];
    if (readAcceleration(acceleration) && harsh.push(acceleration, millis())) pendingEvents |= EVENT_HARSH;

    // The car alarm starts or ends: its point is recorded and sent right away
    carAlarmPoll();
    if (rtcCarAlarm.unsent) {
      pendingEvents |= carAlarmTake(rtcCarAlarm);
      forceSend = true;
      lastSample = 0;
    }

    // Offline queue, confirmations, commands
    if (ensureConnected()) outboxPump();
    if (rtcLocateRequested) {
      // LOCATE: the next sample is recorded and sent right away
      rtcLocateRequested = false;
      forceSend = true;
      lastSample = 0;
    }

    if (millis() - lastSample >= SAMPLE_INTERVAL_MS) {
      lastSample = millis();

      // Stolen: at least a point sent every THEFT_SAMPLE_INTERVAL_MS, the route goes on around it
      if (theftActive() && (lastTheftPoint == 0 || millis() - lastTheftPoint >= THEFT_SAMPLE_INTERVAL_MS)) {
        lastTheftPoint = millis();
        forceSend = true;
      }
      bool live = liveActive() || forceSend;
      Point point;
      bool fix = samplePoint(point, MOVING);
      if (GNSS_SOURCE == GNSS_SOURCE_MODEM ? fix : uplinkReady()) modemGoodAt = millis();
      if (millis() - modemGoodAt >= MODEM_CHECK_INTERVAL_MS) {
        superviseModem();
        modemGoodAt = millis();
      }
      if (fix) {
        rememberFix(point);
        lastFixAt = millis();
        Point out;
        if (pendingEvents) {
          // An event is always recorded, and restarts the route from its point; before a
          // harsh manoeuvre the sample before it too (the speed before tells what it was)
          Point before;
          if ((pendingEvents & EVENT_HARSH) && filter.flush(before)) record(before);
          addEvents(point, pendingEvents);
          pendingEvents = 0;
          filter.reset();
        }
        if (live) {
          // Somebody is watching: every sample, the filter restarts from it
          filter.reset();
          Point ignored;
          filter.push(point, ignored);
          record(point);
          forceSend = false;
        } else if (filter.push(point, out)) {
          record(out);
        }
      } else if (millis() - lastFixAt >= CELL_FALLBACK_INTERVAL_SEC * 1000UL &&
                 (lastStaleAt == 0 || millis() - lastStaleAt >= CELL_FALLBACK_INTERVAL_SEC * 1000UL)) {
        // No fix for a while (tunnel, underground car park, GNSS jammed): the serving
        // cell keeps an approximate track
        lastStaleAt = millis();
        if (stalePosition(point, MOVING)) {
          addEvents(point, pendingEvents);
          pendingEvents = 0;
          record(point);
        }
      }

      // Partial batch: the position must not get too old on the map (live: right away)
      if (batchSize > 0 && (live || millis() - batchStartedAt >= BATCH_MAX_DELAY_SEC * 1000UL)) {
        deliver(batch, batchSize);
        batchSize = 0;
      }
    }

    delay(20);
  }

  Serial.println("[POWER] Ignition off");

  // End of the route and parking position, flushed with the pending points
  Point last;
  if (filter.flush(last)) record(last);

  Point parking;
  // Also in the second of the last sample: deliver() gives it the next one
  if (currentPosition(parking, ENGINE_OFF, 3000)) {
    lastEnvironment = 0;  // Always with the environment values
    addBatteryEvent(parking);
    addEvents(parking, pendingEvents);
    pendingEvents = 0;
    record(parking);
  }
  // Events still without a point: they wait for the next one
  if (pendingEvents) {
    rtcCarAlarm.unsent |= pendingEvents & (EVENT_CAR_ALARM | EVENT_CAR_ALARM_END);
    rtcHeldEvents = pendingEvents & ~(EVENT_CAR_ALARM | EVENT_CAR_ALARM_END | EVENT_HARSH);
    rtcNoPoint = true;
  }
  deliver(batch, batchSize);
  // sleepNow() waits for the confirmation of these points before closing the connection

  time_t now = clockNow();
  rtcHeartbeatDue = now + HEARTBEAT_PERIOD_SEC;
  rtcMotionArmAt = now + ALARM_ARM_DELAY_SEC;
  sleepNow();
}

static void runHeartbeat() {
  Serial.println("[MODE] Heartbeat");
  rtcRetry.total = 0;
  rtcHeartbeatDue = clockNow() + HEARTBEAT_PERIOD_SEC;

  initHardware();
  connectAndRegister(true);
  rtcLocateRequested = false;  // The heartbeat position answers it

  Point point;
  if (currentPosition(point, HEARTBEAT, GPS_FIX_TIMEOUT_SEC * 1000UL)) {
    addCellWithFix(point);
    addBatteryEvent(point);
    // Battery almost flat: the engine start matters more than the heartbeats
    if ((point.ext & EXT_VOLTAGE) && point.voltage * 10UL < hardwareOptions().criticalBatteryMv) {
      rtcHeartbeatDue = clockNow() + HEARTBEAT_CRITICAL_BATTERY_SEC;
    }
    addEvents(point, takeWaitingEvents());
    deliver(&point, 1);
  }
  // The offline queue is sent and confirmed by sleepNow()
}

// True when the tracker itself raised an alarm (not only the car): events, or what it found since
static bool runAlarm(uint8_t events) {
  Serial.printf("[MODE] Alarm! Events 0x%02x\n", (unsigned)events);

  initHardware();
  networkSimFirst = true;
  connectAndRegister(true);
  networkBySteps = true;
  // The owner paused the anti-theft (commands just received): no tracking, unless the car
  // alarm sounds (never paused)
  if (antitheftPaused()) {
    // A supply still cut at the end of the pause is told then (powerCut)
    if (events & EVENT_POWER_LOST) rtcHadPower = true;
    events = 0;
    if (!carAlarmActive() && rtcCarAlarm.unsent == 0) {
      Serial.println("[ALARM] Anti-theft paused by the owner, ignored");
      return true;
    }
  }

  // The events go on the next point sent, the ones of the car alarm as they arrive
  uint8_t pending = events;
  uint8_t raised = events;
  auto send = [&](Point &point) {
    addEvents(point, pending | takeWaitingEvents());
    pending = 0;
    addCellWithFix(point);
    deliver(&point, 1);
  };

  // Where the car was parked: the last fix before the alarm
  Point parked = rtcLastFix;
  bool hasParked = rtcHasFix;
  const TowConfig towConfig = {TOW_DISTANCE_METERS, ALARM_MOVE_METERS, TOW_STILL_SEC, TOW_MAX_TRACK_SEC};
  TowFollow tow(towConfig, (uint32_t)clockNow());
  auto towed = [&]() { return !antitheftPaused() && tow.active((uint32_t)clockNow()); };

  Point start;
  bool hasStart = currentPosition(start, ALARM, 20000);
  if (hasStart) send(start);

  // Follows the car while it moves or its alarm sounds, up to ALARM_MAX_TRACK_SEC; longer when it
  // is carried away (tow.h)
  unsigned long begin = millis();
  unsigned long trackUntil = begin + ALARM_TRACK_SEC * 1000UL;
  unsigned long maxUntil = begin + ALARM_MAX_TRACK_SEC * 1000UL;
  unsigned long lastSample = millis();
  bool sampleNow = false;
  uint8_t carAlarmSeen = 0;

  while ((long)(millis() - trackUntil) < 0 || (carAlarmActive() && (long)(millis() - maxUntil) < 0) || towed()) {
    // The owner started the engine
    if (isIgnitionOn()) return raised != 0;

    gnssPoll();
    if (ensureConnected()) outboxPump();

    // Start or end of the car alarm: a point right away (then at the usual interval when it
    // finds no position)
    carAlarmPoll();
    if (rtcCarAlarm.unsent != carAlarmSeen) {
      carAlarmSeen = rtcCarAlarm.unsent;
      if (carAlarmSeen) sampleNow = true;
    }

    // The supply cut after the first alarm (hood opened, then the battery)
    if (!(raised & EVENT_POWER_LOST) && powerCut()) {
      raised |= EVENT_POWER_LOST;
      pending |= EVENT_POWER_LOST;
      sampleNow = true;
    }

    bool longTow = (long)(millis() - maxUntil) >= 0;
    unsigned long interval = liveActive() ? SAMPLE_INTERVAL_MS
                             : !longTow ? ALARM_SAMPLE_INTERVAL_MS
                             : theftActive() ? THEFT_SAMPLE_INTERVAL_MS : TOW_SAMPLE_INTERVAL_MS;
    if (sampleNow || millis() - lastSample >= interval) {
      sampleNow = false;
      lastSample = millis();
      // A lift that starts with a shock tilts the car only now
      if (!(raised & EVENT_TILT) && motionArmed() && !antitheftPaused() && checkTilt()) {
        raised |= EVENT_TILT;
        pending |= EVENT_TILT;
      }
      Point point;
      bool fix = samplePoint(point, ALARM);
      if (!fix && stalePosition(point, ALARM)) {
        // Without a fix the cell may still follow a car loaded on a truck
        if (!hasStart) {
          hasStart = true;
          start = point;
        }
        send(point);
      }
      if (fix) {
        rememberFix(point);
        if (!hasStart) {
          start = point;
          hasStart = true;
        } else if (tow.push(hasParked ? distanceMeters(parked, point) : 0, distanceMeters(start, point), (uint32_t)clockNow())) {
          if ((long)(millis() - maxUntil) < 0) trackUntil = min(millis() + ALARM_TRACK_SEC * 1000UL, maxUntil);
          start = point;
        }
        if (!hasParked) {
          hasParked = true;
          parked = point;
        }
        send(point);
      }
    }
    delay(50);
  }
  // Neither a position nor the time all along: the events wait for them, the tracker sleeps
  if (pending || rtcCarAlarm.unsent) {
    rtcHeldEvents |= pending;
    rtcNoPoint = true;
  }
  return raised != 0;
}

// Only the connection: the queue leaves in sleepNow(). A firmware just installed is confirmed by its
// first ACK, or goes back to the previous one
static void runRetry() {
  Serial.println("[MODE] Delivery of what is waiting");
  initHardware();
  connectAndRegister(true);
  if (!uplinkReady()) otaAttemptFailed();
}

// Events outside a tracking: the end of the car alarm, or an alarm that found no point
static void runWaitingEvents() {
  Serial.println("[MODE] Waiting events");
  initHardware();
  connectAndRegister(false);
  Point point;
  if (currentPosition(point, ALARM, 20000)) {
    addCellWithFix(point);
    addEvents(point, takeWaitingEvents());
    deliver(&point, 1);
  } else {
    rtcNoPoint = true;
  }
}

void setup() {
  Serial.begin(115200);

  const HardwareOptions &options = hardwareOptions();
  pinMode(options.pinIgnition, options.ignitionLow ? INPUT_PULLUP : INPUT);
  pinMode(options.pinAccel, INPUT);
  powerInit();
  carAlarmInit();

  esp_sleep_wakeup_cause_t cause = esp_sleep_get_wakeup_cause();
  if (cause == ESP_SLEEP_WAKEUP_UNDEFINED || rtcMagic != RTC_MAGIC) {
    // Power on: clean RTC state
    rtcMagic = RTC_MAGIC;
    clockReset();
    rtcHasFix = false;
    rtcTiltReferenceValid = false;
    rtcLiveUntil = 0;
    rtcAntitheftPausedUntil = 0;
    rtcTheftUntil = 0;  // The server sends it again: FEATURE_THEFT_ACTIVE is missing in the HELLO
    rtcLocateRequested = false;
    rtcCarAlarm = CarAlarmSession{0, 0, 0};
    rtcHeartbeatDue = clockNow() + HEARTBEAT_PERIOD_SEC;
    rtcMotionArmAt = clockNow() + ALARM_ARM_DELAY_SEC;
    rtcLastPointAt = 0;
    rtcAlarmQueued = false;
    rtcRetry = RetryPlan{0, 0, 0};
    rtcHadPower = externalPowerPresent();
    rtcPendingEvents = 0;
    rtcHeldEvents = 0;
    rtcNoPoint = false;
    // Rebooted by an update: the pause of the owner goes on
    uint32_t pause = otaTakePause();
    if (pause != 0) rtcAntitheftPausedUntil = clockNow() + pause;
    // A firmware just installed connects right away
    if (otaUnconfirmed()) rtcRetry.due = clockNow();
    printVariables();
  }

  if (isIgnitionOn()) {
    runDriving();  // Never returns: sleeps at the engine off
  }

  uint8_t events = rtcPendingEvents;
  rtcPendingEvents = 0;
  uint64_t pins = cause == ESP_SLEEP_WAKEUP_EXT1 ? esp_sleep_get_ext1_wakeup_status() : 0;
  // Woken up by the car alarm: a pulse must last ALARM_INPUT_MIN_PULSE_MS, noise otherwise
  if (options.alarmInput && (pins & (1ULL << options.pinAlarm))) {
    unsigned long start = millis();
    while (!carAlarmPulsePending() && millis() - start < ALARM_INPUT_WAKE_WATCH_MS) delay(10);
  }
  carAlarmPoll();
  if (powerCut()) events |= EVENT_POWER_LOST;
  if (cause == ESP_SLEEP_WAKEUP_EXT1) {
    if ((pins & (1ULL << options.pinAccel)) && motionArmed()) {
      events |= EVENT_MOTION;
      // Hit while parked (latched by the accelerometer, read before its setup): sent at once like
      // the motion
      if (impactBeforeInit()) events |= EVENT_CRASH;
      if (checkTilt()) events |= EVENT_TILT;
    }
  } else if (cause == ESP_SLEEP_WAKEUP_TIMER && motionArmed() && rtcTiltReferenceValid &&
             clockNow() >= rtcTiltCheckDue) {
    rtcTiltCheckDue = clockNow() + TILT_CHECK_INTERVAL_SEC;
    if (checkTilt()) events |= EVENT_TILT;
  }
  // The pause of the owner stops the alarms of the tracker, never the one of the car
  if (antitheftPaused()) events = 0;

  bool retryDue = rtcRetry.due != 0 && clockNow() >= rtcRetry.due;
  if (events || ((rtcCarAlarm.unsent & EVENT_CAR_ALARM) && !rtcNoPoint)) {
    bool raised = runAlarm(events);
    if (isIgnitionOn()) runDriving();
    if (raised) endAlarm();
  } else if ((rtcCarAlarm.unsent || rtcHeldEvents) && (!rtcNoPoint || retryDue)) {
    runWaitingEvents();
  } else if (cause == ESP_SLEEP_WAKEUP_TIMER && clockNow() >= rtcHeartbeatDue) {
    runHeartbeat();
  } else if (retryDue) {
    runRetry();
  }
  if (hardwareReady) serveLocate(HEARTBEAT);

  // Timer wake ups for the arming or the tilt check end here, without the modem
  sleepNow();
}

void loop() {
  // Unreachable: every path of setup() ends in deep sleep
}
