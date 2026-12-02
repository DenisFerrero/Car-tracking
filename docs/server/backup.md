# Backup del database

Il servizio `backup` (stessa immagine TimescaleDB, nessun container in più da scaricare) fa
ogni giorno alle `BACKUP_TIME` (fuso `TIMEZONE`) un `pg_dump` compresso, lo verifica
rileggendone l'indice e lo mette in `volumes/backups/daily/`; il lunedì una copia va in
`weekly/`, il primo del mese in `monthly/`. Si tengono `BACKUP_KEEP_DAILY` /
`BACKUP_KEEP_WEEKLY` / `BACKUP_KEEP_MONTHLY` copie (7 / 4 / 6). Se all'avvio l'ultimo backup
riuscito ha più di 24 ore ne fa subito uno. Lo stato è in **Account → Amministrazione**
(ultimo backup, dimensione, copia fuori dal server, avviso se nessun backup è riuscito nelle
ultime 26 ore) e nell'healthcheck del container.

```sh
docker compose exec backup sh /scripts/backup.sh now          # backup immediato
docker compose exec backup ls -R /backups                     # copie presenti
```

## Copia fuori dal server

Consigliata: un backup sullo stesso disco non protegge da un guasto o da un furto del server.
Il servizio `offsite` (profilo `offsite`, immagine `restic`) copia ogni giorno alle
`OFFSITE_TIME` la cartella dei backup in un repository **cifrato** restic (S3, Backblaze B2,
SFTP, un disco di rete...), tiene le stesse copie giornaliere, settimanali e mensili dei
backup locali e verifica a campione i dati già caricati:

```sh
# .env: RESTIC_REPOSITORY (es. s3:https://s3.eu-central-1.amazonaws.com/bucket/car-tracking
#        o sftp:utente@nas:/backup/car-tracking), RESTIC_PASSWORD, chiavi AWS_* / B2_*
docker compose --profile offsite up -d offsite
docker compose run --rm offsite now                          # prima copia subito
```

Per SFTP la chiave SSH va in `secrets/ssh/` (montata in sola lettura). **Conserva
`RESTIC_PASSWORD` e `CRYPTO_MASTER_KEY` in un gestore di password fuori dal server**: senza
la prima il repository non si legge, senza la seconda i tracker non si collegano più al
server ripristinato.

Dietro homelab-edge il profilo `offsite` resta spento: i dump di `volumes/backups` li copia
fuori dal server l'unico job restic di homelab-edge (campo `backup` di `edge/service.toml`),
insieme a quelli degli altri servizi.

## Prova di ripristino automatica

Un backup mai ripristinato è solo una speranza. Ogni settimana, il giorno `BACKUP_VERIFY_DAY`
(1 lunedì ... 7 domenica, predefinito 7; `off` per mai) dopo il backup, e comunque se l'ultima
prova ha più di 8 giorni, il servizio ripristina il dump più recente in un database separato
(`<POSTGRES_DB>_verify`, poi eliminato) e controlla che abbia le stesse migrazioni e le stesse
hypertable del database in uso e almeno un utente. Il risultato (data, file, durata, utenti,
dispositivi, posizioni, errore) va in `/backups/last-verify` e in **Account →
Amministrazione**, con un avviso se l'ultima prova è fallita o ha più di 9 giorni.

```sh
docker compose exec backup sh /scripts/backup.sh verify       # prova subito
```

Provata su un database di 200 tracker con 90 giorni di storico: dump di 85 MB, ripristino e
controlli in 9 secondi (10 milioni di posizioni, chunk compressi compresi). Il database di
prova occupa per qualche secondo lo stesso spazio di quello in uso: tienine conto sul disco.

## Ripristino

Verificato: dump e ripristino completo con hypertable e aggregati, anche con chunk compressi e
lavori di TimescaleDB, con l'account dedicato del backend e non con il superutente
([Database](install.md#database)): il database ricreato nasce da `template1`, che ha già
estensioni e permessi, e lo script fa ripartire subito i lavori di compressione e retention
(`start_background_workers()`). Il dump si carica solo con la stessa versione di TimescaleDB da cui viene.

```sh
# Prova su un database separato, senza toccare quello in uso
docker compose exec -e RESTORE_DB=ct_restore backup sh /scripts/backup.sh restore /backups/daily/<file>.dump
# Ripristino vero: ferma il backend, sostituisce il database, riavvia
docker compose stop backend
docker compose exec backup sh /scripts/backup.sh restore /backups/daily/<file>.dump --yes
docker compose start backend
# Da restic, su un altro server: prima recupera i file
docker compose run --rm --entrypoint restic offsite restore latest --target /backups/restored
```

## Authelia e lldap

In modalità standalone il servizio `edge-backup` del kit salva ogni notte alle
`EDGE_BACKUP_HOUR` un archivio `edge-AAAAMMGG-HHMMSS.tar.gz` in `edge/backups/`
(`EDGE_BACKUP_DIR`, tenuto `EDGE_BACKUP_KEEP_DAYS` giorni) con utenti, gruppi e password di
lldap, passkey e sessioni di Authelia e i segreti del kit (compreso quello del client
`car-tracking`). Il servizio `offsite` lo copia insieme ai dump; l'archivio contiene segreti:
fuori dal server solo cifrato, come fa restic.

```sh
docker compose exec edge-backup sh /scripts/backup.sh now               # archivio immediato
bash edge/restore.sh edge/backups/edge-<data>.tar.gz            # ripristino (sposta i dati attuali, non li cancella)
```

Dietro homelab-edge Authelia e lldap sono salvati dal backup di homelab-edge. Gli account della
piattaforma restano nel database: dopo un ripristino di lldap gli utenti con la stessa email si
ricollegano da soli al primo accesso.
