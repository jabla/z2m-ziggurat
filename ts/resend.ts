/** Stack gives up on an answer after 2 s. */
const RESEND_TIME = 1500;
const FLAG = 0x7e;
const REPORT = "Framing error ";
/** OpenThread writes a refused frame into its debug stream in pieces: first one starts with the header. */
const REFUSED = /Framing error \d+: \[[^]*?\x80\x06\x70([0-9A-F]{2}) /;
/** More than a report takes, with other frames in between. */
const LONGEST_REPORT = 2048;

/** Finds refused frames to send them again. Sticks without flow control lose a byte now and then. */
export class Resender {
    private readonly sent = new Map<number, {frame: Buffer; until: number}>();
    private heard = "";

    /** Second flag at the end: if the only one got lost, radio would wait for the next frame. */
    public outgoing(bytes: Buffer): Buffer {
        for (let at = 0; at < bytes.length; ) {
            const end = bytes.indexOf(FLAG, at);
            const next = end < 0 ? bytes.length : end;
            const header = bytes[at];
            if (next > at && header !== undefined) {
                const frame = Buffer.concat([Buffer.of(FLAG), bytes.subarray(at, next), Buffer.of(FLAG, FLAG)]);
                this.sent.set(header, {frame, until: performance.now() + RESEND_TIME});
            }
            at = next + 1;
        }
        return Buffer.concat([bytes, Buffer.of(FLAG)]);
    }

    public refused(bytes: Buffer): Buffer[] {
        this.heard += bytes.toString("latin1");
        const frames: Buffer[] = [];
        for (let report = REFUSED.exec(this.heard); report; report = REFUSED.exec(this.heard)) {
            this.heard = this.heard.slice(report.index + report[0].length);
            const sent = this.sent.get(Number.parseInt(report[1] ?? "", 16));
            if (sent && performance.now() < sent.until) frames.push(sent.frame);
        }
        const start = this.heard.lastIndexOf(REPORT);
        this.heard = start < 0 ? this.heard.slice(-REPORT.length) : this.heard.slice(start, start + LONGEST_REPORT);
        return frames;
    }
}
