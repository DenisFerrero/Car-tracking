# App Android e web

La stessa app Flutter gira su Android (9+) e nel browser, servita dal backend. Al primo avvio
l'app Android chiede l'indirizzo del server (o lo riceve già con `--dart-define=API_URL`).

## Installazione

- **Dalle release**: ogni release su GitHub ha in allegato `car-tracking-<versione>.apk`,
  firmato sempre con la stessa chiave.
- **Store alternativi**: [Obtainium](https://github.com/ImranR98/Obtainium) (si aggiunge l'URL
  del repository) o GitHub Store; vedi sotto i requisiti.
- **Compilata in proprio**:

```sh
cd app
flutter build apk --release --dart-define=API_URL=https://tracking.mydomain.com   # opzionale
```

Requisiti e note:

- **Android 9+** (minSdk 28).
- **Firma**: crea un keystore e `android/key.properties` (`storeFile`, `storePassword`,
  `keyAlias`, `keyPassword`; escluso da git). Senza, la release è firmata con la chiave di
  debug.
- **Accesso**: *Accedi* apre la pagina di [Authelia](../server/access.md) in una Custom Tab
  del browser del telefono (password salvate e passkey funzionano lì), che torna all'app con
  `cartracking://auth`. Serve un browser con le Custom Tab (Chrome, Firefox, Edge...).
- **Digital Asset Links** (facoltativo): con `ANDROID_CERT_SHA256` (impronta SHA-256 del
  certificato di firma, `keytool -list -v -keystore <keystore>`) il backend pubblica
  `/.well-known/assetlinks.json` per l'app `ANDROID_PACKAGE`.
- **Notifiche push**, opzionali: crea un progetto Firebase con un'app Android
  `com.cartracking.app`, salva il service account in `secrets/fcm.json`, imposta
  `FCM_SERVICE_ACCOUNT_FILE=/run/secrets/fcm.json` e compila l'app con
  `--dart-define=FIREBASE_API_KEY=...`, `FIREBASE_APP_ID`, `FIREBASE_SENDER_ID`,
  `FIREBASE_PROJECT_ID` (non serve `google-services.json`). Senza Firebase le notifiche
  arrivano solo con l'app aperta.

## Aggiornamenti

L'APK allegato alle release (compilato con `--dart-define=APP_VERSION`) viene letto dal
backend insieme al firmware (`GITHUB_REPO`). L'app Android confronta la sua versione con
l'ultima release e mostra un banner con *Scarica* (una volta per versione, *Più tardi* lo
nasconde). L'app web è servita dal backend ed è sempre aggiornata con il server.

## Store alternativi

Obtainium, GitHub Store e simili leggono le release di un repository **pubblico** e propongono
l'APK allegato. Bastano la pipeline di release e:

- tag `vX.Y.Z` con `versionCode` crescente (la pipeline lo ricava dal tag:
  `MAJOR×10000 + MINOR×100 + PATCH`);
- una release non *draft* e non *pre-release* con un solo `.apk` fra gli allegati (i `.bin`
  del firmware vengono ignorati);
- **sempre la stessa chiave di firma** (segreti `ANDROID_KEYSTORE_*`): con una chiave diversa
  Android rifiuta l'aggiornamento.

GitHub Store elenca da solo i repository pubblici con un APK nell'ultima release: descrizione
e *topic* del repository aiutano a trovarlo.

## Aspetto

Tema "strada notturna": barre color petrolio, azioni e indicatori ambra come la segnaletica,
angoli squadrati, carattere [Barlow](https://github.com/jpt/barlow) (SIL Open Font License)
incluso nell'app. La mappa è desaturata con una tinta petrolio, di notte (tema scuro) diventa
scura con le strade chiare; i dispositivi sono rombi del loro colore, come cartelli stradali.
