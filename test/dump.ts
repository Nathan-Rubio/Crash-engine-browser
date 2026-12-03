// Usage: node test/dump.ts <file.NSF>...   One line per file: name, entry count, SHA-1 over every entry in EID order.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { loadNsf } from "../src/nsf.ts";

for (const path of process.argv.slice(2)) {
  const { entries } = loadNsf(new Uint8Array(readFileSync(path)));
  const h = createHash("sha1");
  for (const e of [...entries.values()].sort((a, b) => a.eid - b.eid)) {
    h.update(`${e.eid},${e.type},${e.items.length};`);
    for (const item of e.items) h.update(item);
  }
  console.log(basename(path), entries.size, h.digest("hex"));
}
