# Cifratura della flash

Funzioni di sicurezza dell'ESP32 **non attive** nel firmware attuale: questa pagina descrive
cosa proteggerebbero, i rischi e i passi per attivarle su un tracker. Sono irreversibili
(eFuse): provarle prima su una scheda di prova.

## Cosa c'è nella flash

Chi ha il tracker in mano (è nell'auto) può leggerne la flash dalla porta USB con
`esptool.py read_flash`, senza aprire il modulo:

| Dato | Dove | Cosa permette |
| :--- | :--- | :--- |
| `DEVICE_KEY` | NVS (e nell'immagine delle build personali, da `secrets.h`) | Fingersi quel tracker, leggerne i frame registrati sulla rete |
| WiFi, APN, PIN della SIM | NVS e immagine delle build personali | Entrare nella WiFi di casa (variante WiFi) |
| Coda offline | LittleFS | Le ultime posizioni non ancora inviate |

La chiave è diversa per ogni tracker: le altre restano al sicuro, e la
[firma delle immagini](signing.md) impedisce comunque di installare a distanza un firmware non
ufficiale. Dalla porta USB invece si può sempre scrivere un firmware qualsiasi.

## Le tre funzioni

**Flash encryption.** Il contenuto della flash è cifrato con AES-256 con una chiave generata
dal chip al primo avvio e chiusa negli eFuse (non leggibile dal software né da `esptool`). La
CPU legge in chiaro in modo trasparente; dalla porta USB si legge solo il cifrato. Due modi:

- *Development*: la flash si può ancora riscrivere via USB con immagini cifrate dal PC, e la
  cifratura si può spegnere e riaccendere al massimo tre volte in tutta la vita del chip;
- *Release*: download cifrato e decifrato da USB disattivati, JTAG spento; per sempre.

Sono cifrati il bootloader, la tabella delle partizioni, le app (anche quelle scritte da un
aggiornamento OTA) e le partizioni dati marcate `encrypted`. **NVS non lo è** (il suo formato
non lo permette): serve la funzione successiva.

**NVS encryption.** Le voci di NVS (`DEVICE_KEY`, WiFi, APN) sono cifrate con chiavi tenute in
una partizione `nvs_keys`, a sua volta protetta dalla flash encryption.

**Download mode sicuro / disattivato.** Il bootloader ROM accetta comandi dalla porta USB
anche con la flash cifrata (cancellare, scrivere cifrato in development). Sul classico ESP32
(la scheda LilyGO T-Call A7670) il *Secure Download Mode* dei chip più recenti non esiste: si
può solo **disattivare per sempre** il download da USB (eFuse `UART_DOWNLOAD_DIS`, chip di
revisione 3 o successiva). Dopo, la scheda si aggiorna solo via OTA: un firmware che non si
collega al server non si sostituisce più.

A completamento c'è **Secure Boot v2** (firma RSA del bootloader e delle app verificata dal
chip a ogni avvio): impedisce anche via USB di avviare un firmware non firmato. Usa una chiave
propria, diversa da quella della [firma delle immagini](signing.md).

## Rischi

- **Irreversibile**: gli eFuse si bruciano una volta sola. Un errore (chiave persa, modo
  release attivato su un firmware che non si collega) rende la scheda inutilizzabile o
  aggiornabile solo così com'è.
- **Build proprie**: le immagini ufficiali della pipeline (`arduino-cli`, librerie precompilate
  del core Arduino) non attivano queste funzioni e non leggono un NVS cifrato. Un tracker con
  NVS encryption riceve solo build fatte con ESP-IDF (Arduino come componente) e la stessa
  configurazione: niente aggiornamenti dalle release di GitHub.
- **Primo avvio lento**: il bootloader cifra la flash sul posto (circa un minuto); toglierle
  l'alimentazione in quel momento può rovinare la scheda.
- **Dati non recuperabili**: con la chiave negli eFuse una flash letta a mano è inutile anche
  a chi la possiede; non c'è modo di decifrarla fuori dal chip.

## Passi

1. **Chip**: `esptool.py --port COM5 chip_id` (serve *ESP32-D0WD-V3*, revisione 3, per
   disattivare il download da USB) e `espefuse.py --port COM5 summary` (nessun eFuse di
   sicurezza già bruciato: `FLASH_CRYPT_CNT` = 0).
2. **Progetto ESP-IDF** con Arduino come componente (`arduino-esp32` della stessa versione del
   core, 3.3.x) e i sorgenti di `firmware/`, poi `idf.py menuconfig`:
    - *Security features → Enable flash encryption on boot*, modo **Development**;
    - *Component config → NVS → Enable NVS encryption*;
    - tabella delle partizioni propria: le stesse partizioni dell'app di oggi, `nvs_keys`
      (tipo `data`, sottotipo `nvs_keys`, 4 KB, `encrypted`) e il flag `encrypted` sulla
      partizione dei dati della coda offline.
3. **Prima installazione** via USB (`idf.py flash`) della build con `secrets.h`; al primo
   avvio il bootloader genera la chiave, cifra la flash e riavvia. Controllo: il monitor
   seriale mostra *Flash encryption mode: DEVELOPMENT*, `espefuse.py summary` ha
   `FLASH_CRYPT_CNT` dispari.
4. **Prove in development**: collegamento al server, coda offline, un aggiornamento OTA con
   una build dello stesso progetto (la scrittura nello slot OTA è cifrata da sola). Una nuova
   installazione via USB usa `idf.py encrypted-flash`.
5. **Release mode** quando tutto funziona: nella configurazione *Enable flash encryption on
   boot → Release*, e *UART ROM download mode → Permanently disabled*. Installare via USB
   (ultima volta) l'immagine con queste opzioni: al primo avvio brucia gli eFuse. Da qui solo
   OTA.

Riferimenti: documentazione Espressif *Flash Encryption*, *NVS Encryption*, *Secure Boot v2*
e *Security Features Enablement Workflows* per l'ESP32 nella versione di ESP-IDF del core.
