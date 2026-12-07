// Level music: a MIDI entry holds a VAB header (the instruments) and a SEP (one or more MIDI sequences); the sample
// data the instruments play (the VAB body) is split over INST entries. libsnd, Sony's sound library, plays them on the
// SPU voices below the sound effects'; this is a sequencer in its manner.

import type { KeyOn } from "./spu.ts";

/** One tone (VagAtr): a sample over a key range, with its tuning, volume, pan and envelope. */
export interface Tone {
  priority: number;
  mode: number;
  volume: number;
  pan: number;
  center: number;
  /** Fine tuning, in 1/128 semitone. */
  shift: number;
  min: number;
  max: number;
  bendMin: number;
  bendMax: number;
  adsr1: number;
  adsr2: number;
  /** Byte offset of its sample in the VAB body. */
  start: number;
}

export interface Program {
  volume: number;
  pan: number;
  tones: Tone[];
}

export interface Vab {
  volume: number;
  pan: number;
  programs: (Program | undefined)[];
  /** Byte size of the body the header describes. */
  bodySize: number;
}

/** Reads a VAB header ("pBAV"): 32 bytes, 128 programs of 16 bytes, 16 tones of 32 bytes per program, VAG sizes. */
export function parseVab(vh: Uint8Array): Vab {
  const dv = new DataView(vh.buffer, vh.byteOffset, vh.byteLength);
  if (dv.getUint32(0, true) !== 0x56414270) throw new Error("not a VAB header");
  const ps = dv.getUint16(18, true);
  const toneTable = 32 + 128 * 16;
  const vagTable = toneTable + ps * 16 * 32;
  // VAG n (1-based) follows VAGs 1 .. n-1; the table holds each size / 8 (entry 0 is not a VAG)
  const starts = [0, 0];
  for (let i = 1; i < 256; i++) starts.push(starts[i] + dv.getUint16(vagTable + 2 * i, true) * 8);
  const programs: (Program | undefined)[] = [];
  let block = 0;
  for (let p = 0; p < 128 && block < ps; p++) {
    const at = 32 + 16 * p;
    const count = vh[at];
    if (!count) continue;
    const tones: Tone[] = [];
    for (let t = 0; t < count && t < 16; t++) {
      const o = toneTable + (block * 16 + t) * 32;
      const vag = dv.getInt16(o + 22, true);
      if (vag <= 0) continue;
      tones.push({
        priority: vh[o],
        mode: vh[o + 1],
        volume: vh[o + 2],
        pan: vh[o + 3],
        center: vh[o + 4],
        shift: vh[o + 5],
        min: vh[o + 6],
        max: vh[o + 7],
        bendMin: vh[o + 12],
        bendMax: vh[o + 13],
        adsr1: dv.getUint16(o + 16, true),
        adsr2: dv.getUint16(o + 18, true),
        start: starts[vag],
      });
    }
    programs[p] = { volume: vh[at + 1], pan: vh[at + 4], tones };
    block++;
  }
  return { volume: vh[24], pan: vh[25], programs, bodySize: dv.getUint32(12, true) - vagTable - 512 };
}

export interface Sequence {
  /** Ticks per quarter note. */
  resolution: number;
  /** Microseconds per quarter note. */
  tempo: number;
  /** The MIDI events, from the first delta time. */
  data: Uint8Array;
}

/** Reads a SEP ("pQES", version): per sequence [u16 id, u16 resolution, u24 tempo, u16 rhythm, u32 size], big-endian. */
export function parseSep(sep: Uint8Array): Sequence[] {
  const dv = new DataView(sep.buffer, sep.byteOffset, sep.byteLength);
  if (dv.getUint32(0, true) !== 0x53455170) throw new Error("not a SEP");
  const out: Sequence[] = [];
  for (let at = 6; at + 13 <= sep.length; ) {
    const resolution = dv.getUint16(at + 2);
    const tempo = (sep[at + 4] << 16) | (sep[at + 5] << 8) | sep[at + 6];
    const size = dv.getUint32(at + 9);
    if (!size || at + 13 + size > sep.length) break;
    out.push({ resolution, tempo, data: sep.subarray(at + 13, at + 13 + size) });
    at += 13 + size;
  }
  return out;
}

