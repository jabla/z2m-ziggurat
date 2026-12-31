import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {Resender} from "../ts/resend.js";

const frame = (hex: string): Buffer => Buffer.from(`7e${hex}7e`, "hex");
const SET_POWER = frame("8203250861d6");
const GET_ADDRESS = frame("810208042f");
const sent = (bytes: Buffer): Buffer => Buffer.concat([bytes, Buffer.of(0x7e)]);
/** OpenThread's report of a frame with a byte missing, one debug message per piece. */
const report = (bytes: string): Buffer =>
    Buffer.concat([Buffer.from("~\x80\x06\x70Framing error 6: [\x12\x34~", "latin1"), Buffer.from(`~\x80\x06\x70${bytes}]\n\x56\x78~`, "latin1")]);

describe("A frame the radio refused", () => {
    beforeEach(() => void vi.useFakeTimers({toFake: ["performance"]}));
    afterEach(() => void vi.useRealTimers());

    it("goes out again, found by its transaction", () => {
        const resender = new Resender();
        resender.outgoing(Buffer.concat([SET_POWER, GET_ADDRESS]));
        expect(resender.refused(report("82 03 25 08 D6"))).toEqual([sent(SET_POWER)]);
        expect(resender.refused(report("81 02 08 2F"))).toEqual([sent(GET_ADDRESS)]);
        // Both reports in one read
        expect(resender.refused(Buffer.concat([report("81 02 08 2F"), report("82 03 25 08 D6")]))).toEqual([sent(GET_ADDRESS), sent(SET_POWER)]);
    });

    it("is found in a report that comes byte by byte, with a received frame in between", () => {
        const resender = new Resender();
        resender.outgoing(SET_POWER);
        const [first, second] = [report("82 03 25 08 D6").subarray(0, 25), report("82 03 25 08 D6").subarray(25)];
        const found = [...first, ...Buffer.from("7e8006712d00617e", "hex"), ...second].flatMap((byte) => resender.refused(Buffer.of(byte)));
        expect(found).toEqual([sent(SET_POWER)]);
    });

    it("stays lost if its header is, or if the stack gave up on it", () => {
        const resender = new Resender();
        resender.outgoing(SET_POWER);
        expect(resender.refused(report("03 25 08 61 D6"))).toEqual([]);
        vi.advanceTimersByTime(2000);
        expect(resender.refused(report("82 03 25 08 D6"))).toEqual([]);
    });

    it("is the last one of its transaction", () => {
        const resender = new Resender();
        resender.outgoing(SET_POWER);
        const next = frame("82032001aabb");
        resender.outgoing(next);
        expect(resender.refused(report("82 03 01 AA BB"))).toEqual([sent(next)]);
    });

    it("adds only a flag to what goes out", () => {
        expect(new Resender().outgoing(SET_POWER)).toEqual(sent(SET_POWER));
    });
});
