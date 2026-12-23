# Server updates

At every release published on GitHub the pipeline (`.github/workflows/release.yml`) builds the
backend image, web app included, for **amd64 and arm64** and publishes it on the GitHub
Container Registry:

```text
ghcr.io/<owner>/<repository>:1.1.2   exact version
ghcr.io/<owner>/<repository>:1.1     latest patch of 1.1
ghcr.io/<owner>/<repository>:1       latest 1.x version
ghcr.io/<owner>/<repository>:latest  latest release
```

A [pre-release](../development/releases.md#publishing-a-pre-release) gets only the tag of its exact
version (`:1.2.0-rc.1`): who follows `:1` or `:latest` doesn't install it.

## Using the release image

In the `.env` of the server:

```sh
BACKEND_IMAGE=ghcr.io/<owner>/<repository>:1
```

```sh
docker compose pull backend
docker compose up -d                        # without --build
```

Pin the **major version** (`:1`), not `latest`: minor versions and patches stay compatible, a
new major version (e.g. a TimescaleDB upgrade or a configuration change) has to be read in the
release notes and applied by hand. The major version is that of the latest release (*Releases*
page of the repository; the version in development is in `backend/package.json`): a tag that
doesn't exist yet makes `docker compose pull` fail with *manifest unknown*.

!!! note "Package visibility"
    The package `ghcr.io/<owner>/<repository>` published by the pipeline takes the visibility of
    the repository: with a public repository it is public at once and can be pulled without
    credentials. If `docker compose pull` answers *denied* or *unauthorized* (private repository,
    or a package created by a push by hand) make it public from **Packages → the package → Package
    settings → Change visibility**, or use `docker login ghcr.io` on the server with a token that
    has only the `read:packages` permission.

## Automatic updates with Watchtower

The backend is updated by the single [Watchtower](https://github.com/nicholas-fedor/watchtower)
of homelab-edge (the maintained fork: the original `containrrr/watchtower` project is archived
since December 2025), shared by every service of the server: car-tracking has none of its own,
which would update the same container a second time. `BACKEND_IMAGE` in `.env` is enough.

- Every night at 4:00 (`UPDATES_SCHEDULE` in the `.env` of homelab-edge, cron format with
  seconds) it checks the tag of
  `BACKEND_IMAGE`; when it changed it pulls the new image, recreates **only the backend** (the
  only container with the `com.centurylinklabs.watchtower.enable` label) and removes the old
  one.
- The time comes after the nightly [backup](backup.md) of the database by homelab-edge (3:30,
  `DATABASE_BACKUP_TIME` there): there's always a dump from before the update.
- The database migrations run when the new container starts.
- The monitoring of homelab-edge emails the members of `car-tracking-admin` and `monitoring-admin` after every
  update, with the versions.

### Assessment

| Aspect | Assessment |
| :--- | :--- |
| Reliability | Good for a personal instance: it compares the digest of the tag and recreates the container with the same Compose configuration |
| Risks | Access to the Docker socket (root on the server: use the official image with a pinned version); no automatic rollback if the new backend doesn't start |
| Mitigations | Major version tag, backup before the update, notifications, releases published only after the tests of the pipeline |
| GitHub Free limits | None for public repositories: public GHCR packages have no storage or transfer limits, Linux runners (arm64 too) are free. With a private repository GHCR counts storage and transfer against the free quota (500 MB) |

### Back to the previous version

```sh
# .env: BACKEND_IMAGE=ghcr.io/<owner>/<repository>:1.1.1
docker compose up -d backend
```

If the new version applied migrations the old one can't handle, restore the backup of the
night too (see [Backups](backup.md#restore)).

## Firmware and app

Updates of the trackers and of the Android app don't go through here: the backend reads the
releases of `GITHUB_REPO` (see [Firmware](../firmware/index.md#remote-updates-ota) and
[App](../app/index.md#updates)).
