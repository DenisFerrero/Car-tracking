# Database backups

The backups of the database are made by **homelab-edge**, for every database of its shared
PostgreSQL (its guide *Backup dei database*): car-tracking has no service of its own.

- **Every night** (`DATABASE_BACKUP_TIME` in the `.env` of homelab-edge, default 3:30) a
  compressed `pg_dump` of `car_tracking`, counted as good only after reading it back in full.
  The dumps are in `database/backups/car_tracking/` of homelab-edge: `daily/` (last 7),
  `weekly/` (Monday copy, last 4), `monthly/` (copy of day 1, last 6). The copy of OpenCelliD
  (`opencellid_cells`, `opencellid_imports`) is there without data (`exclude_data` in
  `databases.toml` there): after a restore the backend downloads it again within an hour, with
  the countries seen recently by the trackers ([Position from the cell](opencellid.md#backup-and-restore)).
- **Every week** (`DATABASE_CHECK_DAY`, default Sunday) an **integrity check** of the database
  in use (`pg_amcheck`: indexes and tables without corrupted pages).
- When the backup or the check fail, the monitoring of homelab-edge emails the members of
  `car-tracking-admin` (field `service` of `databases.toml` there) and of `monitoring-admin`.

The state is also in **Account → Administration**: date and size of the last backup, result of
the integrity check, with a warning when the last backup failed or is older than 26 hours, or
when the check failed or is older than 9 days. The backend reads only the two state files
(`last-backup.json`, `last-check.json`), mounted read-only: it never sees the dumps.

## Copy off the server

A backup on the same disk doesn't protect from a failure or a theft of the server. The copy is
made by homelab-edge (its guide *Copia dei backup fuori dal server*): a single restic job, in an
**encrypted** repository (S3, Backblaze B2, SFTP, a network disk...), copies the dumps of the
databases and, for car-tracking, the folders `secrets/` and `documents/` (field `backup` of
`edge/service.toml`; on a server already in use run `offsite.py setup` of homelab-edge again, so that
the copy includes the documents too).
**Keep the restic password and `secrets/crypto_master_key` in a password manager off the
server**: without the first the repository can't be read, without the second the trackers no
longer connect to the restored server and the documents of the vehicles no longer open.

The [documents](install.md#documents) aren't in the dumps: the database only holds their list and keys. The file
of a deleted document stays 30 days in `documents/removed/`: when a dump of those days is restored
the backend puts it back by itself. On another server restore `documents/` too from the copy off the
server, with the same owner (uid 1000).

## Restore

Done by homelab-edge with the superuser of the database (its guide *Backup dei database*):

```sh
# In the homelab-edge folder. Try on a separate database, without touching the one in use
python3 database/database.py restore car_tracking database/backups/car_tracking/daily/<file>.dump --into car_tracking_test
# Real restore: stop the backend, replace the database, then start the backend
docker compose -f <car-tracking folder>/docker-compose.yml stop backend
python3 database/database.py restore car_tracking database/backups/car_tracking/daily/<file>.dump
docker compose -f <car-tracking folder>/docker-compose.yml start backend
```

The recreated database has the owner, permissions and extensions of `databases.toml` and the
TimescaleDB jobs (compression, retention) start again at once. A dump loads only with the same
TimescaleDB version it comes from. On another server the dumps come first from the copy off the
server (guide of homelab-edge), then they are restored as above; the files of `secrets/` are
needed too (same `crypto_master_key`).

## Authelia and lldap

Users, groups, passwords and passkeys are in homelab-edge, with its backup (`kit/backup.sh`) and
its restore (`kit/restore.sh`), guide *Backup e ripristino* there. The accounts of the platform
stay in the database: after a restore of lldap the users with the same email are linked again
by themselves at their first login.
