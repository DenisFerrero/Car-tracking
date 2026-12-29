#ifndef TOW_H
#define TOW_H

// A car carried away (tow truck, lorry): after an alarm the tracker goes on following it past
// ALARM_MAX_TRACK_SEC, while it is away from its parking place and still moving. A car shaken where
// it stands never gets there: its alarm ends as before.
//
// Plain C++ without Arduino dependencies, tested on the PC (firmware/test).

#include <stdint.h>

struct TowConfig {
  uint32_t awayMeters;   // From the parking place: carried away
  uint32_t moveMeters;   // From the last point that counted as a movement
  uint32_t stillSec;     // Standing for this long: over
  uint32_t maxSec;       // Longest following, from the start of the alarm
};

class TowFollow {
 public:
  TowFollow(const TowConfig &config, uint32_t now) : _config(config), _begin(now), _moved(now) {}

  // A position with a fix; true when it counts as a movement: the next distance is from it
  bool push(double fromParking, double fromLast, uint32_t now) {
    if (fromParking >= _config.awayMeters) _away = true;
    if (fromLast < _config.moveMeters) return false;
    _moved = now;
    return true;
  }

  // Seconds of the same clock as push(), without a fix for stillSec: over as well
  bool active(uint32_t now) const {
    return _away && now - _moved < _config.stillSec && now - _begin < _config.maxSec;
  }

 private:
  TowConfig _config;
  uint32_t _begin;
  uint32_t _moved;
  bool _away = false;
};

#endif
