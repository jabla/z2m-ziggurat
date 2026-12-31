import {createCipheriv} from "node:crypto";
import {createServer, type Server, type Socket} from "node:net";

const [RESET, GET, SET, IS] = [1, 2, 3, 6];
const [LAST_STATUS, VERSION, HARDWARE_ADDRESS, DEBUG, STREAM_RAW] = [0, 2, 8, 112, 113];
export const FIRMWARE = "OPENTHREAD/1.2.3; TEST";
const [HARDWARE, RESET_SOFTWARE, CCA_FAILURE] = [Buffer.from("00124b00000000aa", "hex"), 114, 18];

const u16 = (value: number): number[] => [value & 0xff, value >> 8];

function crc(data: Iterable<number>, start: number): number {
    let value = start;
    for (const byte of data) {
        value ^= byte;
        for (let bit = 0; bit < 8; bit++) value = value & 1 ? (value >> 1) ^ 0x8408 : value >> 1;
    }
    return value;
}

function hdlc(payload: number[]): Buffer {
    const escaped = [...payload, ...u16(~crc(payload, 0xffff) & 0xffff)].flatMap((byte) =>
        [0x7e, 0x7d, 0x11, 0x13, 0xf8].includes(byte) ? [0x7d, byte ^ 0x20] : [byte],
    );
    return Buffer.from([0x7e, ...escaped, 0x7e]);
}

/** Radio with OpenThread's RCP firmware, on TCP. Takes every command, sends nothing on air. */
export class Rcp {
    public resets = 0;
    public channel = 0;
    public silent = false;
    /** Channel is never free. */
    public busy = false;
    /** Sends XON and XOFF between its bytes. */
    public chatty = false;
    /** Every how many frames one loses a byte, as on a stick without flow control. 0 is never. */
    public refuses = 0;
    /** Questions for the version so far. */
    public questions = 0;
    public onReset: () => void = () => this.announceReset();
    private readonly server: Server;
    private socket: Socket | undefined;
    private port = 0;
    private rest: number[] = [];
    private frames = 0;

    public constructor() {
        this.server = createServer((socket) => {
            this.socket = socket;
            this.rest = [];
            socket.setNoDelay(true);
            socket.on("error", () => {});
            socket.on("data", (data) => this.receive(data));
        });
    }

    public async listen(): Promise<string> {
        await new Promise<void>((resolve) => this.server.listen(this.port, "127.0.0.1", resolve));
        this.port = (this.server.address() as {port: number}).port;
        return `tcp://127.0.0.1:${this.port}`;
    }

    /** Gone, like a radio that leaves the USB bus. */
    public leave(): void {
        this.server.close();
        this.socket?.destroy();
    }

    public announceReset(status = RESET_SOFTWARE): void {
        this.answer(0, [LAST_STATUS, status]);
    }

    /** Frames from the air, in one piece. */
    public hear(frames: Buffer[]): void {
        const metadata = [0xd8, 0xa0, 0, 0, 10, 0, 15, 200, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0];
        const spinel = frames.map((frame) => {
            const checked = [...frame, ...u16(crc(frame, 0))];
            return hdlc([0x80, IS, STREAM_RAW, ...u16(checked.length), ...checked, ...metadata]);
        });
        this.send(Buffer.concat(spinel));
    }

    private answer(transaction: number, payload: number[]): void {
        const frame = hdlc([0x80 | transaction, IS, ...payload]);
        if (!this.silent) this.send(this.chatty ? Buffer.from([...frame].flatMap((byte) => [0x13, byte, 0x11])) : frame);
    }

    protected send(bytes: Buffer): void {
        this.socket?.write(bytes);
    }

    protected receive(data: Buffer): void {
        for (const byte of data) {
            if (byte !== 0x7e) {
                this.rest.push(byte);
                continue;
            }
            const frame: number[] = [];
            for (let at = 0; at < this.rest.length; at++) frame.push(this.rest[at] === 0x7d ? (this.rest[++at] ?? 0) ^ 0x20 : (this.rest[at] ?? 0));
            this.rest = [];
            if (frame.length <= 3) continue;
            if (this.refuses > 0 && ++this.frames % this.refuses === 0) this.refuse(frame.slice(0, -1));
            else this.handle(frame.slice(0, -2));
        }
    }

    /** OpenThread reports a wrong checksum in its debug stream, in pieces. */
    private refuse(frame: number[]): void {
        const bytes = frame.map((byte) => byte.toString(16).toUpperCase().padStart(2, "0")).join(" ");
        for (const text of ["Framing error 6: [", `${bytes}]\n`]) this.answer(0, [DEBUG, ...Buffer.from(text)]);
    }

    private handle([header = 0, command, ...rest]: number[]): void {
        const transaction = header & 0xf;
        if (command === RESET) {
            this.resets++;
            this.onReset();
            return;
        }
        // Properties are packed integers, 7 bits to a byte
        const size = rest.findIndex((byte) => byte < 0x80) + 1;
        const [property, value] = [rest.slice(0, size), rest.slice(size)];
        if (command === GET && property[0] === VERSION) {
            this.questions++;
            this.answer(transaction, [VERSION, ...Buffer.from(`${FIRMWARE}\0`)]);
        } else if (command === GET) this.answer(transaction, [...property, ...(property[0] === HARDWARE_ADDRESS ? HARDWARE : [0])]);
        else if (command === SET && property[0] === STREAM_RAW) this.answer(transaction, [LAST_STATUS, this.busy ? CCA_FAILURE : 0, 0]);
        else if (command === SET) {
            if (property[0] === 33) this.channel = value[0] ?? 0;
            this.answer(transaction, [...property, ...value]);
        }
    }
}

