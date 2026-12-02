# Backup del database

Il servizio `backup` (stessa immagine TimescaleDB, nessun container in più da scaricare) fa
ogni giorno alle `BACKUP_TIME` (fuso `TIMEZONE`) un `pg_dump` compresso, lo verifica
rileggendone l'indice e lo mette in `volumes/backups/daily/`; il lunedì una copia va in
`weekly/`, il primo del mese in `monthly/`. Si tengono `BACKUP_KEEP_DAILY` /
`BACKUP_KEEP_WEEKLY` / `BACKUP_KEEP_MONTHLY` copie (7 / 4 / 6). Se all'avvio l'ultimo backup
riuscito ha più di 24 ore ne fa subito uno. Lo stato è in **Account → Amministrazione**
(ultimo backup, dimensione, avviso se nessun backup è riuscito nelle
ultime 26 ore) e nell'healthcheck del container.

```sh
docker compose exec backup sh /scripts/backup.sh now          # backup immediato
docker compose exec backup ls -R /backups                     # copie presenti
```

## Copia fuori dal server

Consigliata: un backup sullo stesso disco non protegge da un guasto o da un furto del server.
La fa homelab-edge (sua guida *Copia dei backup fuori dal server*): un solo job restic, in un
repository **cifrato** (S3, Backblaze B2, SFTP, un disco di rete...), copia i dump di
`volumes/backups` (campo `backup` di `edge/service.toml`) insieme a quelli degli altri servizi.
**Conserva la password di restic e `CRYPTO_MASTER_KEY` in un gestore di password fuori dal
server**: senza la prima il repository non si legge, senza la seconda i tracker non si
collegano più al server ripristinato.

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
```

Su un altro server i dump si recuperano prima dalla copia di homelab-edge (sua guida, in
`volumes/backups`), poi si ripristinano come sopra.

## Authelia e lldap

Utenti, gruppi, password e passkey sono in homelab-edge, con il suo backup (`kit/backup.sh`) e
il suo ripristino (`kit/restore.sh`), guida *Backup e ripristino* lì. Gli account della
piattaforma restano nel database: dopo un ripristino di lldap gli utenti con la stessa email si
ricollegano da soli al primo accesso.
