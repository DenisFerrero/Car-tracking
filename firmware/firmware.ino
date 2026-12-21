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
#include "power.h"
#include "spool.h"
#include "track_filter.h"
#include "uplink.h"

using namespace proto;

// --- State kept in RTC memory across deep sleep ---
// Times use the RTC clock (clockNow()), it keeps counting in deep sleep
#define RTC_MAGIC 0x43415234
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
// Commands of the server: live tracking and anti-theft pause end at these times (0 = off),
// a position requested with LOCATE is sent at the first wake up with the modem
RTC_DATA_ATTR time_t rtcLiveUntil = 0;
RTC_DATA_ATTR time_t rtcAntitheftPausedUntil = 0;
RTC_DATA_ATTR bool rtcLocateRequested = false;
// Last serving cell sent (UTC time, country): with a fix it travels again after
// CELL_WITH_FIX_INTERVAL_SEC or in another country
RTC_DATA_ATTR uint32_t rtcCellSentAt = 0;
RTC_DATA_ATTR uint16_t rtcCellMcc = 0;
// Alarm of the car's own anti-theft (ALARM_INPUT_SENSE), never paused
RTC_DATA_ATTR CarAlarmSession rtcCarAlarm = {0, 0, 0};

// Wait for the ACK and the retained commands of the server in the short wake ups
#define REGISTRATION_TIMEOUT_MS 15000
#define COMMANDS_WAIT_MS 1500
// Before the deep sleep: longest wait for the queue to be sent and confirmed (engine off,
// heartbeat, alarm); what isn't confirmed stays in the flash for the next connection
#define SLEEP_FLUSH_MS 30000
// A LOCATE older than this is not executed anymore
#define LOCATE_MAX_AGE_SEC 3600

#if VEHICLE_VOLTAGE_SENSE
#define HEARTBEAT_CRITICAL_BATTERY_SEC 86400
#endif
#if ALARM_INPUT_SENSE
// Before the deep sleep the pulse of the car alarm ends (an active line would wake up at
// once); a line stuck active is checked with the timer instead
#define ALARM_INPUT_IDLE_WAIT_MS 2000
#define ALARM_INPUT_STUCK_CHECK_SEC 15
#endif

static bool hardwareReady = false;
static bool sensorsReady = false;
static unsigned long nextConnectAttempt = 0;
static unsigned long reconnectDelay = RECONNECT_MIN_DELAY_MS;
// Timestamp of the last point that carried pressure, temperature and voltage
static uint32_t lastEnvironment = 0;
// Last time the modem was asked for the serving cell of a point with a fix
static unsigned long lastCellCheck = 0;

static bool isIgnitionOn() {
  return digitalRead(PIN_IGNITION_SENSE) == IGNITION_ACTIVE_LEVEL;
}

static bool motionArmed() {
  return rtcMotionArmAt == 0;
}

static bool liveActive() {
  return rtcLiveUntil != 0 && clockNow() < rtcLiveUntil;
}

static bool antitheftPaused() {
  return rtcAntitheftPausedUntil != 0 && clockNow() < rtcAntitheftPausedUntil;
}

static bool carAlarmActive() {
  return rtcCarAlarm.since != 0;
}

