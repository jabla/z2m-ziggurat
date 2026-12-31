import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {describe, expect, it, vi} from "vitest";
import type {NetworkBackup, NetworkEvent, StartOptions} from "../ts/network.js";
import {AdapterTransport} from "../ts/herdsman.js";
import {StackCoordinator} from "../ts/coordinator.js";
import type {Client} from "../ts/protocol.js";
import {BACKUP_MARGIN, type Store} from "../ts/state.js";
import {FIRMWARE, Rcp, report, SerialRcp} from "./rcp.js";

// Fake serial ports
const {open} = AdapterTransport.prototype;
AdapterTransport.prototype.open = async function (...options) {
    this.serialPortBinding = SerialRcp.binding as unknown as typeof this.serialPortBinding;
    await open.apply(this, options);
};

const file = new URL("../ziggurat.wasm", import.meta.url);
const module = existsSync(file) ? new WebAssembly.Module(readFileSync(file)) : undefined;
const knownSticks = vi.hoisted(() => new Set<string>());
vi.mock("../ts/herdsman.js", async (original) => ({
    ...(await original<object>()),
    needsFlowControl: async (path: string) => await Promise.resolve(knownSticks.has(path)),
}));
const NETWORK_KEY = Buffer.alloc(16, 7);
const PAN_ID = 0x1a62;
const DEVICE = "0x00124b0000000001";
const CHANNEL_CHANGE = {to: 0xfffd, profile: 0, cluster: 0x0038, sourceEndpoint: 0, endpoint: 0};
const GROUP = {to: 0xfffd, group: 5, profile: 0x0104, cluster: 6, sourceEndpoint: 1, endpoint: 1};
/** Channel 20 as a mask, "change channel", update ID 1 */
const TO_CHANNEL_20 = Buffer.from([1, 0, 0, 0x10, 0, 0xfe, 1]);

const sleep = async (ms: number): Promise<void> => await new Promise((resolve) => setTimeout(resolve, ms));

class Network<Radio extends Rcp = Rcp> {
    public readonly rcp: Radio;
    public readonly folder: string;
    public readonly events: NetworkEvent[] = [];
    public readonly lines: string[] = [];
    private coordinator: StackCoordinator | undefined;

    public constructor(folder = mkdtempSync(join(tmpdir(), "ziggurat-")), rcp = new Rcp() as Radio) {
        this.folder = folder;
        this.rcp = rcp;
    }

    public async start(backups: NetworkBackup[] = [], path?: string, serial: Partial<StartOptions> = {}): Promise<this> {
        const options: StartOptions = {
            path: path ?? (await this.rcp.listen()),
            baudRate: 460800,
            rtscts: false,
            dataFolder: this.folder,
            panId: PAN_ID,
            extendedPanId: Buffer.from("0102030405060708", "hex"),
            networkKey: NETWORK_KEY,
            channel: 15,
            backups,
            ...serial,
        };
        const log = (level: string, message: string): void => void this.lines.push(`${level}: ${message}`);
        if (!module) throw new Error("no ziggurat.wasm");
        this.coordinator = await StackCoordinator.start(module, options, (event) => this.events.push(event), log);
        return this;
    }

    public get running(): StackCoordinator {
        if (!this.coordinator) throw new Error("not started");
        return this.coordinator;
    }

    public state(): Record<string, unknown> & {entries: Record<string, unknown>[]} {
        return JSON.parse(readFileSync(join(this.folder, "ziggurat.json"), "utf8"));
    }

    public entry(type: string): Record<string, unknown> | undefined {
        return this.state().entries.find((entry) => entry.type === type);
    }

    /** Makes every write fail, like a full disk. */
    public fillDisk(): void {
        mkdirSync(join(this.folder, "ziggurat.json.tmp"));
    }

    public emptyDisk(): void {
        rmdirSync(join(this.folder, "ziggurat.json.tmp"));
    }

    public warnings(): string[] {
        return this.lines.filter((line) => !line.startsWith("info") && !line.startsWith("debug"));
    }
}

