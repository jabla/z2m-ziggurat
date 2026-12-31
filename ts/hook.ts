// Entry point: node --import or a host that calls the default export
import {StackCoordinator} from "./coordinator.js";
import {use} from "./herdsman.js";
import {loadStack} from "./module.js";
import type {StartNetwork} from "./network.js";
import {type Create, findHost, register} from "./register.js";

let stack: WebAssembly.Module | undefined;
const start: StartNetwork = async (options, onEvent, log) => {
    stack ??= new WebAssembly.Module(loadStack());
    return await StackCoordinator.start(stack, options, onEvent, log);
};

const create: Create = async (host, ...options) => {
    use(host);
    const {ZigguratAdapter} = await import("./adapter.js");
    return new ZigguratAdapter(...options, start);
};
export default create;

// Host that calls the default export adds a query and evaluates the file anew at every start: hook would keep the first one
if (!import.meta.url.includes("?")) register(findHost(), create);
