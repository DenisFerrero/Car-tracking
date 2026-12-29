# Protocollo binario (v2)

Ogni messaggio è un frame binario cifrato con **ChaCha20-Poly1305** (RFC 8439). La specifica
completa è in `backend/src/protocol/protocol.ts`, l'implementazione del firmware in
`firmware/protocol.cpp`.

| Campo | Dimensione | Note |
| :--- | :--- | :--- |
| Header | 1 B | versione (4 bit) + tipo: HELLO, TELEMETRY, ACK, TELEMETRY_ACK, COMMAND, COMMAND_RESULT, FW_*, UPDATE_CHECK |
| Dispositivo | 8 B / 1-2 B / 0 | HELLO: IMEI; TELEMETRY, COMMAND_RESULT e UPDATE_CHECK: id (varint); ACK, TELEMETRY_ACK, COMMAND e FW_OFFER: nessuno (lo identifica la connessione) |
| Contatore | 4 B | mai ripetuto con la stessa chiave (riservato a blocchi in NVS) |
| Timestamp | 4 B | secondi UNIX: del primo punto nella telemetria, l'ora del server nei frame del server |
| Payload | variabile | cifrato, header usato come AAD (autenticato) |
| Tag | 8 B | Poly1305 troncato (probabilità di falsificazione 2⁻⁶⁴) |

Nel payload TELEMETRY i punti sono codificati come **differenze dal punto precedente** (varint
zigzag): coordinate a 1e-5 gradi (~1 m), altitudine in metri, pressione in decimi di hPa,
temperatura in decimi di °C, velocità in km/h. Seguono, se presenti, satelliti, potenza del
segnale (dBm), tensione della batteria dell'auto, eventi (movimento, auto sollevata,
alimentazione staccata, batteria scarica, inizio e fine dell'allarme dell'antifurto
dell'auto, urto `0x40`, manovra brusca `0x80` col campione prima registrato anch'esso),
cella servente, il flag *stale* e i campi facoltativi. Un punto completo costa ~22 byte, i successivi ~8-10 byte.

## Canale

Un WebSocket per tracker su `/tracker`, un frame per messaggio binario. Ogni connessione
comincia con l'HELLO (entro 10 s), il server risponde con l'ACK e poi manda i comandi in
attesa; seguono telemetria, esiti dei comandi e la richiesta giornaliera di aggiornamento
(`UPDATE_CHECK`, senza payload). Keepalive con i ping WebSocket
(`KEEP_ALIVE_SEC`, 60 s quando il server tace); il server chiude le connessioni silenziose da 3
minuti. Il tracker può chiudere (1000) subito dopo l'ultimo frame: il server salva comunque tutti
i frame già ricevuti. All'arresto il server chiude con 1001 e salva quelli ricevuti fino ad
allora; quando la coda è piena smette di leggere (contropressione TCP) invece di perdere
frame.

## Conferma della telemetria

Il server conferma i frame TELEMETRY con un `TELEMETRY_ACK` (tipo 13, cifrato come l'ACK, 19
byte) che porta il contatore dell'ultimo frame gestito: quel frame e i precedenti della stessa
connessione sono nel database, o scartati per sempre perché non validi (punti fuori dalla
finestra di tempo, formato sconosciuto). Il tracker tiene i punti nella coda (in RAM finché è
collegato, nella flash senza rete e prima del deep sleep) fino alla conferma, e alla connessione
successiva manda di nuovo quelli non confermati: un punto ripetuto colpisce la chiave primaria
`(device_id, time)`, non è salvato due volte ed è confermato di nuovo, senza contare come
tentativo fallito.

- **Quando**: dopo la scrittura nel database e quando non ci sono altri frame in coda. Subito
  per il primo frame della connessione e per i punti di parcheggio, heartbeat e allarme (il
  tracker la aspetta prima di dormire); mentre l'auto si muove al più ogni 50 secondi (i
  punti restano in RAM; meno dei 60 secondi del keepalive, così la conferma tiene viva la
  connessione senza ping); in ogni caso ogni 8 frame (svuotamento della coda offline).
- **Finestra**: il tracker manda al più 16 frame senza conferma. Un frame non confermato entro
  90 s chiude la connessione (rete morta che sembra ancora aperta) e i punti ripartono sulla
  successiva.
- **Motore spento**: il tracker aspetta la conferma dell'ultimo lotto, con la posizione di
  parcheggio, al più 30 s, poi chiude; quello che resta senza conferma va nella flash.
