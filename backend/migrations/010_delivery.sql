-- Delivery of the alarms: what is still to be told survives a stop of the server and a failure of
-- the push services.

-- Events of the points saved and not told yet, written with their point in one transaction
-- (src/services/alarms.ts): the tracker sends again only what was not saved
CREATE TABLE pending_events (
	device_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	time timestamptz NOT NULL,
	events integer NOT NULL,
	lat double precision,
	lon double precision,
	attempts integer NOT NULL DEFAULT 0,
	next_attempt_at timestamptz NOT NULL DEFAULT now(),
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (device_id, time)
);

-- One notification per user for the same event (device/kind/time), also when it's told again after
-- a failure halfway. NULL: the other notifications
ALTER TABLE notifications ADD COLUMN dedupe text;
-- additive: the column is new, NULL in every row already there and out of the index
CREATE UNIQUE INDEX notifications_dedupe ON notifications (user_id, dedupe) WHERE dedupe IS NOT NULL;

-- Push notifications to send, one row per device of the user, removed once the push service
-- takes them (src/services/push.ts)
CREATE TABLE push_queue (
	notification_id bigint NOT NULL REFERENCES notifications (id) ON DELETE CASCADE,
	target_id integer NOT NULL REFERENCES push_targets (id) ON DELETE CASCADE,
	attempts integer NOT NULL DEFAULT 0,
	next_attempt_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (target_id, notification_id)
);
CREATE INDEX push_queue_notification ON push_queue (notification_id);
