// Per-level light animation. Port of world_atmosphere_update (8002EC68), called once per game frame.
import type { ExeTables } from "./exe.ts";

/** A colour (0-255) that vertices move towards, and how far (0x1000 = all the way). */
export interface Light {
  color: number[];
  amount: number;
}

const random = (n: number) => Math.floor(Math.random() * n);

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
  private readonly level: number;
  private readonly tables: ExeTables | null;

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

  tick(): void {
    const flicker = this.tables?.flicker;
    switch (this.level) {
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

  private lightning(): void {
    const amount = this.flash?.[this.step++];
    if (amount === undefined) this.flash = null;
    this.plain.amount = this.marked.amount = amount ?? 0;
    if (this.flash || random(1000) > 24) return;
    const pick = this.level === 0x1b ? random(6) : [5, 4, random(4)][random(3)];
    this.flash = this.tables?.lightning[pick] ?? null;
    this.step = 0;
  }
}
