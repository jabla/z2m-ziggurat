import type {Coordinator, Frame, NetworkBackup, NetworkEvent, StartNetwork, StartOptions} from "../ts/network.js";

export const IEEE = "0x00124b0000000009";

/** Takes what the adapter sends and lets a test play the network. */
export class FakeNetwork {
    public options: StartOptions | undefined;
    public sent: {frame: Frame; data: Buffer}[] = [];
    public joins: [number, boolean][] = [];
    public codes: [string, Buffer][] = [];
    public stopped = 0;
    public onSend: (frame: Frame, data: Buffer) => Promise<void> | void = () => {};
    public emit: (event: NetworkEvent) => void = () => {};
    public network: NetworkBackup = {
        panId: 0x1a62,
        extendedPanId: "0x0807060504030201",
        networkKey: Buffer.alloc(16, 7),
        keySequence: 1,
        frameCounter: 5000,
        channel: 15,
        updateId: 2,
        coordinatorIeee: IEEE,
        devices: [{ieee: "0x00124b0000000001", networkAddress: 0x1234, child: true, linkKey: {key: Buffer.alloc(16, 2), rxCounter: 3, txCounter: 4}}],
    };

    public get start(): StartNetwork {
        const coordinator: Coordinator = {
            ieee: IEEE,
            origin: "resumed",
            stop: async () => void this.stopped++,
            send: async (frame: Frame, data: Buffer) => {
                this.sent.push({frame, data});
                await this.onSend(frame, data);
            },
            ownZdo: async (cluster: number, request: Buffer) => Buffer.from([request[0] ?? 0, 0, 0, 0, 1, cluster]),
            permitJoins: async (seconds: number, direct: boolean) => void this.joins.push([seconds, direct]),
            addInstallCode: async (ieee: string, key: Buffer) => void this.codes.push([ieee, key]),
            backup: async () => this.network,
        };
        return async (options, onEvent) => {
            this.options = options;
            this.emit = onEvent;
            return coordinator;
        };
    }

    public receive(from: number, cluster: number, data: number[], more: {profile?: number; group?: number; endpoint?: number} = {}): void {
        const {profile = 0x0104, group, endpoint = 1} = more;
        this.emit({
            kind: "frame",
            frame: {from, group, broadcast: false, profile, cluster, sourceEndpoint: endpoint, endpoint: 1, linkquality: 99, data: Buffer.from(data)},
        });
    }
}
