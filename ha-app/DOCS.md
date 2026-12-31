# Zigbee2MQTT with Ziggurat

Zigbee2MQTT with [Ziggurat](https://github.com/zigpy/ziggurat), an open Zigbee stack in Rust. Needs a stick with [OpenThread RCP firmware](https://github.com/jabla/z2m-ziggurat#sticks).

## Start

1. Install and start the **Mosquitto broker** app, then confirm the MQTT integration.
2. Choose your stick on the **Configuration** tab under **Zigbee radio** and save.
3. Start the app.

All other settings are in the web interface of Zigbee2MQTT.

## Migration

Your devices and settings stay, no new pairing.

1. Stop the old Zigbee2MQTT app and turn off its **Start on boot**. Never run both.
2. Back up Home Assistant.
3. Flash the stick with [OpenThread RCP firmware](https://github.com/jabla/z2m-ziggurat#sticks).
4. Choose the stick and start this app.

## Problems

The **Log** tab shows the reason. If that does not help, [open an issue](https://github.com/jabla/z2m-ziggurat/issues).
