import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, statSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import type {NetworkBackup} from "../ts/network.js";
import {Command, eui64, Notification, u8, u16, u32} from "../ts/protocol.js";
import {
    applyKeyTable,
    applyNotification,
    BACKUP_MARGIN,
    decode,
    type Entry,
    encode,
    FRAME_COUNTER_MARGIN,
    MAX_AGE_MARGIN,
    MAX_FRAME_COUNTER,
    networkRequests,
    prepare,
    State,
    Store,
    type Wanted,
} from "../ts/state.js";

const HARDWARE = "0x0909090909090909";
const STICK = "0x0505050505050505";
const device = (digit: number): string => `0x${String(digit).padStart(2, "0").repeat(8)}`;
const key = (byte: number): string => Buffer.alloc(16, byte).toString("hex");

const WANTED: Wanted = {panId: 0x1a62, extendedPanId: Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]), networkKey: Buffer.alloc(16, 7), channel: 15};
const BACKUP: NetworkBackup = {
    panId: 0x1a62,
    extendedPanId: "0x0807060504030201",
    networkKey: Buffer.alloc(16, 7),
    keySequence: 2,
    frameCounter: 50_000,
    channel: 20,
    updateId: 3,
    coordinatorIeee: STICK,
    seed: {key: Buffer.alloc(16, 4), stack: "zstack"},
    devices: [
        {ieee: device(1), networkAddress: 0x1234, child: true, linkKey: {key: Buffer.alloc(16, 2), rxCounter: 11, txCounter: 600}},
        {ieee: device(3), child: false, sleepy: true},
    ],
};

const EVERY_KIND: Entry[] = [
    {type: "device_type", value: "coordinator"},
    {type: "depth", value: 0},
    {type: "pan_id", value: 0x1a62},
    {type: "extended_pan_id", value: "0x0807060504030201"},
    {type: "nwk_address", value: 0},
    {type: "ieee_address", value: "0x00124b0000000009"},
    {type: "network_key", key: key(7), seq: 1},
    {type: "tc_link_key", key: key(6)},
    {type: "tclk_seed", seed: key(9), flavor: "ezsp"},
    {type: "trust_center_address", value: device(8)},
    {type: "channel", value: 15},
    {type: "update_id", value: 1},
    {type: "tx_power", value: -3},
    {type: "concentrator", value: true},
    {type: "network_manager", value: 0},
    {type: "channel_mask", value: 1 << 15},
    {type: "nwk_frame_counter", value: 12_288},
    {type: "aps_frame_counter", value: 4096},
    {type: "link_key", ieee: device(1), key: key(2), rx_counter: 77},
    {type: "child", ieee: device(3), nwk: 0x1234, device_type: "end_device", rx_on_when_idle: false, timeout_secs: 1024},
    {type: "address", ieee: device(4), nwk: 0x4321},
    {type: "source_route", destination: 0x3333, relays: [0x4444, 0x5555]},
];

const FILE = `{
  "version": 1,
  "entries": [
    {
      "type": "device_type",
      "value": "coordinator"
    },
    {
      "type": "depth",
      "value": 0
    },
    {
      "type": "pan_id",
      "value": 6754
    },
    {
      "type": "extended_pan_id",
      "value": "0807060504030201"
    },
    {
      "type": "nwk_address",
      "value": 0
    },
    {
      "type": "ieee_address",
      "value": "00124b0000000009"
    },
    {
      "type": "network_key",
      "key": "07070707070707070707070707070707",
      "seq": 1
    },
    {
      "type": "tc_link_key",
      "key": "06060606060606060606060606060606"
    },
    {
      "type": "tclk_seed",
      "seed": "09090909090909090909090909090909",
      "flavor": "ezsp"
    },
    {
      "type": "trust_center_address",
      "value": "0808080808080808"
    },
    {
      "type": "channel",
      "value": 15
    },
    {
      "type": "update_id",
      "value": 1
    },
    {
      "type": "tx_power",
      "value": -3
    },
    {
      "type": "concentrator",
      "value": true
    },
    {
      "type": "network_manager",
      "value": 0
    },
    {
      "type": "channel_mask",
      "value": 32768
    },
    {
      "type": "nwk_frame_counter",
      "value": 12288
    },
    {
      "type": "aps_frame_counter",
      "value": 4096
    },
    {
      "type": "link_key",
      "ieee": "0101010101010101",
      "key": "02020202020202020202020202020202",
      "rx_counter": 77
    },
    {
      "type": "child",
      "ieee": "0303030303030303",
      "nwk": 4660,
      "device_type": "end_device",
      "rx_on_when_idle": false,
      "timeout_secs": 1024
    },
    {
      "type": "address",
      "ieee": "0404040404040404",
      "nwk": 17185
    },
    {
      "type": "source_route",
      "destination": 13107,
      "relays": [
        17476,
        21845
      ]
    }
  ],
  "sleepy": [
    "0505050505050505",
    "0606060606060606"
  ],
  "install_codes": {
    "0707070707070707": "08080808080808080808080808080808"
  }
}
`;

