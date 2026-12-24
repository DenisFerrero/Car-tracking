# Log della piattaforma

Il backend tiene un **log della piattaforma** per analizzare a posteriori gli errori da
risolvere e ciò che è lento da ottimizzare. Non è un log di accesso né di attività degli
utenti: contiene solo errori e lentezze, **senza dati personali**, ed è conservato
**30 giorni** (`LOG_RETENTION_DAYS`).

## Cosa contiene

| Tipo | Quando | Dettagli |
| :--- | :--- | :--- |
| **Errori** | ogni richiesta finita con errore 500, o 503 / 504 per il database non raggiungibile o oltre i [limiti delle connessioni](install.md#limiti-delle-connessioni); ogni errore dei servizi (job periodici, gateway dei tracker, prezzi dei carburanti, release…) | percorso (`GET /api/devices/:id`), tipo, codice e messaggio dell'errore, stack |
| **Avvisi** | avvisi dei servizi: servizi esterni non raggiungibili, tracker che non si autenticano, release scartate… | messaggio, servizio, campi utili (es. IMEI del tracker, codice dell'errore) |
| **Richieste lente** | richieste HTTP oltre `LOG_SLOW_REQUEST_MS` (default 1000 ms) | percorso, metodo, stato, durata media e massima |
| **Query lente** | query con durata media oltre `LOG_SLOW_QUERY_MS` (default 100 ms) o massima oltre 10 volte tanto, rilevate ogni ora | testo della query normalizzato (senza valori), esecuzioni, durata media, massima e totale, righe |

Le voci uguali di pochi secondi (stesso tipo, servizio, messaggio ed errore) diventano **una
riga con il conteggio**: un'ondata di errori non riempie il database. Oltre 200 voci
diverse ogni 10 secondi le altre vengono solo contate («Log entries dropped»).

**Non vengono registrati**: corpi delle richieste, query string, URL con i valori (solo lo
schema del percorso), indirizzi IP, email, token, utenti. Le connessioni WebSocket (lunghe per
natura) e i percorsi inesistenti non contano come richieste lente.

Gli stessi errori e avvisi restano anche nell'output del container (`docker compose logs
backend`, livello `LOG_LEVEL`), che però non è conservato né raggruppato. Anche lì le richieste
compaiono solo con metodo e schema del percorso, senza indirizzo completo né IP.

## Consultarlo nell'app

*Account › Amministrazione › Log della piattaforma* (solo amministratori): errori, avvisi,
richieste lente e query lente delle ultime 24 ore, 7 o 30 giorni, raggruppati per servizio e
messaggio, i più frequenti per primi. Per ogni gruppo: quante volte, prima e ultima volta,
durata media e massima; aprendolo, i dettagli dell'ultima occorrenza (con lo stack degli
errori) e **Copia** per incollarli in una segnalazione.

## Avvisi di errori nuovi

Gli amministratori ricevono una **notifica** nell'app quando il log registra un
errore mai visto negli ultimi 30 giorni (stesso servizio e messaggio): «Errore nuovo nel log ·
backup: Disk full». Più errori nuovi nello stesso blocco di scrittura (pochi secondi) danno
una sola notifica; al massimo **6 all'ora**, gli altri restano solo nel log. Gli avvisi e gli
errori già visti non notificano. Toccando la notifica si apre il log; si spegne per ogni
amministratore in *Account › Avvisi di errori nuovi*.

## Query lente: pg_stat_statements

Le query lente vengono da `pg_stat_statements`, che il database deve caricare all'avvio. Il
PostgreSQL condiviso di homelab-edge lo carica già (`database/compose.yml` lì) e il suo
`databases.toml` dichiara l'estensione per `car_tracking` ([Database](install.md#database)):
il backend la crea da solo all'avvio. Senza la libreria le query lente non vengono raccolte
(l'app lo segnala) e il resto del log funziona. Ogni ora il backend legge le statistiche delle query del proprio database e le azzera.

## Impostazioni

| Variabile | Default | |
| :--- | :--- | :--- |
| `LOG_RETENTION_DAYS` | 30 | Giorni di conservazione (1-365), policy di retention di TimescaleDB |
| `LOG_SLOW_REQUEST_MS` | 1000 | Soglia di una richiesta lenta |
| `LOG_SLOW_QUERY_MS` | 100 | Soglia della durata media di una query lenta |

## Analisi con SQL

Il log è la tabella `platform_log` (hypertable): `time`, `kind` (`error`, `warning`,
`slow_request`, `slow_query`), `source`, `message`, `count`, `duration_ms` (la più lunga),
`details` (JSON). Qualche esempio (nella cartella di homelab-edge,
`docker compose exec database psql -U postgres -d car_tracking`):

```sql
-- Errori più frequenti degli ultimi 7 giorni
SELECT source, message, details ->> 'errorMessage' AS error, sum(count) AS times, max(time) AS last
FROM platform_log WHERE kind = 'error' AND time > now() - interval '7 days'
GROUP BY 1, 2, 3 ORDER BY times DESC LIMIT 20;

-- Percorsi lenti: quante volte, durata media e massima
SELECT message, sum(count) AS times,
	round(sum((details ->> 'avgMs')::float * count) / sum(count)) AS avg_ms, max(duration_ms) AS max_ms
FROM platform_log WHERE kind = 'slow_request' GROUP BY message ORDER BY times DESC;

-- Query lente per tempo totale
SELECT message, sum((details ->> 'calls')::int) AS calls, max((details ->> 'maxMs')::float) AS max_ms,
	sum((details ->> 'totalMs')::float) AS total_ms
FROM platform_log WHERE kind = 'slow_query' GROUP BY message ORDER BY total_ms DESC LIMIT 20;

-- Errori per giorno
SELECT time_bucket('1 day', time) AS day, sum(count) FROM platform_log WHERE kind = 'error' GROUP BY 1 ORDER BY 1;
```

Il log fa parte del database e quindi dei [backup](backup.md).
