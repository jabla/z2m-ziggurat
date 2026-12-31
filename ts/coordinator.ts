import {AdapterTransport, needsFlowControl} from "./herdsman.js";
import type {Coordinator, Frame, Log, NetworkBackup, NetworkEvent, StartOptions} from "./network.js";
import {changesState, Client, Command, eui64, Notification, PROTOCOL_VERSION, readEui64, StatusError, u8, u16} from "./protocol.js";
import {findBaudRate, isClearToSend, type Port, reset, wait, wakeAfterReads, within, withoutXonXoff} from "./radio.js";
import {Resender} from "./resend.js";
import {LOG_LEVELS, Stack} from "./stack.js";
import {applyKeyTable, applyNotification, type EntryOf, networkRequests, prepare, type State, Store} from "./state.js";
import {
    announcedDevice,
    channelChange,
    describedDevice,
    ENDPOINTS,
    needsTables,
    neighborTable,
    nodeDescriptorRequest,
    ownAnswer,
    parseAddresses,
    parseChildren,
    parseRoutes,
} from "./zdo.js";

const RADIUS = 30;
/** NWK addresses from here up are broadcasts. */
const BROADCAST_MIN = 0xfff8;
const ZDO_PROFILE = 0x0000;
const DEVICE_ANNCE = 0x0013;
const NODE_DESC_REQ = 0x0002;
const NODE_DESC_RSP = 0x8002;
const NO_IEEE = Buffer.alloc(8);
const FLAG_APS_ACK = 2;
const FLAG_SLEEPY = 8;

const OPEN_TIMEOUT = 10000;
/** Chip may still boot after it was plugged in. */
const READY_TIMEOUT = 30000;
const BROADCAST_DELIVERY_TIME = 9000;
const DESCRIPTION_TIMEOUT = 3000;
const STOP_TIMEOUT = 5000;

const hex = (address: number): string => `0x${address.toString(16).padStart(4, "0")}`;
const sized = (data: Buffer): Buffer => Buffer.concat([u16(data.length), data]);
const clusters = (list: number[]): Buffer => Buffer.concat([u8(list.length), ...list.map(u16)]);

export class StackCoordinator implements Coordinator {
    public ieee = "";
    public origin: Coordinator["origin"] = "reset";
    private readonly options: StartOptions;
    private readonly onEvent: (event: NetworkEvent) => void;
    private readonly log: Log;
    private readonly store: Store;
    private readonly port: Port;
    /** Gets the radio's bytes: stack, baud rate search or reset. */
    private hear: (bytes: Buffer) => void = (bytes) => this.stack.serialIn(bytes);
    private readonly resender = new Resender();
    private readonly stack: Stack;
    private readonly client: Client;
    private readonly hello: Promise<number>;
    private greet: (version: number) => void = () => {};
    private fail: (error: Error) => void = () => {};
    private running = false;
    /** No radio on the port: nothing to reset. */
    private answered = true;
    /** Why the network ended. */
    private ended: string | undefined;
    private stopping: Promise<void> | undefined;
    /** Last broadcast in line: they go out in order. */
    private broadcasts: Promise<unknown> = Promise.resolve();
    private channelTimer: NodeJS.Timeout | undefined;
    /** Quality of the last frame, by NWK address. */
    private readonly linkquality = new Map<number, number>();
    private readonly routerChildren = new Set<number>();
    private described: (data: Buffer) => void = () => {};

    private constructor(module: WebAssembly.Module, options: StartOptions, onEvent: (event: NetworkEvent) => void, log: Log) {
        this.options = options;
        this.onEvent = onEvent;
        this.log = log;
        this.store = Store.open(options.dataFolder, (error) => this.lost(error.message));
        this.hello = new Promise((resolve, reject) => {
            this.greet = resolve;
            this.fail = reject;
        });
        this.hello.catch(() => {});
        this.port = new AdapterTransport({path: options.path, baudRate: options.baudRate, rtscts: false});
        this.client = new Client(
            (frame) => this.stack.frameIn(frame),
            (command, payload) => this.onNotification(command, payload),
        );
        this.stack = new Stack(module, {
            serialOut: (bytes) => void this.port.write(this.resender.outgoing(bytes)),
            frameOut: (frame) => this.client.receive(frame),
            // Frame counters must be on disk before the radio uses them
            first: changesState,
            // Reset is normal at a start, later an error
            log: (level, line) => log(!this.running && line.startsWith("RCP announced a reset") ? "debug" : level, line),
            failed: (reason) => this.lost(reason),
        });
        this.port.on("data", (bytes) => this.receive(withoutXonXoff(bytes)));
        this.port.on("close", (error) => this.lost(`The RCP link failed (${error || "the port is gone"})`));
    }