let folder: string;
let store: Store;

beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "z2m-ziggurat-"));
    store = Store.open(folder);
});

afterEach(() => {
    vi.useRealTimers();
});

const onDisk = (): State => Store.open(folder).state;
const child = (digit: number): Entry => ({type: "child", ieee: device(digit), nwk: digit, device_type: "end_device", rx_on_when_idle: false, timeout_secs: null});

describe("the file", () => {
    it("keeps its format", () => {
        const state = new State(EVERY_KIND, [device(5), device(6)], [[device(7), key(8)]]);
        expect(encode(state)).toBe(FILE);
        expect(decode(FILE)).toEqual(state);
    });

    it("loads with fewer or more fields", () => {
        const earlier = decode('{"version": 1, "entries": [{"type": "channel", "value": 15}]}');
        expect(earlier).toEqual(new State([{type: "channel", value: 15}]));
        const later = decode('{"version": 1, "entries": [], "sleepy": ["0102030405060708"], "later": [1]}');
        expect(later.sleepy).toEqual(new Set(["0x0102030405060708"]));
        // Missing timeout counts as null: unknown
        const {timeout_secs, ...rest} = child(1) as Entry & {type: "child"};
        const file = {version: 1, entries: [{...rest, ieee: rest.ieee.slice(2)}]};
        expect(timeout_secs).toBeNull();
        expect(decode(JSON.stringify(file)).entries).toEqual([child(1)]);
    });

    it("is refused when it is broken", () => {
        const file = (entry: unknown): string => JSON.stringify({version: 1, entries: [entry]});
        const cases: [string, string][] = [
            ["{", "not JSON"],
            ["[]", "unexpected value"],
            ['{"version": 1}', "unexpected value"],
            ['{"version": 2, "entries": []}', "version 2"],
            [file({type: "tc_link_key", key: "00"}), "tc_link_key.key: not a 16-byte key in hex"],
            [file({type: "ieee_address", value: "0x00124b00000001"}), "ieee_address.value: not an EUI64 in hex"],
            [file({type: "constructor"}), "unexpected value"],
            [file({type: "channel"}), "channel.value: an unexpected value"],
            [file({type: "channel", value: 256}), "unexpected value"],
            [file({type: "tx_power", value: -129}), "unexpected value"],
            [file({type: "device_type", value: "gateway"}), "unexpected value"],
            [file({type: "source_route", destination: 1, relays: [70_000]}), "unexpected value"],
        ];
        for (const [text, error] of cases) expect(() => decode(text), text).toThrow(error);
        writeFileSync(join(folder, "ziggurat.json"), "{");
        expect(() => Store.open(folder)).toThrow("ziggurat.json: state file: not JSON");
    });

    it("never shows a key in an error", () => {
        // Not a real key
        const shown = "5ec2e75ec2e75ec2e75ec2e75ec2e7";
        for (const text of [`${shown}zz`, shown]) {
            const files = [
                {entries: [{type: "network_key", key: text, seq: 0}]},
                {entries: [{type: "tclk_seed", seed: text, flavor: "z_stack"}]},
                {entries: [{type: "link_key", ieee: "0000000000000001", key: text, rx_counter: 0}]},
                {entries: [], install_codes: {"0000000000000001": text}},
                {entries: [{type: text}]},
                {entries: [{type: "network_key", key: 0, seq: text}]},
            ].map((file) => JSON.stringify({version: 1, ...file}));
            // JSON.parse error shows the text around the fault
            for (const file of [...files, `{"key": "${text}" x}`]) {
                expect(() => decode(file)).toThrow(/^(?!.*5ec2e7).*state file/);
            }
        }
    });
});