interface OpenOptions {
    path: string;
    baudRate: number;
    rtscts: boolean;
}

/** Same radio on a serial port. Understands only bytes at its own baud rate. */
export class SerialRcp extends Rcp {
    private static readonly ports = new Map<string, SerialRcp>();
    /** What serialport uses in place of a real port. */
    public static readonly binding = {
        list: async () => await Promise.resolve([]),
        open: async (options: OpenOptions) => await (SerialRcp.ports.get(options.path) as SerialRcp).connect(options),
    };

    public open = false;
    public opened: Pick<OpenOptions, "baudRate" | "rtscts">[] = [];
    /** Write with hardware flow control could not leave. Closing a real port would take 30 s. */
    public stuck = false;
    public rates: number[] = [];
    /** Milliseconds from opening the port to the start. Bytes before that wait or, with `loses`, get lost. */
    public bootTime = 0;
    public loses = false;
    private readonly baudRate: number;
    private readonly cts: boolean | "unknown";
    private rate = 0;
    private ready = 0;
    private late = 0;
    private readonly waiting: Buffer[] = [];
    private wake: (error?: Error) => void = () => {};

    /** `cts`: what the port tells about that line. */
    public constructor(baudRate: number, cts: boolean | "unknown" = false) {
        super();
        this.baudRate = baudRate;
        this.cts = cts;
    }

    public override async listen(): Promise<string> {
        const path = `/dev/rcp${SerialRcp.ports.size}`;
        SerialRcp.ports.set(path, this);
        return await Promise.resolve(path);
    }

    public override leave(): void {
        this.wake(new Error("the device is gone"));
    }

    protected override send(bytes: Buffer): void {
        this.waiting.push(this.rate === this.baudRate ? bytes : Buffer.alloc(bytes.length, 0xff));
        this.wake();
    }

    private async connect({path, baudRate, rtscts}: OpenOptions) {
        this.open = true;
        this.opened.push({baudRate, rtscts});
        this.rate = baudRate;
        this.ready = performance.now() + this.bootTime;
        this.waiting.length = 0;
        const port = {
            isOpen: true,
            openOptions: {path, baudRate, rtscts},
            read: async (buffer: Buffer, offset: number, length: number) => {
                while (this.waiting.length === 0) {
                    await new Promise<void>((resolve, reject) => (this.wake = (error) => (error ? reject(error) : resolve())));
                }
                const bytes = this.waiting.shift() as Buffer;
                if (bytes.length > length) this.waiting.unshift(bytes.subarray(length));
                return {buffer, bytesRead: bytes.copy(buffer, offset, 0, length)};
            },
            write: async (bytes: Buffer) => {
                this.stuck ||= rtscts && this.cts === false;
                const boots = this.ready - performance.now();
                if (this.stuck || this.rate !== this.baudRate || (boots > 0 && this.loses)) return await Promise.resolve();
                if (boots > 0) setTimeout(() => this.receive(bytes), boots + 5 * this.late++);
                else this.receive(bytes);
            },
            update: async (options: {baudRate: number}) => {
                this.rate = options.baudRate;
                this.rates.push(this.rate);
                this.waiting.length = 0;
                return await Promise.resolve();
            },
            get: async () => {
                if (this.cts === "unknown") throw new Error("cannot get");
                return await Promise.resolve({cts: this.cts, dsr: false, dcd: false});
            },
            close: async () => {
                this.open = port.isOpen = false;
                this.wake(Object.assign(new Error("canceled"), {canceled: true}));
                return await Promise.resolve();
            },
        };
        return await Promise.resolve(port);
    }
}

/** Router's report to the coordinator, without a request for an acknowledgement. */
export function report(networkKey: Buffer, panId: number, counter: number): Buffer {
    const [source, ieee] = [0x1234, Buffer.from("7766554433221100", "hex")];
    const aps = Buffer.from([0, 1, ...u16(6), ...u16(0x0104), 1, counter & 0xff, 1, 2, 3]);
    const header = Buffer.from([...u16(0x0208), ...u16(0), ...u16(source), 30, counter & 0xff]);
    const sequence = Buffer.alloc(4);
    sequence.writeUInt32LE(counter);
    const security = (level: number): Buffer => Buffer.concat([Buffer.from([0x28 | level]), sequence, ieee, Buffer.from([0])]);
    const nonce = Buffer.concat([ieee, sequence, Buffer.from([0x2d])]);
    const cipher = createCipheriv("aes-128-ccm", networkKey, nonce, {authTagLength: 4});
    cipher.setAAD(Buffer.concat([header, security(5)]), {plaintextLength: aps.length});
    const encrypted = Buffer.concat([cipher.update(aps), cipher.final()]);
    const mac = Buffer.from([...u16(0x8861), counter & 0xff, ...u16(panId), ...u16(0), ...u16(source)]);
    // Security level does not go on air
    return Buffer.concat([mac, header, security(0), encrypted, cipher.getAuthTag()]);
}
