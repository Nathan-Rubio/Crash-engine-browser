// Level objects: every entity of every zone, placed where it spawns, in the pose its script starts with.
import { readAnimation, startAnimation, type Animation } from "./gool.ts";
import { modelWorld } from "./model.ts";
import { NULL_EID, type Nsf } from "./nsf.ts";
import type { World } from "./wgeo.ts";
import type { Zone } from "./zones.ts";

export interface Sprite {
  position: number[];
  tpag: number;
  /** [RGB + flags, texture info, x0, y0, x1, y1] per quad, in world units around the position. */
  quads: number[][];
}

export interface LevelObjects {
  models: World[];
  sprites: Sprite[];
  /** Counts for the status line. */
  placed: number;
  missing: number;
}

const SPRITE_HALF_SIZE = 200; // sprite_draw: 200 << scale shift, shift 0 at normal scale

export function levelObjects(nsf: Nsf, zones: Zone[], goolMap: number[]): LevelObjects {
  const models: World[] = [];
  const sprites: Sprite[] = [];
  let missing = 0;
  const looks = new Map<string, Animation | null>();
  for (const zone of zones) {
    for (const entity of zone.entities) {
      const gool = nsf.entries.get(goolMap[entity.type] ?? NULL_EID);
      if (!gool || gool.type !== 11) {
        missing++;
        continue;
      }
      const key = `${gool.eid},${entity.subtype}`;
      const start = startAnimation(gool.items, entity.subtype);
      if (!looks.has(key)) looks.set(key, readAnimation(gool.items, start.offset));
      const look = looks.get(key);
      const frame = start.frame;
      if (look?.kind === "model") {
        const svtx = nsf.entries.get(look.entry);
        const item = svtx?.items[Math.min(frame, svtx.items.length - 1)];
        const world = svtx && item && (svtx.type === 1 || svtx.type === 20)
          ? modelWorld(nsf.entries, item, svtx.type === 20, entity.position)
          : null;
        if (world) models.push(world);
        else missing++;
      } else if (look?.kind === "sprite") {
        const [material, info] = look.frames[Math.min(frame, look.frames.length - 1)];
        const h = SPRITE_HALF_SIZE;
        sprites.push({ position: entity.position, tpag: look.tpag, quads: [[material, info, -h, h, h, -h]] });
      } else if (look?.kind === "multi") {
        const pieces = look.frames[Math.min(frame, look.frames.length - 1)];
        sprites.push({
          position: entity.position,
          tpag: look.tpag,
          quads: pieces.map(({ material, info, rect }) => [material, info, rect[0], -rect[1], rect[2], -rect[3]]),
        });
      } else {
        missing++;
      }
    }
  }
  return { models, sprites, placed: models.length + sprites.length, missing };
}

/** Sprites as flat quads facing along the camera's right and up axes; rebuilt whenever the camera turns. */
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
