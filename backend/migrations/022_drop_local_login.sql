-- Leftovers of the local login (021_oidc_login) and of the Firebase push notifications:
-- password hashes, TOTP secrets, passkeys, recovery codes, invites and push tokens are no
-- longer read by any code, and they shouldn't stay in the database and in its dumps.
-- Removed on purpose: scripts/check-upgrade.ts skips them (DROPPED).

-- additive: unused since 021 (login with Authelia), secrets of the old login
DROP TABLE passkeys;
-- additive: unused since 021, secrets of the old login
DROP TABLE recovery_codes;
-- additive: unused since 021, challenges of the old passkeys
DROP TABLE webauthn_challenges;
-- additive: unused since 021, invite links of the old login
DROP TABLE invites;
-- additive: push notifications removed, tokens of the phones
DROP TABLE push_tokens;

-- additive: unused since 021, password hash, TOTP secrets and lockout of the old login
ALTER TABLE users
	DROP COLUMN password_hash,
	DROP COLUMN totp_secret,
	DROP COLUMN totp_pending,
	DROP COLUMN totp_last_step,
	DROP COLUMN failed_logins,
	DROP COLUMN locked_until;
