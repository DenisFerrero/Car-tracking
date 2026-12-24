#ifndef CLOCK_H
#define CLOCK_H

// Two clocks:
//  - clockNow(): RTC seconds, monotonic and counting in deep sleep, used for the schedules
//  - utcNow(): unix time, known after a GNSS fix or a frame of the server (authenticated)
// The UTC is kept as an offset from the RTC clock: setting it never moves the schedules.

#include <stdint.h>
#include <time.h>

time_t clockNow();

// Unix seconds, 0 while unknown
uint32_t utcNow();
bool utcKnown();

// Where a UTC time comes from
enum UtcSource : uint8_t {
  // GNSS fix: trusted in both directions
  UTC_GNSS,
  // Any authenticated frame of the server (COMMAND): only forward, an old frame replayed
  // can't move the clock back
  UTC_SERVER,
  // Answer of the server to a frame of this connection (ACK of the HELLO, TELEMETRY_ACK of a
  // frame in flight): it can't be a replay, so it moves the clock back too when it runs ahead
  // (RTC fast in deep sleep and no GNSS, e.g. in an underground car park)
  UTC_SERVER_REPLY
};

// Tolerated difference before correcting: the RTC drifts a few seconds a day
#define CLOCK_TOLERANCE_SEC 2
// The time of a reply is behind by the network delay: the clock goes back only when it's ahead
// by more than any delay (the server refuses points more than 10 minutes in the future)
#define CLOCK_AHEAD_TOLERANCE_SEC 30

// The GNSS may give a wrong time for a moment (first fix, week rollover, jamming): a jump longer
// than this from a known time counts only once it lasted CLOCK_JUMP_HOLD_SEC
#define CLOCK_JUMP_SEC 300
#define CLOCK_JUMP_HOLD_SEC 10

// Offset of a jump not trusted yet, and since when (RTC seconds; 0 = none)
struct ClockJump {
  int64_t offset;
  int64_t since;
};

// Whether a time of the GNSS can be believed. Plain C++, tested on the PC (firmware/test).
inline bool gnssTimeTrusted(bool known, int64_t current, int64_t proposed, int64_t now, ClockJump &jump) {
  int64_t distance = proposed > current ? proposed - current : current - proposed;
  if (!known || distance <= CLOCK_JUMP_SEC) {
    jump.since = 0;
    return true;
  }
  int64_t change = proposed > jump.offset ? proposed - jump.offset : jump.offset - proposed;
  if (jump.since == 0 || change > CLOCK_TOLERANCE_SEC) {
    jump.offset = proposed;
    jump.since = now;
    return false;
  }
  if (now - jump.since < CLOCK_JUMP_HOLD_SEC) return false;
  jump.since = 0;
  return true;
}

// Whether the offset (utc - RTC) proposed by a source replaces the current one. Plain C++,
// tested on the PC (firmware/test).
inline bool utcCorrects(bool known, int64_t current, int64_t proposed, UtcSource source) {
  if (!known) return true;
  int64_t behind = proposed - current;  // > 0: the clock is behind, < 0: ahead
  if (behind > CLOCK_TOLERANCE_SEC) return true;
  if (source == UTC_GNSS) return -behind > CLOCK_TOLERANCE_SEC;
  if (source == UTC_SERVER_REPLY) return -behind > CLOCK_AHEAD_TOLERANCE_SEC;
  return false;
}

// False when the time jumps away from the known one and isn't trusted yet: the fix isn't used
bool utcFromGnss(uint32_t utc);
// Time of an authenticated frame of the server, see UtcSource
void utcFromServer(uint32_t utc, UtcSource source = UTC_SERVER);

// Clears the UTC at power on (the RTC memory is not initialized after a power loss)
void clockReset();

#endif
