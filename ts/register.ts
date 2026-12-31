// For a start with node --import
import {createRequire} from "node:module";
import {dirname, resolve} from "node:path";
import type * as Index from "zigbee-herdsman";
import type * as AdapterModule from "zigbee-herdsman/dist/adapter/adapter.js";
import type * as DiscoveryModule from "zigbee-herdsman/dist/adapter/adapterDiscovery.js";
import type * as TransportModule from "zigbee-herdsman/dist/adapter/transport.js";
import type * as LoggerModule from "zigbee-herdsman/dist/utils/logger.js";
import type {Host} from "./herdsman.js";

type Options = Parameters<Host["Adapter"]["create"]>;
export type Create = (host: Host, ...options: Options) => Promise<AdapterModule.Adapter>;

/** zigbee-herdsman of the running program. */
export function findHost(): Host {
    const require = createRequire(import.meta.url);
    const paths = [dirname(resolve(process.argv[1] ?? "")), process.cwd()];
    const load = <T>(name: string): T => {
        let file: string;
        try {
            file = require.resolve(name, {paths});
        } catch {
            throw new Error(`z2m-ziggurat needs Zigbee2MQTT 2.14.3 or later: no ${name} in ${paths.join(" or ")}`);
        }
        return require(file) as T;
    };
    const {Zcl, Zdo, ZSpec} = load<typeof Index>("zigbee-herdsman");
    const {Adapter} = load<typeof AdapterModule>("zigbee-herdsman/dist/adapter/adapter.js");
    const {AdapterTransport} = load<typeof TransportModule>("zigbee-herdsman/dist/adapter/transport.js");
    const log = load<typeof LoggerModule>("zigbee-herdsman/dist/utils/logger.js");
    return {
        Adapter,
        AdapterTransport,
        Zcl,
        Zdo,
        ZSpec,
        // Loaded only when needed: start goes on without it
        matchUsbAdapter: async (...stick) =>
            await load<typeof DiscoveryModule>("zigbee-herdsman/dist/adapter/adapterDiscovery.js").matchUsbAdapter(...stick),
        get logger() {
            return log.logger;
        },
    };
}

/** herdsman's list of adapters is fixed: replace `Adapter.create`. */
export function register(host: Host, ours: Create): void {
    host.Adapter.create = async (...options) => await ours(host, ...options);
}
