import {mkdtempSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {autoDetect} from "@serialport/bindings-cpp";
import {describe, expect, it, vi} from "vitest";
import {radioPath, ZigguratAdapter} from "../ts/adapter.js";
import {needsFlowControl, use} from "../ts/herdsman.js";
import {findHost, register} from "../ts/register.js";
import {FakeNetwork} from "./fake.js";

const host = findHost();
const {Adapter} = host;
const NETWORK = {panID: 1, extendedPanID: [1, 2, 3, 4, 5, 6, 7, 8], networkKey: Array(16).fill(7), channelList: [15]};

describe("register", () => {
    it("gives every port to this adapter, whatever adapter is configured", async () => {
        const {start} = new FakeNetwork();
        register(host, async (_host, ...options) => new ZigguratAdapter(...options, start));
        for (const path of ["/dev/ttyACM0", "tcp://192.0.2.1:6638"]) {
            const adapter = await Adapter.create(NETWORK, {path, adapter: "ember"}, "/tmp/coordinator_backup.json", {disableLED: false});
            expect(adapter).toBeInstanceOf(ZigguratAdapter);
        }
    });
});

describe("a stick herdsman knows", () => {
    it("tells whether it needs flow control", async () => {
        const folder = mkdtempSync(join(tmpdir(), "z2m-ziggurat-"));
        const [port, link] = [join(folder, "ttyUSB0"), join(folder, "by-id")];
        writeFileSync(port, "");
        symlinkSync(port, link);
        const usb = {path: port, vendorId: "10c4", productId: "ea60", manufacturer: "Nabu Casa", pnpId: "usb-Nabu_Casa_SkyConnect_v1.0_0123-if00-port0"};
        const list = vi.spyOn(autoDetect(), "list");
        list.mockResolvedValue([usb] as never);
        expect(await needsFlowControl(port)).toBe(true);
        expect(await needsFlowControl(link)).toBe(true);
        list.mockResolvedValue([{...usb, manufacturer: "ITEAD", pnpId: "usb-Itead_Sonoff_Zigbee_3.0_USB_Dongle_Plus_V2_0123-if00-port0"}] as never);
        expect(await needsFlowControl(port)).toBe(false);
        list.mockRejectedValue(new Error("no udevadm"));
        expect(await needsFlowControl(port)).toBe(false);
        expect(await needsFlowControl("/dev/nonexistent")).toBe(false);
        list.mockResolvedValue([usb] as never);
        use({...host, matchUsbAdapter: undefined});
        expect(await needsFlowControl(port)).toBe(false);
        list.mockRestore();
    });
});

describe("the port", () => {
    it.each(["/dev/serial/by-id/usb-Stick", "tcp://stick.example:6638"])("%s", (port) => {
        expect(radioPath(port)).toBe(port);
    });

    it.each([undefined, "", "tcp://stick.example", "ttyACM0"])("refuses %s", (port) => {
        expect(() => radioPath(port)).toThrow("names no radio");
    });
});
