-- Alerts of each user on the trips of a device they see (src/services/driving.ts):
-- - speed_alert: km/h above which a trip is notified, NULL = off (a young driver, a car lent)
-- - usage_schedule: hours of the week in which a trip is notified, as the schedule of the areas
--   ({ "days": [1..7], "from": "HH:MM", "to": "HH:MM" }), NULL = off (the car out at night)
-- One notification per trip and alert: *_alerted_at is the time of the last moving point of the
-- trip already notified, a longer stop starts a new trip.
ALTER TABLE device_users ADD COLUMN speed_alert integer CHECK (speed_alert BETWEEN 30 AND 250);
ALTER TABLE device_users ADD COLUMN speed_alerted_at timestamptz;
ALTER TABLE device_users ADD COLUMN usage_schedule jsonb;
ALTER TABLE device_users ADD COLUMN usage_alerted_at timestamptz;
