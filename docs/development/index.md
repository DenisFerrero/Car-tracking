# Ambiente di sviluppo e test

Il backend richiede **Node.js 26** (`engines`, LTS). Se in locale hai un'altra versione
usa il container `node:26`.

```bash
# Database
docker run -d --name ct-db -p 5432:5432 -e POSTGRES_PASSWORD=dev timescale/timescaledb:2.32.2-pg17 postgres -c shared_preload_libraries=timescaledb,pg_stat_statements

# Authelia, lldap e Mailpit di sviluppo (homelab-edge clonato accanto alla cartella di
# car-tracking): https://127.0.0.1:9091, utenti amministratore / bea / ospite con password
# travelplanner-dev, email su http://localhost:8026
bash ../../../homelab-edge/kit/dev.sh

# Backend (legge ../.env: DATABASE_URL, CRYPTO_MASTER_KEY, PUBLIC_URL=http://localhost:4000,
# OIDC_ISSUER=https://127.0.0.1:9091,
# OIDC_CA_FILE=../../../../homelab-edge/kit/data/dev/secrets/tls.crt,
# OIDC_CLIENT_SECRET_FILE=../../../../homelab-edge/kit/data/dev/secrets/oidc_client_car_tracking)
cd backend && npm ci
npm run dev

# App (web su http://localhost:8080, API sul backend locale)
cd app && flutter run -d web-server --web-port 8080 --dart-define=API_URL=http://localhost:4000
```

L'indirizzo di ritorno registrato in Authelia di sviluppo è
`http://localhost:4000/api/auth/oidc/callback`: l'accesso funziona con l'app servita dal
backend (`flutter build web --no-web-resources-cdn` e `WEB_ROOT=../app/build/web`, poi http://localhost:4000).
Con `PUBLIC_URL` in `http://` i cookie non sono `Secure`. Authelia usa un certificato
autofirmato: il backend lo accetta solo con `OIDC_CA_FILE`, che in produzione è rifiutato.
Lo stesso Authelia di sviluppo (stesso cookie su 127.0.0.1) serve anche gli altri progetti
di homelab-edge (il suo `services.toml` legge `edge/service.toml` con `optional_include`):
`DEV_POLICY=two_factor` per provare le passkey.

## Migrazioni del database

Le migrazioni (`backend/migrations/NNN_nome.sql`) si applicano all'avvio, ognuna in una
transazione, e devono essere **additive**: aggiornano un database esistente senza perdere né
alterare dati. Si aggiungono tabelle, colonne nullable o con default, indici e vincoli più
larghi; non si eliminano o rinominano tabelle e colonne, non si cambiano tipi e non si
aggiornano o cancellano righe. Unica eccezione, voluta: togliere tabelle e colonne che nessun
codice legge più, con la nota `-- additive:` e il loro nome in `DROPPED` di
`scripts/check-upgrade.ts`. Due controlli, anche nella CI:

- **lint** (`src/migrations.test.ts`, con i test del backend): rifiuta `DROP`, `RENAME`,
  `ALTER ... TYPE`, `SET NOT NULL`, `TRUNCATE`, `DELETE`, `UPDATE`, nuovi vincoli e indici
  unici su tabelle esistenti, colonne `NOT NULL` senza default. Un'istruzione che resta
  additiva (es. un `CHECK` allargato con drop e add) si segna con un commento
  `-- additive: <motivo>` sulla riga prima; le tabelle create nello stesso file sono libere;
- **verifica dell'aggiornamento**: `npm run check-upgrade [ref]` crea lo schema della versione
  precedente (l'ultima release prima del commit e, se è una pre-release, anche l'ultima stabile; o il ref
  indicato) con i suoi dati di prova, applica le
  migrazioni nuove (due volte: la seconda non deve fare nulla) e confronta ogni riga e
  colonna di prima. Usa `UPGRADE_DATABASE_URL` (nome che finisce per `_upgrade`) o avvia da
  solo un container TimescaleDB sulla porta 55434, usato con l'account del backend (non
  superutente) come in produzione.

## Simulare un tracker

