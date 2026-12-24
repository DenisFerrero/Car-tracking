# Release e pipeline

## Integrazione continua

`.github/workflows/ci.yml` gira a ogni push e pull request: backend (tipi, test su TimescaleDB
con soglia di copertura, `npm audit` delle dipendenze di produzione), app (testi allineati a
`tool/strings.py`, analisi, test con copertura ≥ 98%) e firmware (compilazione della variante
predefinita e completa, test unitari e test incrociato del protocollo con g++) e la numerazione
delle release (`.github/scripts/release-version.test.sh`, `image-tags.test.sh`). Le action sono fissate per commit.

Il controllo delle dipendenze (`node scripts/audit.ts` in `backend/`) fallisce per ogni
vulnerabilità nota, anche di gravità bassa. Unica eccezione, in `EXCEPTIONS` dello script con
motivo e data di scadenza: una correzione che esiste ma è pubblicata da meno di 14 giorni.
L'eccezione scade il giorno prima di quello in cui la correzione si può adottare; da lì il
controllo torna a fallire finché la dipendenza non è aggiornata, e lo script segnala le eccezioni
non più necessarie.

`.github/workflows/docs.yml` pubblica questa documentazione su GitHub Pages a ogni push su
`main` che la modifica (e la controlla nelle pull request).

`.github/dependabot.yml` (Dependabot di GitHub, nessuna app da installare) propone il lunedì
gli aggiornamenti di npm, pub, immagini Docker, pacchetti Python della documentazione e action,
**solo per versioni pubblicate da almeno 14 giorni**, con versioni esatte e action fissate per
commit. A mano restano l'SDK di Flutter (workflow e immagine del backend, sempre la stessa
versione) con intl, Node e i suoi tipi oltre la LTS in uso, il pacchetto ESP32 del firmware e
le versioni maggiori di TimescaleDB. Per gli avvisi sulle vulnerabilità note: Settings →
Advanced Security → *Dependabot alerts* e *Dependabot security updates*.

## Pubblicare una release

1. Aggiorna la versione dove serve (note di rilascio, eventuali migrazioni).
2. Su GitHub: **Releases → Draft a new release**, tag `vX.Y.Z` (es. `v1.1.0`), titolo e note,
   **Publish release**.
