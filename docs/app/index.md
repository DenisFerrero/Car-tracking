# App Android e web

La stessa app Flutter gira su Android (9+) e nel browser, servita dal backend. Al primo avvio
l'app Android chiede l'indirizzo del server (o lo riceve già con `--dart-define=API_URL`).

## Installazione

- **Dalle release**: ogni release su GitHub ha in allegato `car-tracking-<versione>.apk`,
  firmato sempre con la stessa chiave.
- **Store alternativi**: [Obtainium](https://github.com/ImranR98/Obtainium) (si aggiunge l'URL
  del repository) o [Komi Store](https://github.com/komi-store/komi-store) (prima GitHub
  Store); vedi sotto i requisiti.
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
- **Senza rete all'avvio**: l'app mostra *Server non raggiungibile*, riprova da sola (da 5 secondi
  a un minuto) e rientra con la sessione che ha già, senza un nuovo accesso.
- **Notifiche**: arrivano nell'app aperta (sul canale in tempo reale) e restano nell'elenco
  delle notifiche. Con le [notifiche push](../server/push.md) arrivano anche con l'app chiusa
  (Firebase Cloud Messaging, contenuto cifrato per il telefono): si spengono da *Account →
  Notifiche su questo dispositivo*. Nel browser si accendono dallo stesso interruttore (Web
  Push).
- **Blocco dell'app** (facoltativo, *Account → Sicurezza*): all'apertura e dopo 5 minuti in
  background l'app chiede l'impronta (o il volto) oppure il blocco schermo del telefono (PIN,
  sequenza, password). Il controllo lo fa Android: l'app non salva PIN propri. Si attiva solo
  dopo una verifica riuscita, quindi serve un blocco schermo sul telefono; è un'impostazione
  del telefono, non dell'account, e sul web non c'è.

## Aggiornamenti

L'APK allegato alle release (compilato con `--dart-define=APP_VERSION`) viene letto dal
backend insieme al firmware (`GITHUB_REPO`). L'app Android confronta la sua versione con
l'ultima release e mostra un banner con *Scarica* (una volta per versione, *Più tardi* lo
nasconde), mai una [versione di prova](#versioni-di-prova). L'app web è servita dal backend ed è sempre aggiornata con il server.

L'app web include i suoi caratteri (latino, greco e cirillico) e non li chiede a Google: emoji e
altri alfabeti, per esempio in un nome o in una nota, vi appaiono come riquadri; su Android no.

## Store alternativi

Obtainium, Komi Store e simili leggono le release di un repository **pubblico** e propongono
l'APK allegato. Bastano la pipeline di release e:

- tag `vX.Y.Z` con `versionCode` crescente (la pipeline lo ricava dal tag:
  `(MAJOR×10000 + MINOR×100 + PATCH)×100 + 99`, vedi
  [Release e pipeline](../development/releases.md#versioncode));
- una release non *draft* con un solo `.apk` fra gli allegati (i `.bin` del firmware vengono
  ignorati); una *pre-release* la vede solo chi ha attivato le [versioni di
  prova](#versioni-di-prova);
- **sempre la stessa chiave di firma** (segreti `ANDROID_KEYSTORE_*`): con una chiave diversa
  Android rifiuta l'aggiornamento.

Komi Store (prima GitHub Store) trova da solo i repository pubblici con un APK in una release
stabile: non c'è niente da inviare. Descrizione e *topic* del repository aiutano a trovarlo; per
comparire fra le novità servono almeno una stella, un *topic* come `android` o `android-app` e
una release degli ultimi 14 giorni (criteri di dicembre 2026).

### Versioni di prova

Le [pre-release](../development/releases.md#pubblicare-una-pre-release) (`1.1.0-rc.1`) non
arrivano a chi non le chiede:

- **Komi Store**: nella pagina dell'app si sceglie **Pre-release** tra le versioni e si installa;
  **Include betas** propone poi anche gli aggiornamenti di prova. Finché non c'è una release stabile
  con l'APK l'app non esce cercandola per nome: si incolla nella ricerca l'indirizzo del repository.
- **Obtainium**: nelle opzioni dell'app, **Include prereleases**.

Per tornare alle sole versioni stabili si spegne l'opzione: il telefono resta sulla versione di
prova finché non esce quella definitiva, che la sostituisce. Per tornare **subito** alla versione
precedente bisogna **disinstallare l'app** e installarla di nuovo: Android non installa un
`versionCode` più basso. I dati sul server restano; si perdono le impostazioni del telefono e le
posizioni non ancora inviate.

## Aspetto

Tema "strada notturna": barre color petrolio, azioni e indicatori ambra come la segnaletica,
angoli squadrati, carattere [Barlow](https://github.com/jpt/barlow) (SIL Open Font License)
incluso nell'app. La mappa è desaturata con una tinta petrolio, di notte (tema scuro) diventa
scura con le strade chiare; i dispositivi sono rombi del loro colore, come cartelli stradali.