describe.skipIf(!module).concurrent("The coordinator with the stack in WebAssembly", () => {
    describe.concurrent("switches the radio off", () => {
        it("at a stop, without an event", async () => {
            const network = await new Network().start();
            const before = network.rcp.resets;
            // Zigbee2MQTT closes the network for new devices right before it stops
            await network.running.send(GROUP, Buffer.from([1, 2, 3]));
            await Promise.all([network.running.stop(), network.running.stop()]);
            expect(network.rcp.resets - before).toBe(1);
            expect(network.events).toEqual([]);
            expect(network.warnings()).toEqual([]);
        });

        it("with a full disk", async () => {
            const network = await new Network().start();
            const before = network.rcp.resets;
            // Deferred until the stop, where the write fails
            (network.running as unknown as {store: Store}).store.setSleepy(DEVICE, true);
            network.fillDisk();
            await network.running.stop();
            expect(network.rcp.resets - before).toBe(1);
            expect(network.warnings()).toEqual([expect.stringContaining("failed to write")]);
        });

        it("after the stack is gone", async () => {
            const network = await new Network().start();
            const before = network.rcp.resets;
            // Any internal call that traps or throws ends up here
            (network.running as unknown as {lost(reason: string): void}).lost("trapped");
            await network.running.stop();
            expect(network.rcp.resets - before).toBe(1);
            expect(network.events).toEqual([{kind: "disconnected", reason: "trapped"}]);
        });

        it("after a start that failed", async () => {
            const network = new Network();
            network.fillDisk();
            await expect(network.start()).rejects.toThrow("failed to write ziggurat.json");
            expect(network.rcp.resets).toBeGreaterThan(0);
        });

        it("with a second reset if the first got lost, and tells if none worked", async () => {
            const [lossy, deaf] = await Promise.all([new Network().start(), new Network().start()]);
            let lost = false;
            lossy.rcp.onReset = () => (lost ? lossy.rcp.announceReset() : void (lost = true));
            // Answers, but not with a reset
            deaf.rcp.onReset = () => deaf.rcp.announceReset(0);
            await Promise.all([lossy.running.stop(), deaf.running.stop()]);
            expect(lossy.warnings()).toEqual([]);
            expect(deaf.warnings()).toEqual([expect.stringContaining("did not confirm its reset")]);
        });

        it("and waits for one that leaves the bus on a reset", async () => {
            const network = await new Network().start();
            network.rcp.onReset = () => {
                network.rcp.leave();
                setTimeout(() => void network.rcp.listen(), 1000);
            };
            await network.running.stop();
            expect(network.events).toEqual([]);
            network.rcp.onReset = () => network.rcp.announceReset();
            const again = new Network(network.folder);
            await again.start([], `tcp://127.0.0.1:${(network.rcp as unknown as {port: number}).port}`);
            expect(again.running.origin).toBe("resumed");
            await again.running.stop();
        });
    });

    describe.concurrent("tells the host once", () => {
        it("that the radio is gone", async () => {
            const network = await new Network().start();
            network.rcp.leave();
            await vi.waitFor(() => expect(network.events).toHaveLength(1));
            await network.running.stop();
            expect(network.events).toEqual([{kind: "disconnected", reason: expect.stringContaining("The RCP link failed")}]);
        });

        it("that the radio stopped answering", {timeout: 60000}, async () => {
            const network = await new Network().start();
            network.rcp.silent = true;
            // A frame makes the stack ask the radio at once
            network.running.send(GROUP, Buffer.from([1, 2, 3])).catch(() => {});
            await vi.waitFor(() => expect(network.events).toHaveLength(1), {timeout: 45000, interval: 200});
            await network.running.stop();
            expect(network.events).toHaveLength(1);
        });

        it("nothing about a radio that goes away during a stop", async () => {
            const network = await new Network().start();
            const stopped = network.running.stop();
            network.rcp.leave();
            await stopped;
            expect(network.events).toEqual([]);
        });
    });

    it("gives a radio that still boots time to answer", {timeout: 30000}, async () => {
        const network = new Network();
        network.rcp.silent = true;
        setTimeout(() => (network.rcp.silent = false), 12000);
        await network.start();
        await network.running.stop();
    });

    describe.concurrent("finds a radio on a serial port", () => {
        const on = async (rcp: SerialRcp, serial: Partial<StartOptions> = {}): Promise<Network<SerialRcp>> =>
            await new Network(undefined, rcp).start([], undefined, serial);

        it.each([460800, 115200, 921600, 230400])("that uses %i baud, whatever is configured", async (baudRate) => {
            const network = await on(new SerialRcp(baudRate), {baudRate: 57600});
            // Opened only once: a board may restart each time
            expect(network.rcp.opened).toEqual([{baudRate: 57600, rtscts: false}]);
            expect(network.lines).toContain(`info: RCP at ${baudRate} baud: ${FIRMWARE}`);
            expect(network.warnings()).toEqual([]);
            await network.running.stop();
        });

        it("at once with the right baud rate, also an unusual one", async () => {
            const network = await on(new SerialRcp(1000000), {baudRate: 1000000});
            expect(network.rcp.rates).toEqual([1000000]);
            expect(network.rcp.questions).toBe(1);
            await network.running.stop();
        });

        it("that misses the first question", async () => {
            const rcp = new SerialRcp(460800);
            Object.assign(rcp, {bootTime: 50, loses: true});
            const network = await on(rcp);
            expect(rcp.rates).toEqual([460800]);
            await network.running.stop();
        });

        it("that still boots, and leaves its late answers out", {timeout: 30000}, async () => {
            const rcp = new SerialRcp(115200);
            // Boot ends while it is asked at its own baud rate
            rcp.bootTime = 4000;
            const network = await on(rcp);
            expect(rcp.opened).toHaveLength(1);
            // Late answers come one after the other
            await sleep(100);
            await network.running.stop();
            expect(network.warnings()).toEqual([]);
        });

        it("with hardware flow control if it takes part", async () => {
            const radios = [new SerialRcp(115200, true), new SerialRcp(115200, "unknown")];
            for (const {rcp, lines, running} of await Promise.all(radios.map(async (rcp) => await on(rcp, {rtscts: true})))) {
                expect(rcp.opened).toEqual([{baudRate: 460800, rtscts: false}, {baudRate: 115200, rtscts: true}]);
                expect(lines).toContain(`info: RCP at 115200 baud with rtscts: ${FIRMWARE}`);
                await running.stop();
            }
        });

        it("without hardware flow control if it does not, although it is configured", async () => {
            const network = await on(new SerialRcp(460800, false), {rtscts: true});
            expect(network.rcp.opened).toEqual([{baudRate: 460800, rtscts: false}]);
            expect(network.warnings()).toEqual(["warning: The radio does not use hardware flow control, going on without rtscts"]);
            await network.running.stop();
            expect(network.rcp.stuck).toBe(false);
        });

        it("with hardware flow control if herdsman knows that the stick has it", async () => {
            // False can be from the stick that was there before
            for (const rtscts of [undefined, false]) {
                const rcp = new SerialRcp(460800, true);
                const path = await rcp.listen();
                rcp.listen = async () => await Promise.resolve(path);
                knownSticks.add(path);
                const network = await on(rcp, {rtscts});
                expect(rcp.opened.at(-1)).toEqual({baudRate: 460800, rtscts: true});
                await network.running.stop();
            }
        });

        it("and does not turn flow control on by itself", async () => {
            const network = await on(new SerialRcp(460800, true), {rtscts: undefined});
            expect(network.rcp.opened).toEqual([{baudRate: 460800, rtscts: false}]);
            await network.running.stop();
        });

        it("or that it went away", async () => {
            const rcp = new SerialRcp(31250);
            setTimeout(() => rcp.leave(), 500);
            await expect(on(rcp)).rejects.toThrow("the port is gone");
        });
    });

    it("asks a network radio for nothing", async () => {
        const network = await new Network().start();
        expect(network.rcp.questions).toBe(0);
        await network.running.stop();
    });

    it("drops XON and XOFF of the radio", async () => {
        const [tcp, serial] = [new Network(), new Network(undefined, new SerialRcp(921600))];
        for (const network of [tcp, serial]) {
            network.rcp.chatty = true;
            await network.start();
            await network.running.stop();
            expect(network.warnings()).toEqual([]);
        }
    });

    it("skips the frame counters an old state file may have missed", async () => {
        const network = await new Network().start();
        await network.running.stop();
        const file = join(network.folder, "ziggurat.json");
        const state = network.state();
        const before = network.entry("nwk_frame_counter")?.value as number;
        // 10 days old
        writeFileSync(file, JSON.stringify({...state, saved: (state.saved as number) - 864000}));
        const again = await new Network(network.folder).start();
        expect(again.entry("nwk_frame_counter")?.value).toBeGreaterThan(before + 10 * BACKUP_MARGIN);
        expect(again.warnings()).toEqual([]);
        await again.running.stop();
        expect(again.state().saved).toBeGreaterThanOrEqual(state.saved as number);
    });

    it("takes every frame of a long burst", async () => {
        const network = await new Network().start();
        const count = 150;
        network.rcp.hear(Array.from({length: count}, (_, index) => report(NETWORK_KEY, PAN_ID, index + 1)));
        await vi.waitFor(() => expect(network.events.filter(({kind}) => kind === "frame")).toHaveLength(count));
        expect(network.warnings()).toEqual([]);
        await network.running.stop();
    });

    it("sends a frame again that lost a byte on the way to the radio", async () => {
        const network = new Network();
        network.rcp.refuses = 3;
        const began = performance.now();
        await network.start();
        await network.running.send(GROUP, Buffer.from([1, 2, 3]));
        // Otherwise the stack waits 2 s per lost frame
        expect(performance.now() - began).toBeLessThan(1500);
        await network.running.stop();
        expect(network.warnings()).toEqual([]);
    });

    it("gives a sleeping device time to confirm, also after a restart", async () => {
        const first = await new Network().start();
        (first.running as unknown as {store: Store}).store.setSleepy(DEVICE, true);
        await first.running.stop();
        const network = await new Network(first.folder).start();
        const unicast = vi.spyOn((network.running as unknown as {client: Client}).client, "unicast").mockResolvedValue();
        const frame = {to: 0x1234, profile: 0x0104, cluster: 6, sourceEndpoint: 1, endpoint: 1};
        await network.running.send({...frame, ieee: DEVICE}, Buffer.from([1, 2, 3]));
        await network.running.send({...frame, ieee: "0x00124b0000000002"}, Buffer.from([1, 2, 3]));
        // Bit 1 asks for an acknowledgement, bit 3 stands for a sleeping device
        expect(unicast.mock.calls.map(([flags]) => flags?.readUInt8(0))).toEqual([0b1010, 0b0010]);
        await network.running.stop();
    });

    describe.concurrent("a broadcast that never got on air", () => {
        it("does not change the channel", {timeout: 30000}, async () => {
            const network = await new Network().start();
            network.rcp.busy = true;
            await expect(network.running.send(CHANNEL_CHANGE, TO_CHANNEL_20)).rejects.toThrow();
            await sleep(10000);
            expect(network.rcp.channel).toBe(15);
            expect(network.entry("channel")?.value).toBe(15);
            await network.running.stop();
        });

        it("gives a warning", async () => {
            const network = await new Network().start();
            network.rcp.busy = true;
            await network.running.send(GROUP, Buffer.from([1, 2, 3]));
            await vi.waitFor(() => expect(network.warnings()).toEqual([expect.stringContaining("group 5 was not sent")]), {timeout: 5000});
            await network.running.stop();
        });
    });

    it("changes the channel after a broadcast that did", {timeout: 30000}, async () => {
        const network = await new Network().start();
        await network.running.send(CHANNEL_CHANGE, TO_CHANNEL_20);
        // Radio changes last
        await vi.waitFor(() => expect(network.rcp.channel).toBe(20), {timeout: 12000});
        expect(network.entry("channel")?.value).toBe(20);
        await network.running.stop();
    });

    describe.concurrent("an install code", () => {
        it("that is wrong changes nothing", async () => {
            const network = await new Network().start();
            await network.running.addInstallCode(DEVICE, Buffer.alloc(16, 1));
            const before = network.state().install_codes;
            await expect(network.running.addInstallCode(DEVICE, Buffer.alloc(6))).rejects.toThrow("16-byte key");
            await expect(network.running.addInstallCode("0x00124b00ooooo001", Buffer.alloc(16))).rejects.toThrow("EUI64");
            expect(network.state().install_codes).toEqual(before);
            await network.running.stop();
            const again = await new Network(network.folder).start();
            expect(again.running.origin).toBe("resumed");
            await again.running.stop();
        });

        it("that could not be stored is not stored later", async () => {
            const network = await new Network().start();
            network.fillDisk();
            await expect(network.running.addInstallCode(DEVICE, Buffer.alloc(16, 1))).rejects.toThrow("failed to write");
            network.emptyDisk();
            await network.running.stop();
            expect(network.state().install_codes).toEqual({});
        });
    });

    it("ends when another process took over its folder", async () => {
        const first = await new Network().start();
        const second = await new Network(first.folder).start();
        const counter = first.entry("nwk_frame_counter")?.value;
        await expect(first.running.addInstallCode(DEVICE, Buffer.alloc(16, 1))).rejects.toThrow("another process uses this data folder");
        // Deferred write: ends the network when it fails
        (first.running as unknown as {store: Store}).store.setSleepy(DEVICE, true);
        await vi.waitFor(() => expect(first.events).toEqual([{kind: "disconnected", reason: expect.stringContaining("another process")}]), {timeout: 4000});
        expect(first.entry("nwk_frame_counter")?.value).toBe(counter);
        await Promise.all([first.running.stop(), second.running.stop()]);
        expect(second.events).toEqual([]);
    });
});

