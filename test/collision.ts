// Checks world collision without a browser: node test/collision.ts <extracted folder> [level hex ids...]
// Per level, drops a probe object (gravity + move_with_collision, like Crash) at Crash's start entity, then walks it
// in four directions (walking off a ledge is fine: the levels are narrow). Two independent code paths are compared:
// the probe must land where the octree ground query (opcode 0x8E sub 1) says the floor is (give or take the floor
// averaging over the footprint), and must never drop through a floor cell while walking.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readExe } from "../src/exe.ts";
import { goolMap, startPath, startZone } from "../src/nsd.ts";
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

const ZONE = 0x28, BOX = 0x08, POS = 0x80, VEL = 0xa4, FLAGS = 0xc8;
const DT = 34;
const perFrame = (v: number) => Math.trunc((v * DT) / 1024);

let healthy = 0, tested = 0;
for (const id of ids.sort()) {
  const name = `S${id.padStart(7, "0")}`;
  const nsf = loadNsf(readFileSync(files.get(`${name}.NSF`)!));
  const nsd = readFileSync(files.get(`${name}.NSD`)!);
  const zones = [...nsf.entries.values()].filter((e) => e.type === 7).map((e) => e.eid);
  const vm = new Gool(nsf, parseInt(id, 16), goolMap(nsd), zones, startZone(nsd), trig, startPath(nsd));
  const ram = vm.ram;
  // Crash's start: the entity of GOOL type 0
  let start: number[] | null = null;
  let zone = 0;
  for (const eid of zones) {
    const z = ram.entry(eid);
    const h = ram.r32(z + 0x10);
    const c = ram.r32(z + 0x14);
    for (let i = 0; i < ram.r32(h + 0x20c) && !start; i++) {
      const e = ram.r32(z + 0x10 + 4 * (i + ram.r32(h + 0x204) + ram.r32(h + 0x208)));
      if (ram.u8at(e + 6) !== 3 || ram.u8at(e + 0x12) !== 0) continue;
      start = [0, 1, 2].map((a) => (ram.r32(c + 4 * a) + 4 * ram.s16(e + 0x14 + 2 * a)) << 8);
      zone = z;
    }
  }
  if (!start) {
    console.log(`${id.padStart(2, "0")}: no start entity`);
    continue;
  }
  tested++;
  const obj = ram.alloc(0x25c);
  ram.w32(obj, 1);
  ram.w32(obj + BOX + 4, 0); // box min y
  let through = 0;
  const frame = (vx: number, vz: number) => {
    const before = pos();
    ram.w32(obj + VEL, vx);
    ram.w32(obj + VEL + 8, vz);
    ram.w32(obj + FLAGS, ram.r32(obj + FLAGS) & 0xffcaa07e);
    vm.world.move(obj, [perFrame(vx), perFrame(ram.r32(obj + VEL + 4)), perFrame(vz)]);
    ram.w32(obj + VEL + 4, Math.max(ram.r32(obj + VEL + 4) - DT * 4000, -0x2ee000));
    const after = pos();
    if (after[1] < before[1]) {
      const p = [after[0], before[1] + 1, after[2]];
      const cell = vm.world.groundBelow(obj, p);
      // Not counted, as the game does the same: walk-through trigger cells on class 2, and standing on the average
      // height of several cells (grounded).
      const trigger = (cell & 0xe) >> 1 === 2 && (cell & 0x3f0) >> 4 >= 1 && (cell & 0x3f0) >> 4 <= 0x26;
      const grounded = ram.r32(obj + FLAGS) & 1;
      if (cell && !trigger && !grounded && p[1] > after[1] + 0x100 && p[1] <= before[1] + 1) {
        through++;
        if (process.env.VERBOSE) {
          console.log(`  through: class ${(cell & 0xe) >> 1} code ${(cell & 0x3f0) >> 4}, floor ${((p[1] - after[1]) / 256).toFixed(0)}u above, was ${((before[1] - p[1]) / 256).toFixed(0)}u above it, flags ${ram.r32(obj + FLAGS).toString(16)}`);
        }
      }
    }
  };
  function pos() {
    return [0, 1, 2].map((a) => ram.r32(obj + POS + 4 * a));
  }
  const place = (p: number[]) => {
    ram.w32(obj + ZONE, zone);
    for (let a = 0; a < 3; a++) ram.w32(obj + POS + 4 * a, p[a]);
    ram.w32(obj + VEL + 4, 0);
  };
  // drop from 0x20000 (two world units... x256) above the start
  place([start[0], start[1] + 0x20000, start[2]]);
  let below = [start[0], start[1] + 0x20000, start[2]];
  let floorCell = vm.world.groundBelow(obj, below);
  if (!floorCell) floorCell = vm.world.groundBelow(obj, (below = [start[0], start[1] + 0x100, start[2]])); // drop point above the zones
  let landed = -1;
  for (let f = 0; f < 90 && landed < 0; f++) {
    frame(0, 0);
    if (ram.r32(obj + FLAGS) & 1) landed = f;
  }
  const rest = pos();
  const dy = (rest[1] - start[1]) / 256;
  const offFloor = floorCell ? (rest[1] - (below[1] + 1)) / 256 : NaN;
  // walk 2 seconds each way at about Crash's running speed
  const walks: string[] = [];
  for (const [vx, vz] of [[0x3e800, 0], [-0x3e800, 0], [0, 0x3e800], [0, -0x3e800]]) {
    place(rest);
    for (let f = 0; f < 4; f++) frame(0, 0); // settle
    const from = pos();
    let grounded = 0, stuck = 0;
    for (let f = 0; f < 60; f++) {
      frame(vx, vz);
      if (ram.r32(obj + FLAGS) & 1) grounded++;
      if (ram.r32(obj + FLAGS) & 0x100000) stuck++;
    }
    const to = pos();
    const moved = Math.hypot(to[0] - from[0], to[2] - from[2]) / 256;
    walks.push(`${moved.toFixed(0)}u ${grounded}/60 ground${stuck ? ` stuck ${stuck}` : ""} dy ${((to[1] - from[1]) / 256).toFixed(0)}`);
  }
  const ok = landed >= 0 && Math.abs(offFloor) < 128 && through === 0;
  if (ok) healthy++;
  console.log(
    `${id.padStart(2, "0")}: ${landed >= 0 ? `landed after ${landed + 1} frames, ${dy.toFixed(0)}u from the start, ${offFloor.toFixed(0)}u from the octree floor` : "never landed"}` +
      `, ${through} pass-throughs | ${walks.join(" | ")}${ok ? "" : "  <-- check"}`,
  );
}
console.log(`${healthy}/${tested} levels: the probe lands on the octree floor and never passes through a floor cell`);
