// The game's side of sound: its sound effect voices (sound_play 800304C8, sound_control 80030840, sound_update
// 80030CC0) and the level music (music_update 800317F8, music_load 800314C4), sending SPU and sequencer work to the
// audio side (host.ts) as messages.

import type { Nsf } from "../nsf.ts";
import type { Ram } from "../ram.ts";
import type { AudioMessage, AudioStatus } from "./host.ts";
import { VOICES } from "./spu.ts";

const NONE = 0x6396347f;
const POS = 0x80, MODE = 0xcc;

/** What the sound code needs from the interpreter. */
export interface SoundWorld {
  readonly ram: Ram;
  /** A world point (x.8) in camera space (x.8): x right, y up, z forward (FUN_800248a0). */
  viewPoint(p: number[]): number[];
  /** The MIDI entry the current zone asks for (zone header +0x304), 0 before there is a zone. */
  musicRef(): number;
}

/** One sound effect voice (0x44 bytes at 0x80056804 + 0x44 n), or the template the next sound starts from. */
interface Slot {
  /** sound_play's return value, counting up (slot +0). */
  handle: number;
  /**
   * 1 stop now, 2 stop when the fades end, 4 the next volume / pitch is a fade target, 8 playing, 0x10 waiting to start,
   * 0x40 volume fade, 0x80 pitch fade, 0x200 follows its object, 0x400 reverb.
   */
  flags: number;
  obj: number;
  /** Times left to play (+0xC). */
  repeat: number;
  priority: number;
  volume: number;
  delay: number;
  pitch: number;
  view: number[];
  world: number[];
  volumeTarget: number;
  pitchTarget: number;
  volumeFrames: number;
  volumeStep: number;
  pitchFrames: number;
  pitchStep: number;
  /** Sample entry, and the voice volumes last sent. */
  eid: number;
  left: number;
  right: number;
  /** Tag of its last key-on, and whether the audio side said it went quiet (SPU key status 3). */
  tag: number;
  ended: boolean;
}

const blank = (): Slot => ({
  handle: 0, flags: 0, obj: 0, repeat: 1, priority: 0x80, volume: 0x3fff, delay: 0, pitch: 0x1000, view: [0, 0, 0],
  world: [0, 0, 0], volumeTarget: 0, pitchTarget: 0, volumeFrames: 0, volumeStep: 0, pitchFrames: 0, pitchStep: 0, eid: 0,
  left: 0, right: 0, tag: 0, ended: false,
});

/** FUN_80031244: the first sound effect voice by level (the music has the ones below); 16 elsewhere. */
function firstEffectVoice(level: number): number {
  const table: Record<number, number> = {
    3: 0xb, 5: 0xd, 0xc: 0xd, 0x15: 0xd, 6: 0xe, 7: 0xe, 8: 0x12, 0x11: 0x12, 0x14: 0x12, 0x16: 0x12, 0x1e: 0x12, 0x24: 0x12,
    0x28: 0x12, 0x2a: 0x12, 0x33: 0x12, 0xa: 0x15, 0xe: 0x11, 0x13: 0x11, 0x1f: 0xf, 0x22: 0xf, 0x2e: 0xf,
  };
  return table[level] ?? 0x10;
}

/** The music's volume (DAT_80056648, from the options' 0x100 = full) and the sound effects' (DAT_80056644). */
const MUSIC_VOLUME = 0x3fff;
const EFFECTS_VOLUME = 0x3fff;
const FADE_FRAMES = 30;

export class Sound {
  private post: (m: AudioMessage) => void;
  private world: SoundWorld | null = null;
  private nsf: Nsf | null = null;
  private level = 0;
  private first = 16;
  private slots: Slot[] = Array.from({ length: VOICES }, blank);
  private template = blank();
  private handles = 0;
  private tags = 0;
  /** Frames a fade takes (DAT_800564F4, set by sound_control 6). */
  private fadeFrames = 1;
  private random = 1;

  // music (DAT_800566C0 and friends)
  private musicState = 0;
  private musicEid = NONE;
  private musicSeqs = 0;
  private musicLoaded = false;
  /** The level's instruments are loaded (DAT_80056658 != -1): later music fades in. */
  private vabOpen = false;
  private musicWait = 0;
  private aku = 0;
  private master = 0x3fff;
  private masterStep = 0;
  /** Per sequence: volume now and the volume it fades to (0 - 127), and frames left. */
  private seqFades: { now: number; target: number; frames: number }[] = [];

