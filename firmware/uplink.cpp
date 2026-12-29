#include "uplink.h"
#include "ack_window.h"
#include "configurations.h"
#include "clock.h"
#include "options.h"
#include "ota.h"
#include "signature.h"
#include <Preferences.h>
#include <esp_random.h>

using namespace proto;

// The counter is reserved in blocks: one NVS write every 256 frames instead of every frame.
// After a reboot the unused part of the block is skipped, a nonce is never repeated.
static const uint32_t COUNTER_BLOCK = 256;

static Preferences prefs;
static uint8_t key[KEY_SIZE];
static uint64_t imei = 0;
static String imeiText;
static ModemInfo modemInfo;

static uint32_t deviceId = 0;
static uint32_t counter = 0;
static uint32_t counterReserved = 0;
// ACK received on the current connection, answering its HELLO
static bool acknowledged = false;
static uint32_t helloCounter = 0;

// TELEMETRY frames of this connection not confirmed yet, points confirmed and not yet removed
// from the queue (outbox.cpp takes them, also after the end of the connection)
static AckWindow window;
static size_t confirmedPoints = 0;
// The server saved a frame of this connection
static bool serverSaves = false;
// A frame not confirmed after this long: the connection is dead (it may still look open on the
// modem) or the server couldn't save it. Closed: the points go again on a new one. While the
// car moves the server confirms every 50 seconds (ackIntervalMs of backend/src/tracker/gateway.ts,
// below KEEP_ALIVE_SEC: no ping needed), right away the points of parking, heartbeat and alarm.
static const unsigned long TELEMETRY_ACK_TIMEOUT_MS = 90000;

// Last command frame applied (NVS): the server sends a command at every connection until
// it's answered, it's applied once and only answered again
static uint32_t lastCommandCounter = 0;
static CommandResult lastCommandResult = RESULT_OK;
static CommandHandler commandHandler = nullptr;

// Command frame received while reading, handled by uplinkLoop() (not sent from inside
// the read loop of the connection)
static uint8_t pendingCommand[MAX_FRAME_SIZE];
static size_t pendingCommandLength = 0;

static uint8_t frame[MAX_FRAME_SIZE];

#ifdef FIRMWARE_SIGNING_KEY
// Official images (firmware/release/signing_key.h): only offers signed by the release pipeline
static const uint8_t SIGNING_KEY[] = {FIRMWARE_SIGNING_KEY};
#endif

// Automatic updates (AUTO_UPDATE 1): one request a day, after the ACK
static const uint32_t UPDATE_CHECK_SEC = 86400;
static bool updateCheckDue = false;

static uint32_t nextCounter() {
  if (counter >= counterReserved) {
    counterReserved = counter + COUNTER_BLOCK;
    prefs.putUInt("ctr", counterReserved);
  }
  return counter++;
}

bool uplinkInit(const ModemInfo &info) {
  modemInfo = info;
  imeiText = info.imei;
  imei = parseImei(info.imei.c_str());
  if (imei == 0) {
    Serial.printf("[UPLINK] Invalid IMEI '%s'\n", info.imei.c_str());
    return false;
  }
  if (!parseHexKey(DEVICE_KEY, key)) {
    Serial.println("[UPLINK] Invalid DEVICE_KEY, it must be 64 hex characters");
    return false;
  }
  prefs.begin("tracker", false);

  // The key stays in the NVS: the images of the updates over the air are built with a key
  // of zeros and keep the one of the first installation
  bool compiled = false;
  for (size_t i = 0; i < KEY_SIZE; i++) compiled |= key[i] != 0;
  if (compiled) {
    uint8_t stored[KEY_SIZE];
    if (prefs.getBytes("key", stored, KEY_SIZE) != KEY_SIZE || memcmp(stored, key, KEY_SIZE) != 0) {
      prefs.putBytes("key", key, KEY_SIZE);
    }
  } else if (prefs.getBytes("key", key, KEY_SIZE) != KEY_SIZE) {
    Serial.println("[UPLINK] No device key: flash once a firmware with the DEVICE_KEY of this tracker");
    return false;
  }
  lastCommandCounter = prefs.getUInt("cmd", 0);
  lastCommandResult = (CommandResult)prefs.getUChar("cmdres", RESULT_OK);

  // Memory erased (a flash over USB) with the same key: from 0 the counters, and with them the
  // nonces, could come again. A random start makes it negligible
  counter = prefs.isKey("ctr") ? prefs.getUInt("ctr", 0) : esp_random() & 0x3FFFFFFF;
  counterReserved = counter + COUNTER_BLOCK;
  prefs.putUInt("ctr", counterReserved);

  // A different modem (IMEI) means a different device: forget the old id
  if (prefs.getULong64("imei", 0) == imei) {
    deviceId = prefs.getUInt("id", 0);
  } else {
    prefs.putULong64("imei", imei);
    prefs.putUInt("id", 0);
    deviceId = 0;
  }

  Serial.printf("[UPLINK] IMEI %s, device id %u\n", imeiText.c_str(), (unsigned)deviceId);
  return true;
}

