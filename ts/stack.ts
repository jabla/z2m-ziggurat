import {randomFillSync} from "node:crypto";
import type {LogLevel} from "./network.js";

/** What wasm/src/lib.rs exports. */
interface Exports {
    memory: WebAssembly.Memory;
    input(length: number): number;
    serial_in(): void;
    frame_in(): void;
    poll(): number;
    start(logLevel: number): void;
}

export const LOG_LEVELS: LogLevel[] = ["error", "warning", "info", "debug"];

export interface Host {
    serialOut(bytes: Buffer): void;
    frameOut(frame: Buffer): void;
    /** True: handled before anything else goes to the radio. If that throws, stack ends and radio gets nothing more. */
    first(frame: Buffer): boolean;
    log(level: LogLevel, line: string): void;
    /** Stack trapped or lost the radio. Nothing works from here on. */
    failed(reason: string): void;
}

const LONGEST_TIMEOUT = 0x7fffffff;

/**
 * Stack works only inside `poll`, called after each input and when its next timer is due. Output waits until `poll`
 * returned: host may call back in here at once.
 */
export class Stack {
    private readonly host: Host;
    private readonly exports: Exports;
    private bytes: Uint8Array<ArrayBuffer>;
    private timer: NodeJS.Timeout | undefined;
    private serial: Buffer[] = [];
    private frames: Buffer[] = [];
    private lines: [LogLevel, string][] = [];
    private lost: string | undefined;
    private state: "idle" | "running" | "again" | "ended" = "idle";

    public constructor(module: WebAssembly.Module, host: Host) {
        this.host = host;
        const imports = {
            now: () => performance.now(),
            random: (pointer: number, length: number) => void randomFillSync(this.memory(), pointer, length),
            serial_out: (pointer: number, length: number) => void this.serial.push(this.copy(pointer, length)),
            frame_out: (pointer: number, length: number) => void this.frames.push(this.copy(pointer, length)),
            link_ended: (pointer: number, length: number) => {
                this.lost = this.copy(pointer, length).toString();
            },
            log: (level: number, pointer: number, length: number) =>
                void this.lines.push([LOG_LEVELS[level] ?? "debug", this.copy(pointer, length).toString()]),
        };
        this.exports = new WebAssembly.Instance(module, {host: imports}).exports as unknown as Exports;
        this.bytes = new Uint8Array(this.exports.memory.buffer);
    }

    /** Growing memory detaches older views. */
    private memory(): Uint8Array<ArrayBuffer> {
        if (this.bytes.byteLength === 0) this.bytes = new Uint8Array(this.exports.memory.buffer);
        return this.bytes;
    }

    private copy(pointer: number, length: number): Buffer {
        return Buffer.from(this.memory().subarray(pointer, pointer + length));
    }

    public start(level: LogLevel): void {
        this.run(() => this.exports.start(LOG_LEVELS.indexOf(level)));
    }

    public serialIn(bytes: Uint8Array): void {
        this.run(() => {
            this.pass(bytes);
            this.exports.serial_in();
        });
    }

    public frameIn(frame: Uint8Array): void {
        this.run(() => {
            this.pass(frame);
            this.exports.frame_in();
        });
    }

    public end(): void {
        this.state = "ended";
        clearTimeout(this.timer);
    }

    private pass(bytes: Uint8Array): void {
        const pointer = this.exports.input(bytes.length);
        this.memory().set(bytes, pointer);
    }

    private run(input: () => void): void {
        if (this.state === "ended") return;
        try {
            input();
            // Called from a delivery: loop below polls once more
            if (this.state !== "idle") {
                this.state = "again";
                return;
            }
            let wait: number;
            do {
                this.state = "running";
                wait = this.exports.poll();
                this.deliver();
                if (this.lost !== undefined && !this.isIn("ended")) throw new Error(this.lost);
            } while (this.isIn("again"));
            if (this.isIn("ended")) return;
            this.state = "idle";
            clearTimeout(this.timer);
            if (wait !== Number.POSITIVE_INFINITY) {
                this.timer = setTimeout(() => this.run(() => {}), Math.min(Math.ceil(wait), LONGEST_TIMEOUT));
            }
        } catch (error) {
            this.end();
            // After a panic they tell why
            this.log();
            const trapped = error instanceof WebAssembly.RuntimeError;
            this.host.failed(trapped ? `internal error in the Zigbee stack: ${error.message}` : (error as Error).message);
        }
    }

    /** Compiler does not see that calls change the state. */
    private isIn(state: Stack["state"]): boolean {
        return this.state === state;
    }

    private log(): void {
        for (const [level, line] of this.lines.splice(0)) this.host.log(level, line);
    }

    private deliver(): void {
        const {serial, frames, host} = this;
        this.serial = [];
        this.frames = [];
        this.log();
        const rest: Buffer[] = [];
        for (const frame of frames) {
            if (host.first(frame)) host.frameOut(frame);
            else rest.push(frame);
        }
        const hands = rest.map((frame) => () => host.frameOut(frame));
        if (serial.length > 0) hands.unshift(() => host.serialOut(Buffer.concat(serial)));
        for (const hand of hands) {
            try {
                hand();
            } catch (error) {
                host.log("error", `Handling the output of the stack: ${error}`);
            }
        }
    }
}
