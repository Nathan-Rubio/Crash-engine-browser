// A software SPU, the PlayStation's sound chip: 24 voices that play ADPCM ("VAG") sample data at a pitch, through an
// ADSR envelope, with a left and a right volume; mixed at 44100 Hz. Reverb and noise are left out.
//
// Sample data is in 16-byte blocks of 28 samples: [shift (bits 0-3) | filter (bits 4-6), flags, 14 bytes of 4-bit
// samples, low nibble first]. Flags: 1 = the last block (go to the loop address), 2 = repeat (without it the voice
// stops there), 4 = this block is the loop address.

export const SPU_RATE = 44100;
export const VOICES = 24;

const FILTER_0 = [0, 60, 115, 98, 122];
const FILTER_1 = [0, 0, -52, -55, -60];

/** Envelope phases. */
const Phase = { Attack: 0, Decay: 1, Sustain: 2, Release: 3, Off: 4 } as const;
type Phase = (typeof Phase)[keyof typeof Phase];

/** The ADSR registers of a voice, split up. */
interface Adsr {
  attackExp: boolean;
  attackRate: number;
  decayRate: number;
  sustainLevel: number;
  sustainExp: boolean;
  sustainDown: boolean;
  sustainRate: number;
  releaseExp: boolean;
  releaseRate: number;
}

function splitAdsr(adsr1: number, adsr2: number): Adsr {
  return {
    attackExp: (adsr1 & 0x8000) !== 0,
    attackRate: (adsr1 >> 8) & 0x7f,
    decayRate: ((adsr1 >> 4) & 15) << 2,
    sustainLevel: Math.min(0x7fff, ((adsr1 & 15) + 1) << 11),
    sustainExp: (adsr2 & 0x8000) !== 0,
    sustainDown: (adsr2 & 0x4000) !== 0,
    sustainRate: (adsr2 >> 6) & 0x7f,
    releaseExp: (adsr2 & 0x20) !== 0,
    releaseRate: (adsr2 & 31) << 2,
  };
}

/** One voice; `data` is the sample data it plays from (a whole VAG or VB), `start` the byte where it starts. */
class Voice {
  data: Uint8Array = new Uint8Array(0);
  start = 0;
  pitch = 0x1000;
  left = 0;
  right = 0;
  adsr = splitAdsr(0x000f, 0);
  /** Set when the sample's end (without repeat) or the release stopped it; cleared by a key-on. */
  ended = true;

  private address = 0;
  private loop = 0;
  private block = new Int16Array(28);
  private index = 28;
  private older = 0;
  private old = 0;
  private previous = 0;
  private current = 0;
  private counter = 0;
  private phase: Phase = Phase.Off;
  private level = 0;
  private wait = 0;
  private stopping = false;

  keyOn(): void {
    this.address = this.start;
    this.loop = this.start;
    this.index = 28;
    this.older = this.old = this.previous = this.current = 0;
    this.counter = 0;
    this.phase = Phase.Attack;
    this.level = 0;
    this.wait = 0;
    this.stopping = false;
    this.ended = false;
    this.next();
  }

  keyOff(): void {
    if (this.phase !== Phase.Off) this.phase = Phase.Release;
  }

  get playing(): boolean {
    return this.phase !== Phase.Off;
  }

  /** Mixes `n` samples into the left and right buffers. */
  mix(outL: Float32Array, outR: Float32Array, n: number): void {
    if (this.phase === Phase.Off) return;
    const step = Math.min(this.pitch, 0x3fff);
    const gainL = this.left / 0x4000 / 0x8000 / 0x8000;
    const gainR = this.right / 0x4000 / 0x8000 / 0x8000;
    for (let i = 0; i < n; i++) {
      const s = this.previous + ((this.current - this.previous) * this.counter) / 0x1000;
      const v = s * this.level;
      outL[i] += v * gainL;
      outR[i] += v * gainR;
      this.envelope();
      if (!this.playing) return;
      for (this.counter += step; this.counter >= 0x1000; this.counter -= 0x1000) {
        this.next();
        if (!this.playing) return;
      }
    }
  }

  /** Moves on one sample, decoding the next block when needed. */
  private next(): void {
    if (this.index >= 28 && !this.decode()) return;
    this.previous = this.current;
    this.current = this.block[this.index++];
  }

