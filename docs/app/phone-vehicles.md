# Telefono e veicoli senza tracker

## Il telefono come localizzatore

*Dispositivi → Aggiungi → Questo telefono*: senza hardware, il telefono condivide la propria
posizione e diventa un dispositivo come gli altri (condivisione con gli amici, aree di arrivo,
storico). Solo nell'app Android (il browser non può inviare la posizione in background).

- Servizio in primo piano con notifica fissa, in un isolate separato: continua con l'app
  chiusa e, con la posizione consentita «Sempre», riparte dopo un riavvio.
- Un punto ogni 15 s o 20 m; da fermo l'ultima posizione ogni 5 minuti; livello della batteria
  del telefono visibile agli amici; *Pausa 1 ora* dall'app o dalla notifica, che continua anche
  se il telefono o il servizio si riavvia.
- Si ferma con l'uscita dall'account, quando la sessione è scaduta o chiusa altrove (all'apertura
  dell'app) e cambiando server; riparte con l'accesso. Senza rete invece continua: i punti
  aspettano in coda.
- Invio con un **token di caricamento** del telefono, non con la sessione: vale solo per le
  posizioni di quel telefono, cambia a ogni avvio della condivisione, finisce con la
  sessione che l'ha chiesto quando la chiudi e sta nello storage
  cifrato del sistema; né il token né la coda finiscono nei backup di Android. I punti senza
  rete restano in coda (fino a 2000, anche in un file dell'app: non si perdono se il telefono si
  riavvia, l'app si aggiorna o il sistema chiude il servizio) e partono a lotti; un invio senza
  risposta si abbandona dopo 30 secondi e la coda si ritenta da sola, con attese crescenti fino
  a 5 minuti. Solo un lotto che il server giudica non valido si scarta; con qualsiasi altro
  errore resta in coda. Fermare la condivisione cancella la coda non inviata.
- Valori fuori scala (in aereo il GPS segna anche 900 km/h e 11.000 m): la velocità si ferma a
  400 km/h e l'altitudine diventa sconosciuta; un punto con coordinate impossibili si scarta da
  solo, il resto del lotto arriva comunque.
- Le posizioni personali si conservano `PHONE_RETENTION_DAYS` giorni.

## Condividere come persona o dal veicolo

Nella schermata *Questo telefono* la sezione **Condividi come** propone:

- **Me stesso**: la posizione della persona, vista dagli amici.
- **Uno dei tuoi veicoli**: le posizioni diventano quelle dell'auto. La posizione personale
  resta ferma all'ultimo punto, l'auto registra il viaggio.

La scelta si cambia in qualsiasi momento, anche durante la condivisione, e resta per le volte
successive. I punti in coda senza rete mantengono la scelta fatta quando sono stati presi.
*Aggiungi veicolo* crea un veicolo e lo sceglie subito.

### Riconoscere l'auto dal Bluetooth

Sotto le scelte, **Riconosci l'auto dal Bluetooth** collega il Bluetooth di un'auto a un
veicolo: *Collega il Bluetooth di un'auto* mostra i dispositivi già associati al telefono (le
autoradio per prime), poi chiede il veicolo se ce n'è più di uno. Mentre il telefono è collegato
a quel Bluetooth le posizioni vanno a quel veicolo, senza toccare niente; scollegato tornano
alla scelta sopra. Una pausa finisce quando l'auto viene riconosciuta.

- Una riga per ogni auto: con più auto, ognuna porta i viaggi al suo veicolo. Un Bluetooth
  collegato di nuovo a un altro veicolo sostituisce il collegamento di prima; *Scollega* lo
  toglie. Eliminare il veicolo toglie anche i suoi collegamenti.
- Vale prima di Android Auto: con il Bluetooth di un'auto collegata, la scelta di Android Auto
  non conta.
- Funziona anche senza Android Auto e con l'app chiusa (il servizio in background si accorge
  del collegamento), mentre il telefono condivide.
- Su Android 12 e successivi chiede il permesso **Dispositivi nelle vicinanze**. Gli indirizzi
  Bluetooth restano sul telefono: non vanno al server.
- L'auto va prima associata nelle impostazioni Bluetooth del telefono; contano i dispositivi
  collegati (vivavoce o audio), un auricolare collegato insieme non dà fastidio.
