// Makes dist/z2m-ziggurat.mjs: adapter, stack and all licences
import {readFileSync, statSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {brotliCompressSync, constants} from "node:zlib";
import {rolldown} from "rolldown";

const path = (name) => fileURLToPath(new URL(`../${name}`, import.meta.url));
const text = (name) => readFileSync(path(name), "utf8");
const packed = brotliCompressSync(readFileSync(path("ziggurat.wasm")), {params: {[constants.BROTLI_PARAM_LGWIN]: 24}});
const embedded = {
    name: "embedded-stack",
    load: (id) =>
        id === path("ts/module.ts")
            ? {
                  code: `import {brotliDecompressSync} from "node:zlib";\nexport const loadStack = () => brotliDecompressSync(Buffer.from("${packed.toString("base64")}", "base64"));`,
                  moduleType: "js",
              }
            : undefined,
};
const bundle = await rolldown({
    input: path("ts/hook.ts"),
    platform: "node",
    plugins: [embedded],
});
const file = path("dist/z2m-ziggurat.mjs");
const comment = (lines) => lines.trim().replace(/^/gm, "// ").replace(/ +$/gm, "");
const banner = `z2m-ziggurat ${JSON.parse(text("package.json")).version}, https://github.com/jabla/z2m-ziggurat\nThe licences of all code in here are at the end.`;
const licence = (name, url) => `${"=".repeat(80)}\n${name} (MIT), ${url}\n\n${text(`node_modules/${name}/LICENSE`)}`;
const packages = [licence("zigbee-herdsman", "https://github.com/Koenkk/zigbee-herdsman"), licence("rolldown", "https://github.com/rolldown/rolldown")];
const footer = [text("LICENSE"), text("dist/licenses.txt"), ...packages].join("\n");
const {output} = await bundle.write({file, format: "esm", codeSplitting: false, minify: false, banner: comment(banner), footer: comment(footer)});
// Self-contained helpers of herdsman. Anything with state, like the logger, must come from the host.
const helpers = /\/zigbee-herdsman\/dist\/(utils\/(queue|waitress|backup)|adapter\/z-stack\/(structs|utils)\/.*)\.js$/;
const foreign = output[0].moduleIds.filter((id) => !id.startsWith(path("ts/")) && !helpers.test(id) && id !== "\0rolldown/runtime.js");
if (foreign.length > 0) throw new Error(`code of other packages in the bundle: ${foreign.join(", ")}`);
console.log(`${file}: ${(statSync(file).size / 1024).toFixed(0)} KB`);
