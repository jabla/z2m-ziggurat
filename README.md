# z2m-ziggurat

> [!WARNING]
> Experimental.

This project integrates [Ziggurat](https://github.com/zigpy/ziggurat) into Zigbee2MQTT. It comes in two forms, depending on your setup:

- **[Home Assistant OS](#home-assistant):** a thin wrapper around the Zigbee2MQTT app that adds Ziggurat.
- **[Docker](#docker) and [other installations](#other-installations):** an [adapter file](https://github.com/jabla/z2m-ziggurat/releases) that contains Ziggurat. An environment variable loads it, your Zigbee2MQTT stays unchanged.

The first goal is that Zigbee2MQTT can load adapter files itself. Then the wrapper is no longer needed.

## Setup

### Sticks

Flash your stick first:

| Stick | OpenThread RCP firmware |
| --- | --- |
| Sonoff ZBDongle-E | [Flash "OpenThread RCP" in the browser](https://dongle.sonoff.tech/sonoff-dongle-flasher/) (460800 baud) |
| Sonoff ZBDongle-P | [Draft firmware](https://github.com/Koenkk/ot-ti/pull/4) (command line only) |
| Boards with ESP32-C6 | [Flash in the browser](https://jabla.github.io/esp32-zigbee-on-host/) |
| Boards with nRF52840 | [Build it yourself](https://github.com/openthread/ot-nrf528xx/blob/main/src/nrf52840/README.md) (command line only) |

Other sticks with OpenThread RCP firmware should work too. [Reports welcome](https://github.com/jabla/z2m-ziggurat/issues).

### Home Assistant

[![Add the app repository to my Home Assistant](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fjabla%2Fz2m-ziggurat)

1. Press the button or add `https://github.com/jabla/z2m-ziggurat` to the repositories of the app store.
2. Install **Zigbee2MQTT with Ziggurat**.
3. Choose your stick on the **Configuration** tab under **Zigbee radio** and save.
4. Start the app. It needs an MQTT broker, for example the **Mosquitto broker** app.

### Docker

Put `z2m-ziggurat.mjs` from the [releases](https://github.com/jabla/z2m-ziggurat/releases) into the folder `data`. Save this as `compose.yaml` next to `data`, fill in stick and broker, then run `docker compose up -d`:

```yaml
services:
  zigbee2mqtt:
    image: koenkk/zigbee2mqtt
    restart: unless-stopped
    ports:
      - 8080:8080
    devices:
      - source: /dev/serial/by-id/YOUR-STICK
        target: /dev/ttyACM0
        permissions: rwm
    volumes:
      - ./data:/app/data
    environment:
      NODE_OPTIONS: --import /app/data/z2m-ziggurat.mjs
      Z2M_ONBOARD_NO_SERVER: 1
      Z2M_WATCHDOG: default
      TZ: Etc/UTC
      ZIGBEE2MQTT_CONFIG_SERIAL_PORT: /dev/ttyACM0
      ZIGBEE2MQTT_CONFIG_MQTT_SERVER: mqtt://YOUR-BROKER-IP:1883
      ZIGBEE2MQTT_CONFIG_FRONTEND_ENABLED: "true"
      ZIGBEE2MQTT_CONFIG_HOMEASSISTANT_ENABLED: "true"
```

Web interface: port 8080.

- Broker with login: add `ZIGBEE2MQTT_CONFIG_MQTT_USER` and `ZIGBEE2MQTT_CONFIG_MQTT_PASSWORD`
- Radio in the network: remove `devices` and set `ZIGBEE2MQTT_CONFIG_SERIAL_PORT: tcp://YOUR-RADIO-IP:6638`

### Other installations

For Zigbee2MQTT without Docker, for example in a Proxmox container. Needs Zigbee2MQTT 2.14.3+ and Node 24+.

Download `z2m-ziggurat.mjs` from the [releases](https://github.com/jabla/z2m-ziggurat/releases). Then run `systemctl edit zigbee2mqtt` and add:

```ini
[Service]
Environment="NODE_OPTIONS=--import /path/to/z2m-ziggurat.mjs"
```

Enter your stick as the port, on the setup page or in `configuration.yaml`:

```yaml
serial:
  port: /dev/serial/by-id/YOUR-STICK
```

Then restart Zigbee2MQTT.

### Check the download

Adapter and app are signed by the build workflow. Check them:

```sh
gh attestation verify z2m-ziggurat.mjs --repo jabla/z2m-ziggurat
gh attestation verify oci://ghcr.io/jabla/z2m-ziggurat-ha-app:VERSION --repo jabla/z2m-ziggurat
```

## Migration

An existing Zigbee2MQTT network moves over without new pairing.

1. Stop Zigbee2MQTT and keep it off. In Home Assistant turn off **Start on boot** of the old app.
2. Back up the data folder.
3. Flash the stick, see [Sticks](#sticks).
4. Start Zigbee2MQTT with Ziggurat on the same data folder. The Home Assistant app does this by itself.

## Logs

Ziggurat logs into Zigbee2MQTT's log under `zh:ziggurat`. For more set `ZIGGURAT_LOG=debug` and Zigbee2MQTT's `log_level: debug`.

## Known limits

- No migration from `zboss` and `zigate` adapters
- Green Power switches only work through a Zigbee router
- No Touchlink

## License

[MIT](LICENSE). The adapter file also contains Ziggurat (Apache-2.0) and other projects, the Home Assistant app also Zigbee2MQTT (GPL-3.0).

The way it hooks into Zigbee2MQTT is inspired by SMLIGHT's [zerostack-adapter](https://github.com/smlight-tech/zerostack-adapter).
