-- Schema of the platform. Time series (positions, traffic, platform log) are TimescaleDB
-- hypertables, everything else plain tables. Retention of the time series is set at startup
-- from RETENTION_DAYS and LOG_RETENTION_DAYS (src/main.ts). The following migrations only add
-- (src/migrations.test.ts, scripts/check-upgrade.ts).

CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE EXTENSION IF NOT EXISTS citext;

-- ---------------------------------------------------------------- users and login

CREATE TABLE users (
	id serial PRIMARY KEY,
	email citext NOT NULL UNIQUE,
	name text NOT NULL,
	is_admin boolean NOT NULL DEFAULT false,
	disabled boolean NOT NULL DEFAULT false,
	-- Language of the app; NULL until the app detects it
	locale text CHECK (locale IN ('it', 'en')),
	created_at timestamptz NOT NULL DEFAULT now(),
	-- Users don't see each other: they become friends with the code of one of them (typed or
	-- read from its QR code), and share their devices only with friends. NULL until the user
	-- opens the friends page; a new code makes the old one useless.
	friend_code text UNIQUE,
	-- Summary of the month: a notification at the start of every month with the totals of
	-- the month just ended (monthly_summaries)
	monthly_summary boolean NOT NULL DEFAULT true,
	-- Administrators: a push notification when the platform log gets an error never seen in
	-- the last 30 days
	admin_alerts boolean NOT NULL DEFAULT true,
	-- Subject of the user at the OpenID Connect provider (Authelia, "sub"); when it changes
	-- (database of the provider created again) the account is found by email. Last login at
	-- the provider: the sessions end when it's older than OIDC_REAUTH_DAYS.
	oidc_subject text,
	identity_checked_at timestamptz
);
CREATE UNIQUE INDEX users_oidc_subject ON users (oidc_subject);

