/**
 * Ziggurat's protocol (crates/ziggurat-protocol/src/wire.rs). Frame: command, 16 bits with type and request ID, payload.
 * Integers little-endian, EUI64s least significant byte first.
 */
export const PROTOCOL_VERSION = 2;

export const Command = {
    GetHwAddress: 0x02,
    Shutdown: 0x03,
    LoadKeyTable: 0x11,
    LoadAddressCache: 0x13,
    LoadSourceRoutes: 0x15,
    StartNetwork: 0x16,
    GetNetworkInfo: 0x20,
    ScanKeyTable: 0x21,
    ScanChildren: 0x22,
    ScanAddressCache: 0x23,
    ScanRouteTable: 0x24,
    SendUnicast: 0x30,
    SendBroadcast: 0x31,
    SendGroupcast: 0x32,
    PermitJoins: 0x34,
    SetChannel: 0x35,
    SetNwkUpdateId: 0x36,
    SetProvisionalKey: 0x37,
    AddEndpoint: 0x3a,
    SetConcentrator: 0x3c,
    SetTxPower: 0x3d,
    FactoryReset: 0x44,
    SetRole: 0x45,
    SetDepth: 0x46,
    SetPanId: 0x47,
    SetExtendedPanId: 0x48,
    SetNwkAddress: 0x49,
    SetIeeeAddress: 0x4a,
    SetNetworkKey: 0x4b,
    SetTcLinkKey: 0x4c,
    SetTclkSeed: 0x4d,
    SetNwkFrameCounter: 0x4e,
    SetApsFrameCounter: 0x4f,
    SetNetworkManager: 0x50,
    SetChannelMask: 0x51,
    LoadChildren: 0x52,
    SetTrustCenterAddress: 0x54,
} as const;

export const Notification = {
    Hello: 0x00,
    ReceivedAps: 0x10,
    SendConfirm: 0x11,
    ApsAckConfirm: 0x12,
    BroadcastConfirm: 0x13,
    ReceivedGpdf: 0x14,
    DeviceJoined: 0x20,
    DeviceLeft: 0x21,
    FrameCounter: 0x30,
    ApsFrameCounter: 0x31,
    LinkKey: 0x32,
    ApsDecryptFailure: 0x33,
    RouteRecord: 0x34,
    ChannelChanged: 0x35,
    UpdateIdChanged: 0x36,
    NetworkManagerChanged: 0x37,
    ChannelMaskChanged: 0x38,
    ChildChanged: 0x39,
    LinkKeyRemoved: 0x3a,
    RouteRecordRemoved: 0x3b,
    ChildRemoved: 0x3c,
    NetworkKeyChanged: 0x3f,
} as const;

const Type = {Request: 0, Response: 1, Event: 2, Notification: 3} as const;

const RATE_LIMITED = 0x20;
const STATUS: Record<number, string> = {
    1: "malformed payload",
    2: "unknown command",
    3: "invalid request",
    16: "no network is configured",
    17: "no network runs",
    18: "a network runs already",
    32: "too many broadcasts",
    33: "too many requests",
    34: "payload too long",
    35: "no key for the destination",
    36: "no route",
    48: "radio error",
    49: "the network did not start",
};
const SEND_STATUS: Record<number, string> = {
    1: "route discovery timed out",
    2: "no route",
    4: "no acknowledgement from the next hop",
    5: "the channel is busy",
    6: "transmit failed",
    7: "no acknowledgement from the destination",
    9: "the device did not poll for the frame",
    10: "too many frames",
    11: "cancelled",
    12: "radio error",
    13: "the radio took too long",
    14: "frame too long",
};

const integer =
    (size: number) =>
    (value: number): Buffer => {
        const bytes = Buffer.alloc(size);
        bytes.writeUIntLE(value, 0, size);
        return bytes;
    };
export const u8 = integer(1);
export const u16 = integer(2);
export const u32 = integer(4);

/** Frame tells of a change the client has to store. */
export const changesState = (frame: Buffer): boolean => (frame.readUInt8(1) & 3) === Type.Notification && frame.readUInt8(0) >= Notification.FrameCounter;

/** `0x` and 16 digits, most significant byte first. */
export const eui64 = (address: string): Buffer => Buffer.from(address.slice(2), "hex").reverse();
export const readEui64 = (bytes: Buffer, offset: number): string => `0x${Buffer.from(bytes.subarray(offset, offset + 8)).reverse().toString("hex")}`;

