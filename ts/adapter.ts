import {dirname, join} from "node:path";
import type {Zcl as ZclNs, Zdo as ZdoNs} from "zigbee-herdsman";
import type {ClusterWaitressMatcher, ZclWaitressPayload} from "zigbee-herdsman/dist/adapter/adapter.js";
import type * as Events from "zigbee-herdsman/dist/adapter/events.js";
import type {AdapterOptions, CoordinatorVersion, NetworkOptions, NetworkParameters, StartResult, TransportOptions} from "zigbee-herdsman/dist/adapter/tstype.js";
import type * as Models from "zigbee-herdsman/dist/models/index.js";
import {Queue} from "zigbee-herdsman/dist/utils/queue.js";
import {Waitress} from "zigbee-herdsman/dist/utils/waitress.js";
import type {BroadcastAddress} from "zigbee-herdsman/dist/zspec/enums.js";
import type {GenericZdoResponse, RequestToResponseMap} from "zigbee-herdsman/dist/zspec/zdo/definition/tstypes.js";
import {hasDevices, readBackupFile, toHerdsman} from "./backup.js";
import {Adapter, log, Zcl, Zdo, ZSpec} from "./herdsman.js";
import type {Coordinator, Frame, NetworkEvent, Received, StartNetwork, StartOptions} from "./network.js";
import {readZohSave} from "./zoh.js";

const NS = "zh:ziggurat";
const DEFAULT_BAUD_RATE = 460800;
const DEFAULT_CONCURRENT = 16;
// Longest delay of a timer
const NO_TIMEOUT = 2 ** 31 - 1;
const ZDO_TIMEOUT = 10000;
// End devices still exchange keys after the join: interview would get in the way
const SLEEPY_JOIN_DELAY = 5000;

interface ZdoMatcher {
    address: number | string;
    clusterId: number;
    tsn: number;
}

interface ZdoAnswer {
    address: number | string | undefined;
    clusterId: number;
    tsn: number | undefined;
    response: GenericZdoResponse;
}

const zdoMatches = (answer: ZdoAnswer, matcher: ZdoMatcher): boolean =>
    matcher.address === answer.address && matcher.clusterId === answer.clusterId && matcher.tsn === answer.tsn;
const zdoTimeout = (matcher: ZdoMatcher, timeout: number): string =>
    `Timeout after ${timeout}ms [address=${matcher.address} clusterId=${matcher.clusterId} tsn=${matcher.tsn}]`;

function profileFor(sourceEndpoint: number | undefined, endpoint: number, profileId: number | undefined): number {
    const greenPower = sourceEndpoint === ZSpec.GP_ENDPOINT && endpoint === ZSpec.GP_ENDPOINT;
    return profileId ?? (greenPower ? ZSpec.GP_PROFILE_ID : ZSpec.HA_PROFILE_ID);
}

export function radioPath(port: string | undefined): string {
    if (!port || !/^(\/.+|tcp:\/\/.+:\d+)$/.test(port)) {
        throw new Error(`The port '${port ?? ""}' names no radio, expected /dev/... or tcp://host:port`);
    }
    return port;
}

export class ZigguratAdapter extends Adapter {
    private readonly path: string;
    private readonly startNetwork: StartNetwork;
    private readonly queue: Queue;
    private readonly zclWaitress: Waitress<ZclWaitressPayload, ClusterWaitressMatcher>;
    private readonly zdoWaitress: Waitress<ZdoAnswer, ZdoMatcher>;
    private running: Coordinator | undefined;
    private zdoTsn = 0;

    public constructor(
        networkOptions: NetworkOptions,
        transportOptions: TransportOptions,
        backupPath: string,
        adapterOptions: AdapterOptions,
        startNetwork: StartNetwork,
    ) {
        super(networkOptions, transportOptions, backupPath, adapterOptions);
        this.path = radioPath(transportOptions.path);
        this.startNetwork = startNetwork;
        this.manufacturerID = Zcl.ManufacturerCode.CONNECTIVITY_STANDARDS_ALLIANCE;
        this.queue = new Queue(adapterOptions.concurrent || DEFAULT_CONCURRENT);
        this.zclWaitress = new Waitress(Adapter.zclWaitressValidator, Adapter.clusterWaitressTimeoutFormatter);
        this.zdoWaitress = new Waitress(zdoMatches, zdoTimeout);
    }

