// GOOL entries (type 11): only what is needed to know how an object looks when it appears.
import { view } from "./nsf.ts";

export type Animation =
  | { kind: "model"; entry: number; frames: number }
  | { kind: "sprite"; tpag: number; frames: [number, number][] }
  | { kind: "multi"; tpag: number; frames: { material: number; info: number; rect: number[] }[][] };

/**
 * Animation record and frame an object of this subtype starts with: the first `anim` instruction (0x83) or store into
 * self.anim (0x27) reached from its first state, following calls and unconditional branches. Without one the object
 * keeps the default, the record at offset 0. A static guess until the script interpreter exists.
 */
export function startAnimation(items: Uint8Array[], subtype: number): { offset: number; frame: number } {
  const fallback = { offset: 0, frame: 0 };
  if (items.length < 6) return fallback;
  const words = (b: Uint8Array) => Array.from({ length: b.length >> 2 }, (_, i) => view(b).getUint32(4 * i, true));
  const code = words(items[1]);
  const constants = words(items[2]);
  const header = view(items[0]);
  const stateMap = view(items[3]);
  const eventCount = header.getUint32(16, true);
  const mapIndex = 2 * (eventCount + subtype);
  let state = mapIndex + 2 <= items[3].length ? stateMap.getUint16(mapIndex, true) : 0xff;
  if (state === 0xff) state = 0;
  if ((state + 1) * 16 > items[4].length) return fallback;
  const states = view(items[4]);
  const extern = states.getUint16(state * 16 + 8, true);
  const seen = new Set<number>();

  const scan = (pc: number, depth: number): { offset: number; frame: number } | null => {
    for (let n = 0; pc >= 0 && pc < code.length && !seen.has(pc) && n < 300; n++) {
      seen.add(pc);
      const w = code[pc];
      const op = w >>> 24;
      if (op === 0x83) return { offset: (w >>> 5) & 0x7fc, frame: w & 0x7f };
      if (op === 0x27 && (w & 0xfff) === (0xc00 | 42) && !((w >>> 12) & 0x800)) {
        return { offset: constants[(w >>> 12) & 0x3ff], frame: 0 };
      }
      if (op === 0x86 && depth < 4 && (w & 0x3fff) !== 0x3fff) {
        const found = scan(w & 0x3fff, depth + 1);
        if (found) return found;
      }
      if (op === 0x82 || op === 0x88 || op === 0x89) {
        const always = ((w >>> 20) & 3) === 0;
        if (((w >>> 22) & 3) === 0) {
          if (always) {
            pc += 1 + (((w & 0x3ff) << 22) >> 22);
            continue;
          }
        } else if (always) {
          return null; // state change or return
        }
      }
      pc++;
    }
    return null;
  };
  if (!extern) {
    for (const entry of [states.getUint16(state * 16 + 14, true), states.getUint16(state * 16 + 12, true)]) {
      if (entry === 0x3fff) continue;
      const found = scan(entry, 0);
      if (found) return found;
    }
  }
  return fallback;
}

export function readAnimation(items: Uint8Array[], offset: number): Animation | null {
  const data = items[5];
  if (!data || offset < 0 || offset + 8 > data.length) return null;
  const dv = view(data);
  const kind = data[offset];
  const count = dv.getUint16(offset + 2, true);
  const eid = dv.getUint32(offset + 4, true);
  if (kind === 1) return { kind: "model", entry: eid, frames: count };
  if (kind === 2 && offset + 8 + 8 * count <= data.length) {
    const frames = Array.from({ length: count }, (_, i): [number, number] => [
      dv.getUint32(offset + 8 + 8 * i, true),
      dv.getUint32(offset + 12 + 8 * i, true),
    ]);
    return { kind: "sprite", tpag: eid, frames };
  }
  if (kind === 5 && offset + 12 <= data.length) {
    const pieces = dv.getUint32(offset + 8, true);
    if (pieces === 0 || pieces > 64 || offset + 12 + count * pieces * 16 > data.length) return null;
    const frames = Array.from({ length: count }, (_, f) =>
      Array.from({ length: pieces }, (_, p) => {
        const o = offset + 12 + (f * pieces + p) * 16;
        return {
          material: dv.getUint32(o, true),
          info: dv.getUint32(o + 4, true),
          rect: [0, 2, 4, 6].map((k) => dv.getInt16(o + 8 + k, true)),
        };
      }),
    );
    return { kind: "multi", tpag: eid, frames };
  }
  return null;
}
