// Tables read from the game executable (SCUS_949.00) the user selects.
import { view } from "./nsf.ts";

const BASE = 0x8000f800;

export interface ExeTables {
  /** g_uvTemplates: 1024 templates of four (u, v) corners. */
  uvTemplates: Uint8Array;
  /** Torch flicker strengths, one per frame. */
  flicker: number[];
  /** Lightning strengths, one list per kind of flash. */
  lightning: number[][];
  /** Quarter-wave sine (1025 entries, 4096 = 1.0) and arctangent (1025 entries, 4096 = a full turn). */
  sin: Int16Array;
  atan: Int16Array;
  /** Wall map footprint (32 rows of 32 bits) and nearest-free-cell search order (152 pairs), used by collision. */
  wallDisc: Uint32Array;
  wallSearch: Int8Array;
}

const table = (dv: DataView, address: number) =>
  Int16Array.from({ length: 1025 }, (_, i) => dv.getInt16(address - BASE + 2 * i, true));

export function readExe(exe: Uint8Array): ExeTables {
  const dv = view(exe);
  const list = (address: number): number[] => {
    const out: number[] = [];
    for (let o = address - BASE; dv.getInt32(o, true) !== -1; o += 4) out.push(dv.getInt32(o, true));
    return out;
  };
  const templates = 0x80051774 - BASE;
  return {
    uvTemplates: exe.subarray(templates, templates + 0x2000),
    flicker: list(0x80052d74),
    lightning: Array.from({ length: 6 }, (_, i) => list(dv.getUint32(0x80053054 - BASE + 4 * i, true))),
    sin: table(dv, 0x8005306c),
    atan: table(dv, 0x80054d1c),
    wallDisc: Uint32Array.from({ length: 32 }, (_, i) => dv.getUint32(0x80052cf4 - BASE + 4 * i, true)),
    wallSearch: Int8Array.from(exe.subarray(0x80052a34 - BASE, 0x80052a34 - BASE + 2 * 152)),
  };
}
