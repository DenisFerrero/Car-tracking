#include "driving_events.h"

#include <math.h>

// The gravity follows the samples with this time constant: slopes and a board that settles,
// not the seconds of a braking
static const float GRAVITY_TAU_MS = 20000.0f;
// Samples further apart than this (a pause of the loop) restart the timing
static const uint32_t MAX_GAP_MS = 500;

HarshDetector::HarshDetector(const HarshConfig &config)
    : config(config), gravity{0, 0, 0}, ready(false), above(false), armed(true), aboveSince(0), fired(false), lastEvent(0), hasLast(false),
      lastSample(0) {}

void HarshDetector::reset(const int16_t g[3]) {
  for (int axis = 0; axis < 3; axis++) gravity[axis] = g[axis];
  float norm = sqrtf(gravity[0] * gravity[0] + gravity[1] * gravity[1] + gravity[2] * gravity[2]);
  // Without a plausible gravity (no sensor, the car in free fall) nothing is detected
  ready = norm > 500.0f && norm < 1500.0f;
  above = false;
  fired = false;
  armed = true;
  hasLast = false;
}

bool HarshDetector::push(const int16_t sample[3], uint32_t nowMs) {
  if (!ready || config.thresholdMg == 0) return false;
  uint32_t dt = hasLast ? nowMs - lastSample : 0;
  if (dt > MAX_GAP_MS) above = false;
  hasLast = true;
  lastSample = nowMs;

  // Down, from the gravity of now
  float norm = sqrtf(gravity[0] * gravity[0] + gravity[1] * gravity[1] + gravity[2] * gravity[2]);
  float down[3] = {gravity[0] / norm, gravity[1] / norm, gravity[2] / norm};
  float rest[3];
  float vertical = 0;
  for (int axis = 0; axis < 3; axis++) {
    rest[axis] = sample[axis] - gravity[axis];
    vertical += rest[axis] * down[axis];
  }
  float horizontal = 0;
  for (int axis = 0; axis < 3; axis++) {
    float value = rest[axis] - vertical * down[axis];
    horizontal += value * value;
  }
  horizontal = sqrtf(horizontal);

  // The gravity follows slowly, a gap doesn't make it jump
  if (dt > 0 && dt <= MAX_GAP_MS) {
    float alpha = dt / GRAVITY_TAU_MS;
    for (int axis = 0; axis < 3; axis++) gravity[axis] += (sample[axis] - gravity[axis]) * alpha;
  }

  // One event per manoeuvre: the next one after the acceleration went down
  if (horizontal < config.thresholdMg) {
    above = false;
    armed = true;
    return false;
  }
  if (!armed) return false;
  if (!above) {
    above = true;
    aboveSince = nowMs;
  }
  if (nowMs - aboveSince < config.minMs) return false;
  if (fired && nowMs - lastEvent < config.cooldownMs) return false;
  fired = true;
  armed = false;
  lastEvent = nowMs;
  return true;
}
