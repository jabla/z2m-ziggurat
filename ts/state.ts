import {closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import type {Coordinator, NetworkBackup, StartOptions} from "./network.js";
import {Command, eui64, Notification, readEui64, u8, u16, u32} from "./protocol.js";

const FILE_NAME = "ziggurat.json";
const FORMAT_VERSION = 1;
const MAX_U32 = 0xffffffff;
const WRITE_DELAY = 2000;
/** File of a running network is never older than this: an old one that came back stands out. */
const REFRESH_TIME = 300_000;
const MAX_INSTALL_CODES = 64;

/** For outgoing counters used past a reservation that was not stored yet. */
export const FRAME_COUNTER_MARGIN = 4096;
/** Highest outgoing counter at a start. Last 2^28 stay for the running network. */
export const MAX_FRAME_COUNTER = MAX_U32 - (1 << 28);
/** Added to a backup's frame counters: host writes one a day. State file's counters get it per day of age. */
export const BACKUP_MARGIN = 1 << 20;
const DAY = 86400;
/** Limit for a very old file or a wrong clock. */
export const MAX_AGE_MARGIN = 1 << 28;
/** Earlier time: clock was not set yet. */
const EARLIEST = Date.UTC(2026, 0) / 1000;

const DEFAULT_TX_POWER = 8;
const WELL_KNOWN_LINK_KEY = Buffer.from("ZigBeeAlliance09").toString("hex");
/** 512 bytes of a protocol frame without header and row count. */
const TABLE_BYTES = 507;

const DEVICE_TYPES = ["coordinator", "router", "end_device"] as const;
const FLAVORS = ["z_stack", "ezsp"] as const;
type DeviceType = (typeof DEVICE_TYPES)[number];

/** Addresses: `0x` and 16 digits, in the file without `0x`. Keys: 32 digits. */
interface Fields {
    device_type: {value: DeviceType};
    depth: {value: number};
    pan_id: {value: number};
    extended_pan_id: {value: string};
    nwk_address: {value: number};
    ieee_address: {value: string};
    network_key: {key: string; seq: number};
    tc_link_key: {key: string};
    tclk_seed: {seed: string; flavor: (typeof FLAVORS)[number]};
    trust_center_address: {value: string};
    channel: {value: number};
    update_id: {value: number};
    tx_power: {value: number};
    concentrator: {value: boolean};
    network_manager: {value: number};
    channel_mask: {value: number};
    nwk_frame_counter: {value: number};
    aps_frame_counter: {value: number};
    link_key: {ieee: string; key: string; rx_counter: number};
    child: {ieee: string; nwk: number; device_type: DeviceType; rx_on_when_idle: boolean; timeout_secs: number | null};
    address: {ieee: string; nwk: number};
    source_route: {destination: number; relays: number[]};
}

export type EntryType = keyof Fields;
export type EntryOf<T extends EntryType> = {[K in T]: {type: K} & Fields[K]}[T];
export type Entry = EntryOf<EntryType>;

const REQUIRED: EntryType[] = [
    "device_type",
    "depth",
    "pan_id",
    "extended_pan_id",
    "nwk_address",
    "ieee_address",
    "network_key",
    "tc_link_key",
    "trust_center_address",
    "channel",
    "update_id",
    "tx_power",
    "concentrator",
    "aps_frame_counter",
    "nwk_frame_counter",
];

/** Undefined for what a network has once. */
function idOf(entry: Entry): string | number | undefined {
    if ("ieee" in entry) return entry.ieee;
    return "destination" in entry ? entry.destination : undefined;
}

export class State {
    public entries: Entry[];
    /** Devices with receiver off when idle. Stack knows this only for its own children. */
    public sleepy: Set<string>;
    /** Link keys from install codes, until the device verified a key of its own. Stack forgets them at a stop. */
    public installCodes: Map<string, string>;
    /** When the file was written, in seconds since 1970. */
    public saved: number | undefined;

    public constructor(entries: Entry[] = [], sleepy: Iterable<string> = [], installCodes: Iterable<[string, string]> = [], saved?: number) {
        this.entries = [...entries];
        this.sleepy = new Set(sleepy);
        this.installCodes = new Map(installCodes);
        this.saved = saved;
    }

    public copy(): State {
        return new State(this.entries, this.sleepy, this.installCodes, this.saved);
    }

    public get<T extends EntryType>(type: T, id?: string | number): EntryOf<T> | undefined {
        return this.entries.find((entry) => entry.type === type && idOf(entry) === id) as EntryOf<T> | undefined;
    }

    public all<T extends EntryType>(type: T): EntryOf<T>[] {
        return this.entries.filter((entry): entry is Entry & EntryOf<T> => entry.type === type);
    }

    /** Stored link key ends the device's install code. */
    public put(entry: Entry): void {
        if (entry.type === "link_key") this.installCodes.delete(entry.ieee);
        this.remove(entry.type, idOf(entry));
        this.entries.push(entry);
    }

    public remove(type: EntryType, id?: string | number): void {
        this.entries = this.entries.filter((entry) => entry.type !== type || idOf(entry) !== id);
    }

    public holdsNetwork(): boolean {
        return REQUIRED.every((type) => this.get(type) !== undefined);
    }

    /** Reserved outgoing frame counters: above every counter used so far. */
    public counters(): {nwk: number; aps: number} {
        return {nwk: this.get("nwk_frame_counter")?.value ?? 0, aps: this.get("aps_frame_counter")?.value ?? 0};
    }

    /** Stack needs these again after a start. */
    public unusedInstallCodes(): [ieee: string, key: Buffer][] {
        const unused = [...this.installCodes].filter(([ieee]) => this.get("link_key", ieee) === undefined);
        return unused.map(([ieee, key]) => [ieee, Buffer.from(key, "hex")]);
    }
}

/** Errors never show the value: it could be a key. */
type Check<T> = (value: unknown, name: string) => T;

const unexpected = (name?: string): Error => new Error(`${name === undefined ? "" : `${name}: `}an unexpected value`);
const integer =
    (min: number, max: number): Check<number> =>
    (value, name) => {
        if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) throw unexpected(name);
        return value as number;
    };
