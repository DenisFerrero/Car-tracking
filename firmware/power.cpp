#include "power.h"
#include "configurations.h"
#include "options.h"

void powerInit() {
  const HardwareOptions &options = hardwareOptions();
  // 11 dB attenuation: about 0.15-3.1 V on the pin, calibrated by analogReadMilliVolts
  if (options.voltageSense) analogSetPinAttenuation(options.pinVoltage, ADC_11db);
  // Open drain output of the charger, external pull-up (GPIO 34-39 have no pull-ups)
  if (options.powerGood) pinMode(options.pinPowerGood, INPUT);
}

uint32_t vehicleMillivolts() {
  const HardwareOptions &options = hardwareOptions();
  if (!options.voltageSense) return 0;
  // Average of several readings, the ESP32 ADC is noisy
  uint32_t total = 0;
  for (int i = 0; i < 16; i++) total += analogReadMilliVolts(options.pinVoltage);
  return (uint32_t)((total / 16.0f) * options.voltageDivider * options.voltageCalibration);
}

bool externalPowerPresent() {
  const HardwareOptions &options = hardwareOptions();
  return !options.powerGood || digitalRead(options.pinPowerGood) == POWER_GOOD_ACTIVE_LEVEL;
}