describe.skipIf(!module)("The coordinator", () => {
    it("does not start with a radio that goes away in the last step", async () => {
        const last = vi.spyOn(StackCoordinator.prototype as unknown as {info(): Promise<unknown>}, "info").mockImplementation(async function (this: unknown) {
            (this as {lost(reason: string): void}).lost("gone");
            return await Promise.resolve({channel: 15, panId: PAN_ID, frameCounter: 0});
        });
        const network = new Network();
        await expect(network.start()).rejects.toThrow("gone");
        expect(network.events).toEqual([]);
        last.mockRestore();
    });

    it("says what a stick needs that never answers", async () => {
        vi.useFakeTimers();
        const rcp = new SerialRcp(31250);
        const start = expect(new Network(undefined, rcp).start()).rejects.toThrow("The stick needs the OpenThread RCP firmware");
        await vi.advanceTimersByTimeAsync(31000);
        await start;
        expect(rcp.opened).toHaveLength(1);
        expect(rcp.open).toBe(false);
        expect(rcp.resets).toBe(0);
        vi.useRealTimers();
    });

    it("gives up on an address where nobody answers", async () => {
        vi.useFakeTimers();
        const open = vi.spyOn(AdapterTransport.prototype, "open").mockReturnValue(new Promise(() => {}));
        try {
            const start = expect(new Network().start([], "tcp://10.255.255.1:6638")).rejects.toThrow("tcp://10.255.255.1:6638 can not be opened, is it the right radio? (no connection)");
            await vi.advanceTimersByTimeAsync(10000);
            await start;
        } finally {
            open.mockRestore();
            vi.useRealTimers();
        }
    });
});
