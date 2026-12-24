// Host test of the offline queue (spool.cpp) on the LittleFS of the PC (test/host): when the
// queue is full the oldest half goes, and a power loss at any step of it must leave a whole
// queue (never the newest points lost).
//
// Build (in firmware/, queue of 20 points): g++ -std=c++17 -I. -Itest/host
// -DSPOOL_MAX_BYTES="(sizeof(proto::Point)*20)" -o spool_test test/spool_test.cpp spool.cpp
// Exit code 0 when every check passes.

#include <stdio.h>
#include <string.h>
#include "LittleFS.h"
#include "Arduino.h"
#include "../spool.h"

using namespace proto;

FakeFS LittleFS;
FakeSerial Serial;

static int failures = 0;

static void check(bool condition, const char *name) {
  printf("%s %s\n", condition ? "PASS" : "FAIL", name);
  if (!condition) failures++;
}

static Point point(uint32_t timestamp) {
  Point value;
  memset(&value, 0, sizeof(value));
  value.timestamp = timestamp;
  return value;
}

// The queue after a reboot: timestamps in order without gaps, from first to last
static bool readQueue(uint32_t *first, uint32_t *last, size_t *count) {
  Point points[200];
  spoolInit();
  *count = spoolPeek(points, 200);
  if (*count != spoolCount()) return false;
  if (*count == 0) return true;
  *first = points[0].timestamp;
  *last = points[*count - 1].timestamp;
  for (size_t i = 1; i < *count; i++) {
    if (points[i].timestamp != points[i - 1].timestamp + 1) return false;
  }
  return true;
}

int main() {
  // 20 points fill the queue (SPOOL_MAX_BYTES below); 4 already confirmed by the server
  LittleFS.files.clear();
  spoolInit();
  for (uint32_t t = 1; t <= 20; t++) {
    Point p = point(t);
    spoolAppend(&p, 1);
  }
  // Room taken by points already confirmed: it's given back, none of the others goes
  const auto unread = LittleFS.files;
  spoolConsume(4);
  check(spoolCount() == 16, "spool: 16 points waiting");
  Point next = point(21);
  uint32_t first = 0, last = 0;
  size_t count = 0;
  check(spoolAppend(&next, 1), "spool: point added after confirmed ones");
  check(readQueue(&first, &last, &count) && count == 17 && first == 5 && last == 21, "spool: confirmed points give their room back");

  // A write cut halfway: the pieces go, the points of before stay
  LittleFS.files.clear();
  spoolInit();
  check(spoolAppend(&next, 1), "spool: first point");
  LittleFS.limited = "/spool.bin";
  LittleFS.room = (long)(sizeof(Point) * 3 / 2);
  Point three[3] = {point(22), point(23), point(24)};
  check(!spoolAppend(three, 3), "spool: a write cut halfway is told");
  LittleFS.limited.clear();
  LittleFS.room = -1;
  check(readQueue(&first, &last, &count) && count == 1 && first == 21, "spool: no piece of a point left");

  LittleFS.files = unread;
  spoolInit();
  const auto full = LittleFS.files;

  // No power loss: the 10 oldest of the 20 go, the new point is added
  check(spoolAppend(&next, 1), "spool: point added to the full queue");
  check(readQueue(&first, &last, &count) && count == 11 && first == 11 && last == 21, "spool: newest half kept");
  check(LittleFS.files.count("/spool.tmp") == 0, "spool: no copy left");

  // A power loss after each operation of the append: after the reboot the newest half (11..20)
  // is always there, the confirmed points may come back (duplicates for the server)
  int losses = 0;
  bool whole = true;
  for (long budget = 0; budget < 100; budget++) {
    LittleFS.files = full;
    LittleFS.budget = -1;
    spoolInit();
    LittleFS.budget = budget;
    bool lost = false;
    try {
      spoolAppend(&next, 1);
    } catch (const PowerLoss &) {
      lost = true;
    }
    LittleFS.budget = -1;
    if (!lost) break;
    losses++;
    bool ordered = readQueue(&first, &last, &count);
    if (!ordered || count == 0 || first > 11 || last < 20 || LittleFS.files.count("/spool.tmp") != 0) {
      printf("  power loss after %ld operations: %u points, %u..%u\n", budget, (unsigned)count, (unsigned)first, (unsigned)last);
      whole = false;
    }
  }
  check(losses >= 5, "spool: power losses tried at every step");
  check(whole, "spool: a power loss never loses the newest points");

  // Copy that doesn't fit: the queue goes (as before), the new point still finds room
  LittleFS.files = full;
  spoolInit();
  LittleFS.limited = "/spool.tmp";
  LittleFS.room = (long)(sizeof(Point) * 3);
  check(spoolAppend(&next, 1), "spool: point added after a failed copy");
  LittleFS.limited.clear();
  LittleFS.room = -1;
  check(readQueue(&first, &last, &count) && count == 1 && first == 21, "spool: failed copy, queue restarted");
  check(LittleFS.files.count("/spool.tmp") == 0, "spool: failed copy removed");

  printf(failures == 0 ? "ALL PASSED\n" : "%d FAILED\n", failures);
  return failures == 0 ? 0 : 1;
}
