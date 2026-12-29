# Installazione del server

Requisiti: un server Linux con Docker e Docker Compose (amd64 o arm64, anche un Raspberry Pi
4/5), un dominio e, per i tracker, la porta 443 raggiungibile da Internet, inoltrata dal router al server.
Sul server serve **homelab-edge** (ingresso HTTPS, accesso con Authelia e lldap, database
condiviso, aggiornamenti e copia dei backup fuori dal server per tutti i servizi): vedi
[Avvio](#3-avvio).

## 1. Variabili d'ambiente

Copia `.env.example` in `.env` e sostituisci **tutti** i valori. Nel `.env` non ci sono
segreti: stanno in file, vedi [Segreti](#segreti).

| Variabile | Significato |
| :--- | :--- |
| `DOMAIN` | Dominio pubblico, es. *tracking.mydomain.com*: web app, tracker e indirizzo di ritorno dell'accesso registrato in Authelia |
| `HOMELAB_EDGE_DIR` | Cartella di homelab-edge, relativa a questa (predefinita `../../../homelab-edge`) |
| `AUTH_HOST`, `USERS_HOST` | Pagina di accesso (Authelia) e gestione utenti (lldap): gli stessi del `.env` di homelab-edge |
| `OIDC_*` | [Accesso con Authelia](access.md#impostazioni): gruppi, nuovo accesso ogni `OIDC_REAUTH_DAYS` giorni, segreto del client |
| `POSTGRES_DB`, `POSTGRES_USER` | Database e [account dedicato](#database) del backend nel database condiviso di homelab-edge (la password è un file di homelab-edge) |
| `POSTGRES_HOST`, `DATABASE_NETWORK` | Host e rete interna del database condiviso (predefiniti `homelab-db`) |
| `DATABASE_STATEMENT_TIMEOUT_MS`, `DATABASE_LOCK_TIMEOUT_MS`, `DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS` | [Limiti delle connessioni](#limiti-delle-connessioni) al database in millisecondi (default 30000, 10000, 60000; 0 = nessuno) |
| `RETENTION_DAYS`, `SIM_BUDGET_MB`, `OFFLINE_AFTER_HOURS` | Conservazione dei dati, piano dati della SIM (grafico del traffico), avviso di tracker non raggiungibile |
| `SILENCE_TRIP_MINUTES`, `SILENCE_ALARM_MINUTES` | Minuti senza risposta dopo cui parte l'avviso di [tracker muto](../app/features.md#tracker-muto), in viaggio (default 15) e dopo un allarme (10) |
| `PHONE_RETENTION_DAYS` | Conservazione delle posizioni personali dei telefoni (default 30), più breve di quella dei veicoli |
| `TRUST_PROXY` | Proxy davanti al backend, l'unico creduto per l'indirizzo di chi chiama (limiti di richieste, tentativi di accesso): nomi, IP o reti separati da virgole. Predefinito `traefik`, il container di homelab-edge: cambialo solo con un altro proxy, mai con un'intera rete condivisa |
| `TIMEZONE` | Fuso dei giorni delle statistiche e degli orari delle aree |
| `LOG_RETENTION_DAYS`, `LOG_SLOW_REQUEST_MS`, `LOG_SLOW_QUERY_MS` | [Log della piattaforma](logs.md): giorni di conservazione (default 30), soglie di richiesta e query lenta |
| `BACKEND_MEMORY_LIMIT`, `BACKEND_HEAP_MB` | Memoria massima del container del backend (default `1g`, unità di Docker) e heap di Node in MB (default 768, circa 3/4 del limite): un errore o una richiesta pesante non tolgono memoria al database sullo stesso server |
| `GITHUB_REPO` | Firmware e versioni dell'app dalle release del repository (`proprietario/nome`); se il repository cambia nome si aggiorna solo questa variabile. Token facoltativo in `secrets/github_token` |
| `FUEL_PRICES_URL` | Prezzi medi settimanali dei carburanti del MASE; vuoto per disattivarli |
| `FUEL_STATIONS_URL` | Cartella dei distributori e dei loro prezzi del MIMIT (dati aperti, ogni mattina), per i [distributori vicini](../app/features.md#distributori-e-prezzi); vuoto per disattivarli |
| `GEOCODING_URL` | [Indirizzi](#indirizzi) al posto delle coordinate: Photon di homelab-edge, `http://homelab-photon:2322`; vuoto (predefinito) = solo coordinate |
| `MAP_TILE_URL`, `MAP_ATTRIBUTION` | Tasselli della mappa (OpenStreetMap di default, vedi sotto) |
| `MAP_TILE_CACHE_DIR`, `MAP_TILE_CACHE_MB`, `MAP_TILE_RATE_LIMIT`, `MAP_TILE_DOWNLOAD_LIMIT` | [Cache dei tasselli](#mappe) sul server (predefinita nel volume `tiles`, 2048 MB, 600 tasselli al minuto per indirizzo, 300 scaricati al minuto dal fornitore per tutto il server); `MAP_TILE_CACHE_DIR` vuota per spegnerla |
| `OPENCELLID_MCC`, `OPENCELLID_AUTO_DAYS`, `CELL_GEOLOCATION_URL` | [Posizione stimata dalla cella](opencellid.md) senza fix GNSS: paesi di OpenCelliD scaricati sempre (predefinito `222`, Italia), giorni per cui si tengono quelli dove sono stati i tracker (90) e API per le celle mancanti, es. `https://api.beacondb.net/v1/geolocate` |
| `DOCUMENTS_DIR` | Cartella dei [documenti](#documenti) nel container (predefinita `/documents`, cioè `./documents` sul server); vuota = funzione spenta e nascosta nell'app |
| `BACKEND_IMAGE` | Immagine delle release (`ghcr.io/<proprietario>/<repository>:1`, vedi [Avvio](#3-avvio) e [Aggiornamenti](updates.md)); vuota = compilata sul server |

I file con segreti (`.env`, `secrets/`, `firmware/secrets.h`, keystore Android) sono esclusi
da git.

### Mappe

L'app usa [flutter_map](https://github.com/fleaflet/flutter_map) (l'equivalente Flutter di
Leaflet) con i tasselli di OpenStreetMap: nessuna chiave e nessun costo. Google Maps richiede
invece una chiave API legata a un account di fatturazione.

I tasselli passano dal backend (`/api/tiles/{z}/{x}/{y}`): ognuno si scarica una volta da
`MAP_TILE_URL` e resta nel volume `tiles` per il tempo indicato dal fornitore
(`Cache-Control`), poi si chiede di nuovo; con il fornitore irraggiungibile si usa quello
vecchio. Così i telefoni non contattano il fornitore (che non vede indirizzi e posizioni degli
utenti) e i server di OpenStreetMap, pensati per un uso leggero
([tile usage policy](https://operations.osmfoundation.org/policies/tiles/)), ricevono una
richiesta per tassello invece di una per utente. Sopra `MAP_TILE_CACHE_MB` si cancellano i
tasselli che scadono prima. Quelli già nella cache li riceve chiunque; quelli mancanti si
scaricano dal fornitore solo per un utente con l'accesso o per la pagina di un
[link pubblico](../app/features.md) ancora valido (il suo token accompagna la richiesta): uno
scanner senza accesso non può far scaricare la mappa intera al server, cosa che la policy di
OpenStreetMap vieta e che porterebbe al blocco del server per tutti gli utenti. Limiti:
`MAP_TILE_RATE_LIMIT` tasselli al minuto per indirizzo, 5000 scaricati dal fornitore al giorno per
indirizzo (IPv6 per /64; oltre, quelli mancanti rispondono 429) e `MAP_TILE_DOWNLOAD_LIMIT` scaricati al
minuto dal fornitore per tutto il server (oltre, solo quelli in cache; il superamento finisce
nel [log della piattaforma](logs.md)). Con molti utenti imposta in `MAP_TILE_URL` un fornitore compatibile o un proprio
server di tasselli; con `MAP_TILE_CACHE_DIR` vuota l'app li chiede direttamente a
`MAP_TILE_URL`.

### Indirizzi

Viaggi, registro viaggi, posizione dal vivo, notifiche e widget mostrano l'indirizzo ("Via Roma
12, Torino") con il reverse geocoding di [Photon](https://github.com/komoot/photon) su
OpenStreetMap. Il backend chiede ogni punto una volta (arrotondato a circa 10 m, nella lingua
dell'utente) e lo tiene nel database per `PHONE_RETENTION_DAYS` giorni (anche gli indirizzi dicono
dove si è stati); eliminando un veicolo, un telefono o un account si cancellano anche quelli dei
suoi punti. Se Photon non risponde restano le
coordinate. È **facoltativo**: senza, car-tracking funziona uguale con le coordinate, e le
posizioni delle auto non vanno mai a un servizio pubblico.

Photon è un servizio comune di homelab-edge, condiviso con Travel Planner: si accende lì con il
profilo `geocoding` e i dati del paese (guida *Ricerca dei luoghi* di homelab-edge,
`docs/geocoding.md`). Poi nel `.env` di car-tracking:

```bash
GEOCODING_URL=http://homelab-photon:2322
```

e `docker compose up -d`. Il backend lo raggiunge dalla rete `edge`, a cui è già collegato. Se
Photon non ha la lingua dell'utente, il backend la chiede una volta e poi usa i nomi locali.
Un altro Photon proprio va bene lo stesso: basta il suo indirizzo in `GEOCODING_URL`.

### Posizione dalla cella

Senza fix GNSS (garage, galleria) l'app mostra una posizione *stimata dalla cella* a cui è
agganciato il tracker. Con un account gratuito di [OpenCelliD](https://opencellid.org) e il suo
token in `secrets/opencellid_token` il backend scarica le celle dell'Italia (`OPENCELLID_MCC`) e
dei paesi dove vanno i tracker (`OPENCELLID_AUTO_DAYS`) e le cerca nel proprio database: le
celle viste dai tracker non escono dal server. Configurazione, paesi, controlli e risorse:
[Posizione dalla cella](opencellid.md).

## Segreti

Nessun segreto sta nel `.env` né nelle variabili d'ambiente del container: l'ambiente di un
container lo legge chiunque veda l'API di Docker (i proxy e il monitoraggio di homelab-edge).
Il backend li legge da file montati in sola lettura (`*_FILE`), uno per uno:

| File | Contenuto |
| :--- | :--- |
| `secrets/crypto_master_key` | Segreto (min 32 caratteri) da cui derivano le chiavi e i codici di abbinamento dei tracker: `openssl rand -hex 32`. **Non cambiarlo mai**: se cambia, i tracker vanno riprogrammati |
| `secrets/github_token` | Facoltativo (file vuoto = nessuno): *Settings → Developer settings → Fine-grained tokens*, accesso *Public repositories (read-only)*, nessun permesso aggiuntivo; con un repository privato *Contents: read* su quel repository |
| `secrets/opencellid_token` | Facoltativo (file vuoto = nessuno): token dell'account di [OpenCelliD](opencellid.md) |
| `secrets/fcm_service_account.json` | Facoltativo (file vuoto = nessuno): chiave dell'account di servizio del progetto Firebase, per le [notifiche push](push.md) sull'app Android |
| `secrets/google-services.json` | Facoltativo (file vuoto = nessuno): configurazione dell'app Android nel progetto Firebase ([notifiche push](push.md)); non è segreta ma sta con l'altra |
| Password del database | La genera homelab-edge in `database/data/secrets/db_car_tracking`; il backend la legge da lì |
| Segreto del client di Authelia | Lo genera `kit/setup.sh` di homelab-edge in `kit/data/prod/secrets/oidc_client_car_tracking`; il backend lo legge da lì |

Da creare una volta, nella cartella di car-tracking (cartella 700, file 644: il backend non
gira come root). Ogni file deve esistere, anche vuoto, come quelli di homelab-edge (password del
database e segreto del client): Docker non crea i file mancanti (`create_host_path: false` nel
compose) e `docker compose up` si ferma con `bind source path does not exist` e il percorso.
Altrimenti al loro posto creerebbe una cartella vuota di root, anche fra i segreti di
homelab-edge, da cancellare a mano prima di `kit/setup.sh` o `database.py setup`. Docker Desktop
su Windows crea comunque le cartelle condivise: lì vale solo per le prove.

```sh
install -d -m 700 secrets
openssl rand -hex 32 > secrets/crypto_master_key
touch secrets/github_token secrets/opencellid_token
touch secrets/fcm_service_account.json secrets/google-services.json
chmod 644 secrets/*
```

Conserva `secrets/crypto_master_key` anche in un gestore di password **fuori dal server**. La
cartella `secrets/` va anche nella copia cifrata fuori dal server di homelab-edge (campo `backup`
di `edge/service.toml`).

I segreti della pipeline di GitHub (`ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`,
`ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`) non vanno nel `.env`: vedi
[Release e pipeline](../development/releases.md#segreti-e-variabili).

## Documenti

I [documenti e le ricevute](../app/features.md#documenti-e-ricevute) dei veicoli stanno cifrati in
`documents/`, accanto al compose. Da creare una volta, per l'utente del backend (uid 1000):

```sh
sudo install -d -o 1000 -g 1000 -m 700 documents
```

Se manca, Docker la crea di root: il server parte lo stesso, ma i documenti restano spenti e il
[log della piattaforma](logs.md) lo segnala. Basta correggere il proprietario
(`sudo chown 1000:1000 documents`) e riavviare il backend. Anche questa cartella va nella
[copia fuori dal server](backup.md#copia-fuori-dal-server).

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
2. Nel `.env` di car-tracking `AUTH_HOST` e `USERS_HOST` come in homelab-edge; i file di
   [Segreti](#segreti).
3. Avvio con l'immagine delle release, già compilata per amd64 e arm64: nel `.env`
   `BACKEND_IMAGE=ghcr.io/<proprietario>/<repository>:1` (la versione maggiore dell'ultima
   release, vedi [Aggiornamenti](updates.md)), poi

    ```sh
    docker compose pull backend
    docker compose up -d
    ```

    Il Watchtower di homelab-edge la aggiorna da solo ogni notte. Il backend si aggancia alle
    reti esterne `edge` e `homelab-db` e legge da homelab-edge il segreto del client
    (`kit/data/prod/secrets/oidc_client_car_tracking`), la password del database
    (`database/data/secrets/db_car_tracking`) e lo stato dei backup
    (`database/backups/car_tracking`).

!!! note "Compilare sul server"
    Con `BACKEND_IMAGE` vuota `docker compose up -d --build` compila l'immagine sul server, app
    web Flutter compresa: serve solo per una versione non ancora rilasciata o modificata, e gli
    aggiornamenti si rifanno a mano allo stesso modo. La compilazione di Flutter chiede alcuni GB
    di memoria: su un **Raspberry Pi** (2-4 GB, con il database accanto) rischia di esaurirla.
    Lì usa sempre l'immagine delle release, oppure compila su un'altra macchina.

Il container del backend è irrobustito: nessuna capacità di Linux (`cap_drop: ALL`), niente
privilegi da acquisire (`no-new-privileges`), file system in sola lettura tranne il volume dei
tasselli e una `/tmp` in memoria.

Il monitoraggio di homelab-edge controlla ogni minuto `/healthz` del backend (campo `health` di
`edge/service.toml`, `python3 monitoring/monitor.py setup` di homelab-edge): se non risponde
scrive ai membri di `car-tracking-admin` in lldap. Scrive anche quando un container del progetto
è non sano o si riavvia di continuo, e quando il backup notturno o il controllo di integrità del
database non riescono ([Backup](backup.md)).

### Database

Il backend entra con un **account dedicato** (`POSTGRES_USER`, predefinito
`car_tracking`): proprietario del solo database `POSTGRES_DB`, non superutente, nessun altro
account del server può aprire quel database. Il superutente non lo usa nessun servizio di
car-tracking.

Database e account li crea homelab-edge nel suo PostgreSQL condiviso (`timescaledb-ha`), che
ospita anche Travel Planner con il suo account. In homelab-edge `databases.toml` dichiara
`car_tracking` con le estensioni `timescaledb`, `citext` e `pg_stat_statements` (il backend può
azzerarne le statistiche per le [query lente](logs.md)) e `service = "car-tracking"` (gli
avvisi del [backup](backup.md) vanno anche agli amministratori di car-tracking).
`python3 database/database.py setup` lo prepara e la password è in
`database/data/secrets/db_car_tracking`, montata nel backend come file.

La CI e i test usano la stessa versione di TimescaleDB del database di homelab-edge
(`timescaledb-ha:pg17.12-ts2.32.2`, estensione 2.32.2).

#### Limiti delle connessioni

Il backend apre al più 10 connessioni al database. Una richiesta pesante (dashboard, riepiloghi,
statistiche di un giorno) ne usa al più 3 insieme, così i tracker e `/healthz` trovano sempre posto.
Perché una query lenta o bloccata non le occupi tutte, ogni connessione parte con tre limiti
(parametri della sessione):

| Variabile | Default | Parametro | Oltre il limite |
| :--- | :--- | :--- | :--- |
| `DATABASE_STATEMENT_TIMEOUT_MS` | 30000 | `statement_timeout` | L'istruzione viene annullata: la richiesta risponde `504` (`timeout`) e l'app mostra *Il server ci ha messo troppo* |
| `DATABASE_LOCK_TIMEOUT_MS` | 10000 | `lock_timeout` | Dati occupati (una rimozione, una manutenzione): `503` con `Retry-After: 10`, come con il database non raggiungibile |
| `DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS` | 60000 | `idle_in_transaction_session_timeout` | Una transazione aperta senza far nulla: il database chiude la connessione. Il backend non aspetta mai la rete o l'utente dentro una transazione |

`0` toglie il limite. Le richieste fermate finiscono nel [log della piattaforma](logs.md) come
errori, per percorso. Il PostgreSQL di homelab-edge chiude in più le transazioni inattive da
10 minuti per tutti i database.

Le operazioni lunghe legittime alzano i limiti solo per sé, nella propria transazione
(`SET LOCAL`); le attese dei lock contano nel loro limite:

| Operazione | Limite di un'istruzione |
| :--- | :--- |
| Migrazioni all'avvio, anche l'attesa di un'altra istanza che le sta applicando | nessuno |
| Policy di conservazione all'avvio | 10 minuti |
| Rimozione di un dispositivo o di un account, abbinamento di un tracker a un veicolo esistente (cancellano la cronologia sui chunk compressi) | 10 minuti |
| Job periodici: posizioni dei telefoni oltre `PHONE_RETENTION_DAYS`, ricerca dei giorni da riassumere | 10 minuti |
| *Esporta i miei dati* (fino a 200.000 posizioni per dispositivo): il resto dei dati in un'unica istantanea, le posizioni a pagine di 5000 mentre il file si scarica | 10 minuti per istruzione |
| Importazione di un paese di [OpenCelliD](opencellid.md): il `COPY` dura quanto il download (al più 30 minuti) | 45 minuti |
| Aggiornamento delle celle già note e cancellazione dei paesi non più usati | 10 minuti |
| Compattazione della tabella di OpenCelliD (`VACUUM FULL`, su una connessione propria) | 10 minuti, con il `lock_timeout` normale: se una lettura lunga la blocca rinuncia fino all'importazione successiva, invece di far aspettare le ricerche delle celle |

Le altre richieste (storico, statistiche ed esportazione fino a 93 giorni, dashboard) restano nei
limiti: oltre 30 secondi rispondono `504` e conviene un periodo più breve. Le esportazioni (GPX,
CSV, *Esporta i miei dati*) leggono le posizioni a pagine e le inviano man mano: la memoria del
backend resta quella di una pagina.

### Dopo l'avvio

L'immagine contiene l'app web Flutter e la serve dallo stesso backend. Le migrazioni del
database vengono applicate all'avvio. Il primo amministratore entra con **Accedi** (pagina di
Authelia) e registra una passkey da **Account → Password e passkey**.

`GET /healthz` risponde `200 {"ok": true, "database": true}` solo se il database risponde
entro 3 secondi, altrimenti `503`: lo usano l'healthcheck del container e un eventuale
monitoraggio esterno (es. Uptime Kuma). Finché il database non è raggiungibile (fermo, in
riavvio o in avvio) anche le chiamate alle API rispondono `503` con `Retry-After: 10` e la app
mostra *Servizio momentaneamente non disponibile*; il backend si ricollega da solo appena il
database torna, senza riavvii. All'avvio, se il database non risponde ancora (server appena
riavviato, PostgreSQL di homelab-edge in partenza), il backend riprova per 2 minuti con attese
crescenti prima di uscire; l'healthcheck del container concede 3 minuti all'avvio.

I job periodici (ogni 10 minuti, la parte oraria ogni ora) fanno un passo alla volta: un passo
che fallisce finisce nel [log della piattaforma](logs.md) e i successivi girano comunque; un
giro ancora in corso quando scatta il successivo (per esempio il primo riepilogo di 400 giorni)
fa saltare quel turno invece di sovrapporsi.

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
  nell'account; anche le notifiche sono nella lingua dell'utente.

## 5. Primo tracker

Il provisioning (chiave del tracker, etichetta con QR code) è descritto in
[Firmware](../firmware/index.md#provisioning). L'utente aggiunge poi il tracker da
**Dispositivi → Aggiungi** con la procedura guidata.