    public async start(): Promise<StartResult> {
        const {panID, extendedPanID, networkKey, channelList} = this.networkOptions;
        const [channel] = channelList;
        if (!extendedPanID || !networkKey || channel === undefined) {
            throw new Error("The network needs an extended PAN ID, a network key and a channel");
        }
        const dataFolder = dirname(this.backupPath);

        let lost = false;
        const coordinator = await this.startNetwork(
            {
                path: this.path,
                baudRate: this.transport.options.baudRate ?? DEFAULT_BAUD_RATE,
                rtscts: this.transport.options.rtscts,
                dataFolder,
                transmitPower: this.adapterOptions.transmitPower,
                panId: panID,
                extendedPanId: Buffer.from(extendedPanID),
                networkKey: Buffer.from(networkKey),
                channel,
                ...this.readBackups(dataFolder),
                paired: hasDevices(join(dataFolder, "database.db")),
            },
            (event) => {
                if (event.kind !== "disconnected") {
                    this.onEvent(event);
                } else if (!lost) {
                    lost = true;
                    log.logger.error(event.reason, NS);
                    this.emit("disconnected");
                }
            },
            (level, message) => log.logger[level](message, NS),
        );
        this.running = coordinator;
        return coordinator.origin;
    }

    private readBackups(dataFolder: string): Pick<StartOptions, "backups" | "damaged"> {
        const damaged: string[] = [];
        const read = [() => readBackupFile(this.backupPath), () => readZohSave(join(dataFolder, "zoh.save"))];
        const backups = read.flatMap((backup) => {
            try {
                return backup() ?? [];
            } catch (error) {
                damaged.push((error as Error).message);
                return [];
            }
        });
        return {backups, damaged: damaged.length > 0 ? damaged.join(", ") : undefined};
    }

    public async stop(): Promise<void> {
        const coordinator = this.running;
        this.running = undefined;
        this.queue.clear();
        this.zclWaitress.clear();
        this.zdoWaitress.clear();
        await coordinator?.stop();
    }

    private get coordinator(): Coordinator {
        if (!this.running) throw new Error("The network is not started");
        return this.running;
    }

    public async getCoordinatorIEEE(): Promise<string> {
        return await Promise.resolve(this.coordinator.ieee);
    }

    public async getCoordinatorVersion(): Promise<CoordinatorVersion> {
        return await Promise.resolve({type: "Ziggurat", meta: {revision: "Ziggurat"}});
    }

    public async reset(type: "soft" | "hard"): Promise<void> {
        return await Promise.reject(new Error(`Reset ${type} not supported`));
    }

    public async getNetworkParameters(): Promise<NetworkParameters> {
        const {panId, extendedPanId, channel, updateId} = await this.coordinator.backup();
        return {panID: panId, extendedPanID: extendedPanId, channel, nwkUpdateID: updateId};
    }

    public async supportsBackup(): Promise<boolean> {
        return await Promise.resolve(true);
    }

    public async backup(ieeeAddressesInDatabase: string[]): Promise<Models.Backup> {
        return toHerdsman(await this.coordinator.backup(), ieeeAddressesInDatabase);
    }

    public async addInstallCode(ieeeAddress: string, key: Buffer, hashed: boolean): Promise<void> {
        await this.coordinator.addInstallCode(ieeeAddress, hashed ? key : ZSpec.Utils.aes128MmoHash(key));
    }

    public async permitJoin(seconds: number, networkAddress?: number): Promise<void> {
        const everywhere = networkAddress === undefined;
        await this.coordinator.permitJoins(seconds, everywhere || networkAddress === ZSpec.COORDINATOR_ADDRESS);
        if (networkAddress === ZSpec.COORDINATOR_ADDRESS) return;
        const cluster = Zdo.ClusterId.PERMIT_JOINING_REQUEST;
        const payload = Zdo.Buffalo.buildRequest(this.hasZdoMessageOverhead, cluster, seconds, 1, []);
        if (everywhere) {
            await this.sendZdo(ZSpec.BLANK_EUI64, ZSpec.BroadcastAddress.DEFAULT, cluster, payload, true);
            return;
        }
        const response = await this.sendZdo(ZSpec.BLANK_EUI64, networkAddress, cluster, payload, false);
        if (!Zdo.Buffalo.checkStatus(response)) throw new Zdo.StatusError(response[0]);
    }

    public waitFor(
        networkAddress: number,
        endpoint: number,
        frameType: ZclNs.FrameType,
        _direction: ZclNs.Direction,
        transactionSequenceNumber: number | undefined,
        clusterId: number,
        commandId: number,
        defaultRspCommandId: number | undefined,
        timeout: number,
    ): {promise: Promise<Events.ZclPayload>; cancel: () => void} {
        const waiter = this.zclWaitress.waitFor(
            {address: networkAddress, endpoint, frameType, clusterId, commandId, defaultRspCommandId, transactionSequenceNumber},
            timeout,
        );
        return {promise: waiter.start().promise, cancel: () => this.zclWaitress.remove(waiter.ID)};
    }

