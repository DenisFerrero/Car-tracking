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
