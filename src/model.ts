// Object models: SVTX / CVTX frames (vertices) + TGEO (polygons and materials). Port of tools/model.py.
import { NULL_EID, view, type Entry } from "./nsf.ts";
import type { World, WorldPoly } from "./wgeo.ts";

/**
 * One animation frame as a World placed at `origin`, ready for buildMesh. SVTX polygons without the 0x8000 flag are
 * lit: their vertices keep the material colour and carry the frame's normals, and the viewer applies the object's
 * lights (model_render 8003460C, NCCT). Normal w: bit 0 lit, bit 1 one-sided (culled when it faces away). Returns null
 * if the frame's TGEO is not in this level.
 */
export function modelWorld(entries: Map<number, Entry>, frame: Uint8Array, cvtx: boolean, origin: number[]): World | null {
  const f = view(frame);
  const vertCount = f.getUint32(0, true);
  const tgeo = entries.get(f.getUint32(4, true));
  if (!tgeo || tgeo.type !== 2 || 0x38 + vertCount * 6 > frame.length) return null;
  const offset = [8, 12, 16].map((o) => f.getInt32(o, true));
  const h = view(tgeo.items[0]);
  const polyCount = h.getUint32(0, true);
  const scale = [4, 8, 12].map((o) => h.getUint32(o, true) / 4096);
  const materialWords = h.getUint32(16, true);

  // materials: word offset -> [RGB + flags, texture info], plus its texture page
  const materials: number[] = [];
  const pages: number[] = [];
  const byOffset = new Map<number, { index: number; rgb: number[]; flags: number }>();
  for (let o = 0; o < materialWords; ) {
    const w0 = h.getUint32(0x14 + 4 * o, true);
    const textured = w0 >>> 31 === 1 && o + 3 <= materialWords;
    let slot = 0;
    if (textured) {
      const tpag = h.getUint32(0x18 + 4 * o, true);
      slot = pages.indexOf(tpag);
      if (slot < 0) slot = pages.push(tpag) - 1;
    }
    byOffset.set(o, { index: materials.length, rgb: [w0 & 0xff, (w0 >>> 8) & 0xff, (w0 >>> 16) & 0xff], flags: w0 >>> 24 });
    materials.push(textured && slot < 8 ? w0 : w0 & 0x7fffffff, textured ? h.getUint32(0x1c + 4 * o, true) : 0);
    (byOffset.get(o) as { slot?: number }).slot = slot;
    o += textured ? 3 : 1;
  }

  // vertices are shared by polygons with different materials, so each polygon gets its own three
  const pv = view(tgeo.items[1]);
  const positions: number[] = [];
  const colors: number[] = [];
  const normals: number[] = [];
  const polys: WorldPoly[] = [];
  for (let p = 0; p < polyCount && p * 8 + 8 <= tgeo.items[1].length; p++) {
    const corners = [0, 2, 4].map((k) => pv.getUint16(p * 8 + k, true) / 6);
    const m = pv.getUint16(p * 8 + 6, true);
    const material = byOffset.get(m & 0x7fff) as { index: number; rgb: number[]; flags: number; slot: number } | undefined;
    if (!material || corners.some((c) => c >= vertCount || !Number.isInteger(c))) continue;
    const first = positions.length / 3;
    // material flag 0x10: drawn from both sides; without it model_render drops the polygon when it faces away (NCLIP)
    const oneSided = material.flags & 0x10 ? 0 : 2;
    for (const c of corners) {
      const o = 0x38 + c * 6;
      for (let a = 0; a < 3; a++) positions.push(Math.round((frame[o + a] + offset[a] - 128) * 4 * scale[a]));
      let color = material.rgb;
      if (cvtx) color = material.rgb.map((v, a) => Math.min(255, (frame[o + 3 + a] * v) / 128));
      colors.push(...color);
      const lit = !cvtx && !(m & 0x8000);
      normals.push(...(lit ? [f.getInt8(o + 3), f.getInt8(o + 4), f.getInt8(o + 5), 1 | oneSided] : [0, 0, 0, oneSided]));
    }
    polys.push({ verts: [first, first + 1, first + 2], material: material.index, page: material.slot, phase: 0, frameMask: 0, speed: 0 });
  }
  return {
    origin: origin.map(Math.round) as [number, number, number],
    sky: false,
    positions: Int16Array.from(positions),
    colors: Uint8Array.from(colors),
    marked: new Uint8Array(positions.length / 3),
    normals: Int8Array.from(normals),
    polys,
    texturePages: pages.length ? pages.slice(0, 8) : [NULL_EID],
    materials: Uint32Array.from(materials),
  };
}
