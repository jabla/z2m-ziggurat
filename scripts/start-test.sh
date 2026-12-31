#!/bin/sh
# Starts an image with fake radio and MQTT broker, waits for Zigbee2MQTT, stops it. Needs docker or podman.
# usage: scripts/start-test.sh IMAGE [more arguments for docker run]
set -eu

image=$1
shift
repo=$(cd "$(dirname "$0")/.." && pwd)
docker=$(command -v docker || command -v podman)
name=z2m-start-test-$$

finish() {
    status=$?
    for part in broker fakes z2m; do
        [ $status = 0 ] || { echo "--- $part"; "$docker" logs "$name-$part" 2>&1 || true; }
    done
    for part in z2m fakes broker; do
        "$docker" rm -f -v "$name-$part" > /dev/null 2>&1 || true
    done
    [ $status = 0 ] || echo "--- $image: FAILED"
}
trap finish EXIT
trap 'exit 1' INT TERM

run() {
    part=$1
    shift
    "$docker" run -d --name "$name-$part" "$@" > /dev/null
}

wait_for() {
    seconds=0
    until "$docker" logs "$name-$1" 2>&1 | grep -q "$2"; do
        [ "$("$docker" inspect -f '{{.State.Running}}' "$name-$1")" = true ] || return 1
        [ $((seconds += 1)) -le 60 ] || return 1
        sleep 1
    done
}

run broker docker.io/library/eclipse-mosquitto:2 mosquitto -c /mosquitto-no-auth.conf
# All three share 127.0.0.1
run fakes --network "container:$name-broker" --stop-signal KILL -v "$repo:/repo:ro" -e NODE_OPTIONS= --entrypoint node \
    "$image" /repo/scripts/start-test.mjs
wait_for fakes ready
if [ "$("$docker" image inspect -f '{{index .Config.Labels "io.hass.type"}}' "$image")" = addon ]; then
    set -- -e SUPERVISOR_API=http://127.0.0.1:6639 "$@"
else
    set -- -e ZIGBEE2MQTT_CONFIG_SERIAL_PORT=tcp://127.0.0.1:6638 -e ZIGBEE2MQTT_CONFIG_MQTT_SERVER=mqtt://127.0.0.1:1883 "$@"
fi
run z2m --network "container:$name-broker" "$@" "$image"
wait_for z2m "Zigbee2MQTT started!"

"$docker" stop -t 20 "$name-z2m" > /dev/null
[ "$("$docker" inspect -f '{{.State.ExitCode}}' "$name-z2m")" = 0 ]
"$docker" logs "$name-z2m" 2>&1 | grep -q "Stopped Zigbee2MQTT"
echo "$image: started after $seconds s and stopped"
