// Runs the GOOL interpreter on levels without a browser: node test/vm.ts <extracted folder> [level hex ids...]
// Prints, per level, how many objects spawned, are still alive after 10 seconds, moved, changed frames, and faults.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readExe } from "../src/exe.ts";
import { goolMap, startZone } from "../src/nsd.ts";
import { loadNsf } from "../src/nsf.ts";
import { computedTrig, Gool } from "../src/vm.ts";

const [dir, ...wanted] = process.argv.slice(2);
const files = new Map<string, string>();
const walk = (d: string) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    if (e.isDirectory()) walk(join(d, e.name));
    else files.set(e.name.toUpperCase(), join(d, e.name));
  }
};
walk(dir);
const exe = files.get("SCUS_949.00");
const trig = exe ? readExe(readFileSync(exe)) : computedTrig();
const ids = [...files.keys()].flatMap((n) => /^S0*([0-9A-F]+)\.NSF$/.exec(n)?.[1] ?? []).filter((id) => !wanted.length || wanted.includes(id.padStart(2, "0")));

for (const id of ids.sort()) {
  const name = `S${id.padStart(7, "0")}`;
  const nsd = readFileSync(files.get(`${name}.NSD`)!);
  const nsf = loadNsf(readFileSync(files.get(`${name}.NSF`)!));
  const zones = [...nsf.entries.values()].filter((e) => e.type === 7).map((e) => e.eid);
  const level = parseInt(id, 16);
  try {
    const vm = new Gool(nsf, level, goolMap(nsd), zones, startZone(nsd), trig);
    const spawned = vm.spawnEntities();
    vm.tick([0, 0, 0]);
    const start = new Map(vm.views().map((v) => [v.id, v]));
    const frames = new Set<string>();
    const began = performance.now();
    let camera = [0, 0, 0];
    for (let t = 0; t < 300; t++) {
      if (t % 30 === 0) vm.spawnEntities();
      // walk the camera over the objects so that the ones waiting for the player wake up
      const v = vm.views();
      if (v.length) camera = v[Math.floor((t / 300) * v.length)].position;
      vm.tick(camera);
      for (const o of vm.views()) frames.add(`${o.record}:${o.frame}`);
    }
    const ms = performance.now() - began;
    const end = vm.views();
    const moved = end.filter((o) => start.get(o.id)?.position.some((p, a) => Math.abs(p - o.position[a]) > 1)).length;
    const turned = end.filter((o) => start.get(o.id)?.rotation.some((r, a) => r !== o.rotation[a])).length;
    const fell = end.filter((o) => (start.get(o.id)?.position[1] ?? o.position[1]) - o.position[1] > 3000).length;
    const kinds = [1, 2, 5].map((k) => end.filter((o) => o.kind === k).length).join("/");
    console.log(
      `${id.padStart(2, "0")}: ${spawned} spawned, ${start.size} drawn after one frame, ${end.length} after 10 s, ` +
        `${moved} moved (${fell} fell > 3000), ${turned} turned, kinds 1/2/5 ${kinds}, ${frames.size} distinct frames, ${vm.faults} faults, ${(ms / 300).toFixed(2)} ms/frame` +
        "",
    );
  } catch (err) {
    console.log(`${id}: ${err instanceof Error ? err.stack : err}`);
  }
}