    public static async start(module: WebAssembly.Module, options: StartOptions, onEvent: (event: NetworkEvent) => void, log: Log): Promise<StackCoordinator> {
        const coordinator = new StackCoordinator(module, options, onEvent, log);
        try {
            await coordinator.bringUp();
            if (coordinator.ended !== undefined) throw new Error(coordinator.ended);
            coordinator.running = true;
        } catch (error) {
            await coordinator.end("the network did not start");
            throw error;
        }
        return coordinator;
    }

    private async bringUp(): Promise<void> {
        const {path} = this.options;
        await this.open();
        if (this.port.isSerial) await this.findRadio();
        this.stack.start(LOG_LEVELS.find((level) => level === process.env.ZIGGURAT_LOG) ?? "info");
        const version = await within(READY_TIMEOUT, `${path}: the RCP did not answer`, this.hello);
        if (version !== PROTOCOL_VERSION) throw new Error(`The stack speaks version ${version} of its protocol, not ${PROTOCOL_VERSION}`);
        const hardware = readEui64(await this.client.request(Command.GetHwAddress), 0);
        this.log("info", `RCP ready, EUI64 ${hardware}`);

        const {origin, state} = prepare(this.store.state, this.options, this.options.backups, hardware, (message) => this.log("warning", message));
        this.store.replace(state);
        this.origin = origin;
        this.ieee = this.store.get("ieee_address")?.value ?? hardware;
        if (origin !== "restored" || !(await this.askRestoredChildren())) await this.startNetwork(this.store.state);

        const info = await this.info();
        this.log("info", `Network up: channel ${info.channel}, PAN ID ${hex(info.panId)}, frame counter ${info.frameCounter}`);
    }

    private receive(bytes: Buffer): void {
        for (const frame of this.resender.refused(bytes)) this.port.write(frame);
        this.hear(bytes);
    }

    private async open(): Promise<void> {
        // Spinel is binary: no software flow control
        const {path} = this.options;
        await within(OPEN_TIMEOUT, "no connection", this.port.open(true)).catch((error) => {
            throw new Error(`${path} can not be opened, is it the right radio? (${error.message})`);
        });
        wakeAfterReads(this.port);
    }

    /** Configured settings can be from another firmware. */
    private async findRadio(): Promise<void> {
        const {path, rtscts} = this.options;
        const stack = this.hear;
        const found = await findBaudRate(this.port, (hear) => (this.hear = hear), this.options.baudRate, READY_TIMEOUT);
        if (!found) {
            this.answered = false;
            throw new Error(`${path}: no answer at any baud rate. The stick needs the OpenThread RCP firmware, see the README of z2m-ziggurat`);
        }
        const {options} = this.port;
        options.baudRate = found.baudRate;
        // Checked after the radio is up, not before: it answers without flow control too.
        // Configured false says nothing: Zigbee2MQTT's setup page writes it for every stick it does not know.
        if (rtscts || (await needsFlowControl(path))) {
            options.rtscts = await isClearToSend(this.port);
            if (options.rtscts) await this.open();
            else if (rtscts) this.log("warning", "The radio does not use hardware flow control, going on without rtscts");
        }
        this.hear = stack;
        this.log("info", `RCP at ${found.baudRate} baud${options.rtscts ? " with rtscts" : ""}: ${found.version}`);
    }

    private async startNetwork(state: State): Promise<void> {
        await this.client.request(Command.FactoryReset);
        for (const [command, ...parts] of networkRequests(state)) await this.client.request(command, ...parts);
        await this.client.request(Command.StartNetwork);
        for (const [ieee, key] of this.store.unusedInstallCodes()) {
            await this.client.request(Command.SetProvisionalKey, eui64(ieee), key);
        }
        for (const {endpoint, profile, device, input, output} of ENDPOINTS) {
            await this.client.request(Command.AddEndpoint, u8(endpoint), u16(profile), u16(device), u8(1), clusters(input), clusters(output));
        }
    }

