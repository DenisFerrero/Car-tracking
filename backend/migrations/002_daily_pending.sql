-- Days of a device to summarize again: points that arrive after the job stored their day (the
-- offline spool of a tracker, a server that was off for days). The job recomputes the last 3
-- days at every run; older points mark here the earliest time of the device, and the next run
-- recomputes from that day on, then clears the mark. Only the late points (older than 2 days)
-- write here: the usual inserts just compare a timestamp.
CREATE TABLE daily_pending (
	device_id integer PRIMARY KEY REFERENCES devices (id) ON DELETE CASCADE,
	since timestamptz NOT NULL
);

CREATE FUNCTION mark_daily_pending () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.time < now() - interval '2 days' THEN
		INSERT INTO daily_pending (device_id, since) VALUES (NEW.device_id, NEW.time)
		ON CONFLICT (device_id) DO UPDATE SET since = excluded.since WHERE daily_pending.since > excluded.since;
	END IF;
	RETURN NULL;
END
$$;

-- After the insert: the duplicates skipped by ON CONFLICT DO NOTHING don't mark anything
CREATE TRIGGER positions_daily_pending AFTER INSERT ON positions FOR EACH ROW EXECUTE FUNCTION mark_daily_pending();
