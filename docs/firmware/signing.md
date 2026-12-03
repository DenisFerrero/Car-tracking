# Firma delle immagini

Le immagini ufficiali del firmware sono **firmate** dalla pipeline delle release e i tracker
installano solo aggiornamenti con una firma valida. Senza firma l'offerta di aggiornamento è
autenticata solo con la chiave del tracker, derivata da `CRYPTO_MASTER_KEY`: chi avesse il
server, il suo database o la chiave principale potrebbe far installare un firmware qualsiasi a
tutti i tracker. Con la firma serve anche la chiave privata, che sta solo nell'ambiente
`release` di GitHub.

## Come funziona

1. `.github/workflows/release.yml` compila `firmware-<variante>.bin`, ne firma lo SHA-256 con
   ECDSA P-256 (`openssl dgst -sha256 -sign`) e allega alla release anche
   `firmware-<variante>.bin.sig` (firma DER, ~70 byte).
2. Il backend legge immagine e firma dalla release e offre l'aggiornamento con due frame: il
   solito `FW_OFFER` e `FW_OFFER_SIGNED`, la stessa offerta con la firma (vedi il
   [protocollo](../reference/protocol.md#aggiornamenti-del-firmware)).
3. Le immagini ufficiali contengono la chiave pubblica (`firmware/release/signing_key.h`,
   `FIRMWARE_SIGNING_KEY`): accettano solo `FW_OFFER_SIGNED` e verificano la firma **prima** di
   scaricare; dopo il download controllano come sempre lo SHA-256 dell'immagine ricevuta.
4. I firmware senza la chiave (versioni precedenti, build personali) ignorano
   `FW_OFFER_SIGNED` e usano `FW_OFFER`: la prima immagine firmata arriva loro come prima, da
   lì in poi accettano solo immagini firmate.

Costo: ~130 byte in più per offerta, una volta per aggiornamento. Dimensione del firmware:
qualche centinaio di byte (la verifica ECDSA di mbedtls è già nel firmware per il TLS).

!!! warning "Prima il server"
    Aggiornare il backend **prima** di pubblicare la prima release con la chiave: un server
    che non conosce `FW_OFFER_SIGNED` manda solo l'offerta senza firma, che i tracker con la
    chiave ignorano.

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
([OTA a mano](index.md#a-mano-senza-github)) solo con la firma della stessa chiave:

```sh
openssl dgst -sha256 -sign firmware-signing.pem -out firmware.ino.bin.sig build/firmware.ino.bin
```

e la firma caricata sul server insieme all'immagine (opzione `--signature` di
`scripts/firmware.ts`). In alternativa: installazione via USB.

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
