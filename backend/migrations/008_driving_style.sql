-- Who drove, how, crashes, fuel stations.
--
-- Drivers: the phone of a user that recognizes a car (its Bluetooth, Android Auto) tells the
-- server while it is in it: one row per stay of a user in a car (src/services/drivers.ts),
-- merged with the next one when they are close. A trip gets the driver who was in the car for
-- most of it, or the one chosen by the owner on the trip (trip_tags.driver_id).
CREATE TABLE driver_presence (
	device_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	start timestamptz NOT NULL,
	"end" timestamptz NOT NULL,
	PRIMARY KEY (device_id, user_id, start),
	CHECK ("end" >= start)
);
CREATE INDEX driver_presence_device_end ON driver_presence (device_id, "end");
-- Driver chosen by the owner for a trip: a user who sees the device (NULL: the phones decide)
ALTER TABLE trip_tags ADD COLUMN driver_id integer REFERENCES users (id) ON DELETE SET NULL;

-- Driving style of the day: harsh brakings, accelerations and turns (events HARSH of the
-- trackers, speed changes of the phones), score 0-100 of the trips (NULL without trips),
-- crashes (event CRASH of the trackers)
ALTER TABLE daily_stats ADD COLUMN harsh_events integer NOT NULL DEFAULT 0;
ALTER TABLE daily_stats ADD COLUMN driving_score integer;
ALTER TABLE daily_stats ADD COLUMN crashes integer NOT NULL DEFAULT 0;

-- Fuel stations of Italy and their prices: open data of the Ministry of Enterprises (MIMIT),
-- the registry and the prices communicated by the stations, a new extraction every morning
-- (src/services/stations.ts). Replaced at each download; the prices keep the time the station
-- communicated them.
CREATE TABLE fuel_stations (
	id integer PRIMARY KEY,
	name text NOT NULL,
	brand text NOT NULL,
	address text NOT NULL,
	city text NOT NULL,
	lat double precision NOT NULL,
	lon double precision NOT NULL
);
CREATE INDEX fuel_stations_position ON fuel_stations (lat, lon);
CREATE TABLE fuel_station_prices (
	station_id integer NOT NULL REFERENCES fuel_stations (id) ON DELETE CASCADE,
	-- petrol, diesel, lpg: the fuels of the vehicles (the premium ones are left out)
	fuel text NOT NULL,
	self boolean NOT NULL,
	price double precision NOT NULL,
	updated_at timestamptz NOT NULL,
	PRIMARY KEY (station_id, fuel, self)
);
-- Date of the extraction stored (one row)
CREATE TABLE fuel_stations_state (
	id boolean PRIMARY KEY DEFAULT true CHECK (id),
	extracted date NOT NULL,
	updated_at timestamptz NOT NULL DEFAULT now()
);
