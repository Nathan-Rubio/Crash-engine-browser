// Per-level light animation. Port of world_atmosphere_update (8002EC68), called once per game frame.
import type { ExeTables } from "./exe.ts";

/** A colour (0-255) that vertices move towards, and how far (0x1000 = all the way). */
export interface Light {
  color: number[];
  amount: number;
}

const random = (n: number) => Math.floor(Math.random() * n);

/** What the dark levels' light needs from the game each frame. */
export interface DarkSource {
  /** Where the light is: Aku Aku (g[16]), or Crash without him (world units). */
  position: number[];
  /** g[54]: Aku Aku while his light is on (DoctC sets it while its timer runs), else 0. */
  on: number;
  /** Checkpoint restores so far: the game starts the light over (all dark) on each, world_atmosphere_update(1). */
  restores: number;
}

/** One of the dark light's values sliding towards a target by a step a frame (stopping there). */
interface Slide {
  now: number;
  target: number;
  step: number;
}

function slide(s: Slide): void {
  if (s.now === s.target) return;
  const next = s.now + s.step;
  if ((s.now < s.target && s.target <= next) || (s.target < s.now && next <= s.target)) {
    s.step = 0;
    s.now = s.target;
  } else {
    s.now = next;
  }
}

export interface Thunder {
  name: string;
  pitch: number;
  delay: number;
  volume: number;
}

export class Atmosphere {
  /** Applied to ordinary vertices. */
  readonly plain: Light = { color: [0, 0, 0], amount: 0x800 };
  /** Applied to marked vertices (bit 0 of the vertex's second word). */
  readonly marked: Light = { color: [255, 255, 255], amount: 0x800 };
  private step = 0;
  private target = 0;
  private change = 0;
  private flash: number[] | null = null;
  private drift = [165, 90, 100];
  /**
   * The dark levels (0x28, 0x2A; world_draw_dark): the light's place, the strength term of ordinary vertices
   * (80056468: 0xFFF = all dark, -8000 = the full circle; marked vertices always -14000) and the divisor of the
   * objects' lights (80056470: 2000 dim, 75 bright).
   */
  readonly dark = { light: [0, 0, 0], plain: 0xfff, divisor: 2000 };
  private readonly darkPlain: Slide = { now: 0xfff, target: 0xfff, step: 0 };
  private readonly darkDivisor: Slide = { now: 2000, target: 2000, step: 0 };
  private darkWas = 0;
  private darkRestores = 0;
  private readonly level: number;
  private readonly tables: ExeTables | null;
  /** The root-counter clock (g_vsyncTicks, 0x22 a frame) and when the last two thunder claps started (80056634/38). */
  private clock = 0;
  private claps = [-0x10000, -0x10000];
  /** Plays a thunder clap (storm levels): the sample's name, pitch (0x1000 = as recorded), delay in frames, volume. */
  onThunder: ((t: Thunder) => void) | null = null;

  constructor(level: number, tables: ExeTables | null) {
    this.level = level;
    this.tables = tables;
    const set = (color: number[], amount = 0x800) => {
      this.plain.amount = 0;
      this.marked.color = color;
      this.marked.amount = amount;
    };
    switch (level) {
      case 0x03: case 0x06: case 0x07: case 0x37: set([255, 43, 11]); break;
      case 0x05: set([238, 238, 60]); break;
      case 0x0a: case 0x1c: case 0x1d: set([255, 100, 0]); break;
      case 0x13: set([0, 240, 255]); break;
      case 0x20: case 0x23: set([255, 255, 255], 0x640); break;
      case 0x21: set([200, 80, 0]); break;
    }
  }

