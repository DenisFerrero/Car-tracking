# Features

## Map

All the visible devices (own and shared) with their latest position, updated in real time.
Filters: mine / shared with me, owner, moving / stopped / unreachable (tracker silent beyond
`OFFLINE_AFTER_HOURS`, phone that stopped sharing), vehicles / phones, search by name; counter
of the devices shown and a button to frame the filtered ones. Nearby devices are grouped with
their number: a tap zooms in, or lists the ones at the same spot.

## Tabs of a device

- **Live**: realtime position (for the owner of a tracker it turns on live mode for 10
  minutes, renewed while the screen is open), trail of the last 2 hours, signal, satellites,
  battery, temperature; commands *Live 30 min*, *Locate*, *Pause anti-theft* (trackers only).
  **Walk there** opens the maps app of the phone (`geo:` link, e.g. OsmAnd or Organic Maps,
  which works out the route) on the position of the car or the friend; on the web, or when no
  app opens the link, the walking directions of OpenStreetMap in the browser. No Google services.
- **History**: route of the period colored by speed, **LTE signal** or **satellites**, dashed
  gaps, events, slider to replay the points.
- **Analysis**: km, driving time, trips; for trackers also speed, signal, satellites,
  altitude, car battery voltage, temperature and pressure, fix quality, **coverage map** and
  **SIM data** with the end-of-month projection. Every trip opens on the map; **export** to
  GPX or CSV.
- **Areas**: arrival areas of the user on a map and a list.
- **Settings** (owner): name, color, notifications by kind, sharing, firmware update, removal.

A shared device shows only **Live** and **Areas**, plus *Leave the share*.

## Car's own anti-theft