- **Auto con il tracker o di un amico**: il Bluetooth (e Android Auto) si collega anche a un
  tracker o a un veicolo condiviso con te. In quell'auto il telefono non invia posizioni (il
  tracker ha le sue, un veicolo condiviso si vede soltanto): dice solo al server che sei alla
  guida, e i viaggi di quel periodo hanno te come
  [conducente](features.md#chi-guidava). Anche nei tuoi veicoli il telefono ti segna come
  conducente.

### Con Android Auto

Sotto il Bluetooth, **Con Android Auto** indica un veicolo per l'auto: mentre il telefono è
collegato ad Android Auto (con il cavo o senza fili) le posizioni vanno a quel veicolo, senza
toccare niente; scollegato tornano alla scelta sopra. Una pausa finisce quando Android Auto si
collega: in auto le posizioni sono dell'auto. *Nessun cambio* lo disattiva.

- Funziona mentre il telefono condivide, anche con l'app chiusa: è il servizio in background
  ad accorgersi del collegamento.
- L'app non mostra niente sullo schermo dell'auto e non serve Google Play: legge da Android
  Auto solo se è collegato (la stessa informazione di `CarConnection` della libreria Android
  for Cars), sul telefono con Android Auto installato.
- Con più auto, il veicolo scelto qui riceve i viaggi di tutte quelle con Android Auto: per
  distinguerle si collega il Bluetooth di ognuna, che ha la precedenza.

### Condividere solo in auto

**Condividi solo in auto** (sotto Android Auto, quando c'è un Bluetooth collegato o un veicolo
per Android Auto): fuori dall'auto il telefono non invia posizioni e il **GPS resta spento**;
quando riconosce l'auto riprende da solo e le posizioni vanno al suo veicolo, scendendo si
ferma di nuovo. Si avvia la condivisione una volta: poi non serve più toccare niente.

- La condivisione resta attiva con la sua notifica fissa (*In attesa dell'auto: GPS spento*):
  è il servizio in background che si accorge del Bluetooth e di Android Auto, anche con l'app
  chiusa e dopo un riavvio. Android non lascia avviare in modo affidabile la localizzazione da
  un'app chiusa, per questo il servizio resta acceso, senza GPS.
- Nel frattempo gli amici non vedono la posizione della persona: dopo l'ultimo punto il
  telefono risulta fermo, poi non raggiungibile.
- Si spegne da solo se non c'è più niente per riconoscere l'auto (nessun Bluetooth collegato e
  nessun veicolo per Android Auto).

### Quando scendi dall'auto

Quando il telefono resta scollegato per più di 2 minuti dall'auto che aveva riconosciuto
(Bluetooth o Android Auto), l'app lo dice al server insieme agli ultimi punti; se nelle
*Impostazioni* del veicolo è attivo **Proponi la sosta quando scendi**, arriva la notifica che
propone la [sosta](features.md#sosta) nel punto dove l'auto è stata vista per ultima. Una
breve caduta del Bluetooth (un semaforo, il motore spento e riacceso al distributore) non
conta; come per i tracker, al massimo una proposta ogni 10 minuti e nessuna se la sosta è già
in corso.

## Veicoli senza tracker

*Dispositivi → Aggiungi → Veicolo senza tracker* (anche dal browser): nome, modello,
carburante e colore. Un veicolo è un dispositivo dell'utente alimentato dal telefono del
proprietario quando condivide da lì.

| Funzione | Veicolo dal telefono | Tracker |
| :--- | :---: | :---: |
| Posizione in tempo reale, storico, viaggi, esportazione | ✓ (solo mentre il telefono è a bordo e condivide dal veicolo) | ✓ sempre |
| Costi dei viaggi con carburante, prezzo medio nazionale | ✓ | ✓ |
| Registro viaggi lavoro / personali | ✓ | ✓ |
| Contachilometri e scadenze (tagliando, revisione, bollo...) | ✓ | ✓ |
| Statistiche nel tempo (km, ore, viaggi) | ✓ | ✓ |
| Aree di arrivo, sosta prolungata, condivisione con gli amici | ✓ | ✓ |
| «Raggiungi a piedi» fino all'auto parcheggiata | ✓ (ultima posizione registrata) | ✓ |
| Antifurto, allarmi di movimento e sollevamento, alimentazione staccata | ✗ (il telefono non resta in auto) | ✓ |
| Comandi (Live, Localizza, Pausa antifurto) | ✗ | ✓ |
| Segnale, satelliti, tensione della batteria, copertura, dati SIM | ✗ | ✓ |
| Aggiornamenti del firmware | ✗ | ✓ |

- Un veicolo non è mai «non raggiungibile»: senza telefono a bordo è semplicemente fermo.
- I viaggi si dividono come per i telefoni: una sosta oltre 5 minuti chiude il viaggio.
- Solo il proprietario del veicolo e del telefono può condividere dal veicolo; al massimo 10
  veicoli per utente.
- Le posizioni del veicolo si conservano `RETENTION_DAYS` giorni come quelle dei tracker:
  sono dati dell'auto, non della persona.
- Eliminare il veicolo cancella storico, costi, scadenze, aree e condivisioni.
- Un veicolo può ricevere un tracker in seguito: nell'abbinamento si sceglie il veicolo e i
  suoi dati restano. Allo stesso modo un tracker si sposta su un altro veicolo e quello di
  prima resta, eventualmente archiviato ([Nuovo tracker](../devices/new-device.md#spostare-il-tracker-su-un-altro-veicolo)).

!!! tip "Più persone sulla stessa auto"
    Il veicolo può essere condiviso in sola visione, ma solo il proprietario può alimentarlo
    dal proprio telefono. Per un'auto di famiglia guidata da più persone conviene un tracker.
