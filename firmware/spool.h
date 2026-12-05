#ifndef SPOOL_H
#define SPOOL_H

#include <stddef.h>
#include "protocol.h"

// Offline queue on LittleFS: raw points (proto::Point), oldest first. Points are encrypted
// only when sent, so a reconnection sends them in a few big frames. They leave the queue only
// when the server confirms them (outbox.h).

bool spoolInit();
bool spoolAppend(const proto::Point *points, size_t count);
size_t spoolCount();
// Copies up to max points starting skip points after the head (oldest), without removing them
size_t spoolPeek(proto::Point *points, size_t max, size_t skip = 0);
// Removes count points from the head, after the server confirmed them
void spoolConsume(size_t count);

#endif
