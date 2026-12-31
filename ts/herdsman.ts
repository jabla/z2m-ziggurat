// Taken from the running zigbee-herdsman: adapter must extend the host's own classes
import {realpathSync} from "node:fs";
import type * as Index from "zigbee-herdsman";
import type * as AdapterModule from "zigbee-herdsman/dist/adapter/adapter.js";
import type * as DiscoveryModule from "zigbee-herdsman/dist/adapter/adapterDiscovery.js";
import type * as TransportModule from "zigbee-herdsman/dist/adapter/transport.js";
import type {Logger} from "zigbee-herdsman/dist/utils/logger.js";

export interface Host {
    readonly Adapter: typeof AdapterModule.Adapter;
    readonly AdapterTransport: typeof TransportModule.AdapterTransport;
    /** Read anew every time: host replaces its logger when it starts. */
    readonly logger: Logger;
    readonly Zcl: typeof Index.Zcl;
    readonly Zdo: typeof Index.Zdo;
    readonly ZSpec: typeof Index.ZSpec;
    /** Without it only the configuration can turn hardware flow control on. */
    readonly matchUsbAdapter?: typeof DiscoveryModule.matchUsbAdapter;
}

export let Adapter: Host["Adapter"];
export let AdapterTransport: Host["AdapterTransport"];
export let Zcl: Host["Zcl"];
export let Zdo: Host["Zdo"];
export let ZSpec: Host["ZSpec"];
export let log: Pick<Host, "logger">;
let matchUsbAdapter: Host["matchUsbAdapter"];

/** Must run before adapter.ts is evaluated: it extends the host's class. */
export function use(host: Host): void {
    ({Adapter, AdapterTransport, Zcl, Zdo, ZSpec, matchUsbAdapter} = host);
    log = host;
}

/** Known to herdsman as a stick with hardware flow control. Errors must not stop a start. */
export async function needsFlowControl(path: string): Promise<boolean> {
    try {
        // Compares real paths, not by-id links
        const stick = await matchUsbAdapter?.("ember", realpathSync(path));
        return stick ? stick.options?.rtscts === true : false;
    } catch {
        return false;
    }
}
