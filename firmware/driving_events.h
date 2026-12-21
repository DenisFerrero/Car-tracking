#ifndef DRIVING_EVENTS_H
#define DRIVING_EVENTS_H

// Harsh braking, acceleration or turn from the accelerometer while driving: the acceleration
// in the plane of the road (the gravity removed, and with it the bumps along the gravity)
// above thresholdMg for at least minMs, at most one every cooldownMs. The board is fixed to the
// car in any orientation: the gravity measured at the start of the trip tells where "down" is,
// then it follows slowly the slopes of the road. The server tells braking, acceleration and
// turn from the speed of the points around the event.
//
// Plain C++ without Arduino dependencies, tested on the PC (firmware/test).

#include <stdint.h>

struct HarshConfig {
  uint16_t thresholdMg;  // 0 disables the detection
  uint16_t minMs;
  uint32_t cooldownMs;
};

class HarshDetector {
 public:
  explicit HarshDetector(const HarshConfig &config);

  // Gravity in mg (readGravity) at the start of the trip
  void reset(const int16_t gravity[3]);

  // A sample in mg at nowMs (milliseconds, may wrap): true once per harsh manoeuvre
  bool push(const int16_t sample[3], uint32_t nowMs);

 private:
  HarshConfig config;
  float gravity[3];
  bool ready;
  bool above;
  bool armed;
  uint32_t aboveSince;
  bool fired;
  uint32_t lastEvent;
  bool hasLast;
  uint32_t lastSample;
};

#endif
