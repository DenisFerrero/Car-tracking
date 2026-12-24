# Tabelle ACI

Nei *Costi dei viaggi* l'app propone il **rimborso chilometrico** e l'**usura** del modello
dalle tabelle nazionali dei costi chilometrici elaborate dall'ACI: il proprietario cerca marca e
modello, tocca la riga e conferma il valore con la sua data. Nessun valore cambia da solo nei
veicoli: chi vuole i valori del nuovo anno li cerca di nuovo e li aggiunge allo storico.

Le tabelle del **2026** arrivano con il server (migrazione `006_aci_2026.sql`, 4.926 auto in
produzione e fuori produzione). Gli anni successivi li carica l'amministratore **una volta
l'anno**, come descritto sotto.

## Cosa contengono

Le pubblica ogni dicembre l'Agenzia delle Entrate in un supplemento ordinario della Gazzetta
Ufficiale (per il 2026: GU Serie Generale n. 297 del 23/12/2025, S.O. n. 40), una tabella in PDF
per alimentazione: benzina, gasolio, benzina-GPL e metano, ibride benzina e gasolio, ibride
plug-in, elettriche, in produzione e fuori produzione, più moto e autocaravan (che qui non si
caricano). Per ogni modello danno un ID, marca, modello e il **costo per km a 15.000 km l'anno,
carburante compreso** (più gli importi dei fringe benefit, che qui non servono).

Le tabelle non danno l'usura da sola: l'app la **stima** come costo ACI meno il carburante del
veicolo di oggi (il suo consumo per il prezzo). Senza consumo e prezzo propone solo il
rimborso. Il dettaglio per voce (quota capitale, pneumatici, manutenzione…) è solo nel servizio
[Costi chilometrici](https://aci.gov.it/servizio/costi-chilometrici-di-esercizio/) dell'ACI, con
SPID, un modello alla volta.

Le auto a metano restano senza carburante (l'app non ha il tipo *metano*); le ibride, plug-in
comprese, sono *ibride*.

## Aggiornamento annuale

1. **Scarica i PDF** delle auto dell'anno: la Gazzetta Ufficiale pubblica il supplemento a fine
   dicembre e i siti di settore (es. Fleet Magazine, Missionline) li mettono divisi per
   alimentazione cercando "tabelle ACI <anno> PDF".
2. **Convertili in testo** con `pdftotext -layout` di Poppler, per esempio in un container:
   ```sh
   docker run --rm -v "$PWD:/in" -w /in debian:bookworm-slim sh -c \
     'apt-get update -qq && apt-get install -y -qq poppler-utils >/dev/null &&
      for f in *.pdf; do pdftotext -layout "$f" "${f%.pdf}.txt"; done'
   ```
3. **Caricali tutti insieme** (le marche lette in un file aiutano a separare marca e modello
   negli altri):
   ```sh
   tar -C ./tabelle -cf - . | docker compose exec -T backend sh -c 'mkdir -p /tmp/aci && tar -xf - -C /tmp/aci'
   docker compose exec backend sh -c 'node scripts/aci.ts 2027 /tmp/aci/*.txt'
   ```

Lo script legge il titolo di ogni pagina (*AUTOVEICOLI A GASOLIO IN PRODUZIONE*…) per
l'alimentazione e ogni riga per marca, modello e costo. Prima di scrivere controlla tutto: con
un titolo che non conosce o nessun modello si ferma e non carica niente. Se è tutto corretto
**sostituisce le righe di quell'anno** e scrive quante ne ha caricate e quante ne ha sostituite;
si può rilanciare. L'app cerca sempre nell'**anno più recente**; gli anni precedenti restano
nel database (tabella `aci_costs`).

Fuori dal container, con `DATABASE_URL` nell'ambiente: `npm run aci -- 2027 tabelle/*.txt`.

## In alternativa: un CSV

Lo stesso script accetta un CSV con `;` e intestazione, per valori presi da altre fonti o
corretti a mano (in quel caso il file è uno solo):

```text
marca;modello;carburante;usura;costo
FIAT;PANDA 1.2 69CV;benzina;0,182;0,451
"ALFA ROMEO";"JUNIOR ELETTRICA 54 KWH";elettrica;;0,612
```

| Colonna | Contenuto |
|---|---|
| `marca` | obbligatoria (l'intestazione può essere anche `make`) |
| `modello` | modello e versione, obbligatorio |
| `carburante` | `benzina`, `gasolio`, `gpl`, `ibrida`, `elettrica` (o `petrol`, `diesel`, `lpg`, `hybrid`, `electric`); vuoto se non indicato |
| `usura` | €/km senza il carburante; vuota per la stima dell'app |
| `costo` | €/km totale, carburante compreso |

Virgola o punto per i decimali, valori tra 0 e 10 €/km, almeno uno tra `usura` e `costo`; le
celle con `;` vanno tra virgolette. Con un errore lo script elenca le righe sbagliate e non carica
niente.
