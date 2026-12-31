import {existsSync, readFileSync} from "node:fs";
import {describe, expect, it, vi} from "vitest";
import {changesState, Client, Command, eui64, Notification, readEui64, StatusError, u8, u16, u32} from "../ts/protocol.js";
import {type Host, Stack} from "../ts/stack.js";

/** Frame as the stack sends it. Types: 1 response, 2 event, 3 notification. */
const frame = (command: number, type: number, id: number, ...payload: number[]) => Buffer.from([command, ((id << 2) | type) & 0xff, id >> 6, ...payload]);

function session() {
    const sent: Buffer[] = [];
    const notified: [number, string][] = [];
    const client = new Client(
        (frame) => void sent.push(frame),
        (command, payload) => void notified.push([command, payload.toString("hex")]),
    );
    const lastId = () => (sent.at(-1)?.readUInt16LE(1) ?? 0) >> 2;
    return {client, sent, notified, lastId};
}

describe("protocol client", () => {
    it("writes requests and takes their answers in any order", async () => {
        const {client, sent, lastId} = session();
        const first = client.request(Command.SetPanId, u16(0x1a62));
        expect(sent[0]?.toString("hex")).toBe("470400621a");
        const firstId = lastId();
        const second = client.request(Command.GetHwAddress);
        client.receive(frame(Command.GetHwAddress, 1, lastId(), 0, 8, 7));
        client.receive(frame(Command.SetPanId, 1, firstId, 0));
        expect(await second).toEqual(Buffer.from([8, 7]));
        expect(await first).toEqual(Buffer.alloc(0));
    });

    it("collects the rows of a scan", async () => {
        const {client, lastId} = session();
        const scan = client.scan(Command.ScanChildren);
        for (const row of [1, 2]) client.receive(frame(Command.ScanChildren, 2, lastId(), row));
        client.receive(frame(Command.ScanChildren, 1, lastId(), 0, 2, 0));
        expect(await scan).toEqual([Buffer.from([1]), Buffer.from([2])]);
    });

    it("tells when to send a refused broadcast again", async () => {
        const {client, lastId} = session();
        const refused = client.request(Command.SendBroadcast);
        client.receive(frame(Command.SendBroadcast, 1, lastId(), 0x20, ...u32(750)));
        await expect(refused).rejects.toMatchObject({retryIn: 750});
        await expect(refused).rejects.toBeInstanceOf(StatusError);
    });

    it("waits for the acknowledgement of a unicast, also if it comes before the answer", async () => {
        const {client, lastId} = session();
        const done = vi.fn();
        const sent = client.unicast(u8(2)).then(done);
        client.receive(frame(Command.SendUnicast, 1, lastId(), 0, 77));
        client.receive(frame(Notification.SendConfirm, 3, lastId(), 0));
        await new Promise(setImmediate);
        expect(done).not.toHaveBeenCalled();
        client.receive(frame(Notification.ApsAckConfirm, 3, lastId(), 0));
        await sent;

        const early = client.unicast(u8(2));
        client.receive(frame(Notification.ApsAckConfirm, 3, lastId(), 0));
        client.receive(frame(Command.SendUnicast, 1, lastId(), 0, 78));
        await early;
    });

    it("confirms a broadcast after its answer and keeps nothing of it", async () => {
        const {client, lastId} = session();
        const pending = Reflect.get(client, "confirms") as Map<number, unknown>;
        for (const [status, early] of [[0, false], [0, true], [5, false], [5, true]] as const) {
            const sent = client.broadcast(Command.SendBroadcast, u8(0));
            const confirm = (): void => client.receive(frame(Notification.BroadcastConfirm, 3, lastId(), status));
            if (early) confirm();
            client.receive(frame(Command.SendBroadcast, 1, lastId(), 0));
            const {confirmed} = await sent;
            if (!early) confirm();
            await (status === 0 ? confirmed : expect(confirmed).rejects.toThrow());
            expect(pending.size).toBe(0);
        }
        const refused = client.broadcast(Command.SendBroadcast, u8(0));
        client.receive(frame(Command.SendBroadcast, 1, lastId(), 3));
        await expect(refused).rejects.toThrow();
        expect(pending.size).toBe(0);
    });

    it("fails a unicast that was not delivered", async () => {
        const {client, lastId} = session();
        const lost = client.unicast(u8(2));
        client.receive(frame(Command.SendUnicast, 1, lastId(), 0, 77));
        client.receive(frame(Notification.SendConfirm, 3, lastId(), 4));
        await expect(lost).rejects.toThrow("no acknowledgement from the next hop");
    });

    it("ends everything that waits when it closes", async () => {
        const {client, lastId} = session();
        const accepted = client.unicast(u8(2));
        client.receive(frame(Command.SendUnicast, 1, lastId(), 0, 77));
        await new Promise(setImmediate);
        const asked = client.request(Command.GetNetworkInfo);
        client.close("the radio is gone");
        await expect(accepted).rejects.toThrow();
        await expect(asked).rejects.toThrow("the radio is gone");
        await expect(client.request(Command.GetNetworkInfo)).rejects.toThrow("the radio is gone");
    });

    it("hands notifications on and knows those that change the state", () => {
        const {client, notified} = session();
        client.receive(frame(Notification.Hello, 3, 0, 2, 0));
        expect(notified).toEqual([[Notification.Hello, "0200"]]);
        expect(changesState(frame(Notification.FrameCounter, 3, 0, 0, 16, 0, 0))).toBe(true);
        expect(changesState(frame(Notification.ReceivedAps, 3, 0))).toBe(false);
        // Same number as FrameCounter, but a response
        expect(changesState(frame(Command.SendUnicast, 1, 5, 0))).toBe(false);
    });

    it("writes addresses with the least significant byte first", () => {
        const bytes = eui64("0x00124b0012345678");
        expect(bytes.toString("hex")).toBe("78563412004b1200");
        expect(readEui64(bytes, 0)).toBe("0x00124b0012345678");
    });
});

