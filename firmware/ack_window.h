#ifndef ACK_WINDOW_H
#define ACK_WINDOW_H

// TELEMETRY frames sent on the current connection and not confirmed yet, oldest first. The
// server answers with a TELEMETRY_ACK carrying the counter of the last frame it saved: that
// frame and the ones before it are confirmed, and only then their points leave the queue of
// the tracker (outbox.h). A confirmation that matches no frame in flight (late, replayed) is
// ignored.
//
// Plain C++ without Arduino dependencies, tested on the PC (firmware/test).

#include <stddef.h>
#include <stdint.h>

// Frames sent without a confirmation at most; the server confirms at least every 8 frames
// (ACK_EVERY_FRAMES in backend/src/tracker/gateway.ts)
#define ACK_WINDOW_FRAMES 16

class AckWindow {
 public:
  // New connection: the frames of the old one will never be confirmed
  void reset() {
    _head = 0;
    _count = 0;
    _points = 0;
  }

  bool full() const { return _count >= ACK_WINDOW_FRAMES; }
  size_t frames() const { return _count; }
  // Points of the frames in flight: the first ones of the queue
  size_t points() const { return _points; }

  // A frame sent with these points, false (not tracked) when the window is full
  bool sent(uint32_t counter, size_t points, uint32_t nowMs) {
    if (full()) return false;
    Frame &frame = _frames[(_head + _count) % ACK_WINDOW_FRAMES];
    frame.counter = counter;
    frame.points = points;
    frame.sentAt = nowMs;
    _count++;
    _points += points;
    return true;
  }

  // TELEMETRY_ACK: the points of the frames confirmed (counter up to the one of the server),
  // 0 when it confirms no frame in flight
  size_t confirm(uint32_t counter) {
    size_t confirmed = 0;
    while (_count > 0 && _frames[_head].counter <= counter) {
      confirmed += _frames[_head].points;
      _head = (_head + 1) % ACK_WINDOW_FRAMES;
      _count--;
    }
    _points -= confirmed;
    return confirmed;
  }

  // The oldest frame waits for its confirmation for more than timeoutMs: the connection is
  // dead (or the server lost the frame), the points go again on a new one. Times of millis(),
  // 32 bits on the ESP32: the difference survives the wrap around
  bool overdue(uint32_t nowMs, uint32_t timeoutMs) const {
    return _count > 0 && (uint32_t)(nowMs - _frames[_head].sentAt) > timeoutMs;
  }

 private:
  struct Frame {
    uint32_t counter;
    size_t points;
    uint32_t sentAt;
  };

  Frame _frames[ACK_WINDOW_FRAMES];
  size_t _head = 0;
  size_t _count = 0;
  size_t _points = 0;
};

#endif