describe("the store", () => {
    it("replaces by key and lets only the owner read", () => {
        store.update((state) => {
            for (const value of [11, 15]) state.put({type: "channel", value});
            state.put({type: "nwk_frame_counter", value: 4096});
        });
        expect(onDisk().entries).toHaveLength(2);
        expect(onDisk().get("channel")?.value).toBe(15);
        expect(existsSync(join(folder, "ziggurat.json.tmp"))).toBe(false);
        expect(statSync(join(folder, "ziggurat.json")).mode & 0o777).toBe(0o600);
    });

    it("takes deferred rows along with a durable change", () => {
        store.defer((state) => state.put(child(1)));
        expect(onDisk().entries).toEqual([]);
        store.update((state) => state.put({type: "nwk_frame_counter", value: 8192}));
        expect(onDisk().entries).toHaveLength(2);
        store.close();
    });

    it("writes deferred rows together after the delay", () => {
        vi.useFakeTimers();
        for (const digit of [1, 2, 3]) store.defer((state) => state.put(child(digit)));
        vi.advanceTimersByTime(1000);
        expect(onDisk().entries).toEqual([]);
        vi.advanceTimersByTime(1000);
        expect(onDisk().entries).toHaveLength(3);
        // Next change gets its own timer
        store.defer((state) => state.remove("child", device(1)));
        vi.advanceTimersByTime(2000);
        expect(onDisk().entries).toHaveLength(2);
    });

    it("writes what was deferred when it closes, and nothing later", () => {
        vi.useFakeTimers();
        store.defer((state) => state.put(child(1)));
        store.close();
        expect(onDisk().get("child", device(1))).toBeDefined();
        expect(vi.getTimerCount()).toBe(0);
    });

    it("goes on after a crash in the middle of a write", () => {
        store.update((state) => state.put({type: "nwk_frame_counter", value: 4096}));
        writeFileSync(join(folder, "ziggurat.json.tmp"), '{"version": 1, "entr');
        const restarted = Store.open(folder);
        expect(restarted.state.counters().nwk).toBe(4096);
        restarted.update((state) => state.put({type: "nwk_frame_counter", value: 8192}));
        expect(onDisk().counters().nwk).toBe(8192);
    });

    it("reports a file it cannot write", () => {
        vi.useFakeTimers();
        const failed = vi.fn();
        store = Store.open(folder, failed);
        mkdirSync(join(folder, "ziggurat.json.tmp"));
        const change = () => store.update((state) => state.put({type: "nwk_frame_counter", value: 1}));
        expect(change).toThrow("failed to write ziggurat.json");
        store.defer((state) => state.put(child(1)));
        vi.advanceTimersByTime(2000);
        expect(failed).toHaveBeenCalledTimes(1);
        // Deferred change waits for the next try. The other one was refused.
        rmdirSync(join(folder, "ziggurat.json.tmp"));
        store.flush();
        expect(onDisk().entries).toEqual([child(1)]);
        expect(store.state.counters().nwk).toBe(0);
    });

    it("never writes what a start would refuse", () => {
        store.update((state) => state.put({type: "nwk_frame_counter", value: 4096}));
        for (const value of [Number.NaN, -1, 2 ** 32]) {
            expect(() => store.update((state) => state.put({type: "nwk_frame_counter", value}))).toThrow("nwk_frame_counter.value");
        }
        expect(() => store.setInstallCode(device(1), Buffer.alloc(6))).toThrow("install_codes: not a 16-byte key");
        expect(() => store.setInstallCode("0x00124b00ooooo001", Buffer.alloc(16))).toThrow("install_codes: not an EUI64");
        expect(onDisk().counters().nwk).toBe(4096);
        expect(store.unusedInstallCodes()).toEqual([]);
    });

    it("takes only a missing file for none", () => {
        symlinkSync("ziggurat.json", join(folder, "ziggurat.json"));
        expect(() => Store.open(folder)).toThrow("ziggurat.json: ELOOP");
    });

    it("notices another process on its file", () => {
        const counter = (value: number) => (state: State) => state.put({type: "nwk_frame_counter", value});
        store.update(counter(4096));
        let other = Store.open(folder);
        other.update(counter(16_384));
        expect(() => store.update(counter(12_288))).toThrow("another process uses this data folder");
        expect(onDisk().counters().nwk).toBe(16_384);
        // One that did not send yet
        const equal = Store.open(folder);
        equal.update((state) => state.put(child(1)));
        expect(() => other.update(counter(20_480))).toThrow("another process uses this data folder");
        other = Store.open(folder);
        expect(() => other.update(counter(24_576))).not.toThrow();
        // One that read the file before
        const late = Store.open(folder);
        other.update(counter(32_768));
        expect(() => late.replace(late.state.copy())).toThrow("another process uses this data folder");
    });

    it("goes on when somebody copied an old file back or broke it", () => {
        store.update((state) => state.put({type: "nwk_frame_counter", value: 4096}));
        const old = readFileSync(join(folder, "ziggurat.json"));
        store.update((state) => state.put({type: "nwk_frame_counter", value: 8192}));
        for (const text of [old, "{"]) {
            writeFileSync(join(folder, "ziggurat.json"), text);
            store.update((state) => state.put(child(1)));
            expect(onDisk().counters().nwk).toBe(8192);
        }
    });

    it("remembers who sleeps", () => {
        store.setSleepy(device(1), true);
        expect(store.isSleepy(device(1))).toBe(true);
        store.flush();
        expect(onDisk().sleepy).toEqual(new Set([device(1)]));
        store.setSleepy(device(1), false);
        store.close();
        expect(onDisk().sleepy.size).toBe(0);
    });

    it("keeps an install code until the device verified a key of its own", () => {
        const [joined, waiting] = [device(1), device(2)];
        const code = (byte: number): Buffer => Buffer.alloc(16, byte);
        store.setInstallCode(joined, code(0x11));
        store.setInstallCode(waiting, code(0x22));
        store.setInstallCode(waiting, code(0x33));
        store.update((state) => state.put({type: "link_key", ieee: joined, key: key(0x44), rx_counter: 0}));
        expect(onDisk().unusedInstallCodes()).toEqual([[waiting, code(0x33)]]);

        // Adding it again drops its old key
        store.setInstallCode(joined, code(0x11));
        expect(onDisk().get("link_key", joined)).toBeUndefined();
        expect(new Map(onDisk().unusedInstallCodes())).toEqual(new Map([[joined, code(0x11)], [waiting, code(0x33)]]));
    });

    it("bounds the install codes without dropping one", () => {
        const waiting = (index: number): string => `0x${index.toString(16).padStart(16, "0")}`;
        const code = Buffer.alloc(16, 0x11);
        store.state = new State([], [], Array.from({length: 64}, (_, index) => [waiting(index), key(0x11)]));
        expect(() => store.setInstallCode(waiting(64), code)).toThrow("64 install codes wait for their devices already");
        store.setInstallCode(waiting(0), code);
        // A device that verified a key of its own makes room
        store.update((state) => state.put({type: "link_key", ieee: waiting(0), key: key(0x22), rx_counter: 0}));
        store.setInstallCode(waiting(64), code);
        expect(store.unusedInstallCodes()).toHaveLength(64);
        // A code an earlier version kept next to the device's key does not count
        store.state.installCodes.delete(waiting(64));
        store.state.installCodes.set(waiting(0), key(0x11));
        store.setInstallCode(waiting(64), code);
    });
});