const digits =
    (count: number, what: string, prefix: string): Check<string> =>
    (value, name) => {
        if (typeof value !== "string") throw unexpected(name);
        if (value.length !== count || !/^[0-9a-f]+$/i.test(value)) throw new Error(`${name}: not ${what} in hex`);
        return prefix + value.toLowerCase();
    };
const oneOf =
    <T extends string>(names: readonly T[]): Check<T> =>
    (value, name) => {
        if (!names.includes(value as T)) throw unexpected(name);
        return value as T;
    };
const boolean: Check<boolean> = (value, name) => {
    if (typeof value !== "boolean") throw unexpected(name);
    return value;
};
const [byte, word, long] = [integer(0, 0xff), integer(0, 0xffff), integer(0, MAX_U32)];
const address = digits(16, "an EUI64", "0x");
const key = digits(32, "a 16-byte key", "");
const deviceType = oneOf(DEVICE_TYPES);

const CHECKS: {[K in EntryType]: {[F in keyof Fields[K]]: Check<Fields[K][F]>}} = {
    device_type: {value: deviceType},
    depth: {value: byte},
    pan_id: {value: word},
    extended_pan_id: {value: address},
    nwk_address: {value: word},
    ieee_address: {value: address},
    network_key: {key, seq: byte},
    tc_link_key: {key},
    tclk_seed: {seed: key, flavor: oneOf(FLAVORS)},
    trust_center_address: {value: address},
    channel: {value: byte},
    update_id: {value: byte},
    tx_power: {value: integer(-128, 127)},
    concentrator: {value: boolean},
    network_manager: {value: word},
    channel_mask: {value: long},
    nwk_frame_counter: {value: long},
    aps_frame_counter: {value: long},
    link_key: {ieee: address, key, rx_counter: long},
    child: {
        ieee: address,
        nwk: word,
        device_type: deviceType,
        rx_on_when_idle: boolean,
        timeout_secs: (value, name) => (value === undefined || value === null ? null : integer(0, Number.MAX_SAFE_INTEGER)(value, name)),
    },
    address: {ieee: address, nwk: word},
    source_route: {destination: word, relays: (value, name) => list(value, name).map((relay) => word(relay, name))},
};