- **Errori**: se il server non riesce a salvare un frame (database, autenticazione) non manda
  altre conferme su quella connessione e la chiude (1011): il tracker si ricollega e rimanda i
  punti. Quello che viene dopo la scrittura (notifiche degli allarmi, aree, proposta di
  parcheggio) non blocca la conferma: un errore finisce nel log e non ferma gli allarmi dei
  punti successivi. Le aree ripartono dall'ultimo punto che hanno controllato, quindi anche un
  frame mandato di nuovo (già salvato) viene valutato.

**Un punto al secondo**: il tracker non manda due punti con lo stesso secondo, il secondo passa a
quello dopo. Se arrivano comunque (firmware più vecchi) il server tiene il primo e gli aggiunge
gli eventi e il motore spento dell'altro: una sirena nello stesso secondo di una scossa avvisa lo
stesso, una volta sola. Gli eventi da notificare si salvano **insieme al punto**, prima della
conferma: un arresto del server fra il salvataggio e la notifica non li perde.

## Campi facoltativi

I dati nuovi dei tracker vanno nei **campi facoltativi** del punto (bit `EXT_FIELDS` = `0x20`
del byte di estensione), senza cambiare la versione del protocollo:

| Campo | Dimensione | Note |
| :--- | :--- | :--- |
| Numero | varint | quanti campi seguono, al massimo 16 |
| Id | varint | `FIELD_*`, mai riusato per un altro significato |
| Lunghezza | varint | byte del valore, al massimo 64 |
| Valore | variabile | il formato dipende dall'id |

