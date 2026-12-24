#include "options.h"
#include "configurations.h"
#include <Arduino.h>
#include <Preferences.h>

static HardwareOptions current;
static bool loaded = false;
static bool saved = false;

const HardwareOptions &hardwareOptions() {
  if (loaded) return current;
  loaded = true;
  current = {IGNITION_ACTIVE_LEVEL == LOW, VEHICLE_VOLTAGE_SENSE != 0, POWER_GOOD_SENSE != 0, ALARM_INPUT_SENSE != 0,
             PIN_IGNITION_SENSE, PIN_ACCEL_INT, PIN_VEHICLE_VOLTAGE, PIN_POWER_GOOD, PIN_ALARM_INPUT,
             VEHICLE_VOLTAGE_DIVIDER, VEHICLE_VOLTAGE_CALIBRATION, LOW_BATTERY_MV, CRITICAL_BATTERY_MV,
             ALARM_INPUT_MIN_PULSE_MS, ALARM_INPUT_END_SEC};

  uint8_t stored[OPTIONS_MAX_SIZE];
  Preferences prefs;
  prefs.begin("hardware", false);
  size_t length = prefs.getBytes("options", stored, sizeof(stored));
  if (strlen(SERVER_HOST) > 0) {
    // Built for this tracker: its options win. Read back: the server trusts this answer
    uint8_t compiled[OPTIONS_SIZE];
    encodeOptions(current, compiled);
    if (length != OPTIONS_SIZE || memcmp(stored, compiled, OPTIONS_SIZE) != 0) {
      prefs.putBytes("options", compiled, OPTIONS_SIZE);
      length = prefs.getBytes("options", stored, sizeof(stored));
    }
    saved = length == OPTIONS_SIZE && memcmp(stored, compiled, OPTIONS_SIZE) == 0;
  } else {
    saved = decodeOptions(stored, length, current);
    if (!saved) Serial.println("[OPTIONS] No hardware options saved: the default ones");
  }
  prefs.end();
  return current;
}

bool hardwareOptionsSaved() {
  hardwareOptions();
  return saved;
}
