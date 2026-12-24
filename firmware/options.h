#ifndef OPTIONS_H
#define OPTIONS_H

// Hardware wired to the tracker: how the ignition is read and the optional circuits of
// docs/devices/carrier-board.md. Like the network settings (settings.h), a build with SERVER_HOST
// (the first installation, over USB) saves the ones it was compiled with in the NVS; the official
// images, compiled without any, use the saved ones.

#include <math.h>
#include <stdint.h>
#include <string.h>

struct HardwareOptions {
  // Active level of the ignition: LOW with a plain optocoupler (internal pull-up)
  bool ignitionLow;
  bool voltageSense;
  bool powerGood;
  bool alarmInput;
  uint8_t pinIgnition;
  uint8_t pinAccel;
  uint8_t pinVoltage;
  uint8_t pinPowerGood;
  uint8_t pinAlarm;
  float voltageDivider;
  float voltageCalibration;
  uint16_t lowBatteryMv;
  uint16_t criticalBatteryMv;
  uint16_t alarmMinPulseMs;
  uint16_t alarmEndSec;
};

// Saved form: version, flags, pins, then the values, little endian. New fields go at the end: the
// firmware of before reads its own part
const uint8_t OPTIONS_VERSION = 1;
const size_t OPTIONS_SIZE = 23;
const size_t OPTIONS_MAX_SIZE = 64;

// Plain C++, tested on the PC (firmware/test)
inline void encodeOptions(const HardwareOptions &o, uint8_t *out) {
  out[0] = OPTIONS_VERSION;
  out[1] = (o.ignitionLow ? 1 : 0) | (o.voltageSense ? 2 : 0) | (o.powerGood ? 4 : 0) | (o.alarmInput ? 8 : 0);
  const uint8_t pins[] = {o.pinIgnition, o.pinAccel, o.pinVoltage, o.pinPowerGood, o.pinAlarm};
  memcpy(out + 2, pins, 5);
  memcpy(out + 7, &o.voltageDivider, 4);
  memcpy(out + 11, &o.voltageCalibration, 4);
  const uint16_t values[] = {o.lowBatteryMv, o.criticalBatteryMv, o.alarmMinPulseMs, o.alarmEndSec};
  memcpy(out + 15, values, 8);
}

// The pins that can wake up the deep sleep
inline bool isRtcPin(uint8_t pin) {
  return pin == 0 || pin == 2 || pin == 4 || (pin >= 12 && pin <= 15) || (pin >= 25 && pin <= 27) ||
         (pin >= 32 && pin <= 39);
}

// false, and `o` unchanged: damaged, or not usable on this chip
inline bool decodeOptions(const uint8_t *data, size_t length, HardwareOptions &o) {
  if (length < OPTIONS_SIZE || data[0] == 0) return false;
  HardwareOptions read;
  read.ignitionLow = data[1] & 1;
  read.voltageSense = data[1] & 2;
  read.powerGood = data[1] & 4;
  read.alarmInput = data[1] & 8;
  read.pinIgnition = data[2];
  read.pinAccel = data[3];
  read.pinVoltage = data[4];
  read.pinPowerGood = data[5];
  read.pinAlarm = data[6];
  memcpy(&read.voltageDivider, data + 7, 4);
  memcpy(&read.voltageCalibration, data + 11, 4);
  uint16_t values[4];
  memcpy(values, data + 15, 8);
  read.lowBatteryMv = values[0];
  read.criticalBatteryMv = values[1];
  read.alarmMinPulseMs = values[2];
  read.alarmEndSec = values[3];
  if (!isRtcPin(read.pinIgnition) || !isRtcPin(read.pinAccel)) return false;
  if (read.voltageSense && (read.pinVoltage < 32 || read.pinVoltage > 39 || !isfinite(read.voltageDivider) ||
                            !isfinite(read.voltageCalibration) || read.voltageDivider <= 0 || read.voltageCalibration <= 0)) return false;
  if (read.powerGood && !isRtcPin(read.pinPowerGood)) return false;
  if (read.alarmInput && !isRtcPin(read.pinAlarm)) return false;
  o = read;
  return true;
}

#ifdef ARDUINO
// Loaded at the first call, never from an interrupt
const HardwareOptions &hardwareOptions();
// They are in the NVS: an official image would find them
bool hardwareOptionsSaved();
#endif

#endif