    /**
     * Backups do not tell which children keep their receiver on. Those never poll: start once with all as listening and
     * ask each. No answer means sleepy. Returns whether the network can stay as it is.
     */
    private async askRestoredChildren(): Promise<boolean> {
        const children = new Map(this.store.state.all("child").map((child) => [child.nwk, child]));
        if (children.size === 0) return false;
        const trial = this.store.state.copy();
        for (const child of children.values()) trial.put({...child, rx_on_when_idle: true});
        await this.startNetwork(trial);

        const known: EntryOf<"child">[] = [];
        const answers = new Promise<void>((resolve) => {
            this.described = (data) => {
                const device = describedDevice(data);
                const child = children.get(device?.networkAddress ?? -1);
                if (!device || !child || known.some(({ieee}) => ieee === child.ieee)) return;
                known.push({...child, device_type: device.type === "endDevice" ? "end_device" : device.type, rx_on_when_idle: device.listening});
                if (known.length === children.size) resolve();
            };
        });
        for (const [to, {ieee}] of children) {
            const frame = {to, profile: ZDO_PROFILE, cluster: NODE_DESC_REQ, sourceEndpoint: 0, endpoint: 0};
            this.unicast(frame, nodeDescriptorRequest(to), false).catch((error) => this.log("debug", `Asking ${ieee} what it is: ${error.message}`));
        }
        await within(DESCRIPTION_TIMEOUT, "", answers).catch(() => {});
        this.described = () => {};

        const right = [...children.values()].map((child) => known.find(({ieee}) => ieee === child.ieee) ?? child);
        this.store.update((state) => right.forEach((child) => state.put(child)));
        for (const child of right) this.log("info", `Restored ${child.ieee}, ${child.rx_on_when_idle ? "listening" : "sleepy"}`);
        if (right.every((child) => child.rx_on_when_idle)) return true;
        await this.client.request(Command.Shutdown);
        return false;
    }

    private lost(reason: string): void {
        this.fail(new Error(reason));
        if (this.ended !== undefined) return;
        this.finish(reason);
        if (this.running) this.onEvent({kind: "disconnected", reason});
    }

    private finish(reason: string): void {
        this.ended = reason;
        clearTimeout(this.channelTimer);
        this.stack.end();
        this.client.close(reason);
        try {
            this.store.close();
        } catch (error) {
            this.log("error", (error as Error).message);
        }
    }

    private async end(reason: string): Promise<void> {
        if (this.ended === undefined) this.finish(reason);
        await this.resetRadio();
        const {serialPortInstance: serial} = this.port;
        const closed = this.port.close();
        // Closing fails a write the hung radio never took. Transport removed its own error listener.
        serial?.on("error", () => {});
        await closed;
    }

    public async stop(): Promise<void> {
        this.stopping ??= this.shutDown();
        await this.stopping;
    }

    private async shutDown(): Promise<void> {
        this.running = false;
        if (this.ended === undefined) {
            try {
                await within(STOP_TIMEOUT, "the network did not stop in time", this.storeKeyCounters().then(() => this.client.request(Command.Shutdown)));
                this.log("info", "Network stopped");
            } catch (error) {
                this.log("warning", `Stopping the network: ${(error as Error).message}`);
            }
        }
        await this.end("the network is stopped");
    }

    /**
     * Without it the radio keeps acknowledging frames to the coordinator, even while another one runs the network.
     * Stack may be gone. USB radio may leave the bus: back after about the time this waits.
     */
    private async resetRadio(): Promise<void> {
        if (!this.port.isOpen || !this.answered) return;
        if (await reset(this.port, (hear) => (this.hear = hear))) return;
        if (this.port.isOpen) this.log("warning", "The radio did not confirm its reset, it may still answer as the coordinator");
    }

    private async storeKeyCounters(): Promise<void> {
        applyKeyTable(this.store, await this.client.scan(Command.ScanKeyTable));
    }