/** The SPU side the sequencer plays on. */
export interface Voices {
  keyOn(v: number, k: KeyOn): void;
  keyOff(v: number): void;
  set(v: number, s: { left?: number; right?: number; pitch?: number }): void;
  /** Whether the voice still sounds. */
  playing(v: number): boolean;
}

interface Channel {
  program: number;
  volume: number;
  expression: number;
  pan: number;
  bend: number;
  sustain: boolean;
}

interface Playing {
  seq: number;
  channel: number;
  note: number;
  tone: Tone;
  velocity: number;
  /** Released while the sustain pedal was down. */
  held: boolean;
  age: number;
}

/** One sequence being played. */
class Track {
  pos = 0;
  status = 0;
  /** Ticks to the next event. */
  wait = 0;
  tempo: number;
  ticks = 0;
  /** Loop marks (NRPN 20 / 30): where the loop starts and how many times are left (-1 = for ever). */
  loopAt = 0;
  loopsLeft = -1;
  nrpn = -1;
  playing = false;
  /** How many more times the whole sequence plays after this time (-1 = for ever). */
  repeats = -1;
  volLeft = 127;
  volRight = 127;
  channels: Channel[] = [];

  readonly s: Sequence;

  constructor(s: Sequence) {
    this.s = s;
    this.tempo = s.tempo;
    this.reset();
  }

  reset(): void {
    this.pos = 0;
    this.status = 0;
    this.wait = this.delta();
    this.tempo = this.s.tempo;
    this.ticks = 0;
    this.loopAt = 0;
    this.loopsLeft = -1;
    this.channels = Array.from({ length: 16 }, () => ({ program: 0, volume: 127, expression: 127, pan: 64, bend: 64, sustain: false }));
  }

  /** Reads a delta time. */
  delta(): number {
    let v = 0;
    const d = this.s.data;
    for (let i = 0; i < 4 && this.pos < d.length; i++) {
      const b = d[this.pos++];
      v = (v << 7) | (b & 0x7f);
      if (!(b & 0x80)) break;
    }
    return v;
  }
}

/** Pitch for a note on a tone (4096 = the sample's own rate at its centre note), with a bend in semitones. */
export function notePitch(tone: Tone, note: number, bend = 0): number {
  const semitones = note - tone.center + tone.shift / 128 + bend;
  return Math.min(0x3fff, Math.round(4096 * 2 ** (semitones / 12)));
}

/**
 * Plays the sequences of one SEP with one VAB on voices [0, voiceCount). Times are in samples at `rate`; `advance`
 * moves the music on (call it before rendering each stretch of samples).
 */
export class Sequencer {
  private tracks: Track[];
  private notes = new Map<number, Playing>();
  private clock = 0;
  /** Samples left until the next tick, as a fraction. */
  private untilTick = 0;

  private vab: Vab;
  private body: Uint8Array;
  private out: Voices;
  private voiceCount: number;
  private rate: number;

  constructor(vab: Vab, body: Uint8Array, seqs: Sequence[], out: Voices, voiceCount: number, rate: number) {
    this.vab = vab;
    this.body = body;
    this.out = out;
    this.voiceCount = voiceCount;
    this.rate = rate;
    this.tracks = seqs.map((s) => new Track(s));
  }

  get sequences(): number {
    return this.tracks.length;
  }

  /** SsSepPlay: from the start, then `loops` more times (0 = for ever, libsnd's way). */
  play(seq: number, loops = 0): void {
    const t = this.tracks[seq];
    if (!t) return;
    this.silence(seq);
    t.reset();
    t.repeats = loops === 0 ? -1 : loops - 1;
    t.playing = true;
  }

  /** SsSepPause / SsSepReplay. */
  pause(seq: number): void {
    const t = this.tracks[seq];
    if (!t) return;
    t.playing = false;
    this.silence(seq);
  }

  replay(seq: number): void {
    const t = this.tracks[seq];
    if (t) t.playing = true;
  }

  /** SsSepStop. */
  stop(seq: number): void {
    const t = this.tracks[seq];
    if (!t) return;
    t.playing = false;
    this.silence(seq);
    t.reset();
  }

  /** SsSepSetVol (0 - 127 each). */
  setVolume(seq: number, left: number, right: number): void {
    const t = this.tracks[seq];
    if (!t) return;
    t.volLeft = Math.max(0, Math.min(127, left));
    t.volRight = Math.max(0, Math.min(127, right));
    this.refresh(seq);
  }

