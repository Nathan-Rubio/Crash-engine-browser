// Zones (ZDAT, entry type 7). Only what the viewer needs so far: the world list and the camera paths.
import { view } from "./nsf.ts";

export interface CameraPoint {
  position: [number, number, number];
  /** Pitch, yaw, roll; 4096 = a full turn. */
  angles: [number, number, number];
}

export interface Zone {
  worlds: number[];
  paths: CameraPoint[][];
  /** Background colour (r, g, b, 0-255) where nothing is drawn. */
  skyColor: [number, number, number];
}

export function decodeZone(items: Uint8Array[]): Zone {
  const h = view(items[0]);
  const box = view(items[1]);
  const origin = [0, 4, 8].map((o) => box.getInt32(o, true));
  const firstPath = h.getUint32(0x204, true);
  const pathCount = h.getUint32(0x208, true);
  const paths = items.slice(firstPath, firstPath + pathCount).map((item) => {
    const p = view(item);
    const s16 = (o: number) => p.getInt16(o, true);
    return Array.from({ length: p.getUint16(0x1e, true) }, (_, i): CameraPoint => {
      const o = 0x32 + 12 * i;
      return {
        position: [origin[0] + s16(o), origin[1] + s16(o + 2), origin[2] + s16(o + 4)],
        angles: [s16(o + 6), s16(o + 8), s16(o + 10)],
      };
    });
  });
  const worlds = Array.from({ length: h.getUint32(0, true) }, (_, i) => h.getUint32(4 + 0x40 * i, true));
  return { worlds, paths, skyColor: [h.getUint8(0x310), h.getUint8(0x311), h.getUint8(0x312)] };
}