    public async send(frame: Frame, data: Buffer): Promise<void> {
        const {to, ieee, group, profile, cluster, sourceEndpoint, endpoint} = frame;
        if (group === undefined && to < BROADCAST_MIN) {
            // Sleepy device confirms a frame only after its next poll. Stack knows this of its own children.
            await this.unicast(frame, data, ieee !== undefined && this.store.isSleepy(ieee));
            return;
        }
        const tail = [u8(0), u8(RADIUS), u8(0), sized(data)];
        const send = async (): Promise<{confirmed: Promise<void>}> => {
            for (;;) {
                try {
                    return await (group === undefined
                        ? this.client.broadcast(Command.SendBroadcast, u8(0), u16(to), u16(profile), u16(cluster), u8(sourceEndpoint), u8(endpoint), ...tail)
                        : this.client.broadcast(Command.SendGroupcast, u8(0), u16(group), u16(profile), u16(cluster), u8(sourceEndpoint), ...tail));
                } catch (error) {
                    if (!(error instanceof StatusError) || error.retryIn === undefined) throw error;
                    await wait(error.retryIn);
                }
            }
        };
        const turn = this.broadcasts.then(send);
        this.broadcasts = turn.catch(() => {});
        const {confirmed} = await turn;
        const change = profile === ZDO_PROFILE ? channelChange(cluster, data) : undefined;
        if (change) {
            // Coordinator must not change alone
            await confirmed;
            this.changeChannelLater(change);
            return;
        }
        // Copies take a second or two: host does not wait. A stop cancels the last ones.
        confirmed.catch((error) => {
            if (this.running) this.log("warning", `The frame to ${group === undefined ? hex(to) : `group ${group}`} was not sent: ${error.message}`);
        });
    }

    private async unicast({to, profile, cluster, sourceEndpoint, endpoint}: Frame, data: Buffer, sleepy: boolean): Promise<void> {
        const flags = u8(FLAG_APS_ACK | (sleepy ? FLAG_SLEEPY : 0));
        // Counter from the stack, radius, normal priority, route from the stack
        const more = [u8(0), u8(RADIUS), u8(0), u8(0)];
        await this.client.unicast(flags, u16(to), NO_IEEE, u16(profile), u16(cluster), u8(sourceEndpoint), u8(endpoint), ...more, sized(data));
    }

    /** Coordinator's half of a channel change that was just broadcast. */
    private changeChannelLater({channel, updateId}: {channel: number; updateId: number}): void {
        const change = async (): Promise<void> => {
            await this.client.request(Command.SetChannel, u8(channel));
            await this.client.request(Command.SetNwkUpdateId, u8(updateId));
        };
        clearTimeout(this.channelTimer);
        this.channelTimer = setTimeout(() => {
            change().catch((error) => this.log("error", `Changing to channel ${channel}: ${error.message}`));
        }, BROADCAST_DELIVERY_TIME);
    }

    public async permitJoins(seconds: number, direct: boolean): Promise<void> {
        await this.client.request(Command.PermitJoins, u16(seconds), u8(direct ? 1 : 0));
    }

    public async addInstallCode(ieee: string, key: Buffer): Promise<void> {
        // First: refuses a code beyond the limit
        this.store.setInstallCode(ieee, key);
        await this.client.request(Command.SetProvisionalKey, eui64(ieee), key);
    }

    public async ownZdo(cluster: number, request: Buffer): Promise<Buffer> {
        const scan = async (command: number): Promise<Buffer[]> => (needsTables(cluster) ? await this.client.scan(command) : []);
        const routes = parseRoutes(await scan(Command.ScanRouteTable));
        const children = parseChildren(await scan(Command.ScanChildren));
        const addresses = parseAddresses(await scan(Command.ScanAddressCache));
        const extendedPanId = eui64(this.store.get("extended_pan_id")?.value ?? "");
        const neighbors = neighborTable(children, routes, addresses, this.linkquality, this.routerChildren);
        const answer = ownAnswer(cluster, request, {extendedPanId, endpoints: ENDPOINTS, neighbors, routes});
        if (!answer) throw new Error(`the coordinator has no answer to ZDO cluster ${hex(cluster)}`);
        return answer;
    }

    private async info(): Promise<Pick<NetworkBackup, "channel" | "updateId" | "panId" | "extendedPanId" | "networkKey" | "keySequence" | "frameCounter">> {
        const info = await this.client.request(Command.GetNetworkInfo);
        return {
            channel: info.readUInt8(0),
            updateId: info.readUInt8(1),
            panId: info.readUInt16LE(2),
            extendedPanId: readEui64(info, 4),
            networkKey: Buffer.from(info.subarray(22, 38)),
            keySequence: info.readUInt8(38),
            // Reservation: above every counter used so far
            frameCounter: this.store.get("nwk_frame_counter")?.value ?? info.readUInt32LE(39),
        };
    }

