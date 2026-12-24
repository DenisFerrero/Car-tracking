# Accesso con Authelia

L'accesso al web e all'app passa da **Authelia** con gli utenti di **lldap**, gli stessi degli
altri servizi di casa: un solo login, password e passkey gestite in un posto solo. Traefik,
Authelia e lldap sono quelli di **homelab-edge**, comuni a tutti i servizi del server (vedi
[Installazione](install.md#3-avvio)). Restano fuori da Authelia, come prima,
i tracker (`/tracker`), i [link temporanei](../app/features.md) alla posizione e l'invio delle
posizioni dei telefoni.

## Come funziona

1. Il pulsante **Accedi** apre `GET /api/auth/oidc/start`: il backend manda il browser alla
   pagina di Authelia (OpenID Connect, *authorization code* con PKCE S256, client
   confidenziale `car-tracking` con segreto).
2. Authelia chiede password e secondo fattore (passkey o app di autenticazione, criterio
   `two_factor`) e ferma chi non è nel gruppo del servizio.
3. Il backend riceve il codice su `/api/auth/oidc/callback`, verifica `state`, `iss`, firma e
   `nonce` dell'id_token e legge email e gruppi. Poi apre **la sua sessione** e rimanda l'app con
   un **codice monouso** (2 minuti), legato all'app che ha iniziato l'accesso da un suo
   verificatore (PKCE anche fra app e backend).
4. L'app scambia il codice (`POST /api/auth/oidc/exchange`): il browser riceve il cookie di
   sessione, l'app Android un token. Authelia non vede mai i dati del tracciamento e il
   backend non vede mai le password.

Sul web l'app toglie subito il codice dall'indirizzo: ricaricare la pagina non lo rimanda e
la sessione resta. Su Android l'accesso si apre in una Custom Tab del browser del telefono
(passkey e password salvate funzionano lì) che torna all'app con `cartracking://auth`.

## Gruppi e ruoli

| Gruppo lldap | Effetto |
| :--- | :--- |
| `car-tracking` (`OIDC_ACCESS_GROUP`) | Può entrare. Chi non c'è viene fermato da Authelia e dal backend |
| `car-tracking-admin` (`OIDC_ADMIN_GROUP`) | Amministratore (serve anche il gruppo di accesso) |

I gruppi si leggono **a ogni accesso**: aggiungere o togliere un utente da un gruppo vale dal
suo accesso successivo. Gli utenti si creano in lldap (`https://USERS_HOST`), non c'è
registrazione pubblica. **Account → Amministrazione** mostra gli utenti della piattaforma, il
link a lldap e:

- **Blocca (subito fuori)**: chiude subito tutte le sessioni dell'utente (web, app, canale realtime):
  le pagine e le app aperte tornano all'accesso con *La sessione è stata chiusa*, e i prossimi
  accessi sono rifiutati anche se è ancora nel gruppo. Si fermano anche i suoi link temporanei e
  le posizioni inviate dal suo telefono; i suoi tracker continuano a salvare i punti. Dopo lo
  sblocco i link non ancora scaduti tornano validi e la condivisione del telefono riparte
  dall'app;
- **Elimina**: cancella l'account della piattaforma e i suoi dati, non l'utente di lldap.

## Durata delle sessioni

Una sessione dura finché non si esce, al massimo `OIDC_REAUTH_DAYS` giorni (30) dall'ultimo
accesso ad Authelia: poi l'app chiede di accedere di nuovo. **Eliminare il proprio account**
(come le altre [operazioni delicate](../app/features.md#accesso-recente-e-nuovi-accessi))
richiede un'autenticazione ad Authelia degli ultimi 15 minuti, presa dall'`auth_time`
dell'id_token: un accesso silenzioso con la sessione di Authelia ancora aperta non conta.
Altrimenti l'app chiede un nuovo login ad Authelia (con la password anche se la sessione di
Authelia è aperta) e poi la conferma di nuovo. Quando una sessione finisce (uscita, chiusura,
scadenza, utente tolto dal gruppo) si chiudono anche il suo canale realtime e le sue notifiche
push; se la chiude l'utente (o il blocco) smette di valere anche il token con cui il telefono
invia le posizioni. Uscendo **senza rete** l'app dimentica subito la sessione e la chiude sul
server appena torna raggiungibile. Il nuovo login chiesto per confermare un'operazione sostituisce invece la sessione di
prima: le notifiche push del dispositivo passano alla sessione nuova.

## Collegamento degli account

Un utente del gruppo riceve un account vuoto al primo accesso, legato all'identificativo
dell'utente di Authelia (`sub`); l'email si aggiorna se cambia in lldap. Se l'email di lldap
appartiene già a un altro account, l'accesso viene rifiutato: un indirizzo riassegnato a
un'altra persona non deve aprire l'account di chi lo aveva prima.

**Database di Authelia ricreato**: gli identificativi cambiano per tutti e gli accessi vengono
rifiutati, anche quelli degli amministratori. Imposta in `.env` `OIDC_RELINK_UNTIL` con la data
di pochi giorni dopo e riavvia con `docker compose up -d`: fino a quel giorno compreso ogni
account si ritrova con l'**email** di lldap (senza distinguere maiuscole). Prima controlla che
in lldap nessuna email sia passata a un'altra persona; dopo, svuota l'impostazione.

## Impostazioni

| Variabile | Significato |
| :--- | :--- |
| `OIDC_ISSUER` | Indirizzo di Authelia, `https://AUTH_HOST` (impostato da `docker-compose.yml`) |
| `OIDC_CLIENT_ID` | Client del servizio, `car-tracking` |
| `OIDC_CLIENT_SECRET_FILE` | File con il segreto del client, generato da `kit/setup.sh` di homelab-edge (predefinito `<HOMELAB_EDGE_DIR>/kit/data/prod/secrets/oidc_client_car_tracking`) |
| `OIDC_ACCESS_GROUP`, `OIDC_ADMIN_GROUP` | Gruppi di accesso e di amministrazione |
| `OIDC_REAUTH_DAYS` | Giorni dopo i quali serve un nuovo accesso ad Authelia (1-180, 30) |
| `OIDC_RELINK_UNTIL` | Ultimo giorno (`AAAA-MM-GG`, UTC) in cui un account si ritrova per email quando cambia l'identificativo; vuoto (predefinito) = mai |
| `USERS_HOST` | Pagina di lldap, linkata dall'amministrazione |

Il servizio è dichiarato in `edge/service.toml` (gruppi, indirizzo di ritorno
`https://CAR_TRACKING_HOST/api/auth/oidc/callback`, criterio `two_factor`, PKCE), che il
`services.toml` di homelab-edge legge con `optional_include`: `kit/setup.sh` ne ricava la
configurazione di Authelia e i gruppi di lldap.

## Accessi rifiutati

Il backend rimanda all'app un motivo, mostrato nella pagina di accesso:

| Codice | Motivo |
| :--- | :--- |
| `unauthorized` | Utente non nel gruppo di accesso, o accesso annullato in Authelia |
| `disabled` | Account bloccato dall'amministratore |
| `expired` | Accesso iniziato da più di 10 minuti, o codice già usato |
| `unavailable` | Authelia non raggiungibile |
| `failed` | Risposta di Authelia non valida, email mancante, account in conflitto, identificativo cambiato (vedi [sopra](#collegamento-degli-account)) |

Gli accessi, quelli rifiutati e i collegamenti finiscono negli eventi dell'account
(esportazione dei dati); gli errori di Authelia nel [log della piattaforma](logs.md).
