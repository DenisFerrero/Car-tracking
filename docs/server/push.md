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
*Account → Sessioni*, il dispositivo non riceve più nulla. Uscendo senza rete l'app Android butta
subito la chiave dei messaggi: quelli già partiti non si possono più leggere. Spegnere le notifiche di un
dispositivo chiede un [accesso recente](../app/features.md#accesso-recente-e-nuovi-accessi).

## Consegna

Ogni notifica entra in una **coda nel database** insieme alla sua voce nell'elenco, con una riga
per dispositivo, e ne esce quando il servizio push la prende in carico:

- se Google o il servizio del browser rispondono con un errore, o non rispondono, il server
  riprova dopo 3 secondi e poi con attese crescenti, fino a 15 minuti, per 24 ore;
- i dispositivi sono indipendenti: un browser che non risponde non ritarda i telefoni. Verso lo
  stesso dispositivo i messaggi partono in ordine;
- la fine di un allarme dell'auto toglie dalla coda l'inizio che non è ancora riuscito a partire;
- un riavvio del server non perde nulla: anche gli eventi ricevuti dal tracker sono salvati
  insieme al loro punto finché non sono diventati notifiche.

Un evento di un altro giorno (tracker o telefono rimasti senza rete) porta la **data** oltre
all'ora: *ore 16:50 del 23 dicembre*. Gli allarmi vecchi arrivano sempre, mai scartati.

## Configurare Firebase (app Android)

1. Su [console.firebase.google.com](https://console.firebase.google.com) crea un progetto
   (Google Analytics non serve). Il piano gratuito *Spark* basta: FCM non ha costi.
2. *Aggiungi app → Android* con il nome del pacchetto
   **`io.github.denisferrero.cartracking`** (se compili l'app con un altro `applicationId`,
   mettilo anche in `ANDROID_PACKAGE` nel `.env`). Scarica `google-services.json` e copialo in
   `secrets/google-services.json`. Non serve ricompilare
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

Un file rovinato o del progetto sbagliato non ferma il server: il motivo è nel
[log della piattaforma](logs.md) e le notifiche Android restano spente finché non lo correggi.

Per cambiare la chiave dell'account di servizio: generane una nuova, sostituisci il file,
riavvia il backend ed elimina la vecchia in *Google Cloud → IAM → Account di servizio*.

## Canali su Android

L'app crea quattro canali, regolabili nelle impostazioni di Android (suono, vibrazione, *Non
disturbare*):

| Canale | Notifiche | Priorità |
| :--- | :--- | :--- |
| Antifurto dell'auto | allarme dell'antifurto dell'auto collegato al tracker | massima, sveglia il telefono, con la sua sirena |
| Allarmi antifurto | movimento, inclinazione, alimentazione staccata, possibile incidente, auto portata via, tracker muto, allarme a cui il proprietario non risponde | massima, sveglia il telefono |
| Avvisi | batteria, tracker non raggiungibile, aree, soste, nuovo accesso, allarme visto da un'altra persona | alta, sveglia il telefono |
| Informazioni | riepilogo del mese, manutenzioni e il resto | normale |

Sulla schermata di blocco il testo resta nascosto finché il telefono non viene sbloccato.
Toccando una notifica l'app apre la pagina collegata (mappa, storico, account...).

Il [widget](../app/features.md#widget-sulla-schermata-home) riceve invece **push
silenziosi**, senza notifica: l'app comunica al server l'auto del widget del telefono e, quando
l'auto cambia stato (spegnimento, ripartenza, allarmi, urti, sosta; in viaggio al massimo uno
ogni 5 minuti), il server manda solo l'identificativo dell'auto, cifrato come le notifiche;
l'app rilegge lo stato dal server e ridisegna il widget. Solo finché l'utente vede l'auto.

### Allarme dell'antifurto dell'auto

- **Sirena dedicata** (`res/raw/car_alarm.wav`, disegnata da `app/tool/car_alarm_sound.py`):
  dura 2 minuti e suona come una sveglia, quindi anche con il telefono in silenzioso e con il
  *Non disturbare* che lascia passare le sveglie. L'app non offre scelte di suono; dalle
  impostazioni di Android si può comunque cambiare.
- **Proprietario: come una chiamata**. Con il telefono bloccato o lo schermo spento lo schermo
  si accende con la schermata d'allarme sopra il blocco: veicolo e ora, *Ho visto* (risponde
  all'allarme e ferma la sirena su tutti i telefoni), *Segui in tempo reale*
  (risponde, apre la mappa live e attiva il live per 30 minuti; l'app chiede il suo sblocco) e
  *Silenzia* (solo questo telefono: l'allarme aspetta ancora una risposta). La schermata non mostra la posizione, che resta dietro lo sblocco. Con il
  telefono in uso Android mostra invece la notifica in alto; con l'app aperta la schermata
  d'allarme compare subito.
- **Allarme vecchio o già finito**: se sono passati più di 10 minuti, o la fine è già arrivata,
  è una notifica normale del canale *Allarmi antifurto* con la sua ora, senza sirena né chiamata.
- **Chi riceve la condivisione**: solo la notifica con la sirena; la può disattivare dal menu
  del veicolo.
- **Fine**: la notifica di fine allarme sostituisce quella d'allarme e ferma la sirena su tutti
  i telefoni; la schermata d'allarme si chiude anche da sola dopo 2 minuti. Riaprendo l'app dalle
  app recenti non torna sopra il blocco.
- **Schermo intero**: da Android 14 il sistema può togliere il permesso; in quel caso l'allarme
  arriva solo come notifica. *Impostazioni del veicolo → Antifurto dell'auto → Allarme a tutto
  schermo* porta all'impostazione.
- Nel **browser** la notifica resta finché non viene toccata, senza sirena propria: i browser
  non lo permettono.

### Allarmi che aspettano una risposta

Le notifiche degli [allarmi senza risposta](../app/features.md#se-nessuno-risponde-a-un-allarme)
hanno il pulsante **Ho visto**, che funziona anche con l'app chiusa. Se la risposta non arriva al
server (telefono senza rete) una notifica lo dice, perché l'allarme continua. Quando qualcuno
risponde, il server manda un push silenzioso che toglie le notifiche di quell'allarme dagli altri
telefoni. Nel browser la notifica apre la mappa live, con lo stesso pulsante nel banner. Le app più
vecchie del server non conoscono questo push e possono mostrare una notifica vuota: vanno
aggiornate.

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
