// Reads a disc image with src/disc.ts and compares the engine's files with an extracted folder:
// node test/disc.ts <disc image .bin/.iso> <extracted folder>
import { openAsBlob, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkGame, Disc, wantedFile } from "../src/disc.ts";

const [image, dir] = process.argv.slice(2);
const began = performance.now();
const disc = await Disc.open(await openAsBlob(image));
const files = await disc.files();
const problem = await checkGame(disc, files);
const wanted = files.filter((f) => wantedFile(f.name));
let same = 0, bytes = 0;
const bad: string[] = [];
for (const f of wanted) {
  const data = await disc.read(f);
  bytes += data.length;
  const ref = readFileSync(join(dir, f.path));
  if (Buffer.compare(Buffer.from(data), ref) === 0) same++;
  else bad.push(f.path);
}
console.log(`${files.length} files on the disc, ${wanted.length} wanted (${(bytes / 1048576).toFixed(0)} MB), game check: ${problem ?? "ok"}`);
console.log(`${same}/${wanted.length} identical to the extracted folder${bad.length ? `; different: ${bad.join(" ")}` : ""}, ${((performance.now() - began) / 1000).toFixed(1)} s`);
if (same !== wanted.length || problem) process.exit(1);
