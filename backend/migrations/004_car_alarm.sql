-- Car's own anti-theft wired to the tracker (ALARM_INPUT_SENSE of the firmware): the tracker
-- tells it in the HELLO (FEATURE_* bits) and sends the start and the end of every alarm as
-- events of its points (CAR_ALARM, CAR_ALARM_END). The alarm is never paused: the owner is
-- always notified, the viewers of the tracker unless they turn it off.
ALTER TABLE devices ADD COLUMN features integer NOT NULL DEFAULT 0;
-- Alarm of the car in progress: time of its first point, cleared by the end
ALTER TABLE devices ADD COLUMN car_alarm_since timestamptz;
-- Viewers: notification of the car alarm (the owner can't turn it off)
ALTER TABLE device_users ADD COLUMN car_alarm_notify boolean NOT NULL DEFAULT true;
-- Points with the start of a car alarm
ALTER TABLE daily_stats ADD COLUMN car_alarms integer NOT NULL DEFAULT 0;
