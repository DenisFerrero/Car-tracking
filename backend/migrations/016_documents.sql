-- Documents and receipts of a vehicle: here the index and the key of each file, the files are
-- encrypted in the folder DOCUMENTS_DIR (src/services/documents.ts). Without the row a file
-- can't be read again.
CREATE TABLE documents (
	id serial PRIMARY KEY,
	device_id integer NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
	-- Who uploaded it: the space of each user is limited
	user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	kind text NOT NULL CHECK (kind IN ('registration', 'insurance', 'tax', 'inspection', 'receipt', 'other')),
	title text NOT NULL DEFAULT '',
	note text NOT NULL DEFAULT '',
	expires_on date,
	-- Name in the folder, key of the file wrapped with the one of the server
	file uuid NOT NULL UNIQUE,
	wrapped_key bytea NOT NULL,
	mime text NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')),
	bytes integer NOT NULL CHECK (bytes > 0),
	-- What it's the receipt of, one at most
	expense_id integer REFERENCES expenses (id) ON DELETE SET NULL,
	refuel_id integer REFERENCES refuels (id) ON DELETE SET NULL,
	maintenance_log_id integer REFERENCES maintenance_log (id) ON DELETE SET NULL,
	-- The deadline made from its expiry
	deadline_id integer REFERENCES maintenance (id) ON DELETE SET NULL,
	created_at timestamptz NOT NULL DEFAULT now(),
	CHECK (num_nonnulls(expense_id, refuel_id, maintenance_log_id) <= 1)
);
CREATE INDEX documents_device ON documents (device_id);
CREATE INDEX documents_user ON documents (user_id);
CREATE INDEX documents_expense ON documents (expense_id) WHERE expense_id IS NOT NULL;
CREATE INDEX documents_refuel ON documents (refuel_id) WHERE refuel_id IS NOT NULL;
CREATE INDEX documents_maintenance_log ON documents (maintenance_log_id) WHERE maintenance_log_id IS NOT NULL;
CREATE INDEX documents_deadline ON documents (deadline_id) WHERE deadline_id IS NOT NULL;
