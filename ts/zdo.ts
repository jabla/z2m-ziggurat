// Ziggurat answers ZDO requests to the coordinator only over the air (crates/ziggurat-zigbee/src/zdp).
// Same answers here for what the host asks.
import {eui64, readEui64, u8, u16} from "./protocol.js";

export interface Endpoint {
    endpoint: number;
    profile: number;
    device: number;
    input: number[];
    output: number[];
}

/** As herdsman registers them on a ConBee: Home Automation and Green Power. */
export const ENDPOINTS: Endpoint[] = [
    {endpoint: 1, profile: 0x0104, device: 0x0005, input: [0x0000, 0x0006, 0x000a, 0x0019, 0x0501], output: [0x0001, 0x0020, 0x0500, 0x0502]},
    {endpoint: 242, profile: 0xa1e0, device: 0x0064, input: [], output: [0x0021]},
];

export interface Neighbor {
    ieee: string;
    networkAddress: number;
    type: "router" | "endDevice";
    listening: boolean;
    child: boolean;
    /** 0 if unknown. */
    linkquality: number;
}

export interface Child {
    ieee: string;
    networkAddress: number;
    type: "router" | "endDevice" | undefined;
    listening: boolean;
}

export interface Route {
    destination: number;
    nextHop: number;
}

export interface Address {
    ieee: string;
    networkAddress: number;
}

export interface OwnTables {
    /** As on the wire. */
    extendedPanId: Buffer;
    endpoints: Endpoint[];
    neighbors: Neighbor[];
    routes: Route[];
}

const Cluster = {
    SimpleDesc: 0x0004,
    ActiveEp: 0x0005,
    MgmtLqi: 0x0031,
    MgmtRtg: 0x0032,
    MgmtNwkUpdate: 0x0038,
} as const;
const RESPONSE = 0x8000;
const Status = {Success: 0x00, InvalidEndpoint: 0x82, NotActive: 0x83, NotSupported: 0x84} as const;

const OWN_ADDRESS = 0x0000;
const MAX_ASDU = 96;
/** Per answer. Host asks for the rest with the start index. */
const LQI_RECORDS = 2;
const LISTENING = 0x08;
/** Bytes of a node descriptor. */
const NODE_DESCRIPTOR_SIZE = 13;

/** Minimum, with the transaction sequence number. */
const REQUEST_SIZE: Record<number, number> = {
    [Cluster.SimpleDesc]: 4,
    [Cluster.ActiveEp]: 3,
    [Cluster.MgmtLqi]: 2,
    [Cluster.MgmtRtg]: 2,
};

export const needsTables = (cluster: number): boolean => cluster === Cluster.MgmtLqi || cluster === Cluster.MgmtRtg;

const byAddress = <T>(list: T[], address: (item: T) => number): T[] => [...list].sort((a, b) => address(a) - address(b));
const describe = ({endpoint, profile, device, input, output}: Endpoint): Buffer =>
    Buffer.concat([u8(endpoint), u16(profile), u16(device), u8(1), u8(input.length), ...input.map(u16), u8(output.length), ...output.map(u16)]);

function page(records: Buffer[], start: number, limit: number): Buffer {
    const total = Math.min(records.length, 255);
    const shown = records.slice(0, total).slice(start, start + limit);
    return Buffer.concat([u8(total), u8(start), u8(shown.length), ...shown]);
}

/** Undefined for a response or a request that does not parse. */
export function ownAnswer(cluster: number, request: Buffer, tables: OwnTables): Buffer | undefined {
    if (cluster & RESPONSE || request.length < (REQUEST_SIZE[cluster] ?? 1)) return undefined;
    const answer = (status: number, ...parts: Buffer[]): Buffer => Buffer.concat([request.subarray(0, 1), u8(status), ...parts]);
    const {endpoints, neighbors, routes} = tables;

    switch (cluster) {
        case Cluster.SimpleDesc: {
            const id = request.readUInt8(3);
            const endpoint = endpoints.find((endpoint) => endpoint.endpoint === id);
            if (!endpoint) return answer(id === 0 || id === 255 ? Status.InvalidEndpoint : Status.NotActive, u16(OWN_ADDRESS), u8(0));
            const descriptor = describe(endpoint);
            return answer(Status.Success, u16(OWN_ADDRESS), u8(descriptor.length), descriptor);
        }
        case Cluster.ActiveEp:
            return answer(Status.Success, u16(OWN_ADDRESS), u8(endpoints.length), Buffer.from(endpoints.map(({endpoint}) => endpoint)));
        case Cluster.MgmtLqi: {
            const records = byAddress(neighbors, (neighbor) => neighbor.networkAddress).map((neighbor) => {
                const type = neighbor.type === "router" ? 1 : 2;
                const relation = neighbor.child ? 1 : 2;
                const bits = type | (neighbor.listening ? 1 << 2 : 0) | (relation << 4);
                // 2: unknown whether it admits devices. 1: depth of the coordinator's neighbors.
                return Buffer.concat([
                    tables.extendedPanId,
                    eui64(neighbor.ieee),
                    u16(neighbor.networkAddress),
                    Buffer.from([bits, 2, 1, neighbor.linkquality]),
                ]);
            });
            return answer(Status.Success, page(records, request.readUInt8(1), LQI_RECORDS));
        }
        case Cluster.MgmtRtg: {
            // Stack lists only active routes. Active is 0.
            const records = byAddress(routes, (route) => route.destination).map(({destination, nextHop}) =>
                Buffer.concat([u16(destination), u8(0), u16(nextHop)]),
            );
            return answer(Status.Success, page(records, request.readUInt8(1), Math.floor((MAX_ASDU - 5) / 5)));
        }
        default:
            return answer(Status.NotSupported);
    }
}

