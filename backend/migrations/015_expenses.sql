-- Expenses of a vehicle other than the fuel (trackers and vehicles without tracker): with the
-- refuels they are the money really spent, apart from the costs of the trips, which are an
-- estimate per km. The amounts are in euro.
CREATE TABLE expenses (
	id serial PRIMARY KEY,
	device_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	category text NOT NULL CHECK (category IN ('tolls', 'parking', 'fines', 'insurance', 'tax', 'maintenance', 'tyres', 'washing', 'other')),
	day date NOT NULL,
	amount double precision NOT NULL CHECK (amount > 0 AND amount <= 100000),
	odometer_km integer CHECK (odometer_km >= 0 AND odometer_km <= 5000000),
	note text NOT NULL DEFAULT '',
	-- Entered marking a deadline as done: its line in the log of the maintenance
	maintenance_log_id integer REFERENCES maintenance_log (id) ON DELETE SET NULL,
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX expenses_device ON expenses (device_id, day);
CREATE INDEX expenses_maintenance_log ON expenses (maintenance_log_id) WHERE maintenance_log_id IS NOT NULL;