Senza hardware, il simulatore usa lo stesso protocollo binario del firmware:
```bash
cd backend && npm run simulate -- 356938035643809 ws://localhost:4000/tracker 30
```
Registra il dispositivo (HELLO → ACK), invia un breve percorso a lotti, con una frenata e una
curva brusche come le segna l'accelerometro, e resta collegato per ricevere i comandi,
stampando i byte trasmessi. Con `--crash` in fondo, dopo il percorso arriva un urto da
parcheggiata (notifica *Possibile incidente*). Per vederlo nell'app,
aggiungilo con il codice stampato da `npm run provision -- 356938035643809`.

## Test

```bash
# Backend: test end-to-end su un database vuoto dedicato (lo schema viene svuotato), con
# l'account del backend come in produzione: proprietario del database, non superutente
docker run -d --name ct-test-db -p 55432:5432 -e POSTGRES_PASSWORD=test timescale/timescaledb:2.32.2-pg17 postgres -c shared_preload_libraries=timescaledb,pg_stat_statements
cd backend
docker exec -i ct-test-db psql -h 127.0.0.1 -U postgres -v owner=car_tracking -v password=test -v database=ct_test -f - < scripts/owner-database.sql
npm run typecheck
TEST_DATABASE_URL=postgres://car_tracking:test@localhost:55432/ct_test npm run test:coverage   # soglia 98% delle righe

# App: analisi statica, test dei widget sull'app completa (backend e WebSocket simulati)
cd app && flutter analyze && flutter test --coverage && python tool/coverage.py 98
```
`scripts/owner-database.sql` ripete i passi di `database.py setup` di homelab-edge (account
`NOSUPERUSER` proprietario del solo database, estensioni create dal superutente): test, CI,
test end-to-end e verifica dell'aggiornamento girano con quell'account, così una migrazione che
chiede più privilegi fallisce lì e non sul server. Le estensioni restano uguali a
`[databases.car_tracking]` di `databases.toml`.

I test del backend avviano il server vero (HTTP, WebSocket di app e tracker) con un tracker
simulato, un provider OpenID Connect finto (`src/test/oidc-provider.ts`: firma, rotazione
delle chiavi, userinfo, errori) e un server finto per le celle. I test dell'app girano sul
router reale con backend, canale realtime, browser dell'accesso e tile della mappa simulati. Dalla copertura dell'app sono esclusi il codice generato (`lib/l10n`) e quello
che gira solo su dispositivo o browser (`main.dart`, `phone_service.dart`, `ws_connect_*`, `login_browser_io` / `_web`).
Test incrociato firmware ↔ backend (stesso encoder C++ del firmware, compilato sul
PC con g++ e mbedtls, pacchetto `libmbedtls-dev`, decodificato con il codice TypeScript del
backend; su Windows in un container, es. `node:26-bookworm`):
```bash
g++ -o protocol_test firmware/test/protocol_test.cpp firmware/protocol.cpp firmware/chacha_poly.cpp \
  firmware/signature.cpp -lmbedcrypto
node firmware/test/cross-check.ts ./protocol_test
# Campionamento adattivo, parser NMEA e AT+CPSI, firma delle immagini (vettore fatto con openssl)
g++ -o units_test firmware/test/units_test.cpp firmware/track_filter.cpp firmware/driving_events.cpp firmware/nmea.cpp firmware/cell.cpp \
  firmware/signature.cpp -lmbedcrypto && ./units_test
```
Compilazione del firmware con tutte le opzioni attive o con la libreria LilyGO, senza
modificare `configurations.h` (i file `firmware/test/config_*.h` sovrascrivono le
impostazioni):
```bash
arduino-cli compile --fqbn esp32:esp32:esp32:PartitionScheme=min_spiffs firmware \
  --build-property "compiler.cpp.extra_flags=-DCT_CONFIG_OVERRIDE=\"test/config_full.h\""
arduino-cli compile --fqbn esp32:esp32:esp32 firmware --library <LilyGo-Modem-Series>/lib/TinyGSM \
  --build-property "compiler.cpp.extra_flags=-DCT_CONFIG_OVERRIDE=\"test/config_lilygo.h\""
```

