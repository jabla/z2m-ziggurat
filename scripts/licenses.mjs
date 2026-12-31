// Writes dist/licenses.txt: licences of all Rust code in the bundle. bundle.mjs adds those of npm packages.
import {execFileSync} from "node:child_process";
import {mkdirSync, readdirSync, readFileSync, writeFileSync} from "node:fs";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
// Licences that allow everything MIT allows
const fitting = new Set(["MIT", "Apache-2.0", "LLVM-exception", "BSD-3-Clause", "Unlicense", "Zlib"]);

// Without RUSTC_BOOTSTRAP cargo refuses the standard library's manifest
const env = {...process.env, RUSTC_BOOTSTRAP: "1"};
const run = (command, ...args) => execFileSync(command, args, {cwd: root, env, encoding: "utf8", maxBuffer: 2 ** 28});
const sysroot = run("rustc", "--print", "sysroot").trim();
const library = join(sysroot, "lib/rustlib/src/rust/library");
const standardText = (name) => readFileSync(join(sysroot, "share/doc/rust/licenses", `${name}.txt`), "utf8");

/** Crate and its WebAssembly dependencies. A proc macro counts for the code it writes, its own dependencies do not. */
function linked(manifest, ...options) {
    const metadata = ["metadata", "--format-version=1", "--locked", "--filter-platform", "wasm32-unknown-unknown", "--manifest-path", manifest];
    const {packages, resolve} = JSON.parse(run("cargo", ...metadata, ...options));
    const found = new Map();
    const add = (id) => {
        if (found.has(id)) return;
        const crate = packages.find((one) => one.id === id);
        found.set(id, crate);
        if (crate.targets.some(({kind}) => kind.includes("proc-macro"))) return;
        for (const {pkg, dep_kinds} of resolve.nodes.find((node) => node.id === id).deps) {
            if (dep_kinds.some(({kind}) => kind === null)) add(pkg);
        }
    };
    add(packages.find((one) => one.manifest_path === manifest).id);
    return [...found.values()];
}

function licenseText({name, license, authors, manifest_path}) {
    if (!license?.split(/ (?:AND|OR|WITH) |[/()]/).every((part) => !part || fitting.has(part))) throw new Error(`${name}: does ${license} fit?`);
    for (const folder of [".", "..", "../.."].map((up) => join(dirname(manifest_path), up))) {
        const files = readdirSync(folder).filter((file) => /^(licen[cs]e|notice)/i.test(file));
        const chosen = files.filter((file) => /mit|^notice/i.test(file));
        if (files.length > 0) return (chosen.length > 0 ? chosen : files).map((file) => readFileSync(join(folder, file), "utf8")).join("\n");
    }
    const names = authors.map((author) => author.replace(/ <.*/, "")).join(", ");
    const holder = manifest_path.startsWith(library) ? "The Rust Project Developers" : names;
    if (!holder || !license.includes("MIT")) throw new Error(`${name} comes without a licence text`);
    return standardText("MIT").replace("<year> <copyright holders>", holder);
}

const vendored = ["--offline", "--config", "source.crates-io.replace-with='vendor'", "--config", `source.vendor.directory='${library}/vendor'`];
const [, ...crates] = [...linked(join(root, "wasm/Cargo.toml")), ...linked(join(library, "std/Cargo.toml"), ...vendored)];
// core has tables made from Unicode's data
const texts = new Map([[standardText("Unicode-3.0").trim(), ["core::unicode of the Rust standard library (Unicode-3.0)"]]]);
for (const crate of crates) {
    const text = licenseText(crate).replaceAll("\r", "").trim();
    const version = crate.version === "0.0.0" ? "of the Rust standard library" : crate.version;
    const url = crate.source?.startsWith("git+") ? crate.source.slice(4).split("?")[0] : crate.repository;
    texts.set(text, [...(texts.get(text) ?? []), `${crate.name} ${version} (${crate.license})${url ? `, ${url}` : ""}`]);
}
const sections = [...texts].map(([text, names]) => `${"=".repeat(80)}\n${names.sort().join("\n")}\n\n${text}\n`);
const intro = "z2m-ziggurat.mjs contains code of these projects. Those with a choice of licences are used under the MIT License.\n";
mkdirSync(join(root, "dist"), {recursive: true});
writeFileSync(join(root, "dist/licenses.txt"), [intro, ...sections.sort()].join("\n"));
