// Arduino of the PC for the host tests: only the serial log, kept quiet
#ifndef FAKE_ARDUINO_H
#define FAKE_ARDUINO_H

#include <stdint.h>

struct FakeSerial {
  template <typename... Args>
  void printf(const char *, Args...) {}
  void println(const char *) {}
};

extern FakeSerial Serial;

#endif