## Test end-to-end sul web

`e2e/run.sh` prova la web app come la usa una persona: costruisce l'immagine del backend
(backend e web app, come la release), avvia un TimescaleDB e un provider OpenID Connect finto
al posto di Authelia (stessa immagine, una pagina con un pulsante per utente) e lancia
Playwright (Chromium, immagine ufficiale) sulla stessa rete Docker. Gli scenari, un file
per argomento in `e2e/tests/`:

- **piattaforma** (`platform.spec.ts`): accesso dell'amministratore e pagina ricaricata (il
  codice monouso non resta nell'indirizzo); veicolo senza tracker; due pieni e il consumo
  reale; area poligonale disegnata sulla mappa; riepilogo del mese; link temporaneo alla
  posizione aperto da un altro browser senza account e revocato; uscita, utente senza gruppo
  rifiutato e utente del gruppo riportato sulla pagina chiesta;
- **tracker** (`tracker.spec.ts`): un tracker simulato con il protocollo binario del firmware
  (`e2e/tests/tracker.ts`, cifrato con la chiave del suo IMEI) aggiunto con IMEI e codice di
  abbinamento, seguito in tempo reale; poi gli avvisi di un viaggio: velocità, orari, arrivo
  in un'area, sosta proposta allo spegnimento, antifurto dell'auto; lo stile di guida di un
  viaggio (manovre brusche) e un urto;
- **condivisione** (`sharing.spec.ts`): due persone in due browser diventano amiche con il
  codice personale, il dispositivo condiviso in sola visione si vede in tempo reale, le API
  rifiutano il resto, la revoca lo toglie dalla pagina aperta;
- **telefono** (`phone.spec.ts`): le posizioni caricate con il token del telefono vanno al
  veicolo o alla persona, un token sbagliato è rifiutato, scendendo dall'auto la sosta viene
  proposta;
- **amministrazione** (`admin.spec.ts`): stato dei backup (i file di homelab-edge creati da
  `run.sh`), utenti, un utente bloccato e sbloccato, il log della piattaforma senza l'indirizzo
  del client;
- **auto rubata** (`theft.spec.ts`): furto dichiarato, comando al tracker, link per le forze
  dell'ordine senza account, rapporto, auto ritrovata;
- **documenti** (`documents.spec.ts`): una spesa con la sua ricevuta, il libretto con l'anteprima,
  file solo per il proprietario;
- **inglese** (`english.spec.ts`): la lingua scelta nell'account, numeri e importi
  all'inglese, nessun testo italiano rimasto nelle pagine principali;
- **riavvii** (`restart.spec.ts`, per ultimi): il database e poi il backend riavviati con una
  pagina aperta e un tracker collegato; la sessione resta valida, pagina e tracker si
  ricollegano da soli, i dati ci sono. `run.sh` riavvia i container su richiesta dei test (un
  file in `e2e/control/`) e, allo stesso modo, fa risultare i loro tracker installati da due ore:
  i punti precedenti all'associazione si scartano.

Le mappe usano tasselli del backend stesso (nessuna richiesta ai server OSM).

```sh
sh e2e/run.sh                                         # costruisce l'immagine e prova
E2E_IMAGE=ct-e2e:local sh e2e/run.sh                  # immagine già costruita
E2E_IMAGE=ct-e2e:local sh e2e/run.sh tests/tracker.spec.ts   # solo alcuni test
E2E_IMAGE=ct-e2e:local E2E_WEB=app/build/web sh e2e/run.sh   # web app di un flutter build locale
```

Flutter disegna su un canvas: i test accendono la semantica (l'albero di accessibilità dà al
DOM testi, pulsanti e campi) e cercano gli elementi per ruolo ed etichetta, con i testi
italiani (e inglesi) letti da `app/lib/l10n/app_it.arb` (`app_en.arb`). Screenshot e trace dei
test falliti in `e2e/results/`, report in `e2e/report/`; la CI li allega al job `e2e`.


### Accesso con Authelia vera

