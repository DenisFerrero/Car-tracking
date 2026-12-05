-- Time of the authentication at the provider (auth_time of the id_token) of a login, given
-- to the session at the exchange: a silent login (the provider remembered the user) doesn't
-- count as a recent authentication for the sensitive actions (requireRecentLogin).
ALTER TABLE oidc_logins ADD COLUMN authenticated_at timestamptz;