/** Module with the stack's exports whose `poll` traps. */
function trappingModule(): WebAssembly.Module {
    const text = (name: string) => [name.length, ...Buffer.from(name)];
    const section = (id: number, ...content: number[]) => [id, content.length, ...content];
    const names = ["input", "serial_in", "frame_in", "poll", "start"];
    const exported = names.flatMap((name, index) => [...text(name), 0, index]);
    const [NOTHING, INPUT, POLL, START] = [0, 1, 2, 3];
    const empty = [2, 0, 0x0b];
    return new WebAssembly.Module(
        Uint8Array.from([
            ...[0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
            ...section(1, 4, 0x60, 0, 0, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 0, 1, 0x7c, 0x60, 1, 0x7f, 0),
            ...section(3, 5, INPUT, NOTHING, NOTHING, POLL, START),
            ...section(5, 1, 0, 1),
            ...section(7, 6, ...text("memory"), 2, 0, ...exported),
            // input returns 0, poll is `unreachable`
            ...section(10, 5, 4, 0, 0x41, 0, 0x0b, ...empty, ...empty, 3, 0, 0x00, 0x0b, ...empty),
        ]),
    );
}

function player(): Host & {out: Buffer[]; lines: string[]; failures: string[]} {
    const [out, lines, failures]: [Buffer[], string[], string[]] = [[], [], []];
    return {
        out,
        lines,
        failures,
        serialOut: (bytes) => void out.push(bytes),
        frameOut: () => {},
        first: changesState,
        log: (_level, line) => void lines.push(line),
        failed: (reason) => void failures.push(reason),
    };
}

describe("a stack that traps", () => {
    it("is reported once and gets nothing more", () => {
        const played = player();
        const stack = new Stack(trappingModule(), played);
        stack.start("info");
        stack.serialIn(Buffer.from([1]));
        stack.frameIn(Buffer.from([1]));
        expect(played.failures).toEqual(["internal error in the Zigbee stack: unreachable"]);
    });
});

const file = new URL("../ziggurat.wasm", import.meta.url);

describe.skipIf(!existsSync(file))("the stack in WebAssembly", () => {
    const module = () => new WebAssembly.Module(readFileSync(file));
    it("asks the radio for its address", () => {
        const played = player();
        const stack = new Stack(module(), played);
        stack.start("info");
        // HDLC, header, PROP_VALUE_GET (2), PROP_HWADDR (8)
        expect(played.out[0]?.toString("hex")).toMatch(/^7e8.0208.{4}7e$/);
        stack.end();
    });

    it("takes input that makes its memory grow", () => {
        const played = player();
        const stack = new Stack(module(), played);
        stack.start("info");
        for (let round = 0; round < 4; round++) stack.serialIn(Buffer.alloc(3_000_000, 0x7e));
        expect(played.failures).toEqual([]);
        stack.end();
    });

    it("runs its timers", async () => {
        const played = player();
        const stack = new Stack(module(), played);
        stack.start("info");
        // Radio never answers: stack asks again on its own
        await vi.waitFor(() => expect(played.lines.join()).toContain("did not answer"), 9000);
        stack.end();
    }, 10000);
});
