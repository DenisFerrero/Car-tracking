# Posizione dalla cella (OpenCelliD)

Senza fix GNSS (garage, galleria, parcheggio sotterraneo) il tracker manda comunque la cella a
cui è agganciato: codice del paese (MCC), della rete (MNC), dell'area e della cella. Il backend
ne cerca la posizione e l'app mostra una posizione *stimata dalla cella*, con un raggio di
qualche centinaio di metri in città e di qualche chilometro in campagna. È facoltativa: senza,
l'app mostra solo l'ultima posizione GNSS.

## Come funziona

Per ogni punto con una cella il backend cerca, in ordine:

1. le celle già trovate (tabella `cells`): nessun costo;
2. la **copia di OpenCelliD sul server** ([opencellid.org](https://opencellid.org), dati
   aperti CC BY-SA 4.0): **le celle viste dai tracker non escono dal server**;
3. se configurata, un'**API di geolocalizzazione** compatibile MLS (`CELL_GEOLOCATION_URL`, es.
   BeaconDB) per le celle che la copia non conosce: gli identificativi della cella vanno a quel
   servizio;
4. altrimenti la cella resta *sconosciuta*: si riprova dopo 30 giorni, o subito quando arriva
   la copia del suo paese.

Quando arriva la copia di un paese, anche i punti già ricevuti con celle sconosciute di quel
paese prendono la posizione, e le celle già trovate quella aggiornata (ogni mese, con la copia). L'app cita la fonte (*OpenCelliD (CC BY-SA 4.0)*) accanto alla
posizione stimata; la copia non viene distribuita ad altri.

## Paesi

Il backend scarica un file per paese, ogni `OPENCELLID_REFRESH_DAYS` giorni (30):

- i paesi di **`OPENCELLID_MCC`**, sempre (predefinito `222`, Italia);
- i **paesi dove sono stati i tracker** negli ultimi `OPENCELLID_AUTO_DAYS` giorni (90): basta
  una cella di un paese nuovo e la sua copia arriva **entro un'ora**. Il tracker manda la cella
  in ogni punto senza fix e, con il fix, ogni 30 minuti e appena cambia paese. In un viaggio fino in
  Spagna, Francia e Spagna si aggiungono da sole mentre si attraversano; i punti senza fix
  ricevuti prima dello scaricamento prendono la posizione appena arriva.

Un paese aggiunto così che i tracker non vedono da `OPENCELLID_AUTO_DAYS` giorni viene
**cancellato** (anche dal database), come un paese tolto da `OPENCELLID_MCC`, al controllo
orario successivo. `OPENCELLID_AUTO_DAYS=0` spegne i paesi automatici: solo quelli di
`OPENCELLID_MCC`.

