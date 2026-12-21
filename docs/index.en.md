# Car Tracking

GPS tracker for cars based on the ESP32, with a multi-user platform for the realtime
position, the history, the cost of the trips, the deadlines of the vehicle and the anti-theft.
Web and Android app from the same Flutter code. Everything open source, no paid services:
OpenStreetMap maps, no Google token.

```text
[ESP32 tracker] --wss /tracker (encrypted binary frames)--+
[Android phone] --HTTPS (positions of the phone)----------+
                                                          v
[Android app / Browser] --HTTPS + WebSocket--> [Traefik, port 443] --> [Node.js backend] --> [TimescaleDB]
                                                    |  login (OpenID Connect)
                                                    v
                                          [Authelia + lldap]
                                                                                  REST API, realtime,
                                                                                  tracker gateway,
                                                                                  web app
```

## What it does

- **Hardware tracker** ([devices](devices/index.md)): GPS and LTE, adaptive sampling, offline
  queue, anti-theft with an accelerometer, wake-up from the ignition, remote updates (also
  automatic).
- **Phone as a tracker** ([phone and vehicles](app/phone-vehicles.md)): without hardware, the
  phone shares the position of the person or of a **vehicle** of the user, which has trips,
  costs, odometer and deadlines like a tracker; it recognizes the car by its
  [Bluetooth](app/phone-vehicles.md#recognizing-the-car-by-its-bluetooth) or by
  [Android Auto](app/phone-vehicles.md#with-android-auto) and switches to its vehicle by itself.
- **Platform**: users created in lldap (no public sign-up), login with Authelia (password and
  passkeys, the same as the other home services), friends and temporary shares, arrival areas, notifications in the app and [push](server/push.md).
- **Analysis** ([features](app/features.md)): trips, trip log for reimbursements, costs with
  the history of price, consumption and wear, national average fuel prices and nearby fuel
  stations with their prices, driving style and who drove, possible crash alert, statistics
  over time, deadlines (service, inspection, insurance, road tax), Android home screen widget.
- **Custom dashboards** ([dashboards](app/dashboards.md)): widgets chosen from a catalog of
  values for one or more vehicles; the current one replaces the analysis of every vehicle, the
  layout is shared with friends.

## Repository

| Folder | Content |
| :--- | :--- |
| `firmware/` | Arduino firmware of the tracker (ESP32 + SIMCom A76xx modem) |
| `backend/` | Node.js 26 + TypeScript (Fastify): API, authentication, realtime, tracker gateway |
| `app/` | Flutter app, Android and web |
| `hardware/` | Bill of materials of the power board |
| `docs/` | This documentation (GitHub Pages) |
| `docker-compose.yml`, `edge/` | Production stack, behind homelab-edge (login, database and backups); `edge/service.toml` declares the service to Authelia and lldap |

One application container plus the database: no separate broker or Redis. Traefik, Authelia,
lldap and the database are those of homelab-edge, shared with the other services.

## Where to start

1. [Install the server](server/install.md) with Docker Compose.
2. [Choose and build a device](devices/index.md), or use just the phone.
3. [Install the app](app/index.md) on Android (APK of the releases, Obtainium) or use the web
   one.
