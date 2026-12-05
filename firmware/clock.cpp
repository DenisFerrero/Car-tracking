#include "clock.h"
#include <Arduino.h>
#include <esp_attr.h>

// utc = clockNow() + offset
RTC_DATA_ATTR static int64_t rtcUtcOffset = 0;
RTC_DATA_ATTR static bool rtcUtcKnown = false;

time_t clockNow() {
  return time(nullptr);
}

uint32_t utcNow() {
  return rtcUtcKnown ? (uint32_t)(clockNow() + rtcUtcOffset) : 0;
}

bool utcKnown() {
  return rtcUtcKnown;
}

static void utcSet(uint32_t utc, UtcSource source) {
  int64_t offset = (int64_t)utc - (int64_t)clockNow();
  if (!utcCorrects(rtcUtcKnown, rtcUtcOffset, offset, source)) return;
  if (rtcUtcKnown && rtcUtcOffset - offset > CLOCK_TOLERANCE_SEC) {
    Serial.printf("[CLOCK] %lds ahead, set back\n", (long)(rtcUtcOffset - offset));
  }
  rtcUtcOffset = offset;
  rtcUtcKnown = true;
}

void utcFromGnss(uint32_t utc) {
  utcSet(utc, UTC_GNSS);
}

void utcFromServer(uint32_t utc, UtcSource source) {
  utcSet(utc, source);
}

void clockReset() {
  rtcUtcOffset = 0;
  rtcUtcKnown = false;
}
