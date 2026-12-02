# Accesso con Authelia

L'accesso al web e all'app passa da **Authelia** con gli utenti di **lldap**, gli stessi degli
altri servizi di casa: un solo login, password e passkey gestite in un posto solo. Traefik,
Authelia e lldap sono quelli di **homelab-edge**, comuni a tutti i servizi del server (vedi
[Installazione](install.md#3-avvio)). Restano fuori da Authelia, come prima,
i tracker (`/tracker`), i [link temporanei](../app/features.md) alla posizione, le notifiche
push e l'invio delle posizioni dei telefoni.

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

- **Blocca (subito fuori)**: chiude subito tutte le sessioni dell'utente (web, app, canale realtime) e lo
  ferma ai prossimi accessi, anche se è ancora nel gruppo;
- **Elimina**: cancella l'account della piattaforma e i suoi dati, non l'utente di lldap.

## Durata delle sessioni

Una sessione dura finché non si esce, al massimo `OIDC_REAUTH_DAYS` giorni (30) dall'ultimo
accesso ad Authelia: poi l'app chiede di accedere di nuovo. **Eliminare il proprio account**
richiede un accesso degli ultimi 15 minuti: altrimenti l'app chiede un nuovo login ad Authelia
(con la password anche se la sessione di Authelia è aperta) e poi la conferma di nuovo.

## Collegamento degli account

Al primo accesso il backend cerca l'account con l'**email** di lldap (senza distinguere
maiuscole) e lo collega all'identificativo dell'utente di Authelia (`sub`); dagli accessi
successivi vale l'identificativo, e l'email si aggiorna se cambia in lldap. Un utente nuovo
del gruppo riceve un account vuoto al primo accesso. Se l'email di lldap appartiene già a un
altro account collegato, l'accesso viene rifiutato.

## Passare da password e TOTP ad Authelia

Le versioni precedenti avevano password, app di autenticazione e passkey nel backend. Con
l'aggiornamento:

1. in lldap crea ogni utente **con la stessa email** del suo account e mettilo nel gruppo
   `car-tracking` (gli amministratori anche in `car-tracking-admin`);
2. al primo accesso l'account (dispositivi, amici, storico) viene collegato da solo;
3. le **passkey vanno registrate di nuovo** in Authelia (sono legate al suo dominio): da
   **Account → Password e passkey**, che apre le impostazioni di Authelia;
4. tutte le sessioni aperte chiedono un nuovo accesso; password, TOTP e codici di recupero del
   backend non si usano più (restano nel database, le migrazioni sono solo additive).

Lo stato del collegamento si vede in **Account → Amministrazione** (*non ancora entrato con
l'accesso comune*).

## Impostazioni

| Variabile | Significato |
| :--- | :--- |
| `OIDC_ISSUER` | Indirizzo di Authelia, `https://AUTH_HOST` (impostato da `docker-compose.yml`) |
| `OIDC_CLIENT_ID` | Client del servizio, `car-tracking` |
| `OIDC_CLIENT_SECRET_FILE` | File con il segreto del client, generato da `kit/setup.sh` di homelab-edge (predefinito `<HOMELAB_EDGE_DIR>/kit/data/prod/secrets/oidc_client_car_tracking`) |
| `OIDC_ACCESS_GROUP`, `OIDC_ADMIN_GROUP` | Gruppi di accesso e di amministrazione |
| `OIDC_REAUTH_DAYS` | Giorni dopo i quali serve un nuovo accesso ad Authelia (1-180, 30) |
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
| `failed` | Risposta di Authelia non valida, email mancante, account in conflitto |

Gli accessi, quelli rifiutati e i collegamenti finiscono negli eventi dell'account
(esportazione dei dati); gli errori di Authelia nel [log della piattaforma](logs.md).