// Pulses of the car alarm since the last call: start and end of the alarm wait in
// rtcCarAlarm.unsent for the next point (carAlarmTake)
static void carAlarmPoll() {
#if ALARM_INPUT_SENSE
  bool wasActive = carAlarmActive();
  carAlarmStep(rtcCarAlarm, carAlarmTakePulse(), clockNow(), ALARM_INPUT_END_SEC);
  if (!wasActive && carAlarmActive()) Serial.println("[CAR ALARM] Sounding");
  if (wasActive && !carAlarmActive()) Serial.println("[CAR ALARM] Over");
#endif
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
#if VEHICLE_VOLTAGE_SENSE
  if ((point.ext & EXT_VOLTAGE) && point.voltage * 10UL < LOW_BATTERY_MV) addEvents(point, EVENT_LOW_BATTERY);
#else
  (void)point;
#endif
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

static void initHardware() {
  if (hardwareReady) return;
  hardwareReady = true;

  ensureSensors();
  clearAccelInterrupt();
  spoolInit();

#if GNSS_SOURCE == GNSS_SOURCE_EXTERNAL
  gnssBegin();
#endif
  if (!modemPowerOn()) return;
#if GNSS_SOURCE == GNSS_SOURCE_MODEM
  gnssBegin();
#endif

  ModemInfo info = modemReadInfo();
  if (!uplinkInit(info)) return;

  uplinkSetCommandHandler(onCommand);
  serverBegin(uplinkOnFrame);
}

// One connection attempt at a time with exponential back-off: every attempt costs data.
// Connected means acknowledged: the HELLO authenticates the tracker at every connection.
static bool ensureConnected() {
  if (uplinkReady()) return true;
  if (millis() < nextConnectAttempt) return false;

  if (serverConnect()) {
    uint32_t now = utcNow();
    uplinkOnConnected(now != 0 ? now : (rtcHasFix ? rtcLastFix.timestamp : 0));
    if (uplinkWaitAck(REGISTRATION_TIMEOUT_MS)) {
      reconnectDelay = RECONNECT_MIN_DELAY_MS;
      return true;
    }
    Serial.println("[UPLINK] No ACK from the server");
    serverDisconnect();
  }

  nextConnectAttempt = millis() + reconnectDelay;
  reconnectDelay = min(reconnectDelay * 2, (unsigned long)RECONNECT_MAX_DELAY_MS);
  return false;
}

// Queues the points after the ones waiting (chronological order) and sends what it can: they
// leave the queue when the server confirms them (outbox.h)
static void deliver(const Point *points, size_t count) {
  if (count == 0) return;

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

  // Next timer wake up: heartbeat, arming of the motion detection or tilt check
  time_t wakeAt = rtcHeartbeatDue;
  if (!motionArmed() && rtcMotionArmAt < wakeAt) wakeAt = rtcMotionArmAt;
  if (paused && rtcAntitheftPausedUntil < wakeAt) wakeAt = rtcAntitheftPausedUntil;
#if TILT_THRESHOLD_DEG > 0
  if (armed && rtcTiltReferenceValid && rtcTiltCheckDue < wakeAt) wakeAt = rtcTiltCheckDue;
#endif
#if ALARM_INPUT_SENSE
  // The car alarm always wakes up: at its pulses, at its end and right away for its events
  // not sent yet. Its pulse ends first: an active line would wake up at once.
  bool alarmLineIdle = carAlarmWaitIdle(ALARM_INPUT_IDLE_WAIT_MS);
  carAlarmPoll();
  if (carAlarmActive() && rtcCarAlarm.lastPulse + ALARM_INPUT_END_SEC < wakeAt) {
    wakeAt = rtcCarAlarm.lastPulse + ALARM_INPUT_END_SEC;
  }
  if (!alarmLineIdle && now + ALARM_INPUT_STUCK_CHECK_SEC < wakeAt) wakeAt = now + ALARM_INPUT_STUCK_CHECK_SEC;
  if (rtcCarAlarm.unsent) wakeAt = now;
#endif
  time_t seconds = wakeAt > now ? wakeAt - now : 1;
  esp_sleep_enable_timer_wakeup((uint64_t)seconds * 1000000ULL);

  // Ignition always wakes up the device
#if IGNITION_ACTIVE_LEVEL == LOW
  rtc_gpio_pullup_en((gpio_num_t)PIN_IGNITION_SENSE);
  rtc_gpio_pulldown_dis((gpio_num_t)PIN_IGNITION_SENSE);
#endif
  esp_sleep_enable_ext0_wakeup((gpio_num_t)PIN_IGNITION_SENSE, IGNITION_ACTIVE_LEVEL);

  uint64_t ext1Mask = 0;
  if (armed) {
    // A latched interrupt would wake up the device immediately
    ensureSensors();
    clearAccelInterrupt();
    ext1Mask |= 1ULL << PIN_ACCEL_INT;
  }
#if POWER_GOOD_SENSE
  // Wakes up when the car stops supplying the tracker (only while it's supplying it,
  // a high level at sleep time would wake up immediately)
  if (!paused && externalPowerPresent()) ext1Mask |= 1ULL << PIN_POWER_GOOD;
#endif
#if ALARM_INPUT_SENSE
  if (alarmLineIdle) ext1Mask |= 1ULL << PIN_ALARM_INPUT;
#endif
  if (ext1Mask) esp_sleep_enable_ext1_wakeup(ext1Mask, ESP_EXT1_WAKEUP_ANY_HIGH);

  Serial.printf("[POWER] Deep sleep for %lds, motion detection %s\n", (long)seconds,
                armed ? "armed" : (paused ? "paused by the owner" : "paused"));
  Serial.flush();
  esp_deep_sleep_start();
}

static void sleepNow() {
  if (hardwareReady) {
    // The last points (parking position, heartbeat, alarm) confirmed before closing, within a
    // limit; the RAM is lost in deep sleep: the rest goes to the flash
    if (!outboxFlush(SLEEP_FLUSH_MS)) Serial.printf("[OUTBOX] %u points wait for the next connection\n", (unsigned)outboxCount());
    outboxPersist();
    // A late confirmation would be lost in deep sleep anyway: the update doesn't wait for it
    uplinkForgetInFlight();
  }
  // Firmware update offered by the server: installed before sleeping (reboots on success)
  if (otaPending()) otaRun(OTA_MAX_SEC * 1000UL, ensureConnected);
  if (hardwareReady) prepareForSleep();
  gnssSleep();
  goToSleep();
}

// Deep sleep paths after a motion, tilt or power alarm: tracking already done
static void endAlarm() {
  rtcMotionArmAt = clockNow() + ALARM_COOLDOWN_SEC;
  // Measured again at the next arming: a car left on a jack doesn't raise alarms forever
  rtcTiltReferenceValid = false;
}

static void runDriving() {
  Serial.println("[MODE] Driving");
  rtcTiltReferenceValid = false;
  initHardware();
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
  uint32_t lastRecorded = 0;
  unsigned long lastSample = 0;
  unsigned long ignitionOffSince = 0;
  unsigned long lastFixAt = millis();
  unsigned long lastStaleAt = 0;
  bool forceSend = false;
  uint8_t pendingEvents = 0;
  bool hadPower = externalPowerPresent();

  // Driving style and crashes: the gravity of the car standing at the start; a crash latched
  // before the trip (parked, motion detection paused) is not this trip's
  HarshConfig harshConfig = {HARSH_THRESHOLD_MG, HARSH_MIN_MS, 3000};
  HarshDetector harsh(harshConfig);
  int16_t gravity[3];
  if (readGravity(gravity)) harsh.reset(gravity);
  impactDetected();

  auto record = [&](Point &point) {
    addCellWithFix(point);
    limitEnvironment(point);
    lastRecorded = point.timestamp;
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
    bool hasPower = externalPowerPresent();
    if (hadPower && !hasPower && !antitheftPaused()) pendingEvents |= EVENT_POWER_LOST;
    hadPower = hasPower;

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

      bool live = liveActive() || forceSend;
      Point point;
      if (samplePoint(point, MOVING)) {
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
  if (currentPosition(parking, ENGINE_OFF, 3000) && parking.timestamp > lastRecorded) {
    lastEnvironment = 0;  // Always with the environment values
    addBatteryEvent(parking);
    addEvents(parking, pendingEvents);
    pendingEvents = 0;
    record(parking);
  }
  // Car alarm events still without a point: sent at the next wake up
  rtcCarAlarm.unsent |= pendingEvents & (EVENT_CAR_ALARM | EVENT_CAR_ALARM_END);
  deliver(batch, batchSize);
  // sleepNow() waits for the confirmation of these points before closing the connection

  time_t now = clockNow();
  rtcHeartbeatDue = now + HEARTBEAT_PERIOD_SEC;
  rtcMotionArmAt = now + ALARM_ARM_DELAY_SEC;
  sleepNow();
}

static void runHeartbeat() {
  Serial.println("[MODE] Heartbeat");
  rtcHeartbeatDue = clockNow() + HEARTBEAT_PERIOD_SEC;

  initHardware();
  connectAndRegister(true);
  rtcLocateRequested = false;  // The heartbeat position answers it

  Point point;
  if (currentPosition(point, HEARTBEAT, GPS_FIX_TIMEOUT_SEC * 1000UL)) {
    addCellWithFix(point);
    addBatteryEvent(point);
#if VEHICLE_VOLTAGE_SENSE
    // Battery almost flat: the engine start matters more than the heartbeats
    if ((point.ext & EXT_VOLTAGE) && point.voltage * 10UL < CRITICAL_BATTERY_MV) {
      rtcHeartbeatDue = clockNow() + HEARTBEAT_CRITICAL_BATTERY_SEC;
    }
#endif
    deliver(&point, 1);
  }
  // The offline queue is sent and confirmed by sleepNow()
}

static void runAlarm(uint8_t events) {
  Serial.printf("[MODE] Alarm! Events 0x%02x\n", (unsigned)events);

  initHardware();
  connectAndRegister(true);
  // The owner paused the anti-theft (commands just received): no tracking, unless the car
  // alarm sounds (never paused)
  if (antitheftPaused()) {
    events = 0;
    if (!carAlarmActive() && rtcCarAlarm.unsent == 0) {
      Serial.println("[ALARM] Anti-theft paused by the owner, ignored");
      return;
    }
  }

  // The events go on the next point sent, the ones of the car alarm as they arrive
  uint8_t pending = events;
  auto send = [&](Point &point) {
    addEvents(point, pending | carAlarmTake(rtcCarAlarm));
    pending = 0;
    addCellWithFix(point);
    deliver(&point, 1);
  };

  Point start;
  bool hasStart = currentPosition(start, ALARM, 20000);
  if (hasStart) send(start);

  // Follows the car while it moves or its alarm sounds, up to ALARM_MAX_TRACK_SEC
  unsigned long begin = millis();
  unsigned long trackUntil = begin + ALARM_TRACK_SEC * 1000UL;
  unsigned long maxUntil = begin + ALARM_MAX_TRACK_SEC * 1000UL;
  unsigned long lastSample = millis();
  bool sampleNow = false;
  uint8_t carAlarmSeen = 0;

  while ((long)(millis() - trackUntil) < 0 || (carAlarmActive() && (long)(millis() - maxUntil) < 0)) {
    // The owner started the engine
    if (isIgnitionOn()) return;

    gnssPoll();
    if (ensureConnected()) outboxPump();

    // Start or end of the car alarm: a point right away (then at the usual interval when it
    // finds no position)
    carAlarmPoll();
    if (rtcCarAlarm.unsent != carAlarmSeen) {
      carAlarmSeen = rtcCarAlarm.unsent;
      if (carAlarmSeen) sampleNow = true;
    }

    unsigned long interval = liveActive() ? SAMPLE_INTERVAL_MS : ALARM_SAMPLE_INTERVAL_MS;
    if (sampleNow || millis() - lastSample >= interval) {
      sampleNow = false;
      lastSample = millis();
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
        } else if (distanceMeters(start, point) >= ALARM_MOVE_METERS) {
          trackUntil = min(millis() + ALARM_TRACK_SEC * 1000UL, maxUntil);
          start = point;
        }
        send(point);
      }
    }
    delay(50);
  }
}

// Car alarm events outside a tracking: its end, or a start that found no point
static void runCarAlarmEvents() {
  Serial.println("[MODE] Car alarm events");
  initHardware();
  connectAndRegister(false);
  // Taken anyway: without any position (no fix since the power on, no server) they're lost
  // instead of waking up the tracker again and again
  uint8_t events = carAlarmTake(rtcCarAlarm);
  Point point;
  if (currentPosition(point, ALARM, 20000)) {
    addCellWithFix(point);
    addEvents(point, events);
    deliver(&point, 1);
  }
}

void setup() {
  Serial.begin(115200);

#if IGNITION_ACTIVE_LEVEL == LOW
  pinMode(PIN_IGNITION_SENSE, INPUT_PULLUP);
#else
  pinMode(PIN_IGNITION_SENSE, INPUT);
#endif
  pinMode(PIN_ACCEL_INT, INPUT);
  powerInit();
#if ALARM_INPUT_SENSE
  carAlarmInit();
#endif

  esp_sleep_wakeup_cause_t cause = esp_sleep_get_wakeup_cause();
  if (cause == ESP_SLEEP_WAKEUP_UNDEFINED || rtcMagic != RTC_MAGIC) {
    // Power on: clean RTC state
    rtcMagic = RTC_MAGIC;
    clockReset();
    rtcHasFix = false;
    rtcTiltReferenceValid = false;
    rtcLiveUntil = 0;
    rtcAntitheftPausedUntil = 0;
    rtcLocateRequested = false;
    rtcCarAlarm = CarAlarmSession{0, 0, 0};
    rtcHeartbeatDue = clockNow() + HEARTBEAT_PERIOD_SEC;
    rtcMotionArmAt = clockNow() + ALARM_ARM_DELAY_SEC;
    printVariables();
  }

  if (isIgnitionOn()) {
    runDriving();  // Never returns: sleeps at the engine off
  }

  uint8_t events = 0;
  uint64_t pins = cause == ESP_SLEEP_WAKEUP_EXT1 ? esp_sleep_get_ext1_wakeup_status() : 0;
#if ALARM_INPUT_SENSE
  // Woken up by the car alarm: the pulse must last ALARM_INPUT_MIN_PULSE_MS, noise otherwise
  if (pins & (1ULL << PIN_ALARM_INPUT)) {
    unsigned long start = millis();
    while (!carAlarmPulsePending() && carAlarmLineActive() && millis() - start < ALARM_INPUT_MIN_PULSE_MS + 100) delay(10);
  }
  carAlarmPoll();
#endif
  if (cause == ESP_SLEEP_WAKEUP_EXT1) {
#if POWER_GOOD_SENSE
    if ((pins & (1ULL << PIN_POWER_GOOD)) && !externalPowerPresent()) events |= EVENT_POWER_LOST;
#endif
    if ((pins & (1ULL << PIN_ACCEL_INT)) && motionArmed()) {
      events |= EVENT_MOTION;
      // Hit while parked (latched by the accelerometer): sent at once like the motion
      if (impactDetected()) events |= EVENT_CRASH;
      if (checkTilt()) events |= EVENT_TILT;
    }
  } else if (cause == ESP_SLEEP_WAKEUP_TIMER && motionArmed() && rtcTiltReferenceValid &&
             clockNow() >= rtcTiltCheckDue) {
    rtcTiltCheckDue = clockNow() + TILT_CHECK_INTERVAL_SEC;
    if (checkTilt()) events |= EVENT_TILT;
  }
  // The pause of the owner stops the alarms of the tracker, never the one of the car
  if (antitheftPaused()) events = 0;

  if (events || (rtcCarAlarm.unsent & EVENT_CAR_ALARM)) {
    runAlarm(events);
    if (isIgnitionOn()) runDriving();
    if (events) endAlarm();
  } else if (rtcCarAlarm.unsent) {
    runCarAlarmEvents();
  } else if (cause == ESP_SLEEP_WAKEUP_TIMER && clockNow() >= rtcHeartbeatDue) {
    runHeartbeat();
  }
  if (hardwareReady) serveLocate(HEARTBEAT);

  // Timer wake ups for the arming or the tilt check end here, without the modem
  sleepNow();
}

void loop() {
  // Unreachable: every path of setup() ends in deep sleep
}
