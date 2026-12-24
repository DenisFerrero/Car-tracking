#include "ota.h"
#include "connections.h"
#include "uplink.h"
#include <Arduino.h>
#include <Preferences.h>
#include <Update.h>
#include <esp_ota_ops.h>
#include <mbedtls/sha256.h>

using namespace proto;

// Window requested at a time: the modem and TCP buffer it, the flash keeps up
static const uint32_t WINDOW = 16 * 1024;
// No chunk for this long: the window is requested again from the last byte received
static const unsigned long CHUNK_TIMEOUT_MS = 20000;

static bool offered = false;
static bool started = false;
static FirmwareOffer current;
static uint32_t received = 0;
static uint32_t windowEnd = 0;
static unsigned long lastChunk = 0;
static bool failed = false;
static bool cancelled = false;
static FirmwareStatus failure = FW_WRITE_FAILED;
static mbedtls_sha256_context sha;

// The app is marked valid at the first ACK (otaConfirm), not at the boot
extern "C" bool verifyRollbackLater() {
  return true;
}

static void reset() {
  if (started) {
    Update.abort();
    mbedtls_sha256_free(&sha);
  }
  started = false;
  offered = false;
  received = 0;
  windowEnd = 0;
  failed = false;
  cancelled = false;
}

static void sendResult(FirmwareStatus status) {
  uint8_t frame[2];
  size_t length = buildFirmwareResult(frame, status);
  if (uplinkReady()) serverSend(frame, length);
  Serial.printf("[OTA] Result %u\n", (unsigned)status);
}

static void requestWindow() {
  uint32_t length = current.size - received;
  if (length > WINDOW) length = WINDOW;
  uint8_t frame[7];
  size_t size = buildFirmwareRequest(frame, received, (uint16_t)length);
  if (serverSend(frame, size)) windowEnd = received + length;
  lastChunk = millis();
}

void otaOffer(const FirmwareOffer &offer) {
  if (started && offer.size == current.size && memcmp(offer.sha256, current.sha256, 32) == 0) {
    // Same image after a reconnection: resume from the bytes received
    windowEnd = received;
    return;
  }
  reset();
  current = offer;
  offered = true;
  Serial.printf("[OTA] Offer of firmware %s, %u bytes\n", current.version, (unsigned)current.size);
}

void otaRefuse() {
  reset();
  sendResult(FW_REFUSED);
}

void otaOnChunk(const uint8_t *data, size_t length) {
  if (!started || failed || length < 5) return;
  uint32_t offset = 0;
  for (int i = 0; i < 4; i++) offset |= (uint32_t)data[1 + i] << (8 * i);
  const uint8_t *payload = data + 5;
  size_t size = length - 5;
  // A window requested again may repeat bytes already written: only the next ones count
  if (offset != received) return;
  if (size == 0) {
    // The update was cancelled, or its image deleted: nothing more will come
    cancelled = true;
    return;
  }
  if (received + size > current.size || Update.write((uint8_t *)payload, size) != size) {
    failed = true;
    failure = FW_WRITE_FAILED;
    return;
  }
  mbedtls_sha256_update(&sha, payload, size);
  received += size;
  lastChunk = millis();
}

bool otaPending() {
  return offered;
}

bool otaRun(unsigned long budgetMs, ConnectFunction connect, bool (*interrupted)()) {
  if (!offered) return false;
  if (!started) {
    if (!Update.begin(current.size, U_FLASH)) {
      sendResult(FW_TOO_BIG);
      reset();
      return false;
    }
    mbedtls_sha256_init(&sha);
    mbedtls_sha256_starts(&sha, 0);
    started = true;
  }

  unsigned long start = millis();
  windowEnd = received;
  while (!failed && !cancelled && received < current.size && millis() - start < budgetMs) {
    if (interrupted()) {
      Serial.println("[OTA] Interrupted, again after it");
      reset();
      return false;
    }
    if (!uplinkReady()) {
      // The offer of the new connection sets windowEnd = received: the download resumes
      if (!connect()) delay(1000);
      continue;
    }
    if (received >= windowEnd || millis() - lastChunk > CHUNK_TIMEOUT_MS) requestWindow();
    uplinkLoop();
    delay(2);
  }

  if (cancelled) {
    Serial.println("[OTA] Cancelled by the server");
    reset();
    return false;
  }
  if (failed || received < current.size) {
    sendResult(failed ? failure : FW_TIMEOUT);
    reset();
    return false;
  }

  uint8_t digest[32];
  mbedtls_sha256_finish(&sha, digest);
  if (memcmp(digest, current.sha256, 32) != 0) {
    sendResult(FW_BAD_HASH);
    reset();
    return false;
  }
  mbedtls_sha256_free(&sha);
  started = false;
  if (!Update.end(true)) {
    sendResult(FW_WRITE_FAILED);
    reset();
    return false;
  }
  sendResult(FW_INSTALLED);
  Serial.printf("[OTA] Firmware %s installed, rebooting\n", current.version);
  return true;
}

void otaRestart(uint32_t pauseSec) {
  Preferences prefs;
  prefs.begin("ota", false);
  prefs.putUChar("wait", OTA_ROLLBACK_ATTEMPTS);
  prefs.putUInt("pause", pauseSec);
  prefs.end();
  uplinkPoll(1000);
  serverDisconnect();
  ESP.restart();
}

// Connections a firmware just installed can still fail, 0 = confirmed (NVS: it survives the reboot)
static uint8_t attemptsLeft() {
  Preferences prefs;
  prefs.begin("ota", false);
  uint8_t left = prefs.getUChar("wait", 0);
  prefs.end();
  return left;
}

static void setAttemptsLeft(uint8_t left) {
  Preferences prefs;
  prefs.begin("ota", false);
  prefs.putUChar("wait", left);
  prefs.end();
}

void otaConfirm() {
  static bool confirmed = false;
  if (confirmed) return;
  confirmed = true;
  esp_ota_mark_app_valid_cancel_rollback();
  if (attemptsLeft() > 0) setAttemptsLeft(0);
}

uint32_t otaTakePause() {
  Preferences prefs;
  prefs.begin("ota", false);
  uint32_t seconds = prefs.getUInt("pause", 0);
  if (seconds != 0) prefs.putUInt("pause", 0);
  prefs.end();
  return seconds;
}

bool otaUnconfirmed() {
  return attemptsLeft() > 0;
}

void otaAttemptFailed() {
  uint8_t left = attemptsLeft();
  if (left == 0) return;
  setAttemptsLeft(left - 1);
  Serial.printf("[OTA] New firmware without the server, %u attempts left\n", (unsigned)(left - 1));
  if (left > 1 || !Update.canRollBack()) return;
  if (Update.rollBack()) {
    Serial.println("[OTA] Back to the previous firmware");
    ESP.restart();
  }
}
