# Protocollo binario (v2)

Ogni messaggio è un frame binario cifrato con **ChaCha20-Poly1305** (RFC 8439). La specifica
completa è in `backend/src/protocol/protocol.ts`, l'implementazione del firmware in
`firmware/protocol.cpp`.

| Campo | Dimensione | Note |
| :--- | :--- | :--- |
| Header | 1 B | versione (4 bit) + tipo: HELLO, TELEMETRY, ACK, COMMAND, COMMAND_RESULT, FW_*, UPDATE_CHECK |
| Dispositivo | 8 B / 1-2 B / 0 | HELLO: IMEI; TELEMETRY, COMMAND_RESULT e UPDATE_CHECK: id (varint); ACK, COMMAND e FW_OFFER: nessuno (lo identifica la connessione) |
| Contatore | 4 B | mai ripetuto con la stessa chiave (riservato a blocchi in NVS) |
| Timestamp | 4 B | secondi UNIX del primo punto |
| Payload | variabile | cifrato, header usato come AAD (autenticato) |
| Tag | 8 B | Poly1305 troncato (probabilità di falsificazione 2⁻⁶⁴) |

Nel payload TELEMETRY i punti sono codificati come **differenze dal punto precedente** (varint
zigzag): coordinate a 1e-5 gradi (~1 m), altitudine in metri, pressione in decimi di hPa,
temperatura in decimi di °C, velocità in km/h. Seguono, se presenti, satelliti, potenza del
segnale (dBm), tensione della batteria dell'auto, eventi (movimento, auto sollevata,
alimentazione staccata, batteria scarica), cella servente, il flag *stale* e i campi
facoltativi. Un punto completo costa ~22 byte, i successivi ~8-10 byte.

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
| `FW_OFFER_SIGNED` (12) | server → tracker | lo stesso, poi u8 lunghezza + firma ECDSA P-256 (DER) dello SHA-256 |
| `FW_REQUEST` (7) | tracker → server | in chiaro: offset (u32) e lunghezza (u16) della finestra |
| `FW_CHUNK` (8) | server → tracker | in chiaro: offset e 1 KB dell'immagine |
| `FW_RESULT` (9) | tracker → server | in chiaro: esito dell'installazione |

Il server manda entrambe le offerte per la stessa immagine: le immagini ufficiali (con la
chiave pubblica di `firmware/release/signing_key.h`) accettano solo `FW_OFFER_SIGNED` e
verificano la firma prima di scaricare; le versioni precedenti e le build personali ignorano
il tipo sconosciuto e usano `FW_OFFER`. Dimensioni: ~59 byte l'offerta semplice, ~130 byte
quella firmata, una volta per aggiornamento (vedi [Firma delle immagini](../firmware/signing.md)).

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

Con l'auto parcheggiata il tracker dorme: un comando arriva al risveglio successivo.

**Orologio**: l'ora UTC arriva dal GNSS o, senza fix, dal timestamp autenticato degli ACK e dei
comandi (solo in avanti).

## Flusso

1. **Registrazione**: a ogni accensione il tracker invia un HELLO cifrato con la propria chiave;
   il server deriva la chiave dall'IMEI, verifica il tag e risponde con un ACK con l'id.
   L'id è quello del veicolo in cui il tracker è installato: quando viene spostato o rimosso
   il server chiude la connessione (codice 4000) e il firmware adotta il nuovo id dall'ACK
   successivo.
2. **Telemetria**: GPS letto ogni 5 secondi con **campionamento adattivo** (tolleranza 10 m):
   ogni campione nelle curve, uno ogni 30 secondi in rettilineo; invio a lotti (`BATCH_SIZE` 3,
   o dopo 30 secondi).
3. **Coda offline**: senza rete i punti vanno nella flash (LittleFS, 192 KB ≈ 4900 punti) e al
   ritorno della rete partono in pochi frame grandi.
4. **Senza fix**: i punti portano l'ultima posizione nota marcata *stale* e la cella servente,
   (`AT+CPSI?`), da cui il server può stimare la posizione. In guida uno ogni
   `CELL_FALLBACK_INTERVAL_SEC` (60 s) senza fix. Con il fix la cella viaggia in un punto ogni
   `CELL_WITH_FIX_INTERVAL_SEC` (30 min) e appena cambia il paese (controllato una volta al
   minuto): al server serve solo il paese, per scaricarne le celle di
   [OpenCelliD](../server/opencellid.md) prima che servano.

## Telefoni

I telefoni non usano questo protocollo: inviano le posizioni in JSON su HTTPS
(`POST /api/phones/positions`) con il token di caricamento del telefono; ogni punto può
indicare il veicolo dell'utente da cui si condivide (`vehicleId`).
