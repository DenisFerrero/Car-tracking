#include "outbox.h"
#include <Arduino.h>
#include "spool.h"
#include "uplink.h"

using namespace proto;

// Newest points while connected, after the ones of the spool. When it's full they go to the
// flash, keeping the order.
#define OUTBOX_RAM_POINTS 64
// Points read from the spool for a send: a few full frames
#define OUTBOX_READ_POINTS 40

static Point ram[OUTBOX_RAM_POINTS];
static size_t ramCount = 0;

// Points confirmed by the server: they leave the head of the queue, the spool first
static void applyConfirmed() {
  size_t confirmed = uplinkTakeConfirmed();
  if (confirmed == 0) return;

  size_t fromSpool = confirmed < spoolCount() ? confirmed : spoolCount();
  spoolConsume(fromSpool);
  size_t fromRam = confirmed - fromSpool;
  if (fromRam > ramCount) fromRam = ramCount;
  if (fromRam > 0) {
    memmove(ram, ram + fromRam, (ramCount - fromRam) * sizeof(Point));
    ramCount -= fromRam;
  }
}

// False when the flash refused them
static bool toSpool(const Point *points, size_t count) {
  size_t before = spoolCount();
  bool stored = spoolAppend(points, count);
  // Queue full (the oldest points dropped, maybe some in flight) or a failed write: the
  // confirmations of the frames in flight would remove other points
  if (spoolCount() != before + count) uplinkForgetInFlight();
  return stored;
}

// The newest points in RAM; full (the flash refuses them) the oldest go
static void toRam(const Point *points, size_t count) {
  if (count > OUTBOX_RAM_POINTS) {
    points += count - OUTBOX_RAM_POINTS;
    count = OUTBOX_RAM_POINTS;
  }
  if (ramCount + count > OUTBOX_RAM_POINTS) {
    size_t dropped = ramCount + count - OUTBOX_RAM_POINTS;
    memmove(ram, ram + dropped, (ramCount - dropped) * sizeof(Point));
    ramCount -= dropped;
    uplinkForgetInFlight();
  }
  memcpy(ram + ramCount, points, count * sizeof(Point));
  ramCount += count;
}

void outboxPersist() {
  applyConfirmed();
  if (ramCount == 0) return;
  Serial.printf("[OUTBOX] %u points not confirmed kept in the flash\n", (unsigned)ramCount);
  // Not stored: they stay in RAM, sent from there while the tracker is awake
  if (toSpool(ram, ramCount)) ramCount = 0;
}

void outboxAdd(const Point *points, size_t count) {
  if (count == 0) return;
  applyConfirmed();

  // Offline: to the flash, after the points kept in RAM
  bool online = uplinkReady();
  if (!online || ramCount + count > OUTBOX_RAM_POINTS) outboxPersist();
  if (ramCount == 0 && (!online || count > OUTBOX_RAM_POINTS) && toSpool(points, count)) return;
  toRam(points, count);
}

size_t outboxCount() {
  applyConfirmed();
  return spoolCount() + ramCount;
}

void outboxPump() {
  if (!uplinkReady()) return;
  // Confirmations received meanwhile
  uplinkLoop();
  applyConfirmed();

  Point buffer[OUTBOX_READ_POINTS];
  while (uplinkReady() && !uplinkWindowFull()) {
    // The first points of the queue are in flight: the next ones, from the spool or the RAM
    size_t offset = uplinkInFlight();
    size_t spooled = spoolCount();
    const Point *points;
    size_t count;
    if (offset < spooled) {
      size_t max = spooled - offset < OUTBOX_READ_POINTS ? spooled - offset : OUTBOX_READ_POINTS;
      count = spoolPeek(buffer, max, offset);
      points = buffer;
    } else if (offset - spooled < ramCount) {
      points = ram + (offset - spooled);
      count = ramCount - (offset - spooled);
    } else {
      break;  // Everything in flight
    }
    if (count == 0 || uplinkSend(points, count) == 0) break;
  }
}

bool outboxFlush(unsigned long budgetMs) {
  unsigned long start = millis();
  while (outboxCount() > 0 && uplinkReady() && millis() - start < budgetMs) {
    outboxPump();
    delay(20);
  }
  return outboxCount() == 0;
}