With the output of the car's anti-theft wired to the tracker (see the
[power board](../devices/carrier-board.md#8-input-of-the-cars-own-anti-theft-optional)):

- **Never paused**: *Pause anti-theft* stops only the alarms of the tracker (motion, tilt,
  power), and its menu says so.
- **Notification**: the owner always gets it, it can't be turned off (it shows locked in the
  settings); on the Android phone it arrives like a call, with its own siren (see
  [Push notifications](../server/push.md#alarm-of-the-cars-own-anti-theft)). The people it's
  shared with get it with the siren and can turn it off from the menu of the vehicle (a recent
  login is needed). A notification also at the end of the alarm.
- **Alarm in progress**: red banner in the Live tab (for the owner with *Follow live*), the
  vehicle on top of the list of the devices and a red ring blinking on its marker on the map.
- **Settings** of the vehicle, section *Car's own anti-theft*: alarms of the last 30 days, the
  last one, and on Android the permission for the full screen alarm.
- **History and dashboards**: the alarm points have the siren icon; the *Car alarms* metric
  counts the alarms of every day.

## When nobody answers an alarm

The car's own anti-theft, a crash, a tilt, the power disconnected and a silent tracker wait for an
answer: **Seen it**, in the Android notification, on the alarm screen or in the red banner of the
Live tab. Pausing the anti-theft counts as an answer too.

- **After 3 minutes** without an answer the notification arrives again.
- **After 6 minutes** the **contact** is told, chosen by the owner among the people who already
  see the car: they get the alarm and can answer in the owner's place. Once the share ends they
  are no longer the contact.
- After the answer the notifications disappear from the other phones of the owner and the siren
  stops; a contact who had been told learns who saw the alarm (and the other way round).
- Alarms close in time are a single case, with a single answer.
- **Settings** of the vehicle, section *If you don't answer an alarm*: the repetition, the contact
  and whether motion alone waits for an answer too (off at first). Removing the contact or the
  repetition needs a recent login; *Seen it* doesn't, because it is urgent.

## Silent tracker

A signal jammer or a tracker torn out show as a silence. The alert goes out when the tracker
hasn't answered for:

- **15 minutes during a trip** (`SILENCE_TRIP_MINUTES`);
- **10 minutes after an alarm**, when the connection broke off suddenly
  (`SILENCE_ALARM_MINUTES`).

Garages and tunnels cause the same silence. When the tracker comes back and its queued points show
an ordinary trip, the place (300 m around) is remembered and trips no longer raise the alert there;
**It's normal here**, in the banner, does the same at once. The places are listed in the settings
of the vehicle, where they can be deleted. A silence after an alarm always alerts, everywhere. The
alert of a tracker unreachable for `OFFLINE_AFTER_HOURS` stays.

## Car carried away

A car on a tow truck or a car carrier moves with its engine off. When after an alarm it is more than
500 m from where it was parked, the notification **Car carried away** arrives, once per parking, and
waits for an answer like the other alarms. The tracker goes on following it past the 15 minutes of the
alarm, with a position every 30 seconds: it stops once the car has stood still for 10 minutes, or
after 6 hours. Not while the anti-theft is paused: a mechanic can move the car.

## Stolen car

On the Live tab of the vehicle, the police icon at the top opens the page **Stolen car** (owner only).
*Report the theft* asks for a confirmation, then:

- the tracker sends the position at least every 15 seconds while moving and **every 15 minutes while
  parked** (30 on the backup battery alone), and ignores the pause of the anti-theft;
- the page shows the route, the last position and the state: *waiting for the tracker* until it
  answers, then active. **A tracker that is asleep starts the next time it wakes up**, within 4 hours if
  there is a network;
- **Create the link** gives the police a page without an account, with the plate, the position and the
  route from the start of the theft, valid up to 72 hours. It stops working when you find the car;
- **Download the report to print** gives a page with plate, chassis number, IMEI, times, route and last
  positions with their address, to attach to the police report. The full route downloads as GPX;
- the route starts from the last parking before the car moved: *Change* moves it.

**Car found** takes the tracker back to its pace; the report stays on the page. Reporting the theft
doesn't need a recent login, because it is urgent; closing it and creating a link do. While the car is
reported stolen, its tracker can't be moved or removed and the anti-theft can't be paused.

Plate and chassis number are entered here or in the *Settings* of the vehicle: only the owner sees them,
and whoever opens a link for the police sees the plate. With a firmware that doesn't know this mode
live tracking is used instead, and the page says to update it.

## Dashboards

Personal dashboards with widgets chosen from a catalog of values (km, costs, tracker data,
deadlines, position) for one or more vehicles; the current one replaces the analysis of
every vehicle and the layout can be sent to friends: see [Custom dashboards](dashboards.md).

## Friends and sharing

- Everyone has a personal code (`ABCDE-FGHJK`, also as a QR code): whoever enters it sends a
  **friend request**, which the other accepts or declines. At most 20 pending requests; the
  code can be regenerated; removing a friend ends the shares between the two.
- The owner shares a device read-only with a friend, forever or until a date and time (quick
  choices from 1 hour to 7 days). The receiver sees name, position, state, speed, last contact
  and expiry: no IMEI, signal, battery, alarms, earlier history or commands. Positions and
  alerts that arrive late are seen only when they are from after the start of the share and
  from the last 24 hours.
- **Temporary links to the position** (*Settings → Temporary links to the position*): for
  someone without an account ("I'm on my way"). The owner creates a link valid 1 to 24 hours,
  with an optional label; the address is shown only when it's created (the server keeps its
  hash). Whoever opens it sees in the browser the name, color and latest position of the
  device, refreshed every 15 seconds, until it ends: no history, tracker data or account. At
  most 5 active links per device; the list shows when each was opened and each can be revoked
  at any time. An expired, revoked or wrong link gives the same *Link expired or revoked*
  page.

## Arrival areas and alerts

- **Areas**: every user sets **circular** areas (50 m - 50 km) or **polygons** (3 to 50
  vertices tapped on the map, up to 50 km: a neighbourhood, a car park, a stretch of road)
  and gets a notification when the device enters (and, if wanted, leaves). Leaving a polygon
  has a margin of 30 m, so an inaccurate GPS point on the border doesn't send double alerts.
  Areas are personal. An area can alert **only at certain times** (days and time range; if
  the end comes before the start it goes past midnight, e.g. 23:00-6:00).
- **Long stop**: alert when the device stays still for more than 1-48 hours outside the areas
  of the user.
- **Speed alert**: a trip above 50-150 km/h (a new driver, a car lent).
- **Moving at certain times**: the device moves on the chosen days and time range (the car at
  night, e.g. 23:00-6:00; every night by default).
- The two trip alerts come **once per trip** (a stop longer than 5 minutes starts another),
  with the time and the place; everyone chooses their own, people it's shared with too, in the
  *Settings* of the device or its menu. Points arriving more than 30 minutes late (the queue of
  a tracker left without network) don't alert.
- **Low battery** of a shared phone: threshold 10-50%.
- **Car battery health** (trackers): average resting voltage of the last 7 days; < 12.2 V weak
  (alert at most every 14 days).

## Trips, log and costs

- **Trip log**: every trip is marked *work* or *personal* with a note; *Trip log of the month*
  downloads a CSV (Italian format with `;` and decimal comma, for Excel) with date, times,
  start, arrival, km, duration, kind, notes, driver and costs, and the totals. A trip across midnight
  counts whole in the day it starts in, also in the statistics, the summary of the month and the
  allowance (up to 24 hours after midnight). The same for every period: the list shows whole the
  trips that *start* in the chosen period. Kind, note and driver follow the trip even when points
  arrived late move its start earlier.
- **Trip costs** (trackers, vehicles and phones): model and **fuel** of the vehicle (petrol,
  diesel, LPG, hybrid, electric), unit of the consumption (*l/100 km* or *km/l*; for electric
  ones *kWh/100 km* or *km/kWh*) and the **histories**: fuel price (or energy price in €/kWh),
  **consumption**, **wear** in €/km and **mileage allowance**. Every value holds from its date
  until the next one; every trip uses the values of the day it started. *Search the ACI
  tables* (under wear and allowance) searches make and model in the cost-per-km tables loaded on
  the server once a year ([ACI tables](../server/aci.md)): tapping the model puts its value in a
  new value to confirm, with its date; when the model isn't there, *Search the web*. The tables
  give the total cost per km, fuel included: that is the proposed allowance, while the wear is
  estimated as that cost less the fuel of the vehicle (consumption times today's price).
- **Mileage allowance**: the euro per km paid back for the business trips (ACI tables or the
  agreement with the company). The trip log of the month adds the *Allowance (€)* column to the
  business trips and their totals; the monthly summary and the dashboards show the total.
- **National average price**: the backend downloads the weekly survey of the Italian ministry
  of the environment (MASE, open data, every Monday) of petrol, diesel and LPG; with *Price
  from the national average* every new week enters the history of the vehicle on its own (a
  price entered by hand on the same day wins). A hybrid follows the average of petrol; there's
  no public average for electric cars: the price is entered by hand or comes from the
  charges.
- **Refuels** (trackers and vehicles, *Analysis → Refuels*): date, litres, amount, odometer
  (the current one proposed), full tank or partial, note. Between two full tanks the **real
  consumption** is the litres put in since the previous full tank (partial ones included)
  divided by the km driven; values outside 1-50 l/100 km don't count. The amount gives the
  price per litre. With *Price and consumption from the refuels* (in the costs, on at first)
  every refuel with an amount adds to the history the price paid from its day and every full
  tank measured the consumption from the previous full tank: they are marked *from the
  refuels*, follow the changes of the refuels and can't be deleted by hand; a value entered by
  hand on the same day wins and the national average stops for 14 days after a refuel with an
  amount.
- **Charges** (electric vehicles): like the refuels, in kWh, with the place (*at home* or
  *charging station*); between two full charges the real consumption in kWh/100 km, from the
  amount the price per kWh. The dashboard metrics in litres skip the electric ones and those in
  kWh count only them.
- **Expenses** (trackers and vehicles, *Analysis → Expenses*): tolls, parking, fines, insurance,
  road tax, maintenance, tyres, washing and other, with amount, date and, if you want, odometer
  and note. At the top **what you really spent** in the year, refuels included, with the cost per
  km (from 100 km up) and its split between fuel, insurance and road tax, maintenance, road and
  the rest; below, month by month. The icon at the top downloads the year as a CSV for a
  spreadsheet. It's a separate account from the *Trip costs*, which are an estimate: the wear of
  the ACI tables already includes maintenance, tyres and insurance, so the two are not added up.
- **Statistics over time**: for 12 months or 26 weeks km (work and personal), driving hours,
  trips and driving score; for trackers also battery health, MB on the SIM and alarms. Daily summary kept 3
  years for trackers and vehicles, 400 days for phones. Points arriving late (queue of a tracker
  left without network, server off for days) recompute their days at the next run of the hourly
  job, whatever the delay.

## Driving style and crashes

- **Driving style** (*Analysis*): every trip has a **score** from 0 to 100 and its **harsh
  manoeuvres** (brakings, accelerations and turns). The score loses 2 points for each harsh
  manoeuvre every 100 km (a trip under 10 km counts as 10 km: one braking in town is not a
  habit) and up to 50 points for the time above 130 km/h. The period shows the average score
  (weighted by the km), the manoeuvres and the crashes; *Trends* the score per month or week;
  the [dashboards](dashboards.md) *Driving style (score)*, *Harsh manoeuvres* and *Crashes*.
- **Trackers**: the accelerometer of the
  [board](../devices/carrier-board.md#6-sensors) detects the
  manoeuvres while the car drives: the acceleration in the plane of the road counts, the bumps
  don't. The tracker records the point after the manoeuvre and the one before, and the server
  tells from the speed whether it was a braking, an acceleration or a turn. **Vehicles with the
  phone**: from the speed change between close positions, less precise.
- **Crashes**: an impact above about 4 g (an accident, a car hitting the parked one) sends at
  once the notification **Possible crash** with the position to the owner and to the people the
  car is shared with, with no settings to silence it; a tap opens the live map. While parked it
  counts when the anti-theft is on: its pause stops it.

## Who drove

- The phone that recognizes a car by its
  [Bluetooth or Android Auto](phone-vehicles.md#recognizing-the-car-by-its-bluetooth) tells the
  server who is at the wheel, also in a car with a tracker or in a friend's car shared with you.
  The trips of that time have the **driver** (*recognized by the phone*).
- In the *Analysis*, tapping the label of a trip, the owner chooses the driver among
  themselves, the people who see the car and their friends; *From the phone of the driver* goes
  back to the recognition. The choice wins over the phone.
- The **Drivers** card of the period shows trips, km and driving score of each one; the trip
  log of the month has the *Driver* column when a driver is known.
- The stays in a car are kept as long as the positions (`RETENTION_DAYS`) and are in the data
  export of the driver.

## Fuel stations and prices

- Every morning the backend downloads the **prices of the fuel stations** published by the
  Italian Ministry of Enterprises and Made in Italy (MIMIT, *Osservaprezzi carburanti*, open
  data): registry and prices reported by the stations for petrol, diesel and LPG, self service
  and served.
- **Nearby fuel stations** (*Refuels*, icon at the top): the stations within 2-20 km of the
  last position of the car with the price of its fuel, the cheapest or the nearest first; a tap
  opens the maps app of the phone (on the web OpenStreetMap). A hybrid shows petrol; there are
  no prices for the electric ones.
- **Price of a refuel**: adding a refuel, when the car stopped at a station that day (within
  150 m) the app proposes it with its self service price; *Use the price* computes the amount
  from the litres and puts the station in the note.
- Turned off with an empty `FUEL_STATIONS_URL` ([installation](../server/install.md)).

## Home screen widget

On Android, in the *Settings* of a device, **Show in the widget** chooses the car of the Car
Tracking widget (one per phone; the widget is added from the home screen). It shows the name,
whether it is moving or stopped and since when, the parking in progress with its end or the
time of the last update, and the alarm of the car's own anti-theft in red. The app updates it
while open, at every position of the car, and when it comes back or goes to the background;
with the [push notifications](../server/push.md) on also **with the app closed**: when the car
is switched off or starts again, an alarm or a crash goes off, a parking starts or ends, the
server sends the phone a silent push and the widget is drawn again (while driving at most one
every 5 minutes). With the [addresses](../server/install.md#addresses) on it also shows where
the car is; a tap opens the page of the car.

## Addresses

With the [addresses](../server/install.md#addresses) on in the server, instead of the
coordinates:

- **Trips** (*Analysis*): from where to where, above the km of every trip; the trip log of the
  month has the *From* and *To* columns with the address (the coordinates where unknown).
- **Live position**: the address under the state, with a GNSS fix (not for the position
  estimated from the cell).
- **Notifications** of alarms, crashes, long stops, speed, hours and parking proposed: the
  address under the text, also in the push notification.
- **Widget** on the home screen.

## Monthly summary

On the 1st of every month, from 8:00 (time zone `TIMEZONE`), a notification with the km, trips
and costs of the month just ended reaches who had trips, refuels or expenses; it's turned off in
**Account → Notification at the start of the month**. The *Monthly summary* page (from the
account or tapping the notification) shows the totals with the change on the month before,
every vehicle (km, trips, driving time, work km, costs, mileage allowance, refuels or charges
and real consumption, data on the SIM, alarms) and the deadlines near or overdue (with the
expected day for those by km); the arrows change month (up to 3 years
back), the current month goes up to today.

## Deadlines and maintenance

For trackers and [vehicles without a tracker](phone-vehicles.md): odometer (enter the
dashboard reading, then it follows the km of the trips; correct it when needed), standard
deadlines (service and tyres by km, inspection, insurance and road tax by date) or custom ones
(emission check, extinguisher...), recurring or one-off, with their state (ok / near /
overdue), *Done* (recurring ones move forward; with the amount the expense is recorded too) and the
history of the work, each with its receipt. Alert when the
chosen days or km are left and at the deadline.

For the deadlines by km the app shows the **expected day**, from the average km a day of the
last 60 days (at least 14 days of data are needed; beyond 3 years it isn't shown): "in 900 km
(expected around 4 December)". The expected day appears in the alerts and in the monthly
summary too, and a deadline becomes *near* also when the expected day falls within the reminder
days.

## Documents and receipts

For trackers and [vehicles without a tracker](phone-vehicles.md), from *Analysis → Documents*:
registration, insurance policy, road tax, inspection, receipts and more, under the plate of the
vehicle.

- A document is a photo (from the camera in the Android app, from the gallery or from a file) or a
  **PDF**, up to 8 MB; 200 MB in all per user. Photos are made smaller before they are sent and
  stay readable.
- With an **expiry** and *Remind me* the date goes among the [deadlines](#deadlines-and-maintenance)
  of the vehicle, with the same alerts.
- **Receipts** can also be attached from an expense, a refuel or a work in the history of the
  deadlines.
- **Only the owner** sees them, never the people the vehicle is shared with. On the server they are
  [encrypted](../reference/security.md); the app keeps no copy: without a network they don't open.
- *Export my data* holds the list of the documents; the files are downloaded one by one.

The entry isn't there if the server has no [folder for the documents](../server/install.md#documents).

## Parking

For trackers and vehicles, from the panel of the live map (*Park*):

- the place is the latest position of the vehicle, marked on the map with a **P**;
- the **end of the ticket** is optional (up to 31 days): with it a **reminder** arrives 0 to 60
  minutes before and a notice when it ends; without it (paid by the minute, e.g. Telepass or an
  app) only the place is kept;
- a note (level, spot, color of the lines);
- the parking ends by itself when the vehicle leaves (moving faster than 10 km/h 2 minutes
  after the start) or with *End parking*; ended parkings are deleted after 30 days.

With *Settings → Suggest the parking at ignition off* (trackers) a notification at ignition off
suggests setting it, at most once every 10 minutes and not while one is active. For
[vehicles without a tracker](phone-vehicles.md#when-you-get-out-of-the-car) *Suggest the
parking when you get out* does the same when the phone leaves the car (Bluetooth or Android
Auto disconnected for more than 2 minutes), where the car was last seen. If the backend
was down at the end and more than 60 minutes have passed, the notice doesn't arrive late.

## Your data

*Export my data* downloads a JSON with profile, sign-ins, friends, devices with positions,
areas, notifications, costs, refuels, expenses, parkings, thefts and temporary links. *Delete account* deletes phones, vehicles,
positions, shares, friends, areas and notifications; trackers become free again and can be
paired again with the code on their label. The lldap user stays: the administrator of the user
management deletes it, or removes it from the group.

## Recent login and new logins

Sensitive operations need a login of the last 15 minutes: pausing the anti-theft, turning
alarms and alerts off or less strict (a higher speed, a longer stop, other hours), an area with
notifications deleted, moved or silenced, removing a tracker, phone or vehicle, a new share, a
removed one or a changed end of one, leaving a share, removing a friend with their shares, a new
temporary link or one for the police, a theft closed, closing other sessions, deleting the account, moving the tracker to another vehicle,
installing a firmware, turning the notifications of a device off (and, for the administrators,
blocking or deleting a user, deleting a firmware). What counts is the last time you entered password and second factor at
Authelia: a login where Authelia recognized you without asking anything isn't enough. With an
older login the app asks to log in again at Authelia: in the Android app the operation goes on
by itself when back; on the web the page goes through Authelia and the operation has to be
repeated when back.

Every new login to the account sends the notification **New login**, with browser or phone
(web or app) and time: if it wasn't you, tapping it opens *Account*, where you end the session
in *Active sessions* (and change the password at Authelia).
