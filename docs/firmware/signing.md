# Firma delle immagini

Le immagini ufficiali del firmware sono **firmate** dalla pipeline delle release e i tracker
installano solo aggiornamenti con una firma valida. Senza firma l'offerta di aggiornamento è
autenticata solo con la chiave del tracker, derivata da `CRYPTO_MASTER_KEY`: chi avesse il
server, il suo database o la chiave principale potrebbe far installare un firmware qualsiasi a
tutti i tracker. Con la firma serve anche la chiave privata, che sta solo nell'ambiente
`release` di GitHub.

## Come funziona

1. `.github/workflows/release.yml` compila `firmware-<variante>.bin` e con `firmware/sign.sh`
   firma con ECDSA P-256 il suo **manifesto**: variante, versione e SHA-256 dell'immagine,

    ```text
    car-tracking-firmware
    lilygo-sim
    2.4.0
    <SHA-256 dell'immagine, 64 caratteri esadecimali>
    ```

    e allega alla release anche `firmware-<variante>.bin.sig` (firma DER, ~70 byte).
2. Il backend legge immagine e firma dalla release (un'immagine ancora senza firma aspetta il
   controllo successivo) e offre l'aggiornamento con due frame: il
   solito `FW_OFFER` e `FW_OFFER_SIGNED`, la stessa offerta con la firma (vedi il
   [protocollo](../reference/protocol.md#aggiornamenti-del-firmware)).
3. Le immagini ufficiali contengono la chiave pubblica (`firmware/release/signing_key.h`,
   `FIRMWARE_SIGNING_KEY`): accettano solo `FW_OFFER_SIGNED`, ricostruiscono il manifesto con
   la **propria** variante e la versione dell'offerta e verificano la firma **prima** di
   scaricare; poi accettano solo una versione **più nuova** di quella installata (vedi
   [sotto](#niente-ritorno-a-versioni-vecchie)). Dopo il download controllano come sempre lo
   SHA-256 dell'immagine ricevuta.
4. I firmware senza la chiave (versioni precedenti, build personali) ignorano
   `FW_OFFER_SIGNED` e usano `FW_OFFER`: la prima immagine firmata arriva loro come prima, da
   lì in poi accettano solo immagini firmate.

Costo: ~130 byte in più per offerta, una volta per aggiornamento. Dimensione del firmware:
qualche centinaio di byte (la verifica ECDSA di mbedtls è già nel firmware per il TLS).

!!! warning "Prima il server"
    Aggiornare il backend **prima** di pubblicare la prima release con la chiave: un server
    che non conosce `FW_OFFER_SIGNED` manda solo l'offerta senza firma, che i tracker con la
    chiave ignorano.

## Niente ritorno a versioni vecchie

La firma vale solo per la variante e la versione con cui è stata fatta, e il tracker installa
solo versioni più nuove della sua (confronto numerico: 2.10 viene dopo 2.9). Così chi avesse il
server o il suo database non può far installare né una vecchia release ufficiale, firmata ma
con difetti noti, né l'immagine firmata di un'altra scheda, che renderebbe il tracker
inservibile. Un'offerta rifiutata (firma non valida per quella variante e versione, o versione
non più nuova) chiude l'aggiornamento: il tracker risponde `FW_RESULT` *rifiutato* e l'app lo
mostra nelle *Impostazioni* del tracker. Le build personali senza la chiave applicano la stessa
regola delle versioni.

Le [pre-release](../development/releases.md#pubblicare-una-pre-release) (`X.Y.Z-rc.N`) non hanno
immagini firmate: resterebbero valide per sempre, e i tracker rifiutano comunque la loro versione.

**Tornare apposta a un codice precedente** (per esempio dopo una release difettosa): si pubblica
una **nuova release con un numero più alto** che contiene il codice buono (es. il ripristino dei
commit della 2.5.0 pubblicato come 2.5.1). La pipeline la firma come sempre e i tracker la
installano come un normale aggiornamento, anche quelli rimasti alla versione difettosa: serve
la chiave delle release, quindi resta fuori dalla portata di chi ha solo il server. In
alternativa c'è l'installazione via USB, che non passa da questi controlli.

Perché non l'anti-rollback dell'ESP32 (`secure_version` nell'immagine e contatore negli eFuse):
richiede Secure Boot e un bootloader compilato con `CONFIG_BOOTLOADER_APP_ANTI_ROLLBACK` (il
core Arduino ne usa uno precompilato senza), brucia eFuse in modo irreversibile (al più 32
aumenti del contatore su ESP32) e bloccherebbe anche il ripristino via USB di un'immagine
precedente. Il controllo nel firmware protegge la sola strada di un attacco dal server, gli
aggiornamenti a distanza; chi ha accesso fisico al tracker può comunque riprogrammarlo via USB.

## Creare la chiave (una volta)

Da Git Bash (su Windows ha già `openssl` e `xxd`), Linux o macOS, nella cartella del
repository:

```sh
# Chiave privata ECDSA P-256: NON va nel repository
openssl ecparam -name prime256v1 -genkey -noout -out firmware-signing.pem

# Chiave pubblica nel firmware delle immagini ufficiali
{ echo '#define FIRMWARE_SIGNING_KEY \'
  openssl pkey -in firmware-signing.pem -pubout -outform DER | xxd -i | sed 's/,$/, \\/'
} >> firmware/release/signing_key.h
```

1. Controlla `firmware/release/signing_key.h`: in fondo una riga `#define FIRMWARE_SIGNING_KEY \`
   e 91 byte (`0x30, 0x59, ...`), una barra rovesciata a fine riga tranne l'ultima. Fai il
   commit del file.
2. Su GitHub, **Settings → Environments → release → Add environment secret**: nome
   `FIRMWARE_SIGNING_KEY`, valore il contenuto completo di `firmware-signing.pem` (righe
   `-----BEGIN EC PRIVATE KEY-----` e `-----END ...` comprese). L'ambiente `release` si
   configura come in [Release e pipeline](../development/releases.md#ambiente-release).
3. Conserva `firmware-signing.pem` in un gestore di password o su un supporto offline, poi
   cancellalo dal disco. **Se si perde**, i tracker con le immagini firmate non accettano più
   aggiornamenti da remoto (vedi sotto).

A ogni release la pipeline ricava la chiave pubblica dal segreto e la confronta con quella di
`signing_key.h`: se manca o è diversa si ferma prima di pubblicare, così un'immagine non può
uscire con una chiave che nessuno sa firmare.

## Immagini compilate a mano

Un tracker con un'immagine ufficiale accetta un'immagine caricata a mano
([OTA a mano](index.md#a-mano-senza-github)) solo con la firma della stessa chiave, fatta per
la variante e la versione compilate nell'immagine (`FIRMWARE_VARIANT`, `FIRMWARE_VERSION`, più
nuova di quella dei tracker):

```sh
sh firmware/sign.sh build/firmware.ino.bin lilygo-sim 2.4.1 firmware-signing.pem firmware.ino.bin.sig
```

e la firma caricata sul server insieme all'immagine, con la stessa versione e variante
(opzione `--signature` di `scripts/firmware.ts`). In alternativa: installazione via USB.

## Cambiare la chiave

Per esempio se la chiave privata potrebbe essere stata copiata. I tracker si fidano solo della
chiave che hanno: la release di passaggio contiene la chiave **nuova** ma è firmata con la
**vecchia**.

1. Crea la nuova coppia come sopra, sostituendo in `signing_key.h` le righe della chiave.
2. Nell'ambiente `release`: `FIRMWARE_SIGNING_KEY` = la nuova chiave privata,
   `FIRMWARE_SIGNING_KEY_PREVIOUS` = la vecchia.
3. Pubblica una release: la pipeline controlla che `signing_key.h` corrisponda alla nuova
   chiave e firma con la vecchia (avviso nel log).
4. Quando tutti i tracker hanno installato quella release (versione nella pagina del tracker),
   cancella `FIRMWARE_SIGNING_KEY_PREVIOUS`: le release successive sono firmate con la nuova.
   Un tracker rimasto alla vecchia chiave dopo questo passo si aggiorna solo via USB.

## Chiave persa

Senza la chiave privata non si possono firmare immagini per i tracker che la conoscono:
servono una nuova coppia (come sopra, senza `FIRMWARE_SIGNING_KEY_PREVIOUS`) e
un'installazione via USB di ogni tracker con un'immagine che contiene la nuova chiave
pubblica (es. una build con `CT_CONFIG_OVERRIDE` di una variante di `firmware/release/` e il
proprio `secrets.h`).
