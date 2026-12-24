-- Late points being summarized: the marks of daily_pending move here while the job works on them, so
-- a stop of the server halfway leaves them for the next run
CREATE TABLE daily_running (
	device_id integer PRIMARY KEY REFERENCES devices (id) ON DELETE CASCADE,
	since timestamptz NOT NULL
);

-- Last proposal of a parking: a restart of the server doesn't propose the same stop again
ALTER TABLE devices ADD COLUMN parking_prompted_at timestamptz;

-- Downloads of an image that ran out of time (weak network): tried again a few times
ALTER TABLE firmware_updates ADD COLUMN timeouts integer NOT NULL DEFAULT 0;