  constructor(post: (m: AudioMessage) => void) {
    this.post = post;
    this.reset();
  }

  /** A new level: its sound effect samples go over, the music starts once there is a zone. */
  start(nsf: Nsf, level: number, world: SoundWorld): void {
    this.nsf = nsf;
    this.level = level;
    this.world = world;
    this.post({ t: "reset" });
    this.post({ t: "master", volume: 127 });
    this.reset();
    this.first = firstEffectVoice(level);
    // FUN_8002FDE0: reverb in a few levels only (libspu mode 5 hall, 3 studio medium), depth 0x2000. The music's
    // instruments never ask for it (no tone has mode bit 4), so only the sound effects (flag 0x400) feed it.
    const preset = [5, 0x1c, 0x1d, 0x34].includes(level) ? "hall" : level === 0x25 ? "studioMedium" : null;
    this.post({ t: "reverb", preset, depth: 0x2000 });
    for (const e of nsf.entries.values()) {
      if (e.type === 12 && e.items[0]) this.post({ t: "sample", eid: e.eid >>> 0, data: e.items[0] });
    }
  }

  /** Stops everything (the level is closed). */
  stop(): void {
    this.post({ t: "reset" });
    this.world = null;
    this.reset();
  }

  private reset(): void {
    this.slots = Array.from({ length: VOICES }, blank);
    this.template = blank();
    this.template.flags = 0x600;
    this.musicState = 0;
    this.musicEid = NONE;
    this.musicLoaded = false;
    this.vabOpen = false;
    this.musicSeqs = 0;
    this.aku = 0;
    this.master = 0x3fff;
    this.masterStep = 0;
    this.seqFades = [];
  }

  /** Messages from the audio side. */
  status(m: AudioStatus): void {
    for (const tag of m.tags) {
      const s = this.slots.find((x) => x.tag === tag && x.flags & 8);
      if (s) s.ended = true;
    }
  }

  // ---- sound effects ------------------------------------------------------------------------------------------------

  /** sound_play (GOOL 0x8C): sample entry `eid` at `volume` (0x3FFF = full) for `obj`; the handle, or -1. */
  play(obj: number, eid: number, volume: number): number {
    if (!this.world) return 0;
    const v = this.freeVoice();
    if (v < 0) return -1;
    const s: Slot = { ...this.template, view: [...this.template.view], world: [...this.template.world] };
    this.slots[v] = s;
    s.volume = (volume * EFFECTS_VOLUME) >> 14;
    if (s.flags & 0x40) s.volumeStep = Math.trunc((s.volumeTarget - s.volume) / s.volumeFrames);
    s.obj = obj;
    if (obj) {
      s.world = this.position(obj);
      s.view = this.world.viewPoint(s.world);
    }
    const t = this.template;
    Object.assign(t, { repeat: 1, priority: 0x80, volume: 0x3fff, pitch: 0x1000, handle: 0, delay: 0 });
    t.volumeTarget = t.pitchTarget = t.volumeFrames = t.volumeStep = t.pitchFrames = t.pitchStep = 0;
    t.view = [0, 0, 0];
    t.world = [0, 0, 0];
    t.flags = (t.flags & 0xfffff600) | 0x600;
    let [left, right] = [s.volume, s.volume];
    if (obj && this.world.ram.r32(obj + MODE) & 0x200) s.flags &= ~0x200;
    else [left, right] = this.pan(s.view, s.volume);
    s.handle = ++this.handles;
    s.flags |= 8;
    s.eid = eid >>> 0;
    s.left = left;
    s.right = right;
    s.ended = false;
    if (!(s.flags & 0x10)) this.keyOn(v, s);
    return s.handle;
  }

  /**
   * world_atmosphere_update's thunder: sound_control(0, 1) sets the next sound's pitch, sound_control(0, 7) its delay
   * in frames, then sound_play(0, eid, volume) with no object (centred, full within reach).
   */
  thunder(eid: number, pitch: number, delay: number, volume: number): number {
    if (!this.world) return 0;
    this.template.pitch = pitch & 0xffff;
    this.template.delay = delay;
    this.template.flags |= 0x10;
    return this.play(0, eid, volume);
  }

  private keyOn(v: number, s: Slot): void {
    s.tag = ++this.tags;
    s.ended = false;
    const reverb = (s.flags & 0x400) !== 0;
    this.post({ t: "keyOn", voice: v, eid: s.eid, pitch: s.pitch, left: s.left, right: s.right, reverb, tag: s.tag });
  }