function list(value: unknown, name?: string): unknown[] {
    if (!Array.isArray(value)) throw unexpected(name);
    return value;
}

function record(value: unknown): Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw unexpected();
    return value as Record<string, unknown>;
}

function toEntry(value: unknown): Entry {
    const from = record(value);
    const {type} = from;
    if (typeof type !== "string" || !Object.hasOwn(CHECKS, type)) throw unexpected();
    const checks = Object.entries(CHECKS[type as EntryType]) as [string, Check<unknown>][];
    return {type, ...Object.fromEntries(checks.map(([field, check]) => [field, check(from[field], `${type}.${field}`)]))} as Entry;
}

/** Wrong time is no reason to refuse the network. */
const time = (value: unknown): number | undefined => (Number.isSafeInteger(value) ? (value as number) : undefined);

export function decode(text: string): State {
    let json: unknown;
    try {
        json = JSON.parse(text);
    } catch {
        // JSON.parse error shows part of the file, maybe a key
        throw new Error("state file: not JSON");
    }
    try {
        const file = record(json);
        // Files of earlier versions may have only the first two
        const {version, entries, saved, sleepy = [], install_codes = {}} = file;
        if (version !== FORMAT_VERSION) throw Number.isInteger(version) ? new Error(`version ${version}`) : unexpected();
        const codes = Object.entries(record(install_codes));
        return new State(
            list(entries).map(toEntry),
            list(sleepy).map((ieee) => address(ieee, "sleepy")),
            codes.map(([ieee, code]) => [address(ieee, "install_codes"), key(code, "install_codes")]),
            time(saved),
        );
    } catch (error) {
        throw new Error(`state file: ${(error as Error).message}`);
    }
}

export function encode(state: State): string {
    const bare = (_field: string, value: unknown): unknown => (typeof value === "string" && value.startsWith("0x") ? value.slice(2) : value);
    const file = {
        version: FORMAT_VERSION,
        saved: state.saved,
        entries: state.entries,
        sleepy: [...state.sleepy].sort(),
        install_codes: Object.fromEntries([...state.installCodes].sort().map(([ieee, code]) => [ieee.slice(2), code])),
    };
    return `${JSON.stringify(file, bare, 2)}\n`;
}

