// Turns WGEO entries into one GPU vertex buffer, with every texture lookup resolved per polygon.
import type { World } from "./wgeo.ts";

/** Bytes per vertex: f32 x3 position, u8 x4 colour, s16 x2 UV, u16 x4 texture (see TEXTURE fields below). */
export const STRIDE = 28;

/** Semi-transparency groups, in PS1 order: 0 = half and half, 1 = add, 2 = subtract, 3 = opaque. */
export interface Mesh {
  data: ArrayBuffer;
  /** [first vertex, vertex count] for each group. */
  groups: [number, number][];
  /** Polygons whose vertex, material, texture page or UV template could not be found. */
  problems: number;
}

const EXE_BASE = 0x8000f800;
const UV_TABLE = 0x80051774 - EXE_BASE;

/** g_uvTemplates from the game executable: 8 bytes per template = four (u, v) corners. */
export function uvTemplates(exe: Uint8Array): Uint8Array {
  if (exe.length < UV_TABLE + 0x2000) throw new Error("the executable is too short");
  return exe.subarray(UV_TABLE, UV_TABLE + 0x2000);
}

export function buildMesh(worlds: World[], layers: Map<number, number>, templates: Uint8Array | null): Mesh {
  const buckets: { world: World; poly: number }[][] = [[], [], [], []];
  let problems = 0;
  for (const world of worlds) {
    const vertCount = world.positions.length / 3;
    world.polys.forEach((p, poly) => {
      if (Math.max(...p.verts) >= vertCount || p.material >= world.materials.length) problems++;
      else buckets[(world.materials[p.material] >>> 29) & 3].push({ world, poly });
    });
  }

  const total = buckets.reduce((n, b) => n + b.length * 3, 0);
  const data = new ArrayBuffer(total * STRIDE);
  const out = new DataView(data);
  const groups: [number, number][] = [];
  let v = 0;
  for (const bucket of buckets) {
    groups.push([v, bucket.length * 3]);
    for (const { world, poly } of bucket) {
      const p = world.polys[poly];
      const w0 = world.materials[p.material];
      const ti = world.materials[p.material + 1] ?? 0;
      const mode = (ti >>> 20) & 3;
      const layer = layers.get(world.texturePages[p.page]);
      const template = (ti >>> 22) * 8;
      const wantsTexture = w0 >>> 31 === 1 && templates !== null;
      const textured = wantsTexture && layer !== undefined && template + 8 <= templates.length;
      if (wantsTexture && !textured) problems++;
      p.verts.forEach((k, corner) => {
        const o = v++ * STRIDE;
        for (let a = 0; a < 3; a++) {
          out.setFloat32(o + 4 * a, world.positions[3 * k + a] + (world.sky ? 0 : world.origin[a]), true);
          out.setUint8(o + 12 + a, world.colors[3 * k + a]);
        }
        if (!textured) return; // TEXTURE.x stays 0 = no texture
        out.setInt16(o + 16, templates[template + 2 * corner] + ((((ti >>> 13) & 0x1f) << 3) >> mode), true);
        out.setInt16(o + 18, templates[template + 2 * corner + 1] + (ti & 0x1f) * 4, true);
        out.setUint16(o + 20, layer + 1, true);
        out.setUint16(o + 22, mode | (((ti >>> 18) & 3) << 2), true); // colour mode, page column
        out.setUint16(o + 24, ((w0 >>> 24) & 0xf) * 16, true); // palette x, in halfwords
        out.setUint16(o + 26, (ti >>> 6) & 0x7f, true); // palette row
      });
    }
  }
  return { data, groups, problems };
}