void uplinkOnConnected(uint32_t timestamp, bool theftActive) {
  // At every connection: it authenticates the tracker and refreshes its information
  acknowledged = false;
  serverSaves = false;
  pendingCommandLength = 0;
  // Frames of the old connection: never confirmed now, sent again
  window.reset();

  const HardwareOptions &options = hardwareOptions();
  DeviceInfo info = {
    modemInfo.manufacturer.c_str(),
    modemInfo.model.c_str(),
    modemInfo.revision.c_str(),
    FIRMWARE_VERSION "+" FIRMWARE_VARIANT,
    (options.alarmInput ? FEATURE_CAR_ALARM : 0u) | (options.powerGood ? FEATURE_POWER_GOOD : 0u) |
        (options.voltageSense ? FEATURE_VOLTAGE : 0u) | (options.ignitionLow ? FEATURE_IGNITION_LOW : 0u) |
        (hardwareOptionsSaved() ? FEATURE_OPTIONS_SAVED : 0u) |
        (GNSS_SOURCE == GNSS_SOURCE_EXTERNAL ? FEATURE_GNSS_EXTERNAL : 0u) | FEATURE_THEFT | (theftActive ? FEATURE_THEFT_ACTIVE : 0u)
  };
  helloCounter = nextCounter();
  size_t length = buildHello(frame, sizeof(frame), key, imei, helloCounter, timestamp, info);
  if (length > 0 && serverSend(frame, length)) {
    Serial.printf("[UPLINK] HELLO sent (%u bytes)\n", (unsigned)length);
  }
}

bool uplinkWaitAck(unsigned long timeoutMs) {
  unsigned long start = millis();
  while (!acknowledged && millis() - start < timeoutMs && serverConnected()) {
    uplinkLoop();
    delay(20);
  }
  return uplinkReady();
}

bool uplinkReady() {
  return acknowledged && serverConnected();
}

void uplinkSetCommandHandler(CommandHandler handler) {
  commandHandler = handler;
}

static void sendCommandResult(uint32_t commandCounter, CommandResult result) {
  uint32_t now = utcNow();
  size_t length = buildCommandResult(frame, sizeof(frame), key, deviceId, nextCounter(), now,
                                     commandCounter, result);
  if (length > 0 && serverSend(frame, length)) {
    Serial.printf("[UPLINK] Command %u answered: %u\n", (unsigned)commandCounter, (unsigned)result);
  }
}

static void handleCommand(const uint8_t *data, size_t length) {
  CommandFrame command;
  if (!parseCommand(data, length, key, command)) {
    Serial.println("[UPLINK] Invalid command, authentication failed");
    return;
  }
  utcFromServer(command.timestamp);

  if (command.counter < lastCommandCounter) return;  // replayed
  if (command.counter == lastCommandCounter) {
    // Already applied: the server didn't receive the result yet
    sendCommandResult(command.counter, lastCommandResult);
    return;
  }

  CommandResult result = command.unknown ? RESULT_UNKNOWN_COMMAND : RESULT_OK;
  for (size_t i = 0; i < command.count; i++) {
    CommandResult single = commandHandler ? commandHandler(command.commands[i], command.timestamp)
                                          : RESULT_UNKNOWN_COMMAND;
    if (single != RESULT_OK && result == RESULT_OK) result = single;
  }

  lastCommandCounter = command.counter;
  lastCommandResult = result;
  prefs.putUInt("cmd", lastCommandCounter);
  prefs.putUChar("cmdres", (uint8_t)result);
  sendCommandResult(command.counter, result);
}

static void sendUpdateCheck() {
  updateCheckDue = false;
  uint32_t now = utcNow();
  size_t length = buildUpdateCheck(frame, sizeof(frame), key, deviceId, nextCounter(), now);
  if (length > 0 && serverSend(frame, length)) {
    prefs.putUInt("updchk", now);
    Serial.println("[UPLINK] Update check sent");
  }
}

void uplinkLoop() {
  serverLoop();
  if (!uplinkReady()) return;

  if (window.overdue(millis(), TELEMETRY_ACK_TIMEOUT_MS)) {
    Serial.println("[UPLINK] Points not confirmed by the server, connection closed");
    serverDisconnect();
    return;
  }

  if (pendingCommandLength > 0) {
    size_t length = pendingCommandLength;
    pendingCommandLength = 0;
    handleCommand(pendingCommand, length);
  }
  if (updateCheckDue) sendUpdateCheck();
}

void uplinkPoll(unsigned long timeoutMs) {
  unsigned long start = millis();
  while (millis() - start < timeoutMs && serverConnected()) {
    uplinkLoop();
    delay(50);
  }
}

