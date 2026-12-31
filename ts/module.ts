import {readFileSync} from "node:fs";

/** scripts/bundle.mjs replaces this module with one that holds the stack. */
export const loadStack = (): Uint8Array<ArrayBuffer> => readFileSync(new URL("../ziggurat.wasm", import.meta.url));
