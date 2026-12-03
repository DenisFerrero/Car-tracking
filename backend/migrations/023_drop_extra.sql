-- Extra data of the trackers (EXTRA frames, JSON of another board of the vehicle): the
-- reading from the board was never written, the firmware sends none. New data of the
-- trackers go in the optional fields of the points (src/protocol/protocol.ts).
-- Removed on purpose: scripts/check-upgrade.ts skips it (DROPPED).

-- additive: no frame writes it any more, no code reads it
DROP TABLE device_extra;
