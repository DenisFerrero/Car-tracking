# Phone and vehicles without a tracker

## The phone as a tracker

*Devices → Add → This phone*: without hardware, the phone shares its position and becomes a
device like the others (sharing with friends, arrival areas, history). Android app only (the
browser can't send the position in the background).

- Foreground service with a persistent notification, in a separate isolate: it goes on with
  the app closed and, with the location allowed «All the time», restarts after a reboot.
- A point every 15 s or 20 m; when still the latest position every 5 minutes; battery level of
  the phone visible to friends; *Pause 1 hour* from the app or the notification, which goes on
  even if the phone or the service restarts.
- It stops with the logout, when the session has expired or was closed elsewhere (as the app
  opens) and when the server is changed; it starts again with the login. Without network it goes
  on instead: the points wait in the queue.
- Upload with an **upload token** of the phone, not the session: it's valid only for the
  positions of that phone, changes at every start of the sharing, ends with the session
  that asked for it when you close that, and stays in the encrypted
  storage of the system; neither the token nor the queue go into the Android backups. Points
  taken without a network stay in a queue (up to 2000, also in a file of the app: they aren't
  lost when the phone restarts, the app is updated or the system stops the service) and leave
  in batches; an upload without answer is given up after 30 seconds and the queue is tried
  again by itself, waiting longer each time up to 5 minutes. Only a batch the server finds invalid
  is dropped; with any other error it stays in the queue. Stopping the sharing deletes the queue not sent.
- Values out of range (on a plane the GPS also reads 900 km/h and 11,000 m): the speed stops at
  400 km/h and the altitude becomes unknown; a point with impossible coordinates is dropped
  alone, the rest of the batch arrives anyway.
- Personal positions are kept for `PHONE_RETENTION_DAYS` days.

## Sharing as a person or from the vehicle

On the *This phone* screen the **Share as** section offers:

- **Myself**: the position of the person, seen by friends.
- **One of your vehicles**: the positions become the car's. The personal position stays at
  the last point, the car records the trip.

The choice can change at any time, also while sharing, and stays for the next times. Points
queued without a network keep the choice made when they were taken. *Add vehicle* creates a
vehicle and chooses it at once.

### Recognizing the car by its Bluetooth

Under the choices, **Recognize the car by its Bluetooth** links the Bluetooth of a car to a
vehicle: *Link the Bluetooth of a car* lists the devices already paired with the phone (car
audio first), then asks for the vehicle when there is more than one. While the phone is
connected to that Bluetooth the positions go to that vehicle, without touching anything;
disconnected they go back to the choice above. A pause ends when the car is recognized.

- One row per car: with more cars, each brings its trips to its vehicle. A Bluetooth linked
  again to another vehicle replaces the link before; *Unlink* removes it. Deleting the vehicle
  removes its links too.
- It comes before Android Auto: with the Bluetooth of a linked car connected, the Android Auto
  choice doesn't count.
- It works without Android Auto too and with the app closed (the background service hears the
  connection), while the phone is sharing.
- On Android 12 and later it asks for the **Nearby devices** permission. The Bluetooth
  addresses stay on the phone: they don't go to the server.
- The car must be paired first in the Bluetooth settings of the phone; the connected devices
  count (hands-free or audio), headphones connected at the same time don't matter.
- **A car with a tracker or a friend's car**: the Bluetooth (and Android Auto) can be linked to
  a tracker or to a vehicle shared with you too. In that car the phone sends no positions (the
  tracker has its own, a shared vehicle is only seen): it only tells the server you are at the
  wheel, and the trips of that time have you as their [driver](features.md#who-drove). In your
  own vehicles too the phone marks you as the driver.

### With Android Auto

Under the Bluetooth, **With Android Auto** picks a vehicle for the car: while the phone is
connected to Android Auto (wired or wireless) the positions go to that vehicle, without
touching anything; disconnected they go back to the choice above. A pause ends when Android
Auto connects: in the car the positions are the car's. *No change* turns it off.

- It works while the phone is sharing, with the app closed too: the background service hears
  the connection.
- The app shows nothing on the screen of the car and needs no Google Play: it only reads from
  Android Auto whether it is connected (the same information as `CarConnection` of the
  Android for Cars library), on the phone with Android Auto installed.
- With more cars, the vehicle chosen here gets the trips of all those with Android Auto: to
  tell them apart, link the Bluetooth of each, which comes first.

### Sharing only in the car

**Share only in the car** (under Android Auto, when there is a linked Bluetooth or a vehicle
for Android Auto): outside the car the phone sends no positions and the **GPS stays off**;
when it recognizes the car it resumes by itself and the positions go to its vehicle, getting
out it stops again. Start the sharing once: then there's nothing more to touch.

- The sharing stays on with its persistent notification (*Waiting for the car: GPS off*): the
  background service hears the Bluetooth and Android Auto, with the app closed too and after a
  reboot. Android doesn't let a closed app start the location reliably, so the service stays
  on, without the GPS.
- Meanwhile friends don't see the position of the person: after the last point the phone looks
  still, then unreachable.
- It turns off by itself when nothing is left to recognize the car (no linked Bluetooth and no
  vehicle for Android Auto).

### When you get out of the car

When the phone stays disconnected for more than 2 minutes from the car it recognized
(Bluetooth or Android Auto), the app tells the server along with the last points; if
**Suggest the parking when you get out** is on in the *Settings* of the vehicle, a
notification suggests the [parking](features.md#parking) where the car was last seen. A short
drop of the Bluetooth (traffic lights, the engine off and on at the petrol station) doesn't
count; as for the trackers, at most one suggestion every 10 minutes and none while a parking
is active.

## Vehicles without a tracker

*Devices → Add → Vehicle without a tracker* (also from the browser): name, model, fuel and
color. A vehicle is a device of the user fed by the phone of the owner while sharing from it.

| Feature | Vehicle from the phone | Tracker |
| :--- | :---: | :---: |
| Realtime position, history, trips, export | ✓ (only while the phone is on board and shares from the vehicle) | ✓ always |
| Trip costs with fuel, national average price | ✓ | ✓ |
| Work / personal trip log | ✓ | ✓ |
| Odometer and deadlines (service, inspection, road tax...) | ✓ | ✓ |
| Statistics over time (km, hours, trips) | ✓ | ✓ |
| Arrival areas, long stop, sharing with friends | ✓ | ✓ |
| «Walk there» to the parked car | ✓ (latest recorded position) | ✓ |
| Anti-theft, movement and lift alarms, power cut | ✗ (the phone doesn't stay in the car) | ✓ |
| Commands (Live, Locate, Pause anti-theft) | ✗ | ✓ |
| Signal, satellites, battery voltage, coverage, SIM data | ✗ | ✓ |
| Firmware updates | ✗ | ✓ |

- A vehicle is never «unreachable»: without a phone on board it's simply parked.
- Trips are split as for phones: a stop longer than 5 minutes ends the trip.
- Only the owner of both the vehicle and the phone can share from the vehicle; at most 10
  vehicles per user.
- The positions of the vehicle are kept for `RETENTION_DAYS` days like the trackers': they're
  data of the car, not of the person.
- Deleting the vehicle deletes history, costs, deadlines, areas and shares.
- A vehicle can receive a tracker later: the pairing asks for the vehicle and its data stay.
  The same way a tracker moves to another vehicle and the previous one stays, archived if you
  like ([New tracker](../devices/new-device.md#moving-the-tracker-to-another-vehicle)).

!!! tip "Several people in the same car"
    The vehicle can be shared read-only, but only the owner can feed it from their phone. For a
    family car driven by several people a tracker is the better choice.