    /**
     * One request per device at a time. Timeout runs from the delivery: a sleeping device takes its time.
     * An answer counts at once: if only the acknowledgement got lost, the delivery fails seconds later.
     * Only a failed delivery is repeated: the device may have run a delivered command already.
     */
    private async exchange<Payload, Matcher>(
        frame: Frame,
        data: Buffer,
        waitress: Waitress<Payload, Matcher>,
        matcher: Matcher | undefined,
        timeout: number,
        attempts = 1,
    ): Promise<Payload | undefined> {
        // Keeps its place in the queue: the next command must not overtake it
        const deliver = async (answer?: Promise<Payload>): Promise<void> => {
            for (let attempt = 1; ; attempt++) {
                try {
                    const delivery = this.coordinator.send(frame, data);
                    await (answer ? Promise.race([answer, delivery]) : delivery);
                    return;
                } catch (error) {
                    if (attempt === attempts) throw error;
                    log.logger.debug(() => `Sending again to ${frame.ieee}:${frame.to}: ${error}`, NS);
                }
            }
        };
        if (matcher === undefined) {
            await this.queue.execute(deliver, frame.to);
            return undefined;
        }
        const early = waitress.waitFor(matcher, NO_TIMEOUT);
        const late = waitress.waitFor(matcher, timeout);
        try {
            const answer = early.start().promise;
            const delivery = this.queue.execute(async () => await deliver(answer), frame.to);
            return await Promise.race([answer, delivery.then(() => late.start().promise)]);
        } finally {
            waitress.remove(early.ID);
            waitress.remove(late.ID);
        }
    }

    public async sendZdo(ieeeAddress: string, networkAddress: number, clusterId: ZdoNs.ClusterId, payload: Buffer, disableResponse: true): Promise<void>;
    public async sendZdo<K extends keyof RequestToResponseMap>(
        ieeeAddress: string,
        networkAddress: number,
        clusterId: K,
        payload: Buffer,
        disableResponse: false,
    ): Promise<RequestToResponseMap[K]>;
    public async sendZdo<K extends keyof RequestToResponseMap>(
        ieeeAddress: string,
        networkAddress: number,
        clusterId: K,
        payload: Buffer,
        disableResponse: boolean,
    ): Promise<RequestToResponseMap[K] | undefined> {
        const responseCluster = Zdo.Utils.getResponseClusterId(clusterId);
        if (networkAddress === ZSpec.COORDINATOR_ADDRESS) {
            if (responseCluster === undefined) return undefined;
            const answer = await this.coordinator.ownZdo(clusterId, payload);
            const response = Zdo.Buffalo.readResponse(this.hasZdoMessageOverhead, responseCluster, answer);
            this.emit("zdoResponse", responseCluster, response);
            return response as RequestToResponseMap[K];
        }
        this.zdoTsn = (this.zdoTsn + 1) & 0xff;
        payload[0] = this.zdoTsn;
        log.logger.debug(() => `~~~> [ZDO to=${ieeeAddress}:${networkAddress} clusterId=${clusterId} disableResponse=${disableResponse}]`, NS);
        const matcher =
            disableResponse || responseCluster === undefined
                ? undefined
                : {
                      address: responseCluster === Zdo.ClusterId.NETWORK_ADDRESS_RESPONSE ? ieeeAddress : networkAddress,
                      clusterId: responseCluster,
                      tsn: this.zdoTsn,
                  };
        const frame = {to: networkAddress, ieee: ieeeAddress, profile: Zdo.ZDO_PROFILE_ID, cluster: clusterId, sourceEndpoint: 0, endpoint: 0};
        const answer = await this.exchange(frame, payload, this.zdoWaitress, matcher, ZDO_TIMEOUT);
        return answer?.response as RequestToResponseMap[K] | undefined;
    }

    public async sendZclFrameToEndpoint(
        ieeeAddr: string,
        networkAddress: number,
        endpoint: number,
        zclFrame: ZclNs.Frame,
        timeout: number,
        disableResponse: boolean,
        disableRecovery: boolean,
        sourceEndpoint?: number,
        profileId?: number,
    ): Promise<Events.ZclPayload | undefined> {
        // Coordinator's own endpoints serve no clusters
        if (networkAddress === ZSpec.COORDINATOR_ADDRESS) return undefined;
        const {header, command, cluster} = zclFrame;
        let commandId: number | undefined;
        if (command.response !== undefined && !disableResponse) commandId = command.response;
        else if (!header.frameControl.disableDefaultResponse) commandId = Zcl.Foundation.defaultRsp.ID;
        const matcher =
            commandId === undefined
                ? undefined
                : {
                      address: networkAddress,
                      endpoint,
                      frameType: header.frameControl.frameType,
                      clusterId: cluster.ID,
                      commandId,
                      transactionSequenceNumber: header.transactionSequenceNumber,
                  };
        const frame = {
            to: networkAddress,
            ieee: ieeeAddr,
            profile: profileFor(sourceEndpoint, endpoint, profileId),
            cluster: cluster.ID,
            sourceEndpoint: sourceEndpoint ?? ZSpec.HA_ENDPOINT,
            endpoint,
        };
        log.logger.debug(() => `~~~> [ZCL to=${ieeeAddr}:${networkAddress} clusterId=${cluster.ID} destEp=${endpoint} sourceEp=${sourceEndpoint}]`, NS);
        return await this.exchange(frame, zclFrame.toBuffer(), this.zclWaitress, matcher, timeout, disableRecovery ? 1 : 2);
    }

