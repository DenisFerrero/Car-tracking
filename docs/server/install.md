# Installazione del server

Requisiti: un server Linux con Docker e Docker Compose (amd64 o arm64, anche un Raspberry Pi
4/5), un dominio e, per i tracker, la porta 443 raggiungibile da Internet, inoltrata dal router al server.

## 1. Variabili d'ambiente

Copia `.env.example` in `.env` e sostituisci **tutti** i valori (valori casuali:
`openssl rand -hex 32`, vedi [Generare i segreti](#generare-i-segreti)):

| Variabile | Significato |
| :--- | :--- |
| `DOMAIN` | Dominio pubblico, es. *tracking.mydomain.com*: web app, tracker e indirizzo di ritorno dell'accesso registrato in Authelia |
| `COMPOSE_PROFILES`, `EDGE_EXTERNAL` | Modalità: `standalone` e `false` con Traefik, Authelia, lldap e TimescaleDB su questo server; vuoto e `true` dietro homelab-edge (vedi sotto) |
| `BASE_DOMAIN`, `AUTH_HOST`, `USERS_HOST` | Dominio del cookie di Authelia, pagina di accesso e gestione utenti (lldap) |
| `ACME_EMAIL`, `SMTP_*`, `FIRST_ADMIN_*`, `EDGE_BACKUP_*` | Kit: avvisi di Let's Encrypt, email di Authelia (codici per le passkey, password dimenticata), primo amministratore, backup di Authelia e lldap |
| `OIDC_*` | [Accesso con Authelia](access.md#impostazioni): gruppi, nuovo accesso ogni `OIDC_REAUTH_DAYS` giorni, segreto del client |
| `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD` | Database e [account dedicato](#database) di backend e backup, raggiungibile solo dalla rete interna `db` |
| `POSTGRES_ADMIN_PASSWORD` | Solo standalone: superutente `postgres` del database, usato solo al primo avvio |
| `POSTGRES_HOST`, `DATABASE_EXTERNAL`, `DATABASE_NETWORK` | Dietro homelab-edge: `homelab-db`, `true`, `homelab-db` (il suo database condiviso) |
| `CRYPTO_MASTER_KEY` | Segreto (min 32 caratteri) da cui derivano le chiavi e i codici di abbinamento dei tracker. Se cambia, i tracker vanno riprogrammati: **fanne un backup** |
| `RETENTION_DAYS`, `SIM_BUDGET_MB`, `OFFLINE_AFTER_HOURS` | Conservazione dei dati, piano dati della SIM (grafico del traffico), avviso di tracker non raggiungibile |
| `PHONE_RETENTION_DAYS` | Conservazione delle posizioni personali dei telefoni (default 30), più breve di quella dei veicoli |
| `TIMEZONE` | Fuso dei giorni delle statistiche, degli orari delle aree e dei backup |
| `LOG_RETENTION_DAYS`, `LOG_SLOW_REQUEST_MS`, `LOG_SLOW_QUERY_MS` | [Log della piattaforma](logs.md): giorni di conservazione (default 30), soglie di richiesta e query lenta |
| `GITHUB_REPO`, `GITHUB_TOKEN` | Firmware e versioni dell'app dalle release del repository (`proprietario/nome`); se il repository cambia nome si aggiorna solo questa variabile. Token opzionale (limite di richieste) |
| `FUEL_PRICES_URL` | Prezzi medi settimanali dei carburanti del MASE; vuoto per disattivarli |
| `MAP_TILE_URL`, `MAP_ATTRIBUTION` | Tasselli della mappa (OpenStreetMap di default, vedi sotto) |
| `CELL_GEOLOCATION_URL` | Posizione stimata dalla cella senza fix GNSS, es. `https://api.beacondb.net/v1/geolocate` |
| `FCM_SERVICE_ACCOUNT_FILE` | Notifiche push Android (Firebase, opzionali) |
| `BACKEND_IMAGE` | Immagine delle release al posto della compilazione locale (vedi [Aggiornamenti](updates.md)) |

I file con segreti (`.env`, `firmware/secrets.h`, `secrets/`, keystore Android) sono esclusi
da git.

!!! note "Mappe"
    L'app usa [flutter_map](https://github.com/fleaflet/flutter_map) (l'equivalente Flutter di
    Leaflet) con i tasselli di OpenStreetMap: nessuna chiave e nessun costo. I server di
    OpenStreetMap sono per un uso leggero ([tile usage policy](https://operations.osmfoundation.org/policies/tiles/)):
    con molti utenti imposta in `MAP_TILE_URL` un fornitore compatibile o un proprio server di
    tasselli. Google Maps richiede invece una chiave API legata a un account di fatturazione.

## Generare i segreti

Valori da creare una volta e conservare in un gestore di password **fuori dal server**.
I valori casuali in esadecimale vanno bene ovunque, anche dentro un URL:

```sh
openssl rand -hex 32      # 64 caratteri esadecimali
```

| Variabile | Come ottenerla |
| :--- | :--- |
| `POSTGRES_PASSWORD` | `openssl rand -hex 32`. Finisce dentro `DATABASE_URL`: evita `/`, `+`, `=` (quindi niente base64). Cambiarla dopo il primo avvio richiede anche `ALTER USER` nel database |
| `POSTGRES_ADMIN_PASSWORD` | `openssl rand -hex 32` (solo standalone). Diversa da `POSTGRES_PASSWORD`: nessun servizio la usa |
| `CRYPTO_MASTER_KEY` | `openssl rand -hex 32`. **Non cambiarla mai**: da essa derivano le chiavi dei tracker |
| `RESTIC_PASSWORD` | `openssl rand -hex 32` (solo con il profilo `offsite`). Senza di essa la copia fuori dal server non si legge |
| `ACME_EMAIL` | Un tuo indirizzo: Let's Encrypt lo usa per gli avvisi di scadenza |
| Segreti di Authelia e lldap, segreto del client | Li genera `edge/setup.sh` in `edge/data/prod/secrets/` (fuori da git) la prima volta e poi li riusa |
| `GITHUB_REPO` | `proprietario/nome` del repository con le release (es. `mionome/car-tracking`) |
| `GITHUB_TOKEN` | Facoltativo: *Settings → Developer settings → Fine-grained tokens*, accesso *Public repositories (read-only)*, nessun permesso aggiuntivo; con un repository privato *Contents: read* su quel repository |
| `AWS_*` / `B2_*` | Chiavi del bucket per `offsite`: utente IAM con accesso al solo bucket (S3) o *Application Key* limitata al bucket (Backblaze B2) |
| `FCM_SERVICE_ACCOUNT_FILE` | Facoltativo: console Firebase → *Impostazioni progetto → Account di servizio → Genera nuova chiave privata*, salva il JSON in `secrets/fcm.json` |

I segreti della pipeline di GitHub (`ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`,
`ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`) non vanno nel `.env`: vedi
[Release e pipeline](../development/releases.md#segreti-e-variabili).

## 2. Esposizione: una sola porta sul router

Il backend deve essere raggiungibile in HTTPS su un dominio vero: lo richiedono Authelia e il
tracker, che si collega in `wss://<dominio>/tracker`.

1. I domini (record DNS `A`/`AAAA` di `DOMAIN`, `AUTH_HOST` e `USERS_HOST`) puntano all'IP
   pubblico di casa; con un IP dinamico usa un servizio DNS dinamico.
2. Sul router inoltra **solo la porta TCP 443** all'IP del server. La porta 80 serve solo al
   reindirizzamento verso HTTPS e può restare chiusa.
3. Traefik ottiene i certificati Let's Encrypt con la sfida **TLS-ALPN** sulla 443 e li
   rinnova da solo. TLS 1.2+ con le sole suite ECDHE GCM/ChaCha20 (`modern@file` del kit) e
   nessun timeout di lettura: vanno bene ai modem dei tracker (A7670, mbedTLS dell'ESP32), che
   tengono la connessione aperta.

Esposta c'è solo la 443: il tracker si autentica con la sua chiave a ogni frame, le persone
passano da Authelia (password e passkey o app di autenticazione); Traefik e il backend
limitano le richieste per indirizzo.

## 3. Avvio

Traefik, Authelia e lldap vengono dal **kit di homelab-edge** copiato in `edge/`; le etichette
di Traefik del backend sono le stesse nelle due modalità (rete `edge`).

### Da solo (standalone)

Il server non ha homelab-edge: il kit gira qui (`COMPOSE_PROFILES=standalone`,
`EDGE_EXTERNAL=false`, `EDGE_SERVICES=edge/service.toml`).

```sh
bash edge/setup.sh          # segreti, configurazione di Authelia, gruppi e primo amministratore in lldap
docker compose up -d --build
```

`setup.sh` crea i gruppi `car-tracking` e `car-tracking-admin` e, con `FIRST_ADMIN_USER` e
`FIRST_ADMIN_EMAIL`, il primo amministratore (chiede la sua password). Va rilanciato dopo ogni
modifica a `edge/service.toml` o alle variabili del kit: segreti, utenti e passkey restano.

### Dietro homelab-edge

Sul server c'è già homelab-edge (Traefik, Authelia, lldap per tutti i servizi):

1. nel `.env`: `COMPOSE_PROFILES=` (vuoto), `EDGE_EXTERNAL=true` e
   `OIDC_CLIENT_SECRET_FILE` con il segreto generato dal kit di homelab-edge
   (`<homelab-edge>/kit/data/prod/secrets/oidc_client_car_tracking`);
2. nel `services.toml` di homelab-edge includi `edge/service.toml` di questo repository e
   imposta `CAR_TRACKING_HOST` nel suo `.env`, poi lancia il suo `kit/setup.sh`;
3. database `car_tracking` sul PostgreSQL condiviso di homelab-edge (vedi [Database](#database)):
   `POSTGRES_HOST=homelab-db`, `DATABASE_EXTERNAL=true`, `DATABASE_NETWORK=homelab-db` e
   `POSTGRES_PASSWORD` con la password generata da homelab-edge;
4. `docker compose up -d --build`: il backend si aggancia alle reti esterne `edge` e
   `homelab-db`.

Il monitoraggio di homelab-edge controlla ogni minuto `/healthz` del backend (campo `health` di
`edge/service.toml`, `python3 monitoring/monitor.py setup` di homelab-edge): se non risponde
scrive ai membri di `car-tracking-admin` in lldap. Scrive anche quando un container del progetto
è non sano, per esempio il servizio `backup` con l'ultimo dump più vecchio di 26 ore.

### Database

Backend e backup entrano sempre con un **account dedicato** (`POSTGRES_USER`, predefinito
`car_tracking`): proprietario del solo database `POSTGRES_DB`, non superutente, nessun altro
account del server può aprire quel database. Il superutente `postgres` non lo usa nessun
servizio.

- **Standalone**: al primo avvio con `volumes/timescaledb` vuoto l'immagine crea il superutente
  con `POSTGRES_ADMIN_PASSWORD` e lancia `database/init.sh`: account dedicato con
  `POSTGRES_PASSWORD`, database di sua proprietà chiuso agli altri account, estensioni
  `timescaledb`, `citext` e `pg_stat_statements` (questa la può creare solo il superutente; il
  backend può azzerarne le statistiche per le [query lente](logs.md)). Le stesse estensioni e
  gli stessi permessi vanno in `template1`, con la scrittura nel catalogo di TimescaleDB e
  l'impostazione `timescaledb.restoring`: così [ripristino e prova settimanale](backup.md)
  ricreano il database senza superutente. Dopo un aggiornamento dell'immagine si rilancia:
  `docker compose exec timescaledb sh /docker-entrypoint-initdb.d/100_app_account.sh`.
- **Dietro homelab-edge**: database e account li crea homelab-edge nel suo PostgreSQL condiviso
  (`timescaledb-ha`, stessa versione di TimescaleDB dell'immagine standalone), che ospita anche
  Travel Planner con il suo account. In homelab-edge `databases.toml` dichiara `car_tracking`
  (`recreate = true`), `python3 database/database.py setup` lo prepara e la password è in
  `database/data/secrets/db_car_tracking`. Con `COMPOSE_PROFILES` vuoto la TimescaleDB di
  questo compose non parte.

I dump di TimescaleDB si caricano solo con la stessa versione dell'estensione: tra standalone e
homelab-edge la versione è la stessa (`timescale/timescaledb:2.32.2-pg17` e
`timescaledb-ha:pg17.12-ts2.32.2`).

### Passare all'account dedicato

Le installazioni precedenti usano come account del backend il superutente creato
dall'immagine (`POSTGRES_USER`), che non si può declassare: si passa con un dump e un
ripristino, che porta anche TimescaleDB alla versione nuova.

```sh
docker compose run --rm backup now                      # copia di sicurezza con la versione attuale
git pull                                                # o la nuova immagine delle release
# .env: POSTGRES_ADMIN_PASSWORD; ancora COMPOSE_PROFILES=standalone, niente POSTGRES_HOST
docker compose stop backend backup
docker compose up -d timescaledb                        # immagine nuova, dati di prima
docker compose exec timescaledb psql -X -U car_tracking -d car_tracking -c "ALTER EXTENSION timescaledb UPDATE"
docker compose run --rm backup now                      # dump con TimescaleDB 2.32.2
docker compose down
sudo mv volumes/timescaledb volumes/timescaledb.prima   # i dati di prima restano qui
```

Poi il database nuovo:

- standalone: `docker compose up -d timescaledb` (lo prepara `database/init.sh`);
- dietro homelab-edge: `python3 database/database.py setup` in homelab-edge, poi nel `.env`
  `COMPOSE_PROFILES=` vuoto, `EDGE_EXTERNAL=true` e le variabili del database (vedi sopra).

E il ripristino del dump appena fatto, con l'account dedicato:

```sh
docker compose run --rm backup restore /backups/daily/<file>.dump --yes
docker compose up -d
```

`volumes/timescaledb.prima` si cancella quando tutto funziona.

### Dopo l'avvio

L'immagine compila l'app web Flutter e la serve dallo stesso backend. Le migrazioni del
database vengono applicate all'avvio. Il primo amministratore entra con **Accedi** (pagina di
Authelia) e registra una passkey da **Account → Password e passkey**.

Per non compilare sul server usa l'immagine delle release: vedi [Aggiornamenti](updates.md).

`GET /healthz` risponde `200 {"ok": true, "database": true}` solo se il database risponde
entro 3 secondi, altrimenti `503`: lo usano l'healthcheck del container e un eventuale
monitoraggio esterno (es. Uptime Kuma). Finché il database non è raggiungibile (fermo, in
riavvio o in avvio) anche le chiamate alle API rispondono `503` con `Retry-After: 10` e la app
mostra *Servizio momentaneamente non disponibile*; il backend si ricollega da solo appena il
database torna, senza riavvii.

### Aggiornare da una versione con Traefik proprio

Le versioni precedenti avevano il profilo `traefik` e la rete `car-tracking_edge`. Per passare
al kit senza chiedere di nuovo i certificati:

```sh
docker compose --profile traefik down
mkdir -p edge/data/prod/letsencrypt && cp volumes/letsencrypt/acme.json edge/data/prod/letsencrypt/
# .env: variabili nuove di .env.example (kit e OIDC_*), poi
bash edge/setup.sh && docker compose up -d --build
```

Gli utenti si creano in lldap con la stessa email dei loro account: vedi
[Passare da password e TOTP ad Authelia](access.md#passare-da-password-e-totp-ad-authelia).

## 4. Utenti e accesso

- Nessuna registrazione pubblica: gli utenti si creano in **lldap** (`https://USERS_HOST`) e
  si mettono nel gruppo `car-tracking`; gli amministratori anche in `car-tracking-admin`.
  Dettagli in [Accesso con Authelia](access.md).
- Accesso su Authelia con password e **passkey** (impronta/volto, anche sincronizzate su
  Google/Apple) o app di autenticazione: il secondo fattore è obbligatorio.
- Password dimenticata: *Reimposta la password* sulla pagina di Authelia (serve `SMTP_*`).
- Ogni utente vede solo i propri dispositivi e quelli condivisi con lui. L'amministratore
  gestisce gli utenti ma non vede i loro dispositivi.
- **Lingua**: italiano e inglese, scelta dal telefono o dal browser al primo accesso e salvata
  nell'account; le notifiche push arrivano nella lingua dell'utente.

## 5. Primo tracker

Il provisioning (chiave del tracker, etichetta con QR code) è descritto in
[Firmware](../firmware/index.md#provisioning). L'utente aggiunge poi il tracker da
**Dispositivi → Aggiungi** con la procedura guidata.