  /**
   * Decodes the block at the address; false when the voice stopped instead: after a last block without repeat (the
   * SPU then turns the envelope off), or when the address runs off the data.
   */
  private decode(): boolean {
    const d = this.data;
    const at = this.address;
    if (this.stopping || at + 16 > d.length) {
      this.phase = Phase.Off;
      this.level = 0;
      this.ended = true;
      this.stopping = false;
      return false;
    }
    const flags = d[at + 1];
    if (flags & 4) this.loop = at;
    const shift = d[at] & 15;
    const filter = Math.min(4, (d[at] >> 4) & 7);
    const f0 = FILTER_0[filter], f1 = FILTER_1[filter];
    for (let i = 0; i < 28; i++) {
      const byte = d[at + 2 + (i >> 1)];
      const nibble = i & 1 ? byte >> 4 : byte & 15;
      let s = ((nibble << 28) >> 16) >> (shift > 12 ? 12 : shift); // sign-extended, << 12, >> shift
      s += (this.old * f0 + this.older * f1 + 32) >> 6;
      s = s < -0x8000 ? -0x8000 : s > 0x7fff ? 0x7fff : s;
      this.older = this.old;
      this.old = s;
      this.block[i] = s;
    }
    this.index = 0;
    this.address = flags & 1 ? this.loop : at + 16;
    this.stopping = (flags & 3) === 1;
    return true;
  }

  /** One envelope step (the SPU's ADSR, as the no$psx documents describe it). */
  private envelope(): void {
    const a = this.adsr;
    let rate: number, down: boolean, exp: boolean;
    switch (this.phase) {
      case Phase.Attack:
        [rate, down, exp] = [a.attackRate, false, a.attackExp];
        break;
      case Phase.Decay:
        [rate, down, exp] = [a.decayRate, true, true];
        break;
      case Phase.Sustain:
        [rate, down, exp] = [a.sustainRate, a.sustainDown, a.sustainExp];
        break;
      case Phase.Release:
        [rate, down, exp] = [a.releaseRate, true, a.releaseExp];
        break;
      default:
        return;
    }
    if (this.wait > 0) this.wait--;
    if (this.wait <= 0) {
      const shift = rate >> 2;
      let cycles = 1 << Math.max(0, shift - 11);
      let step = (down ? -8 + (rate & 3) : 7 - (rate & 3)) << Math.max(0, 11 - shift);
      if (exp && !down && this.level > 0x6000) cycles *= 4;
      if (exp && down) step = (step * this.level) >> 15;
      this.wait = cycles;
      this.level += step;
      if (this.level > 0x7fff) this.level = 0x7fff;
      if (this.level < 0) this.level = 0;
    }
    if (this.phase === Phase.Attack && this.level >= 0x7fff) this.phase = Phase.Decay;
    else if (this.phase === Phase.Decay && this.level <= a.sustainLevel) this.phase = Phase.Sustain;
    else if (this.phase === Phase.Release && this.level <= 0) {
      this.phase = Phase.Off;
      this.ended = true;
    }
  }
}

/** What a key-on sets on a voice. */
export interface KeyOn {
  data: Uint8Array;
  start: number;
  pitch: number;
  left: number;
  right: number;
  adsr1: number;
  adsr2: number;
}

export class Spu {
  readonly voices = Array.from({ length: VOICES }, () => new Voice());
  /** 0x3FFF = full. */
  masterLeft = 0x3fff;
  masterRight = 0x3fff;

  keyOn(v: number, k: KeyOn): void {
    const voice = this.voices[v];
    voice.data = k.data;
    voice.start = k.start;
    voice.pitch = k.pitch;
    voice.left = k.left;
    voice.right = k.right;
    voice.adsr = splitAdsr(k.adsr1, k.adsr2);
    voice.keyOn();
  }

  keyOff(v: number): void {
    this.voices[v].keyOff();
  }

  /** Changes a playing voice's volumes and/or pitch. */
  set(v: number, s: { left?: number; right?: number; pitch?: number }): void {
    const voice = this.voices[v];
    if (s.left !== undefined) voice.left = s.left;
    if (s.right !== undefined) voice.right = s.right;
    if (s.pitch !== undefined) voice.pitch = s.pitch;
  }

  /** Renders `n` samples into the buffers (overwriting them). */
  render(outL: Float32Array, outR: Float32Array, n: number): void {
    outL.fill(0, 0, n);
    outR.fill(0, 0, n);
    for (const v of this.voices) v.mix(outL, outR, n);
    const ml = this.masterLeft / 0x3fff, mr = this.masterRight / 0x3fff;
    for (let i = 0; i < n; i++) {
      outL[i] = Math.max(-1, Math.min(1, outL[i] * ml));
      outR[i] = Math.max(-1, Math.min(1, outR[i] * mr));
    }
  }
}
