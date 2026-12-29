# Sicurezza

- **Chiave per dispositivo**: `HMAC-SHA256(crypto_master_key, IMEI)`. La chiave
  estratta da un tracker non permette di falsificare i dati degli altri.
- **TLS** fino al proxy (`wss://`, certificato verificato), oltre alla cifratura
  end-to-end dei frame.
- **Nonce unici**: contatore persistente + timestamp + direzione (uplink/downlink).
  Il contatore downlink è unico per ACK, conferme della telemetria e comandi; il tracker scarta
  i comandi con contatore non crescente e prende l'ora all'indietro solo dalle risposte che
  riportano il contatore di un suo frame della connessione in corso.
- **Nessun fallback in chiaro**: i frame non autenticati sono scartati.
- **Firmware firmato**: la pipeline delle release firma ogni immagine (ECDSA P-256 su
  variante, versione e SHA-256, file `firmware-<variante>.bin.sig`); il server la conserva e la
  manda nell'offerta `FW_OFFER_SIGNED`. I tracker compilati con la chiave pubblica installano
  solo immagini con una firma valida per la loro variante, e solo versioni più nuove della
  loro: chi controlla il server o il database non può far girare un firmware suo, né riportare
  il tracker a una vecchia release o installargli l'immagine di un'altra scheda
  ([Firmware firmato](../firmware/signing.md#niente-ritorno-a-versioni-vecchie)). Cifratura della flash e Secure Boot dell'ESP32
  (contro chi ha il tracker in mano) sono descritti ma non attivi:
  [Cifratura della flash](../firmware/flash-encryption.md).
- **Replay**: un frame ripetuto produce gli stessi punti, ignorati dalla chiave
  primaria `(device_id, time)`. Lo stesso per i punti che il tracker rimanda quando una
  conferma si perde: sono confermati di nuovo, senza contare come tentativi falliti.
- **Gateway dei tracker**: nessuna password, la credenziale è la chiave: il primo frame
  deve essere un HELLO autenticato con la chiave del suo IMEI, altrimenti la connessione
  è chiusa e il tentativo contato. Poi sono accettati solo TELEMETRY, COMMAND_RESULT e
  UPDATE_CHECK con l'id del dispositivo autenticato (un altro tipo di frame chiude la connessione); frame
  massimo 1 KB, coda limitata con contropressione (oltre 32 frame o 32 KB in attesa il server
  smette di leggere finché la coda si svuota), una sola connessione per tracker (la nuova
  sostituisce la vecchia). I frame ricevuti su una connessione autenticata sono salvati anche se
  la connessione si chiude prima del loro turno (il tracker chiude subito dopo l'ultimo lotto a
  motore spento; all'arresto il server li aspetta fino a 5 s); dopo la chiusura nessun HELLO è
  elaborato e nulla è inviato al tracker. La conferma (`TELEMETRY_ACK`) parte solo dopo la
  scrittura nel database: fino ad allora il tracker tiene i punti; un frame che non si riesce a
  salvare ferma le conferme e chiude la connessione.
- **Web e app**: accesso con [Authelia](../server/access.md) (OpenID Connect, codice con
  PKCE, client confidenziale, id_token verificato con firma, `iss`, `aud`, `nonce`), password
  e secondo fattore obbligatorio (passkey o TOTP) gestiti da Authelia e lldap; gruppi letti a
  ogni accesso, nuovo accesso ogni `OIDC_REAUTH_DAYS` giorni, blocco immediato
  dall'amministrazione. L'app riceve solo un codice monouso di 2 minuti legato al suo
  verificatore (un'altra app che intercetta `cartracking://auth` non lo può usare). **Limite noto**:
  un'app malevola installata sul telefono può registrare lo stesso indirizzo `cartracking://` e
  far partire lei un accesso, imitando l'app. Per escluderlo servirebbe un dominio fisso,
  verificato da Android, mentre lo stesso APK funziona con qualunque server: installa solo app di
  cui ti fidi e, se appare una richiesta di accesso che non hai avviato, chiudila. Sessioni opache (solo l'hash nel database): cookie `HttpOnly`/`Secure`/`SameSite=Strict`
  con controllo dell'Origin nel browser, token bearer nell'app. CSP restrittiva,
  HSTS. Ogni API controlla l'accesso al singolo dispositivo (404 per quelli altrui) e
  il realtime arriva solo agli utenti del dispositivo. Sessione, ruolo di amministratore (ogni
  route sotto `/api/admin`, in qualunque file sia dichiarata) e rate limit sono decisi sulla
  route trovata dal router, mai sull'indirizzo grezzo della richiesta: il router decodifica il
  percorso, quindi `/%61pi/admin/...` arriva alla route di `/api/admin/...` con tutti i suoi
  controlli.
- **Azioni delicate**: pausa dell'antifurto, contatto o ripetizione degli allarmi tolti, luoghi senza
  rete, allarmi e avvisi spenti o resi meno severi, aree
  con notifica eliminate, spostate o silenziate, rimozione di un veicolo o del suo tracker,
  condivisioni (nuove, cambiate, tolte o a cui si rinuncia, anche togliendo un amico), link pubblici, chiusura di altre sessioni,
  spostamento del tracker, installazione di un firmware, notifiche push spente ed eliminazione
  dell'account (dall'amministrazione anche blocco o eliminazione di un utente ed eliminazione di
  un firmware)
  chiedono un'autenticazione ad Authelia degli ultimi 15 minuti (`step_up_required`): l'app fa
  ripetere l'accesso, con il secondo fattore. Conta il momento dell'autenticazione vera
  (`auth_time` dell'id_token), non quello della sessione: un accesso silenzioso, con Authelia
  che ricorda ancora l'utente, non vale come recente. Una sessione rubata (telefono lasciato
  sbloccato, token copiato) non spegne la protezione dell'auto, non chiude la sessione del
  proprietario (e con lei gli allarmi sul suo telefono) né dà la posizione ad altri. Sul telefono
  l'app può anche chiedere impronta o PIN all'apertura. Fa eccezione il **rinnovo**
  dell'iscrizione alle notifiche, che l'app fa da sola quando Google cambia l'indirizzo del
  telefono: resta libero, ma con un accesso non recente il vecchio indirizzo riceve l'avviso
  *Notifiche spostate su un altro dispositivo*.
- **Allarmi senza risposta**: il contatto di riserva si sceglie solo tra chi vede già l'auto e smette
  di esserlo con la condivisione. *Ho visto* lo possono premere solo il proprietario e il contatto
  già avvisato, senza accesso recente perché è urgente: una sessione rubata può quindi chiudere un
  allarme, ma non impedirne la prima notifica, e chi era stato avvisato viene a sapere chi ha
  risposto.
- **Auto rubata**: segnalare il furto non chiede un accesso recente, chiuderlo, anticipare l'inizio del
  percorso e creare il link sì: chi ha in mano il telefono del proprietario non può far smettere il tracker.
  Finché il furto è aperto il tracker non si sposta né si rimuove e la pausa dell'antifurto è rifiutata,
  anche dal firmware. Il link per le forze dell'ordine vale al massimo 72 ore, mostra targa e percorso solo
  dall'inizio indicato, mai IMEI o telaio, e finisce con il furto. Il rapporto è un file senza script né
  risorse esterne: aprirlo non avvisa nessuno.
- **Fine di una sessione**: logout, chiusura da **Account → Sessioni**, chiusura delle altre
  sessioni e blocco chiudono subito anche il suo canale realtime; scadenza e mancato accesso
  per `OIDC_REAUTH_DAYS` giorni (utente tolto dal gruppo in lldap) lo chiudono entro 30
  secondi. Le notifiche push vanno solo ai dispositivi di sessioni ancora valide.
- **Nuovo accesso**: ogni accesso mentre l'utente ha altre sessioni aperte gli manda una
  notifica (browser e sistema, web o app): un accesso che non è suo si vede subito e si chiude
  da **Account → Sessioni**.
- **Notifiche push**: il testo è cifrato dal server per il singolo telefono (AES-256-GCM, chiave
  generata dall'app) o browser (Web Push, RFC 8291): Google e i servizi push dei browser vedono
  solo che arriva un messaggio. Iscrizioni web accettate solo verso i servizi push noti,
  legate alla sessione (si chiudono con lei), indirizzi mai nei log. Vedi
  [Notifiche push](../server/push.md).
- **Documenti dei veicoli**: ogni file è cifrato con una chiave sua (AES-256-GCM), salvata nel database
  a sua volta cifrata con una chiave derivata da `crypto_master_key`: la sola cartella, o il solo
  database, non bastano a leggerli. Eliminare un documento elimina la sua chiave. Il tipo si riconosce
  dal contenuto (JPEG, PNG, WebP, PDF), mai dal nome; il file esce solo come download, senza cache
  (`no-store`, `nosniff`, CSP `sandbox`) e solo per il proprietario, gli altri ricevono 404.
- **Link temporanei alla posizione**: token di 32 byte casuali, nel database solo l'hash;
  durata 1-24 ore, al massimo 5 attivi per dispositivo, revocabili. La pagina pubblica legge
  solo nome, colore, tipo e ultima posizione (niente storico, IMEI o account) con un rate
  limit dedicato; link scaduti, revocati, inesistenti o di un utente bloccato rispondono tutti 404.
- **Telefoni**: le posizioni si caricano con un token valido solo per quel telefono,
  rinnovato a ogni avvio della condivisione, annullato quando si chiude la sessione che l'ha
  chiesto o si blocca l'utente e conservato nello storage cifrato del sistema
  (come la sessione); l'app è esclusa dai backup di Android e dal trasferimento a un nuovo
  telefono, coda delle posizioni compresa. Un punto può indicare solo un veicolo del
  proprietario del telefono, gli altri vengono scartati.
- **Server senza cifratura**: se l'indirizzo scritto nell'app Android comincia per `http://`, l'app
  avvisa che accesso e posizioni viaggerebbero in chiaro e chiede conferma.
- **Trasporto**: REST su HTTPS (HTTP/2 tramite Traefik, compressione) per le richieste e
  un solo WebSocket (`/api/live`) per il realtime: posizioni, stato, comandi, notifiche,
  condivisioni concesse o revocate. Meno latenza e meno overhead del polling, e niente
  protocolli aggiuntivi da proteggere.
- **Validazione**: ogni chiamata (body, query, parametri e messaggi WebSocket) è
  validata con schemi zod *strict*: campi sconosciuti, tipi errati e valori fuori
  intervallo sono rifiutati con 400 prima di raggiungere la logica.
- **Log**: token e cookie non finiscono mai nei log; il [log della piattaforma](../server/logs.md)
  (errori e lentezze, 30 giorni, solo amministratori) non contiene corpi, query string, IP,
  email né utenti, e le richieste compaiono solo come schema del percorso.
- **Rate limit e DoS**: limite globale per IP (`RATE_LIMIT`, 300/min) sulle richieste
  all'API, applicato **prima** dell'autenticazione, così anche le richieste anonime e i token
  falsi lo consumano (i file della web app, che non toccano il database, non contano);
  limiti stretti su accesso e codici amico (`AUTH_RATE_LIMIT`; i codici hanno 50 bit
  casuali); Authelia ha i suoi limiti sui tentativi falliti.
  Body massimo 64 KB, timeout di richiesta e connessione, limite di connessioni realtime
  per utente, rifiuto di `__proto__`/`constructor` nel JSON. Davanti, Traefik limita
  richieste al secondo e richieste contemporanee per IP (40; non i tasselli della mappa, chiesti
  a decine insieme, né i WebSocket di `/api/live`, che restano aperti), e a parte le connessioni a
  `/tracker` (10/min per IP); il gateway accetta 30 connessioni al minuto per IP e banna
  per 30 minuti chi manda 10 HELLO non validi. Nei limiti del backend un indirizzo IPv6 conta
  per il suo /64 (il blocco di un abbonato). Le connessioni che aspettano l'HELLO hanno posti
  propri (200 in tutto, 10 per indirizzo, al più 10 secondi ciascuna): non tolgono posto ai
  1000 tracker autenticati, e un tracker oltre il limite è respinto con 1013 (riprova più
  tardi) senza contare come tentativo fallito. Messaggi WebSocket di al più 8 KB; su
  `/tracker` uno oltre 2 KB chiude la connessione (i frame del firmware arrivano a 480 byte).
- **Segreti e container**: chiave principale, password del database e token in file montati in
  sola lettura, mai nel `.env` né nelle variabili d'ambiente (che i container con accesso all'API
  di Docker possono leggere) ([Segreti](../server/install.md#segreti)). Il backend gira come
  utente non root, senza capacità di Linux, senza privilegi da acquisire e con il file system in
  sola lettura.
- **Privacy verso terzi**: i tasselli della mappa passano dalla cache del server (il fornitore
  non vede indirizzi né zone guardate dagli utenti; quelli mancanti si scaricano solo per una
  sessione o un link pubblico valido, con un tetto al minuto per tutto il server e uno di 5000 al giorno per indirizzo, 429 oltre; i tasselli già in cache si servono sempre) e la posizione dalle celle si cerca in una
  copia di OpenCelliD sul server. L'app web non chiede nulla a Google: i caratteri sono nell'app; solo le celle che non conosce vanno, se configurata, a un'API
  esterna ([Mappe](../server/install.md#mappe), [Posizione dalla cella](../server/opencellid.md)).
- **Database**: il backend con un account dedicato, proprietario del solo database
  dell'applicazione, non superutente e unico a poterlo aprire (anche sul database condiviso di
  homelab-edge); il superutente di homelab-edge serve solo a crearlo, a fare i backup e a
  ripristinarli ([Database](../server/install.md#database), [Backup](../server/backup.md)).
  Hypertable TimescaleDB compresse dopo 7 giorni, retention
  `RETENTION_DAYS` (`PHONE_RETENTION_DAYS` per le posizioni personali dei telefoni). Le hypertable (`positions`, `traffic`) non hanno chiave esterna verso
  `devices`: la creazione di un nuovo chunk aggiungerebbe il trigger della chiave
  bloccando `devices` e andrebbe in deadlock con l'invio dei comandi. La pulizia dei dati
  alla rimozione di un dispositivo è fatta dal backend.
- **Dipendenze**: versioni esatte pubblicate da almeno 14 giorni, anche le transitive
  (`overrides` in `backend/package.json`, `dependency_overrides` in `app/pubspec.yaml`),
  senza vulnerabilità note (`npm audit` di ogni gravità nella CI, salvo eccezioni datate in
  attesa dei 14 giorni di una correzione; OSV). Il `.dockerignore` tiene fuori dal
  contesto di build segreti, `.env` e dati del database.
