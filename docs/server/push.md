# Notifiche push

Le notifiche (allarmi dell'antifurto, batteria, aree, soste, nuovi accessi, riepilogo del mese)
restano sempre nell'elenco dell'app. Con le notifiche push arrivano anche **con l'app chiusa**:

- **nel browser** con Web Push, lo standard dei browser (Chrome, Edge, Firefox, Safari): sempre
  disponibile, non serve configurare nulla;
- **sull'app Android** con Firebase Cloud Messaging (FCM) di Google: serve un progetto Firebase
  gratuito, configurato una volta come spiegato sotto.

Su ogni telefono o browser si accendono e si spengono da **Account → Notifiche su questo
dispositivo**: sull'app Android sono accese dal primo accesso (Android 13+ chiede il permesso),
nel browser si accendono con l'interruttore, che fa chiedere il permesso dal browser.

## Cosa vede chi trasporta i messaggi

Il testo della notifica lo scrive il server nella lingua dell'account e lo **cifra per il
singolo dispositivo** prima di consegnarlo:

- **Android**: AES-256-GCM con una chiave generata dall'app all'installazione e conservata
  nell'archivio cifrato del telefono (il server ne tiene una copia per quel dispositivo);
- **browser**: la cifratura di Web Push (RFC 8291) con le chiavi dell'iscrizione del browser.

Google e i servizi push dei browser vedono quindi solo **che** arriva un messaggio a un
dispositivo, quando e quanto è grande, non il contenuto né il dispositivo tracciato. Il server
accetta iscrizioni web solo verso i servizi push dei browser (`fcm.googleapis.com`,
`updates.push.services.mozilla.com`, `push.apple.com`, `notify.windows.com`) e il log della
piattaforma non registra mai gli indirizzi dei dispositivi.

Ogni iscrizione è legata alla sessione: uscendo dall'account, o chiudendo la sessione da
*Account → Sessioni*, il dispositivo non riceve più nulla.

## Configurare Firebase (app Android)

1. Su [console.firebase.google.com](https://console.firebase.google.com) crea un progetto
   (Google Analytics non serve). Il piano gratuito *Spark* basta: FCM non ha costi.
2. *Aggiungi app → Android* con il nome del pacchetto **`com.cartracking.app`** (se compili
   l'app con un altro `applicationId`, mettilo anche in `ANDROID_PACKAGE` nel `.env`). Scarica
   `google-services.json` e copialo in `secrets/google-services.json`. Non serve ricompilare
   l'app: la riceve dal server (`/api/config`), quindi lo stesso APK delle release funziona con
   ogni server.
3. *Impostazioni progetto → Account di servizio → Genera nuova chiave privata*: salva il file
   come `secrets/fcm_service_account.json`. È un **segreto**: permette di mandare notifiche a
   chi usa l'app con quel progetto.
4. Controlla che *Firebase Cloud Messaging API (V1)* sia attiva (*Impostazioni progetto → Cloud
   Messaging*; nei progetti nuovi lo è già).
5. Riavvia il backend (`docker compose up -d backend`): il log di avvio riporta
   `androidPush: true`.

```sh
install -m 644 ~/Scaricati/google-services.json secrets/google-services.json
install -m 644 ~/Scaricati/<progetto>-firebase-adminsdk-*.json secrets/fcm_service_account.json
```

Con i due file vuoti (la configurazione iniziale di [Installazione](install.md#segreti))
l'app Android mostra le notifiche solo quando è aperta, e il browser usa comunque Web Push.

Per cambiare la chiave dell'account di servizio: generane una nuova, sostituisci il file,
riavvia il backend ed elimina la vecchia in *Google Cloud → IAM → Account di servizio*.

## Canali su Android

L'app crea tre canali, regolabili nelle impostazioni di Android (suono, vibrazione, *Non
disturbare*):

| Canale | Notifiche | Priorità |
| :--- | :--- | :--- |
| Allarmi antifurto | movimento, inclinazione, alimentazione staccata | massima, sveglia il telefono |
| Avvisi | batteria, tracker non raggiungibile, aree, soste, nuovo accesso | alta, sveglia il telefono |
| Informazioni | riepilogo del mese, manutenzioni e il resto | normale |

Sulla schermata di blocco il testo resta nascosto finché il telefono non viene sbloccato.
Toccando una notifica l'app apre la pagina collegata (mappa, storico, account...).

## Limiti

- **Telefoni senza Google Play services** (es. GrapheneOS senza Play in sandbox, alcune ROM
  con microG): FCM non funziona e le notifiche arrivano solo con l'app aperta. Nel browser del
  telefono Web Push può funzionare comunque.
- **App chiusa forzatamente** (*Impostazioni → App → Arresto forzato*): Android non le consegna
  più messaggi finché non viene riaperta.
- **Risparmio energetico**: le notifiche *Informazioni* hanno priorità normale e Android può
  ritardarle di qualche minuto; allarmi e avvisi no.
- **Validità**: un messaggio non consegnato entro 24 ore (telefono spento, browser chiuso)
  viene scartato dal servizio push; resta comunque nell'elenco delle notifiche dell'app.
- **iPhone**: non c'è un'app iOS; Safari riceve Web Push solo se l'app web è aggiunta alla
  schermata Home.
