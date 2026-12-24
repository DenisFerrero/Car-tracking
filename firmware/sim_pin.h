#ifndef SIM_PIN_H
#define SIM_PIN_H

// PIN of the SIM: three wrong ones and the SIM wants its PUK, out of the car. A PIN refused once is
// never sent again (settings.cpp remembers it), and one attempt is always left to its owner.
// Plain C++, tested on the PC (firmware/test).

// attemptsLeft: counter of the SIM, -1 when the modem doesn't tell it
inline bool simPinMaySend(bool refusedBefore, int attemptsLeft) {
  return !refusedBefore && (attemptsLeft < 0 || attemptsLeft >= 2);
}

// After an attempt that didn't open the SIM. An error alone may be a SIM still busy: the counter
// tells, when there is one
inline bool simPinRefused(int leftBefore, int leftAfter) {
  if (leftAfter < 0) return true;
  return leftAfter < (leftBefore < 0 ? 3 : leftBefore);
}

#endif
