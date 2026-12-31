// IEEE addresses and extended PAN IDs are `0x` and 16 lowercase hex digits

export interface StartOptions {
    /** Serial device or `tcp://host:port`. */
    path: string;
    baudRate: number;
    /** Undefined if not configured. */
    rtscts: boolean | undefined;
    dataFolder: string;
    transmitPower?: number;
    panId: number;
    /** 8 bytes in configuration order. */
    extendedPanId: Buffer;
    networkKey: Buffer;
    channel: number;
    /** Newest one of the configured network counts. */
    backups: NetworkBackup[];
    /** Host knows devices already. */
    paired?: boolean;
    /** Why a backup could not be read. */
    damaged?: string;
}

export interface NetworkBackup {
    panId: number;
    extendedPanId: string;
    networkKey: Buffer;
    keySequence: number;
    frameCounter: number;
    channel: number;
    updateId: number;
    coordinatorIeee: string;
    /** Stick derives its devices' link keys from it. */
    seed?: {key: Buffer; stack: "zstack" | "ezsp"};
    devices: {
        ieee: string;
        networkAddress?: number;
        child: boolean;
        /** Receiver off when idle. Undefined if unknown. */
        sleepy?: boolean;
        linkKey?: {key: Buffer; rxCounter: number; txCounter: number};
    }[];
}

export interface Frame {
    to: number;
    /** Of the device at `to`, tells whether it sleeps. */
    ieee?: string;
    group?: number;
    profile: number;
    cluster: number;
    sourceEndpoint: number;
    endpoint: number;
}

export interface Received {
    from: number;
    group?: number;
    broadcast: boolean;
    profile: number;
    cluster: number;
    sourceEndpoint: number;
    endpoint: number;
    linkquality: number;
    data: Buffer;
}

export type NetworkEvent =
    | {kind: "frame"; frame: Received}
    /** `listening`: known to receive at all times. */
    | {kind: "joined"; networkAddress: number; ieee: string; listening: boolean}
    | {kind: "left"; networkAddress: number; ieee?: string}
    /** Radio gone or stack failed. Never sent for `stop`. */
    | {kind: "disconnected"; reason: string};

export type LogLevel = "error" | "warning" | "info" | "debug";
export type Log = (level: LogLevel, message: string) => void;

export type StartNetwork = (options: StartOptions, onEvent: (event: NetworkEvent) => void, log: Log) => Promise<Coordinator>;

export interface Coordinator {
    readonly ieee: string;
    readonly origin: "resumed" | "restored" | "reset";
    stop(): Promise<void>;
    /** Resolves once a unicast is confirmed by its destination, a broadcast or groupcast once queued. */
    send(frame: Frame, data: Buffer): Promise<void>;
    ownZdo(cluster: number, request: Buffer): Promise<Buffer>;
    /** Without `direct` devices join through routers only. */
    permitJoins(seconds: number, direct: boolean): Promise<void>;
    addInstallCode(ieee: string, key: Buffer): Promise<void>;
    backup(): Promise<NetworkBackup>;
}
