# Backup del database

I backup del database li fa **homelab-edge**, per tutti i database del suo PostgreSQL
condiviso (sua guida *Backup dei database*): car-tracking non ha un servizio suo.

- **Ogni notte** (`DATABASE_BACKUP_TIME` nel `.env` di homelab-edge, predefinito 3:30) un
  `pg_dump` compresso di `car_tracking`, considerato riuscito solo dopo averlo riletto tutto. I
  dump stanno in `database/backups/car_tracking/` di homelab-edge: `daily/` (ultimi 7),
  `weekly/` (copia del lunedì, ultime 4), `monthly/` (copia del giorno 1, ultime 6). La copia
  di OpenCelliD (`opencellid_cells`, `opencellid_imports`) c'è senza dati (`exclude_data` in
  `databases.toml` lì): dopo un ripristino il backend la riscarica entro un'ora, con i paesi
  visti di recente dai tracker ([Posizione dalla cella](opencellid.md#backup-e-ripristino)).
- **Ogni settimana** (`DATABASE_CHECK_DAY`, predefinito domenica) un **controllo di integrità**
  del database in uso (`pg_amcheck`: indici e tabelle senza pagine rovinate).
- Se il backup o il controllo non riescono, il monitoraggio di homelab-edge scrive ai membri di
  `car-tracking-admin` (campo `service` di `databases.toml` lì) e di `monitoring-admin`.

Lo stato è anche in **Account → Amministrazione**: data e dimensione dell'ultimo backup, esito
del controllo di integrità, con un avviso se l'ultimo backup è fallito o ha più di 26 ore, o se
il controllo è fallito o ha più di 9 giorni. Il backend legge solo i due file di stato
(`last-backup.json`, `last-check.json`), montati in sola lettura: i dump non li vede.

## Copia fuori dal server

Un backup sullo stesso disco non protegge da un guasto o da un furto del server. La copia la fa
homelab-edge (sua guida *Copia dei backup fuori dal server*): un solo job restic, in un
repository **cifrato** (S3, Backblaze B2, SFTP, un disco di rete...), copia i dump dei database
e, per car-tracking, le cartelle `secrets/` e `documents/` (campo `backup` di `edge/service.toml`; su
un server già in uso rilancia `offsite.py setup` di homelab-edge perché la copia comprenda anche i documenti).
**Conserva la password di restic e `secrets/crypto_master_key` in un gestore di password fuori
dal server**: senza la prima il repository non si legge, senza la seconda i tracker non si
collegano più al server ripristinato e i documenti dei veicoli non si aprono più.

I [documenti](install.md#documenti) non sono nei dump: nel database ci sono solo l'elenco e le chiavi. Il file di un
documento eliminato resta 30 giorni in `documents/removed/`: ripristinando un dump di quei giorni il
backend lo rimette al suo posto da solo. Su un altro server ripristina dalla copia esterna anche
`documents/`, con lo stesso proprietario (uid 1000).

## Ripristino

Lo fa homelab-edge con il superutente del database (sua guida *Backup dei database*):

```sh
# Nella cartella di homelab-edge. Prova su un database separato, senza toccare quello in uso
python3 database/database.py restore car_tracking database/backups/car_tracking/daily/<file>.dump --into car_tracking_prova
# Ripristino vero: ferma il backend, sostituisce il database, poi riavvia il backend
docker compose -f <cartella di car-tracking>/docker-compose.yml stop backend
python3 database/database.py restore car_tracking database/backups/car_tracking/daily/<file>.dump
docker compose -f <cartella di car-tracking>/docker-compose.yml start backend
```

Il database ricreato ha proprietario, permessi ed estensioni di `databases.toml` e i lavori di
TimescaleDB (compressione, retention) ripartono subito. Il dump si carica solo con la stessa
versione di TimescaleDB da cui viene. Su un altro server i dump si recuperano prima dalla copia
fuori dal server (guida di homelab-edge), poi si ripristinano come sopra; servono anche i file
di `secrets/` (stessa `crypto_master_key`).

## Authelia e lldap

Utenti, gruppi, password e passkey sono in homelab-edge, con il suo backup (`kit/backup.sh`) e
il suo ripristino (`kit/restore.sh`), guida *Backup e ripristino* lì. Gli account della
piattaforma restano nel database: dopo un ripristino di lldap gli utenti con la stessa email si
ricollegano da soli al primo accesso.