Un server che non conosce un id salta il valore: un tracker aggiornato prima del server non
perde nulla. I bit del byte di estensione invece sono fissi: uno sconosciuto non ha lunghezza
e ferma la decodifica del frame. Nessun campo è ancora definito; il firmware non ne invia
(il primo cambierà anche il formato della coda offline). Il tipo 11 era `EXTRA` (JSON di
un'altra scheda), tolto: non va riusato.

## Aggiornamenti del firmware

| Frame | Verso | Contenuto |
| :--- | :--- | :--- |
| `FW_OFFER` (6) | server → tracker | dimensione (u32), SHA-256 dell'immagine, versione; cifrato come un COMMAND |
| `FW_OFFER_SIGNED` (12) | server → tracker | lo stesso, poi u8 lunghezza + firma ECDSA P-256 (DER) del manifesto: variante, versione e SHA-256 |
| `FW_REQUEST` (7) | tracker → server | in chiaro: offset (u32) e lunghezza (u16) della finestra |
| `FW_CHUNK` (8) | server → tracker | in chiaro: offset e 1 KB dell'immagine |
| `FW_RESULT` (9) | tracker → server | in chiaro: esito (0 installato, 1 SHA-256 diverso, 2 scrittura, 3 troppo grande, 4 tempo scaduto, 5 rifiutato) |

Il server manda entrambe le offerte per la stessa immagine: le immagini ufficiali (con la
chiave pubblica di `firmware/release/signing_key.h`) accettano solo `FW_OFFER_SIGNED` e
verificano la firma prima di scaricare, sul manifesto
`car-tracking-firmware\n<variante>\n<versione>\n<SHA-256 esadecimale>\n` ricostruito con la
propria variante e la versione dell'offerta (`firmware/sign.sh`); le build personali senza la
chiave ignorano il tipo sconosciuto e usano `FW_OFFER`. Tutti accettano solo versioni più nuove
di quella installata: un'offerta rifiutata riceve `FW_RESULT` 5 e l'aggiornamento finisce.
Un `FW_CHUNK` senza dati (solo l'offset, 4 byte) dice che l'aggiornamento è annullato o
l'immagine eliminata: il tracker smette subito, senza restare sveglio ad aspettare; i firmware
precedenti lo ignorano.
Dimensioni: ~59 byte l'offerta semplice, ~130 byte quella firmata, una volta per aggiornamento
(vedi [Firma delle immagini](../firmware/signing.md)).

## Comandi verso il tracker

I comandi restano in attesa nel database. Appena il tracker è collegato e ha ricevuto l'ACK, il
backend gli invia un frame COMMAND con tutti i comandi in attesa; il tracker li applica una
sola volta (contatore crescente salvato in NVS) e risponde con COMMAND_RESULT. Un nuovo comando
sostituisce quelli dello stesso tipo ancora in attesa; le durate sono relative all'ora del
frame.

| Comando | Parametro | Effetto |
| :--- | :--- | :--- |
| `LIVE` | secondi (0 = stop) | Ogni campione è registrato e inviato subito |
| `ANTITHEFT` | secondi (0 = riattiva) | Allarmi sospesi (es. auto dal meccanico) |
| `LOCATE` | - | Una posizione appena possibile (scade dopo un'ora) |
| `THEFT` | secondi (0 = fine) | Auto rubata: posizioni più frequenti, anche da ferma; la pausa dell'antifurto è ignorata |

Con l'auto parcheggiata il tracker dorme: un comando arriva al risveglio successivo.

`THEFT` parte solo verso un tracker che nell'HELLO dichiara di conoscerlo (bit `0x40`): un firmware più
vecchio rifiuterebbe tutto il frame, e riceve `LIVE` al suo posto. Dura 7 giorni e il server lo rinnova 2
giorni prima della fine. Il tracker lo dimentica se resta senza corrente: il bit `0x80` dell'HELLO dice se
è attivo, e il server lo manda di nuovo se manca o lo spegne se il furto è chiuso.

**Orologio**: l'ora UTC arriva dal GNSS o, senza fix, dal timestamp autenticato dei frame del
server. Un frame qualsiasi la sposta solo in avanti (un vecchio frame ripetuto non può
riportarla indietro); le risposte a un frame della connessione in corso sono fresche e la
riportano anche indietro quando è avanti di più di 30 s: l'ACK porta il contatore dell'HELLO a
cui risponde, il `TELEMETRY_ACK` quello di un frame in attesa di conferma. Così un orologio che
corre in deep sleep senza GNSS (garage interrato) è corretto a ogni connessione, prima che i
punti finiscano oltre i 10 minuti nel futuro e il server li scarti.

## Flusso

1. **Registrazione**: a ogni accensione il tracker invia un HELLO cifrato con la propria chiave
   (produttore, modello e revisione del modem, versione del firmware e, in un varint finale,
   le opzioni hardware: bit `0x01` = antifurto dell'auto collegato, `0x02` = alimentazione
   staccata, `0x04` = tensione della batteria, `0x08` = quadro attivo basso, `0x10` =
   opzioni salvate nel tracker, `0x20` = GNSS esterno, `0x40` = conosce il comando
   `THEFT`, `0x80` = `THEFT` attivo; i firmware più vecchi non lo mandano o
   mandano solo il primo). A chi ha un'opzione non salvata, o il GNSS esterno, il server non offre
   le immagini ufficiali, che le perderebbero;
   il server deriva la chiave dall'IMEI, verifica il tag e risponde con un ACK con l'id e il
   contatore dell'HELLO (un ACK di un'altra connessione è ignorato).
   L'id è quello del veicolo in cui il tracker è installato: quando viene spostato o rimosso
   il server chiude la connessione (codice 4000) e il firmware adotta il nuovo id dall'ACK
   successivo.
2. **Telemetria**: GPS letto ogni 5 secondi con **campionamento adattivo** (tolleranza 10 m):
   ogni campione nelle curve, uno ogni 30 secondi in rettilineo; invio a lotti (`BATCH_SIZE` 3,
   o dopo 30 secondi).
3. **Coda offline**: senza rete i punti vanno nella flash (LittleFS, 192 KB ≈ 4900 punti) e al
   ritorno della rete partono in pochi frame grandi; escono dalla coda solo con la conferma del
   server.
4. **Senza fix**: i punti portano l'ultima posizione nota marcata *stale* e la cella servente,
   (`AT+CPSI?`), da cui il server può stimare la posizione. In guida uno ogni
   `CELL_FALLBACK_INTERVAL_SEC` (60 s) senza fix. Con il fix la cella viaggia in un punto ogni
   `CELL_WITH_FIX_INTERVAL_SEC` (30 min) e appena cambia il paese (controllato una volta al
   minuto): al server serve solo il paese, per scaricarne le celle di
   [OpenCelliD](../server/opencellid.md) prima che servano.

## Telefoni

I telefoni non usano questo protocollo: inviano le posizioni in JSON su HTTPS
(`POST /api/phones/positions`) con il token di caricamento del telefono; ogni punto può
indicare il veicolo dell'utente da cui si condivide (`vehicleId`). Quando il telefono lascia
l'auto riconosciuta, `parked` (`vehicleId` e ora) arriva insieme all'ultimo lotto: il server
propone la sosta.
