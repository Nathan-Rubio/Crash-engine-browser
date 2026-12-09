// The memory card through the game's own screens, without a browser: node test/memcard.ts <extracted folder> [card image]
// In the title level (0x19), on a blank card (or a copy of the image given):
//   save - the save screen (opened as GamOC's level-result screen does: g[1] = 9, CardC subtype 0) writes a new file
//          into the first empty slot; the file must hold five good record copies with the progress, gems and keys set;
//   load - after a fresh boot, LOAD GAME on the title menu and X on that slot must bring the same progress back and
//          open the island map (screen 15).
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readExe } from "../src/exe.ts";
import { CardDriver, CardImage, recordChecksum } from "../src/memcard.ts";
import { goolMap, startPath, startZone } from "../src/nsd.ts";
import { loadNsf } from "../src/nsf.ts";
import { Gool, PAD } from "../src/vm.ts";

const [dir, cardPath] = process.argv.slice(2);
const files = new Map<string, string>();
const walk = (d: string) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    if (e.isDirectory()) walk(join(d, e.name));
    else files.set(e.name.toUpperCase(), join(d, e.name));
  }
};
walk(dir);
const trig = readExe(readFileSync(files.get("SCUS_949.00")!));
const nsdBytes = readFileSync(files.get("S0000019.NSD")!);
const card = new CardImage(cardPath ? new Uint8Array(readFileSync(cardPath)) : undefined);
const before = new Set(card.files().map((f) => f.name));

/** A fresh boot of the title level with the card in, run to the title menu. */
function boot(): { vm: Gool; press: (b: number, after?: number) => void; wait: (n: number) => void } {
  const nsf = loadNsf(readFileSync(files.get("S0000019.NSF")!));
  const zones = [...nsf.entries.values()].filter((e) => e.type === 7).map((e) => e.eid);
  const vm = new Gool(nsf, 0x19, goolMap(nsdBytes), zones, startZone(nsdBytes), trig, startPath(nsdBytes));
  vm.card = new CardDriver(card);
  vm.spawnEntities();
  const wait = (n: number) => {
    for (let i = 0; i < n; i++) vm.tick([0, 0, 0], 0, 0);
  };
  const press = (b: number, after = 150) => {
    for (let i = 0; i < 2; i++) vm.tick([0, 0, 0], 0, b);
    wait(after);
  };
  for (let i = 0; i < 40 && vm.global(18) !== 5; i++) press(PAD.START, 30);
  wait(120);
  return { vm, press, wait };
}

let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
};
const progress = { 46: 6, 63: 0x26, 72: 0x400, 97: 2, 98: 1, 58: 12 };

// save
{
  const { vm, press, wait } = boot();
  check(vm.global(18) === 5, "the title menu shows");
  const set = (n: number, v: number) => (vm as unknown as { cardHost: { setGlobal(n: number, v: number): void } }).cardHost.setGlobal(n, v);
  for (const [n, v] of Object.entries(progress)) set(Number(n), v);
  set(1, 9);
  set(99, 1);
  (vm as unknown as { spawn(list: number, type: number, subtype: number, a: number, b: number, c: boolean): number }).spawn(
    (vm as unknown as { lists: number[] }).lists[3], 0x39, 0, 0, 0, false,
  );
  // the slot list (CardC state 24) once the card is read, then down to the first empty slot, X
  for (let i = 0; i < 600 && !vm.objects().some((o) => o.entry === "CardC" && o.state === 24); i++) wait(1);
  wait(10);
  const empty = Array.from({ length: 15 }, (_, i) => vm.global(82 + i)).findIndex((d) => !(d & 1));
  for (let i = 0; i < empty % 5; i++) press(PAD.DOWN, 10);
  for (let i = 0; i < Math.floor(empty / 5); i++) press(PAD.RIGHT, 10);
  press(PAD.CROSS, 200);
  check(vm.global(1) === 0, "the save screen closes (g[1] back to 0)");
  const made = card.files().filter((f) => !before.has(f.name));
  check(made.length === 1 && made[0].name.startsWith("BASCUS-94900"), `a new save file: ${made.map((f) => f.name).join(", ")}`);
  const data = made[0] && card.read(made[0].name)!;
  if (data) {
    const copies = [0, 1, 2, 3, 4].map((c) => {
      const w = Array.from({ length: 32 }, (_, i) => new DataView(data.buffer, data.byteOffset).getUint32((4 + c) * 128 + 4 * i, true));
      const stored = w[31];
      w[31] = 0;
      return { good: recordChecksum(w) === stored, w };
    });
    check(copies.every((c) => c.good), "five record copies with good checksums");
    const w = copies[0].w;
    // the save screen counts the gems and keys again from the bits (sub_b4c): 0x26 = gems 1, 2, 5; 0x400 = key 1
    check(w[1] === 6 && w[7] === 0x26 && w[8] === 0x400 && w[0] === (6 | (3 << 5) | (1 << 10)), `record: progress ${w[1]}, bits ${w[7].toString(16)}/${w[8].toString(16)}, summary ${w[0].toString(16)}`);
    check(data[0] === 0x53 && data[1] === 0x43 && data[2] === 0x13 && data[3] === 1, "title frame: SC, 3 icon frames, 1 block");
  }
}

// load
{
  const { vm, press } = boot();
  const slot = Array.from({ length: 15 }, (_, i) => vm.global(82 + i)).findIndex((d) => (d & 9) === 9 && ((d >>> 5) & 0x1f) === 6);
  check(slot >= 0, `the boot read the card: the save is in slot ${slot + 1}`);
  press(PAD.DOWN, 10);
  press(PAD.CROSS, 10);
  for (let i = 0; i < 600 && !vm.objects().some((o) => o.entry === "CardC" && o.state === 7); i++) press(0, 0);
  press(0, 10);
  for (let i = 0; i < slot % 5; i++) press(PAD.DOWN, 10);
  for (let i = 0; i < Math.floor(slot / 5); i++) press(PAD.RIGHT, 10);
  press(PAD.CROSS, 200);
  check(vm.global(46) === 6 && vm.global(63) === 0x26 && vm.global(72) === 0x400, `loaded: progress ${vm.global(46)}, bits ${(vm.global(63) >>> 0).toString(16)}/${(vm.global(72) >>> 0).toString(16)}`);
  check(vm.global(18) === 15, "the island map opens");
  check(vm.faults === 0, "no script faults");
}
console.log(failures ? `${failures} checks failed` : "memory card: save and load work through the game's screens");
process.exitCode = failures ? 1 : 0;