`e2e/authelia/run.sh` (a mano, non nella CI) prova l'accesso con l'Authelia di sviluppo nel
Chrome installato sul PC (Playwright, `channel: "chrome"`): avvia `kit/dev.sh` di homelab-edge
(accanto alla cartella di car-tracking o in `HOMELAB_EDGE_DIR`), un
TimescaleDB sulla porta 55433 e il backend su http://localhost:4000 con la web app di
`app/build/web`. Scenari: utente del gruppo (`bea`) non amministratore e pagina ricaricata,
amministratore dal gruppo `car-tracking-admin`, utente senza gruppo (`ospite`) rifiutato,
nuovo accesso con `fresh=1` che fa chiedere di nuovo la password ad Authelia.

```sh
cd app && flutter build web --no-web-resources-cdn && cd ..
sh e2e/authelia/run.sh
```

## Test di carico

`npm run load` (in `backend/`) riempie un database di tracker, utenti e storico, poi tiene
collegati i tracker (HELLO → ACK, posizioni a gruppi) e fa usare l'app agli utenti
(dispositivi, posizioni, viaggi, statistiche, copertura, andamento, scadenze, rifornimenti,
costi, sosta, riepilogo del mese, dashboard, canale realtime aperto); alla fine stampa per ogni pagina numero, errori per codice HTTP, p50 / p95 /
p99 / max e le query più pesanti di `pg_stat_statements`. Rifiuta indirizzi non locali senza
`--allow-remote`; `--cleanup` elimina i dati della prova.

```sh
# Database e backend dedicati (mai quelli di produzione)
DATABASE_URL=postgres://... CRYPTO_MASTER_KEY=... npm run load -- --trackers 200 --users 40 --days 90 --minutes 12
npm run load -- --skip-seed --minutes 3                # di nuovo, sugli stessi dati
```

Risultato con backend su 1 CPU / 512 MB e TimescaleDB su 2 CPU / 2 GB, 200 tracker, 40
utenti, 90 giorni di storico (10 milioni di posizioni; i chunk compressi passano da 645 a
79 MB, 974 MB in tutto con gli ultimi 14 giorni non compressi):
circa 19 richieste al secondo senza errori, p95 sotto i 100 ms per ogni pagina (dashboard di
30 giorni 95 ms, copertura 60 ms, il resto sotto i 35 ms).

Cosa ha trovato e corretto:

- **Ultima posizione dei dispositivi**: un `DISTINCT ON` decomprimeva tutti i chunk del
  periodo (36 ms); ora una `LATERAL` con `ORDER BY time DESC LIMIT 1` per dispositivo legge
  solo il chunk più recente (0,4 ms). Stesso schema per l'esportazione dei dati.
- **Pulizia delle posizioni dei telefoni**: con una sottoquery sugli id TimescaleDB
  decomprimeva ogni chunk compresso per cercarli, superava il limite di 100.000 righe e il
  job orario si fermava lì (sessioni e inviti scaduti mai puliti). Ora gli id sono costanti e
  le cancellazioni nei chunk compressi (pulizia, dispositivo rimosso, tracker abbinato a un
  veicolo) tolgono il limite solo nella loro transazione.

## Schermate per il controllo dell'interfaccia

`app/screenshots/screens_test.dart` apre le pagine principali con i dati dei test (font
reali, dimensioni di un telefono Android e di un browser desktop a 1280×800 con la barra di
navigazione laterale, tema chiaro e scuro; i file `d*` sono quelli desktop) e le salva come immagini in
`app/screenshots/out/` (non in git); le mappe mostrano tasselli finti, senza rete:

```sh
cd app && flutter test screenshots --update-goldens
```

## Documentazione

```sh
pip install -r docs/requirements.txt
mkdocs serve          # http://127.0.0.1:8000, italiano e inglese (/en/)
```

Ogni pagina ha la versione italiana (`pagina.md`) e quella inglese (`pagina.en.md`): vanno
aggiornate insieme. `mkdocs build --strict` fallisce con collegamenti rotti o pagine fuori
dalla navigazione.