  /** FUN_80030328: a voice not playing, or the quietest of the lowest priority (if no higher than the new sound's). */
  private freeVoice(): number {
    let low = 0xff;
    for (let v = this.first; v < VOICES; v++) {
      low = Math.min(low, this.slots[v].priority);
      if (!(this.slots[v].flags & 8)) return v;
    }
    if (low > this.template.priority) return -1;
    let best = -1, quietest = 0x3fff;
    for (let v = this.first; v < VOICES; v++) {
      const s = this.slots[v];
      if (s.priority !== low) continue;
      const loud = Math.max(Math.abs(s.left), Math.abs(s.right));
      if (loud < quietest) [best, quietest] = [v, loud];
    }
    this.random = (this.random * 1103515245 + 12345) & 0x7fffffff;
    if (low === this.template.priority && quietest > 0x7ff && (this.random >> 16) % 100 > 0x31) return -1;
    if (best >= 0) this.post({ t: "keyOff", voice: best });
    return best;
  }

  /**
   * sound_control (GOOL 0x8D). `target`: 0 = the template (the next sound), -1 = every sound of `obj`, else a handle.
   * `op` bits 0-27: 0 volume, 1 pitch, 2 world position, 3 camera-space position, 4 times to play, 5 object, 6 fade
   * frames, 7 start delay, 8 / 9 follow the object or not, 10 / 11 voice modes, 12 priority; bit 31 stop, bit 30 stop
   * when the fades end, bit 29 fade to the value. `at` is the operand's address (a position is 3 words there).
   */
  control(target: number, op: number, at: number, obj: number): number {
    const ram = this.world?.ram;
    if (!ram) return 0;
    const value = ram.r32(at);
    for (let v = this.first; v < VOICES; v++) {
      let s: Slot;
      if (target === 0) s = this.template;
      else if (target === -1) {
        if (!(this.slots[v].flags & 8) || this.slots[v].obj !== obj) continue;
        s = this.slots[v];
      } else {
        if (!(this.slots[v].flags & 8) || this.slots[v].handle !== target) continue;
        s = this.slots[v];
      }
      const live = target !== 0;
      if (op & 0x80000000) s.flags |= 1;
      if (op & 0x40000000) s.flags |= 2;
      if (op & 0x20000000) s.flags |= 4;
      let update = false;
      switch (op & 0xfffffff) {
        case 0:
          if (s.flags & 4) {
            s.volumeTarget = (value << 16) >> 16;
            s.volumeFrames = this.fadeFrames;
            if (live) s.volumeStep = Math.trunc((s.volumeTarget - s.volume) / this.fadeFrames);
            s.flags |= 0x40;
          } else {
            s.volume = (value << 16) >> 16;
            update = live;
          }
          break;
        case 1:
          if (!(s.flags & 4)) {
            s.pitch = value & 0xffff;
            if (live) this.post({ t: "set", voice: v, pitch: s.pitch });
          } else {
            s.pitchTarget = value & 0xffff;
            s.pitchFrames = this.fadeFrames;
            s.pitchStep = Math.trunc((s.pitchTarget - s.pitch) / this.fadeFrames);
            s.flags |= 0x80;
          }
          break;
        case 2:
        case 3: {
          let p = [0, 1, 2].map((i) => ram.r32(at + 4 * i));
          if ((op & 0xfffffff) === 2) {
            // the game writes the camera-space point back over the operand
            p = this.world!.viewPoint(p);
            p.forEach((x, i) => ram.w32(at + 4 * i, x));
          }
          if (!(s.flags & 4)) {
            s.view = p;
            update = live;
          }
          break;
        }
        case 4:
          s.repeat = value & 0xff;
          break;
        case 5:
          s.obj = value;
          break;
        case 6:
          this.fadeFrames = value || 1;
          break;
        case 7:
          s.delay = (value << 16) >> 16;
          s.flags |= 0x10;
          break;
        case 8:
          s.flags |= 0x200;
          break;
        case 9:
          s.flags &= ~0x200;
          break;
        case 10:
          s.flags = (s.flags & ~0x800) | ((value & 0x100) << 3);
          break;
        case 11:
          s.flags = (s.flags & ~0x400) | ((value & 0x100) << 2);
          break;
        case 12:
          s.priority = value & 0xff;
          break;
      }
      if (update) this.setVolume(v, s);
      if (target !== -1) return 0;
    }
    return target === -1 ? 0 : -1;
  }

