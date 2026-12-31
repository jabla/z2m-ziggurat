import {existsSync, readFileSync} from "node:fs";
import type * as Models from "zigbee-herdsman/dist/models/index.js";
import type {NetworkBackup} from "./network.js";
import * as BackupUtils from "zigbee-herdsman/dist/utils/backup.js";

const toHex = (address: Buffer): string => `0x${address.toString("hex")}`;
const fromHex = (address: string): Buffer => Buffer.from(address.slice(2), "hex");
const reversed = (address: Buffer): Buffer => Buffer.from(address).reverse();

export const hasDevices = (path: string): boolean => existsSync(path) && /"type":"(Router|EndDevice)"/.test(readFileSync(path, "utf8"));

/** Reads coordinator_backup.json, also from other adapters. */
export function readBackupFile(path: string): NetworkBackup | undefined {
    if (!existsSync(path)) return undefined;
    const text = readFileSync(path, "utf8");
    let file;
    try {
        file = JSON.parse(text);
    } catch {
        // JSON.parse error shows part of the file, maybe a key
        throw new Error(`${path} is damaged`);
    }
    if ("adapterType" in file) return fromHerdsman(BackupUtils.fromLegacyBackup(file));
    if (file.metadata?.format !== "zigpy/open-coordinator-backup" || file.metadata.version !== 1) {
        throw new Error(`${path} has an unknown format`);
    }
    return fromHerdsman(BackupUtils.fromUnifiedBackup(file));
}

export function fromHerdsman(backup: Models.Backup): NetworkBackup {
    const hashed = backup.ezsp?.hashed_tclk;
    const zstack = backup.znp?.trustCenterLinkKeySeed;
    // Ember backup: addresses least significant byte first, link keys only as hashes. Stack derives the keys from the seed.
    const ember = hashed !== undefined;
    const address = (value: Buffer): string => toHex(ember ? reversed(value) : value);
    return {
        panId: backup.networkOptions.panId,
        extendedPanId: address(backup.networkOptions.extendedPanId),
        networkKey: backup.networkOptions.networkKey,
        keySequence: backup.networkKeyInfo.sequenceNumber,
        frameCounter: backup.networkKeyInfo.frameCounter,
        channel: backup.logicalChannel,
        updateId: backup.networkUpdateId,
        coordinatorIeee: address(backup.coordinatorIeeeAddress),
        seed: hashed ? {key: hashed, stack: "ezsp"} : zstack ? {key: zstack, stack: "zstack"} : undefined,
        devices: backup.devices.map((device) => ({
            ieee: address(device.ieeeAddress),
            // 0 is the coordinator's own address: means unknown here
            networkAddress: device.networkAddress || undefined,
            child: device.isDirectChild,
            linkKey: ember ? undefined : device.linkKey,
        })),
    };
}

/** `known`: devices in the host's database. */
export function toHerdsman(backup: NetworkBackup, known: string[]): Models.Backup {
    const missing = known.filter((ieee) => ieee !== backup.coordinatorIeee && !backup.devices.some((device) => device.ieee === ieee));
    const devices: NetworkBackup["devices"] = [...backup.devices, ...missing.map((ieee) => ({ieee, child: false}))];
    const {seed} = backup;
    return {
        networkOptions: {
            panId: backup.panId,
            extendedPanId: fromHex(backup.extendedPanId),
            channelList: [backup.channel],
            networkKey: backup.networkKey,
            networkKeyDistribute: false,
        },
        logicalChannel: backup.channel,
        networkKeyInfo: {sequenceNumber: backup.keySequence, frameCounter: backup.frameCounter},
        securityLevel: 5,
        networkUpdateId: backup.updateId,
        coordinatorIeeeAddress: fromHex(backup.coordinatorIeee),
        devices: devices.map((device) => ({
            networkAddress: device.networkAddress ?? null,
            ieeeAddress: fromHex(device.ieee),
            isDirectChild: device.child,
            linkKey: device.linkKey,
        })),
        // Ember seed would mark the file as an ember backup: stays in ziggurat.json
        ...(seed?.stack === "zstack" ? {znp: {trustCenterLinkKeySeed: seed.key}} : {}),
    };
}
