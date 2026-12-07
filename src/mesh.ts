// Turns WGEO entries into one GPU vertex buffer. The vertex shader looks up the texture info word, so that
// animated materials only need the game timer.
import type { World } from "./wgeo.ts";

/** Bytes per vertex: f32 x3 position, u8 x4 colour, u32 material index, u32 bits (see below), s8 x4 normal + lit. */
export const STRIDE = 28;

export interface Mesh {
  data: ArrayBuffer;
  /** [first vertex, vertex count] per semi-transparency group: 0 = half and half, 1 = add, 2 = subtract, 3 = opaque. */
  groups: [number, number][];
  /** Material words of every world in the mesh, one after the other. */
  materials: Uint32Array;
  /** Polygons whose vertex, material or texture page could not be found. */
  problems: number;
}

export function buildMesh(worlds: World[], layers: Map<number, number>, withTextures: boolean): Mesh {
  const buckets: { world: World; poly: number; base: number }[][] = [[], [], [], []];
  const materials = new Uint32Array(worlds.reduce((n, w) => n + w.materials.length, 0));
  let problems = 0;
  let base = 0;
  for (const world of worlds) {
    materials.set(world.materials, base);
    const vertCount = world.positions.length / 3;
    world.polys.forEach((p, poly) => {
      const w0 = world.materials[p.material];
      const lastWord = p.material + (w0 >>> 31 ? 1 + p.frameMask : 0);
      if (Math.max(...p.verts) >= vertCount || lastWord >= world.materials.length) problems++;
      // the game draws untextured polygons as opaque, whatever their blend bits say
      else buckets[w0 >>> 31 ? (w0 >>> 29) & 3 : 3].push({ world, poly, base });
    });
    base += world.materials.length;
  }

  const data = new ArrayBuffer(buckets.reduce((n, b) => n + b.length * 3, 0) * STRIDE);
  const out = new DataView(data);
  const groups: [number, number][] = [];
  let v = 0;
  for (const bucket of buckets) {
    groups.push([v, bucket.length * 3]);
    for (const { world, poly, base: first } of bucket) {
      const p = world.polys[poly];
      const w0 = world.materials[p.material];
      const layer = layers.get(world.texturePages[p.page]);
      const wantsTexture = withTextures && w0 >>> 31 === 1;
      if (wantsTexture && layer === undefined) problems++;
      p.verts.forEach((k, corner) => {
        const o = v++ * STRIDE;
        const [x, y, z] = world.positions.subarray(3 * k, 3 * k + 3);
        const origin = world.sky ? [0, 0, 0] : world.origin;
        [x, y, z].forEach((value, a) => {
          out.setFloat32(o + 4 * a, value + origin[a], true);
          out.setUint8(o + 12 + a, world.colors[3 * k + a]);
        });
        out.setUint32(o + 16, first + p.material + 1, true);
        if (world.normals) for (let a = 0; a < 4; a++) out.setInt8(o + 24 + a, world.normals[4 * k + a]);
        const bits =
          (wantsTexture && layer !== undefined ? layer + 1 : 0) | // 0-7: texture page + 1, 0 = untextured
          (((w0 >>> 24) & 15) << 8) | // 8-11: palette x / 16
          (p.phase << 12) | // 12-16
          (p.frameMask << 17) | // 17-21
          (p.speed << 22) | // 22-24
          ((p.corners?.[corner] ?? corner) << 25) | // 25-26
          (world.marked[k] << 27) | // 27
          ((((x >> 3) + (y >> 3)) & 15) << 28); // 28-31: wobble table index
        out.setUint32(o + 20, bits >>> 0, true);
      });
    }
  }
  return { data, groups, materials, problems };
}