  /** One game frame; the game skips it while paused. `source`: the dark levels' light (see DarkSource). */
  tick(source: DarkSource | null = null): void {
    this.clock += 0x22;
    const flicker = this.tables?.flicker;
    switch (this.level) {
      case 0x28: case 0x2a:
        if (source) this.darkTick(source);
        break;
      case 0x03: case 0x06: case 0x07: case 0x37:
        if (flicker) this.marked.amount = flicker[this.step++ % flicker.length];
        break;
      case 0x13:
        if (flicker) this.marked.amount = flicker[this.step++ % flicker.length] >> 1;
        break;
      case 0x05: case 0x0a: case 0x1c: case 0x1d: // a new random strength every two frames
        if (this.step === 0) {
          this.target = random(1500);
          this.marked.amount += Math.trunc((this.target - this.marked.amount) / 2);
        } else {
          this.marked.amount = this.target;
        }
        this.step = (this.step + 1) % 2;
        break;
      case 0x1b: case 0x22: case 0x2e:
        this.lightning();
        break;
      case 0x20: case 0x23: { // colour drifts between two ends
        if (this.step === 0) {
          const t = random(100);
          this.drift = [[165, 255], [90, 75], [100, 0]].map(([a, b]) => Math.trunc(((b - a) * t) / 100) + a);
          this.marked.color = this.marked.color.map((c, i) => c + Math.trunc((this.drift[i] - c) / 2));
        } else {
          this.marked.color = [...this.drift];
        }
        this.step = (this.step + 1) % 2;
        break;
      }
      case 0x21: // a new random strength every four frames
        if (this.step === 0) this.change = (random(1000) - this.marked.amount) >> 2;
        this.marked.amount += this.change;
        this.step = (this.step + 1) % 4;
        break;
    }
  }

  /**
   * The light follows its source; when Aku Aku's light comes on the circle opens (500 a frame) and objects brighten,
   * when it goes out both ease back (100 and 20 a frame).
   */
  private darkTick({ position, on, restores }: DarkSource): void {
    this.dark.light = [...position];
    if (restores !== this.darkRestores) {
      this.darkRestores = restores;
      Object.assign(this.darkPlain, { now: 0xfff, target: 0xfff, step: 0 });
      Object.assign(this.darkDivisor, { now: 2000, target: 2000, step: 0 });
      this.darkWas = 0;
    }
    if (!on) {
      if (this.darkWas) {
        Object.assign(this.darkPlain, { target: 0xfff, step: 100 });
        Object.assign(this.darkDivisor, { target: 2000, step: 20 });
      }
    } else if (on !== this.darkWas) {
      Object.assign(this.darkPlain, { target: -8000, step: -500 });
      Object.assign(this.darkDivisor, { target: 75, step: -75 });
    }
    slide(this.darkPlain);
    slide(this.darkDivisor);
    this.dark.plain = this.darkPlain.now;
    this.dark.divisor = this.darkDivisor.now;
    this.darkWas = on;
  }

  private lightning(): void {
    const amount = this.flash?.[this.step++];
    if (amount === undefined) this.flash = null;
    this.plain.amount = this.marked.amount = amount ?? 0;
    if (this.flash || random(1000) > 24) return;
    const pick = this.level === 0x1b ? random(6) : [5, 4, random(4)][random(3)];
    this.flash = this.tables?.lightning[pick] ?? null;
    this.step = 0;
    this.thunder();
  }

  /**
   * A new flash claps thunder, at most twice in 0x1800 ticks (about 6 s): one of lt1rA, lt2rA, lt3rA at a random low
   * pitch (the samples are stored fast), after 1-15 frames, at 20-39 % volume, mostly with up to 49 % more.
   */
  private thunder(): void {
    if (this.clock - this.claps[1] <= 0x1800) return;
    this.claps = [this.clock, this.claps[0]];
    const name = `lt${1 + random(3)}rA`;
    const pitch = (random(0x4cc) + 0xd99) >> 3;
    const delay = random(15) + 1;
    let volume = random(20) + 20;
    if (random(100) > 20) volume += random(50);
    this.onThunder?.({ name, pitch, delay, volume: Math.trunc((volume * 0x3fff) / 100) });
  }
}
