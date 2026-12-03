// Level objects as the GOOL interpreter runs them: models (one cached mesh per animation frame, placed with a matrix
// each frame) and sprites (camera-facing quads rebuilt each frame).
import { modelWorld } from "./model.ts";
import type { Nsf } from "./nsf.ts";
import { rotation, type Gool, type ObjectView } from "./vm.ts";
import type { World } from "./wgeo.ts";

export interface Sprite {
  position: number[];
  tpag: number;
  /** [RGB + flags, texture info, x0, y0, x1, y1] per quad, in world units around the position. */
  quads: number[][];
}

const SPRITE_HALF_SIZE = 200; // sprite_draw: 200 << scale shift

/** Size shift the game derives from the scale (|scale.x| / 0x6A8F, with 0x1000 = 1). */
const sizeShift = (view: ObjectView) => Math.floor((Math.abs(view.scale[0]) * 4096) / 0x6a8f);

/** One frame of an SVTX/CVTX model in its own coordinates, or null if its data is not in this level. */
export function modelFrame(nsf: Nsf, eid: number, frame: number): World | null {
  const e = nsf.entries.get(eid);
  if (!e || (e.type !== 1 && e.type !== 20) || !e.items.length) return null;
  return modelWorld(nsf.entries, e.items[Math.min(frame, e.items.length - 1)], e.type === 20, [0, 0, 0]);
}

/** Column-major 4x4 matrix placing a model: position, the game's object rotation, then scale. */
export function modelMatrix(view: ObjectView): Float32Array<ArrayBuffer> {
  const turn = (a: number) => (a / 4096) * 2 * Math.PI;
  const m = rotation(view.rotation, (a) => Math.sin(turn(a)), (a) => Math.cos(turn(a)));
  const out = new Float32Array(16);
  for (let col = 0; col < 3; col++) {
    for (let row = 0; row < 3; row++) out[col * 4 + row] = m[row][col] * view.scale[col];
  }
  out.set([...view.position, 1], 12);
  return out;
}

/** Sprite quads for the sprite objects in `views` (record kinds 2 and 5). */
export function objectSprites(vm: Gool, views: ObjectView[]): Sprite[] {
  const ram = vm.ram;
  const out: Sprite[] = [];
  for (const v of views) {
    const frames = Math.max(1, ram.u16(v.record + 2));
    const frame = Math.min(v.frame, frames - 1);
    const shift = sizeShift(v);
    if (v.kind === 2) {
      const at = v.record + 8 + 8 * frame;
      const h = SPRITE_HALF_SIZE << shift;
      out.push({ position: v.position, tpag: v.eid, quads: [[ram.r32(at), ram.r32(at + 4), -h, h, h, -h]] });
    } else if (v.kind === 5) {
      const pieces = ram.r32(v.record + 8);
      const quads: number[][] = [];
      for (let p = 0; p < pieces && p < 64; p++) {
        const at = v.record + 12 + 16 * (frame * pieces + p);
        const r = [8, 10, 12, 14].map((o) => ram.s16(at + o) << shift);
        quads.push([ram.r32(at), ram.r32(at + 4), r[0], -r[1], r[2], -r[3]]);
      }
      out.push({ position: v.position, tpag: v.eid, quads });
    }
  }
  return out;
}

/** Sprites as flat quads facing along the camera's right and up axes. */
export function spriteWorlds(sprites: Sprite[], right: number[], up: number[]): World[] {
  return sprites.map((s) => {
    const positions: number[] = [];
    const materials: number[] = [];
    const polys: World["polys"] = [];
    s.quads.forEach(([material, info, x0, y0, x1, y1], q) => {
      const first = positions.length / 3;
      for (const [x, y] of [[x0, y0], [x1, y0], [x0, y1], [x1, y1]]) {
        for (let a = 0; a < 3; a++) positions.push(Math.round(right[a] * x + up[a] * y));
      }
      materials.push(material | 0x80000000, info);
      const base = { material: 2 * q, page: 0, phase: 0, frameMask: 0, speed: 0 };
      polys.push({ ...base, verts: [first, first + 1, first + 2], corners: [0, 1, 2] });
      polys.push({ ...base, verts: [first + 1, first + 3, first + 2], corners: [1, 3, 2] });
    });
    const count = positions.length / 3;
    return {
      origin: s.position.map(Math.round) as [number, number, number],
      sky: false,
      positions: Int16Array.from(positions),
      colors: new Uint8Array(count * 3).fill(128),
      marked: new Uint8Array(count),
      polys,
      texturePages: [s.tpag],
      materials: Uint32Array.from(materials),
    };
  });
}
