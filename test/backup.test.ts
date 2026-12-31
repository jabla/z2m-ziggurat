import {mkdtempSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {describe, expect, it} from "vitest";
import {fromHerdsman, readBackupFile, toHerdsman} from "../ts/backup.js";
import * as BackupUtils from "zigbee-herdsman/dist/utils/backup.js";
import {FakeNetwork, IEEE} from "./fake.js";

const {network} = new FakeNetwork();
const DEVICE = "0x00124b0000000001";
const OTHER = "0x00124b0000000002";

function file(content: unknown): string {
    const path = join(mkdtempSync(join(tmpdir(), "z2m-ziggurat-")), "coordinator_backup.json");
    writeFileSync(path, JSON.stringify(content));
    return path;
}

describe("the coordinator backup", () => {
    it("comes back the same through herdsman's file", () => {
        const seed = {key: Buffer.alloc(16, 4), stack: "zstack" as const};
        const path = file(BackupUtils.toUnifiedBackup(toHerdsman({...network, seed}, [])));
        expect(readBackupFile(path)).toEqual({...network, seed});
    });

    it("lists devices the network has no data about, but not the coordinator", () => {
        const {devices} = toHerdsman(network, [IEEE, DEVICE, OTHER]);
        expect(devices.map((device) => `0x${device.ieeeAddress.toString("hex")}`)).toEqual([DEVICE, OTHER]);
    });

    it("turns the addresses of an ember stick around and leaves its hashed link keys out", () => {
        const backup = toHerdsman(network, []);
        backup.networkOptions.extendedPanId.reverse();
        backup.coordinatorIeeeAddress.reverse();
        for (const device of backup.devices) device.ieeeAddress.reverse();
        backup.ezsp = {version: 13, hashed_tclk: Buffer.alloc(16, 6)};
        expect(readBackupFile(file(BackupUtils.toUnifiedBackup(backup)))).toMatchObject({
            ...network,
            seed: {key: Buffer.alloc(16, 6), stack: "ezsp"},
            devices: [{...network.devices[0], linkKey: undefined}],
        });
    });

    it("takes network address 0 of a device as unknown", () => {
        const backup = toHerdsman(network, []);
        for (const device of backup.devices) device.networkAddress = 0;
        expect(fromHerdsman(backup).devices[0]?.networkAddress).toBeUndefined();
    });

    it("is not there on a first start and has to have a known format", () => {
        expect(readBackupFile("/nonexistent/coordinator_backup.json")).toBeUndefined();
        expect(() => readBackupFile(file({metadata: {format: "zigpy/open-coordinator-backup", version: 2}}))).toThrow("unknown format");
    });
});
