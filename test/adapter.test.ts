import {mkdtempSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {ZigguratAdapter} from "../ts/adapter.js";
import {Zcl, Zdo} from "../ts/herdsman.js";
import type {StartOptions} from "../ts/network.js";
import {FakeNetwork, IEEE} from "./fake.js";

const NETWORK = {panID: 0x1a62, extendedPanID: [1, 2, 3, 4, 5, 6, 7, 8], networkKey: Array(16).fill(7), channelList: [15]};
const DEVICE = "0x00124b0000000001";
const NWK = 0x1234;

let fake: FakeNetwork;
let adapter: ZigguratAdapter;

beforeEach(async () => {
    fake = new FakeNetwork();
    const folder = mkdtempSync(join(tmpdir(), "z2m-ziggurat-"));
    adapter = new ZigguratAdapter(NETWORK, {path: "/dev/ttyACM0"}, join(folder, "coordinator_backup.json"), {disableLED: false}, fake.start);
    expect(await adapter.start()).toBe("resumed");
});

afterEach(() => {
    vi.useRealTimers();
});

const read = (tsn = 5) =>
    Zcl.Frame.create(Zcl.FrameType.GLOBAL, Zcl.Direction.CLIENT_TO_SERVER, false, undefined, tsn, "read", "genBasic", [{attrId: 4}], {});
const readFrom = (timeout = 1000, disableRecovery = true) => adapter.sendZclFrameToEndpoint(DEVICE, NWK, 1, read(), timeout, false, disableRecovery);
const READ_RESPONSE = [0x18, 5, 0x01, 4, 0, 0, 0x42, 1, 65];

describe("the files of the old stick", () => {
    const start = async (files: Record<string, string>): Promise<StartOptions | undefined> => {
        const folder = mkdtempSync(join(tmpdir(), "z2m-ziggurat-"));
        for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, name), text);
        const network = new FakeNetwork();
        await new ZigguratAdapter(NETWORK, {path: "/dev/ttyACM0"}, join(folder, "coordinator_backup.json"), {disableLED: false}, network.start).start();
        return network.options;
    };

    it("are handed over even if they are damaged", async () => {
        expect(await start({})).toMatchObject({backups: [], damaged: undefined});
        const options = await start({"coordinator_backup.json": "", "zoh.save": "x"});
        expect(options?.backups).toEqual([]);
        expect(options?.damaged).toMatch(/coordinator_backup\.json is damaged, .*zoh\.save is damaged/);
    });

    it("tell whether devices are paired", async () => {
        const coordinator = '{"id":1,"type":"Coordinator"}\n';
        expect((await start({}))?.paired).toBe(false);
        expect((await start({"database.db": coordinator}))?.paired).toBe(false);
        expect((await start({"database.db": `${coordinator}{"id":2,"type":"EndDevice"}\n`}))?.paired).toBe(true);
    });
});

