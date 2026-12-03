# Position from the cell (OpenCelliD)

Without a GNSS fix (garage, tunnel, underground car park) the tracker still sends the cell it is
camped on: country code (MCC), network (MNC), area and cell. The backend looks up its position
and the app shows a position *estimated from the cell*, with a radius of a few hundred metres in
town and a few kilometres in the countryside. It is optional: without it the app shows only the
last GNSS position.

## How it works

For every point with a cell the backend looks, in order, at:

1. the cells already found (table `cells`): no cost;
2. the **copy of OpenCelliD on the server** ([opencellid.org](https://opencellid.org), open data
   CC BY-SA 4.0): **the cells seen by the trackers never leave the server**;
3. if configured, a **geolocation API** compatible with MLS (`CELL_GEOLOCATION_URL`, e.g.
   BeaconDB) for the cells the copy doesn't know: the cell ids are sent to that service;
4. otherwise the cell stays *unknown*: it is tried again after 30 days, or as soon as the copy
   of its country arrives.

When the copy of a country arrives, the points already received with unknown cells of that
country get their position too, and the cells already found the updated one (every month,
with the copy). The app credits the source (*OpenCelliD (CC BY-SA 4.0)*) next
to the estimated position; the copy isn't distributed to others.

## Countries

The backend downloads one file per country, every `OPENCELLID_REFRESH_DAYS` days (30):

- the countries of **`OPENCELLID_MCC`**, always (default `222`, Italy);
- the **countries where the trackers have been** in the last `OPENCELLID_AUTO_DAYS` days (90):
  one cell of a new country is enough and its copy arrives **within an hour**. The tracker
  sends the cell in every point without a fix and, with a fix, every 30 minutes and as soon as
  the country changes. On a trip down to
  Spain, France and Spain are added by themselves while crossing them; the points without a fix
  received before the download get their position as soon as it arrives.

A country added this way that the trackers haven't seen for `OPENCELLID_AUTO_DAYS` days is
**deleted** (from the database too), like a country removed from `OPENCELLID_MCC`, at the next
hourly check. `OPENCELLID_AUTO_DAYS=0` turns the automatic countries off: only those of
`OPENCELLID_MCC`.

**Only automatic countries**: with an empty `OPENCELLID_MCC=` Italy too is downloaded like the
other countries, with the first cell seen, and deleted after `OPENCELLID_AUTO_DAYS` days without
seeing it. It saves space only in the months the trackers aren't in Italy; in exchange after
the installation, or after months with the trackers off, the copy arrives an hour after the
first cell (see [Limits](#limits)). With an empty `OPENCELLID_MCC=` and
`OPENCELLID_AUTO_DAYS=0` nothing is downloaded.

| Country | MCC | Country | MCC |
| :--- | :--- | :--- | :--- |
| Italy | 222 | Germany | 262 |
| San Marino | 292 | Slovenia | 293 |
| France | 208 | Croatia | 219 |
| Monaco | 212 | Greece | 202 |
| Spain | 214 | Netherlands | 204 |
| Portugal | 268 | Belgium | 206 |
| Switzerland | 228 | United Kingdom | 234, 235 |
| Austria | 232 | United States | 310–316 |

The codes of the test networks (`001`) and the international ones (`9xx`) are never downloaded.

## Limits

- **A new country is found from the network, not from the border.** With a fix the tracker
  checks the cell once a minute and sends it as soon as the country changes
  (`CELL_WITH_FIX_INTERVAL_SEC`, 30 minutes, in the firmware): the country counts from when the
  modem camps on a network of that country, and after the border it can stay for a few
  kilometres on the one it came from. Without network (or with the tracker on its offline
  queue) the country is found when the points arrive.
- **The first points without a fix in a new country wait.** The copy arrives within an hour plus
  the download time: until then those points have no estimated position (or get it from the
  API `CELL_GEOLOCATION_URL`, if configured) and get it as soon as the copy arrives. If the
  download fails (daily limit of OpenCelliD, service not answering, wrong token) it's tried
  again the next day.
- **A country is deleted only if the trackers don't go there.** The cell arrives every 30
  minutes of driving and in every heartbeat (every 4 hours with the car parked): a country stays
  as long as a tracker sends a point from there at least once in `OPENCELLID_AUTO_DAYS` days.
  With the trackers off or without network all that time (car parked with the battery
  disconnected) it's deleted and downloaded again at the first cell, which waits as above; the
  countries of `OPENCELLID_MCC` never.
- **Border countries.** Near a border the tracker can camp on a cell of the other country (e.g.
  Switzerland from Como): that country is downloaded too and takes space for
  `OPENCELLID_AUTO_DAYS` days.
- **Space.** About 115 MB per million cells and per country: a trip through many countries, or
  large ones (Germany, France; the United States have several codes, one file each), can take a
  few hundred MB more in the database until they are deleted.
- **Missing cells.** The data of OpenCelliD is collected by volunteers: some cells are missing,
  mostly the newest ones and those of little-visited areas. They stay *unknown* (tried again
  after 30 days, or with the API if configured).
- **Accuracy.** The position of a cell is the average of the volunteers' measurements, not that
  of the antenna: a few hundred metres in town, a few kilometres in the countryside, sometimes
  more.
- **Backend restart.** The countries seen are saved in the database at the hourly check: with a
  restart before it, those of the last hour are found again from the next cell of the same
  country.

## Production setup

1. **Account**: sign up for free on [opencellid.org](https://opencellid.org) and confirm the
   email; the page of your account has the **access token** (it starts with `pk.`). The token
   is personal: don't put it in links or reports.
2. **Token** in the car-tracking folder, like the other [secrets](install.md#secrets):

    ```sh
    printf '%s' 'pk.…' > secrets/opencellid_token
    chmod 644 secrets/opencellid_token
    ```

3. **Countries** in `.env` (the defaults are fine for Italy):

    ```sh
    OPENCELLID_MCC=222          # always; more countries separated by commas, empty = only automatic
    OPENCELLID_AUTO_DAYS=90     # countries of the trackers; 0 = only OPENCELLID_MCC
    CELL_GEOLOCATION_URL=       # optional, e.g. https://api.beacondb.net/v1/geolocate
    ```

4. **Restart**: `docker compose up -d backend` (after changing `.env`) or
   `docker compose restart backend` (only the token changed).

The first download starts within an hour of the start and for Italy takes less than a minute
plus the time to download the file (about 35 MB compressed).

| Variable | Default | |
| :--- | :--- | :--- |
| `secrets/opencellid_token` | empty | Token of the account; empty = copy off |
| `OPENCELLID_MCC` | `222` | Countries always downloaded; empty = only those where the trackers have been |
| `OPENCELLID_AUTO_DAYS` | `90` | Days a country seen by the trackers is kept (0–730; 0 = off) |
| `OPENCELLID_REFRESH_DAYS` | `30` | How often a country is downloaded again, in days (7–365) |
| `CELL_GEOLOCATION_URL` | empty | API for the cells missing in the copy |

OpenCelliD allows **2 downloads a day of each file**: the backend makes at most one a day per
country, also when it fails.

## Checking

- **Successful downloads**: in the output of the container,
  `docker compose logs backend | grep OpenCelliD` ("OpenCelliD cells imported" with country,
  cells and unknown cells found).
- **Errors**: warnings in the [platform log](logs.md) (service `cells`, "OpenCelliD cells not
  imported" with the reason). For the automatic countries the warning doesn't say which one:
  the log has no personal data and the countries visited are.
- **Full state**, in the homelab-edge folder:

    ```sh
    docker compose exec database psql -U postgres -d car_tracking \
      -c "SELECT mcc, imported_at, cells, error FROM opencellid_imports ORDER BY mcc" \
      -c "SELECT mcc, seen_at FROM opencellid_countries ORDER BY seen_at DESC"
    ```

| Error | Meaning |
| :--- | :--- |
| `Not a gzip file: INVALID_TOKEN` (or similar) | Wrong token or account not confirmed |
| `Not a gzip file: RATE_LIMITED` | Daily limit of the file reached: tried again by itself the next day |
| `HTTP 5xx` | OpenCelliD doesn't answer: tried again the next day |
| `No cells in the file` | The country has no cells in OpenCelliD |
| `File too big` | File over 500 MB compressed (no country gets there today) |

## Resources

Measured with 1.5 million cells (about Italy) on a database tuned like the one of homelab-edge
(2 GB, 2 CPUs):

| | |
| :--- | :--- |
| Space in the database | about 115 MB per million cells (168 MB for 1.5 million) |
| Download and import | 12–15 s every 30 days per country, plus the download time |
| Backend | about 2 s of CPU per import; 25 MB more RAM only during the import |
| Database | one core for 12–15 s; up to 330 MB of temporary files, deleted at the end |
| Lookup of a cell | less than a millisecond, only for the cells never seen |

The import goes through the cache of the database (`shared_buffers`): for a few minutes the
data of the other services is read again from disk. After every import the table is compacted
(`VACUUM FULL`, about a second): lookups wait meanwhile.

## Backup and restore

The copy (`opencellid_cells`, `opencellid_imports`) is in the backups of homelab-edge **without
data** (`exclude_data` in `databases.toml` there): it can be downloaded again, there's no need
to keep it in every dump. The list of the countries seen by the trackers
(`opencellid_countries`) is there instead: after a restore the backend downloads within an hour
the countries of `OPENCELLID_MCC` and those seen recently.

## Turning it off

Empty the token (`: > secrets/opencellid_token`) and `docker compose restart backend`: no more
downloads nor new countries (without `CELL_GEOLOCATION_URL` either, no lookups). The copy
already downloaded stays in the database; to delete it, in the homelab-edge folder:

```sh
docker compose exec database psql -U postgres -d car_tracking \
  -c "TRUNCATE opencellid_cells, opencellid_imports, opencellid_countries"
```
