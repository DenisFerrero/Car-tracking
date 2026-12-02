# Installazione del server

Requisiti: un server Linux con Docker e Docker Compose (amd64 o arm64, anche un Raspberry Pi
4/5), un dominio e, per i tracker, la porta 443 raggiungibile da Internet, inoltrata dal router al server.
Sul server serve **homelab-edge** (ingresso HTTPS, accesso con Authelia e lldap, database
condiviso, aggiornamenti e copia dei backup fuori dal server per tutti i servizi): vedi
[Avvio](#3-avvio).

## 1. Variabili d'ambiente

Copia `.env.example` in `.env` e sostituisci **tutti** i valori (valori casuali:
`openssl rand -hex 32`, vedi [Generare i segreti](#generare-i-segreti)):

| Variabile | Significato |
| :--- | :--- |
| `DOMAIN` | Dominio pubblico, es. *tracking.mydomain.com*: web app, tracker e indirizzo di ritorno dell'accesso registrato in Authelia |
| `HOMELAB_EDGE_DIR` | Cartella di homelab-edge, relativa a questa (predefinita `../../../homelab-edge`) |
| `AUTH_HOST`, `USERS_HOST` | Pagina di accesso (Authelia) e gestione utenti (lldap): gli stessi del `.env` di homelab-edge |
| `OIDC_*` | [Accesso con Authelia](access.md#impostazioni): gruppi, nuovo accesso ogni `OIDC_REAUTH_DAYS` giorni, segreto del client |
| `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD` | Database e [account dedicato](#database) di backend e backup nel database condiviso di homelab-edge |
| `POSTGRES_HOST`, `DATABASE_NETWORK` | Host e rete interna del database condiviso (predefiniti `homelab-db`) |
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
| `POSTGRES_PASSWORD` | La genera homelab-edge (`database/data/secrets/db_car_tracking` lì), esadecimale: finisce dentro `DATABASE_URL` |
| `CRYPTO_MASTER_KEY` | `openssl rand -hex 32`. **Non cambiarla mai**: da essa derivano le chiavi dei tracker |
| Segreto del client di Authelia | Lo genera `kit/setup.sh` di homelab-edge in `kit/data/prod/secrets/oidc_client_car_tracking`; il backend lo legge da lì |
| `GITHUB_REPO` | `proprietario/nome` del repository con le release (es. `mionome/car-tracking`) |
| `GITHUB_TOKEN` | Facoltativo: *Settings → Developer settings → Fine-grained tokens*, accesso *Public repositories (read-only)*, nessun permesso aggiuntivo; con un repository privato *Contents: read* su quel repository |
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
   rinnova da solo. TLS 1.2+ con le sole suite ECDHE GCM/ChaCha20 (`modern@file` di homelab-edge) e
   nessun timeout di lettura: vanno bene ai modem dei tracker (A7670, mbedTLS dell'ESP32), che
   tengono la connessione aperta.

Esposta c'è solo la 443: il tracker si autentica con la sua chiave a ogni frame, le persone
passano da Authelia (password e passkey o app di autenticazione); Traefik e il backend
limitano le richieste per indirizzo.

## 3. Avvio

Traefik, Authelia, lldap, il database e gli aggiornamenti sono di **homelab-edge**, comune a
tutti i servizi del server (Travel Planner, Immich…). Sta nel suo repository, accanto a
car-tracking: `/srv/homelab-edge` e `/srv/car-tracking/workspace/car-tracking` (la cartella che
il suo `services.toml` legge con `optional_include`; homelab-edge altrove: `HOMELAB_EDGE_DIR`).

1. homelab-edge installato come nella sua guida (*Installazione*): nel suo `.env`
   `CAR_TRACKING_HOST` (lo stesso valore di `DOMAIN`), poi `kit/setup.sh` (client
   `car-tracking` di Authelia, gruppi `car-tracking` e `car-tracking-admin` in lldap, primo
   amministratore in tutti i gruppi) e `python3 database/database.py setup` (database
   `car_tracking`, vedi [Database](#database)).
   Se homelab-edge c'è già per altri servizi basta aggiungere `CAR_TRACKING_HOST` e rilanciare i
   due comandi.
2. Nel `.env` di car-tracking: `AUTH_HOST` e `USERS_HOST` come in homelab-edge e
   `POSTGRES_PASSWORD` con la password generata da homelab-edge.
3. Avvio:

    ```sh
    docker compose up -d --build
    ```

    Il backend si aggancia alle reti esterne `edge` e `homelab-db` e legge il segreto del client
    da `<homelab-edge>/kit/data/prod/secrets/oidc_client_car_tracking`.

Il monitoraggio di homelab-edge controlla ogni minuto `/healthz` del backend (campo `health` di
`edge/service.toml`, `python3 monitoring/monitor.py setup` di homelab-edge): se non risponde
scrive ai membri di `car-tracking-admin` in lldap. Scrive anche quando un container del progetto
è non sano, per esempio il servizio `backup` con l'ultimo dump più vecchio di 26 ore.

### Database

Backend e backup entrano con un **account dedicato** (`POSTGRES_USER`, predefinito
`car_tracking`): proprietario del solo database `POSTGRES_DB`, non superutente, nessun altro
account del server può aprire quel database. Il superutente non lo usa nessun servizio di
car-tracking.

Database e account li crea homelab-edge nel suo PostgreSQL condiviso (`timescaledb-ha`), che
ospita anche Travel Planner con il suo account. In homelab-edge `databases.toml` dichiara
`car_tracking` con le estensioni `timescaledb`, `citext` e `pg_stat_statements` (il backend può
azzerarne le statistiche per le [query lente](logs.md)) e `recreate = true`: così
[ripristino e prova settimanale](backup.md) ricreano il database senza superutente.
`python3 database/database.py setup` lo prepara e la password è in
`database/data/secrets/db_car_tracking`.

I dump di TimescaleDB si caricano solo con la stessa versione dell'estensione: l'immagine del
servizio `backup` (`timescale/timescaledb:2.32.2-pg17`), la CI e i test usano la stessa versione
del database di homelab-edge (`timescaledb-ha:pg17.12-ts2.32.2`).

### Passare a homelab-edge

Fino alla versione con il kit in `edge/`, car-tracking poteva avviare da solo Traefik,
Authelia, lldap, TimescaleDB, Watchtower e la copia `offsite` (modalità standalone). Utenti,
password, passkey e dati passano a homelab-edge senza ricrearli (guida di homelab-edge
*Migrazione dei progetti*, «Da un progetto con il kit copiato»).

**Già dietro homelab-edge** (`EDGE_EXTERNAL=true`, `DATABASE_EXTERNAL=true`): `git pull` (o la
nuova immagine), poi nel `.env` togli le variabili che non ci sono più in `.env.example`
(`COMPOSE_PROFILES`, `EDGE_*`, `DATABASE_EXTERNAL`…) e `docker compose up -d`.

**Standalone**:

1. **Prima di aggiornare**, con la versione attuale ancora avviata: dump del database e
   archivio di Authelia e lldap, poi spegnimento (i dati restano nelle cartelle):

    ```sh
    docker compose run --rm backup now                        # dump in volumes/backups/daily
    docker compose run --rm edge-backup now                   # edge/backups/edge-<data>.tar.gz
    docker compose --profile standalone --profile autoupdate --profile offsite down
    ```

    Il dump si carica solo con TimescaleDB 2.32.2: un'installazione ancora con il superutente
    come account del backend o con una TimescaleDB più vecchia passa prima alla versione
    precedente di car-tracking e segue lì *Passare all'account dedicato*.

2. homelab-edge accanto a car-tracking come in [Avvio](#3-avvio), con gli stessi
   `BASE_DOMAIN`, `AUTH_HOST`, `USERS_HOST` e `LDAP_BASE_DN` (se non era impostato:
   `dc=homelab,dc=local`). Le passkey sono legate al dominio di `AUTH_HOST`. Su un
   homelab-edge nuovo, senza utenti, prima di `kit/setup.sh` ripristina l'accesso (con utenti di
   altri servizi il ripristino li sostituirebbe: segui la sua guida di migrazione, gli utenti si
   ricreano in lldap con la stessa email):

    ```sh
    kit/restore.sh /srv/car-tracking/workspace/car-tracking/edge/backups/edge-<data>.tar.gz
    kit/setup.sh
    python3 database/database.py setup
    ```

3. In car-tracking: `git pull` (o la nuova immagine) e `.env` allineato a `.env.example` (via
   modalità, variabili del kit, `POSTGRES_ADMIN_PASSWORD`, `WATCHTOWER_*`, `RESTIC_*`;
   `POSTGRES_PASSWORD` quella di homelab-edge).
4. Il dump nel database condiviso, con l'account dedicato, poi l'avvio:

    ```sh
    docker compose run --rm backup restore /backups/daily/<file>.dump --yes
    docker compose up -d
    ```

Quando tutto funziona si cancellano `volumes/timescaledb`, `edge/data` e `edge/backups`. La copia
fuori dal server la fa ora homelab-edge (sua guida *Copia dei backup fuori dal server*): il
vecchio repository restic resta leggibile con la sua password.

**Versioni con Traefik proprio** (profilo `traefik`, accesso con password e TOTP): dump del
database come al passo 1, poi i passi 2–4 senza `kit/restore.sh`; gli utenti si creano in lldap
con la stessa email dei loro account: vedi
[Passare da password e TOTP ad Authelia](access.md#passare-da-password-e-totp-ad-authelia).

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

## 4. Utenti e accesso

- Nessuna registrazione pubblica: gli utenti si creano in **lldap** (`https://USERS_HOST`) e
  si mettono nel gruppo `car-tracking`; gli amministratori anche in `car-tracking-admin`.
  Dettagli in [Accesso con Authelia](access.md).
- Accesso su Authelia con password e **passkey** (impronta/volto, anche sincronizzate su
  Google/Apple) o app di autenticazione: il secondo fattore è obbligatorio.
- Password dimenticata: *Reimposta la password* sulla pagina di Authelia (email da `SMTP_*` di
  homelab-edge).
- Ogni utente vede solo i propri dispositivi e quelli condivisi con lui. L'amministratore
  gestisce gli utenti ma non vede i loro dispositivi.
- **Lingua**: italiano e inglese, scelta dal telefono o dal browser al primo accesso e salvata
  nell'account; le notifiche push arrivano nella lingua dell'utente.

## 5. Primo tracker

Il provisioning (chiave del tracker, etichetta con QR code) è descritto in
[Firmware](../firmware/index.md#provisioning). L'utente aggiunge poi il tracker da
**Dispositivi → Aggiungi** con la procedura guidata.
