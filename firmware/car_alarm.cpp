#include "configurations.h"

#if ALARM_INPUT_SENSE

#include <Arduino.h>
#include "car_alarm.h"

// millis() when the line became active, 0 at rest
static volatile unsigned long activeSince = 0;
static volatile bool pulseSeen = false;

static void IRAM_ATTR onAlarmLine() {
  unsigned long now = millis();
  if (digitalRead(PIN_ALARM_INPUT) == HIGH) {
    if (activeSince == 0) activeSince = now ? now : 1;
  } else {
    if (activeSince != 0 && now - activeSince >= ALARM_INPUT_MIN_PULSE_MS) pulseSeen = true;
    activeSince = 0;
  }
}

void carAlarmInit() {
  // External pull-down of the circuit (GPIO 34-39 have no internal ones)
  pinMode(PIN_ALARM_INPUT, INPUT);
  if (digitalRead(PIN_ALARM_INPUT) == HIGH) activeSince = millis() ? millis() : 1;
  attachInterrupt(digitalPinToInterrupt(PIN_ALARM_INPUT), onAlarmLine, CHANGE);
}

bool carAlarmLineActive() {
  return digitalRead(PIN_ALARM_INPUT) == HIGH;
}

static bool pending(bool consume) {
  noInterrupts();
  bool seen = pulseSeen;
  if (consume) pulseSeen = false;
  unsigned long since = activeSince;
  interrupts();
  return seen || (since != 0 && millis() - since >= ALARM_INPUT_MIN_PULSE_MS);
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

#endif
