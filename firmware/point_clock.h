#ifndef POINT_CLOCK_H
#define POINT_CLOCK_H

// Times of the points: the server keeps one point per second. Two points in the same second (a
// siren right after a shock, the parking position right after the last sample) would become one:
// the second one moves to the next second. Plain C++, tested on the PC (firmware/test).

#include <stdint.h>

// A point older than the last one by more than this comes after a correction of the clock: its
// time is right
#define POINT_CLOCK_BACK_SEC 60

// Time to record for a point sampled at timestamp, last: the time of the point recorded before it
inline uint32_t nextPointTime(uint32_t timestamp, uint32_t last) {
  if (timestamp > last || last - timestamp > POINT_CLOCK_BACK_SEC) return timestamp;
  return last + 1;
}

#endif