export const parseChildren = (events: Buffer[]): Child[] =>
    events.map((row) => {
        const flags = row.readUInt8(10);
        const type = (flags >> 1) & 3;
        return {
            ieee: readEui64(row, 0),
            networkAddress: row.readUInt16LE(8),
            type: type === 1 ? "router" : type === 2 ? "endDevice" : undefined,
            listening: (flags & 1) !== 0,
        };
    });

export const parseRoutes = (events: Buffer[]): Route[] =>
    events.map((row) => ({destination: row.readUInt16LE(0), nextHop: row.readUInt16LE(2)}));

export const parseAddresses = (events: Buffer[]): Address[] => events.map((row) => ({ieee: readEui64(row, 0), networkAddress: row.readUInt16LE(8)}));

/**
 * Protocol has no neighbor table: this one has the coordinator's children and the next hop of every route.
 * Other routers next to the coordinator can be missing: with a good link they need no route.
 */
export function neighborTable(
    children: Child[],
    routes: Pick<Route, "nextHop">[],
    addresses: Address[],
    linkquality: ReadonlyMap<number, number>,
    routerChildren: Iterable<number> = [],
): Neighbor[] {
    const quality = (address: number): number => linkquality.get(address) ?? 0;
    const table: Neighbor[] = children.map(({ieee, networkAddress, type, listening}) => ({
        ieee,
        networkAddress,
        type: type ?? "endDevice",
        listening,
        child: true,
        linkquality: quality(networkAddress),
    }));
    const joined = new Set(routerChildren);
    for (const networkAddress of new Set([...joined, ...routes.map(({nextHop}) => nextHop)])) {
        const ieee = addresses.find((address) => address.networkAddress === networkAddress)?.ieee;
        if (ieee === undefined || table.some((neighbor) => neighbor.ieee === ieee)) continue;
        table.push({ieee, networkAddress, type: "router", listening: true, child: joined.has(networkAddress), linkquality: quality(networkAddress)});
    }
    return table;
}

/** Undefined unless a Mgmt_NWK_Update_req moves the network to one channel. */
export function channelChange(cluster: number, request: Buffer): {channel: number; updateId: number} | undefined {
    if (cluster !== Cluster.MgmtNwkUpdate || request.length < 7 || request.readUInt8(5) !== 0xfe) return undefined;
    const mask = request.readUInt32LE(1);
    const channel = 31 - Math.clz32(mask);
    if (channel < 11 || channel > 26 || mask !== 2 ** channel) return undefined;
    return {channel, updateId: request.readUInt8(6)};
}

/** Parses a Device_annce. */
export function announcedDevice(data: Buffer): {networkAddress: number; ieee: string; listening: boolean} | undefined {
    if (data.length < 12) return undefined;
    return {networkAddress: data.readUInt16LE(1), ieee: readEui64(data, 3), listening: (data.readUInt8(11) & LISTENING) !== 0};
}

export const nodeDescriptorRequest = (networkAddress: number): Buffer => Buffer.concat([u8(0), u16(networkAddress)]);

/** Parses a Node_Desc_rsp. */
export function describedDevice(
    data: Buffer,
): {networkAddress: number; type: "coordinator" | "router" | "endDevice"; listening: boolean} | undefined {
    if (data.length < 4 + NODE_DESCRIPTOR_SIZE || data.readUInt8(1) !== Status.Success) return undefined;
    const type = (["coordinator", "router", "endDevice"] as const)[data.readUInt8(4) & 7];
    return type && {networkAddress: data.readUInt16LE(2), type, listening: (data.readUInt8(6) & LISTENING) !== 0};
}