    public async backup(): Promise<NetworkBackup> {
        await this.storeKeyCounters();
        const seed = this.store.get("tclk_seed");
        const txCounter = this.store.get("aps_frame_counter")?.value ?? 0;
        const devices = new Map<string, NetworkBackup["devices"][number]>();
        const {state} = this.store;
        for (const entry of [...state.all("link_key"), ...state.all("child"), ...state.all("address")]) {
            if (entry.ieee === this.ieee) continue;
            const device = devices.get(entry.ieee) ?? {ieee: entry.ieee, child: false};
            if (entry.type === "link_key") device.linkKey = {key: Buffer.from(entry.key, "hex"), rxCounter: entry.rx_counter, txCounter};
            else device.networkAddress ??= entry.nwk;
            if (entry.type === "child") device.child = true;
            devices.set(entry.ieee, device);
        }
        return {
            ...(await this.info()),
            coordinatorIeee: this.ieee,
            seed: seed && {key: Buffer.from(seed.seed, "hex"), stack: seed.flavor === "ezsp" ? "ezsp" : "zstack"},
            devices: [...devices.values()],
        };
    }

    private onNotification(command: number, payload: Buffer): void {
        if (applyNotification(this.store, command, payload)) return;
        switch (command) {
            case Notification.Hello:
                this.greet(payload.readUInt8(0));
                break;
            case Notification.ReceivedAps:
                this.onAps(payload);
                break;
            case Notification.DeviceJoined: {
                const [networkAddress, ieee, parent, flags] = [payload.readUInt16LE(0), readEui64(payload, 2), payload.readUInt16LE(10), payload.readUInt8(12)];
                this.log("info", `${ieee} joined as ${hex(networkAddress)} through ${hex(parent)}`);
                // Type is known only for our own children
                const known = (flags & 6) !== 0;
                if ((flags & 6) === 2) this.routerChildren.add(networkAddress);
                else this.routerChildren.delete(networkAddress);
                const listening = known && (flags & 1) !== 0;
                if (known) this.store.setSleepy(ieee, !listening);
                this.onEvent({kind: "joined", networkAddress, ieee, listening});
                break;
            }
            case Notification.DeviceLeft: {
                const [networkAddress, flags, reason] = [payload.readUInt16LE(0), payload.readUInt8(2), payload.readUInt8(11)];
                const ieee = flags & 1 ? readEui64(payload, 3) : undefined;
                const rejoins = (flags & 2) !== 0;
                this.log("info", `${hex(networkAddress)} (${ieee ?? "unknown"}) left: ${["announced", "reported by its router", "silent for too long"][reason]}`);
                this.routerChildren.delete(networkAddress);
                // Host forgets a device that left. Silent or reported by its router: may only have moved.
                if (reason === 0 && !rejoins) this.onEvent({kind: "left", networkAddress, ieee});
                break;
            }
            case Notification.ApsDecryptFailure:
                this.log("warning", `Could not decrypt an APS command from ${hex(payload.readUInt16LE(0))} (${readEui64(payload, 2)})`);
                break;
        }
    }

    private onAps(payload: Buffer): void {
        const flags = payload.readUInt8(4);
        const group = flags & 1 ? payload.readUInt16LE(5) : undefined;
        const frame = {
            from: payload.readUInt16LE(0),
            group,
            broadcast: group === undefined && payload.readUInt16LE(2) >= BROADCAST_MIN,
            profile: payload.readUInt16LE(7),
            cluster: payload.readUInt16LE(9),
            sourceEndpoint: payload.readUInt8(11),
            endpoint: payload.readUInt8(12),
            linkquality: payload.readUInt8(13),
            data: payload.subarray(17),
        };
        this.linkquality.set(frame.from, frame.linkquality);
        if (frame.profile === ZDO_PROFILE) {
            const announced = frame.cluster === DEVICE_ANNCE ? announcedDevice(frame.data) : undefined;
            if (announced) this.store.setSleepy(announced.ieee, !announced.listening);
            if (frame.cluster === NODE_DESC_RSP) this.described(frame.data);
        }
        this.onEvent({kind: "frame", frame});
    }
}