/** Undefined only for a missing file. Other errors throw, else the network would be taken for lost. */
function read(path: string): string | undefined {
    try {
        return readFileSync(path, "utf8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
    }
}

/**
 * `update` for what must not get lost: frame counter reservations, keys, the network.
 * `defer` for table rows the stack may lose.
 */
export class Store {
    public state: State;
    private readonly folder: string;
    private readonly failed: (error: Error) => void;
    /** File as this store last read or wrote it. */
    private text: string | undefined;
    private unsaved = false;
    private timer: NodeJS.Timeout | undefined;
    private refresher: NodeJS.Timeout | undefined;

    private constructor(folder: string, text: string | undefined, failed: (error: Error) => void) {
        this.folder = folder;
        this.text = text;
        this.state = text === undefined ? new State() : decode(text);
        this.failed = failed;
    }

    /** `failed` gets the error of a deferred write: network must not go on then. */
    public static open(
        folder: string,
        failed: (error: Error) => void = (error) => {
            throw error;
        },
    ): Store {
        mkdirSync(folder, {recursive: true});
        try {
            return new Store(folder, read(join(folder, FILE_NAME)), failed);
        } catch (error) {
            throw new Error(`${FILE_NAME}: ${(error as Error).message}`);
        }
    }

    public get<T extends EntryType>(type: T, id?: string | number): EntryOf<T> | undefined {
        return this.state.get(type, id);
    }

    /** Durable before this returns, with everything deferred. Failed write throws and changes nothing. */
    public update(change: (state: State) => void): void {
        const state = this.state.copy();
        change(state);
        this.replace(state);
    }

    /** Changes the state now, writes it within 2 s. A crash before then loses the change. */
    public defer(change: (state: State) => void): void {
        change(this.state);
        this.unsaved = true;
        this.timer ??= setTimeout(() => {
            this.timer = undefined;
            try {
                this.flush();
            } catch (error) {
                this.failed(error as Error);
            }
        }, WRITE_DELAY);
    }

    public flush(): void {
        if (this.unsaved) this.replace(this.state);
    }

    public close(): void {
        clearTimeout(this.timer);
        this.timer = undefined;
        try {
            this.flush();
        } finally {
            clearTimeout(this.refresher);
        }
    }

    public isSleepy(ieee: string): boolean {
        return this.state.sleepy.has(ieee);
    }

    public setSleepy(ieee: string, sleepy: boolean): void {
        if (this.isSleepy(ieee) === sleepy) return;
        this.defer((state) => (sleepy ? state.sleepy.add(ieee) : state.sleepy.delete(ieee)));
    }

    /** Host sends it only once. Stack replaces the device's link key with it. */
    public setInstallCode(ieee: string, code: Buffer): void {
        if (this.state.unusedInstallCodes().filter(([waiting]) => waiting !== ieee).length >= MAX_INSTALL_CODES) {
            throw new Error(`${MAX_INSTALL_CODES} install codes wait for their devices already`);
        }
        this.update((state) => {
            state.installCodes.set(ieee, code.toString("hex"));
            state.remove("link_key", ieee);
        });
    }

    public unusedInstallCodes(): [ieee: string, key: Buffer][] {
        return this.state.unusedInstallCodes();
    }

    /** Durable before this returns. */
    public replace(state: State): void {
        try {
            state.saved = Math.floor(Date.now() / 1000);
            const text = encode(state);
            // Never write what the next start would refuse
            const written = decode(text);
            this.checkOwner();
            this.write(text);
            this.state = written;
        } catch (error) {
            throw new Error(`failed to write ${FILE_NAME}: ${(error as Error).message}`);
        }
        this.unsaved = false;
        clearTimeout(this.refresher);
        this.refresher = setTimeout(() => this.defer(() => {}), REFRESH_TIME).unref();
    }

    /** Two processes would use the same frame counters. The other one wrote a counter that is not below ours. */
    private checkOwner(): void {
        const found = read(join(this.folder, FILE_NAME));
        if (found === undefined || found === this.text) return;
        let other: State;
        try {
            other = decode(found);
        } catch {
            return;
        }
        if (other.counters().nwk >= this.state.counters().nwk) throw new Error("another process uses this data folder");
    }

    /** Only the owner may read the file: it holds the network key. */
    private write(text: string): void {
        const path = join(this.folder, FILE_NAME);
        const file = openSync(`${path}.tmp`, "w", 0o600);
        try {
            writeFileSync(file, text);
            fsyncSync(file);
        } finally {
            closeSync(file);
        }
        renameSync(`${path}.tmp`, path);
        this.text = text;
        const folder = openSync(this.folder, "r");
        try {
            fsyncSync(folder);
        } finally {
            closeSync(folder);
        }
    }
}

export type Wanted = Pick<StartOptions, "panId" | "extendedPanId" | "networkKey" | "channel" | "transmitPower" | "paired" | "damaged">;

const saturating = (counter: number, margin: number): number => Math.min(counter + margin, MAX_U32);

/**
 * Skips counters used since `saved`: file may be an old one that came back. Devices ignore frames with a counter they
 * saw before. The margin alone never makes a start fail.
 */
function raised(counter: number, saved = 0): number {
    const age = saved > EARLIEST ? Math.max(0, Date.now() / 1000 - saved) : 0;
    const margin = Math.min(Math.floor((age / DAY) * BACKUP_MARGIN), MAX_AGE_MARGIN);
    return Math.max(counter, Math.min(counter + margin, MAX_FRAME_COUNTER));
}

/** `hardware`: the radio's own address, for a new network. */
export function prepare(
    stored: State,
    wanted: Wanted,
    backups: NetworkBackup[],
    hardware: string,
    warn: (message: string) => void = () => {},
): {origin: Coordinator["origin"]; state: State} {
    for (const [name, value, size] of [["extended PAN ID", wanted.extendedPanId, 8], ["network key", wanted.networkKey, 16]] as const) {
        if (value.length !== size) throw new Error(`${name}: ${size} bytes expected, got ${value.length}`);
    }
    // Adapters disagree about the byte order of a configured extended PAN ID: both match.
    // Host's default matches any: zstack adapter used the stick's address then.
    const extendedPanIds = [readEui64(wanted.extendedPanId, 0), `0x${wanted.extendedPanId.toString("hex")}`];
    const anyExtendedPanId = wanted.extendedPanId.every((byte) => byte === 0xdd);
    const names = (panId?: number, extendedPanId?: string, networkKey?: string): boolean =>
        panId === wanted.panId &&
        extendedPanId !== undefined &&
        (anyExtendedPanId || extendedPanIds.includes(extendedPanId)) &&
        networkKey === wanted.networkKey.toString("hex");

    const complete = stored.holdsNetwork();
    // Not replaced silently: all devices would have to be paired again
    if (!complete && stored.get("network_key") !== undefined) {
        throw new Error(`${FILE_NAME} holds a network with parts missing. Without the file the backup is used`);
    }

    const resumes = complete && names(stored.get("pan_id")?.value, stored.get("extended_pan_id")?.value, stored.get("network_key")?.key);
    const used = stored.counters();
    const counters = {nwk: raised(used.nwk, stored.saved), aps: raised(used.aps, stored.saved)};
    let newest: NetworkBackup | undefined;
    for (const backup of backups) {
        if (!names(backup.panId, backup.extendedPanId, backup.networkKey.toString("hex"))) continue;
        if (newest === undefined || backup.frameCounter >= newest.frameCounter) newest = backup;
    }

    if (!resumes && wanted.damaged !== undefined) throw new Error(`${wanted.damaged}. Put an older copy of it back`);
    if (wanted.damaged !== undefined) warn(`${wanted.damaged}. Going on with ${FILE_NAME}`);

    const state = stored.copy();
    let origin: Coordinator["origin"] = "resumed";
    // Stored counter is ahead of those in use: a higher one is from another stick that ran the network since
    if (newest !== undefined && (!resumes || newest.frameCounter > used.nwk)) {
        origin = "restored";
        eraseNetwork(state);
        restore(state, newest, counters);
        try {
            decode(encode(state));
        } catch (error) {
            throw new Error(`The backup of the old stick can not be used: ${(error as Error).message}`);
        }
    } else if (!resumes) {
        // Host drops its devices after a reset
        if (!complete && wanted.paired) {
            const reason =
                backups.length > 0
                    ? "coordinator_backup.json holds another network than configuration.yaml: compare pan_id, ext_pan_id and network_key"
                    : "there is no backup of their network. The adapters zstack, ember, deconz and zoh write one";
            throw new Error(`Paired devices would be lost, ${reason}. To pair all devices again, delete coordinator_backup.json and database.db`);
        }
        origin = "reset";
        if (!(wanted.channel >= 11 && wanted.channel <= 26)) throw new Error(`channel ${wanted.channel} does not exist`);
        if (complete) warn("The configuration names another network: erasing the stored one");
        eraseNetwork(state);
        // Byte order of the zoh and ember adapters
        identity(state, wanted.panId, readEui64(wanted.extendedPanId, 0), hardware, wanted.channel, 0);
        state.put({type: "nwk_frame_counter", value: counters.nwk});
        state.put({type: "aps_frame_counter", value: 0});
        state.put({type: "network_key", key: wanted.networkKey.toString("hex"), seq: 0});
    } else {
        state.put({type: "nwk_frame_counter", value: counters.nwk});
        state.put({type: "aps_frame_counter", value: counters.aps});
    }
    const power = wanted.transmitPower ?? DEFAULT_TX_POWER;
    if (!Number.isInteger(power) || power < -128 || power > 127) throw new Error("transmit power out of range");
    state.put({type: "tx_power", value: power});

    const {nwk, aps} = state.counters();
    if (Math.max(nwk, aps) > MAX_FRAME_COUNTER) {
        throw new Error(
            `the frame counter ${Math.max(nwk, aps)} is too close to the end of its space. This needs a new network key: delete ${FILE_NAME}, coordinator_backup.json and database.db, change network_key and pair all devices again`,
        );
    }
    return {origin, state};
}

/** NWK frame counter stays: one serves every network (Zigbee spec 4.3.4). */
function eraseNetwork(state: State): void {
    state.entries = state.entries.filter(({type}) => type === "nwk_frame_counter");
}

function identity(state: State, panId: number, extendedPanId: string, coordinator: string, channel: number, updateId: number): void {
    const entries: Entry[] = [
        {type: "device_type", value: "coordinator"},
        {type: "depth", value: 0},
        {type: "pan_id", value: panId},
        {type: "extended_pan_id", value: extendedPanId},
        {type: "nwk_address", value: 0},
        {type: "ieee_address", value: coordinator},
        {type: "tc_link_key", key: WELL_KNOWN_LINK_KEY},
        {type: "trust_center_address", value: coordinator},
        {type: "channel", value: channel},
        {type: "update_id", value: updateId},
        {type: "concentrator", value: false},
    ];
    for (const entry of entries) state.put(entry);
}

function restore(state: State, backup: NetworkBackup, used: {nwk: number; aps: number}): void {
    const {seed, coordinatorIeee} = backup;
    identity(state, backup.panId, backup.extendedPanId, coordinatorIeee, backup.channel, backup.updateId);
    state.put({type: "nwk_frame_counter", value: Math.max(saturating(backup.frameCounter, BACKUP_MARGIN), used.nwk)});
    const aps = Math.max(0, ...backup.devices.map(({linkKey}) => linkKey?.txCounter ?? 0));
    state.put({type: "aps_frame_counter", value: Math.max(saturating(aps, BACKUP_MARGIN), used.aps)});
    state.put({type: "network_key", key: backup.networkKey.toString("hex"), seq: backup.keySequence});
    if (seed) state.put({type: "tclk_seed", seed: seed.key.toString("hex"), flavor: seed.stack === "zstack" ? "z_stack" : "ezsp"});
    for (const {ieee, networkAddress: nwk, child, sleepy, linkKey} of backup.devices) {
        if (ieee === coordinatorIeee) continue;
        if (linkKey) state.put({type: "link_key", ieee, key: linkKey.key.toString("hex"), rx_counter: linkKey.rxCounter});
        if (sleepy !== undefined) state.sleepy[sleepy ? "add" : "delete"](ieee);
        if (nwk === undefined) continue;
        state.put({type: "address", ieee, nwk});
        // Most backups tell no more about a child: coordinator asks it at the start
        if (child) state.put({type: "child", ieee, nwk, device_type: "end_device", rx_on_when_idle: sleepy === false, timeout_secs: null});
    }
}

export type ProtocolRequest = [command: number, ...payload: Buffer[]];

/** Stopped stack adds up the rows of several requests. */
function table(command: number, rows: Buffer[]): ProtocolRequest[] {
    const pages: Buffer[][] = [];
    let size = Number.POSITIVE_INFINITY;
    for (const row of rows) {
        if (size + row.length > TABLE_BYTES) {
            pages.push([]);
            size = 0;
        }
        pages.at(-1)?.push(row);
        size += row.length;
    }
    return pages.map((page) => [command, u16(page.length), ...page]);
}

/** Bits of a child's flags */
const LISTENING = 1;
const CHILD_TYPES = {router: 1 << 1, end_device: 2 << 1, coordinator: 0};

/** For the stopped stack, between FactoryReset and StartNetwork. */
export function networkRequests(state: State): ProtocolRequest[] {
    const requests: ProtocolRequest[] = [];
    const add = <T extends EntryType>(type: T, request: (entry: EntryOf<T>) => ProtocolRequest): void => {
        const entry = state.get(type);
        if (entry) requests.push(request(entry));
    };
    const hex = (digits: string): Buffer => Buffer.from(digits, "hex");
    const counter = (value: number): Buffer => u32(saturating(value, FRAME_COUNTER_MARGIN));

    add("tclk_seed", ({seed, flavor}) => [Command.SetTclkSeed, hex(seed), u8(FLAVORS.indexOf(flavor))]);
    add("device_type", ({value}) => [Command.SetRole, u8(DEVICE_TYPES.indexOf(value))]);
    add("depth", ({value}) => [Command.SetDepth, u8(value)]);
    add("pan_id", ({value}) => [Command.SetPanId, u16(value)]);
    add("extended_pan_id", ({value}) => [Command.SetExtendedPanId, eui64(value)]);
    add("nwk_address", ({value}) => [Command.SetNwkAddress, u16(value)]);
    add("ieee_address", ({value}) => [Command.SetIeeeAddress, eui64(value)]);
    add("network_key", ({key, seq}) => [Command.SetNetworkKey, hex(key), u8(seq)]);
    add("tc_link_key", ({key}) => [Command.SetTcLinkKey, hex(key)]);
    add("trust_center_address", ({value}) => [Command.SetTrustCenterAddress, eui64(value)]);
    add("channel", ({value}) => [Command.SetChannel, u8(value)]);
    add("update_id", ({value}) => [Command.SetNwkUpdateId, u8(value)]);
    add("tx_power", ({value}) => [Command.SetTxPower, u8(value & 0xff)]);
    add("concentrator", ({value}) => [Command.SetConcentrator, u8(value ? 1 : 0)]);
    add("network_manager", ({value}) => [Command.SetNetworkManager, u16(value)]);
    add("channel_mask", ({value}) => [Command.SetChannelMask, u32(value)]);
    add("nwk_frame_counter", ({value}) => [Command.SetNwkFrameCounter, counter(value)]);
    add("aps_frame_counter", ({value}) => [Command.SetApsFrameCounter, counter(value)]);

    // Stack takes neither the outgoing counter of a single key nor a key sequence number
    const keys = state.all("link_key").map(({ieee, key, rx_counter}) => Buffer.concat([hex(key), u32(0), u32(rx_counter), u8(0), eui64(ieee)]));
    const children = state.all("child").map(({ieee, nwk, device_type, rx_on_when_idle, timeout_secs}) => {
        const flags = CHILD_TYPES[device_type] | (rx_on_when_idle ? LISTENING : 0);
        return Buffer.concat([eui64(ieee), u16(nwk), u8(flags), u32(Math.min(timeout_secs ?? 0, MAX_U32))]);
    });
    const addresses = state.all("address").map(({ieee, nwk}) => Buffer.concat([eui64(ieee), u16(nwk)]));
    const routes = state.all("source_route").map(({destination, relays}) => Buffer.concat([u16(destination), u8(relays.length), ...relays.map(u16)]));
    return [
        ...requests,
        ...table(Command.LoadKeyTable, keys),
        ...table(Command.LoadChildren, children),
        ...table(Command.LoadAddressCache, addresses),
        ...table(Command.LoadSourceRoutes, routes),
    ];
}

/** Stack does not wait for these: write them before its next bytes go to the radio. */
const CRITICAL: Record<number, (payload: Buffer, state: State) => Entry> = {
    [Notification.FrameCounter]: (payload) => ({type: "nwk_frame_counter", value: payload.readUInt32LE(0)}),
    [Notification.ApsFrameCounter]: (payload) => ({type: "aps_frame_counter", value: payload.readUInt32LE(0)}),
    [Notification.LinkKey]: (payload, state) => {
        const [ieee, key] = [readEui64(payload, 0), payload.toString("hex", 8, 24)];
        // Incoming counter is not in there. A stored one counts only for the same key.
        const stored = state.get("link_key", ieee);
        return {type: "link_key", ieee, key, rx_counter: stored?.key === key ? stored.rx_counter : 0};
    },
    [Notification.ChannelChanged]: (payload) => ({type: "channel", value: payload.readUInt8(0)}),
    [Notification.UpdateIdChanged]: (payload) => ({type: "update_id", value: payload.readUInt8(0)}),
    [Notification.NetworkManagerChanged]: (payload) => ({type: "network_manager", value: payload.readUInt16LE(0)}),
    [Notification.ChannelMaskChanged]: (payload) => ({type: "channel_mask", value: payload.readUInt32LE(0)}),
    [Notification.NetworkKeyChanged]: (payload) => ({type: "network_key", key: payload.toString("hex", 0, 16), seq: payload.readUInt8(16)}),
};

const ROWS: Record<number, (payload: Buffer, state: State) => void> = {
    [Notification.ChildChanged]: (payload, state) => {
        const flags = payload.readUInt8(10);
        state.put({
            type: "child",
            ieee: readEui64(payload, 0),
            nwk: payload.readUInt16LE(8),
            device_type: (flags & 6) === CHILD_TYPES.router ? "router" : "end_device",
            rx_on_when_idle: (flags & LISTENING) !== 0,
            timeout_secs: payload.readUInt32LE(11) || null,
        });
    },
    [Notification.ChildRemoved]: (payload, state) => state.remove("child", readEui64(payload, 0)),
    [Notification.LinkKeyRemoved]: (payload, state) => state.remove("link_key", readEui64(payload, 0)),
    [Notification.RouteRecord]: (payload, state) => {
        const relays = Array.from({length: payload.readUInt8(2)}, (_, index) => payload.readUInt16LE(3 + 2 * index));
        state.put({type: "source_route", destination: payload.readUInt16LE(0), relays});
    },
    [Notification.RouteRecordRemoved]: (payload, state) => state.remove("source_route", payload.readUInt16LE(0)),
};

/** False: nothing to store. Throws if the write failed. */
export function applyNotification(store: Store, command: number, payload: Buffer): boolean {
    const [critical, row] = [CRITICAL[command], ROWS[command]];
    if (critical) store.update((state) => state.put(critical(payload, state)));
    else if (row) store.defer((state) => row(payload, state));
    return critical !== undefined || row !== undefined;
}

/** Incoming frame counters from ScanKeyTable: no notification tells them. */
export function applyKeyTable(store: Store, rows: Buffer[]): void {
    const changed = rows.flatMap((row) => {
        const [key, rx_counter, ieee] = [row.toString("hex", 0, 16), row.readUInt32LE(20), readEui64(row, 25)];
        const stored = store.get("link_key", ieee);
        // Table also has keys the device did not verify yet
        return stored?.key === key && stored.rx_counter !== rx_counter ? [{...stored, rx_counter}] : [];
    });
    if (changed.length > 0) store.defer((state) => changed.forEach((entry) => state.put(entry)));
}
