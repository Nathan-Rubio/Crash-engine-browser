// Crash against objects, without a browser: node test/touch.ts <extracted folder> [level hex ids...]
// Per level, for the crates (BoxsC) and fruit (FruiC) nearest to Crash's start, on a fresh run each time:
//   jump  - Crash stood on top of the crate's stack and jumping (he lands back on it);
//   spin  - Crash put beside the crate and spinning;
//   fruit - Crash put on the fruit.
// A crate (or any crate stacked with it) or fruit "reacts" when it dies or changes state. Iron crates (subtype 5) must
// not react; nor iron arrow crates (subtype 15) to a spin. A crate Crash cannot stand on or beside (inside or under the
// level's geometry, or with a ceiling over it) is counted as out of reach, not as a failure.
// Also reports g[62] (crates broken) and Crash's state.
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
const IRON = 5, IRON_ARROW = 15;

const totals = { jump: [0, 0, 0], spin: [0, 0, 0], iron: [0, 0], fruit: [0, 0] };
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
  if (!first.crash()!.grounded) {
    // level 38: Crash hangs at the start with no level under him (not a level one plays)
    console.log(`${tag}: Crash has no ground at the start`);
    continue;
  }
  const start = first.crash()!.position;
  const crates = first
    .objects()
    .filter((o) => o.entry === "BoxsC")
    .sort((a, b) => Math.hypot(...a.position.map((v, i) => v - start[i])) - Math.hypot(...b.position.map((v, i) => v - start[i])))
    .slice(0, PER_KIND);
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
  /** The crates stacked with the one at p (same x and z, touching), and the top one. */
  const column = (vm: Gool, p: number[]) => {
    const all = vm.objects().filter((o) => o.entry === "BoxsC" && Math.abs(o.position[0] - p[0]) < 1 && Math.abs(o.position[2] - p[2]) < 1);
    const stack = all.filter((o) => all.some((q) => q === o) && Math.abs(o.position[1] - p[1]) % 400 < 1);
    const touching = stack.filter((o) => {
      // walk from p up and down in steps of one crate (400 units)
      const [lo, hi] = [Math.min(o.position[1], p[1]), Math.max(o.position[1], p[1])];
      for (let y = lo; y < hi - 1; y += 400) if (!stack.some((q) => Math.abs(q.position[1] - y) < 1)) return false;
      return true;
    });
    const top = touching.reduce((a, b) => (b.position[1] > a.position[1] ? b : a));
    return { ids: touching.map((o) => o.id), top };
  };
  /** Crash stands at `y` (within `slack` units) after a few frames. */
  const standsAt = (vm: Gool, y: number, frames: number, slack = 30) => {
    for (let f = 0; f < frames; f++) step(vm, 0);
    const c = vm.crash()!;
    return c.grounded && Math.abs(c.position[1] - y) < slack;
  };
  /**
   * Jumps from the stack's top at `y`: true when the crates react, false when Crash lands back on the top and they do
   * not, null when he never lands back on it (a ceiling or the level's floor is in the way).
   */
  const jumpOn = (vm: Gool, ids: number[], y: number): boolean | null => {
    const before = new Map(vm.objects().filter((o) => ids.includes(o.id)).map((o) => [o.id, o.state]));
    let left = false, back = false;
    for (let f = 0; f < 45; f++) {
      step(vm, f < 3 ? PAD.CROSS : 0);
      const c = vm.crash()!;
      if (!c.grounded) left = true;
      else if (left && Math.abs(c.position[1] - y) < 30) back = true;
      const now = new Map(vm.objects().map((o) => [o.id, o.state]));
      if (ids.some((t) => now.get(t) !== before.get(t))) return true;
    }
    return back ? false : null;
  };
  /** Spins beside the crate at p: true / false as jumpOn, null when Crash never comes within 450 units of it. */
  const spinAt = (vm: Gool, ids: number[], p: number[]): boolean | null => {
    const before = new Map(vm.objects().filter((o) => ids.includes(o.id)).map((o) => [o.id, o.state]));
    let near = false;
    for (let f = 0; f < 30; f++) {
      step(vm, f < 3 ? PAD.SQUARE : 0);
      if (f < 15 && Math.hypot(...vm.crash()!.position.map((v, i) => v - p[i])) < 450) near = true;
      const now = new Map(vm.objects().map((o) => [o.id, o.state]));
      if (ids.some((t) => now.get(t) !== before.get(t))) return true;
    }
    return near ? false : null;
  };

  const result = { jump: 0, spin: 0, jumpOut: 0, spinOut: 0, fruit: 0 };
  let [jumpCount, spinCount] = [0, 0];
  let broken = 0;
  const states = new Set<number>();
  for (const { position: p, subtype } of crates) {
    let vm = fresh()!;
    if (find(vm, "BoxsC", p)) {
      // stand on the top of the stack (Crash's feet are 400 units above a crate's place), then jump and land on it
      const { ids, top } = column(vm, p);
      const y = top.position[1] + 400;
      vm.placeCrash([p[0], y + 5, p[2]]);
      const reacted = standsAt(vm, y, 5) ? jumpOn(vm, ids, y) : null;
      if (reacted === null) result.jumpOut++;
      else if (top.subtype === IRON) {
        totals.iron[1]++;
        if (!reacted) totals.iron[0]++;
      } else {
        jumpCount++;
        if (reacted) result.jump++;
      }
      broken = Math.max(broken, vm.global(62) >> 8);
      states.add(vm.crash()!.state);
    }
    vm = fresh()!;
    if (find(vm, "BoxsC", p)) {
      vm.placeCrash([p[0] - 300, p[1] + 5, p[2]]);
      const reacted = spinAt(vm, column(vm, p).ids, p);
      if (reacted === null) result.spinOut++;
      else if (subtype === IRON || subtype === IRON_ARROW) {
        totals.iron[1]++;
        if (!reacted) totals.iron[0]++;
      } else {
        spinCount++;
        if (reacted) result.spin++;
      }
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
  totals.jump[0] += result.jump; totals.jump[1] += jumpCount; totals.jump[2] += result.jumpOut;
  totals.spin[0] += result.spin; totals.spin[1] += spinCount; totals.spin[2] += result.spinOut;
  totals.fruit[0] += result.fruit; totals.fruit[1] += fruit.length;
  const out = (n: number) => (n ? ` (${n} out of reach)` : "");
  console.log(
    `${tag}: jump ${result.jump}/${jumpCount}${out(result.jumpOut)}, spin ${result.spin}/${spinCount}${out(result.spinOut)}, ` +
      `fruit ${result.fruit}/${fruit.length}, ` +
      `g[62] ${broken}, Crash states after [${[...states].sort((a, b) => a - b).join(" ")}], faults ${first.faults}`,
  );
}
console.log(
  `total: crates react to jumps ${totals.jump[0]}/${totals.jump[1]} (${totals.jump[2]} out of reach), ` +
    `to spins ${totals.spin[0]}/${totals.spin[1]} (${totals.spin[2]} out of reach); ` +
    `iron crates unmoved ${totals.iron[0]}/${totals.iron[1]}; fruit taken ${totals.fruit[0]}/${totals.fruit[1]}`,
);
