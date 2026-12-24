# ACI tables

In the *Trip costs* the app proposes the **mileage allowance** and the **wear** of the model from
the national cost-per-km tables of the ACI (the Italian automobile club): the owner searches make
and model, taps the row and confirms the value with its date. No value of the vehicles changes
by itself: whoever wants the values of the new year searches them again and adds them to the
history.

The tables of **2026** come with the server (migration `006_aci_2026.sql`, 4,926 cars in and out
of production). The administrator loads the later years **once a year**, as described below.

## What they hold

The Italian revenue agency publishes them every December in an ordinary supplement of the
Gazzetta Ufficiale (for 2026: GU Serie Generale n. 297 of 2025-12-23, S.O. n. 40), one PDF table
per fuel: petrol, diesel, petrol-LPG and methane, petrol and diesel hybrids, plug-in hybrids,
electric, in and out of production, plus motorcycles and motorhomes (not loaded here). For each
model they give an ID, make, model and the **cost per km at 15,000 km a year, fuel included**
(plus the fringe benefit amounts, not needed here).

The tables don't give the wear alone: the app **estimates** it as the ACI cost less the fuel of
the vehicle today (its consumption times the price). Without consumption and price it proposes
only the allowance. The split by item (depreciation, tyres, maintenance…) is only in the
[Costi chilometrici](https://aci.gov.it/servizio/costi-chilometrici-di-esercizio/) service of the
ACI, with SPID, one model at a time.

Methane cars stay without a fuel (the app has no *methane* type); hybrids, plug-ins included,
are *hybrid*.

## Yearly update

1. **Download the PDFs** of the cars of the year: the Gazzetta Ufficiale publishes the
   supplement at the end of December and trade sites (e.g. Fleet Magazine, Missionline) have them
   split by fuel when searching "tabelle ACI <year> PDF".
2. **Turn them into text** with `pdftotext -layout` of Poppler, for example in a container:
   ```sh
   docker run --rm -v "$PWD:/in" -w /in debian:bookworm-slim sh -c \
     'apt-get update -qq && apt-get install -y -qq poppler-utils >/dev/null &&
      for f in *.pdf; do pdftotext -layout "$f" "${f%.pdf}.txt"; done'
   ```
3. **Load them all together** (the makes read in one file help to split make and model in the
   others):
   ```sh
   tar -C ./tabelle -cf - . | docker compose exec -T backend sh -c 'mkdir -p /tmp/aci && tar -xf - -C /tmp/aci'
   docker compose exec backend sh -c 'node scripts/aci.ts 2027 /tmp/aci/*.txt'
   ```

The script reads the title of each page (*AUTOVEICOLI A GASOLIO IN PRODUZIONE*…) for the fuel and
each row for make, model and cost. It checks everything before writing: with a title it doesn't
know or no model it stops and loads nothing. When everything is right it **replaces the rows of
that year** and prints how many it loaded and how many it replaced; it can run again. The app
always searches the **latest year**; the earlier years stay in the database (table `aci_costs`).

Outside the container, with `DATABASE_URL` in the environment: `npm run aci -- 2027 tabelle/*.txt`.

## Alternatively: a CSV

The same script accepts a CSV with `;` and a header, for values from other sources or fixed by
hand (then the file is the only one):

```text
marca;modello;carburante;usura;costo
FIAT;PANDA 1.2 69CV;benzina;0,182;0,451
"ALFA ROMEO";"JUNIOR ELETTRICA 54 KWH";elettrica;;0,612
```

| Column | Content |
|---|---|
| `marca` | required (the header can also be `make`) |
| `modello` | model and version, required |
| `carburante` | `benzina`, `gasolio`, `gpl`, `ibrida`, `elettrica` (or `petrol`, `diesel`, `lpg`, `hybrid`, `electric`); empty when not given |
| `usura` | €/km without fuel; empty for the estimate of the app |
| `costo` | total €/km, fuel included |

Decimal comma or point, values between 0 and 10 €/km, at least one of `usura` and `costo`; cells
holding `;` go in quotes. On an error the script lists the wrong lines and loads nothing.
