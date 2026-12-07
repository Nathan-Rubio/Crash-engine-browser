// Plays Crash without a browser: node test/player.ts <extracted folder> [level hex ids...]
// Per level: spawns the objects (Crash from his start entity) and waits until the player has control (Crash idle on
// the ground, g[17] = 0x100). On foot: presses X (jump), then runs a little in each of the four directions; a level
// passes when Crash leaves the ground and moves in at least two directions (starts can be boxed in, and boss arenas
// only go side to side). On the hog (Hog Wild, Whole Hog): it must run forward by itself, steer (left and right end
// up apart) and jump. Levels where the player never gets control (cutscenes, the game over screen) are listed apart.
// Also reports the GOOL states Crash passed through, deaths (falls and drownings are part of these levels), and faults.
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
  const states = new Set<number>();
  const step = (v: Gool, buttons: number) => {
    const c = v.crash()!;
    v.tick([c.position[0], c.position[1] + 400, c.position[2] + 1000], 0, buttons);
    states.add(v.crash()!.state);
  };
  const run = (v: Gool, frames: number, buttons: number | ((f: number) => number)) => {
    for (let f = 0; f < frames; f++) step(v, typeof buttons === "number" ? buttons : buttons(f));
  };
  /** A fresh run up to the point where the player has control, or null if that never happens in 600 frames. */
  const fresh = (): { vm: Gool; waited: number; hog: boolean } | null => {
    const v = new Gool(nsf, parseInt(id, 16), goolMap(nsd), zones, startZone(nsd), trig, startPath(nsd));
    v.spawnEntities();
    for (let waited = 0; waited < 600; waited++) {
      const c = v.crash()!;
      const hog = c.state >= 35 && c.state <= 39;
      // idle is state 1 (30 in Pinstripe's arena); the hog is ready once it runs (37); a scripted intro keeps g[17] off
      if (waited > 10 && c.grounded && v.global(17) === 0x100 && (hog ? c.state === 37 : c.state === 1 || c.state === 30)) {
        return { vm: v, waited, hog };
      }
      run(v, 1, 0);
    }
    return null;
  };
  const first = fresh();
  if (!first) {
    console.log(`${tag}: the player never gets control (states [${[...states].sort((a, b) => a - b).join(" ")}])`);
    continue;
  }
  tested++;
  const deathsOf = () => [...states].filter((s) => s >= 22 && s <= 31 && s !== 30);
  const at = (v: Gool) => v.crash()!.position;
  let ok: boolean, detail: string;
  if (first.hog) {
    // forward: 30 frames of running; steering: left and right held from the same point; jump: X while running
    const v0 = first.vm;
    const p0 = at(v0);
    run(v0, 30, 0);
    const ahead = Math.hypot(at(v0)[0] - p0[0], at(v0)[2] - p0[2]);
    const steer = (pad: number) => {
      const v = fresh()!.vm;
      run(v, 15, pad);
      return at(v);
    };
    const [l, r] = [steer(PAD.LEFT), steer(PAD.RIGHT)];
    const apart = Math.hypot(l[0] - r[0], l[2] - r[2]);
    const v1 = fresh()!.vm;
    const y0 = at(v1)[1];
    let peak = -Infinity;
    for (let f = 0; f < 30; f++) {
      step(v1, f < 6 ? PAD.CROSS : 0);
      peak = Math.max(peak, at(v1)[1] - y0);
    }
    ok = ahead > 500 && apart > 100 && peak > 100 && v0.faults === 0;
    detail = `hog: forward ${ahead.toFixed(0)}u, left/right apart ${apart.toFixed(0)}u, jump ${peak.toFixed(0)}u`;
  } else {
    const v = first.vm;
    const rest = at(v);
    let peak = -Infinity;
    for (let f = 0; f < 40; f++) {
      step(v, f < 8 ? PAD.CROSS : 0);
      peak = Math.max(peak, at(v)[1] - rest[1]);
    }
    run(v, 2, PAD.SQUARE);
    run(v, 20, 0);
    // a little run each way from the start (the levels are narrow, and a fall one way must not spoil the others),
    // measured along the way it should go
    const moves: [string, number, number, number][] = [["right", PAD.RIGHT, 0, 1], ["left", PAD.LEFT, 0, -1], ["up", PAD.UP, 2, -1], ["down", PAD.DOWN, 2, 1]];
    const went = moves.map(([name, pad, axis, sign]) => {
      const w = fresh()!.vm;
      const a = at(w)[axis];
      run(w, 10, pad);
      return [name, (at(w)[axis] - a) * sign] as const;
    });
    const moved = went.filter(([, d]) => d > 50).length;
    ok = peak > 100 && moved >= 2 && v.faults === 0;
    detail = `jump ${peak.toFixed(0)}u, ${went.map(([n, d]) => `${n} ${d.toFixed(0)}u`).join(", ")}`;
  }
  if (ok) playable++;
  const deaths = deathsOf();
  console.log(
    `${tag}: ${detail}, control after ${first.waited} frames, states [${[...states].sort((a, b) => a - b).join(" ")}]` +
      `${deaths.length ? ` (died: ${deaths.join(" ")})` : ""}, faults ${first.vm.faults}${ok ? "" : "  <-- check"}`,
  );
}
console.log(`${playable}/${tested} levels where the player has control: Crash runs, jumps and turns (or rides the hog)`);
