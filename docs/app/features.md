# Funzioni

## Mappa

Tutti i dispositivi visibili (propri e condivisi) con l'ultima posizione, aggiornata in tempo
reale. Filtri: miei / condivisi con me, proprietario, in movimento / fermi / non raggiungibili
(tracker silenzioso oltre `OFFLINE_AFTER_HOURS`, telefono che ha smesso di condividere),
veicoli / telefoni, ricerca per nome; contatore dei dispositivi mostrati e pulsante per
inquadrare quelli filtrati. I dispositivi vicini si raggruppano con il numero: il tocco
ingrandisce, oppure elenca quelli nello stesso punto.

## Schede di un dispositivo

- **Live**: posizione in tempo reale (per il proprietario di un tracker attiva la modalità
  live per 10 minuti, rinnovata finché la schermata è aperta), scia delle ultime 2 ore,
  segnale, satelliti, batteria, temperatura; comandi *Live 30 min*, *Localizza*, *Pausa
  antifurto* (solo tracker). **Raggiungi a piedi** apre l'app di mappe del telefono (link `geo:`,
  per esempio OsmAnd o Organic Maps, che calcola il percorso) sulla posizione dell'auto o
  dell'amico; sul web, o se nessuna app apre il link, le indicazioni a piedi di OpenStreetMap
  nel browser. Nessun servizio di Google.
- **Storico**: percorso del periodo colorato per velocità, **segnale LTE** o **satelliti**,
  interruzioni tratteggiate, eventi, cursore per ripercorrere i punti.
- **Analisi**: km, tempo di guida, viaggi; per i tracker anche velocità, segnale, satelliti,
  altitudine, tensione della batteria dell'auto, temperatura e pressione, qualità del fix,
  **mappa di copertura** e **dati SIM** con proiezione a fine mese. Ogni viaggio si apre sulla
  mappa; **esportazione** in GPX o CSV.
- **Aree**: aree di arrivo dell'utente su mappa ed elenco.
- **Impostazioni** (proprietario): nome, colore, notifiche per tipo, condivisione,
  aggiornamento del firmware, rimozione.

Un dispositivo condiviso mostra solo **Live** e **Aree**, più *Rinuncia alla condivisione*.

## Antifurto dell'auto