describe("the network to start", () => {
    const fresh = (): State => prepare(new State(), WANTED, [], HARDWARE).state;

    it("is a new one on the first start", () => {
        const {origin, state} = prepare(new State(), WANTED, [], HARDWARE);
        expect(origin).toBe("reset");
        expect(state.holdsNetwork()).toBe(true);
        expect(state.get("ieee_address")?.value).toBe(HARDWARE);
        expect(state.get("extended_pan_id")?.value).toBe("0x0807060504030201");
        expect(state.get("channel")?.value).toBe(15);
        expect(state.get("tx_power")?.value).toBe(8);
        // "ZigBeeAlliance09"
        expect(state.get("tc_link_key")?.key).toBe("5a6967426565416c6c69616e63653039");
    });

    it("is the stored one with its channel", () => {
        const {origin, state} = prepare(fresh(), {...WANTED, channel: 25, transmitPower: 3}, [], STICK);
        expect(origin).toBe("resumed");
        expect(state.get("ieee_address")?.value).toBe(HARDWARE);
        expect(state.get("channel")?.value).toBe(15);
        expect(state.get("tx_power")?.value).toBe(3);
    });

    it("is the one of another stick's backup", () => {
        const {origin, state} = prepare(new State(), WANTED, [BACKUP], HARDWARE);
        expect(origin).toBe("restored");
        expect(state.get("ieee_address")?.value).toBe(STICK);
        expect(state.counters()).toEqual({nwk: 50_000 + BACKUP_MARGIN, aps: 600 + BACKUP_MARGIN});
        expect(state.get("channel")?.value).toBe(20);
        expect(state.get("network_key")?.seq).toBe(2);
        expect(state.get("tclk_seed")).toEqual({type: "tclk_seed", seed: key(4), flavor: "z_stack"});
        expect(state.get("child", device(1))).toMatchObject({nwk: 0x1234, rx_on_when_idle: false, timeout_secs: null});
        expect(state.get("link_key", device(1))?.rx_counter).toBe(11);
        expect(state.get("link_key", device(3))).toBeUndefined();
        expect(state.sleepy).toEqual(new Set([device(3)]));
    });

    it("refuses a backup with a wrong value and names it", () => {
        const [first] = BACKUP.devices;
        const missing = undefined as unknown as number;
        const linkKey = {key: Buffer.alloc(16, 2), rxCounter: missing, txCounter: 600};
        const cases: [Partial<NetworkBackup>, string][] = [
            [{frameCounter: missing}, "nwk_frame_counter.value"],
            [{updateId: missing}, "update_id.value"],
            [{keySequence: missing}, "network_key.seq"],
            [{channel: missing}, "channel.value"],
            [{coordinatorIeee: "0x05"}, "ieee_address.value"],
            [{seed: {key: Buffer.alloc(2), stack: "zstack"}}, "tclk_seed.seed"],
            [{devices: [{...first, ieee: device(1), child: true, linkKey}]}, "link_key.rx_counter"],
        ];
        for (const [change, field] of cases) {
            expect(() => prepare(new State(), WANTED, [{...BACKUP, ...change}], HARDWARE)).toThrow(`The backup of the old stick can not be used: state file: ${field}`);
        }
    });

    it("keeps the higher APS counter", () => {
        const {state: stored} = prepare(new State(), WANTED, [BACKUP], HARDWARE);
        stored.put({type: "aps_frame_counter", value: 5_000_000});
        const newer = {...BACKUP, frameCounter: 10_000_000};
        const {origin, state} = prepare(stored, WANTED, [newer], HARDWARE);
        expect([origin, state.counters().aps]).toEqual(["restored", 5_000_000]);
    });

    it("matches the extended PAN ID in both orders and keeps the one on air", () => {
        const other = {...BACKUP, extendedPanId: "0x0102030405060708"};
        const {origin, state} = prepare(new State(), WANTED, [other], HARDWARE);
        expect(origin).toBe("restored");
        expect(state.get("extended_pan_id")?.value).toBe("0x0102030405060708");
        expect(prepare(state, WANTED, [other], HARDWARE).origin).toBe("resumed");
    });

    it("ignores a backup of another network", () => {
        expect(prepare(new State(), WANTED, [{...BACKUP, networkKey: Buffer.alloc(16, 8)}], HARDWARE).origin).toBe("reset");
    });

    it("takes a backup over the stored network only when it is newer", () => {
        const stored = prepare(new State(), WANTED, [BACKUP], HARDWARE).state;
        const used = stored.counters().nwk;
        expect(prepare(stored, WANTED, [{...BACKUP, frameCounter: used}], HARDWARE).origin).toBe("resumed");
        stored.put({type: "link_key", ieee: device(6), key: key(6), rx_counter: 0});
        const {origin, state} = prepare(stored, WANTED, [{...BACKUP, frameCounter: used + 1}], HARDWARE);
        expect(origin).toBe("restored");
        expect(state.counters().nwk).toBe(used + 1 + BACKUP_MARGIN);
        expect(state.get("link_key", device(6))).toBeUndefined();
        expect(stored.get("link_key", device(6))).toBeDefined();
    });

    it("takes the newest backup of the network", () => {
        const newer = {...BACKUP, frameCounter: 60_000, channel: 25};
        const foreign = {...BACKUP, frameCounter: 70_000, panId: 0x2222};
        expect(prepare(new State(), WANTED, [BACKUP, newer, foreign], HARDWARE).state.get("channel")?.value).toBe(25);
    });

    it("learns from a backup who listens", () => {
        const awake = {...BACKUP, devices: BACKUP.devices.map((entry, index) => (index === 0 ? {...entry, sleepy: false} : entry))};
        const {state} = prepare(new State(), WANTED, [awake], HARDWARE);
        expect(state.get("child", device(1))?.rx_on_when_idle).toBe(true);
    });

    it("keeps the frame counter for another network", () => {
        const stored = fresh();
        stored.put({type: "nwk_frame_counter", value: 70_000});
        const warn = vi.fn();
        const {origin, state} = prepare(stored, {...WANTED, panId: 0x2222}, [], HARDWARE, warn);
        expect(origin).toBe("reset");
        expect(state.counters()).toEqual({nwk: 70_000, aps: 0});
        expect(warn).toHaveBeenCalledTimes(1);
        stored.saved = Date.now() / 1000 - 86400;
        expect(prepare(stored, {...WANTED, panId: 0x2222}, [], HARDWARE).state.counters().nwk).toBeGreaterThanOrEqual(70_000 + BACKUP_MARGIN);
    });

    it("refuses what would lose a network", () => {
        const damaged = fresh();
        damaged.remove("channel");
        expect(() => prepare(damaged, WANTED, [BACKUP], HARDWARE)).toThrow("parts missing");
        const spent = {...BACKUP, frameCounter: 0xffffffff - 5};
        expect(() => prepare(new State(), WANTED, [spent], HARDWARE)).toThrow("frame counter 4294967295 is too close");
        expect(() => prepare(new State(), {...WANTED, channel: 10}, [], HARDWARE)).toThrow("channel 10 does not exist");
        expect(() => prepare(new State(), {...WANTED, networkKey: Buffer.alloc(8)}, [], HARDWARE)).toThrow("16 bytes expected, got 8");
        expect(() => prepare(new State(), {...WANTED, transmitPower: 200}, [], HARDWARE)).toThrow("transmit power out of range");
    });

    it("knows a network of the zstack adapter with the default extended PAN ID of the host", () => {
        const wanted = {...WANTED, extendedPanId: Buffer.alloc(8, 0xdd)};
        // That adapter took the address of the stick
        const {origin, state} = prepare(new State(), wanted, [{...BACKUP, extendedPanId: BACKUP.coordinatorIeee}], HARDWARE);
        expect([origin, state.get("extended_pan_id")?.value]).toEqual(["restored", BACKUP.coordinatorIeee]);
        expect(prepare(state, wanted, [], HARDWARE).origin).toBe("resumed");
        expect(prepare(state, {...wanted, panId: 5}, [], HARDWARE).origin).toBe("reset");
        expect(prepare(new State(), wanted, [], HARDWARE).state.get("extended_pan_id")?.value).toBe("0xdddddddddddddddd");
    });

    it("stops at a damaged backup unless the stored network is the wanted one", () => {
        const damaged = {...WANTED, damaged: "x.json is damaged"};
        const stored = prepare(new State(), WANTED, [], HARDWARE).state;
        const warn = vi.fn();
        expect(prepare(stored, damaged, [], HARDWARE, warn).origin).toBe("resumed");
        expect(warn.mock.calls).toEqual([["x.json is damaged. Going on with ziggurat.json"]]);
        expect(() => prepare(new State(), damaged, [], HARDWARE)).toThrow("x.json is damaged");
        expect(() => prepare(stored, {...damaged, panId: 5}, [], HARDWARE)).toThrow("x.json is damaged");
    });

    it("makes no new network while the host knows devices of another one", () => {
        const paired = {...WANTED, paired: true};
        expect(() => prepare(new State(), paired, [], HARDWARE)).toThrow("no backup of their network");
        expect(() => prepare(new State(), paired, [{...BACKUP, panId: 5}], HARDWARE)).toThrow("holds another network than configuration.yaml");
        expect(prepare(new State(), paired, [BACKUP], HARDWARE).origin).toBe("restored");
        // A stored network of our own may be replaced
        const stored = prepare(new State(), WANTED, [], HARDWARE).state;
        expect(prepare(stored, {...paired, panId: 5}, [], HARDWARE).origin).toBe("reset");
    });
});

