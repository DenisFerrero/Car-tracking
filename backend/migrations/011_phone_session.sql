-- The session that asked for the upload token of a phone (hash, as in sessions): when the user ends
-- that session the token ends with it (src/http/session.ts). NULL: tokens given before
ALTER TABLE devices ADD COLUMN upload_session bytea;
CREATE INDEX devices_upload_session ON devices (upload_session) WHERE upload_session IS NOT NULL;