-- Sessions issued by the backend after the login at the provider
CREATE TABLE sessions (
	-- sha256 of the token: a database dump doesn't give usable sessions
	token_hash bytea PRIMARY KEY,
	user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	-- 'web' (cookie) or 'app' (bearer token in the secure storage of the phone)
	client text NOT NULL CHECK (client IN ('web', 'app')),
	user_agent text NOT NULL DEFAULT '',
	ip inet,
	created_at timestamptz NOT NULL DEFAULT now(),
	last_seen_at timestamptz NOT NULL DEFAULT now(),
	-- Last authentication at the provider: sensitive changes require a recent one
	authenticated_at timestamptz NOT NULL DEFAULT now(),
	expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE auth_events (
	id bigserial PRIMARY KEY,
	user_id integer REFERENCES users (id) ON DELETE CASCADE,
	email citext,
	event text NOT NULL,
	ip inet,
	user_agent text NOT NULL DEFAULT '',
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_events_user ON auth_events (user_id, created_at DESC);

-- Logins in progress: state, nonce and PKCE verifier of the request to the provider, then the
-- one-time code given to the app (2 minutes), bound to the verifier of the app. Secrets
-- received back from the browser (state, code) are stored hashed.
CREATE TABLE oidc_logins (
	id serial PRIMARY KEY,
	state_hash bytea NOT NULL UNIQUE,
	nonce text NOT NULL,
	code_verifier text NOT NULL,
	-- sha256 (base64url) of the verifier kept by the app until the exchange
	app_challenge text NOT NULL,
	target text NOT NULL CHECK (target IN ('web', 'app')),
	-- Route of the web app to open after the login
	return_path text NOT NULL DEFAULT '/',
	-- New authentication required at the provider (confirmation of a sensitive change)
	fresh boolean NOT NULL DEFAULT false,
	created_at timestamptz NOT NULL DEFAULT now(),
	expires_at timestamptz NOT NULL,
	completed_at timestamptz,
	user_id integer REFERENCES users (id) ON DELETE CASCADE,
	exchange_code_hash bytea UNIQUE,
	exchange_expires_at timestamptz,
	exchanged_at timestamptz
);
CREATE INDEX oidc_logins_expires ON oidc_logins (expires_at);

-- ---------------------------------------------------------------- friends

-- Both directions are stored: (a, b) and (b, a)
CREATE TABLE friendships (
	user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	friend_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (user_id, friend_id),
	CHECK (user_id <> friend_id)
);

-- The code of a user makes a request: the friendship starts only when the other user
-- accepts it (two requests between the same users are an immediate friendship)
CREATE TABLE friend_requests (
	from_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	to_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (from_id, to_id),
	CHECK (from_id <> to_id)
);
CREATE INDEX friend_requests_to ON friend_requests (to_id);

-- ---------------------------------------------------------------- devices

-- Trackers, phones and vehicles:
-- - tracker: a vehicle with a tracker installed; the row holds the hardware of the tracker
--   (IMEI, firmware, downlink counter), moved to another vehicle with the tracker
--   (tracker_installations), the previous one becoming a 'vehicle' that keeps its history;
-- - phone: shares its own position with the app, without a tracker: no IMEI, no commands, no
--   alarms; its positions go to the same hypertable, with the accuracy of the fix;
-- - vehicle: a car without a tracker, fed by the phone of its owner while driving. Trips,
--   costs, odometer, deadlines and areas work like on a tracker.
CREATE TABLE devices (
	id serial PRIMARY KEY,
	imei text UNIQUE CHECK (imei ~ '^[0-9]{15}$'),
	name text NOT NULL DEFAULT '',
	color text NOT NULL DEFAULT '#1E88E5',
	manufacturer text NOT NULL DEFAULT '',
	model text NOT NULL DEFAULT '',
	revision text NOT NULL DEFAULT '',
	firmware text NOT NULL DEFAULT '',
	-- First HELLO received: the wizard waits for it
	registered_at timestamptz,
	last_seen_at timestamptz,
	-- Offline notification already sent for the current silence
	offline_notified boolean NOT NULL DEFAULT false,
	-- Counter of the frames sent to the tracker (ACK and COMMAND share the key and the
	-- direction, so they share the counter too): max(unix seconds, previous + 1)
	downlink_counter bigint NOT NULL DEFAULT 0,
	created_at timestamptz NOT NULL DEFAULT now(),
	kind text NOT NULL DEFAULT 'tracker' CHECK (kind IN ('tracker', 'phone', 'vehicle')),
	-- Upload token of a phone: the background service of the app sends the positions with
	-- it, without the session of the user (it survives logouts of other devices and gives
	-- access only to the positions of that phone). Only the SHA-256; a new token replaces
	-- the old one.
	upload_token_hash bytea UNIQUE,
	-- Phones: last battery level (%), and the pause chosen from the notification
	battery smallint CHECK (battery BETWEEN 0 AND 100),
	paused_until timestamptz,
	-- Odometer: reading entered by the owner minus the km of that day before the reading;
	-- current value = base + km of the days since odometer_day
	odometer_base double precision,
	odometer_day date,
	-- Low resting voltage of the car battery: notified at most once every 14 days
	battery_health_alerted_at timestamptz,
	-- Costs of the trips: model of the vehicle, fuel (for the national average price), unit
	-- preferred for the consumption (litres per 100 km or km per litre). Electric: kWh
	-- (charges, kWh/100 km, price per kWh); a hybrid without plug runs on petrol.
	vehicle_model text NOT NULL DEFAULT '',
	fuel_unit text NOT NULL DEFAULT 'l_per_100km' CHECK (fuel_unit IN ('l_per_100km', 'km_per_l')),
	fuel_type text CHECK (fuel_type IN ('petrol', 'diesel', 'lpg', 'electric', 'hybrid')),
	-- The weekly national average price is added to the history of the fuel price
	fuel_price_auto boolean NOT NULL DEFAULT false,
	-- Automatic updates: the tracker asks once a day (only builds with AUTO_UPDATE 1) and
	-- installs the newest image of its variant if the owner allows it
	auto_update boolean NOT NULL DEFAULT true,
	update_checked_at timestamptz,
	-- Vehicles kept for their history (e.g. sold car): hidden from the map
	archived_at timestamptz,
	-- Price and consumption of the trips from the refuels
	rates_from_refuels boolean NOT NULL DEFAULT true,
	-- Proposal of a parking when the ignition goes off (trackers): a notification to the owner
	parking_prompt boolean NOT NULL DEFAULT false,
	CONSTRAINT devices_identity CHECK ((kind = 'tracker') = (imei IS NOT NULL))
);

CREATE TABLE device_users (
	device_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	-- owner: the user who added the tracker (commands, settings, history, sharing);
	-- viewer: a share, only the current position and a few non sensitive values
	role text NOT NULL CHECK (role IN ('owner', 'viewer')),
	-- End of a temporary share, NULL = until revoked
	expires_at timestamptz CHECK (role = 'viewer' OR expires_at IS NULL),
	created_by integer REFERENCES users (id) ON DELETE SET NULL,
	created_at timestamptz NOT NULL DEFAULT now(),
	-- Alerts chosen by each user for each device they see:
	-- - low battery of a shared phone (viewers): threshold in %, NULL = off; notified once
	--   per discharge (again after a charge 10 points above the threshold)
	-- - long stop: hours standing still outside the areas of the user, NULL = off; the start
	--   of the stop already notified (one notification per stop)
	battery_alert integer DEFAULT 20 CHECK (battery_alert BETWEEN 5 AND 50),
	battery_alerted boolean NOT NULL DEFAULT false,
	stop_alert_hours integer CHECK (stop_alert_hours BETWEEN 1 AND 72),
	stop_alerted_at timestamptz,
	PRIMARY KEY (device_id, user_id)
);
CREATE INDEX device_users_user ON device_users (user_id);
-- One owner per tracker
CREATE UNIQUE INDEX device_users_owner ON device_users (device_id) WHERE role = 'owner';

-- Trackers installed in the vehicles of the users (see devices)
CREATE TABLE tracker_installations (
	id serial PRIMARY KEY,
	imei text NOT NULL,
	vehicle_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	installed_at timestamptz NOT NULL DEFAULT now(),
	removed_at timestamptz
);
CREATE INDEX tracker_installations_vehicle ON tracker_installations (vehicle_id, installed_at DESC);
CREATE UNIQUE INDEX tracker_installations_current ON tracker_installations (imei) WHERE removed_at IS NULL;

-- Commands for the trackers. Pending ones are sent when the tracker subscribes to its
-- command topic; a newer command supersedes the older pending ones.
CREATE TABLE commands (
	id bigserial PRIMARY KEY,
	device_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	counter bigint NOT NULL,
	-- [{ "id": 1, "seconds": 600 }, ...] as in server/protocol
	payload jsonb NOT NULL,
	created_by integer REFERENCES users (id) ON DELETE SET NULL,
	created_at timestamptz NOT NULL DEFAULT now(),
	sent_at timestamptz,
	result smallint,
	result_at timestamptz,
	superseded boolean NOT NULL DEFAULT false,
	UNIQUE (device_id, counter)
);
CREATE INDEX commands_pending ON commands (device_id) WHERE result IS NULL AND NOT superseded;

-- ---------------------------------------------------------------- firmware

-- Images uploaded by the administrator (npm run firmware) or downloaded from the releases of
-- the repository, installed by the owners on their trackers: the server offers the image in a
-- frame authenticated with the key of the tracker (size + SHA-256), the tracker downloads it
-- on the same connection and installs it only if the SHA-256 matches. variant = build of the
-- firmware (board and connection mode), reported by the tracker after the "+" of its version
-- (2.3.0+default)
CREATE TABLE firmware_images (
	id serial PRIMARY KEY,
	version text NOT NULL,
	variant text NOT NULL,
	size integer NOT NULL,
	sha256 bytea NOT NULL,
	data bytea NOT NULL,
	notes text NOT NULL DEFAULT '',
	created_at timestamptz NOT NULL DEFAULT now(),
	-- The release it comes from (GITHUB_REPO), empty for the uploaded ones
	release_url text NOT NULL DEFAULT '',
	-- Signature of an official image: ECDSA P-256 (DER) of its SHA-256, made by the release
	-- pipeline (asset firmware-<variant>.bin.sig). The trackers built with the public key
	-- install only the signed images (FW_OFFER_SIGNED); NULL for the images without one.
	signature bytea,
	UNIQUE (version, variant)
);

-- Update requested for a tracker: done when the HELLO reports the new version
CREATE TABLE firmware_updates (
	device_id integer PRIMARY KEY REFERENCES devices (id) ON DELETE CASCADE,
	firmware_id integer NOT NULL REFERENCES firmware_images (id) ON DELETE CASCADE,
	requested_by integer REFERENCES users (id) ON DELETE SET NULL,
	requested_at timestamptz NOT NULL DEFAULT now(),
	-- Bytes sent so far (the download resumes from here after a lost connection)
	sent integer NOT NULL DEFAULT 0,
	-- FW_RESULT of the tracker: installed (rebooting) or the reason of the failure
	status text,
	finished_at timestamptz,
	-- Update started by the tracker (UPDATE_CHECK), not by the owner
	automatic boolean NOT NULL DEFAULT false
);

-- Latest release of the Android app on GitHub, shown by the app to offer the update
CREATE TABLE app_release (
	id boolean PRIMARY KEY DEFAULT true CHECK (id),
	version text NOT NULL,
	url text NOT NULL,
	apk_url text NOT NULL,
	published_at timestamptz NOT NULL,
	checked_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- time series

CREATE TABLE positions (
	time timestamptz NOT NULL,
	-- No foreign key on the hypertables: every new chunk would add the trigger of the key
	-- to devices, locking it (deadlock with the commands, which lock their device row).
	-- Devices are never deleted; a released tracker loses its rows explicitly.
	device_id integer NOT NULL,
	-- NULL when the tracker never had a fix (only the cell locates it)
	lat double precision,
	lon double precision,
	altitude smallint,
	speed smallint,                   -- km/h
	pressure real,                    -- hPa
	temperature real,                 -- °C
	voltage real,                     -- V, vehicle battery
	satellites smallint,
	signal smallint,                  -- dBm
	events smallint NOT NULL DEFAULT 0,
	status smallint NOT NULL,         -- 0 moving, 1 engine off, 2 heartbeat, 3 alarm
	-- Position of the last fix, the GNSS had no fix at this time
	stale boolean NOT NULL DEFAULT false,
	mcc smallint,
	mnc smallint,
	cell_area integer,
	cell_id bigint,
	-- Radius of the fix in meters (phones; NULL for the trackers)
	accuracy integer,
	PRIMARY KEY (device_id, time)
);
SELECT create_hypertable('positions', 'time', chunk_time_interval => interval '7 days');
ALTER TABLE positions SET (timescaledb.compress, timescaledb.compress_segmentby = 'device_id', timescaledb.compress_orderby = 'time');
SELECT add_compression_policy('positions', interval '14 days');

-- Bytes received and sent per frame, for the data usage charts (200 MB SIM)
CREATE TABLE traffic (
	time timestamptz NOT NULL,
	-- No foreign key on the hypertables (see positions)
	device_id integer NOT NULL,
	-- frame type of the protocol, 0 = MQTT connection
	frame_type smallint NOT NULL,
	uplink boolean NOT NULL,
	bytes integer NOT NULL
);
SELECT create_hypertable('traffic', 'time', chunk_time_interval => interval '30 days');
CREATE INDEX traffic_device ON traffic (device_id, time DESC);
ALTER TABLE traffic SET (timescaledb.compress, timescaledb.compress_segmentby = 'device_id');
SELECT add_compression_policy('traffic', interval '30 days');

-- Log of the platform for the analysis afterwards: errors and warnings of the backend,
-- slow HTTP requests (by route pattern), slow queries (from pg_stat_statements). Equal
-- entries of a few seconds are one row with their count; duration_ms = the longest one.
-- Kept LOG_RETENTION_DAYS days (retention policy set at startup). No personal data.
CREATE TABLE platform_log (
	time timestamptz NOT NULL DEFAULT now(),
	kind text NOT NULL CHECK (kind IN ('error', 'warning', 'slow_request', 'slow_query')),
	source text NOT NULL,
	message text NOT NULL,
	count integer NOT NULL DEFAULT 1,
	duration_ms double precision,
	details jsonb NOT NULL DEFAULT '{}'
);
SELECT create_hypertable('platform_log', 'time', chunk_time_interval => interval '1 day');
CREATE INDEX platform_log_kind ON platform_log (kind, time DESC);

-- ---------------------------------------------------------------- notifications

CREATE TABLE notifications (
	id bigserial PRIMARY KEY,
	user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	device_id integer REFERENCES devices (id) ON DELETE CASCADE,
	-- motion, tilt, power_lost, low_battery, offline, online, geofence_enter, geofence_exit
	kind text NOT NULL,
	-- Values of the text, localized by the app: { device, area, time }
	data jsonb NOT NULL DEFAULT '{}',
	lat double precision,
	lon double precision,
	created_at timestamptz NOT NULL DEFAULT now(),
	read_at timestamptz
);
CREATE INDEX notifications_user ON notifications (user_id, created_at DESC);

-- Kinds of notification each user wants, per device; no row = every kind
CREATE TABLE notification_settings (
	user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	device_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	kinds text[] NOT NULL,
	PRIMARY KEY (user_id, device_id)
);

-- Push notifications (src/services/push.ts): the phone or browser of a session that asked for
-- them, removed with the session (logout, revoked, expired, account deleted).
--  - fcm: registration token of Firebase Cloud Messaging and the AES-256-GCM key generated by
--    the app (32 bytes): the content travels encrypted through Google;
--  - web: Web Push subscription of the browser, its public key (P-256, 65 bytes) and its
--    authentication secret (16 bytes), RFC 8291.
-- locale: language of the device, for the text written by the server.
CREATE TABLE push_targets (
	id serial PRIMARY KEY,
	session_hash bytea NOT NULL UNIQUE REFERENCES sessions (token_hash) ON DELETE CASCADE,
	user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	kind text NOT NULL CHECK (kind IN ('fcm', 'web')),
	address text NOT NULL UNIQUE,
	key bytea NOT NULL,
	auth bytea,
	locale text NOT NULL CHECK (locale IN ('it', 'en')),
	created_at timestamptz NOT NULL DEFAULT now(),
	CHECK ((kind = 'web') = (auth IS NOT NULL))
);
CREATE INDEX push_targets_user ON push_targets (user_id);

-- One summary of the month per user and month (users.monthly_summary)
CREATE TABLE monthly_summaries (
	user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	month date NOT NULL,
	sent_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (user_id, month)
);

-- Arrival areas: a user is notified when a device enters (or leaves) a circle or a polygon,
-- e.g. "almost home". Owners and viewers can create them on the devices they see.
CREATE TABLE geofences (
	id serial PRIMARY KEY,
	user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	device_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	name text NOT NULL,
	lat double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
	lon double precision NOT NULL CHECK (lon BETWEEN -180 AND 180),
	radius integer NOT NULL CHECK (radius BETWEEN 50 AND 50000),   -- meters
	notify_enter boolean NOT NULL DEFAULT true,
	notify_exit boolean NOT NULL DEFAULT false,
	-- Side of the border at the last position evaluated, NULL until the first one
	inside boolean,
	-- Time of that position: older points (offline queue sent later) are skipped
	checked_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT now(),
	-- Active only in some hours of some days, in TIMEZONE:
	-- { "days": [1..7] (Monday = 1), "from": "HH:MM", "to": "HH:MM" }, from > to across
	-- midnight, from = to the whole day; NULL = always
	schedule jsonb,
	-- Drawn as a polygon ([[lat, lon], ...], 3-50 vertices) instead of a circle: lat, lon and
	-- radius are then its center and the circle around it (map, list)
	polygon jsonb
);
CREATE INDEX geofences_device ON geofences (device_id);
CREATE INDEX geofences_user ON geofences (user_id, device_id);

-- ---------------------------------------------------------------- cells

-- Position of the serving cells, cache of CELL_GEOLOCATION_URL
CREATE TABLE cells (
	mcc smallint NOT NULL,
	mnc smallint NOT NULL,
	area integer NOT NULL,
	cell_id bigint NOT NULL,
	-- NULL when the service doesn't know the cell
	lat double precision,
	lon double precision,
	accuracy integer,
	fetched_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (mcc, mnc, area, cell_id)
);

-- Copy of OpenCelliD (opencellid.org, CC BY-SA 4.0) for the countries OPENCELLID_MCC, downloaded
-- by the backend (src/services/cells.ts): positions of the cells looked up on the server, the
-- cells the trackers see never leave it. Replaced country by country at every download.
CREATE TABLE opencellid_cells (
	mcc smallint NOT NULL,
	mnc smallint NOT NULL,
	area bigint NOT NULL,
	cell_id bigint NOT NULL,
	lat double precision NOT NULL,
	lon double precision NOT NULL,
	-- Estimated range of the cell in metres, and how many measures made it
	range integer NOT NULL,
	samples integer NOT NULL,
	PRIMARY KEY (mcc, mnc, area, cell_id)
);

-- Countries where the trackers have been (mobile country code of the cells they send): also
-- downloaded while seen in the last OPENCELLID_AUTO_DAYS days
CREATE TABLE opencellid_countries (
	mcc smallint PRIMARY KEY,
	seen_at timestamptz NOT NULL
);

-- Last download of each country: tried again the next day after a failure
CREATE TABLE opencellid_imports (
	mcc smallint PRIMARY KEY,
	attempted_at timestamptz NOT NULL,
	imported_at timestamptz,
	cells integer NOT NULL DEFAULT 0,
	error text
);

-- ---------------------------------------------------------------- vehicle

-- Summary of a device per day (local day in TIMEZONE), computed by the job for the past
-- days: statistics over months, health of the car battery, odometer
CREATE TABLE daily_stats (
	device_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	day date NOT NULL,
	distance_km double precision NOT NULL,
	-- From the trip log: trips marked business / personal
	business_km double precision NOT NULL,
	personal_km double precision NOT NULL,
	driving_min integer NOT NULL,
	trips integer NOT NULL,
	max_speed integer NOT NULL,
	-- Trackers: median voltage of the car battery parked for at least 2 hours (no surface
	-- charge), lowest voltage of the day
	rest_voltage double precision,
	min_voltage double precision,
	-- Estimated bytes on the SIM, points with alarm events
	traffic_bytes bigint NOT NULL,
	alarms integer NOT NULL,
	PRIMARY KEY (device_id, day)
);

-- Trip log: purpose and note of a trip, by its start (trips are computed from the positions)
CREATE TABLE trip_tags (
	device_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	start timestamptz NOT NULL,
	purpose text CHECK (purpose IN ('business', 'personal')),
	note text NOT NULL DEFAULT '',
	PRIMARY KEY (device_id, start)
);

-- Deadlines of a car: by date (inspection, insurance, tax) and/or by km (service, tyres);
-- recurring ones move forward when marked done
CREATE TABLE maintenance (
	id serial PRIMARY KEY,
	device_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	kind text NOT NULL CHECK (kind IN ('service', 'inspection', 'insurance', 'tax', 'tyres', 'other')),
	title text NOT NULL DEFAULT '',
	due_date date,
	due_km integer,
	every_months integer CHECK (every_months BETWEEN 1 AND 120),
	every_km integer CHECK (every_km BETWEEN 100 AND 200000),
	-- Notified this many days / km before
	remind_days integer NOT NULL DEFAULT 30,
	remind_km integer NOT NULL DEFAULT 1000,
	-- 0 nothing sent, 1 "soon" sent, 2 "due" sent
	notified_stage smallint NOT NULL DEFAULT 0,
	note text NOT NULL DEFAULT '',
	created_at timestamptz NOT NULL DEFAULT now(),
	CHECK (due_date IS NOT NULL OR due_km IS NOT NULL)
);
CREATE INDEX maintenance_device ON maintenance (device_id);

CREATE TABLE maintenance_log (
	id serial PRIMARY KEY,
	device_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	kind text NOT NULL,
	title text NOT NULL,
	done_on date NOT NULL,
	km integer,
	note text NOT NULL DEFAULT '',
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX maintenance_log_device ON maintenance_log (device_id, done_on DESC);

-- Values that change over time: price of the fuel per litre (or kWh), consumption (always in
-- l/100 km or kWh/100 km), wear per km (tyres, maintenance, depreciation: e.g. the ACI tables)
-- and mileage allowance for the business km (€/km). A trip uses the values valid on its day
-- (local day in TIMEZONE); trips before the first value use the first one.
CREATE TABLE vehicle_rates (
	device_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	kind text NOT NULL CHECK (kind IN ('price', 'consumption', 'wear', 'reimbursement')),
	valid_from date NOT NULL,
	value double precision NOT NULL CHECK (value >= 0 AND value <= 100),
	-- Entered by the owner, the national average of the week, or computed from the refuels
	-- (recomputed at every change of the refuels; a value of the owner on the same day wins)
	source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'auto', 'refuel')),
	PRIMARY KEY (device_id, kind, valid_from)
);

-- National average prices per litre, weekly survey of the Ministry (MASE), Mondays
CREATE TABLE fuel_averages (
	fuel text NOT NULL,
	week date NOT NULL,
	price double precision NOT NULL,
	PRIMARY KEY (fuel, week)
);

-- Refuels of a vehicle (trackers and vehicles without tracker): litres (kWh for an electric
-- one), amount paid, odometer, full tank or not. Between two full tanks the litres put in give
-- the real consumption; the amount gives the price per litre.
CREATE TABLE refuels (
	id serial PRIMARY KEY,
	device_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	day date NOT NULL,
	litres double precision NOT NULL CHECK (litres > 0 AND litres <= 500),
	-- Amount paid in euro, NULL when not entered
	cost double precision CHECK (cost >= 0 AND cost <= 10000),
	odometer_km integer CHECK (odometer_km >= 0 AND odometer_km <= 5000000),
	full_tank boolean NOT NULL DEFAULT true,
	note text NOT NULL DEFAULT '',
	created_at timestamptz NOT NULL DEFAULT now(),
	-- Charges of an electric vehicle: at home or at a public station
	place text CHECK (place IN ('home', 'public'))
);
CREATE INDEX refuels_device ON refuels (device_id, day);

-- Parking of a vehicle: where and since when, the end of the paid time when there is one
-- (ticket, disc; none when it's paid by the minute), a reminder some minutes before. Ends
-- when the vehicle leaves or by hand; one at a time per vehicle.
CREATE TABLE parkings (
	id serial PRIMARY KEY,
	device_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	lat double precision CHECK (lat BETWEEN -90 AND 90),
	lon double precision CHECK (lon BETWEEN -180 AND 180),
	started_at timestamptz NOT NULL DEFAULT now(),
	expires_at timestamptz,
	remind_minutes integer NOT NULL DEFAULT 10 CHECK (remind_minutes BETWEEN 0 AND 120),
	note text NOT NULL DEFAULT '',
	reminded_at timestamptz,
	expired_notified_at timestamptz,
	ended_at timestamptz
);
CREATE UNIQUE INDEX parkings_active ON parkings (device_id) WHERE ended_at IS NULL;
CREATE INDEX parkings_due ON parkings (expires_at) WHERE ended_at IS NULL AND expires_at IS NOT NULL;

-- Temporary links to the live position of a device for who has no account ("I'm on my way"):
-- 1-24 hours, revocable, only the latest position (no history, no data of the tracker).
-- The token is stored as its hash.
CREATE TABLE live_links (
	id serial PRIMARY KEY,
	device_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	token_hash bytea NOT NULL UNIQUE,
	label text NOT NULL DEFAULT '',
	expires_at timestamptz NOT NULL,
	revoked_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT now(),
	last_viewed_at timestamptz
);
CREATE INDEX live_links_device ON live_links (device_id);

-- ---------------------------------------------------------------- dashboards

-- Dashboards of the users: widgets chosen from the catalog of metrics
-- (src/services/metrics.ts), saved as JSON { version, period, widgets } and validated by
-- the backend. Each dashboard belongs to one user; one of them can be the current one,
-- shown in the analysis of every vehicle instead of the standard one.
CREATE TABLE dashboards (
	id serial PRIMARY KEY,
	user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	name text NOT NULL,
	layout jsonb NOT NULL,
	is_current boolean NOT NULL DEFAULT false,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dashboards_user ON dashboards (user_id, id);
CREATE UNIQUE INDEX dashboards_current ON dashboards (user_id) WHERE is_current;

-- Layouts sent to friends: a copy of the widgets without the vehicles of the sender (every
-- widget on "all"), until the friend uses it with its own vehicles or declines it. Deleting
-- the dashboard withdraws the layouts not used yet; a new send replaces the old copy.
CREATE TABLE dashboard_shares (
	id serial PRIMARY KEY,
	dashboard_id integer NOT NULL REFERENCES dashboards (id) ON DELETE CASCADE,
	from_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	to_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	name text NOT NULL,
	layout jsonb NOT NULL,
	created_at timestamptz NOT NULL DEFAULT now(),
	UNIQUE (dashboard_id, to_id)
);
CREATE INDEX dashboard_shares_to ON dashboard_shares (to_id, id);
