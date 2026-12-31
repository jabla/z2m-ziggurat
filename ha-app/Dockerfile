# Official Zigbee2MQTT app has one image per architecture
FROM ghcr.io/zigbee2mqtt/zigbee2mqtt-amd64:2.14.4-1@sha256:7384a8ec2aa1c0347fad56893e4d48971667f45d3df325d48993a0942967e45a AS amd64
FROM ghcr.io/zigbee2mqtt/zigbee2mqtt-aarch64:2.14.4-1@sha256:0f4229a3e0c1419d88bbb1d6f67225906b4b2480b998d4978f17891138a9f3f8 AS arm64

FROM ${TARGETARCH}
COPY z2m-ziggurat.mjs /opt/z2m-ziggurat.mjs
COPY --chmod=755 start.sh /start.sh
# No setup page: app options are enough
ENV NODE_OPTIONS="--import /opt/z2m-ziggurat.mjs" Z2M_ONBOARD_NO_SERVER=1
# Restarts Zigbee2MQTT when the radio was gone
ENV Z2M_WATCHDOG=default
# Official check takes watchdog pauses for a hanging app: Home Assistant would give up on it.
# Without any check the app would never count as started.
HEALTHCHECK --interval=1h --start-period=30s --start-interval=1s CMD ["true"]
ENTRYPOINT ["/sbin/tini", "--", "/start.sh"]
LABEL org.opencontainers.image.source=https://github.com/jabla/z2m-ziggurat