  private setVolume(v: number, s: Slot): void {
    const screen = s.obj && this.world && this.world.ram.r32(s.obj + MODE) & 0x200;
    [s.left, s.right] = screen ? [s.volume, s.volume] : this.pan(s.view, s.volume);
    this.post({ t: "set", voice: v, left: s.left, right: s.right });
  }

  private position(obj: number): number[] {
    const ram = this.world!.ram;
    return [0, 1, 2].map((i) => ram.r32(obj + POS + 4 * i));
  }

  /**
   * FUN_80030078: volumes for a sound at camera-space point p. Full within 0x4000 x 32 units of a point 0x4B000 in front
   * of the camera, then falling with the square of the distance, louder on the side it is on.
   */
  private pan(p: number[], volume: number): [number, number] {
    const x = Math.trunc(p[0] / 32), z = Math.trunc((p[2] - 0x4b000) / 32);
    let d2 = x * x + z * z;
    if (this.level === 0x22 || this.level === 0x2e) {
      const y = Math.trunc(p[1] / 32);
      d2 += y * y;
    }
    d2 = Math.floor(d2 / 8192);
    if (d2 < 0x8000) return [volume, volume];
    const c = Math.round(Math.cos(Math.atan2(z, x)) * 4096);
    const v = Math.trunc((volume * 0x8000) / d2);
    let left = (v * (0x1001 - c)) >> 11, right = (v * (0x1001 + c)) >> 11;
    left = left < volume ? Math.max(0, left) : volume;
    right = right < volume ? Math.max(0, right) : volume;
    return [left, right];
  }

  // ---- once a frame -------------------------------------------------------------------------------------------------

  /** sound_update (80030CC0): music, the master fade, then every sound effect voice. Once per game frame. */
  frame(): void {
    if (!this.world) return;
    this.music();
    if (this.masterStep) {
      if (this.masterStep < 0 && this.master < -this.masterStep) [this.master, this.masterStep] = [0, 0];
      else if (this.masterStep > 0 && 0x3fff - this.master < this.masterStep) [this.master, this.masterStep] = [0x3fff, 0];
      else this.master += this.masterStep;
      this.post({ t: "master", volume: this.master >> 7 });
    }
    this.seqFades.forEach((f, seq) => {
      if (!f.frames) return;
      f.frames--;
      f.now = f.frames ? f.now + (f.target - f.now) / (f.frames + 1) : f.target;
      const v = Math.round(f.now);
      this.post({ t: "seqVolume", seq, left: v, right: v });
    });

    let busy = false; // as in the game, once a fade runs this frame the later "stop when the fades end" voices wait
    for (let v = this.first; v < VOICES; v++) {
      const s = this.slots[v];
      if (!(s.flags & 8)) continue;
      if (s.flags & 0x10) {
        if (--s.delay !== 0) continue;
        s.flags &= ~0x10;
        this.keyOn(v, s);
      }
      if (s.ended) {
        if (--s.repeat & 0xff) {
          this.keyOn(v, s);
        } else {
          s.flags &= ~8;
          continue;
        }
      } else {
        let attrs = false;
        if (s.flags & 0x40) {
          s.volume = (((s.volume + s.volumeStep) << 16) >> 16);
          if (--s.volumeFrames < 1) s.flags &= ~0x40;
          else busy = true;
          attrs = true;
        }
        if (s.flags & 0x80) {
          s.pitch = (s.pitch + s.pitchStep) & 0xffff;
          if (--s.pitchFrames < 1) s.flags &= ~0x80;
          else busy = true;
          this.post({ t: "set", voice: v, pitch: s.pitch });
        }
        if (s.flags & 0x200 && s.obj) {
          s.world = this.position(s.obj);
          s.view = this.world.viewPoint(s.world);
          attrs = true;
        }
        if (attrs) this.setVolume(v, s);
      }
      if (s.flags & 1 || (!busy && s.flags & 2)) {
        this.post({ t: "keyOff", voice: v });
        s.flags &= ~8;
      }
    }
  }

  // ---- music --------------------------------------------------------------------------------------------------------

  /** music_update (800317F8) with the current zone's music entry. */
  private music(): void {
    const ref = this.world!.musicRef();
    if (this.musicState === 0) {
      if (!ref) return;
      this.musicState = 1; // FUN_800317DC, from zone_apply_visuals
    }
    if (this.musicState === 4 && (this.musicWait === 0 || --this.musicWait === 0)) this.musicState = 1;
    if (this.musicState === 3) {
      if ((ref >>> 0) !== this.musicEid && !this.aku && this.musicLoaded) {
        this.fadeSeq(0, 0, FADE_FRAMES);
        this.musicWait = FADE_FRAMES;
        this.musicState = 4;
      }
      return;
    }
    if (this.musicState < 3) this.loadMusic(ref >>> 0);
  }

