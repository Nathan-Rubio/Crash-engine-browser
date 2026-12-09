// A flat memory for the GOOL interpreter. Game scripts store and follow raw pointers (object links, animation
// records, code addresses), so entries and objects live at PS1-style addresses (0x80000000 and up) like in the game.
import { NULL_EID, type Nsf } from "./nsf.ts";

export const BASE = 0x80000000 | 0;
const SIZE = 16 << 20;

export class Ram {
  private readonly i32 = new Int32Array(SIZE / 4);
  private readonly u8 = new Uint8Array(this.i32.buffer);
  private readonly dv = new DataView(this.i32.buffer);
  private top = 0x1000;
  /** RAM address of every entry copied in so far, by EID. */
  private readonly entries = new Map<number, number>();
  private readonly nsf: Nsf;

  constructor(nsf: Nsf) {
    this.nsf = nsf;
  }

  /** Zero-filled block of `bytes`, word aligned. */
  alloc(bytes: number): number {
    const at = this.top;
    this.top = (this.top + bytes + 3) & ~3;
    if (this.top > SIZE) throw new Error("GOOL memory is full");
    return (BASE + at) | 0;
  }

  /** Offset into the buffer, or -1 for null, unmapped or misaligned addresses (reads give 0, writes are dropped). */
  private at(a: number, size: number): number {
    const o = a & 0x7fffffff;
    return a < 0 && o + size <= SIZE && (o & (size - 1)) === 0 ? o : -1;
  }

  r32(a: number): number {
    const o = this.at(a, 4);
    return o < 0 ? 0 : this.i32[o >> 2];
  }
  w32(a: number, v: number): void {
    const o = this.at(a, 4);
    if (o >= 0) this.i32[o >> 2] = v;
  }
  u16(a: number): number {
    const o = this.at(a, 2);
    return o < 0 ? 0 : this.dv.getUint16(o, true);
  }
  s16(a: number): number {
    const o = this.at(a, 2);
    return o < 0 ? 0 : this.dv.getInt16(o, true);
  }
  w16(a: number, v: number): void {
    const o = this.at(a, 2);
    if (o >= 0) this.dv.setInt16(o, v, true);
  }
  u8at(a: number): number {
    const o = this.at(a, 1);
    return o < 0 ? 0 : this.u8[o];
  }
  w8(a: number, v: number): void {
    const o = this.at(a, 1);
    if (o >= 0) this.u8[o] = v;
  }

  /**
   * Copies an entry in with the layout the game uses once an entry is loaded: magic, EID, type, item count, then a
   * pointer to each item (+0x10, +0x14, ...). Texture pages get a header only. Returns 0 for unknown EIDs.
   */
  entry(eid: number): number {
    const known = this.entries.get(eid);
    if (known !== undefined) return known;
    const e = this.nsf.entries.get(eid);
    const items = e?.items ?? [];
    if (!e && !this.nsf.textures.has(eid)) return 0;
    let size = 0x14 + 4 * items.length;
    for (const item of items) size += (item.length + 3) & ~3;
    const a = this.alloc(size);
    this.w32(a, 0x0100ffff);
    this.w32(a + 4, eid);
    this.w32(a + 8, e ? e.type : 5);
    this.w32(a + 12, items.length);
    let data = a + 0x14 + 4 * items.length;
    items.forEach((item, i) => {
      this.w32(a + 0x10 + 4 * i, data);
      this.u8.set(item, data & 0x7fffffff);
      data += (item.length + 3) & ~3;
    });
    this.entries.set(eid, a);
    return a;
  }

  /** entry_ref_resolve_word: a word holding an EID is replaced by the entry's address, which is returned. */
  resolve(wordAddress: number): number {
    const w = this.r32(wordAddress);
    if (w === 0 || w === NULL_EID) return 0;
    if (!(w & 1)) return w; // already a pointer
    const a = this.entry(w >>> 0);
    if (a) this.w32(wordAddress, a);
    return a;
  }

  /** EID behind a word that holds either an EID or a resolved entry pointer. */
  eidAt(wordAddress: number): number {
    const w = this.r32(wordAddress);
    return (w & 1 ? w : this.r32(w + 4)) >>> 0;
  }
}
