// NSD reader: the level's index file. Only what the page needs so far.
import { view } from "./nsf.ts";

export interface Banner {
  width: number;
  height: number;
  rgba: Uint8ClampedArray<ArrayBuffer>;
}

export function entryCount(nsd: Uint8Array): number {
  return view(nsd).getUint32(0x404, true);
}

/** EID of the zone the level starts in (word 2 of the level header after the entry table), or null if cut short. */
export function startZone(nsd: Uint8Array): number | null {
  const o = 0x520 + entryCount(nsd) * 8 + 8;
  return o + 4 <= nsd.length ? view(nsd).getUint32(o, true) : null;
}

/** Index of the camera path the level starts on, in the start zone (word 3 of the level header). */
export function startPath(nsd: Uint8Array): number {
  const o = 0x520 + entryCount(nsd) * 8 + 12;
  return o + 4 <= nsd.length ? view(nsd).getUint32(o, true) : 0;
}

/**
 * The game's projection distance H (GTE H register, DAT_800578d0) from the level header word after the GOOL map:
 * 0x5A gives 288 (every gameplay level). Missing or unknown values fall back to 288.
 */
export function projection(nsd: Uint8Array): number {
  const o = 0x520 + entryCount(nsd) * 8 + 0x114;
  return projectionDistance(o + 4 <= nsd.length ? view(nsd).getUint32(o, true) : 0);
}

/** H for a level header +0x114 value (FUN_80017790's table); the title screens change it per screen. */
export function projectionDistance(value: number): number {
  return ({ 0x1e: 960, 0x25: 800, 0x37: 500, 0x3c: 460, 0x5a: 288 } as Record<number, number>)[value] ?? 288;
}

/** The level's GOOL map: object type -> GOOL entry EID (64 slots in the level header). */
export function goolMap(nsd: Uint8Array): number[] {
  const o = 0x520 + entryCount(nsd) * 8 + 0x14;
  if (o + 256 > nsd.length) return [];
  return Array.from({ length: 64 }, (_, i) => view(nsd).getUint32(o + 4 * i, true));
}

/** The picture shown while the level loads: 256-colour palette, then 8-bit pixels. Not every level has one. */
export function loadingBanner(nsd: Uint8Array): Banner | null {
  const dv = view(nsd);
  const flag = dv.getUint32(0x40c, true);
  const width = dv.getUint32(0x410, true);
  const height = dv.getUint32(0x414, true);
  const img = 0x730 + entryCount(nsd) * 8;
  if (!flag || !width || !height || img + 0x200 + width * height > nsd.length) return null;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const c = dv.getUint16(img + 2 * nsd[img + 0x200 + i], true);
    for (let k = 0; k < 3; k++) {
      const v = (c >> (5 * k)) & 31;
      rgba[4 * i + k] = (v << 3) | (v >> 2);
    }
    rgba[4 * i + 3] = 255;
  }
  return { width, height, rgba };
}
