#ifndef OUTBOX_H
#define OUTBOX_H

// Points waiting for the confirmation of the server, oldest first: the offline queue in the
// flash (spool.h) and after it the newest points, kept in RAM while connected (no flash write
// for every batch). A point leaves the queue only when a TELEMETRY_ACK confirms the frame that
// carried it, after the database write; the points not confirmed go again on the next
// connection (the server ignores the ones it already has and confirms them again). Before the
// deep sleep the points in RAM go to the flash.

#include <stddef.h>
#include "protocol.h"

// Adds points recorded after the ones already queued
void outboxAdd(const proto::Point *points, size_t count);

// Applies the confirmations received and sends what isn't in flight yet, without waiting
void outboxPump();

// Pumps until every point is confirmed, the connection ends or budgetMs passes (engine off,
// deep sleep). True when the queue is empty.
bool outboxFlush(unsigned long budgetMs);

// Points queued, confirmed ones excluded
size_t outboxCount();

// The points in RAM to the flash: before the deep sleep or a restart
void outboxPersist();

#endif
