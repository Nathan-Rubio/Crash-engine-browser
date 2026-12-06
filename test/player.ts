// Plays Crash without a browser: node test/player.ts <extracted folder> [level hex ids...]
// Per level: spawns the objects (Crash from his start entity), lets him settle, then holds right for a second,
// presses X (jump), holds up, and spins (Square). Reports how far he went, whether he left the ground on the jump,
// the GOOL states he passed through, and script faults.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readExe } from "../src/exe.ts";
import { goolMap, startPath, startZone } from "../src/nsd.ts";
import { loadNsf } from "../src/nsf.ts";
import { computedTrig, Gool, PAD } from "../src/vm.ts";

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

let playable = 0, tested = 0;
for (const id of ids.sort()) {
  const name = `S${id.padStart(7, "0")}`;
  const nsf = loadNsf(readFileSync(files.get(`${name}.NSF`)!));
  const nsd = readFileSync(files.get(`${name}.NSD`)!);
  const zones = [...nsf.entries.values()].filter((e) => e.type === 7).map((e) => e.eid);
  const vm = new Gool(nsf, parseInt(id, 16), goolMap(nsd), zones, startZone(nsd), trig, startPath(nsd));
  vm.spawnEntities();
  const crash = vm.crash();
  const tag = id.padStart(2, "0");
  if (!crash) {
    console.log(`${tag}: no Crash`);
    continue;
  }
  tested++;
  const states = new Set<number>();
  const run = (frames: number, buttons: number | ((f: number) => number)) => {
    for (let f = 0; f < frames; f++) {
      const c = vm.crash()!;
      vm.tick([c.position[0], c.position[1] + 400, c.position[2] + 1000], 0, typeof buttons === "number" ? buttons : buttons(f));
      states.add(vm.crash()!.state);
    }
  };
  // the level-start warp-in (state 40) ends in idle (state 1); a scripted camera intro (boss levels) keeps the controls
  // off until it hands over (g[17] = 0x100)
  let waited = 0;
  const ready = () => vm.crash()!.state === 1 && vm.crash()!.grounded && vm.global(17) === 0x100;
  for (; waited < 600 && !(waited > 10 && ready()); waited++) run(1, 0);
  const rest = vm.crash()!;
  // jump in place: X pressed on one frame and held for a few
  let peak = -Infinity;
  for (let f = 0; f < 40; f++) {
    run(1, f < 8 ? PAD.CROSS : 0);
    peak = Math.max(peak, vm.crash()!.position[1] - rest.position[1]);
  }
  // short runs (the levels are narrow): right, then up (away from the camera)
  const a = vm.crash()!;
  run(10, PAD.RIGHT);
  const b = vm.crash()!;
  run(15, PAD.UP);
  const c = vm.crash()!;
  const dx = b.position[0] - a.position[0];
  const dz = c.position[2] - b.position[2];
  run(2, PAD.SQUARE);
  run(20, 0);
  const deaths = [...states].filter((s) => s >= 22 && s <= 31 && s !== 30);
  const ok = dx > 50 && peak > 100 && dz < -50 && vm.faults === 0;
  if (ok) playable++;
  console.log(
    `${tag}: jump ${peak.toFixed(0)}u, right ${dx.toFixed(0)}u, up ${dz.toFixed(0)}u, idle after ${waited} frames, ` +
      `states [${[...states].sort((a, b) => a - b).join(" ")}]${deaths.length ? ` (died: ${deaths.join(" ")})` : ""}, faults ${vm.faults}${ok ? "" : "  <-- check"}`,
  );
}
console.log(`${playable}/${tested} levels: Crash runs, jumps and turns`);
