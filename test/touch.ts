// Crash against objects, without a browser: node test/touch.ts <extracted folder> [level hex ids...]
// Per level, for the crates (BoxsC) and fruit (FruiC) nearest to Crash's start, on a fresh run each time:
//   land  - Crash dropped onto the crate from 1600 units above;
//   spin  - Crash put beside the crate and spinning;
//   fruit - Crash put on the fruit.
// A crate (or any crate stacked with it) or fruit "reacts" when it dies or changes state. Also reports g[62] (crates broken) and Crash's state.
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
const PER_KIND = 4;

const totals = { land: [0, 0], spin: [0, 0], fruit: [0, 0] };
for (const id of ids.sort()) {
  const name = `S${id.padStart(7, "0")}`;
  const nsf = loadNsf(readFileSync(files.get(`${name}.NSF`)!));
  const nsd = readFileSync(files.get(`${name}.NSD`)!);
  const zones = [...nsf.entries.values()].filter((e) => e.type === 7).map((e) => e.eid);
  const tag = id.padStart(2, "0");

  /** A fresh run, past the warp-in; null when the level has no Crash. */
  const fresh = (): Gool | null => {
    const vm = new Gool(nsf, parseInt(id, 16), goolMap(nsd), zones, startZone(nsd), trig, startPath(nsd));
    vm.spawnEntities();
    if (!vm.crash()) return null;
    // past the warp-in, and past frame 60 (Crash's script allows a spin 60 frames after the last one, at frame 0)
    for (let f = 0; f < 120 && !(f > 70 && vm.crash()!.state === 1); f++) step(vm, 0);
    return vm;
  };
  const step = (vm: Gool, buttons: number) => {
    const c = vm.crash()!;
    vm.tick([c.position[0], c.position[1] + 400, c.position[2] + 1000], 0, buttons);
  };
  /** Runs `frames` frames and says whether any of the objects died or left its state. */
  const watch = (vm: Gool, targets: number[], frames: number, buttons: (f: number) => number) => {
    const before = new Map(vm.objects().filter((o) => targets.includes(o.id)).map((o) => [o.id, o.state]));
    for (let f = 0; f < frames; f++) {
      step(vm, buttons(f));
      const now = new Map(vm.objects().map((o) => [o.id, o.state]));
      if (targets.some((t) => now.get(t) !== before.get(t))) return true;
    }
    return false;
  };

  const first = fresh();
  if (!first) {
    console.log(`${tag}: no Crash`);
    continue;
  }
  const start = first.crash()!.position;
  const near = (entry: string) =>
    first
      .objects()
      .filter((o) => o.entry === entry)
      .sort((a, b) => Math.hypot(...a.position.map((v, i) => v - start[i])) - Math.hypot(...b.position.map((v, i) => v - start[i])))
      .slice(0, PER_KIND)
      .map((o) => o.position);
  const crates = near("BoxsC");
  // fruit often starts further in: take the nearest fruit entities, and go there first so that their zone spawns
  const fruit = first
    .entities()
    .filter((e) => e.entry === "FruiC")
    .sort((a, b) => Math.hypot(...a.position.map((v, i) => v - start[i])) - Math.hypot(...b.position.map((v, i) => v - start[i])))
    .slice(0, PER_KIND)
    .map((e) => e.position);
  /** The live object of `entry` at p in a fresh run (object addresses repeat across runs, but check by place). */
  const find = (vm: Gool, entry: string, p: number[]) =>
    vm.objects().find((o) => o.entry === entry && o.position.every((v, i) => Math.abs(v - p[i]) < 1));
  /** The crates stacked with the one at p (same x and z), and the top of the stack. */
  const column = (vm: Gool, p: number[]) => {
    const stack = vm.objects().filter((o) => o.entry === "BoxsC" && Math.abs(o.position[0] - p[0]) < 1 && Math.abs(o.position[2] - p[2]) < 1);
    return { ids: stack.map((o) => o.id), top: Math.max(...stack.map((o) => o.position[1])) };
  };

  const result = { land: 0, spin: 0, fruit: 0 };
  let broken = 0;
  const states = new Set<number>();
  for (const p of crates) {
    let vm = fresh()!;
    let o = find(vm, "BoxsC", p);
    if (o) {
      // onto the top of the stack, from high enough to be falling (state 11), not idle
      const { ids, top } = column(vm, p);
      vm.placeCrash([p[0], top + 1600, p[2]]);
      if (watch(vm, ids, 45, () => 0)) result.land++;
      broken = Math.max(broken, vm.global(62) >> 8);
      states.add(vm.crash()!.state);
    }
    vm = fresh()!;
    o = find(vm, "BoxsC", p);
    if (o) {
      vm.placeCrash([p[0] - 300, p[1] + 5, p[2]]);
      if (watch(vm, column(vm, p).ids, 30, (f) => (f < 3 ? PAD.SQUARE : 0))) result.spin++;
      broken = Math.max(broken, vm.global(62) >> 8);
      states.add(vm.crash()!.state);
    }
  }
  for (let p of fruit) {
    const vm = fresh()!;
    vm.placeCrash([p[0] + 600, p[1] + 50, p[2]]);
    for (let f = 0; f < 3; f++) step(vm, 0);
    const o = vm.objects().find((x) => x.entry === "FruiC" && x.position.every((v, i) => Math.abs(v - p[i]) < 300));
    if (!o) continue;
    p = o.position;
    vm.placeCrash([p[0], p[1] - 100, p[2]]);
    if (watch(vm, [o.id], 15, () => 0)) result.fruit++;
  }
  totals.land[0] += result.land; totals.land[1] += crates.length;
  totals.spin[0] += result.spin; totals.spin[1] += crates.length;
  totals.fruit[0] += result.fruit; totals.fruit[1] += fruit.length;
  console.log(
    `${tag}: land ${result.land}/${crates.length}, spin ${result.spin}/${crates.length}, fruit ${result.fruit}/${fruit.length}, ` +
      `g[62] ${broken}, Crash states after [${[...states].sort((a, b) => a - b).join(" ")}], faults ${first.faults}`,
  );
}
console.log(
  `total: crates react to landing ${totals.land[0]}/${totals.land[1]}, to spins ${totals.spin[0]}/${totals.spin[1]}; ` +
    `fruit taken ${totals.fruit[0]}/${totals.fruit[1]}`,
);
