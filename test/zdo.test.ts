import {describe, expect, it} from "vitest";
import {
    announcedDevice,
    channelChange,
    describedDevice,
    ENDPOINTS,
    neighborTable,
    nodeDescriptorRequest,
    type OwnTables,
    ownAnswer,
    parseAddresses,
    parseChildren,
    parseRoutes,
} from "../ts/zdo.js";

const hex = (text: string): Buffer => Buffer.from(text.replaceAll(" ", ""), "hex");
const SLEEPY = {ieee: "0x005a16514d020001", networkAddress: 0x9000, type: "endDevice", listening: false, child: true, linkquality: 0} as const;
const LISTENING = {...SLEEPY, ieee: "0x005a16514d020002", networkAddress: 0x2000, listening: true} as const;
const ROUTER = {ieee: "0x005a16514d010001", networkAddress: 0x3000, type: "router", listening: true, child: true, linkquality: 200} as const;
const TABLES: OwnTables = {
    extendedPanId: hex("0102030405060708"),
    endpoints: ENDPOINTS,
    neighbors: [SLEEPY, LISTENING, ROUTER],
    routes: Array.from({length: 20}, (_, index) => ({destination: 0x5000 - index, nextHop: 0x3000})),
};

describe("the coordinator's own answers", () => {
    // Answers of Ziggurat's own code with the same tables
    it.each([
        ["endpoint 1", 0x0004, "42 0000 01", "42 00 0000 1a 01040105000105000006000a0019000105040100200000050205"],
        ["endpoint 242", 0x0004, "42 0000 f2", "42 00 0000 0a f2e0a164000100012100"],
        ["an endpoint it does not have", 0x0004, "42 0000 02", "42 83 0000 00"],
        ["endpoint 0", 0x0004, "42 0000 00", "42 82 0000 00"],
        ["endpoint 255", 0x0004, "42 0000 ff", "42 82 0000 00"],
        ["its endpoints", 0x0005, "42 0000", "42 00 0000 02 01f2"],
        [
            "its neighbors",
            0x0031,
            "42 00",
            "42 00 03 00 02 0102030405060708 0200024d51165a00 0020 16 02 01 00 0102030405060708 0100014d51165a00 0030 15 02 01 c8",
        ],
        ["its neighbors from the third on", 0x0031, "42 02", "42 00 03 02 01 0102030405060708 0100024d51165a00 0090 12 02 01 00"],
        ["its neighbors from past the end", 0x0031, "42 c8", "42 00 03 c8 00"],
        ["its routes from the 19th on", 0x0032, "42 12", "42 00 14 12 02 ff4f 00 0030 0050 00 0030"],
        ["a request to bind", 0x0021, "42 00", "42 84"],
        ["a request to leave", 0x0034, "42 0000000000000000 00", "42 84"],
        ["a cluster that does not exist", 0x0099, "42", "42 84"],
    ])("%s", (_name, cluster, request, answer) => {
        expect(ownAnswer(cluster, hex(request), TABLES)?.toString("hex")).toBe(answer.replaceAll(" ", ""));
    });

    it("fill a frame with routes", () => {
        const routes = ownAnswer(0x0032, hex("4200"), TABLES);
        expect(routes?.subarray(0, 7)).toEqual(hex("42 00 14 00 12 ed4f"));
        expect(routes?.length).toBe(95);
    });

    it.each([
        ["a response", 0x8002, "42 0000"],
        ["an empty request", 0x0031, ""],
        ["an empty request of an unknown cluster", 0x0099, ""],
    ])("none to %s", (_name, cluster, request) => {
        expect(ownAnswer(cluster, hex(request), TABLES)).toBeUndefined();
    });
});

describe("the tables of the protocol", () => {
    it("are parsed", () => {
        expect(parseChildren([hex("0100024d51165a00 0090 04 2c010000"), hex("0200024d51165a00 0020 05 00000000")])).toEqual([
            {ieee: SLEEPY.ieee, networkAddress: 0x9000, type: "endDevice", listening: false},
            {ieee: LISTENING.ieee, networkAddress: 0x2000, type: "endDevice", listening: true},
        ]);
        expect(parseRoutes([hex("9d23 0030 05")])).toEqual([{destination: 0x239d, nextHop: 0x3000}]);
        expect(parseAddresses([hex("0100014d51165a00 0030")])).toEqual([{ieee: ROUTER.ieee, networkAddress: 0x3000}]);
    });

    it("give the neighbors", () => {
        const child = {ieee: SLEEPY.ieee, networkAddress: 0x9000, type: "endDevice", listening: false} as const;
        const addresses = [ROUTER, {ieee: "0x005a16514d010002", networkAddress: 0x3001}, {ieee: "0x005a16514d010003", networkAddress: 0x3002}];
        // 0x7777 has no known IEEE address
        const routes = [{nextHop: 0x3001}, {nextHop: 0x3001}, {nextHop: 0x7777}];
        const table = neighborTable([child], routes, addresses, new Map([[0x3000, 200]]), [0x3000]);
        expect(table).toEqual([SLEEPY, ROUTER, {...ROUTER, ieee: "0x005a16514d010002", networkAddress: 0x3001, child: false, linkquality: 0}]);
    });
});

describe("the messages of other devices", () => {
    it("tell a channel change", () => {
        expect(channelChange(0x0038, hex("01 00001000 fe 05"))).toEqual({channel: 20, updateId: 5});
        expect(channelChange(0x0038, hex("01 00f8ff07 fe 05"))).toBeUndefined();
        expect(channelChange(0x0038, hex("01 00001000 05 01"))).toBeUndefined();
        expect(channelChange(0x0038, hex("01 00040000 fe 05"))).toBeUndefined();
        expect(channelChange(0x0038, hex("01 00001000 fe"))).toBeUndefined();
        expect(channelChange(0x0036, hex("01 00001000 fe 05"))).toBeUndefined();
    });

    it("tell who keeps the receiver on", () => {
        expect(announcedDevice(hex("01 cbbc 0100024d51165a00 80"))).toEqual({networkAddress: 0xbccb, ieee: SLEEPY.ieee, listening: false});
        expect(announcedDevice(hex("02 fa2f 0100014d51165a00 8e"))).toEqual({networkAddress: 0x2ffa, ieee: ROUTER.ieee, listening: true});
        expect(announcedDevice(hex("01 cbbc 0100"))).toBeUndefined();

        expect(nodeDescriptorRequest(0xdc96)).toEqual(hex("00 96dc"));
        const listening = describedDevice(hex("00 00 96dc 02408c5f125252 00002c52000000"));
        expect(listening).toEqual({networkAddress: 0xdc96, type: "endDevice", listening: true});
        expect(describedDevice(hex("00 00 cbbc 0240805f117f64 00002c64000000"))?.listening).toBe(false);
        expect(describedDevice(hex("00 00 fa2f 01408e02105252 00002c52000000"))?.type).toBe("router");
        expect(describedDevice(hex("00 81 cbbc"))).toBeUndefined();
        expect(describedDevice(hex("00 00 cbbc 0240"))).toBeUndefined();
    });
});
