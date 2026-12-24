#include <Arduino.h>
#include "car_alarm.h"
#include "options.h"

// Copied from the options: the interrupt reads nothing else
static uint8_t alarmPin = 0;
static unsigned long minPulseMs = 0;
static bool enabled = false;

// millis() when the line became active, 0 at rest
static volatile unsigned long activeSince = 0;
static volatile bool pulseSeen = false;

static void IRAM_ATTR onAlarmLine() {
  unsigned long now = millis();
  if (digitalRead(alarmPin) == HIGH) {
    if (activeSince == 0) activeSince = now ? now : 1;
  } else {
    if (activeSince != 0 && now - activeSince >= minPulseMs) pulseSeen = true;
    activeSince = 0;
  }
}

void carAlarmInit() {
  const HardwareOptions &options = hardwareOptions();
  if (!options.alarmInput) return;
  enabled = true;
  alarmPin = options.pinAlarm;
  minPulseMs = options.alarmMinPulseMs;
  // External pull-down of the circuit (GPIO 34-39 have no internal ones)
  pinMode(alarmPin, INPUT);
  if (digitalRead(alarmPin) == HIGH) activeSince = millis() ? millis() : 1;
  attachInterrupt(digitalPinToInterrupt(alarmPin), onAlarmLine, CHANGE);
}

bool carAlarmLineActive() {
  return enabled && digitalRead(alarmPin) == HIGH;
}

static bool pending(bool consume) {
  noInterrupts();
  bool seen = pulseSeen;
  if (consume) pulseSeen = false;
  unsigned long since = activeSince;
  interrupts();
  return seen || (since != 0 && millis() - since >= minPulseMs);
}

bool carAlarmTakePulse() {
  return pending(true);
}

bool carAlarmPulsePending() {
  return pending(false);
}

bool carAlarmWaitIdle(unsigned long timeoutMs) {
  unsigned long start = millis();
  while (carAlarmLineActive()) {
    if (millis() - start >= timeoutMs) return false;
    delay(10);
  }
  return true;
}
