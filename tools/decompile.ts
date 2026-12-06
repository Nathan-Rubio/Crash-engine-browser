// GOOL decompiler, command line:
//   node tools/decompile.ts <extracted folder> [level hex ids...] [--out <dir>] [--entry <name>] [--print]
// Decompiles every GOOL entry of the chosen levels (all by default) and prints per-level statistics plus any problems.
// --out writes one <Entry>.gool file per distinct entry (an entry that differs between levels also gets
// <Entry>@<level>.gool). The default output folder is ../gool_listings/decompiled, outside this repository: the
// listings are derived from game data and must not be committed. --print writes the chosen --entry to stdout.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decompileLevel, type Decompiled } from "../src/gool/decompile.ts";
import { goolMap } from "../src/nsd.ts";
import { entryName, loadNsf, NULL_EID } from "../src/nsf.ts";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  if (i < 0) return null;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const print = args.includes("--print");
if (print) args.splice(args.indexOf("--print"), 1);
const only = flag("--entry");
const outDir = flag("--out") ?? (print ? null : join(import.meta.dirname, "../../gool_listings/decompiled"));
const [dir, ...wanted] = args;
if (!dir) {
  console.log("usage: node tools/decompile.ts <extracted folder> [level ids] [--out dir] [--entry Name] [--print]");
  process.exit(1);
}

const files = new Map<string, string>();
const walk = (d: string) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    if (e.isDirectory()) walk(join(d, e.name));
    else files.set(e.name.toUpperCase(), join(d, e.name));
  }
};
walk(dir);
const ids = [...files.keys()]
  .flatMap((n) => /^S0*([0-9A-F]+)\.NSF$/.exec(n)?.[1] ?? [])
  .filter((id) => !wanted.length || wanted.includes(id.padStart(2, "0")))
  .sort((a, b) => parseInt(a, 16) - parseInt(b, 16));

const written = new Map<string, string>(); // entry name -> text of the first copy
const total = { entries: 0, instructions: 0, reached: 0, functions: 0, gotos: 0, problems: 0 };
if (outDir) mkdirSync(outDir, { recursive: true });
for (const id of ids) {
  const name = `S${id.padStart(7, "0")}`;
  const nsf = loadNsf(readFileSync(files.get(`${name}.NSF`)!));
  const nsdPath = files.get(`${name}.NSD`);
  const map = nsdPath ? goolMap(readFileSync(nsdPath)) : [];
  const typeName = (t: number) => (map[t] !== undefined && map[t] !== NULL_EID ? entryName(map[t]) : undefined);
  const gool = [...nsf.entries.values()].filter((e) => e.type === 11).map((e) => ({ name: entryName(e.eid), eid: e.eid, items: e.items }));
  const knownEids = new Set([...nsf.entries.keys(), ...nsf.textures.keys()].map((e) => e >>> 0));
  const results = decompileLevel(gool, { typeName, knownEids });
  const tag = id.padStart(2, "0");
  let ins = 0, reached = 0, gotos = 0, notes = 0;
  const problems: string[] = [];
  for (const [entry, r] of results) {
    if (only && entry !== only) continue;
    total.entries++;
    ins += r.stats.instructions;
    reached += r.stats.reached;
    gotos += r.stats.gotos;
    total.functions += r.stats.functions;
    problems.push(...r.stats.problems);
    notes += r.stats.warnings.length;
    if (print) process.stdout.write(r.text);
    if (outDir) save(entry, tag, r);
  }
  total.instructions += ins;
  total.reached += reached;
  total.gotos += gotos;
  total.problems += problems.length;
  if (!print) {
    console.log(`${tag}: ${results.size} GOOL entries, ${ins} instructions, ${reached} reached, ${gotos} gotos, ${problems.length} problems, ${notes} notes`);
    for (const p of problems.slice(0, 12)) console.log(`    ${p}`);
    if (problems.length > 12) console.log(`    ... ${problems.length - 12} more`);
  }
}
if (!print) {
  console.log(
    `total: ${total.entries} entries, ${total.functions} functions, ${total.instructions} instructions, ` +
      `${total.reached} reached (${((100 * total.reached) / Math.max(1, total.instructions)).toFixed(1)}%), ${total.gotos} gotos, ${total.problems} problems`,
  );
  if (outDir) console.log(`listings in ${outDir}`);
}

function save(entry: string, level: string, r: Decompiled): void {
  const first = written.get(entry);
  if (first === undefined) {
    written.set(entry, r.text);
    writeFileSync(join(outDir!, `${entry}.gool`), r.text);
  } else if (first !== r.text) {
    writeFileSync(join(outDir!, `${entry}@${level}.gool`), r.text);
  }
}
