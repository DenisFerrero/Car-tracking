# Flash encryption

Security features of the ESP32 that are **not active** in the current firmware: this page
describes what they would protect, the risks and the steps to enable them on a tracker. They
are irreversible (eFuses): try them on a test board first.

## What is in the flash

Whoever holds the tracker (it's in the car) can read its flash from the USB port with
`esptool.py read_flash`, without opening the module:

| Data | Where | What it allows |
| :--- | :--- | :--- |
| `DEVICE_KEY` | NVS (and in the image of personal builds, from `secrets.h`) | Posing as that tracker, reading its frames recorded on the network |
| WiFi, APN, SIM PIN | NVS and image of personal builds | Joining the home WiFi (WiFi variant) |
| Offline queue | LittleFS | The latest positions not sent yet |

The key is different for every tracker: the other ones stay safe, and the
[signed images](signing.md) still prevent installing a non-official firmware remotely. From the
USB port instead any firmware can always be written.

## The three features

**Flash encryption.** The content of the flash is encrypted with AES-256 with a key generated
by the chip at the first boot and locked in the eFuses (readable neither by software nor by
`esptool`). The CPU reads plain data transparently; from the USB port only the ciphertext can
be read. Two modes:

- *Development*: the flash can still be rewritten over USB with images encrypted on the PC,
  and the encryption can be turned off and on again at most three times in the life of the
  chip;
- *Release*: encrypted and decrypted download over USB disabled, JTAG off; forever.

Encrypted are the bootloader, the partition table, the apps (those written by an OTA update
too) and the data partitions marked `encrypted`. **NVS isn't** (its format doesn't allow it):
it needs the next feature.

**NVS encryption.** The NVS entries (`DEVICE_KEY`, WiFi, APN) are encrypted with keys kept in
an `nvs_keys` partition, itself protected by the flash encryption.

**Secure / disabled download mode.** The ROM bootloader takes commands from the USB port even
with an encrypted flash (erase, encrypted write in development). On the classic ESP32 (the
LilyGO T-Call A7670 board) the *Secure Download Mode* of the newer chips doesn't exist: the
download over USB can only be **disabled forever** (eFuse `UART_DOWNLOAD_DIS`, chip revision 3
or later). Afterwards the board updates only over the air: a firmware that doesn't connect to
the server can no longer be replaced.

As a complement there is **Secure Boot v2** (RSA signature of bootloader and apps checked by
the chip at every boot): it prevents booting an unsigned firmware over USB too. It uses its
own key, different from the one of the [signed images](signing.md).

## Risks

- **Irreversible**: eFuses burn only once. A mistake (key lost, release mode enabled on a
  firmware that doesn't connect) makes the board useless or updatable only as it is.
- **Own builds**: the official images of the pipeline (`arduino-cli`, precompiled libraries of
  the Arduino core) don't enable these features and don't read an encrypted NVS. A tracker
  with NVS encryption takes only builds made with ESP-IDF (Arduino as a component) and the same
  configuration: no updates from the GitHub releases.
- **Slow first boot**: the bootloader encrypts the flash in place (about a minute); cutting
  the power at that moment can ruin the board.
- **Data not recoverable**: with the key in the eFuses a flash read by hand is useless even to
  its owner; there is no way to decrypt it outside the chip.

## Steps

1. **Chip**: `esptool.py --port COM5 chip_id` (it takes an *ESP32-D0WD-V3*, revision 3, to
   disable the download over USB) and `espefuse.py --port COM5 summary` (no security eFuse
   burnt yet: `FLASH_CRYPT_CNT` = 0).
2. **ESP-IDF project** with Arduino as a component (`arduino-esp32` of the same version as the
   core, 3.3.x) and the sources of `firmware/`, then `idf.py menuconfig`:
    - *Security features → Enable flash encryption on boot*, **Development** mode;
    - *Component config → NVS → Enable NVS encryption*;
    - own partition table: the same app partitions as today, `nvs_keys` (type `data`, subtype
      `nvs_keys`, 4 KB, `encrypted`) and the `encrypted` flag on the data partition of the
      offline queue.
3. **First installation** over USB (`idf.py flash`) of the build with `secrets.h`; at the first
   boot the bootloader generates the key, encrypts the flash and restarts. Check: the serial
   monitor shows *Flash encryption mode: DEVELOPMENT*, `espefuse.py summary` has an odd
   `FLASH_CRYPT_CNT`.
4. **Tests in development**: connection to the server, offline queue, an OTA update with a
   build of the same project (the write to the OTA slot is encrypted on its own). A new
   installation over USB uses `idf.py encrypted-flash`.
5. **Release mode** when everything works: in the configuration *Enable flash encryption on
   boot → Release*, and *UART ROM download mode → Permanently disabled*. Install over USB (the
   last time) the image with these options: at the first boot it burns the eFuses. From here
   on only OTA.

References: Espressif documentation *Flash Encryption*, *NVS Encryption*, *Secure Boot v2* and
*Security Features Enablement Workflows* for the ESP32 in the ESP-IDF version of the core.
