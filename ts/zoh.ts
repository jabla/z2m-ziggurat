import {existsSync, readFileSync} from "node:fs";
import type {NetworkBackup} from "./network.js";
import {readEui64} from "./protocol.js";

// Tags of the file and of its device entries (save-serializer.ts of zigbee-on-host)
const IEEE = 0x01;
const PAN_ID = 0x02;
const EXTENDED_PAN_ID = 0x03;
const CHANNEL = 0x04;
const UPDATE_ID = 0x05;
const NETWORK_KEY = 0x07;
const FRAME_COUNTER = 0x08;
const KEY_SEQUENCE = 0x09;
const APS_FRAME_COUNTER = 0x0b;
const LINK_KEY = 0x0c;
const DEVICE = 0x80;
const VERSION = 0xf0;
const END = 0xff;
const DEVICE_IEEE = 0x01;
const DEVICE_NETWORK_ADDRESS = 0x02;
const DEVICE_CAPABILITIES = 0x03;
const DEVICE_NEIGHBOR = 0x05;

// Capability bits
const ROUTER = 0x02;
const LISTENING = 0x08;

type Entries = [tag: number, value: Buffer][];

/** Tag, length in one or two bytes, value. */
function entries(data: Buffer): Entries {
    const found: Entries = [];
    let at = 0;
    while (at < data.length) {
        const tag = data.readUInt8(at++);
        let length = data.readUInt8(at++);
        if (length & 0x80) length = ((length & 0x7f) << 8) | data.readUInt8(at++);
        if (at + length > data.length) throw new Error("it is cut off");
        found.push([tag, data.subarray(at, at + length)]);
        at += length;
    }
    return found;
}

function required(from: Entries, tag: number): Buffer {
    const value = from.find(([other]) => other === tag)?.[1];
    if (value === undefined) throw new Error(`no entry ${tag}`);
    return value;
}

const number = (from: Entries, tag: number): number => {
    const value = required(from, tag);
    return value.readUIntLE(0, value.length);
};
const address = (value: Buffer): string => readEui64(value, 0);

/** `zoh` adapter writes no backup: zigbee-on-host keeps its network in this file. */
export function readZohSave(path: string): NetworkBackup | undefined {
    if (!existsSync(path)) return undefined;
    try {
        return fromZohSave(readFileSync(path));
    } catch (error) {
        throw new Error(`${path} is damaged: ${(error as Error).message}`);
    }
}

function fromZohSave(file: Buffer): NetworkBackup {
    if (file.at(-1) !== END) throw new Error("it is cut off");
    const network = entries(file.subarray(0, -1));
    const version = number(network, VERSION);
    if (version !== 1) throw new Error(`version ${version} is unknown`);

    const coordinatorIeee = address(required(network, IEEE));
    const txCounter = number(network, APS_FRAME_COUNTER);
    const linkKeys = new Map<string, Buffer>();
    for (const [tag, value] of network) {
        if (tag !== LINK_KEY) continue;
        const [first, second] = [address(value), address(value.subarray(8))];
        // Others are keys between two devices
        if (first === coordinatorIeee) linkKeys.set(second, value.subarray(16, 32));
        else if (second === coordinatorIeee) linkKeys.set(first, value.subarray(16, 32));
    }
    const devices = network.filter(([tag]) => tag === DEVICE).map(([, value]) => {
        const device = entries(value);
        const ieee = address(required(device, DEVICE_IEEE));
        const capabilities = number(device, DEVICE_CAPABILITIES);
        const key = linkKeys.get(ieee);
        return {
            ieee,
            networkAddress: number(device, DEVICE_NETWORK_ADDRESS),
            // Child: neighbor that is no router. Unknown without capabilities.
            child: capabilities !== 0 && !(capabilities & ROUTER) && number(device, DEVICE_NEIGHBOR) !== 0,
            sleepy: capabilities === 0 ? undefined : !(capabilities & LISTENING),
            linkKey: key && {key, rxCounter: 0, txCounter},
        };
    });
    return {
        panId: number(network, PAN_ID),
        extendedPanId: address(required(network, EXTENDED_PAN_ID)),
        networkKey: required(network, NETWORK_KEY),
        keySequence: number(network, KEY_SEQUENCE),
        frameCounter: number(network, FRAME_COUNTER),
        channel: number(network, CHANNEL),
        updateId: number(network, UPDATE_ID),
        coordinatorIeee,
        devices,
    };
}