    public async sendZclFrameToGroup(groupID: number, zclFrame: ZclNs.Frame, sourceEndpoint?: number, profileId?: number): Promise<void> {
        const frame = {
            to: ZSpec.BroadcastAddress.SLEEPY,
            group: groupID,
            profile: profileId ?? ZSpec.HA_PROFILE_ID,
            cluster: zclFrame.cluster.ID,
            sourceEndpoint: sourceEndpoint ?? ZSpec.HA_ENDPOINT,
            endpoint: 0,
        };
        await this.queue.execute(async () => await this.coordinator.send(frame, zclFrame.toBuffer()));
    }

    public async sendZclFrameToAll(
        endpoint: number,
        zclFrame: ZclNs.Frame,
        sourceEndpoint: number,
        destination: BroadcastAddress,
        profileId?: number,
    ): Promise<void> {
        const profile = profileFor(sourceEndpoint, endpoint, profileId);
        const frame = {to: destination, profile, cluster: zclFrame.cluster.ID, sourceEndpoint, endpoint};
        await this.queue.execute(async () => await this.coordinator.send(frame, zclFrame.toBuffer()));
    }

    private onEvent(event: Exclude<NetworkEvent, {kind: "disconnected"}>): void {
        switch (event.kind) {
            case "frame":
                if (event.frame.profile === Zdo.ZDO_PROFILE_ID) this.onZdo(event.frame);
                else this.onZcl(event.frame);
                break;
            case "joined": {
                const device = {networkAddress: event.networkAddress, ieeeAddr: event.ieee};
                if (event.listening) this.emit("deviceJoined", device);
                else setTimeout(() => this.running && this.emit("deviceJoined", device), SLEEPY_JOIN_DELAY);
                break;
            }
            case "left":
                this.emit("deviceLeave", {networkAddress: event.networkAddress, ieeeAddr: event.ieee});
                break;
        }
    }

    private onZdo({from, cluster, data}: Received): void {
        log.logger.debug(() => `<~~~ [ZDO from=${from} clusterId=${cluster}]`, NS);
        // The stack answers requests to the coordinator itself
        if (!(cluster & 0x8000) && cluster !== Zdo.ClusterId.END_DEVICE_ANNOUNCE) return;
        let response: GenericZdoResponse;
        try {
            response = Zdo.Buffalo.readResponse(this.hasZdoMessageOverhead, cluster, data);
        } catch (error) {
            log.logger.error(`ZDO cluster ${cluster} from ${from}: ${error}`, NS);
            return;
        }
        let address: number | string | undefined = from;
        if (cluster === Zdo.ClusterId.NETWORK_ADDRESS_RESPONSE) {
            // Matched by the IEEE address asked for. Failed answer has none: request times out.
            address = Zdo.Buffalo.checkStatus<ZdoNs.ClusterId.NETWORK_ADDRESS_RESPONSE>(response) ? response[1].eui64 : undefined;
        }
        this.zdoWaitress.resolve({address, clusterId: cluster, tsn: data[0], response});
        this.emit("zdoResponse", cluster, response);
    }

    private onZcl({from, group, broadcast, profile, cluster, sourceEndpoint, endpoint, linkquality, data}: Received): void {
        log.logger.debug(() => `<~~~ [ZCL from=${from} profileId=${profile} clusterId=${cluster}]`, NS);
        const header = Zcl.Header.fromBuffer(data);
        const payload: Events.ZclPayload = {
            clusterID: cluster,
            header,
            address: from,
            data,
            endpoint: sourceEndpoint,
            linkquality,
            groupID: group ?? 0,
            wasBroadcast: broadcast,
            destinationEndpoint: endpoint,
        };
        if (header !== undefined) this.zclWaitress.resolve({...payload, header});
        this.emit("zclPayload", payload);
    }

    public async setChannelInterPAN(): Promise<void> {
        await this.noTouchlink();
    }

    public async sendZclFrameInterPANToIeeeAddr(): Promise<void> {
        await this.noTouchlink();
    }

    public async sendZclFrameInterPANBroadcast(): Promise<never> {
        return await this.noTouchlink();
    }

    public async restoreChannelInterPAN(): Promise<void> {
        await this.noTouchlink();
    }

    private async noTouchlink(): Promise<never> {
        return await Promise.reject(new Error("Touchlink is not supported"));
    }
}
