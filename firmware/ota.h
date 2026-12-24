#ifndef OTA_H
#define OTA_H

#include "protocol.h"

// Firmware update over the air, on the connection of the server. The FW_OFFER (size and
// SHA-256, authenticated with the device key; on the official images only the FW_OFFER_SIGNED
// with the signature of the release pipeline over variant, version and SHA-256, checked in
// uplink.cpp with the versions older or equal to the installed one refused) arrives after the
// ACK; otaRun() downloads
// the image in windows into the other OTA partition and activates it only if the SHA-256
// matches; otaRestart() reboots. The new firmware is confirmed at its first ACK: if after
// OTA_ROLLBACK_ATTEMPTS connections it never reached the server, it goes back by itself to the
// previous one, still in the other partition.

typedef bool (*ConnectFunction)();

// Frames of the server, from uplinkOnFrame()
void otaOffer(const proto::FirmwareOffer &offer);
void otaOnChunk(const uint8_t *data, size_t length);
// An offer not taken (signature or version): FW_REFUSED to the server, which ends the update
void otaRefuse();

// An offer is waiting for otaRun()
bool otaPending();

// Downloads and installs the offered image within budgetMs, reconnecting with connect when
// the connection drops (the server offers the image again, the download resumes). True when
// installed: call otaRestart(). Otherwise it reports the failure to the server; stopped by
// interrupted (an alarm, the ignition) it reports nothing and the server offers it again.
bool otaRun(unsigned long budgetMs, ConnectFunction connect, bool (*interrupted)());

// Reboots with the new firmware. pauseSec: what is left of the anti-theft pause of the owner,
// the RTC memory is lost
void otaRestart(uint32_t pauseSec);
// The pause saved by otaRestart(), once
uint32_t otaTakePause();

// First ACK of this firmware: it works, no rollback
void otaConfirm();
// Just installed and never connected yet
bool otaUnconfirmed();
// A connection of the new firmware failed: after OTA_ROLLBACK_ATTEMPTS back to the previous one
#define OTA_ROLLBACK_ATTEMPTS 6
void otaAttemptFailed();

#endif
