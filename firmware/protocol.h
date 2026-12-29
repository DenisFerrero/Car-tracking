#ifndef PROTOCOL_H
#define PROTOCOL_H

// Binary protocol v2, documented in backend/src/protocol/protocol.ts and docs/firmware/protocol.md.
// Plain C++ without Arduino dependencies: it's compiled on the PC as well, by the
// cross test with the server implementation (firmware/test).

#include <stdint.h>
#include <stddef.h>

namespace proto {

const uint8_t VERSION = 2;

enum FrameType : uint8_t {
  HELLO = 1, TELEMETRY = 2, ACK = 3, COMMAND = 4, COMMAND_RESULT = 5,
  FW_OFFER = 6, FW_REQUEST = 7, FW_CHUNK = 8, FW_RESULT = 9, UPDATE_CHECK = 10,
  // 11 was EXTRA (JSON of another board), removed: never reuse it
  FW_OFFER_SIGNED = 12, TELEMETRY_ACK = 13
};

// Firmware update: data of a FW_CHUNK and largest window of a FW_REQUEST
const size_t FW_CHUNK_SIZE = 1024;
const size_t FW_MAX_WINDOW = 32 * 1024;
// FW_REFUSED: offer not taken (signature not valid for this variant and version, or a version
// not newer than the installed one)
enum FirmwareStatus : uint8_t {
  FW_INSTALLED = 0, FW_BAD_HASH = 1, FW_WRITE_FAILED = 2, FW_TOO_BIG = 3, FW_TIMEOUT = 4, FW_REFUSED = 5
};

// Commands of the server, parameters in seconds relative to the frame timestamp
enum CommandId : uint8_t { CMD_LIVE = 1, CMD_ANTITHEFT = 2, CMD_LOCATE = 3, CMD_THEFT = 4 };
enum CommandResult : uint8_t { RESULT_OK = 0, RESULT_UNKNOWN_COMMAND = 1, RESULT_EXPIRED = 2 };

enum Status : uint8_t { MOVING = 0, ENGINE_OFF = 1, HEARTBEAT = 2, ALARM = 3 };

const uint8_t FLAG_STATUS_MASK = 0x03;
const uint8_t FLAG_ALTITUDE = 0x04;
const uint8_t FLAG_PRESSURE = 0x08;
const uint8_t FLAG_TEMPERATURE = 0x10;
const uint8_t FLAG_SPEED = 0x20;
const uint8_t FLAG_SATELLITES = 0x40;
const uint8_t FLAG_EXTENDED = 0x80;

// Fields of the extension byte, Point::ext tells which ones are available
const uint8_t EXT_SIGNAL = 0x01;
const uint8_t EXT_VOLTAGE = 0x02;
const uint8_t EXT_EVENTS = 0x04;
const uint8_t EXT_CELL = 0x08;
const uint8_t EXT_STALE = 0x10;  // position of the last fix, no payload
// Optional fields (varint count, then varint id + varint length + value): new data of the
// tracker, skipped by a server that doesn't know the id. None is sent yet: a field needs
// room in Point, the record of the spool, so its format changes with the first one.
const uint8_t EXT_FIELDS = 0x20;

// Why a point was recorded besides the regular tracking
const uint8_t EVENT_MOTION = 0x01;
const uint8_t EVENT_TILT = 0x02;
const uint8_t EVENT_POWER_LOST = 0x04;
const uint8_t EVENT_LOW_BATTERY = 0x08;
// Output of the car's own anti-theft (ALARM_INPUT_SENSE): start and end of an alarm
const uint8_t EVENT_CAR_ALARM = 0x10;
const uint8_t EVENT_CAR_ALARM_END = 0x20;
// Accelerometer while driving: an impact above CRASH_THRESHOLD_MG (also wakes up a parked
// tracker), a harsh braking, acceleration or turn (the sample before it is recorded too)
const uint8_t EVENT_CRASH = 0x40;
const uint8_t EVENT_HARSH = 0x80;

// Hardware of the tracker, told to the server in the HELLO. The official images are compiled with
// none and take the options saved in the NVS (options.h): the server offers them to a tracker with
// options only with FEATURE_OPTIONS_SAVED, never with a hardware they can't handle
const uint32_t FEATURE_CAR_ALARM = 0x01;      // ALARM_INPUT_SENSE
const uint32_t FEATURE_POWER_GOOD = 0x02;     // POWER_GOOD_SENSE
const uint32_t FEATURE_VOLTAGE = 0x04;        // VEHICLE_VOLTAGE_SENSE
const uint32_t FEATURE_IGNITION_LOW = 0x08;   // IGNITION_ACTIVE_LEVEL LOW
const uint32_t FEATURE_OPTIONS_SAVED = 0x10;  // The options above are in the NVS
const uint32_t FEATURE_GNSS_EXTERNAL = 0x20;  // GNSS_SOURCE_EXTERNAL: not in the official images
// Not hardware: CMD_THEFT is known (never sent to the others: an unknown command makes the rest of its
// frame unreadable), and active now (lost with the power: the server sends it again)
const uint32_t FEATURE_THEFT = 0x40;
const uint32_t FEATURE_THEFT_ACTIVE = 0x80;

const size_t KEY_SIZE = 32;
const size_t TAG_SIZE = 8;
// Fits the WebSocket buffer of the firmware (connections.cpp)
const size_t MAX_FRAME_SIZE = 480;

// One sample, 40 bytes: it's the record format of the offline spool as well.
// FLAG_EXTENDED is set by the encoder, from the fields available in ext.
struct Point {
  uint32_t timestamp;   // unix seconds
  int32_t lat;          // 1e-5 degrees
  int32_t lon;          // 1e-5 degrees
  uint32_t cellArea;    // TAC / LAC
  uint32_t cellId;
  uint16_t mcc;
  uint16_t mnc;
  int16_t altitude;     // meters
  uint16_t pressure;    // hPa * 10
  int16_t temperature;  // °C * 10
  uint16_t voltage;     // vehicle battery, V * 100
  uint8_t speed;        // km/h
  uint8_t flags;        // status + FLAG_*
  uint8_t satellites;   // used in the fix
  uint8_t signal;       // -dBm
  uint8_t events;       // EVENT_*
  uint8_t ext;          // EXT_*
};

struct Command {
  CommandId id;
  uint32_t seconds;
};

const size_t MAX_COMMANDS = 8;

struct CommandFrame {
  uint32_t counter;
  uint32_t timestamp;   // server time, unix seconds
  Command commands[MAX_COMMANDS];
  size_t count;
  bool unknown;         // stopped at an unknown command: the ones before it are valid
};

struct DeviceInfo {
  const char *manufacturer;
  const char *model;
  const char *revision;
  const char *firmware;
  uint32_t features;    // FEATURE_*
};

// Returns the frame length, 0 when it doesn't fit
size_t buildHello(uint8_t *out, size_t capacity, const uint8_t key[KEY_SIZE], uint64_t imei,
                  uint32_t counter, uint32_t timestamp, const DeviceInfo &info);

// Encodes as many points as fit in the capacity, the number is stored in consumed.
// Returns the frame length, 0 when not even one point fits.
size_t buildTelemetry(uint8_t *out, size_t capacity, const uint8_t key[KEY_SIZE], uint32_t deviceId,
                      uint32_t counter, const Point *points, size_t count, size_t *consumed);

// Authenticates an ACK and extracts the device id, the server time and the counter of the HELLO
// it answers (the caller compares it with its HELLO: an ACK of another connection is stale)
bool parseAck(const uint8_t *frame, size_t length, const uint8_t key[KEY_SIZE], uint32_t *deviceId,
              uint32_t *timestamp, uint32_t *helloCounter);

// Authenticates a TELEMETRY_ACK: counter of the last TELEMETRY frame saved by the server (the
// ones before it on the same connection are saved too) and the server time
bool parseTelemetryAck(const uint8_t *frame, size_t length, const uint8_t key[KEY_SIZE], uint32_t *telemetryCounter,
                       uint32_t *timestamp);

// Authenticates a COMMAND frame and decodes its commands
bool parseCommand(const uint8_t *frame, size_t length, const uint8_t key[KEY_SIZE], CommandFrame &out);

// Result of a COMMAND frame, sent back to the server
size_t buildCommandResult(uint8_t *out, size_t capacity, const uint8_t key[KEY_SIZE], uint32_t deviceId,
                          uint32_t counter, uint32_t timestamp, uint32_t commandCounter, CommandResult result);

struct FirmwareOffer {
  uint32_t counter;
  uint32_t size;
  uint8_t sha256[32];
  char version[32];
};

// Authenticates a FW_OFFER of the server
bool parseFirmwareOffer(const uint8_t *frame, size_t length, const uint8_t key[KEY_SIZE], FirmwareOffer &out);

// A DER ECDSA P-256 signature is at most 72 bytes
const size_t MAX_SIGNATURE_SIZE = 72;

// Authenticates a FW_OFFER_SIGNED: the offer, then the signature of the release pipeline over
// variant, version and SHA-256 (checked by the caller, signature.h), copied in signature
bool parseSignedFirmwareOffer(const uint8_t *frame, size_t length, const uint8_t key[KEY_SIZE], FirmwareOffer &out,
                              uint8_t signature[MAX_SIGNATURE_SIZE], size_t *signatureLength);

// Plain frames of the download: request of a window, result of the installation
size_t buildFirmwareRequest(uint8_t *out, uint32_t offset, uint16_t length);
size_t buildFirmwareResult(uint8_t *out, FirmwareStatus status);

// Daily request of an automatic update (builds with AUTO_UPDATE 1): no payload, the
// server offers the newest image of the variant if the owner allows it
size_t buildUpdateCheck(uint8_t *out, size_t capacity, const uint8_t key[KEY_SIZE], uint32_t deviceId,
                        uint32_t counter, uint32_t timestamp);

// 64 hex chars to 32 bytes
bool parseHexKey(const char *hex, uint8_t key[KEY_SIZE]);

// 15 digits IMEI to integer, 0 when invalid
uint64_t parseImei(const char *imei);

}

#endif