**Solo paesi automatici**: con `OPENCELLID_MCC=` vuoto anche l'Italia si scarica come gli
altri paesi, alla prima cella vista, e si cancella dopo `OPENCELLID_AUTO_DAYS` giorni senza
vederla. Si risparmia spazio solo nei mesi in cui i tracker non sono in Italia; in cambio dopo
l'installazione, o dopo mesi con i tracker spenti, la copia arriva un'ora dopo la prima cella
(vedi [Limiti](#limiti)). Con `OPENCELLID_MCC=` vuoto e `OPENCELLID_AUTO_DAYS=0` non si
scarica niente.

| Paese | MCC | Paese | MCC |
| :--- | :--- | :--- | :--- |
| Italia | 222 | Germania | 262 |
| San Marino | 292 | Slovenia | 293 |
| Francia | 208 | Croazia | 219 |
| Monaco | 212 | Grecia | 202 |
| Spagna | 214 | Paesi Bassi | 204 |
| Portogallo | 268 | Belgio | 206 |
| Svizzera | 228 | Regno Unito | 234, 235 |
| Austria | 232 | Stati Uniti | 310–316 |

Non si scaricano mai i codici delle reti di prova (`001`) né quelli internazionali (`9xx`).

## Limiti

- **Un paese nuovo si scopre dalla rete, non dal confine.** Con il fix il tracker controlla la
  cella una volta al minuto e la manda appena cambia paese (`CELL_WITH_FIX_INTERVAL_SEC`, 30
  minuti, nel firmware): il paese conta da quando il modem si aggancia a una rete di quel
  paese, e dopo il confine può restare per qualche chilometro su quella di partenza. Senza
  rete (o con il tracker in coda offline) il paese si scopre quando i punti arrivano.
- **I primi punti senza fix in un paese nuovo aspettano.** La copia arriva entro un'ora più il
  tempo di scaricamento: fino ad allora quei punti restano senza posizione stimata (o la
  prendono dall'API `CELL_GEOLOCATION_URL`, se configurata) e la ricevono appena arriva la
  copia. Se lo scaricamento fallisce (limite giornaliero di OpenCelliD, servizio che non
  risponde, token sbagliato) si riprova il giorno dopo.
- **Un paese si cancella solo se i tracker non ci vanno.** La cella arriva ogni 30 minuti di
  guida e in ogni heartbeat (ogni 4 ore con l'auto ferma): un paese resta finché un tracker ci
  manda un punto almeno una volta in `OPENCELLID_AUTO_DAYS` giorni. Con i tracker spenti o
  senza rete per tutto quel tempo (auto ferma con la batteria staccata) viene cancellato e
  riscaricato alla prima cella, che aspetta come sopra; i paesi di `OPENCELLID_MCC` mai.
- **Paesi di confine.** Vicino a un confine il tracker può agganciarsi a una cella dell'altro
  paese (es. la Svizzera da Como): anche quel paese viene scaricato e occupa spazio per
  `OPENCELLID_AUTO_DAYS` giorni.
- **Spazio.** Circa 115 MB per milione di celle e per paese: un viaggio in molti paesi, o in
  paesi grandi (Germania, Francia; gli Stati Uniti hanno più codici, un file ciascuno), può
  occupare qualche centinaio di MB in più nel database finché non vengono cancellati.
- **Celle mancanti.** I dati di OpenCelliD sono raccolti da volontari: mancano celle, soprattutto
  le più recenti e quelle delle zone poco frequentate. Restano *sconosciute* (si riprova dopo
  30 giorni o con l'API, se configurata).
- **Precisione.** La posizione di una cella è la media delle misure dei volontari, non quella
  dell'antenna: qualche centinaio di metri in città, qualche chilometro in campagna, a volte di
  più.
- **Riavvio del backend.** I paesi visti si salvano nel database al controllo orario: con un
  riavvio prima, quelli dell'ultima ora si riscoprono dalla cella successiva dello stesso paese.

## Configurazione in produzione

1. **Account**: registrati gratis su [opencellid.org](https://opencellid.org) e conferma
   l'email; nella pagina del tuo account trovi il **token di accesso** (inizia con `pk.`). Il
   token è personale: non metterlo in link o segnalazioni.
2. **Token** nella cartella di car-tracking, come gli altri [segreti](install.md#segreti):

    ```sh
    printf '%s' 'pk.…' > secrets/opencellid_token
    chmod 644 secrets/opencellid_token
    ```

3. **Paesi** nel `.env` (i valori predefiniti vanno bene per l'Italia):

    ```sh
    OPENCELLID_MCC=222          # sempre; più paesi separati da virgola, vuoto = solo automatici
    OPENCELLID_AUTO_DAYS=90     # paesi dei tracker; 0 = solo OPENCELLID_MCC
    CELL_GEOLOCATION_URL=       # facoltativa, es. https://api.beacondb.net/v1/geolocate
    ```

4. **Riavvio**: `docker compose up -d backend` (dopo una modifica del `.env`) o
   `docker compose restart backend` (cambiato solo il token).

Il primo scaricamento parte entro un'ora dall'avvio e per l'Italia dura meno di un minuto più il
tempo di scaricare il file (circa 35 MB compressi).

| Variabile | Predefinito | |
| :--- | :--- | :--- |
| `secrets/opencellid_token` | vuoto | Token dell'account; vuoto = copia spenta |
| `OPENCELLID_MCC` | `222` | Paesi scaricati sempre; vuoto = solo quelli dove sono stati i tracker |
| `OPENCELLID_AUTO_DAYS` | `90` | Giorni per cui si tiene un paese visto dai tracker (0–730; 0 = spento) |
| `OPENCELLID_REFRESH_DAYS` | `30` | Ogni quanti giorni si riscarica un paese (7–365) |
| `CELL_GEOLOCATION_URL` | vuoto | API per le celle mancanti nella copia |

OpenCelliD permette **2 scaricamenti al giorno di ogni file**: il backend ne fa al più uno al
giorno per paese, anche quando fallisce.

## Controllare

- **Scaricamenti riusciti**: nell'output del container,
  `docker compose logs backend | grep OpenCelliD` («OpenCelliD cells imported» con paese,
  celle e celle sconosciute trovate).
- **Errori**: avvisi nel [log della piattaforma](logs.md) (servizio `cells`, «OpenCelliD cells
  not imported» con il motivo). Per i paesi automatici l'avviso non dice quale: il log non
  contiene dati personali e i paesi visitati lo sono.
- **Stato completo**, nella cartella di homelab-edge:

    ```sh
    docker compose exec database psql -U postgres -d car_tracking \
      -c "SELECT mcc, imported_at, cells, error FROM opencellid_imports ORDER BY mcc" \
      -c "SELECT mcc, seen_at FROM opencellid_countries ORDER BY seen_at DESC"
    ```

| Errore | Significato |
| :--- | :--- |
| `Not a gzip file: INVALID_TOKEN` (o simile) | Token sbagliato o account non confermato |
| `Not a gzip file: RATE_LIMITED` | Limite giornaliero del file raggiunto: si riprova da solo il giorno dopo |
| `HTTP 5xx` | OpenCelliD non risponde: si riprova il giorno dopo |
| `No cells in the file` | Il paese non ha celle in OpenCelliD |
| `File too big` | File oltre 500 MB compressi (nessun paese ci arriva oggi) |

## Risorse

Misurate con 1,5 milioni di celle (circa l'Italia) su un database regolato come quello di
homelab-edge (2 GB, 2 CPU):

| | |
| :--- | :--- |
| Spazio nel database | circa 115 MB per milione di celle (168 MB per 1,5 milioni) |
| Scaricamento e importazione | 12–15 s ogni 30 giorni per paese, più il tempo di scaricamento |
| Backend | circa 2 s di CPU per importazione; 25 MB di RAM in più solo durante l'importazione |
| Database | un core per 12–15 s; fino a 330 MB di file temporanei, cancellati alla fine |
| Ricerca di una cella | meno di un millisecondo, solo per le celle mai viste |

L'importazione passa per la cache del database (`shared_buffers`): per qualche minuto i dati
degli altri servizi vanno riletti dal disco. Dopo ogni importazione la tabella viene compattata
(`VACUUM FULL`, circa un secondo): le ricerche attendono intanto.

## Backup e ripristino

La copia (`opencellid_cells`, `opencellid_imports`) è nei backup di homelab-edge **senza dati**
(`exclude_data` in `databases.toml` lì): si riscarica, non serve conservarla in ogni dump.
L'elenco dei paesi visti dai tracker (`opencellid_countries`) invece c'è: dopo un ripristino il
backend riscarica entro un'ora i paesi di `OPENCELLID_MCC` e quelli visti di recente.

## Spegnere

Svuotare il token (`: > secrets/opencellid_token`) e `docker compose restart backend`: niente
più scaricamenti né paesi nuovi (senza nemmeno `CELL_GEOLOCATION_URL`, nessuna ricerca). La copia
già scaricata resta nel database; per cancellarla, nella cartella di homelab-edge:

```sh
docker compose exec database psql -U postgres -d car_tracking \
  -c "TRUNCATE opencellid_cells, opencellid_imports, opencellid_countries"
```
