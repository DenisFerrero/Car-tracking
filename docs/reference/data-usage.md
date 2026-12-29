# Consumo dati SIM

Valori calcolati sui frame reali (codificati con l'encoder del backend, che ha lo stesso formato
del firmware) e sui tempi del firmware. Contano tutto ciò che la SIM trasmette e riceve:

- per ogni frame del tracker: WebSocket con maschera (6 B), record TLS 1.2 (29 B), TCP/IP
  (40 B) e l'ACK TCP del server (40 B), in tutto **115 B** oltre al frame;
- per ogni frame del server: 111 B oltre al frame (il WebSocket del server non ha maschera).

Sono stime, non misure sul modem: l'operatore può contare qualche byte in più (opzioni TCP,
ritrasmissioni con copertura scarsa).

## Peso di un invio

| Configurazione | Frame | In rete | Per ora di guida |
| :--- | :---: | :---: | :---: |
| **`BATCH_SIZE 1`** (un frame per punto) | 35 B | 150 B | ~119 KB |
| **`BATCH_SIZE 3`** (default) | 56 B | 171 B | **~50 KB** |
| **`BATCH_SIZE 6`** | 87 B | 202 B | ~34 KB |
| Conferma del server (`TELEMETRY_ACK`) | 20 B | 131 B | inclusa sopra |

L'ora di guida è il caso peggiore: un punto ogni 5 secondi, quando il campionamento adattivo
registra ogni campione (città, strade con curve). Su strade dritte registra un punto ogni 30
secondi e un'ora costa ~29 KB anche con `BATCH_SIZE 3`. Le conferme sono incluse: una ogni 50
secondi (ogni 8 frame con `BATCH_SIZE 1`), e tengono viva la connessione al posto del ping.

## Connessioni

Ogni connessione costa **~6,7 KB**, quasi tutti per TLS:

- handshake TLS ~5 KB, soprattutto la catena del certificato di Let's Encrypt (RSA);
- DNS e apertura TCP ~0,3 KB;
- passaggio a WebSocket ~0,6 KB;
- HELLO e ACK ~0,3 KB;
- chiusura ~0,5 KB.

Il tracker si collega a ogni accensione, a ogni heartbeat (ogni 4 ore), a ogni allarme e quando
riprende la rete. Un tentativo che fallisce prima di TLS costa poche centinaia di byte.

## Profili di utilizzo

- **A. Pendolare**: 41 ore di guida al mese, 4 accensioni al giorno (120 al mese)
- **B. Professionista**: 84 ore di guida al mese, 6 accensioni al giorno (180)
- **C. Flotta / Taxi**: 208 ore di guida al mese (8 ore al giorno, 26 giorni), 20 accensioni al
  giorno (520)

Guida, con un punto ogni 5 secondi:

| Profilo | `BATCH_SIZE 1` | `BATCH_SIZE 3` | `BATCH_SIZE 6` |
| :--- | :---: | :---: | :---: |
| **A. Pendolare** | 4,9 MB | **2,1 MB** | 1,4 MB |
| **B. Professionista** | 10,0 MB | **4,2 MB** | 2,8 MB |
| **C. Flotta** | 24,8 MB | **10,5 MB** | 7,0 MB |

A questi valori si aggiungono:

