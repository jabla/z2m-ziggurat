// Fakes for scripts/start-test.sh: a radio and, for the Home Assistant app, the Supervisor
import {createServer} from "node:http";
import {Rcp} from "../test/rcp.ts";

const radio = new Rcp();
radio.port = 6638;
const address = await radio.listen();

const answers = {
    "/addons/self/options/config": {data_path: "/config/zigbee2mqtt", serial: {network: address}, mqtt: {}},
    "/services/mqtt": {host: "127.0.0.1", port: 1883, ssl: false},
};
createServer((request, response) => {
    response.end(JSON.stringify({result: "ok", data: answers[request.url] ?? {}}));
}).listen(6639, "127.0.0.1", () => console.log("ready"));
