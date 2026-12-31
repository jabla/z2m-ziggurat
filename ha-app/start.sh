#!/usr/bin/env bashio
# Runs before the official start script, which passes the mqtt options to Zigbee2MQTT

# Fails if the Supervisor does not answer yet
bashio::config.require 'data_path'

# Not called "port": the official script would pass that option on too
if bashio::config.has_value 'serial.network'; then
    ZIGBEE2MQTT_CONFIG_SERIAL_PORT=$(bashio::config 'serial.network')
elif bashio::config.has_value 'serial.stick'; then
    ZIGBEE2MQTT_CONFIG_SERIAL_PORT=$(bashio::config 'serial.stick')
else
    bashio::exit.nok "No Zigbee radio chosen. Open the Configuration tab of this app, choose your stick under 'Zigbee radio', save and start the app again."
fi
export ZIGBEE2MQTT_CONFIG_SERIAL_PORT

# Zigbee2MQTT ends without its broker, which may start later. Address is in the options or in configuration.yaml:
# first start writes the broker app's address there.
if bashio::config.has_value 'mqtt.server'; then
    server=$(bashio::config 'mqtt.server')
else
    server=$(grep -m1 -E '(^|[ {])server:' "$(bashio::config 'data_path')/configuration.yaml" 2>/dev/null || true)
fi
trap 'exit 0' TERM
if [[ -z "$server" || "$server" == *core-mosquitto* ]]; then
    known() { curl -sf -o /dev/null -H "Authorization: Bearer ${SUPERVISOR_TOKEN:-}" "${SUPERVISOR_API:-http://supervisor}/services/mqtt"; }
    help="Install and start the app 'Mosquitto broker' or enter your own broker on the Configuration tab"
    known || bashio::log.warning "No MQTT broker yet, waiting for 10 minutes. ${help}."
    tries=0
    until known; do
        [ $((tries += 1)) -le 300 ] || bashio::exit.nok "No MQTT broker found. ${help}. Then start this app again."
        sleep 2
    done
    server="mqtt://$(bashio::services 'mqtt' 'host'):$(bashio::services 'mqtt' 'port')"
fi
if [[ "$server" =~ (mqtts?)://([^:/\"\'\ ]+)(:([0-9]+))? ]]; then
    host=${BASH_REMATCH[2]} port=${BASH_REMATCH[4]}
    [ -n "$port" ] || port=$([ "${BASH_REMATCH[1]}" = mqtts ] && echo 8883 || echo 1883)
    if ! nc -z -w 1 "$host" "$port"; then
        bashio::log.info "Waiting for the MQTT broker at ${host}:${port}"
        # If it stays away, Zigbee2MQTT reports the error itself
        end=$((SECONDS + 120))
        until nc -z -w 1 "$host" "$port" || [ $SECONDS -ge $end ]; do sleep 1; done
        # Broker app publishes its login a moment after it opens its port
        sleep 2
    fi
    # Login may have changed: official script must ask for it again
    bashio::cache.flush_all
fi

exec /docker-entrypoint.sh
