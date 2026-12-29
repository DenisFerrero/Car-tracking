#ifndef UPLINK_H
#define UPLINK_H

#include "connections.h"
#include "modem.h"
#include "protocol.h"

// Device identity and encrypted frames on the WebSocket of the server. Every connection
// starts with a HELLO (it authenticates the tracker), the server answers with the ACK and
// then sends the pending commands; TELEMETRY and COMMAND_RESULT only after the ACK. The
// server confirms the TELEMETRY frames saved with TELEMETRY_ACK (ack_window.h): the points
// stay in the queue of the tracker until then (outbox.h).

// Applies one command of the server, frameTimestamp is the server time of the frame
typedef proto::CommandResult (*CommandHandler)(const proto::Command &command, uint32_t frameTimestamp);

// Loads key, device id and nonce counter (NVS). False with an invalid key or IMEI.
bool uplinkInit(const ModemInfo &info);

// To call after every connection: sends the HELLO, with the state of CMD_THEFT
void uplinkOnConnected(uint32_t timestamp, bool theftActive);
// Waits for the ACK of this connection up to timeoutMs
bool uplinkWaitAck(unsigned long timeoutMs);
// Connected and acknowledged: frames can be sent
bool uplinkReady();

// Commands are received after the ACK (kept by the server until answered)
void uplinkSetCommandHandler(CommandHandler handler);

// Replaces serverLoop(): frames received, keepalive and commands
void uplinkLoop();

// Keeps the loop running for timeoutMs, gives time to the pending commands to arrive
void uplinkPoll(unsigned long timeoutMs);

// Frames of the server, passed to serverBegin()
void uplinkOnFrame(const uint8_t *data, size_t length);

// Sends points in as few frames as possible, while the window of the frames not confirmed has
// room: returns how many were sent (they stay queued until confirmed)
size_t uplinkSend(const proto::Point *points, size_t count);
// No more frames until a confirmation
bool uplinkWindowFull();
// Points confirmed by the server since the last call: they leave the head of the queue
size_t uplinkTakeConfirmed();
// The server confirmed a frame since the last call: it works, not only answers
bool uplinkTakeServerSaves();
// Points sent on this connection and not confirmed: the first ones of the queue after the
// confirmed ones (call uplinkTakeConfirmed() first)
size_t uplinkInFlight();
// The points in flight left the queue some other way (offline queue full): their
// confirmations are ignored, what is left is sent again
void uplinkForgetInFlight();

#endif