  /** Stops every note (the music is unloaded). */
  close(): void {
    for (let s = 0; s < this.tracks.length; s++) this.stop(s);
  }

  /** Moves the music on by `samples` samples. */
  advance(samples: number): void {
    this.untilTick -= samples;
    while (this.untilTick <= 0) {
      this.tick();
      // libsnd moves on in whole ticks; the tick length follows the first playing sequence's tempo
      const t = this.tracks.find((x) => x.playing) ?? this.tracks[0];
      const perTick = t ? (t.tempo / 1e6 / t.s.resolution) * this.rate : this.rate / 60;
      this.untilTick += Math.max(1, perTick);
    }
  }

  private tick(): void {
    this.clock++;
    this.tracks.forEach((t, s) => {
      if (!t.playing) return;
      t.wait--;
      let guard = 0;
      while (t.playing && t.wait <= 0 && guard++ < 1000) {
        this.event(t, s);
        if (t.playing) t.wait += t.delta();
      }
    });
    // free voices whose notes have died away
    for (const [v, n] of this.notes) if (!this.out.playing(v)) this.notes.delete(v);
    void this.clock;
  }

  private event(t: Track, s: number): void {
    const d = t.s.data;
    if (t.pos >= d.length) return this.end(t, s);
    let status = d[t.pos];
    if (status & 0x80) t.pos++;
    else status = t.status;
    if (status < 0xf0) t.status = status;
    const channel = status & 15;
    const ch = t.channels[channel];
    const byte = () => (t.pos < d.length ? d[t.pos++] : 0);
    switch (status >> 4) {
      case 0x8: {
        const note = byte();
        byte();
        this.noteOff(s, channel, note);
        break;
      }
      case 0x9: {
        const note = byte(), velocity = byte();
        if (velocity) this.noteOn(t, s, channel, note, velocity);
        else this.noteOff(s, channel, note);
        break;
      }
      case 0xa:
        byte();
        byte();
        break;
      case 0xb: {
        const c = byte(), v = byte();
        this.control(t, s, ch, channel, c, v);
        break;
      }
      case 0xc:
        ch.program = byte();
        break;
      case 0xd:
        byte();
        break;
      case 0xe: {
        // libsnd reads only the high byte (the low one is skipped)
        byte();
        ch.bend = byte();
        this.refresh(s, channel);
        break;
      }
      default:
        if (status === 0xff) {
          const type = byte();
          const len = byte();
          if (type === 0x2f) return this.end(t, s);
          if (type === 0x51 && len === 3) t.tempo = (byte() << 16) | (byte() << 8) | byte();
          else t.pos += len;
        } else if (status === 0xf0 || status === 0xf7) {
          // system exclusive: skip to the end mark
          while (t.pos < d.length && d[t.pos++] !== 0xf7);
        }
    }
  }

  /** Control changes libsnd acts on: volume, pan, expression, sustain, and its loop marks (NRPN 20 start, 30 end). */
  private control(t: Track, s: number, ch: Channel, channel: number, c: number, v: number): void {
    switch (c) {
      case 7:
        ch.volume = v;
        this.refresh(s, channel);
        break;
      case 10:
        ch.pan = v;
        this.refresh(s, channel);
        break;
      case 11:
        ch.expression = v;
        this.refresh(s, channel);
        break;
      case 64:
        ch.sustain = v >= 64;
        if (!ch.sustain) {
          for (const [voice, n] of this.notes) if (n.seq === s && n.channel === channel && n.held) this.release(voice);
        }
        break;
      case 99:
        t.nrpn = v;
        if (v === 30 && t.loopsLeft !== 0) {
          // loop end: back to the loop start
          if (t.loopsLeft > 0) t.loopsLeft--;
          t.pos = t.loopAt;
          t.status = 0;
        }
        break;
      case 6:
        if (t.nrpn === 20) {
          t.loopsLeft = v === 0 || v === 127 ? -1 : v;
          t.loopAt = t.pos;
        }
        break;
    }
  }

  /** The end of a sequence: again from the start, or stop. */
  private end(t: Track, s: number): void {
    if (t.repeats === 0) {
      t.playing = false;
      for (const [voice, n] of this.notes) if (n.seq === s) this.release(voice);
      return;
    }
    if (t.repeats > 0) t.repeats--;
    const { volLeft, volRight } = t;
    t.reset();
    t.wait = 0; // reset() read the first delta; the caller adds the next one
    t.pos = 0;
    t.volLeft = volLeft;
    t.volRight = volRight;
  }

