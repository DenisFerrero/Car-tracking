-- Stolen cars and cars carried away (src/services/theft.ts).

-- A theft declared by the owner, until "car found". One open per vehicle
CREATE TABLE thefts (
	id bigserial PRIMARY KEY,
	device_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	-- When it was declared; from when the route is of the thief (link and report)
	started_at timestamptz NOT NULL DEFAULT now(),
	since timestamptz NOT NULL,
	ended_at timestamptz
);
-- additive: on the new table
CREATE UNIQUE INDEX thefts_open ON thefts (device_id) WHERE ended_at IS NULL;
CREATE INDEX thefts_device ON thefts (device_id, started_at DESC);

-- For the police: plate and chassis number, as on the registration document
ALTER TABLE devices ADD COLUMN plate text NOT NULL DEFAULT '';
ALTER TABLE devices ADD COLUMN vin text NOT NULL DEFAULT '';
-- Last time the car was told as carried away: once for every place it was parked in
ALTER TABLE devices ADD COLUMN towed_at timestamptz;

-- Link of a theft (up to 72 hours, with plate and route): it ends with the theft
ALTER TABLE live_links ADD COLUMN theft_id bigint REFERENCES thefts (id) ON DELETE CASCADE;
CREATE INDEX live_links_theft ON live_links (theft_id) WHERE theft_id IS NOT NULL;

-- The new notification "towed" for who chose the kinds one by one: on where the tilt is on
-- additive: one value added to a list, the ones chosen stay
UPDATE notification_settings SET kinds = array_append(kinds, 'towed') WHERE 'tilt' = ANY (kinds) AND NOT 'towed' = ANY (kinds);
