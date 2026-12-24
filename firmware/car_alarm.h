#ifndef CAR_ALARM_H
#define CAR_ALARM_H

// Output of the car's own anti-theft (ALARM_INPUT_SENSE): +12V intermittent while it sounds,
// through an optocoupler on PIN_ALARM_INPUT (active high; options.h). See docs/devices/carrier-board.md.
//
// The pulses are measured by an interrupt, also while the modem blocks the loops: a pulse
// counts when the line stays active for ALARM_INPUT_MIN_PULSE_MS. The interrupt reads the
// level instead of trusting the edge: the GPIO 36/39 of the ESP32 see glitches of a few
// nanoseconds when the ADC or the radio start (errata 3.11).

#include <stdint.h>
#include <time.h>
#include "protocol.h"

// Session of an alarm: it starts at the first pulse and ends ALARM_INPUT_END_SEC after the
// last one. Plain C++, kept in the RTC memory and tested on the PC (firmware/test).
struct CarAlarmSession {
  time_t since;      // RTC time of the first pulse, 0 = no alarm
  time_t lastPulse;  // RTC time of the last pulse
  uint8_t unsent;    // EVENT_CAR_ALARM / EVENT_CAR_ALARM_END not yet carried by a point
};

// One step of the session: a pulse seen since the previous step (or not) at the time now
inline void carAlarmStep(CarAlarmSession &session, bool pulse, time_t now, uint32_t endSec) {
  if (pulse) {
    session.lastPulse = now;
    if (session.since == 0) {
      session.since = now;
      session.unsent |= proto::EVENT_CAR_ALARM;
    }
  } else if (session.since != 0 && now - session.lastPulse >= (time_t)endSec) {
    session.since = 0;
    session.unsent |= proto::EVENT_CAR_ALARM_END;
  }
}

// Events for the next point, cleared: the caller records them
inline uint8_t carAlarmTake(CarAlarmSession &session) {
  uint8_t events = session.unsent;
  session.unsent = 0;
  return events;
}

#ifdef ARDUINO
// Pin and interrupt, at every boot (a line already active counts from now)
void carAlarmInit();
// A valid pulse since the last call, or the line active for a valid pulse right now; consumed
bool carAlarmTakePulse();
// The same without consuming it
bool carAlarmPulsePending();
bool carAlarmLineActive();
// Waits for the line to go back to rest, false when still active after timeoutMs
bool carAlarmWaitIdle(unsigned long timeoutMs);
#endif

#endif