  private noteOn(t: Track, s: number, channel: number, note: number, velocity: number): void {
    const program = this.vab.programs[t.channels[channel].program];
    if (!program) return;
    // a key pressed again stops its earlier note
    this.noteOff(s, channel, note, true);
    for (const tone of program.tones) {
      if (note < tone.min || note > tone.max) continue;
      const v = this.freeVoice(tone.priority);
      if (v < 0) continue;
      const n: Playing = { seq: s, channel, note, tone, velocity, held: false, age: this.clock };
      this.notes.set(v, n);
      const [left, right] = this.volumes(t, program, n);
      this.out.keyOn(v, {
        data: this.body,
        start: tone.start,
        pitch: this.pitch(t, n),
        left,
        right,
        adsr1: tone.adsr1,
        adsr2: tone.adsr2,
      });
    }
  }

  private noteOff(s: number, channel: number, note: number, now = false): void {
    for (const [v, n] of this.notes) {
      if (n.seq !== s || n.channel !== channel || n.note !== note || n.held) continue;
      if (!now && this.tracks[s].channels[channel].sustain) n.held = true;
      else this.release(v);
    }
  }

  private release(v: number): void {
    this.out.keyOff(v);
    const n = this.notes.get(v);
    if (n) n.held = false;
    // the voice stays taken until its release dies away; mark it so that note-offs skip it
    if (n) n.note = -1;
  }

  /** A free voice, or the oldest released one, or the oldest of no higher priority. */
  private freeVoice(priority: number): number {
    for (let v = 0; v < this.voiceCount; v++) if (!this.notes.has(v) && !this.out.playing(v)) return v;
    let best = -1, bestAge = Infinity;
    for (const [v, n] of this.notes) {
      if (n.note === -1 && n.age < bestAge) [best, bestAge] = [v, n.age];
    }
    if (best < 0) {
      for (const [v, n] of this.notes) {
        if (n.tone.priority <= priority && n.age < bestAge) [best, bestAge] = [v, n.age];
      }
    }
    if (best >= 0) this.notes.delete(best);
    return best;
  }

  private pitch(t: Track, n: Playing): number {
    const bend = t.channels[n.channel].bend - 64;
    const range = bend >= 0 ? n.tone.bendMax : n.tone.bendMin;
    return notePitch(n.tone, n.note < 0 ? n.tone.center : n.note, (bend / 64) * range);
  }

  /**
   * Left and right voice volumes (0 - 0x3FFF), as libsnd works them out (8004F998): VAB volume x velocity x channel
   * volume, x program and tone volume, x the sequence's volume; each of the tone, program and channel pans turns one
   * side down; then each side is squared.
   */
  private volumes(t: Track, program: Program, n: Playing): [number, number] {
    const ch = t.channels[n.channel];
    let v = Math.trunc((this.vab.volume * Math.trunc((n.velocity * ch.volume) / 127) * 0x3fff) / 0x3f01);
    v = Math.trunc((v * program.volume * n.tone.volume) / 0x3f01);
    let left = Math.trunc((v * t.volLeft) / 127), right = Math.trunc((v * t.volRight) / 127);
    for (const pan of [n.tone.pan, program.pan, ch.pan]) {
      if (pan < 64) right = Math.trunc((right * pan) / 63);
      else left = Math.trunc((left * (127 - pan)) / 63);
    }
    return [Math.trunc((left * left) / 0x3fff), Math.trunc((right * right) / 0x3fff)];
  }

  /** Updates the volumes and pitch of the sounding notes of a sequence (one channel, or all). */
  private refresh(s: number, channel = -1): void {
    const t = this.tracks[s];
    if (!t) return;
    for (const [v, n] of this.notes) {
      if (n.seq !== s || (channel >= 0 && n.channel !== channel)) continue;
      const program = this.vab.programs[t.channels[n.channel].program];
      if (!program) continue;
      const [left, right] = this.volumes(t, program, n);
      this.out.set(v, { left, right, pitch: n.note >= 0 ? this.pitch(t, n) : undefined });
    }
  }

  /** Stops the notes of a sequence at once. */
  private silence(s: number): void {
    for (const [v, n] of this.notes) {
      if (n.seq !== s) continue;
      this.out.keyOff(v);
      this.notes.delete(v);
    }
  }
}
