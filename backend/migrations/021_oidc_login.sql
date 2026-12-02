-- Login with OpenID Connect (Authelia): the backend is the client, then issues its own
-- sessions as before. The local login (password, TOTP, recovery codes, passkeys, invites) is
-- gone; its tables and columns stay, unused, as the migrations only add.

-- Subject of the user at the provider ("sub"): accounts of the previous versions are linked by
-- email at the first login, then by subject. Last login at the provider: the sessions end when
-- it's older than OIDC_REAUTH_DAYS (NULL for every existing account: they all log in again)
ALTER TABLE users ADD COLUMN oidc_subject text;
ALTER TABLE users ADD COLUMN identity_checked_at timestamptz;
-- additive: new column, NULL in every existing row, NULLs don't collide
CREATE UNIQUE INDEX users_oidc_subject ON users (oidc_subject);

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