describe("a state file that comes back", () => {
    const [HOUR, DAY] = [3600, 86400];
    const NOW = Date.UTC(2027, 5) / 1000;
    const COUNTERS = {nwk: 50_000, aps: 600};
    const network = (saved?: number): State => {
        const state = prepare(new State(), WANTED, [], HARDWARE).state;
        state.put({type: "nwk_frame_counter", value: COUNTERS.nwk});
        state.put({type: "aps_frame_counter", value: COUNTERS.aps});
        return Object.assign(state, {saved});
    };
    const skipped = (state: State): number => {
        const {nwk, aps} = prepare(state, WANTED, [], HARDWARE).state.counters();
        expect(nwk - COUNTERS.nwk).toBe(aps - COUNTERS.aps);
        return nwk - COUNTERS.nwk;
    };
    /** Starts at `clock`, raises the counter like the stack, stops after `running` seconds. */
    const run = (clock: number, running: number): number => {
        vi.setSystemTime(clock * 1000);
        const own = Store.open(folder);
        own.replace(prepare(own.state, WANTED, [], HARDWARE).state);
        const start = own.state.counters().nwk;
        own.update((state) => state.put({type: "nwk_frame_counter", value: start + 2 * FRAME_COUNTER_MARGIN}));
        vi.advanceTimersByTime(running * 1000);
        own.close();
        return onDisk().counters().nwk;
    };

    beforeEach(() => {
        vi.useFakeTimers({now: NOW * 1000});
    });

    it("skips what the network may have used since", () => {
        expect(skipped(network(NOW - 10 * DAY))).toBe(10 * BACKUP_MARGIN);
        expect(skipped(network(NOW - 400 * DAY))).toBe(MAX_AGE_MARGIN);
        expect(skipped(network(NOW - 60))).toBeLessThan(1000);
    });

    it("skips nothing without a time that makes sense", () => {
        for (const saved of [undefined, NOW + DAY, 0, 1000 * DAY, -5]) expect(skipped(network(saved)), String(saved)).toBe(0);
        const file = JSON.parse(encode(network()));
        for (const saved of ["yesterday", null, 1.5, {}]) expect(decode(JSON.stringify({...file, saved})).saved).toBeUndefined();
    });

    it("never makes a start fail", () => {
        const state = network(NOW - 100 * DAY);
        state.put({type: "nwk_frame_counter", value: MAX_FRAME_COUNTER - 5});
        expect(prepare(state, WANTED, [], HARDWARE).state.counters().nwk).toBe(MAX_FRAME_COUNTER);
        state.put({type: "nwk_frame_counter", value: MAX_FRAME_COUNTER + 1});
        expect(() => prepare(state, WANTED, [], HARDWARE)).toThrow("too close");
    });

    it("gets above the counters in use after a day with some restarts", () => {
        run(NOW, HOUR);
        const backup = readFileSync(join(folder, "ziggurat.json"));
        let used = 0;
        for (const [hour, hours] of [[1, 7], [8, 0.1], [8.2, 0.1], [8.4, 11], [20, 4]] as const) used = run(NOW + hour * HOUR, hours * HOUR);
        writeFileSync(join(folder, "ziggurat.json"), backup);
        vi.setSystemTime((NOW + DAY + HOUR) * 1000);
        expect(prepare(onDisk(), WANTED, [], HARDWARE).state.counters().nwk).toBeGreaterThan(used);
    });

    it("is never old while the network runs", () => {
        const own = Store.open(folder);
        own.replace(network());
        vi.advanceTimersByTime(3 * HOUR * 1000);
        expect(Date.now() / 1000 - (onDisk().saved ?? 0)).toBeLessThanOrEqual(302);
        own.close();
        const {saved} = onDisk();
        vi.advanceTimersByTime(HOUR * 1000);
        expect(onDisk().saved).toBe(saved);
    });
});