  /** music_load (800314C4): switches to the MIDI entry `eid` (or to silence). */
  private loadMusic(eid: number): void {
    if (this.aku) return;
    if (this.musicState === 1) {
      if (this.musicEid !== NONE) this.post({ t: "unmusic" });
      this.musicLoaded = false;
      this.musicEid = eid;
      if (eid === NONE || !eid) return;
    }
    const entry = this.nsf?.entries.get(eid | 0);
    const items = entry?.items;
    if (!items || items.length < 3) {
      this.musicState = 1;
      this.musicEid = NONE;
      return;
    }
    const head = new DataView(items[0].buffer, items[0].byteOffset, items[0].byteLength);
    const vh = this.nsf!.entries.get(head.getInt32(4, true))?.items[1];
    const parts: { index: number; data: Uint8Array }[] = [];
    for (let i = 0; i < 7; i++) {
      const inst = this.nsf!.entries.get(head.getInt32(8 + 4 * i, true));
      if (!inst?.items[1]) continue;
      parts.push({ index: new DataView(inst.items[0].buffer, inst.items[0].byteOffset).getUint32(0, true), data: inst.items[1] });
    }
    if (!vh) {
      this.musicState = 1;
      this.musicEid = NONE;
      return;
    }
    parts.sort((a, b) => a.index - b.index);
    const body = new Uint8Array(parts.reduce((n, p) => n + p.data.length, 0));
    let o = 0;
    for (const p of parts) {
      body.set(p.data, o);
      o += p.data.length;
    }
    this.musicSeqs = head.getInt16(0, true);
    this.post({ t: "music", vh, body, sep: items[2], voices: this.first });
    const first = !this.vabOpen;
    this.vabOpen = this.musicLoaded = true;
    this.musicState = 3;
    const full = MUSIC_VOLUME >> 7;
    this.seqFades = [];
    for (let seq = 0; seq < this.musicSeqs; seq++) {
      // FUN_80031964: the first music of a level starts at full volume (the second sequence at Aku Aku's); later ones
      // fade in
      const start = !first ? 0 : seq === 1 ? this.aku >> 7 : full;
      this.seqFades[seq] = { now: start, target: start, frames: 0 };
      this.post({ t: "seqVolume", seq, left: start, right: start });
      if (!first) this.fadeSeq(seq, full, FADE_FRAMES);
    }
    this.post({ t: "seq", op: "play", seq: 0, loops: 0 });
  }

  private fadeSeq(seq: number, target: number, frames: number): void {
    const f = this.seqFades[seq];
    if (!f) return;
    f.target = target;
    f.frames = frames;
  }

  /** GOOL 0x1C sub 12 / 6 (FUN_800313C4): value 3 plays the second sequence once (Aku Aku's mask), else back. */
  musicVariant(value: number): void {
    if (this.musicSeqs < 2 || this.musicState !== 3) return;
    const seq1 = this.seqFades[1];
    if (value >> 8 !== 3) {
      this.post({ t: "seq", op: "stop", seq: 1 });
      this.post({ t: "seq", op: "replay", seq: 0 });
      this.aku = 0;
    } else {
      this.aku = 0x3fff;
      this.post({ t: "seq", op: "pause", seq: 0 });
      this.post({ t: "seq", op: "play", seq: 1, loops: 1 });
    }
    const v = this.aku >> 7;
    if (seq1) Object.assign(seq1, { now: v, target: v, frames: 0 });
    this.post({ t: "seqVolume", seq: 1, left: v, right: v });
  }

  /** GOOL 0x1C sub 12 / 5 (FUN_800313B4): the music fades out. */
  musicFadeOut(): void {
    this.masterStep = -0x2aa;
  }

  /** game_loop's pause (DAT_8005640C = 1 / -1): the music fades out and back; Aku Aku's tune pauses with it. */
  pause(paused: boolean): void {
    this.masterStep = paused ? -0x222 : 0x667;
    if (this.aku && this.musicSeqs > 1 && this.musicState === 3) {
      this.post({ t: "seq", op: paused ? "pause" : "replay", seq: 1 });
    }
  }
}
