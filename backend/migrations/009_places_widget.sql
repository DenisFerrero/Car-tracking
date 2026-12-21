-- Addresses instead of coordinates, widget of the home screen updated by push.
--
-- Addresses: reverse geocoding of Photon (GEOCODING_URL, src/services/places.ts), one row per
-- point rounded to 1e-4 degrees (about 10 m) and language. label NULL: Photon found nothing
-- there (asked again after a day). Kept 180 days from the last answer.
CREATE TABLE places (
	lat_e4 integer NOT NULL,
	lon_e4 integer NOT NULL,
	locale text NOT NULL CHECK (locale IN ('it', 'en')),
	label text,
	resolved_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (lat_e4, lon_e4, locale)
);

-- The car shown by the widget of the home screen of this phone (Android app): a silent push
-- when its state changes, the app redraws the widget also when it is closed
ALTER TABLE push_targets ADD COLUMN widget_device_id integer REFERENCES devices (id) ON DELETE SET NULL;