describe("the requests that write it into the stack", () => {
    const requests = (state: State): Map<number, string> =>
        new Map(networkRequests(state).map(([command, ...parts]) => [command, Buffer.concat(parts).toString("hex")]));

    it("carry every entry", () => {
        const sent = requests(new State(EVERY_KIND));
        const expected: [number, string][] = [
            [Command.SetTclkSeed, `${key(9)}01`],
            [Command.SetRole, "00"],
            [Command.SetDepth, "00"],
            [Command.SetPanId, "621a"],
            [Command.SetExtendedPanId, "0102030405060708"],
            [Command.SetNwkAddress, "0000"],
            [Command.SetIeeeAddress, "09000000004b1200"],
            [Command.SetNetworkKey, `${key(7)}01`],
            [Command.SetTcLinkKey, key(6)],
            [Command.SetTrustCenterAddress, "0808080808080808"],
            [Command.SetChannel, "0f"],
            [Command.SetNwkUpdateId, "01"],
            [Command.SetTxPower, "fd"],
            [Command.SetConcentrator, "01"],
            [Command.SetNetworkManager, "0000"],
            [Command.SetChannelMask, "00800000"],
            // Both with the margin
            [Command.SetNwkFrameCounter, "00400000"],
            [Command.SetApsFrameCounter, "00200000"],
            [Command.LoadKeyTable, `0100${key(2)}000000004d00000000${"01".repeat(8)}`],
            [Command.LoadChildren, `0100${"03".repeat(8)}34120400040000`],
            [Command.LoadAddressCache, `0100${"04".repeat(8)}2143`],
            [Command.LoadSourceRoutes, "010033330244445555"],
        ];
        expect([...sent]).toEqual(expected);
        expect(FRAME_COUNTER_MARGIN).toBe(4096);
    });

    it("leave out empty tables", () => {
        const sent = requests(prepare(new State(), WANTED, [], HARDWARE).state);
        for (const command of [Command.LoadKeyTable, Command.LoadChildren, Command.LoadAddressCache, Command.LoadSourceRoutes, Command.SetTclkSeed]) {
            expect(sent.has(command)).toBe(false);
        }
    });

    it("split tables that do not fit into one frame", () => {
        const state = new State(Array.from({length: 40}, (_, index) => ({type: "link_key", ieee: device(10 + index), key: key(1), rx_counter: 0})));
        const pages = networkRequests(state).map(([command, ...parts]) => ({command, count: parts[0]?.readUInt16LE(0), size: 3 + Buffer.concat(parts).length}));
        expect(pages.map(({count}) => count)).toEqual([15, 15, 10]);
        for (const {command, size} of pages) {
            expect(command).toBe(Command.LoadKeyTable);
            expect(size).toBeLessThanOrEqual(512);
        }
    });
});

