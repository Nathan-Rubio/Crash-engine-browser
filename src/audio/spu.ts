// A software SPU, the PlayStation's sound chip: 24 voices that play ADPCM ("VAG") sample data at a pitch, through an
// ADSR envelope, with a left and a right volume, and the reverb unit some of them feed; mixed at 44100 Hz. Noise and
// pitch modulation are left out (the game does not use them).
//
// Sample data is in 16-byte blocks of 28 samples: [shift (bits 0-3) | filter (bits 4-6), flags, 14 bytes of 4-bit
// samples, low nibble first]. Flags: 1 = the last block (go to the loop address), 2 = repeat (without it the voice
// stops there), 4 = this block is the loop address.

export const SPU_RATE = 44100;
export const VOICES = 24;

const FILTER_0 = [0, 60, 115, 98, 122];
const FILTER_1 = [0, 0, -52, -55, -60];

/**
 * Weights of the SPU's 4-point Gaussian interpolation, 4 per step of the pitch counter's bits 4-11: oldest, older, old
 * and newest sample, the point lying between older and old. The hardware uses a fixed 512-entry table; this is a
 * Gaussian fitted to it (width 0.57 samples; the four weights sum to 0x7F80 of 0x8000, as the table's do).
 */
const GAUSS = (() => {
  const out = new Float64Array(256 * 4);
  const sigma = 0.568;
  for (let i = 0; i < 256; i++) {
    const t = i / 256;
    const w = [-1 - t, -t, 1 - t, 2 - t].map((d) => Math.exp(-(d * d) / (2 * sigma * sigma)));
    const sum = w.reduce((a, b) => a + b, 0);
    w.forEach((x, k) => (out[4 * i + k] = ((x / sum) * 0x7f80) / 0x8000));
  }
  return out;
})();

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
  /** Feeds the reverb unit (the SPU's EON bit). */
  reverb = false;

  private address = 0;
  private loop = 0;
  private block = new Int16Array(28);
  private index = 28;
  private older = 0;
  private old = 0;
  /** The last four samples, oldest first, for the interpolation. */
  private history = [0, 0, 0, 0];
  private counter = 0;
  private phase: Phase = Phase.Off;
  private level = 0;
  private wait = 0;
  private stopping = false;

  keyOn(): void {
    this.address = this.start;
    this.loop = this.start;
    this.index = 28;
    this.older = this.old = 0;
    this.history = [0, 0, 0, 0];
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

  /** Mixes `n` samples into the left and right buffers, and into the reverb input ones if it feeds the reverb. */
  mix(outL: Float32Array, outR: Float32Array, revL: Float32Array, revR: Float32Array, n: number): void {
    if (this.phase === Phase.Off) return;
    const step = Math.min(this.pitch, 0x3fff);
    const gainL = this.left / 0x4000 / 0x8000 / 0x8000;
    const gainR = this.right / 0x4000 / 0x8000 / 0x8000;
    const h = this.history;
    for (let i = 0; i < n; i++) {
      const g = 4 * ((this.counter >> 4) & 0xff);
      const s = GAUSS[g] * h[0] + GAUSS[g + 1] * h[1] + GAUSS[g + 2] * h[2] + GAUSS[g + 3] * h[3];
      const v = s * this.level;
      outL[i] += v * gainL;
      outR[i] += v * gainR;
      if (this.reverb) {
        revL[i] += v * gainL;
        revR[i] += v * gainR;
      }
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
    const h = this.history;
    h[0] = h[1];
    h[1] = h[2];
    h[2] = h[3];
    h[3] = this.block[this.index++];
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
  reverb?: boolean;
}

/**
 * A reverb setting: the work area's start in SPU RAM (/ 8; it runs to the end, 0x80000) and the 32 registers
 * 1F801DC0h-1F801DFEh: dAPF1 dAPF2 vIIR vCOMB1-4 vWALL vAPF1 vAPF2 mLSAME mRSAME mLCOMB1 mRCOMB1 mLCOMB2 mRCOMB2
 * dLSAME dRSAME mLDIFF mRDIFF mLCOMB3 mRCOMB3 mLCOMB4 mRCOMB4 dLDIFF dRDIFF mLAPF1 mRAPF1 mLAPF2 mRAPF2 vLIN vRIN.
 */
export interface ReverbPreset {
  base: number;
  regs: number[];
}

/** libspu's reverb modes the game uses (SpuSetReverbModeParam's tables at 80055DAC and 80055DFC). */
export const REVERB_PRESETS: Record<string, ReverbPreset> = {
  studioMedium: {
    base: 0xf6f8,
    regs: [
      0x00b1, 0x007f, 0x70f0, 0x4fa8, 0xbce0, 0x4510, 0xbef0, 0xb4c0, 0x5280, 0x4ec0, 0x0904, 0x076b, 0x0824, 0x065f,
      0x07a2, 0x0616, 0x076c, 0x05ed, 0x05ec, 0x042e, 0x050f, 0x0305, 0x0462, 0x02b7, 0x042f, 0x0265, 0x0264, 0x01b2,
      0x0100, 0x0080, 0x8000, 0x8000,
    ],
  },
  hall: {
    base: 0xea44,
    regs: [
      0x01a5, 0x0139, 0x6000, 0x5000, 0x4c00, 0xb800, 0xbc00, 0xc000, 0x6000, 0x5c00, 0x15ba, 0x11bb, 0x14c2, 0x10bd,
      0x11bc, 0x0dc1, 0x11c0, 0x0dc3, 0x0dc0, 0x09c1, 0x0bc4, 0x07c1, 0x0a00, 0x06cd, 0x09c2, 0x05c1, 0x05c0, 0x041a,
      0x0274, 0x013a, 0x8000, 0x8000,
    ],
  },
};

const s16 = (v: number) => (v << 16) >> 16;
const clamp16 = (v: number) => (v < -0x8000 ? -0x8000 : v > 0x7fff ? 0x7fff : Math.trunc(v));

/**
 * The reverb unit (as no$psx describes it), at 22050 Hz over a ring buffer in its work area: same-side and cross
 * reflections through an IIR filter, four comb taps, two all-pass filters; out times the depth (vLOUT / vROUT).
 */
class Reverb {
  private ram: Int16Array;
  private cursor = 0;
  private r: number[];
  private depthL: number;
  private depthR: number;
  private inL = 0;
  private inR = 0;
  private outL = 0;
  private outR = 0;
  private prevL = 0;
  private prevR = 0;
  private odd = false;

  constructor(preset: ReverbPreset, depthL: number, depthR: number) {
    this.ram = new Int16Array((0x80000 - preset.base * 8) / 2);
    this.r = preset.regs.map((v, i) => (i >= 2 && i <= 9) || i >= 30 ? s16(v) : v);
    this.depthL = s16(depthL);
    this.depthR = s16(depthR);
  }

  /** Halfword at register offset `m` (x 8 bytes) plus `delta` halfwords from the cursor. */
  private at(m: number, delta = 0): number {
    const n = this.ram.length;
    return (((this.cursor + m * 4 + delta) % n) + n) % n;
  }

  /** Takes one 44100 Hz input sample pair (16-bit scale); gives the output pair (16-bit scale). */
  step(l: number, r: number): [number, number] {
    this.inL += l;
    this.inR += r;
    this.odd = !this.odd;
    // one reverb step per two samples; between them the output goes halfway, then the rest of the way
    if (this.odd) return [this.outL, this.outR];
    [this.prevL, this.prevR] = [this.outL, this.outR];
    this.run(this.inL / 2, this.inR / 2);
    this.inL = this.inR = 0;
    return [(this.prevL + this.outL) / 2, (this.prevR + this.outR) / 2];
  }

  private run(inputL: number, inputR: number): void {
    const [dAPF1, dAPF2, vIIR, vCOMB1, vCOMB2, vCOMB3, vCOMB4, vWALL, vAPF1, vAPF2, mLSAME, mRSAME, mLCOMB1, mRCOMB1,
      mLCOMB2, mRCOMB2, dLSAME, dRSAME, mLDIFF, mRDIFF, mLCOMB3, mRCOMB3, mLCOMB4, mRCOMB4, dLDIFF, dRDIFF, mLAPF1,
      mRAPF1, mLAPF2, mRAPF2, vLIN, vRIN] = this.r;
    const m = this.ram;
    const get = (a: number, d = 0) => m[this.at(a, d)];
    const put = (a: number, v: number) => (m[this.at(a)] = clamp16(v));
    const mul = (a: number, b: number) => (a * b) / 0x8000;
    const lin = mul(inputL, vLIN), rin = mul(inputR, vRIN);
    const reflect = (dst: number, src: number, input: number) => {
      const prev = get(dst, -1);
      put(dst, mul(input + mul(get(src), vWALL) - prev, vIIR) + prev);
    };
    reflect(mLSAME, dLSAME, lin);
    reflect(mRSAME, dRSAME, rin);
    reflect(mLDIFF, dRDIFF, lin);
    reflect(mRDIFF, dLDIFF, rin);
    let l = mul(vCOMB1, get(mLCOMB1)) + mul(vCOMB2, get(mLCOMB2)) + mul(vCOMB3, get(mLCOMB3)) + mul(vCOMB4, get(mLCOMB4));
    let r = mul(vCOMB1, get(mRCOMB1)) + mul(vCOMB2, get(mRCOMB2)) + mul(vCOMB3, get(mRCOMB3)) + mul(vCOMB4, get(mRCOMB4));
    const allPass = (x: number, mm: number, d: number, v: number) => {
      const delayed = get(mm - d);
      const y = clamp16(x - mul(v, delayed));
      put(mm, y);
      return mul(y, v) + delayed;
    };
    l = allPass(l, mLAPF1, dAPF1, vAPF1);
    r = allPass(r, mRAPF1, dAPF1, vAPF1);
    l = allPass(l, mLAPF2, dAPF2, vAPF2);
    r = allPass(r, mRAPF2, dAPF2, vAPF2);
    this.outL = mul(clamp16(l), this.depthL);
    this.outR = mul(clamp16(r), this.depthR);
    this.cursor = (this.cursor + 1) % m.length;
  }
}

export class Spu {
  readonly voices = Array.from({ length: VOICES }, () => new Voice());
  /** 0x3FFF = full. */
  masterLeft = 0x3fff;
  masterRight = 0x3fff;
  private reverb: Reverb | null = null;
  private revL = new Float32Array(0);
  private revR = new Float32Array(0);

  /** Turns the reverb on with a preset and a depth (vLOUT / vROUT), or off; its work area starts cleared. */
  setReverb(preset: ReverbPreset | null, depthL = 0, depthR = 0): void {
    this.reverb = preset ? new Reverb(preset, depthL, depthR) : null;
  }

  keyOn(v: number, k: KeyOn): void {
    const voice = this.voices[v];
    voice.data = k.data;
    voice.start = k.start;
    voice.pitch = k.pitch;
    voice.left = k.left;
    voice.right = k.right;
    voice.adsr = splitAdsr(k.adsr1, k.adsr2);
    voice.reverb = k.reverb ?? false;
    voice.keyOn();
  }

  keyOff(v: number): void {
    this.voices[v].keyOff();
  }

  /** Changes a playing voice's volumes and/or pitch. */
  set(v: number, s: { left?: number; right?: number; pitch?: number; reverb?: boolean }): void {
    const voice = this.voices[v];
    if (s.reverb !== undefined) voice.reverb = s.reverb;
    if (s.left !== undefined) voice.left = s.left;
    if (s.right !== undefined) voice.right = s.right;
    if (s.pitch !== undefined) voice.pitch = s.pitch;
  }

  /** Renders `n` samples into the buffers (overwriting them). */
  render(outL: Float32Array, outR: Float32Array, n: number): void {
    outL.fill(0, 0, n);
    outR.fill(0, 0, n);
    if (this.revL.length < n) [this.revL, this.revR] = [new Float32Array(n), new Float32Array(n)];
    const revL = this.revL, revR = this.revR;
    revL.fill(0, 0, n);
    revR.fill(0, 0, n);
    for (const v of this.voices) v.mix(outL, outR, revL, revR, n);
    if (this.reverb) {
      for (let i = 0; i < n; i++) {
        const [l, r] = this.reverb.step(clamp16(revL[i] * 0x8000), clamp16(revR[i] * 0x8000));
        outL[i] += l / 0x8000;
        outR[i] += r / 0x8000;
      }
    }
    const ml = this.masterLeft / 0x3fff, mr = this.masterRight / 0x3fff;
    for (let i = 0; i < n; i++) {
      outL[i] = Math.max(-1, Math.min(1, outL[i] * ml));
      outR[i] = Math.max(-1, Math.min(1, outR[i] * mr));
    }
  }
}
