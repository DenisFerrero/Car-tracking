# Aggiornamenti del server

A ogni release pubblicata su GitHub la pipeline (`.github/workflows/release.yml`) costruisce
l'immagine del backend, con l'app web inclusa, per **amd64 e arm64** e la pubblica sul GitHub
Container Registry:

```text
ghcr.io/<proprietario>/<repository>:1.1.2   versione esatta
ghcr.io/<proprietario>/<repository>:1.1     ultima patch della 1.1
ghcr.io/<proprietario>/<repository>:1       ultima versione della 1.x
ghcr.io/<proprietario>/<repository>:latest  ultima release
```

Una [pre-release](../development/releases.md#pubblicare-una-pre-release) riceve solo il tag della
sua versione esatta (`:1.2.0-rc.1`): chi segue `:1` o `:latest` non la installa.

## Usare l'immagine delle release

Nel `.env` del server:

```sh
BACKEND_IMAGE=ghcr.io/<proprietario>/<repository>:1
```

```sh
docker compose pull backend
docker compose up -d                        # senza --build
```

Fissa la **versione maggiore** (`:1`), non `latest`: le versioni minori e le patch restano
compatibili, un cambio di versione maggiore (es. un passaggio di TimescaleDB o un cambio di
configurazione) va letto nelle note di rilascio e applicato a mano. La versione maggiore è
quella dell'ultima release (pagina *Releases* del repository; la versione in sviluppo è in
`backend/package.json`): un tag che non esiste ancora fa fallire `docker compose pull` con
*manifest unknown*.

!!! note "Visibilità del pacchetto"
    Il pacchetto `ghcr.io/<proprietario>/<repository>` pubblicato dalla pipeline prende la
    visibilità del repository: con un repository pubblico è subito pubblico e si scarica senza
    credenziali. Se `docker compose pull` risponde *denied* o *unauthorized* (repository privato,
    o pacchetto creato con un push a mano) rendilo pubblico da **Packages → il pacchetto → Package
    settings → Change visibility**, oppure sul server usa `docker login ghcr.io` con un token con
    il solo permesso `read:packages`.

## Aggiornamento automatico con Watchtower

Il backend lo aggiorna l'unico [Watchtower](https://github.com/nicholas-fedor/watchtower) di
homelab-edge (il fork mantenuto: il progetto originale `containrrr/watchtower` è archiviato da
dicembre 2025), comune a tutti i servizi del server: car-tracking non ne ha uno suo, che
aggiornerebbe lo stesso container una seconda volta. Basta `BACKEND_IMAGE` nel `.env`.

- Ogni notte alle 4:00 (`UPDATES_SCHEDULE` nel `.env` di homelab-edge, formato cron con i
  secondi) controlla il tag di
  `BACKEND_IMAGE`; se è cambiato scarica la nuova immagine, ricrea **solo il backend** (unico
  container con l'etichetta `com.centurylinklabs.watchtower.enable`) e cancella la vecchia.
- L'orario viene dopo il [backup](backup.md) notturno del database di homelab-edge (3:30,
  `DATABASE_BACKUP_TIME` lì): c'è sempre un dump precedente all'aggiornamento.
- Le migrazioni del database girano all'avvio del nuovo container.
- Il monitoraggio di homelab-edge manda un'email dopo ogni aggiornamento ai membri di `car-tracking-admin` e
  `monitoring-admin`, con le versioni.

### Valutazione

| Aspetto | Valutazione |
| :--- | :--- |
| Affidabilità | Buona per un'istanza personale: confronta il digest del tag e ricrea il container con la stessa configurazione di Compose |
| Rischi | Accesso al socket Docker (equivale a root sul server: usa l'immagine ufficiale con versione fissata); nessun rollback automatico se il nuovo backend non parte |
| Mitigazioni | Tag della versione maggiore, backup prima dell'aggiornamento, notifiche, release pubblicate solo dopo i test della pipeline |
| Limiti di GitHub Free | Nessuno per i repository pubblici: i pacchetti pubblici di GHCR non hanno limiti di spazio né di traffico, i runner Linux (anche arm64) sono gratuiti. Con un repository privato GHCR conta spazio e traffico sulla quota gratuita (500 MB) |

### Tornare alla versione precedente

```sh
# .env: BACKEND_IMAGE=ghcr.io/<proprietario>/<repository>:1.1.1
docker compose up -d backend
```

Se la nuova versione ha applicato migrazioni non compatibili con quella vecchia, ripristina
anche il backup della notte (vedi [Backup](backup.md#ripristino)).

## Firmware e app

Gli aggiornamenti dei tracker e dell'app Android non passano da qui: il backend legge le
release di `GITHUB_REPO` (vedi [Firmware](../firmware/index.md#aggiornamento-a-distanza-ota) e
[App](../app/index.md#aggiornamenti)).
