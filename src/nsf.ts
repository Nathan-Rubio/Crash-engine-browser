// NSF reader: 64 KB chunks (0x1234 plain, 0x1235 compressed) holding entries made of items.

const CHARSET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_!";
const CHUNK = 0x10000;
export const NULL_EID = 0x6396347f;

export const TYPES: Record<number, string> = {
  1: "SVTX", 2: "TGEO", 3: "WGEO", 4: "SLST", 5: "TPAG", 6: "LDAT", 7: "ZDAT", 8: "CPAT", 9: "BINF", 10: "OPAT",
  11: "GOOL", 12: "ADIO", 13: "MIDI", 14: "INST", 15: "IMAG", 16: "LINK", 17: "MDAT", 18: "IPAL", 19: "PBAK",
  20: "CVTX",
};

export interface Entry {
  eid: number;
  type: number;
  /** Type of the chunk it was in: 0 = normal, 3 = sound, 4 = instrument. */
  chunkType: number;
  items: Uint8Array[];
}

export interface Nsf {
  entries: Map<number, Entry>;
  /** Texture pages (TPAG): whole 64 KB chunks, by EID. */
  textures: Map<number, Uint8Array>;
  /** Number of chunks of each chunk type (0 = normal, 1 = texture, 3 = sound, 4 = instrument). */
  chunkTypes: Map<number, number>;
}

export function entryName(eid: number): string {
  if (eid === NULL_EID) return "NONE!";
  return [25, 19, 13, 7, 1].map((s) => CHARSET[(eid >>> s) & 0x3f]).join("");
}

/** The other way (FUN_80012660): a 5-letter name to its EID; bit 0 marks an EID. */
export function entryEid(name: string): number {
  return ([25, 19, 13, 7, 1].reduce((e, s, i) => e | (Math.max(0, CHARSET.indexOf(name[i])) << s), 0) | 1) >>> 0;
}

export function view(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

/** LZ stage for `length` bytes, then skip `skip` bytes and copy the rest of the 64 KB raw. */
function decompressChunk(d: Uint8Array, o: number): { chunk: Uint8Array; used: number } {
  const dv = view(d);
  const length = dv.getUint32(o + 4, true);
  const skip = dv.getUint32(o + 8, true);
  const out = new Uint8Array(CHUNK);
  let pos = 0;
  let i = o + 12;
  while (pos < length) {
    const p = d[i++];
    if (p & 0x80) {
      const s = d[i++];
      const span = (s & 7) === 7 ? 64 : (s & 7) + 3;
      const from = pos - ((s >> 3) | ((p & 0x7f) << 5));
      for (let k = 0; k < span; k++) out[pos + k] = out[from + k]; // may overlap, so byte by byte
      pos += span;
    } else {
      out.set(d.subarray(i, i + p), pos);
      i += p;
      pos += p;
    }
  }
  i += skip;
  const rest = CHUNK - length;
  out.set(d.subarray(i, i + rest), length);
  return { chunk: out, used: i + rest - o };
}

export function* iterChunks(d: Uint8Array): Generator<Uint8Array> {
  const dv = view(d);
  let o = 0;
  while (o + 4 <= d.length) {
    const magic = dv.getUint16(o, true);
    if (magic === 0x1235) {
      const { chunk, used } = decompressChunk(d, o);
      yield chunk;
      o += used;
    } else if (magic === 0x1234) {
      yield d.subarray(o, o + CHUNK);
      o += CHUNK;
    } else {
      o = (o + 0x800) & ~0x7ff; // unknown data: next sector
    }
  }
}

export function loadNsf(d: Uint8Array): Nsf {
  const entries = new Map<number, Entry>();
  const textures = new Map<number, Uint8Array>();
  const chunkTypes = new Map<number, number>();
  for (const c of iterChunks(d)) {
    const dv = view(c);
    const ctype = dv.getUint16(2, true);
    chunkTypes.set(ctype, (chunkTypes.get(ctype) ?? 0) + 1);
    if (ctype === 1) {
      const eid = dv.getUint32(4, true);
      if (!textures.has(eid)) textures.set(eid, c);
      continue;
    }
    if (ctype !== 0 && ctype !== 3 && ctype !== 4) continue;
    const count = dv.getUint32(8, true);
    for (let n = 0; n < count; n++) {
      const e = c.subarray(dv.getUint32(16 + 4 * n, true), dv.getUint32(20 + 4 * n, true));
      if (e.length < 16) continue;
      const ev = view(e);
      const eid = ev.getUint32(4, true);
      if (ev.getUint32(0, true) !== 0x0100ffff || entries.has(eid)) continue;
      const itemCount = ev.getUint32(12, true);
      const items: Uint8Array[] = [];
      for (let j = 0; j < itemCount; j++) {
        items.push(e.subarray(ev.getUint32(16 + 4 * j, true), ev.getUint32(20 + 4 * j, true)));
      }
      entries.set(eid, { eid, type: ev.getUint32(8, true), chunkType: ctype, items });
    }
  }
  return { entries, textures, chunkTypes };
}
