# Firmware

Firmware Arduino per ESP32 (`firmware/`): GNSS con campionamento adattivo, invio a lotti su
WebSocket cifrato, coda offline in flash, antifurto, deep sleep, aggiornamenti a distanza. La
scheda si sceglie con `BOARD` in `firmware/configurations.h` (vedi il
[catalogo](../devices/index.md)).

## Configurazione

| File | Contenuto |
| :--- | :--- |
| `firmware/configurations.h` | Scheda, server, campionamento, sensori, opzioni (versionato) |
| `firmware/config_defaults.h` | Valori predefiniti di ogni opzione |
| `firmware/secrets.h` | Chiave del tracker, WiFi, APN, PIN (da `secrets.example.h`, escluso da git) |
| `firmware/release/` | Configurazione delle immagini ufficiali (nessuna credenziale) |

Principali opzioni: `SERVER_HOST` (= `DOMAIN`), `CONNECTION_MODE` (SIM, WiFi, WiFi + SIM),
`BATCH_SIZE`, `THRESHOLD_DISTANCE`, `IGNITION_ACTIVE_LEVEL`, `VEHICLE_VOLTAGE_SENSE`,
`POWER_GOOD_SENSE`, `ALARM_INPUT_SENSE` (uscita dell'antifurto dell'auto, vedi la
[scheda di alimentazione](../devices/carrier-board.md#8-ingresso-dellantifurto-dellauto-opzionale)),
`GNSS_SOURCE`, `AUTO_UPDATE`.

## Provisioning

Ogni tracker ha una chiave propria, derivata da `CRYPTO_MASTER_KEY` e dal suo IMEI (stampato
sul modulo o mostrato sulla seriale all'avvio):

```sh
docker compose exec backend node scripts/provision.ts 863820040182648 --label /tmp/label.svg
```

```text
IMEI:          863820040182648
Pairing code:  7KQ2-M9XA
QR code:       CT1:863820040182648:7KQ2M9XA

firmware/secrets.h:
#define DEVICE_KEY "3f9a..."
```

1. Copia `firmware/secrets.example.h` in `firmware/secrets.h` e inserisci `DEVICE_KEY` e APN.
   Non serve registrare nulla sul server: il backend ricalcola la chiave dall'IMEI.
2. Regola `firmware/configurations.h` (scheda, `SERVER_HOST`, porta 443, campionamento) e
   programma la scheda.
3. Stampa l'etichetta (`--label`, SVG con QR code, IMEI e codice) e applicala al tracker.
4. L'utente apre **Dispositivi → Aggiungi**: la procedura guidata legge il QR (o IMEI e codice
   a mano), chiede il veicolo (nuovo, con nome e colore, o uno senza tracker che ha già) e
   attende il primo collegamento. Il codice dimostra il possesso fisico: conoscere solo l'IMEI
   non basta. La procedura completa, dall'hardware all'auto, è in
   [Nuovo tracker](../devices/new-device.md).

Al primo avvio il firmware salva in NVS la chiave e le impostazioni di rete (server, WiFi, APN,
PIN): le immagini senza credenziali le riprendono da lì.

Un **PIN della SIM** rifiutato non viene più inviato, per non bloccare la SIM con il PUK: sulla
seriale compare `SIM_PIN refused by the SIM`. Correggi `SIM_PIN` e riprogramma via USB (oppure
togli il PIN dalla SIM con un telefono); con un solo tentativo rimasto il tracker non prova
affatto: inserisci prima il PIN giusto in un telefono.

## Aggiornamento a distanza (OTA)

### Dalle release di GitHub

Con `GITHUB_REPO=<proprietario>/<repository>` il backend legge ogni 6 ore l'ultima release.
Le immagini `firmware-<variante>.bin` allegate dalla pipeline entrano fra gli aggiornamenti
disponibili (verificate con lo SHA-256 calcolato da GitHub), con la firma
`firmware-<variante>.bin.sig` (vedi [Firma delle immagini](signing.md)), e i proprietari dei
tracker di quella variante ricevono la notifica *Nuovo firmware*. Controllo immediato:
`POST /api/admin/releases/check` (amministratore).

Il server tiene le 3 versioni più recenti di ogni variante e quelle con un aggiornamento in
corso; le più vecchie (circa 1,5 MB l'una in ogni backup del database) si cancellano da sole
ogni ora: un tracker installa solo versioni più nuove della sua.

Le immagini ufficiali sono compilate con `SERVER_HOST ""` e senza chiave, WiFi o APN
(`firmware/release/`): usano le impostazioni salvate in NVS dalla prima installazione. La prima
installazione resta quindi via USB con una build personale della stessa variante
(`FIRMWARE_VARIANT "lilygo-sim"` o `"lilygo-wifi-sim"`).

### Opzioni hardware

Le immagini ufficiali sono compilate senza opzioni, ma usano quelle **salvate nel tracker**: a ogni
avvio una build personale (con `SERVER_HOST`) scrive in NVS livello del quadro
(`IGNITION_ACTIVE_LEVEL`), `VEHICLE_VOLTAGE_SENSE`, `POWER_GOOD_SENSE`, `ALARM_INPUT_SENSE`, i loro
pin, il partitore, la taratura e le soglie della batteria, durata minima degli impulsi e fine della
sirena. Sulla seriale compare `Hardware options saved in the tracker`. Per cambiarle riprogramma via
USB una build personale con i valori nuovi. Le altre impostazioni di `configurations.h`
(campionamento, heartbeat, soglie dell'antifurto…) non si salvano: con un'immagine ufficiale valgono
quelle di serie.

!!! warning "Tracker con opzioni e firmware fino alla 1.0.0-rc.1"
    Quei firmware non salvano le opzioni e dichiarano al server solo la sirena. Il **primo**
    aggiornamento va fatto via USB, con una build personale della versione nuova e le tue opzioni:
    da lì in poi vanno bene le immagini ufficiali. Un'immagine ufficiale installata prima farebbe
    perdere sirena e alimentazione staccata e, con il quadro attivo basso, **ogni viaggio**.

Il tracker dichiara alla connessione le sue opzioni e se sono salvate. Se non lo sono, o se usa un
GNSS esterno (`GNSS_SOURCE_EXTERNAL`, che le immagini ufficiali non leggono), il server non gli
propone le immagini ufficiali e l'app mostra *Firmware personale*: per aggiornarlo compila la
versione nuova con le tue opzioni e [caricala a mano](#a-mano-senza-github) o via USB.

### Aggiornamenti automatici

Le build con `AUTO_UPDATE 1` (le immagini ufficiali) una volta al giorno, dopo l'ACK, mandano
un frame `UPDATE_CHECK` (~100 B, ~3 KB al mese). Se il proprietario non li ha disattivati
(*Impostazioni → Aggiornamenti automatici*) il server offre la versione più recente della
variante e il tracker la installa da solo (~1,3 MB di SIM per aggiornamento). Un'immagine che
ha già fallito su quel tracker non viene riproposta; se è mancata solo la rete (tempo scaduto) sì,
un altro giorno, fino a 5 volte. A mano si può sempre richiedere.

**Firmware personalizzati**: lasciano `AUTO_UPDATE 0` e non chiedono mai aggiornamenti, così
una versione modificata non viene sostituita da quella ufficiale; l'installazione manuale resta
possibile.

### A mano, senza GitHub

1. Compila con `DEVICE_KEY` tutta a zero, la nuova `FIRMWARE_VERSION` e la `FIRMWARE_VARIANT`
   dei tracker, con uno schema di partizioni con due slot OTA. Con `SERVER_HOST` impostato
   l'immagine riscrive anche le [opzioni hardware](#opzioni-hardware) salvate: compilala con quelle
   dei tracker.
2. Caricala sul server:
   ```sh
   docker compose exec -T backend sh -c 'cat > /tmp/fw.bin' < build/firmware.ino.bin
   docker compose exec backend node scripts/firmware.ts /tmp/fw.bin 2.4.0 default "Note"
   ```
3. Il proprietario apre *Impostazioni* del tracker → *Installa*.

Un tracker con un'immagine ufficiale accetta solo immagini firmate con la chiave delle release
per la sua variante e quella versione ([Firma delle immagini](signing.md)): un'immagine
compilata a mano gli arriva solo con la sua firma (`firmware/sign.sh`), altrimenti va
installata via USB. Ogni tracker installa solo versioni più nuove della sua.

### Come avviene

Alla connessione il tracker riceve l'offerta (autenticata con la sua chiave; nelle immagini
ufficiali anche firmata dalla pipeline delle release per quella variante e versione, verificata
prima di scaricare; rifiutata se la versione non è più nuova, stato *rifiutato*), scarica
l'immagine a blocchi da 1 KB, verifica lo SHA-256, la scrive nello slot libero e si riavvia. Il nuovo
firmware si collega subito e diventa definitivo solo al primo ACK del server: dopo 6
collegamenti falliti, in circa un'ora, torna da solo alla versione precedente (stato *non
applicato*). Il download dura al massimo `OTA_MAX_SEC` (15 minuti) per ciclo e, se cade la
connessione, riprende dal punto raggiunto. La sirena, una scossa, l'alimentazione staccata o il
quadro acceso lo interrompono: prima l'allarme o il viaggio, poi l'aggiornamento ricomincia. Una
pausa dell'antifurto continua anche dopo il riavvio.

## Gestione energetica e antifurto

| Evento | Comportamento |
| :--- | :--- |
| Quadro acceso | Campionamento ogni 5 s, invio a lotti, coda offline senza rete (la ricerca della rete va a piccoli passi, senza buchi nella traccia) |
| Quadro spento (dopo 5 s) | Posizione di parcheggio e coda, confermate dal server (al massimo 30 s), poi deep sleep |
| Ogni 4 ore | Risveglio, posizione di standby (heartbeat), di nuovo in deep sleep |
| Movimento (LIS3DH) | Allarme: tracciamento per 60 s, esteso finché l'auto si sposta (max 15 min) |
| Auto sollevata | Inclinazione oltre 4° rispetto al parcheggio (carro attrezzi, cric) |
| Alimentazione staccata | Con la [scheda di alimentazione](../devices/carrier-board.md): allarme e tracciamento a batteria |
| Auto portata via | Dopo i 15 minuti dell'allarme, se è a più di 500 m dal parcheggio e si sposta ancora: un punto ogni 30 s, fino a 10 minuti da ferma o 6 ore (`TOW_*` in `configurations.h`) |
| Antifurto in pausa | Comando `ANTITHEFT`: nessun allarme fino alla scadenza |
| Auto rubata | Comando `THEFT`: un invio almeno ogni 15 s in movimento, risveglio ogni 15 minuti da ferma (30 senza l'alimentazione dell'auto), nessuna pausa dell'antifurto, 5 minuti di attesa dopo un allarme invece di 10, nessun aggiornamento del firmware (`THEFT_*` in `configurations.h`) |

- Il rilevamento di movimento si arma 3 minuti dopo lo spegnimento e resta in pausa 10 minuti
  dopo un allarme, per limitare i dati in caso di falsi allarmi.
- **Allarme senza rete o server**: resta in coda e il tracker si risveglia per consegnarlo dopo 1,
  2, 5, 15 e 30 minuti, poi con l'heartbeat; al massimo 10 tentativi fra due heartbeat, per
  batteria e SIM. Con WiFi e SIM, se il WiFi è agganciato ma non raggiunge il server, si passa
  alla SIM per 10 minuti. Un allarme prova prima la SIM: lontano da casa non aspetta il WiFi.
- **Coda piena** (settimane senza rete): prima si libera lo spazio dei punti già confermati, poi si
  scarta la metà più vecchia.
- **Ora sbagliata del GNSS** (oltre 5 minuti da quella nota): creduta solo se dura almeno 10
  secondi, i punti nel frattempo si scartano.
- Auto sollevata o alimentazione staccata **durante** un allarme: avvisano anche loro.
  L'alimentazione staccata durante la pausa dell'antifurto avvisa alla fine della pausa, se è
  ancora staccata.
- Un allarme senza alcuna posizione né ora da quando il tracker ha corrente (garage interrato
  appena installato) resta in attesa: il tracker dorme e riprova con le stesse attese crescenti,
  poi con gli heartbeat, e lo invia con il primo punto. Un nuovo allarme si prova subito.
- Se in viaggio il modem si riavvia da solo (calo di tensione) o non parte, il tracker se ne
  accorge dopo un minuto senza posizione e riaccende modem e GNSS; se non risponde riprova ogni 5
  minuti.
- Senza fix GPS heartbeat e allarmi usano l'ultima posizione nota, marcata *stale*, con la
  cella servente.

## TLS

Il tracker si collega in `wss://` sulla porta 443 e verifica il certificato con le CA radice di
`firmware/certificates.h` (Let's Encrypt, Google Trust Services, SSL.com). Se il modem non
accetta il file, il tracker usa quello dell'avvio precedente o non si collega (riprova a ogni
connessione): non prosegue mai senza verificare il server. Il file si rigenera
con `npm run ca-bundle` (cartella `backend`).
