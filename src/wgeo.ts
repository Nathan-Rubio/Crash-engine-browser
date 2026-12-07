// World geometry (WGEO, entry type 3). Port of tools/wgeo.py.
import { view } from "./nsf.ts";

export interface World {
  origin: [number, number, number];
  /** Sky domes are drawn around the camera instead of at their origin. */
  sky: boolean;
  /** x, y, z per vertex, relative to the origin. */
  positions: Int16Array;
  /** r, g, b per vertex. */
  colors: Uint8Array;
  /** 1 = the light and water effects apply to this vertex. */
  marked: Uint8Array;
  polys: WorldPoly[];
  texturePages: number[];
  /** Pairs: [RGB + flags, texture info]. */
  materials: Uint32Array;
  /**
   * Object models: x, y, z normal (signed, length about 127) and 1 if lit, per vertex. Lit vertices take the object's
   * lights (NCCT) on top of their colour, which is then the material's; absent or 0 = colour as it is.
   */
  normals?: Int8Array;
  /** Item 3 (the island map's worlds): polygons that animate only once a map node is reached (the level circles). */
  nodeGroups?: { node: number; polys: number[] }[];
}

export interface WorldPoly {
  verts: [number, number, number];
  /** Word index into `materials`. */
  material: number;
  /** Index into `texturePages`. */
  page: number;
  /** UV template corner of each vertex; 0, 1, 2 when absent. */
  corners?: [number, number, number];
  /** Texture animation: frame = ((timer >> speed) + phase) & frameMask. Mask 0 = not animated. */
  phase: number;
  frameMask: number;
  speed: number;
}

export function decodeWgeo(items: Uint8Array[]): World {
  const h = view(items[0]);
  const u32 = (o: number) => h.getUint32(o, true);
  const [polyCount, vertCount, matCount, pageCount, flags] = [u32(0x0c), u32(0x10), u32(0x14), u32(0x18), u32(0x1c)];

  const positions = new Int16Array(vertCount * 3); // storing into Int16Array also sign-extends
  const colors = new Uint8Array(vertCount * 3);
  const marked = new Uint8Array(vertCount);
  const vv = view(items[2]);
  for (let i = 0; i < vertCount; i++) {
    const w0 = vv.getUint32(i * 8, true);
    const w1 = vv.getUint32(i * 8 + 4, true);
    colors.set([w0 & 0xff, (w0 >>> 8) & 0xff, (w0 >>> 16) & 0xff], i * 3);
    marked[i] = w1 & 1;
    positions[i * 3] = w1 & 0xfff8;
    positions[i * 3 + 1] = (w1 >>> 16) & 0xfff8;
    positions[i * 3 + 2] = ((w0 >>> 24) << 3) | (((w1 >>> 1) & 3) << 11) | (((w1 >>> 16) & 7) << 13);
  }

  const polys: WorldPoly[] = [];
  const pv = view(items[1]);
  for (let i = 0; i < polyCount; i++) {
    const w0 = pv.getUint32(i * 8, true);
    const w1 = pv.getUint32(i * 8 + 4, true);
    polys.push({
      verts: [w1 >>> 20, (w1 >>> 8) & 0xfff, w0 >>> 20],
      material: (w0 >>> 8) & 0xfff,
      page: (w0 >>> 5) & 7,
      phase: w0 & 31,
      frameMask: w1 & 0x1e ? (w1 & 0x1e) | 1 : 0,
      speed: (w1 >>> 5) & 7,
    });
  }

  // item 3: u16 count, then entries: 0x8000 | node starts a group, anything else is a polygon index
  const nodeGroups: { node: number; polys: number[] }[] = [];
  if (items.length > 3 && items[3].length >= 2) {
    const g = view(items[3]);
    let group = { node: -1, polys: [] as number[] };
    nodeGroups.push(group);
    for (let i = 0; i < Math.min(g.getUint16(0, true), (items[3].length >> 1) - 1); i++) {
      const x = g.getUint16(2 + 2 * i, true);
      if (x & 0x8000) nodeGroups.push((group = { node: x & 0xfff, polys: [] }));
      else if (x < polyCount) group.polys.push(x);
    }
  }

  return {
    origin: [h.getInt32(0, true), h.getInt32(4, true), h.getInt32(8, true)],
    sky: flags === 1,
    positions,
    colors,
    marked,
    polys,
    texturePages: Array.from({ length: pageCount }, (_, i) => u32(0x20 + 4 * i)),
    materials: Uint32Array.from({ length: matCount }, (_, i) => u32(0x40 + 4 * i)),
    nodeGroups,
  };
}

/**
 * FUN_8001A460 (from world_setup_frame on the island map): each node group's polygons get frame mask 0xF (animating)
 * when the node is reached, else none (frame 0, still). Returns `world` itself when it has no groups.
 */
export function withNodes(world: World, reached: (node: number) => boolean): World {
  if (!world.nodeGroups?.length) return world;
  const polys = world.polys.slice();
  for (const { node, polys: list } of world.nodeGroups) {
    const frameMask = reached(node) ? 0xf : 0;
    for (const i of list) polys[i] = { ...polys[i], frameMask };
  }
  return { ...world, polys };
}
