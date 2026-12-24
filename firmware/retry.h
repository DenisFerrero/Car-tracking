#ifndef RETRY_H
#define RETRY_H

// Wake ups to deliver an alarm that found no network or no server: soon, then less and less
// often. After them it leaves with the next heartbeat. Every attempt costs battery and SIM data:
// at most RETRY_MAX_TOTAL between two heartbeats, whatever the alarms. Plain C++, kept in the
// RTC memory and tested on the PC (firmware/test).

#include <stdint.h>
#include <time.h>

#define RETRY_MAX_TOTAL 10

struct RetryPlan {
  time_t due;     // RTC time of the next attempt, 0 = none
  uint8_t step;   // Attempts made for the last alarm
  uint8_t total;  // Attempts since the last delivery or heartbeat
};

// A new alarm is waiting: the short waits again
inline void retryNewAlarm(RetryPlan &plan) {
  plan.step = 0;
  plan.due = 0;
}

// Delivered: nothing more to do
inline void retryDelivered(RetryPlan &plan) {
  plan = RetryPlan{0, 0, 0};
}

// Before the deep sleep with something still to deliver
inline void retrySchedule(RetryPlan &plan, time_t now) {
  static const uint16_t MINUTES[] = {1, 2, 5, 15, 30};
  if (plan.due > now) return;
  plan.due = 0;
  if (plan.step >= sizeof(MINUTES) / sizeof(MINUTES[0]) || plan.total >= RETRY_MAX_TOTAL) return;
  plan.due = now + MINUTES[plan.step] * 60;
  plan.step++;
  plan.total++;
}

#endif
