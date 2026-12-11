// Sound without a browser: node test/sound.ts <extracted folder> [level hex ids...] [--wav <level>]
// Per level: runs Crash for 20 seconds (walking, jumping and spinning now and then) with the sound code and the
// software SPU in this process, and reports the music entry that plays, the sound effects started (and how many
// had no sample), and the loudness of the mix. --wav writes the mix of that level to sound_<level>.wav.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AudioHost, type AudioMessage } from "../src/audio/host.ts";
import { Sound } from "../src/audio/sound.ts";
import { SPU_RATE } from "../src/audio/spu.ts";
import { Atmosphere } from "../src/atmosphere.ts";
import { readExe } from "../src/exe.ts";
import { goolMap, startPath, startZone } from "../src/nsd.ts";
import { entryEid, entryName, loadNsf } from "../src/nsf.ts";
import { computedTrig, Gool, PAD } from "../src/vm.ts";

const args = process.argv.slice(2);
const wavAt = args.indexOf("--wav");
const wavLevel = wavAt >= 0 ? args.splice(wavAt, 2)[1].padStart(2, "0").toUpperCase() : null;
const [dir, ...wanted] = args;
const files = new Map<string, string>();
const walk = (d: string) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    if (e.isDirectory()) walk(join(d, e.name));
    else files.set(e.name.toUpperCase(), join(d, e.name));
  }
};
walk(dir);
const exe = files.get("SCUS_949.00");
const tables = exe ? readExe(readFileSync(exe)) : null;
const trig = tables ?? computedTrig();
const ids = [...files.keys()]
  .flatMap((n) => /^S0*([0-9A-F]+)\.NSF$/.exec(n)?.[1] ?? [])
  .filter((id) => !wanted.length || wanted.includes(id.padStart(2, "0")));
const FRAMES = 600;
const PER_FRAME = SPU_RATE / 30;

let withMusic = 0, withEffects = 0, total = 0;
for (const id of ids.sort()) {
  const name = `S${id.padStart(7, "0")}`;
  const tag = id.padStart(2, "0");
  const nsf = loadNsf(readFileSync(files.get(`${name}.NSF`)!));
  const nsd = readFileSync(files.get(`${name}.NSD`)!);
  const zones = [...nsf.entries.values()].filter((e) => e.type === 7).map((e) => e.eid);
  const vm = new Gool(nsf, parseInt(id, 16), goolMap(nsd), zones, startZone(nsd), trig, startPath(nsd));
  const host = new AudioHost();
  const music = new Set<string>();
  const effects = new Map<string, number>();
  let missing = 0;
  const samples = new Set<number>();
  const sound = new Sound((m: AudioMessage) => {
    if (m.t === "sample") samples.add(m.eid);
    if (m.t === "music") music.add(entryName(vm.musicRef()));
    if (m.t === "keyOn") {
      const n = entryName(m.eid);
      effects.set(n, (effects.get(n) ?? 0) + 1);
      if (!samples.has(m.eid)) missing++;
    }
    host.handle(m);
  });
  sound.start(nsf, parseInt(id, 16), vm);
  vm.sound = sound;
  const atmosphere = new Atmosphere(parseInt(id, 16), tables); // the storm levels' thunder
  atmosphere.onThunder = (t) => sound.thunder(entryEid(t.name), t.pitch, t.delay, t.volume);
  vm.spawnEntities();
  const wav = tag === wavLevel ? new Float32Array(FRAMES * PER_FRAME * 2) : null;
  const left = new Float32Array(PER_FRAME), right = new Float32Array(PER_FRAME);
  let sum = 0, peak = 0;
  for (let f = 0; f < FRAMES; f++) {
    const c = vm.crash();
    const buttons = !c ? 0 : (f % 90 < 40 ? PAD.UP : 0) | (f % 45 === 10 ? PAD.CROSS : 0) | (f % 120 === 70 ? PAD.SQUARE : 0);
    const eye = c ? [c.position[0], c.position[1] + 400, c.position[2] + 1000] : [0, 0, 0];
    vm.tick(eye, 0, buttons);
    if (!vm.paused) atmosphere.tick(vm.darkSource());
    const status = host.render(left, right, PER_FRAME);
    if (status) sound.status(status);
    for (let i = 0; i < PER_FRAME; i++) {
      sum += left[i] * left[i] + right[i] * right[i];
      peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
      if (wav) [wav[2 * (f * PER_FRAME + i)], wav[2 * (f * PER_FRAME + i) + 1]] = [left[i], right[i]];
    }
  }
  if (wav) {
    const out = Buffer.alloc(44 + wav.length * 2);
    out.write("RIFF", 0);
    out.writeUInt32LE(36 + wav.length * 2, 4);
    out.write("WAVEfmt ", 8);
    out.writeUInt32LE(16, 16);
    out.writeUInt16LE(1, 20);
    out.writeUInt16LE(2, 22);
    out.writeUInt32LE(SPU_RATE, 24);
    out.writeUInt32LE(SPU_RATE * 4, 28);
    out.writeUInt16LE(4, 32);
    out.writeUInt16LE(16, 34);
    out.write("data", 36);
    out.writeUInt32LE(wav.length * 2, 40);
    wav.forEach((v, i) => out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), 44 + 2 * i));
    writeFileSync(`sound_${tag}.wav`, out);
  }
  total++;
  if (music.size) withMusic++;
  if (effects.size) withEffects++;
  const rms = Math.sqrt(sum / (2 * FRAMES * PER_FRAME));
  const list = [...effects].sort((a, b) => b[1] - a[1]).map(([n, k]) => `${n}x${k}`).join(" ");
  console.log(
    `${tag}: music ${[...music].join(" ") || "none"}, ${[...effects.values()].reduce((a, b) => a + b, 0)} effects` +
      (missing ? ` (${missing} without a sample)` : "") + `, rms ${rms.toFixed(3)} peak ${peak.toFixed(2)}, faults ${vm.faults}: ${list}`,
  );
}
console.log(`${withMusic}/${total} levels play music, ${withEffects}/${total} play sound effects`);
