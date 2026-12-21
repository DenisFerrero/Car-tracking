# Car Tracking

Localizzatore GPS per auto basato su ESP32 con piattaforma multi-utente per la posizione in
tempo reale, lo storico, i costi dei viaggi, le scadenze del veicolo e l'antifurto. App web e
Android dallo stesso codice Flutter. Tutto open source, senza servizi a pagamento: mappe
OpenStreetMap, nessun token Google.

```text
[Tracker ESP32] --wss /tracker (frame binari cifrati)--+
[Telefono Android] --HTTPS (posizioni del telefono)-----+
                                                        v
[App Android / Browser] --HTTPS + WebSocket--> [Traefik, porta 443] --> [backend Node.js] --> [TimescaleDB]
                                                    |  accesso (OpenID Connect)
                                                    v
                                          [Authelia + lldap]
                                                                                 API REST, realtime,
                                                                                 gateway dei tracker,
                                                                                 app web
```

## Cosa fa

- **Tracker hardware** ([dispositivi](devices/index.md)): GPS e LTE, campionamento adattivo,
  coda offline, antifurto con accelerometro, risveglio dal sotto chiave, aggiornamenti a
  distanza (anche automatici).
- **Telefono come localizzatore** ([telefono e veicoli](app/phone-vehicles.md)): senza
  hardware, il telefono condivide la posizione della persona oppure quella di un **veicolo**
  dell'utente, che ha viaggi, costi, contachilometri e scadenze come un tracker; riconosce
  l'auto dal suo [Bluetooth](app/phone-vehicles.md#riconoscere-lauto-dal-bluetooth) o da
  [Android Auto](app/phone-vehicles.md#con-android-auto) e passa da solo al suo veicolo.
- **Piattaforma**: utenti creati in lldap (nessuna registrazione pubblica), accesso con
  Authelia (password e passkey, lo stesso degli altri servizi di casa), amici e condivisioni temporanee, aree di arrivo, notifiche nell'app e [push](server/push.md).
- **Analisi** ([funzioni](app/features.md)): viaggi, registro viaggi per i rimborsi, costi con
  storico di prezzo, consumo e usura, prezzo medio nazionale dei carburanti e distributori
  vicini con i loro prezzi, stile di guida e chi guidava, avviso di possibile incidente,
  statistiche nel tempo, scadenze (tagliando, revisione, assicurazione, bollo), widget sulla
  schermata home di Android.
- **Dashboard personalizzate** ([dashboard](app/dashboards.md)): widget scelti da un catalogo
  di dati per uno o più veicoli; quella corrente sostituisce l'analisi di ogni veicolo, il
  layout si condivide con gli amici.

## Componenti del repository

| Cartella | Contenuto |
| :--- | :--- |
| `firmware/` | Firmware Arduino del tracker (ESP32 + modem SIMCom A76xx) |
| `backend/` | Node.js 26 + TypeScript (Fastify): API, autenticazione, realtime, gateway dei tracker |
| `app/` | App Flutter Android e web |
| `hardware/` | Distinta della scheda di alimentazione |
| `docs/` | Questa documentazione (GitHub Pages) |
| `docker-compose.yml`, `edge/` | Stack di produzione, dietro homelab-edge (accesso, database e backup); `edge/service.toml` dichiara il servizio ad Authelia e lldap |

Un solo container applicativo più il database: niente broker o Redis separati. Traefik,
Authelia, lldap e il database sono quelli di homelab-edge, condivisi con gli altri servizi.

## Da dove cominciare

1. [Installa il server](server/install.md) con Docker Compose.
2. [Scegli e monta un dispositivo](devices/index.md), oppure usa solo il telefono.
3. [Installa l'app](app/index.md) Android (APK delle release, Obtainium) o usa quella web.