describe("start and stop", () => {
    it("hands the configuration over", () => {
        expect(fake.options).toMatchObject({path: "/dev/ttyACM0", baudRate: 460800, rtscts: undefined, panId: 0x1a62, channel: 15});
        expect(fake.options?.extendedPanId).toEqual(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
        expect(fake.options?.backups).toEqual([]);
    });

    it("reports the network", async () => {
        expect(await adapter.getCoordinatorIEEE()).toBe(IEEE);
        expect(await adapter.getNetworkParameters()).toEqual({panID: 0x1a62, extendedPanID: "0x0807060504030201", channel: 15, nwkUpdateID: 2});
    });

    it("stops once and refuses requests from then on", async () => {
        await adapter.stop();
        await adapter.stop();
        expect(fake.stopped).toBe(1);
        await expect(readFrom()).rejects.toThrow("not started");
    });

    it("reports a lost radio once", () => {
        const lost = vi.fn();
        adapter.on("disconnected", lost);
        fake.emit({kind: "disconnected", reason: "unplugged"});
        fake.emit({kind: "disconnected", reason: "and a panic"});
        expect(lost).toHaveBeenCalledTimes(1);
    });
});

describe("ZCL", () => {
    it("resolves with the answer", async () => {
        const answer = readFrom();
        await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
        fake.receive(NWK, 0, [0x18, 6, 0x01]);
        fake.receive(NWK, 0, READ_RESPONSE);
        expect((await answer)?.header?.transactionSequenceNumber).toBe(5);
        expect(fake.sent[0]?.frame).toMatchObject({to: NWK, ieee: DEVICE, profile: 0x0104, cluster: 0, sourceEndpoint: 1, endpoint: 1});
    });

    it("takes an answer that comes before the delivery report", async () => {
        fake.onSend = () => fake.receive(NWK, 0, READ_RESPONSE);
        expect((await readFrom())?.address).toBe(NWK);
    });

    it("takes an answer although the delivery report failed", async () => {
        fake.onSend = () => {
            fake.receive(NWK, 0, READ_RESPONSE);
            throw new Error("no APS ACK");
        };
        expect((await readFrom())?.address).toBe(NWK);
        expect(fake.sent).toHaveLength(1);
    });

    it("does not wait for the delivery report once the answer is there", async () => {
        let failed = (_: Error) => {};
        fake.onSend = () => new Promise((_, reject) => (failed = reject));
        const answer = readFrom(1000, false);
        await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
        fake.receive(NWK, 0, READ_RESPONSE);
        expect((await answer)?.address).toBe(NWK);
        // Late report must neither send again nor surface as an unhandled rejection
        failed(new Error("no APS ACK"));
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(fake.sent).toHaveLength(1);
    });

    it("sends the next request to a device while the last delivery report is still open", async () => {
        fake.onSend = () => new Promise(() => {});
        const first = readFrom();
        const second = adapter.sendZclFrameToEndpoint(DEVICE, NWK, 1, read(6), 1000, false, true);
        await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
        fake.receive(NWK, 0, READ_RESPONSE);
        await first;
        await vi.waitFor(() => expect(fake.sent).toHaveLength(2));
        fake.receive(NWK, 0, [0x18, 6, ...READ_RESPONSE.slice(2)]);
        expect((await second)?.header?.transactionSequenceNumber).toBe(6);
    });

    it("sends the next request to a device although the answer to the last one is missing", async () => {
        const first = readFrom(20);
        await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
        fake.onSend = () => fake.receive(NWK, 0, [0x18, 6, ...READ_RESPONSE.slice(2)]);
        const second = await adapter.sendZclFrameToEndpoint(DEVICE, NWK, 1, read(6), 1000, false, true);
        expect(second?.header?.transactionSequenceNumber).toBe(6);
        await expect(first).rejects.toThrow("Timeout");
    });

    it("does not let a silent device hold up the others", async () => {
        fake.onSend = ({to}) => (to === NWK ? new Promise(() => {}) : fake.receive(to, 0, READ_RESPONSE));
        for (let i = 0; i < 40; i++) readFrom().catch(() => {});
        const answer = await adapter.sendZclFrameToEndpoint("0x00124b0000000002", 0x4321, 1, read(), 1000, false, true);
        expect(answer?.address).toBe(0x4321);
        expect(fake.sent.filter(({frame}) => frame.to === NWK)).toHaveLength(1);
    });

    it("leaves no timer behind", async () => {
        vi.useFakeTimers();
        fake.onSend = () => fake.receive(NWK, 0, READ_RESPONSE);
        await readFrom();
        fake.onSend = () => Promise.reject(new Error("no APS ACK"));
        await expect(readFrom()).rejects.toThrow("no APS ACK");
        expect(vi.getTimerCount()).toBe(0);
    });

    it("sends a second time unless told not to", async () => {
        fake.onSend = () => Promise.reject(new Error("no APS ACK"));
        await expect(readFrom()).rejects.toThrow("no APS ACK");
        expect(fake.sent).toHaveLength(1);
        await expect(readFrom(1000, false)).rejects.toThrow("no APS ACK");
        expect(fake.sent).toHaveLength(3);
    });

    it("sends a delivered command only once, also without an answer", async () => {
        await expect(readFrom(20, false)).rejects.toThrow("Timeout");
        expect(fake.sent).toHaveLength(1);
    });

    it("repeats a failed delivery before the next command", async () => {
        fake.onSend = async (_, data) => {
            const failed = fake.sent.length === 1;
            await new Promise((resolve) => setTimeout(resolve, 5));
            if (failed) throw new Error("no APS ACK");
            fake.receive(NWK, 0, [0x18, data[1] ?? 0, ...READ_RESPONSE.slice(2)]);
        };
        await Promise.all([5, 6].map((tsn) => adapter.sendZclFrameToEndpoint(DEVICE, NWK, 1, read(tsn), 1000, false, false)));
        expect(fake.sent.map(({data}) => data[1])).toEqual([5, 5, 6]);
    });

    it("counts the timeout from the delivery", async () => {
        vi.useFakeTimers();
        let delivered = () => {};
        fake.onSend = () => new Promise((resolve) => (delivered = resolve));
        const failed = vi.fn();
        readFrom(1000).catch(failed);
        await vi.advanceTimersByTimeAsync(5000);
        expect(failed).not.toHaveBeenCalled();
        delivered();
        await vi.advanceTimersByTimeAsync(999);
        expect(failed).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(2);
        expect(failed).toHaveBeenCalledTimes(1);
    });

    it("sends groupcasts and broadcasts", async () => {
        await adapter.sendZclFrameToGroup(5, read());
        await adapter.sendZclFrameToAll(242, read(), 242, 0xfffd);
        expect(fake.sent.map(({frame}) => frame)).toMatchObject([
            {to: 0xffff, group: 5, profile: 0x0104},
            {to: 0xfffd, profile: 0xa1e0, sourceEndpoint: 242, endpoint: 242},
        ]);
    });

    it("emits received frames with their group", () => {
        const received = vi.fn();
        adapter.on("zclPayload", received);
        fake.receive(NWK, 6, [0x01, 1, 2], {group: 5});
        expect(received.mock.calls[0]?.[0]).toMatchObject({address: NWK, clusterID: 6, groupID: 5, linkquality: 99, wasBroadcast: false});
    });
});

describe("ZDO", () => {
    const {ClusterId} = Zdo;

    it("matches the answer by its sequence number", async () => {
        const request = Zdo.Buffalo.buildRequest(true, ClusterId.NODE_DESCRIPTOR_REQUEST, NWK);
        const answer = adapter.sendZdo(DEVICE, NWK, ClusterId.NODE_DESCRIPTOR_REQUEST, request, false);
        await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
        const tsn = fake.sent[0]?.data[0] ?? 0;
        fake.receive(NWK, ClusterId.NODE_DESCRIPTOR_RESPONSE, [tsn + 1, 0x80, 0x34, 0x12], {profile: 0});
        fake.receive(NWK, ClusterId.NODE_DESCRIPTOR_RESPONSE, [tsn, 0x81, 0x34, 0x12], {profile: 0});
        expect((await answer)[0]).toBe(0x81);
    });

    it("finds an address by the device asked for", async () => {
        const request = Zdo.Buffalo.buildRequest(true, ClusterId.NETWORK_ADDRESS_REQUEST, DEVICE, false, 0);
        const answer = adapter.sendZdo(DEVICE, 0xfffd, ClusterId.NETWORK_ADDRESS_REQUEST, request, false);
        await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
        const tsn = fake.sent[0]?.data[0] ?? 0;
        fake.receive(0x4321, ClusterId.NETWORK_ADDRESS_RESPONSE, [tsn, 0, 1, 0, 0, 0, 0, 0x4b, 0x12, 0, 0x34, 0x12], {profile: 0});
        expect((await answer)[1]).toMatchObject({eui64: DEVICE, nwkAddress: 0x1234});
    });

    it("emits announcements and drops other requests", () => {
        const received = vi.fn();
        adapter.on("zdoResponse", received);
        fake.receive(NWK, ClusterId.END_DEVICE_ANNOUNCE, [1, 0x34, 0x12, 1, 0, 0, 0, 0, 0x4b, 0x12, 0, 0x8e], {profile: 0});
        fake.receive(NWK, ClusterId.NODE_DESCRIPTOR_REQUEST, [1, 0, 0], {profile: 0});
        expect(received.mock.calls.map(([cluster]) => cluster)).toEqual([ClusterId.END_DEVICE_ANNOUNCE]);
    });

    it("answers for the coordinator without the air", async () => {
        const request = Zdo.Buffalo.buildRequest(true, ClusterId.ACTIVE_ENDPOINTS_REQUEST, 0);
        const answer = await adapter.sendZdo(IEEE, 0, ClusterId.ACTIVE_ENDPOINTS_REQUEST, request, false);
        expect(answer[1]?.endpointList).toEqual([ClusterId.ACTIVE_ENDPOINTS_REQUEST]);
        expect(fake.sent).toHaveLength(0);
    });
});

describe("joining", () => {
    it("opens the whole network, the coordinator only or one router only", async () => {
        await adapter.permitJoin(60);
        await adapter.permitJoin(60, 0);
        const router = adapter.permitJoin(60, NWK);
        await vi.waitFor(() => expect(fake.sent).toHaveLength(2));
        fake.receive(NWK, Zdo.ClusterId.PERMIT_JOINING_RESPONSE, [fake.sent[1]?.data[0] ?? 0, 0], {profile: 0});
        await router;
        expect(fake.joins).toEqual([[60, true], [60, true], [60, false]]);
        expect(fake.sent.map(({frame}) => frame.to)).toEqual([0xfffc, NWK]);
    });

    it("gives a sleeping device time for its key exchange", () => {
        vi.useFakeTimers();
        const joined = vi.fn();
        adapter.on("deviceJoined", joined);
        fake.emit({kind: "joined", networkAddress: NWK, ieee: DEVICE, listening: true});
        expect(joined).toHaveBeenCalledTimes(1);
        fake.emit({kind: "joined", networkAddress: NWK, ieee: DEVICE, listening: false});
        vi.advanceTimersByTime(4999);
        expect(joined).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(1);
        expect(joined).toHaveBeenCalledTimes(2);
    });

    it("hashes an install code unless it is a key already", async () => {
        const code = Buffer.from("83fed3407a939723a5c639b26916d505c3b5", "hex");
        await adapter.addInstallCode(DEVICE, code, false);
        await adapter.addInstallCode(DEVICE, Buffer.alloc(16, 1), true);
        expect(fake.codes.map(([, key]) => key.toString("hex"))).toEqual(["66b6900981e1ee3ca4206b6b861c02bb", "01".repeat(16)]);
    });
});