// Only newer versions: an old release, even signed, would bring back its bugs. Going back to an
// older code goes through a new release with a higher version (or USB, docs/firmware/signing.md)
static void offerIfNewer(const FirmwareOffer &offer) {
  if (firmwareNewer(offer.version, FIRMWARE_VERSION)) {
    otaOffer(offer);
    return;
  }
  Serial.printf("[OTA] Offer of firmware %s refused: not newer than " FIRMWARE_VERSION "\n", offer.version);
  otaRefuse();
}

void uplinkOnFrame(const uint8_t *data, size_t length) {
  if (length == 0) return;
  uint8_t type = data[0] & 0x0F;

  if (type == FW_CHUNK) {
    otaOnChunk(data, length);
    return;
  }
#ifdef FIRMWARE_SIGNING_KEY
  // The server sends both offers: the unsigned one is for the firmware without the key
  if (type == FW_OFFER_SIGNED) {
    FirmwareOffer offer;
    uint8_t signature[MAX_SIGNATURE_SIZE];
    size_t signatureLength = 0;
    if (!acknowledged || !parseSignedFirmwareOffer(data, length, key, offer, signature, &signatureLength)) return;
    // Signed for this variant and this version: an image of another board, or a version
    // changed by the server, doesn't match
    if (!verifyFirmwareSignature(SIGNING_KEY, sizeof(SIGNING_KEY), FIRMWARE_VARIANT, offer.version, offer.sha256,
                                 signature, signatureLength)) {
      Serial.printf("[OTA] Offer of firmware %s refused: not signed by the release key for " FIRMWARE_VARIANT "\n",
                    offer.version);
      otaRefuse();
      return;
    }
    offerIfNewer(offer);
    return;
  }
#else
  // Builds without the key of the official images: the unsigned offer, the signed one is ignored
  if (type == FW_OFFER) {
    FirmwareOffer offer;
    if (acknowledged && parseFirmwareOffer(data, length, key, offer)) offerIfNewer(offer);
    return;
  }
#endif
  if (type == COMMAND) {
    // Commands only after the ACK: they need the server time and the device id
    if (acknowledged && length <= sizeof(pendingCommand)) {
      memcpy(pendingCommand, data, length);
      pendingCommandLength = length;
    }
    return;
  }
  if (type == TELEMETRY_ACK) {
    uint32_t saved = 0, timestamp = 0;
    if (!acknowledged || !parseTelemetryAck(data, length, key, &saved, &timestamp)) return;
    // Late or replayed: no frame in flight up to that counter
    size_t points = window.confirm(saved);
    if (points == 0) return;
    confirmedPoints += points;
    serverSaves = true;
    // The answer to a frame of this connection: its time is fresh
    utcFromServer(timestamp, UTC_SERVER_REPLY);
    return;
  }
  if (type != ACK) return;

  uint32_t id = 0, timestamp = 0, hello = 0;
  if (!parseAck(data, length, key, &id, &timestamp, &hello)) {
    Serial.println("[UPLINK] Invalid ACK, authentication failed");
    return;
  }
  if (acknowledged || hello != helloCounter) {
    Serial.println("[UPLINK] ACK of another HELLO, ignored");
    return;
  }
  // The answer to the HELLO of this connection: its time is fresh, it can set the clock back
  utcFromServer(timestamp, UTC_SERVER_REPLY);

  acknowledged = true;
  otaConfirm();
#if AUTO_UPDATE
  updateCheckDue = timestamp - prefs.getUInt("updchk", 0) >= UPDATE_CHECK_SEC;
#endif
  if (id != deviceId) {
    deviceId = id;
    prefs.putUInt("id", id);
  }
  Serial.printf("[UPLINK] Registered, device id %u\n", (unsigned)id);
}

size_t uplinkSend(const Point *points, size_t count) {
  if (!uplinkReady()) return 0;

  size_t sent = 0;
  while (sent < count && !window.full()) {
    size_t consumed = 0;
    uint32_t frameCounter = nextCounter();
    size_t length = buildTelemetry(frame, sizeof(frame), key, deviceId, frameCounter,
                                   points + sent, count - sent, &consumed);
    if (length == 0 || !serverSend(frame, length)) break;

    window.sent(frameCounter, consumed, millis());
    Serial.printf("[UPLINK] %u points sent (%u bytes)\n", (unsigned)consumed, (unsigned)length);
    sent += consumed;
  }
  return sent;
}

bool uplinkWindowFull() {
  return window.full();
}

size_t uplinkTakeConfirmed() {
  size_t points = confirmedPoints;
  confirmedPoints = 0;
  return points;
}

bool uplinkTakeServerSaves() {
  bool saves = serverSaves;
  serverSaves = false;
  return saves;
}

size_t uplinkInFlight() {
  return window.points();
}

void uplinkForgetInFlight() {
  window.reset();
}