export class StatusError extends Error {
    /** Milliseconds to wait after a send over the limit. */
    public readonly retryIn: number | undefined;

    public constructor(answer: Buffer) {
        const status = answer[0] ?? 0;
        super(STATUS[status] ?? `status ${status}`);
        if (status === RATE_LIMITED) this.retryIn = answer.readUInt32LE(1);
    }
}

interface Waiting {
    events: Buffer[];
    resolve(answer: {payload: Buffer; events: Buffer[]}): void;
    reject(error: Error): void;
}

export class Client {
    private readonly write: (frame: Buffer) => void;
    private readonly notify: (command: number, payload: Buffer) => void;
    private readonly requests = new Map<number, Waiting>();
    private readonly confirms = new Map<number, (command: number, status: number) => void>();
    private lastId = 0;
    private closed: string | undefined;

    public constructor(write: (frame: Buffer) => void, notify: (command: number, payload: Buffer) => void) {
        this.write = write;
        this.notify = notify;
    }

    public receive(frame: Buffer): void {
        const command = frame.readUInt8(0);
        const bits = frame.readUInt16LE(1);
        const [type, id, payload] = [bits & 3, bits >> 2, frame.subarray(3)];
        if (type === Type.Notification) {
            if (id === 0) this.notify(command, payload);
            else this.confirms.get(id)?.(command, payload.readUInt8(0));
            return;
        }
        const waiting = this.requests.get(id);
        if (!waiting) return;
        if (type === Type.Event) {
            waiting.events.push(payload);
            return;
        }
        this.requests.delete(id);
        if (payload[0] === 0) waiting.resolve({payload: payload.subarray(1), events: waiting.events});
        else waiting.reject(new StatusError(payload));
    }

    private newId(): number {
        do {
            this.lastId = (this.lastId % 0x3fff) + 1;
        } while (this.requests.has(this.lastId) || this.confirms.has(this.lastId));
        return this.lastId;
    }

    private async ask(id: number, command: number, parts: Buffer[]): Promise<{payload: Buffer; events: Buffer[]}> {
        return await new Promise((resolve, reject) => {
            if (this.closed !== undefined) {
                reject(new Error(this.closed));
                return;
            }
            this.requests.set(id, {events: [], resolve, reject});
            this.write(Buffer.concat([u8(command), u16((id << 2) | Type.Request), ...parts]));
        });
    }

    public async request(command: number, ...parts: Buffer[]): Promise<Buffer> {
        return (await this.ask(this.newId(), command, parts)).payload;
    }

    public async scan(command: number): Promise<Buffer[]> {
        return (await this.ask(this.newId(), command, [])).events;
    }

    /** `confirmed` settles with confirmation `last` or the first failure. */
    private async sendFrame(command: number, last: number, parts: Buffer[]): Promise<{confirmed: Promise<void>}> {
        const id = this.newId();
        const confirmed = new Promise<void>((resolve, reject) => {
            this.confirms.set(id, (command, status) => {
                if (status === 0 && command !== last) return;
                this.confirms.delete(id);
                if (status === 0) resolve();
                else reject(new Error(SEND_STATUS[status] ?? `send status ${status}`));
            });
        });
        confirmed.catch(() => {});
        try {
            await this.ask(id, command, parts);
        } catch (error) {
            this.confirms.delete(id);
            throw error;
        }
        return {confirmed};
    }

    /** Resolves once the destination acknowledged it: flags must ask for that. */
    public async unicast(...parts: Buffer[]): Promise<void> {
        await (await this.sendFrame(Command.SendUnicast, Notification.ApsAckConfirm, parts)).confirmed;
    }

    /** Resolves once it is queued, `confirmed` once its last copy was sent. */
    public async broadcast(command: number, ...parts: Buffer[]): Promise<{confirmed: Promise<void>}> {
        return await this.sendFrame(command, Notification.BroadcastConfirm, parts);
    }

    public close(reason: string): void {
        this.closed = reason;
        for (const {reject} of this.requests.values()) reject(new Error(reason));
        this.requests.clear();
        for (const confirm of [...this.confirms.values()]) confirm(Notification.SendConfirm, 11);
    }
}
