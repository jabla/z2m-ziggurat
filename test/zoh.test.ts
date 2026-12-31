import {mkdtempSync, readFileSync, truncateSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {beforeEach, describe, expect, it} from "vitest";
import {StackContext} from "zigbee-on-host/dist/zigbee-stack/stack-context.js";
import {ZigguratAdapter} from "../ts/adapter.js";
import {readZohSave} from "../ts/zoh.js";
import {FakeNetwork} from "./fake.js";

const COORDINATOR = 0x00124b0000000009n;
const ROUTER = 0x00124b0000000001n;
const SLEEPING_CHILD = 0x00124b0000000002n;
const BEHIND_A_ROUTER = 0x00124b0000000003n;
const UNKNOWN = 0x00124b0000000004n;

let path: string;

beforeEach(async () => {
    path = join(mkdtempSync(join(tmpdir(), "z2m-ziggurat-")), "zoh.save");
    const network = {
        eui64: COORDINATOR,
        panId: 0x1a62,
        extendedPanId: 0x0807060504030201n,
        channel: 20,
        nwkUpdateId: 2,
        txPower: 8,
        tcKey: Buffer.from("ZigBeeAlliance09"),
        tcKeyFrameCounter: 600,
        networkKey: Buffer.alloc(16, 7),
        networkKeyFrameCounter: 50_000,
        networkKeySequenceNumber: 1,
    };
    const context = new StackContext({onDeviceLeft() {}}, path, network);
    const add = (ieee: bigint, address16: number, neighbor: boolean, kind?: {router: boolean; listening: boolean}) =>
        context.deviceTable.set(ieee, {
            address16,
            capabilities: kind && {
                alternatePANCoordinator: false,
                deviceType: kind.router ? 1 : 0,
                powerSource: kind.router ? 1 : 0,
                rxOnWhenIdle: kind.listening,
                securityCapability: false,
                allocateAddress: true,
            },
            authorized: true,
            neighbor,
            lastTransportedNetworkKeySeq: undefined,
            recentLQAs: [],
            incomingNWKFrameCounter: undefined,
            endDeviceTimeout: undefined,
            linkStatusMisses: 0,
        });
    add(ROUTER, 0x1111, true, {router: true, listening: true});
    add(SLEEPING_CHILD, 0x2222, true, {router: false, listening: false});
    add(BEHIND_A_ROUTER, 0x3333, false, {router: false, listening: false});
    add(UNKNOWN, 0x4444, true);
    // Long enough for a length of two bytes
    const route = {relayAddresses: Array(30).fill(0x1111), pathCost: 3, lastUpdated: 0, failureCount: 0, lastUsed: undefined};
    context.sourceRouteTable.set(0x3333, [route, route, route]);
    context.setAppLinkKey(ROUTER, COORDINATOR, Buffer.alloc(16, 1));
    context.setAppLinkKey(COORDINATOR, BEHIND_A_ROUTER, Buffer.alloc(16, 3));
    context.setAppLinkKey(ROUTER, SLEEPING_CHILD, Buffer.alloc(16, 9));
    await context.saveState();
});

describe("zoh.save", () => {
    it("gives the network zigbee-on-host stored", () => {
        const backup = readZohSave(path);
        expect(backup).toMatchObject({
            panId: 0x1a62,
            extendedPanId: "0x0807060504030201",
            networkKey: Buffer.alloc(16, 7),
            keySequence: 1,
            channel: 20,
            updateId: 2,
            coordinatorIeee: "0x00124b0000000009",
        });
        // zigbee-on-host stores the counters with a margin
        expect(backup?.frameCounter).toBeGreaterThan(50_000);
        const txCounter = backup?.devices[0]?.linkKey?.txCounter;
        expect(txCounter).toBeGreaterThan(600);
        const key = (value: number) => ({key: Buffer.alloc(16, value), rxCounter: 0, txCounter});
        expect(backup?.devices).toEqual([
            {ieee: "0x00124b0000000001", networkAddress: 0x1111, child: false, sleepy: false, linkKey: key(1)},
            {ieee: "0x00124b0000000002", networkAddress: 0x2222, child: true, sleepy: true, linkKey: undefined},
            {ieee: "0x00124b0000000003", networkAddress: 0x3333, child: false, sleepy: true, linkKey: key(3)},
            {ieee: "0x00124b0000000004", networkAddress: 0x4444, child: false, sleepy: undefined, linkKey: undefined},
        ]);
    });

    it("goes to the stack at the start", async () => {
        const fake = new FakeNetwork();
        const network = {panID: 0x1a62, extendedPanID: [1, 2, 3, 4, 5, 6, 7, 8], networkKey: Array(16).fill(7), channelList: [15]};
        const backupPath = join(path, "../coordinator_backup.json");
        await new ZigguratAdapter(network, {path: "/dev/ttyACM0"}, backupPath, {disableLED: false}, fake.start).start();
        expect(fake.options?.backups).toEqual([readZohSave(path)]);
    });

    it("is not there on a first start and has to be complete", () => {
        expect(readZohSave("/nonexistent/zoh.save")).toBeUndefined();
        const {length} = readFileSync(path);
        for (const size of [length - 1, length - 40, 50, 1, 0]) {
            truncateSync(path, size);
            expect(() => readZohSave(path)).toThrow("damaged");
        }
        writeFileSync(path, Buffer.from([0xf0, 1, 2, 0xff]));
        expect(() => readZohSave(path)).toThrow("version 2");
    });
});
