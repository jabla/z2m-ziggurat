import type {EventEmitter} from "node:events";
import type {AdapterTransport} from "./herdsman.js";

export type Port = InstanceType<typeof AdapterTransport>;

/** What ready-made RCP firmware uses. */
const BAUD_RATES = [460800, 115200, 921600, 230400];
/** Spinel's question for the firmware version, in a transaction the stack does not use. */
const QUESTION = Buffer.from("7e8f020245907e", "hex");
const ANSWER = /\x8f\x06\x02([\x20-\x7c]+)\0/;
/** Spinel's reset command as Ziggurat sends it and the status that announces it. */
const RESET = Buffer.from("7e800102eaf07e", "hex");
const RESET_DONE = /\x80\x06\x00[\x70-\x7f]/;
const RESET_TIME = 1000;
/** Radio answers after some 10 ms. First question after opening the port may get lost. */
const QUESTIONS = 3;
const ANSWER_TIME = 100;

export const wait = async (ms: number): Promise<void> => await new Promise((resolve) => setTimeout(resolve, ms));

export async function within<T>(ms: number, reason: string, work: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(reason)), ms);
    });
    return await Promise.race([work, late]).finally(() => clearTimeout(timer));
}

type Listen = (hear: (bytes: Buffer) => void) => void;

/** Resolves with the first match in what the radio sends. */
async function heard(listen: Listen, wanted: RegExp): Promise<RegExpExecArray> {
    return await new Promise((resolve) => {
        let received = "";
        listen((bytes) => {
            received += bytes.toString("latin1");
            const found = wanted.exec(received);
            if (found) resolve(found);
        });
    });
}

/** Some firmware puts XON and XOFF between its bytes. Spinel escapes both in data: a bare one is never data. */
export const withoutXonXoff = (bytes: Buffer): Buffer => bytes.filter((byte) => byte !== 0x11 && byte !== 0x13) as Buffer;

/**
 * From 26.4 on Node runs no microtasks after a native module's callback, but serialport needs them: a read would wait
 * for the next timer. An empty immediate runs them at once.
 */
export function wakeAfterReads(port: Port): void {
    const {poller} = (port.serialPortInstance?.port ?? {}) as {poller?: EventEmitter};
    for (const event of ["readable", "writable"]) poller?.on(event, () => setImmediate(() => {}));
}

/** If the radio ignores hardware flow control, a write with it never leaves and closing the port takes 30 s. */
export async function isClearToSend(port: Port): Promise<boolean> {
    try {
        return (await port.get())?.cts !== false;
    } catch {
        // Not every port can tell
        return true;
    }
}

/**
 * Asks at baud rate `first`, then at the others, for `time` ms.
 * Port stays open: some boards restart each time it is opened.
 */
export async function findBaudRate(
    port: Port,
    listen: Listen,
    first: number,
    time: number,
): Promise<{baudRate: number; version: string} | undefined> {
    const {serialPortInstance: serial} = port;
    const end = performance.now() + time;
    const baudRates = [...new Set([first, ...BAUD_RATES])];
    for (let turn = 0; performance.now() < end; turn++) {
        const baudRate = baudRates[turn % baudRates.length] ?? first;
        // Errors do not matter: unsupported baud rate gets no answer
        await new Promise<void>((resolve) => void serial?.update({baudRate}, () => resolve()));
        const answer = heard(listen, ANSWER).then(([, version]) => version);
        for (let question = 0; question < QUESTIONS; question++) {
            if (!port.isOpen) throw new Error("the port is gone");
            port.write(QUESTION);
            const version = await Promise.race([answer, wait(ANSWER_TIME)]);
            if (version === undefined) continue;
            // Answers to earlier questions are not for the stack
            listen(() => {});
            await wait(ANSWER_TIME);
            return {baudRate, version};
        }
    }
    return undefined;
}

/** False if the radio did not confirm it. */
export async function reset(port: Port, listen: Listen): Promise<boolean> {
    const announced = heard(listen, RESET_DONE).then(() => true);
    for (let attempt = 0; attempt < 2; attempt++) {
        if (port.isOpen) port.write(RESET);
        if (await within(RESET_TIME, "", announced).catch(() => false)) return true;
    }
    return false;
}