3. `.github/workflows/release.yml` ripete i controlli della CI, poi in parallelo:
    - compila le immagini del firmware (`firmware-lilygo-sim.bin`, `firmware-lilygo-wifi-sim.bin`)
      con la versione del tag, le firma (`firmware-<variante>.bin.sig`, vedi
      [Firma delle immagini](../firmware/signing.md)) e le allega alla release;
    - compila l'APK firmato `car-tracking-X.Y.Z.apk` ([`versionCode`](#versioncode) ricavato
      dal tag) e lo allega alla release;
    - costruisce l'immagine del backend per amd64 e arm64 e la pubblica su
      `ghcr.io/<proprietario>/<repository>` con i tag `X.Y.Z`, `X.Y`, `X` e `latest`.
      Gli ultimi tre si spostano solo se la versione è la più alta della loro linea: una
      correzione `1.2.4` uscita dopo la `1.3.0` prende solo `1.2.4` e `1.2`, e i server che
      seguono `1` restano sulla `1.3.0` (`.github/scripts/image-tags.sh`).

    I passi che pubblicano girano nell'ambiente `release`: partono solo dopo l'approvazione
    (**Review deployments → Approve and deploy** nella pagina dell'esecuzione); l'ultimo, i tag
    dell'immagine, la chiede di nuovo quando le due architetture sono pronte.

    Il caricamento dell'immagine su GHCR riprova da solo fino a 5 volte. Se un passo fallisce
    comunque, **Re-run failed jobs** nella pagina dell'esecuzione rilancia solo quello (e chiede
    di nuovo l'approvazione), con la pipeline del tag: una correzione a `release.yml` vale dalla
    release successiva.

4. I server con `GITHUB_REPO` vedono la nuova release entro 6 ore (firmware e app); il Watchtower di
   homelab-edge aggiorna il backend la notte successiva.

### versionCode

Android installa un aggiornamento solo se il suo `versionCode` è più alto. La pipeline lo ricava
dal tag (`.github/scripts/release-version.sh`):

```text
(X×10000 + Y×100 + Z)×100 + N     N = numero della pre-release, 99 per la versione stabile
```

| Tag | `versionCode` |
| :--- | :--- |
| `v1.1.0-rc.1` | 1010001 |
| `v1.1.0-rc.2` | 1010002 |
| `v1.1.0` | 1010099 |
| `v1.1.1` | 1010199 |

Tag accettati: `vX.Y.Z` e `vX.Y.Z-rc.N`, con `X` da 1 a 999, `Y` e `Z` da 0 a 99, `N` da 1 a 98,
senza zeri iniziali. Con qualunque altro tag la pipeline si ferma prima di pubblicare.

## Pubblicare una pre-release

Una versione da provare prima di darla a tutti si pubblica come una release, con un tag `-rc.N`:

1. **Releases → Draft a new release**, tag `vX.Y.Z-rc.N` (es. `v1.1.0-rc.1`), spunta **Set as a
   pre-release**, **Publish release**.
2. Le stesse approvazioni di una release (**Review deployments**).
3. Correzioni: `v1.1.0-rc.2`, `v1.1.0-rc.3`... La versione definitiva è un tag nuovo, `v1.1.0`, che
   aggiorna anche i telefoni con la pre-release. Togliere la spunta su GitHub non basta: APK e
   immagine resterebbero quelli di prova.

Decide il **tag**, non la spunta: se manca, il primo passo della pipeline la mette (fino ad allora
la pre-release può risultare *Latest* su GitHub; il backend la ignora comunque). Il contrario, un
tag stabile `vX.Y.Z` con la spunta, ferma la pipeline: toglila, poi **Re-run failed jobs**.

| | Che cosa succede con una pre-release |
| :--- | :--- |
| **App** | APK firmato con la stessa chiave; lo riceve solo chi ha attivato le [versioni di prova](../app/index.md#versioni-di-prova). Il banner dell'app non la propone |
| **Backend** | Immagine con il solo tag esatto `X.Y.Z-rc.N`: `X.Y`, `X` e `latest` non cambiano e Watchtower non la installa. Si prova con `BACKEND_IMAGE=...:X.Y.Z-rc.N` su un **server di prova** |
| **Firmware** | Nessuna immagine: i tracker accettano a distanza solo versioni `X.Y.Z`. Si prova compilandolo e installandolo via USB; il tracker passa poi alla versione stabile con l'aggiornamento normale |

!!! warning "Non si torna indietro"
    Le migrazioni del database applicate da una pre-release restano: per tornare alla versione
    precedente serve il [ripristino di un backup](../server/backup.md#ripristino). Sul telefono
    bisogna [disinstallare l'app](../app/index.md#versioni-di-prova).

Il nome del repository non è mai scritto nei file: la pipeline usa `github.repository`, il
backend la variabile `GITHUB_REPO`. Rinominare il repository non richiede modifiche al codice.

## Segreti e variabili

### Ambiente `release`

I segreti della pipeline stanno solo nell'**ambiente** `release`, non fra quelli del
repository: un workflow di un ramo o di una pull request non li vede. Una volta:

1. **Settings → Environments → New environment**, nome `release`.
2. **Required reviewers**: il manutentore (anche solo, senza *Prevent self-review*); ogni
   release aspetta la sua approvazione prima di firmare e pubblicare.
3. **Deployment branches and tags → Selected branches and tags → Add deployment branch or tag
   rule**: tipo *Tag*, regola `v*`.
4. **Environment secrets**: i quattro segreti dell'APK e `FIRMWARE_SIGNING_KEY` (sotto), mai
   fra i segreti del repository (**Settings → Secrets and variables → Actions**), dove li
   vedrebbe qualunque workflow.
5. **Settings → Rules → Rulesets** (consigliato): una regola sui tag `v*` che permette di
   crearli e cancellarli solo al manutentore.

### Firma dell'APK (obbligatori)

Senza questi segreti la pipeline si ferma: un APK firmato con la chiave di debug non potrebbe
essere aggiornato da quelli successivi.

| Segreto | Valore |
| :--- | :--- |
| `ANDROID_KEYSTORE_BASE64` | Il file del keystore (`.jks`) codificato in base64, su una sola riga |
| `ANDROID_KEYSTORE_PASSWORD` | La password del keystore (`-storepass`) |
| `ANDROID_KEY_ALIAS` | L'alias della chiave dentro il keystore (`-alias`) |
| `ANDROID_KEY_PASSWORD` | La password della chiave (`-keypass`; con i keystore PKCS12 è la stessa del keystore) |

Creare il keystore **una sola volta** e conservarlo (con le password) in un gestore di password:
se si perde, l'app installata non si aggiorna più.

Passo per passo:

1. Serve `keytool`, incluso in ogni JDK (es. Temurin 21) e in Android Studio
   (`<Android Studio>/jbr/bin/keytool`).
2. Esegui il comando `keytool -genkeypair` qui sotto. Chiede:
    - la **password del keystore** (almeno 6 caratteri, es. `openssl rand -hex 16`): è
      `ANDROID_KEYSTORE_PASSWORD`;
    - nome, organizzazione, città, paese: finiscono nel certificato, valori qualsiasi;
    - il keystore creato è PKCS12, quindi la **password della chiave** è la stessa del
      keystore: `ANDROID_KEY_PASSWORD` = `ANDROID_KEYSTORE_PASSWORD`.
3. L'alias scelto con `-alias` (qui `car-tracking`) è `ANDROID_KEY_ALIAS`.
4. Codifica il file in base64 su una sola riga: è `ANDROID_KEYSTORE_BASE64`.
5. Su GitHub, **Settings → Environments → release → Add environment secret**, crea i
   quattro segreti con i nomi esatti della tabella.

```sh
# Keystore (validità 30 anni); chiede le password e il nome da mettere nel certificato
keytool -genkeypair -v -keystore car-tracking-release.jks -alias car-tracking \
  -keyalg RSA -keysize 4096 -validity 10950

# Valore di ANDROID_KEYSTORE_BASE64
base64 -w0 car-tracking-release.jks            # Linux
base64 -i car-tracking-release.jks | tr -d '\n' # macOS
[Convert]::ToBase64String([IO.File]::ReadAllBytes("car-tracking-release.jks"))  # PowerShell
```

Se usi già un keystore per compilare l'APK a mano (`android/key.properties`), metti quello:
`storeFile` → `ANDROID_KEYSTORE_BASE64`, `storePassword` → `ANDROID_KEYSTORE_PASSWORD`,
`keyAlias` → `ANDROID_KEY_ALIAS`, `keyPassword` → `ANDROID_KEY_PASSWORD`. Così gli APK
installati finora si aggiornano senza disinstallare.

### Firma del firmware (obbligatorio)

`FIRMWARE_SIGNING_KEY`: la chiave privata ECDSA P-256 (PEM) delle immagini del firmware; la
pubblica è in `firmware/release/signing_key.h`. Senza, o se le due non corrispondono, la
pipeline si ferma. Come crearla: [Firma delle immagini](../firmware/signing.md).

### Immagine su GHCR

Nessun segreto: il firmware usa la libreria LilyGO pubblica fissata per commit, l'immagine del
backend va su GHCR con il `GITHUB_TOKEN` automatico del workflow (permesso `packages: write`).
Il pacchetto prende la visibilità del repository: se è pubblico, l'immagine si scarica senza
credenziali (vedi [Aggiornamenti](../server/updates.md)).

### Backend (non sono segreti di GitHub)

`GITHUB_REPO` va nel `.env` del **server** e il token facoltativo in `secrets/github_token`
([Segreti](../server/install.md#segreti)): il backend legge
le release pubbliche senza token (60 richieste l'ora per IP, ne usa 4 al giorno). Un token
*fine-grained* senza permessi (sola lettura dei repository pubblici) alza il limite; serve con
permesso *Contents: read* solo se il repository è privato.

## GitHub Pages

Una volta: **Settings → Pages → Build and deployment → Source: GitHub Actions**. Il sito è
pubblico anche con GitHub Free se il repository è pubblico (con un repository privato Pages
richiede un piano a pagamento).