Con l'uscita dell'antifurto dell'auto collegata al tracker (vedi la
[scheda di alimentazione](../devices/carrier-board.md#8-ingresso-dellantifurto-dellauto-opzionale)):

- **Mai in pausa**: la *Pausa antifurto* ferma solo gli allarmi del tracker (movimento,
  inclinazione, alimentazione), e il suo menu lo ricorda.
- **Notifica**: il proprietario la riceve sempre, non si può disattivare (nelle impostazioni
  compare bloccata); sul telefono Android arriva come una chiamata, con una sirena dedicata
  (vedi [Notifiche push](../server/push.md#allarme-dellantifurto-dellauto)). Chi riceve la
  condivisione la riceve con la sirena e la può disattivare dal menu del veicolo (serve un
  accesso recente). Una notifica anche alla fine dell'allarme.
- **Allarme in corso**: banner rosso nel tab Live (per il proprietario con *Segui in tempo
  reale*), il veicolo in cima all'elenco dei dispositivi e un anello rosso lampeggiante sul
  suo segnaposto nella mappa.
- **Impostazioni** del veicolo, sezione *Antifurto dell'auto*: allarmi degli ultimi 30 giorni,
  l'ultimo, e su Android il permesso per l'allarme a tutto schermo.
- **Storico e dashboard**: i punti d'allarme hanno l'icona della sirena; la metrica *Allarmi
  dell'antifurto dell'auto* conta gli allarmi di ogni giorno.

## Se nessuno risponde a un allarme

Antifurto dell'auto, urto, sollevamento, alimentazione staccata e tracker muto aspettano una
risposta: **Ho visto**, nella notifica Android, nella schermata d'allarme o nel banner rosso del
tab Live. Anche mettere in pausa l'antifurto vale come risposta.

- **Dopo 3 minuti** senza risposta la notifica arriva di nuovo.
- **Dopo 6 minuti** viene avvisato il **contatto** scelto dal proprietario tra chi vede già
  l'auto: riceve l'allarme e può rispondere al suo posto. Finita la condivisione, non è più il
  contatto.
- Dopo la risposta le notifiche spariscono dagli altri telefoni del proprietario e la sirena si
  ferma; se il contatto era già stato avvisato, sa chi ha visto l'allarme (e viceversa).
- Gli allarmi vicini nel tempo sono un caso solo, con una sola risposta.
- **Impostazioni** del veicolo, sezione *Se non rispondi a un allarme*: ripetizione, contatto e
  se aspettare una risposta anche per il solo movimento (spento all'inizio). Togliere il contatto
  o la ripetizione chiede un accesso recente; *Ho visto* no, perché è urgente.

## Tracker muto

Un disturbatore di segnale o un tracker strappato si riconoscono dal silenzio. L'avviso parte se
il tracker non risponde da:

- **15 minuti durante un viaggio** (`SILENCE_TRIP_MINUTES`);
- **10 minuti dopo un allarme**, se la connessione è caduta all'improvviso
  (`SILENCE_ALARM_MINUTES`).

Garage e gallerie danno lo stesso silenzio. Quando il tracker torna e i punti in coda mostrano un
viaggio normale, il posto (300 m attorno) viene ricordato e lì i viaggi non danno più l'avviso;
**Qui è normale**, nel banner, fa lo stesso subito. I posti si vedono e si eliminano nelle
impostazioni del veicolo. Un silenzio dopo un allarme avvisa sempre, ovunque. L'avviso di tracker
non raggiungibile dopo `OFFLINE_AFTER_HOURS` resta.

## Auto portata via

Un'auto caricata su un carro attrezzi o su una bisarca si muove a motore spento. Se dopo un allarme
si trova a più di 500 m da dove era parcheggiata, arriva la notifica **Auto portata via**, una volta
sola per parcheggio, e aspetta una risposta come gli altri allarmi. Il tracker continua a seguirla
oltre i 15 minuti dell'allarme, con una posizione ogni 30 secondi: smette quando è ferma da 10 minuti,
o dopo 6 ore. Con l'antifurto in pausa non succede: il meccanico può spostarla.

## Auto rubata

Dal tab Live del veicolo, l'icona della polizia in alto apre la pagina **Auto rubata** (solo il
proprietario). *Segnala il furto* chiede una conferma e poi:

- il tracker manda la posizione almeno ogni 15 secondi in movimento e **ogni 15 minuti da fermo**
  (30 con la sola batteria di riserva), e ignora la pausa dell'antifurto;
- la pagina mostra il percorso, l'ultima posizione e lo stato: *in attesa del tracker* finché non
  risponde, poi attivo. **Se il tracker dorme comincia al prossimo risveglio**, entro 4 ore se c'è
  rete;
- **Crea il link** dà alle forze dell'ordine una pagina senza account con targa, posizione e percorso
  dall'inizio del furto, valida fino a 72 ore. Smette di funzionare quando ritrovi l'auto;
- **Scarica il rapporto da stampare** dà una pagina con targa, telaio, IMEI, orari, percorso e ultime
  posizioni con l'indirizzo, da allegare alla denuncia. Il percorso completo si scarica in GPX;
- il percorso parte dall'ultimo parcheggio prima che l'auto si muovesse: *Cambia* lo sposta.

**Auto ritrovata** riporta il tracker al suo ritmo; il rapporto resta nella pagina. Segnalare il furto
non chiede un accesso recente, perché è urgente; chiuderlo e creare un link sì. Finché l'auto risulta
rubata, il tracker non si può spostare o rimuovere e l'antifurto non si può mettere in pausa.

Targa e numero di telaio si scrivono qui o nelle *Impostazioni* del veicolo: li vede solo il
proprietario, e chi apre un link per le forze dell'ordine vede la targa. Con un firmware che non
conosce questa modalità si usa la posizione in diretta, e la pagina dice di aggiornarlo.

## Dashboard

Dashboard personali con i widget scelti da un catalogo di dati (km, costi, dati del tracker,
scadenze, posizione) per uno o più veicoli; quella corrente sostituisce l'analisi di ogni
veicolo e il layout si può inviare agli amici: vedi [Dashboard personalizzate](dashboards.md).

## Amici e condivisione

- Ognuno ha un codice personale (`ABCDE-FGHJK`, anche QR code): chi lo inserisce invia una
  **richiesta di amicizia**, che l'altro accetta o rifiuta. Al massimo 20 richieste in
  sospeso; il codice si può rigenerare; rimuovere un amico chiude le condivisioni tra i due.
- Il proprietario condivide un dispositivo in sola visione con un amico, per sempre o fino a
  una data e ora (scelte rapide da 1 ora a 7 giorni). Chi riceve vede nome, posizione, stato,
  velocità, ultimo contatto e scadenza: niente IMEI, segnale, batteria, allarmi, storico
  precedente o comandi. Posizioni e avvisi arrivati in ritardo si vedono solo se successivi
  all'inizio della condivisione e delle ultime 24 ore.
- **Link temporanei alla posizione** (*Impostazioni → Link temporanei alla posizione*): per
  chi non ha un account ("sto arrivando"). Il proprietario crea un link valido da 1 a 24 ore,
  con un'etichetta facoltativa; l'indirizzo si vede solo alla creazione (il server ne conserva
  l'hash). Chi lo apre vede nel browser nome, colore e ultima posizione del dispositivo,
  aggiornata ogni 15 secondi, fino alla scadenza: niente storico, dati del tracker o account.
  Al massimo 5 link attivi per dispositivo; la lista mostra quando ciascuno è stato aperto e
  ognuno si revoca quando si vuole. Un link scaduto, revocato o sbagliato dà la stessa pagina
  *Link scaduto o revocato*.

## Aree di arrivo e avvisi

- **Aree**: ogni utente imposta aree **circolari** (50 m - 50 km) o **poligonali** (da 3 a 50
  vertici toccati sulla mappa, fino a 50 km: un quartiere, un parcheggio, un tratto di strada)
  e riceve una notifica quando il dispositivo entra (e, se vuole, esce). Per l'uscita da un
  poligono c'è un margine di 30 m, così un punto GPS impreciso sul bordo non manda avvisi
  doppi. Le aree sono personali. Un'area può avvisare **solo
  in certi orari** (giorni e fascia oraria; se la fine è prima dell'inizio passa la
  mezzanotte, es. 23:00-6:00).
- **Sosta prolungata**: avviso se il dispositivo resta fermo più di 1-48 ore fuori dalle aree
  dell'utente.
- **Avviso di velocità**: un viaggio oltre 50-150 km/h (un neopatentato, un'auto prestata).
- **Movimento in certi orari**: il dispositivo si muove nei giorni e nella fascia oraria
  scelti (l'auto di notte, es. 23:00-6:00; di serie tutte le notti).
- I due avvisi dei viaggi arrivano **una volta per viaggio** (una sosta oltre 5 minuti ne
  inizia un altro), con l'ora e il punto; ognuno li sceglie per sé, anche chi riceve la
  condivisione, nelle *Impostazioni* del dispositivo o nel suo menu. I punti arrivati con più
  di 30 minuti di ritardo (coda di un tracker rimasto senza rete) non avvisano.
- **Batteria bassa** di un telefono condiviso: soglia 10-50%.
- **Salute della batteria dell'auto** (tracker): tensione a riposo media degli ultimi 7
  giorni; < 12,2 V debole (avviso al massimo ogni 14 giorni).

## Viaggi, registro e costi

- **Registro viaggi**: ogni viaggio si segna come *lavoro* o *personale* con una nota;
  *Registro viaggi del mese* scarica un CSV (italiano con `;` e virgola decimale, per Excel)
  con data, orari, partenza, arrivo, km, durata, tipo, note, conducente e costi, e i totali. Un viaggio a
  cavallo della mezzanotte conta per intero nel giorno in cui parte, anche nelle statistiche, nel
  riepilogo del mese e nel rimborso (fino a 24 ore dopo la mezzanotte). Vale per ogni
  periodo: l'elenco mostra per intero i viaggi che *iniziano* nel periodo scelto. Tipo, nota e
  conducente seguono il viaggio anche se punti arrivati in ritardo ne anticipano l'inizio.
- **Costi dei viaggi** (tracker, veicoli e telefoni): modello e **carburante** del veicolo
  (benzina, gasolio, GPL, ibrida, elettrica), unità del consumo (*l/100 km* o *km/l*; per le
  elettriche *kWh/100 km* o *km/kWh*) e gli **storici**: prezzo del carburante (o dell'energia
  in €/kWh), **consumo**, **usura** in €/km e **rimborso chilometrico**. Ogni valore vale dalla
  sua data fino al successivo; ogni viaggio usa i valori del giorno in cui è partito. *Cerca nelle
  tabelle ACI* (sotto usura e rimborso) cerca marca e modello nelle tabelle dei costi
  chilometrici caricate sul server una volta l'anno ([Tabelle ACI](../server/aci.md)): toccando
  il modello il valore entra nel nuovo valore da confermare, con la sua data; se il modello non
  c'è, *Cerca sul web*. Le tabelle danno il costo totale per km, carburante compreso: è il
  rimborso proposto, mentre l'usura è stimata come quel costo meno il carburante del veicolo
  (consumo per prezzo di oggi).
- **Rimborso chilometrico**: gli euro per km riconosciuti per i viaggi di lavoro (tabelle ACI
  o accordo con l'azienda). Il registro viaggi del mese aggiunge la colonna *Rimborso (€)* ai
  viaggi di lavoro e ai loro totali; il riepilogo del mese e le dashboard mostrano il totale.
- **Prezzo medio nazionale**: il backend scarica la rilevazione settimanale del Ministero
  dell'Ambiente (MASE, open data, ogni lunedì) di benzina, gasolio e GPL; con *Prezzo dalla
  media nazionale* ogni nuova settimana entra da sola nello storico del veicolo (un prezzo
  inserito a mano lo stesso giorno ha la precedenza). Un'ibrida segue la media della benzina;
  per le elettriche non c'è una media pubblica: il prezzo si inserisce a mano o arriva dalle
  ricariche.
- **Rifornimenti** (tracker e veicoli, *Analisi → Rifornimenti*): data, litri, importo,
  contachilometri (proposto quello attuale), pieno o parziale, nota. Tra due pieni il
  **consumo reale** è dato dai litri messi dal pieno precedente (parziali compresi) diviso i
  km percorsi; valori fuori da 1-50 l/100 km non si contano. L'importo dà il prezzo al litro.
  Con *Prezzo e consumo dai rifornimenti* (nei costi, attivo all'inizio) ogni rifornimento con
  importo aggiunge allo storico il prezzo pagato dal suo giorno e ogni pieno misurato il
  consumo dal pieno precedente: sono segnati *dai rifornimenti*, seguono le modifiche dei
  rifornimenti e non si cancellano a mano; un valore inserito a mano lo stesso giorno ha la
  precedenza e la media nazionale si ferma per 14 giorni dopo un rifornimento con importo.
- **Ricariche** (veicoli elettrici): come i rifornimenti, in kWh, con il luogo (*a casa* o
  *colonnina*); tra due cariche complete il consumo reale in kWh/100 km, dall'importo il prezzo
  al kWh. Le metriche delle dashboard in litri non contano le elettriche e quelle in kWh solo
  loro.
- **Spese** (tracker e veicoli, *Analisi → Spese*): pedaggi, parcheggi, multe, assicurazione,
  bollo, manutenzione, gomme, lavaggio e altro, con importo, data e, se vuoi, contachilometri e
  nota. In alto **quanto hai speso davvero** nell'anno, rifornimenti compresi, con il costo al
  km (da 100 km in su) e la divisione tra carburante, assicurazione e bollo, manutenzione,
  strada e il resto; sotto, mese per mese. L'icona in alto scarica l'anno in CSV per un foglio di
  calcolo. È un conto separato dai *Costi dei viaggi*, che sono una stima: l'usura delle tabelle
  ACI comprende già manutenzione, gomme e assicurazione, quindi le due cifre non si sommano.
- **Statistiche nel tempo**: per 12 mesi o 26 settimane km (lavoro e personali), ore di guida,
  viaggi e punteggio di guida; per i tracker anche salute della batteria, MB sulla SIM e allarmi. Riepilogo
  giornaliero conservato 3 anni per tracker e veicoli, 400 giorni per i telefoni. I punti arrivati
  in ritardo (coda del tracker rimasto senza rete, server spento per giorni) ricalcolano i loro
  giorni al giro successivo del job orario, qualunque sia il ritardo.

## Stile di guida e urti

- **Stile di guida** (*Analisi*): ogni viaggio ha un **punteggio** da 0 a 100 e le sue
  **manovre brusche** (frenate, accelerazioni e curve). Il punteggio perde 2 punti per ogni
  manovra brusca ogni 100 km (un viaggio sotto i 10 km conta come 10 km: una frenata in città
  non è un'abitudine) e fino a 50 punti per il tempo sopra i 130 km/h. Il periodo mostra il
  punteggio medio (pesato sui km), le manovre e gli urti; *Andamento* il punteggio per mese o
  settimana; le [dashboard](dashboards.md) *Stile di guida (punteggio)*, *Manovre brusche* e
  *Urti*.
- **Tracker**: le manovre le rileva l'accelerometro della
  [scheda](../devices/carrier-board.md#6-sensori) mentre l'auto
  viaggia: conta l'accelerazione nel piano della strada, le buche no. Il tracker registra il
  punto dopo la manovra e quello prima, e il server capisce dalla velocità se era una frenata,
  un'accelerazione o una curva. **Veicoli con il telefono**: dalla variazione di velocità tra
  posizioni vicine, meno preciso.
- **Urti**: un urto oltre circa 4 g (un incidente, un'auto che urta quella parcheggiata) manda
  subito la notifica **Possibile incidente** con la posizione al proprietario e a chi vede l'auto
  in condivisione, senza impostazioni per silenziarla; il tocco apre la mappa dal vivo. Da
  parcheggiata conta quando l'antifurto è attivo: la sua pausa la ferma.

## Chi guidava

- Il telefono che riconosce un'auto dal suo
  [Bluetooth o da Android Auto](phone-vehicles.md#riconoscere-lauto-dal-bluetooth) dice al
  server chi è alla guida, anche in un'auto con il tracker o in quella di un amico condivisa con
  te. I viaggi di quel periodo hanno il **conducente** (*riconosciuto dal telefono*).
- Nell'*Analisi*, toccando l'etichetta di un viaggio, il proprietario sceglie il conducente tra
  sé, chi vede l'auto e i propri amici; *Dal telefono di chi guida* torna al riconoscimento. La
  scelta vale più del telefono.
- La scheda **Conducenti** del periodo mostra per ognuno viaggi, km e punteggio di guida; il
  registro viaggi del mese ha la colonna *Conducente* quando un conducente è noto.
- Le permanenze in auto si conservano quanto le posizioni (`RETENTION_DAYS`) e sono
  nell'esportazione dei dati di chi guidava.

## Distributori e prezzi

- Il backend scarica ogni mattina i **prezzi dei distributori** pubblicati dal Ministero delle
  Imprese e del Made in Italy (MIMIT, *Osservaprezzi carburanti*, dati aperti): anagrafica e
  prezzi comunicati dai gestori di benzina, gasolio e GPL, self e servito.
- **Distributori vicini** (*Rifornimenti*, icona in alto): i distributori entro 2-20 km
  dall'ultima posizione dell'auto con il prezzo del suo carburante, dal più economico o dal più
  vicino; toccandone uno si apre l'app di mappe del telefono (sul web OpenStreetMap).
  Un'ibrida mostra la benzina; per le elettriche non ci sono prezzi.
- **Prezzo del rifornimento**: aggiungendo un rifornimento, se quel giorno l'auto si è fermata
  a un distributore (entro 150 m) l'app lo propone con il suo prezzo self; *Usa il prezzo*
  calcola l'importo dai litri e mette il distributore nella nota.
- Si disattiva con `FUEL_STATIONS_URL` vuoto ([installazione](../server/install.md)).

## Widget sulla schermata home

Su Android, nelle *Impostazioni* di un dispositivo, **Mostra nel widget** sceglie l'auto del
widget Car Tracking (una per telefono; il widget si aggiunge dalla schermata home). Mostra il
nome, se è in movimento o ferma e da quando, la sosta in corso con la sua scadenza oppure l'ora
dell'ultimo aggiornamento, e l'allarme dell'antifurto dell'auto in rosso. L'app lo aggiorna
quando è aperta, a ogni posizione dell'auto, e quando torna in primo piano o va in secondo
piano; con le [notifiche push](../server/push.md) attive anche **ad app chiusa**: quando l'auto
si spegne o riparte, scatta un allarme o un urto, inizia o finisce la sosta il server manda
al telefono un push silenzioso e il widget si ridisegna (in viaggio al massimo uno ogni 5
minuti). Con gli [indirizzi](../server/install.md#indirizzi) attivi mostra anche dove si
trova; toccandolo si apre la pagina dell'auto.

## Indirizzi

Con gli [indirizzi](../server/install.md#indirizzi) attivi sul server, al posto delle
coordinate:

- **Viaggi** (*Analisi*): da dove a dove, sopra i km di ogni viaggio; il registro viaggi del
  mese ha le colonne *Da* e *A* con l'indirizzo (le coordinate dove non è noto).
- **Posizione dal vivo**: l'indirizzo sotto lo stato, con un fix GNSS (non per la posizione
  stimata dalla cella).
- **Notifiche** di allarmi, urti, soste lunghe, velocità, orari e sosta proposta: l'indirizzo
  sotto il testo, anche nella notifica push.
- **Widget** sulla schermata home.

## Riepilogo del mese

Il 1° di ogni mese, dalle 8 (fuso `TIMEZONE`), una notifica con km, viaggi e costi del mese
appena finito arriva a chi ha avuto viaggi, rifornimenti o spese; si spegne in **Account → Notifica
a inizio mese**. La pagina *Riepilogo del mese* (dall'account o toccando la notifica) mostra
i totali con la variazione rispetto al mese prima, ogni veicolo (km, viaggi, tempo di guida,
km di lavoro, costi, rimborso chilometrico, rifornimenti o ricariche, altre spese, consumo reale, dati
sulla SIM, allarmi) e le scadenze vicine o scadute (con la data prevista per quelle a km); le frecce cambiano mese (fino a 3 anni prima), il mese in corso arriva a
oggi.

## Scadenze e manutenzione

Per i tracker e i [veicoli senza tracker](phone-vehicles.md): contachilometri (si inserisce
la lettura del cruscotto, poi segue i km dei viaggi; si corregge quando serve), scadenze
standard (tagliando e gomme a km, revisione, assicurazione e bollo a data) o personalizzate
(bollino blu, estintore...), ricorrenti o una tantum, con lo stato (ok / vicina / scaduta),
*Fatto* (le ricorrenti si spostano in avanti; con l'importo si registra anche la spesa) e lo storico
degli interventi, ognuno con la sua ricevuta. Avviso quando
mancano i giorni o i km scelti e alla scadenza.

Per le scadenze a km la app mostra la **data prevista**, dai km medi al giorno degli ultimi 60
giorni (servono almeno 14 giorni di dati; oltre 3 anni non si mostra): "tra 900 km (prevista
verso il 4 dicembre)". La data prevista compare anche negli avvisi e nel riepilogo del mese, e
una scadenza diventa *vicina* anche quando la data prevista cade entro i giorni di preavviso.

## Documenti e ricevute

Per i tracker e i [veicoli senza tracker](phone-vehicles.md), da *Analisi → Documenti*: libretto,
polizza, bollo, revisione, ricevute e altro, sotto la targa del veicolo.

- Un documento è una foto (dalla fotocamera sull'app Android, dalla galleria o da un file) o un
  **PDF**, fino a 8 MB; 200 MB in tutto per utente. Le foto si riducono prima dell'invio e
  restano leggibili.
- Con una **scadenza** e *Ricordamelo* la data entra tra le [scadenze](#scadenze-e-manutenzione) del
  veicolo, con gli stessi avvisi.
- Le **ricevute** si allegano anche da una spesa, da un rifornimento o da un intervento nello storico
  delle scadenze.
- Li vede **solo il proprietario**, mai le persone con cui condivide il veicolo. Sul server sono
  [cifrati](../reference/security.md); l'app non ne tiene una copia: senza rete non si aprono.
- *Esporta i miei dati* contiene l'elenco dei documenti; i file si scaricano uno per uno.

La voce non compare se il server non ha una [cartella per i documenti](../server/install.md#documenti).

## Sosta

Per i tracker e i veicoli, dal pannello della mappa in tempo reale (*Parcheggia*):

- il posto è l'ultima posizione del veicolo, segnato sulla mappa con una **P**;
- la **scadenza del biglietto** è facoltativa (fino a 31 giorni): con la scadenza arriva un
  **promemoria** da 0 a 60 minuti prima e un avviso alla scadenza; senza (pagamento a
  consumo, es. Telepass o un'app) resta solo il posto;
- una nota (piano, posto, colore delle strisce);
- la sosta finisce da sola quando il veicolo riparte (in movimento a più di 10 km/h dopo 2
  minuti dall'inizio) o con *Termina la sosta*; le soste finite si cancellano dopo 30 giorni.

Con *Impostazioni → Proponi la sosta allo spegnimento* (tracker) una notifica allo spegnimento
del motore propone di impostarla, al massimo una volta ogni 10 minuti e non se è già in corso.
Per i [veicoli senza tracker](phone-vehicles.md#quando-scendi-dallauto) *Proponi la sosta
quando scendi* fa lo stesso quando il telefono lascia l'auto (Bluetooth o Android Auto
scollegati da più di 2 minuti), nel punto dove l'auto è stata vista per ultima.
Se il backend era fermo alla scadenza e sono passati più di 60 minuti, l'avviso non arriva in
ritardo.

## I tuoi dati

*Esporta i miei dati* scarica un JSON con profilo, accessi, amici, dispositivi con posizioni,
aree, notifiche, costi, rifornimenti, spese, soste, furti e link temporanei. *Elimina account* elimina telefoni, veicoli,
posizioni, condivisioni, amici, aree e notifiche; i tracker tornano liberi e si riabbinano con
il codice dell'etichetta. L'utente di lldap resta: lo elimina l'amministratore della
gestione utenti, che può anche toglierlo dal gruppo.

## Accesso recente e nuovi accessi

Le operazioni delicate chiedono un accesso degli ultimi 15 minuti: pausa dell'antifurto,
allarmi e avvisi spenti o resi meno severi (velocità più alta, sosta più lunga, altri orari),
aree con notifica eliminate, spostate o silenziate, rimozione di un tracker, telefono o veicolo,
condivisione nuova, tolta o con una scadenza cambiata, rinuncia a una condivisione, amico rimosso
con le sue condivisioni, nuovo link temporaneo o per le forze dell'ordine, furto chiuso, chiusura di altre sessioni, eliminazione dell'account,
spostamento del tracker su un altro veicolo, installazione di un firmware, notifiche spente su
un dispositivo (e, per gli amministratori, blocco o eliminazione di un utente, eliminazione di
un firmware). Conta l'ultima volta che hai
inserito password e secondo fattore in Authelia: un accesso in cui Authelia ti ha riconosciuto
senza chiedere nulla non basta. Con un accesso più vecchio l'app chiede di accedere di nuovo ad
Authelia: sull'app Android, al ritorno, l'operazione riprende da sola; sul web la pagina
passa per Authelia e al ritorno l'operazione va ripetuta.

A ogni nuovo accesso all'account arriva la notifica **Nuovo accesso**, con browser o telefono
(web o app) e ora: se non sei stato tu, toccandola si apre *Account*, dove chiudere la
sessione in *Sessioni attive* (e cambiare la password in Authelia).