| Voce | Consumo mensile |
| :--- | :---: |
| Accensioni (connessione, punto di parcheggio e sua conferma, ~6,9 KB) | ~0,8 MB (A) – 1,2 MB (B) – 3,6 MB (C) |
| Heartbeat ogni 4 ore (connessione, punto con la cella, conferma, un ping in attesa del fix, ~7,3 KB) | ~1,3 MB |
| Cella nei punti con fix (10 B, ogni 30 minuti di guida e al cambio di paese) | ~6 KB |
| Riconnessioni con copertura scarsa, 10 al giorno | ~2 MB |
| Allarmi: ~8,7 KB l'uno (connessione, 7 punti in 60 secondi, una conferma per punto). Caso peggiore: un falso allarme a ogni fine pausa (10 minuti) per tutto il mese, circa 3.750 | fino a ~33 MB |
| Allarmi dell'antifurto dell'auto (`ALARM_INPUT_SENSE`, opzionale): ~10-15 KB l'uno (connessione, un punto ogni 10 secondi finché suona e per 60 secondi dopo, il punto di fine), fino a ~40 KB se suona 15 minuti. Nessun byte in più senza allarmi: inizio e fine viaggiano nel byte degli eventi, l'HELLO cresce di 1 byte | ~0,1 MB con 10 allarmi |
| Auto portata via dopo un allarme: un punto con la sua conferma ogni 30 secondi, ~34 KB l'ora, al massimo 6 ore | ~0,2 MB l'una |
| **Auto rubata** (`THEFT`), da ferma: una connessione ogni 15 minuti, ~29 KB l'ora (metà con la sola batteria di riserva) | ~21 MB se dura tutto il mese |
| **Auto rubata**, in movimento: un invio ogni 15 secondi, ~47 KB l'ora con un punto, ~53 KB con tre | come la guida normale |
| Allarme non consegnato (rete o server assenti): fino a 5 nuovi tentativi, ~7 KB ciascuno quando il server risponde; al massimo 10 fra due heartbeat (caso peggiore teorico, tutto il mese: ~13 MB) | ~35 KB per allarme |
| Richiesta giornaliera di aggiornamento (`AUTO_UPDATE 1`) | ~4 KB |
| Un aggiornamento del firmware (immagine di ~1,15 MB con le intestazioni) | ~1,3 MB |

Totale con `BATCH_SIZE 3` e pochi allarmi: **~4 MB** (A), **~7 MB** (B), **~15 MB** (C).

**Caso peggiore realistico** (profilo C, `BATCH_SIZE 1`, falsi allarmi continui, 10
riconnessioni al giorno, un aggiornamento del firmware): **~66 MB/mese**, sotto una SIM da
**100 MB/mese**. Con un furto aperto per tutto il mese si arriva a ~87 MB. Una sessione `LIVE` costa come `BATCH_SIZE 1`, ~120 KB per ora.

Per consumare meno:

- certificato ECDSA in Traefik (homelab-edge): l'handshake scende a ~3 KB, una connessione a
  ~4,5 KB;
- `BATCH_SIZE 6`;
- `ALARM_COOLDOWN_SEC` più lungo, dove gli allarmi falsi sono frequenti.

## Ottimizzazioni

1. **Protocollo binario a differenze**: 10-15 byte per punto, contro i ~238 byte di JSON
   cifrato e codificato in esadecimale del primo protocollo.
2. **Invio a lotti**: i ~115 byte fissi di ogni invio (WebSocket, TLS, TCP/IP, ACK TCP) sono
   divisi fra più punti.
3. **Una sola scrittura per frame WebSocket**: header e payload nello stesso segmento TCP.
4. **Filtro di distanza**: in sosta o in coda nessun punto, salvo uno ogni 5 minuti
   (`THRESHOLD_DISTANCE`, `STATIONARY_INTERVAL_SEC`).
5. **Campionamento adattivo**: sulle strade dritte un punto ogni 30 secondi.
6. **Coda offline compatta**: al ritorno della rete fino a 40 punti per frame.
7. **Riconnessione con back-off esponenziale** (5s → 2 min): con copertura scarsa i
   tentativi non consumano dati inutilmente.
8. **Conferme raggruppate**: una ogni 50 secondi in guida, non una per frame. Arrivano prima dei
   60 secondi del keep-alive, così il tracker non manda ping; il ping parte solo quando il server
   tace (Cloudflare chiude i WebSocket inattivi dopo 100s).
9. **Limiti sugli allarmi**: armamento ritardato e pausa dopo ogni allarme.

I veicoli alimentati dal telefono non usano la SIM del tracker: il traffico è quello del
telefono (~1 KB ogni 15 secondi in viaggio, in JSON su HTTPS).
