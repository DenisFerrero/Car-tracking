-- Alarms nobody answers and trackers that go silent (src/services/incidents.ts, silence.ts).

-- An alarm of a tracker until somebody says "seen it": repeated to the owner, then told to the
-- person chosen as contact. Saved with its notification, a restart doesn't lose it. One open per
-- vehicle: the next alarms join it
CREATE TABLE alarm_incidents (
	id bigserial PRIMARY KEY,
	device_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	-- Kind of the first alarm and of the last one
	kind text NOT NULL,
	last_kind text NOT NULL,
	-- When the first alarm happened; when it was told (the waits count from here)
	happened_at timestamptz NOT NULL,
	opened_at timestamptz NOT NULL DEFAULT now(),
	last_at timestamptz NOT NULL,
	repeated_at timestamptz,
	escalated_at timestamptz,
	-- The contact it was told to
	contact_id integer REFERENCES users (id) ON DELETE SET NULL,
	closed_at timestamptz,
	-- seen, back (the tracker sent an ordinary trip after a silence), expired, removed
	closed_as text,
	seen_by integer REFERENCES users (id) ON DELETE SET NULL
);
-- additive: on the new table
CREATE UNIQUE INDEX alarm_incidents_open ON alarm_incidents (device_id) WHERE closed_at IS NULL;
CREATE INDEX alarm_incidents_device ON alarm_incidents (device_id, closed_at DESC);
CREATE INDEX alarm_incidents_contact ON alarm_incidents (contact_id) WHERE contact_id IS NOT NULL;

-- Notifications of an incident: told again, and taken off the other phones once seen
ALTER TABLE notifications ADD COLUMN incident_id bigint REFERENCES alarm_incidents (id) ON DELETE SET NULL;
CREATE INDEX notifications_incident ON notifications (incident_id) WHERE incident_id IS NOT NULL;

-- The viewer told when the owner doesn't answer: it ends with the share. One per vehicle
ALTER TABLE device_users ADD COLUMN alarm_contact boolean NOT NULL DEFAULT false;
-- additive: false in every row already there, out of the index
CREATE UNIQUE INDEX device_users_contact ON device_users (device_id) WHERE alarm_contact;
-- Owner: alarms without an answer told again; the motion alone waits for an answer too
ALTER TABLE device_users ADD COLUMN alarm_repeat boolean NOT NULL DEFAULT true;
ALTER TABLE device_users ADD COLUMN alarm_motion boolean NOT NULL DEFAULT false;

-- Connection lost without its regular end while the tracker was sending an alarm; NULL once it's back
ALTER TABLE devices ADD COLUMN link_lost_at timestamptz;

-- Trackers silent when they shouldn't be: in the middle of a trip, or of an alarm
CREATE TABLE silences (
	id bigserial PRIMARY KEY,
	device_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	reason text NOT NULL CHECK (reason IN ('trip', 'alarm')),
	-- Last point before the silence and its place, last contact with the server
	since timestamptz NOT NULL,
	lat double precision,
	lon double precision,
	last_seen_at timestamptz NOT NULL,
	-- In a quiet place: followed, not told
	quiet boolean NOT NULL DEFAULT false,
	created_at timestamptz NOT NULL DEFAULT now(),
	ended_at timestamptz
);
CREATE INDEX silences_device ON silences (device_id, created_at DESC);
-- additive: on the new table
CREATE UNIQUE INDEX silences_open ON silences (device_id) WHERE ended_at IS NULL;

-- Places where the tracker has no network during an ordinary trip (garage, tunnel)
CREATE TABLE quiet_places (
	id serial PRIMARY KEY,
	device_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	lat double precision NOT NULL,
	lon double precision NOT NULL,
	-- Learned from a trip, or chosen by the owner
	learned boolean NOT NULL,
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX quiet_places_device ON quiet_places (device_id);

-- The new notification "silence" for who chose the kinds one by one: on where the tracker not
-- reachable is on, it's the same worry told earlier
-- additive: one value added to a list, the ones chosen stay
UPDATE notification_settings SET kinds = array_append(kinds, 'silence') WHERE 'offline' = ANY (kinds) AND NOT 'silence' = ANY (kinds);