describe("notifications of the stack", () => {
    const tell = (command: number, ...parts: Buffer[]): boolean => applyNotification(store, command, Buffer.concat(parts));

    it("are durable at once when they are critical", () => {
        tell(Notification.FrameCounter, u32(8192));
        expect(onDisk().counters().nwk).toBe(8192);
        tell(Notification.ApsFrameCounter, u32(4096));
        tell(Notification.LinkKey, eui64(device(1)), Buffer.alloc(16, 2));
        tell(Notification.ChannelChanged, u8(20));
        tell(Notification.UpdateIdChanged, u8(4));
        tell(Notification.NetworkManagerChanged, u16(0x1234));
        tell(Notification.ChannelMaskChanged, u32(0x07fff800));
        tell(Notification.NetworkKeyChanged, Buffer.alloc(16, 8), u8(3));
        expect(onDisk().entries).toEqual([
            {type: "nwk_frame_counter", value: 8192},
            {type: "aps_frame_counter", value: 4096},
            {type: "link_key", ieee: device(1), key: key(2), rx_counter: 0},
            {type: "channel", value: 20},
            {type: "update_id", value: 4},
            {type: "network_manager", value: 0x1234},
            {type: "channel_mask", value: 0x07fff800},
            {type: "network_key", key: key(8), seq: 3},
        ]);
    });

    it("wait for the next write when the stack may lose them", () => {
        tell(Notification.ChildChanged, eui64(device(3)), u16(0x1234), u8(0b101), u32(1024));
        tell(Notification.ChildChanged, eui64(device(4)), u16(0x4321), u8(0b100), u32(0));
        tell(Notification.RouteRecord, u16(0x3333), u8(2), u16(0x4444), u16(0x5555));
        expect(onDisk().entries).toEqual([]);
        store.flush();
        expect(onDisk().entries).toEqual([
            {type: "child", ieee: device(3), nwk: 0x1234, device_type: "end_device", rx_on_when_idle: true, timeout_secs: 1024},
            {type: "child", ieee: device(4), nwk: 0x4321, device_type: "end_device", rx_on_when_idle: false, timeout_secs: null},
            {type: "source_route", destination: 0x3333, relays: [0x4444, 0x5555]},
        ]);

        tell(Notification.LinkKey, eui64(device(3)), Buffer.alloc(16, 2));
        tell(Notification.ChildRemoved, eui64(device(3)));
        tell(Notification.LinkKeyRemoved, eui64(device(3)));
        tell(Notification.RouteRecordRemoved, u16(0x3333));
        store.close();
        expect(onDisk().entries.map(({type}) => type)).toEqual(["child"]);
    });

    it("are left to others when they are about something else", () => {
        for (const command of [Notification.Hello, Notification.ReceivedAps, Notification.DeviceJoined, Notification.DeviceLeft]) {
            expect(applyNotification(store, command, Buffer.alloc(40))).toBe(false);
        }
        expect(store.state.entries).toEqual([]);
    });

    it("keep the incoming counter of a key, which only the key table tells", () => {
        const stored = {type: "link_key", ieee: device(1), key: key(2), rx_counter: 50} as const;
        store.update((state) => state.put(stored));
        tell(Notification.LinkKey, eui64(device(1)), Buffer.alloc(16, 2));
        expect(store.get("link_key", device(1))?.rx_counter).toBe(50);

        const row = (digit: number, byte: number, counter: number): Buffer =>
            Buffer.concat([Buffer.alloc(16, byte), u32(1), u32(counter), u8(0), eui64(device(digit))]);
        // Second row: another key than the stored one. Third device: none stored.
        applyKeyTable(store, [row(1, 2, 90), row(1, 3, 95), row(4, 4, 1)]);
        store.close();
        expect(onDisk().entries).toEqual([{...stored, rx_counter: 90}]);

        tell(Notification.LinkKey, eui64(device(1)), Buffer.alloc(16, 9));
        expect(store.get("link_key", device(1))?.rx_counter).toBe(0);
    });
});
