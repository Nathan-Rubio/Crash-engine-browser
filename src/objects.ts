// Level objects as the GOOL interpreter runs them: models (one cached mesh per animation frame, placed with a matrix
// each frame), sprites (camera-facing quads rebuilt each frame), and the screen-space objects of the HUD.
import { modelWorld } from "./model.ts";
import type { Nsf } from "./nsf.ts";
import type { Ram } from "./ram.ts";
import { rotation, type Gool, type ObjectView } from "./vm.ts";
import type { World } from "./wgeo.ts";

export interface Sprite {
  position: number[];
  tpag: number;
  /**
   * [RGB + flags, texture info, x0, y0, x1, y1] per quad, in world units around the position, optionally followed by the
   * vertex colours of the (x0, y0), (x1, y0), (x0, y1) and (x1, y1) corners as 12 bytes (128 = the texture as it is).
   */
  quads: number[][];
}

const SPRITE_HALF_SIZE = 200; // sprite_draw: 200 << scale shift

/** Size shift the game derives from the scale (|scale.x| / 0x6A8F, with 0x1000 = 1). */
const sizeShift = (view: ObjectView) => Math.floor((Math.abs(view.scale[0]) * 4096) / 0x6a8f);

/**
 * The x and y factors FUN_8003A144 puts in a sprite's matrix: the object's scale shifted down by the size shift (the
 * quads are shifted up by it). Fruit, for one, is 0.675 x 0.844, so narrower and smaller than the bare 200-unit quad.
 */
const spriteScale = (view: ObjectView, shift: number) =>
  [0, 1].map((a) => Math.trunc(Math.round(view.scale[a] * 4096) / 2 ** shift) / 4096);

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

/**
 * A screen-space model's matrix (FUN_8003A144 with the screen flag): the object's rotation and scale (no size shift on
 * the model path), y times 5/8 like the HUD, placed at (pos.x, pos.y) pixels from the screen centre, y up. The game
 * has no depth row; z is kept only for flatScreenMatrix's sliver of depth.
 */
export function screenModelMatrix(view: ObjectView): Float32Array<ArrayBuffer> {
  const out = modelMatrix(view);
  for (let col = 0; col < 3; col++) out[col * 4 + 1] *= SCREEN_Y;
  out.set([view.position[0], view.position[1], 0, 1], 12);
  return out;
}

/**
 * Sprite quads for the sprite objects in `views` (record kinds 2 and 5): in the record's own units, or with `scaled`
 * (world sprites) times the object's scale as the game's sprite matrix has it.
 */
export function objectSprites(vm: Gool, views: ObjectView[], scaled = false): Sprite[] {
  const ram = vm.ram;
  const out: Sprite[] = [];
  for (const v of views) {
    const frames = Math.max(1, ram.u16(v.record + 2));
    const frame = Math.min(v.frame, frames - 1);
    const shift = sizeShift(v);
    const [fx, fy] = scaled ? spriteScale(v, shift) : [1, 1];
    if (v.kind === 2) {
      const at = v.record + 8 + 8 * frame;
      const h = SPRITE_HALF_SIZE << shift;
      out.push({ position: v.position, tpag: v.eid, quads: [[ram.r32(at), ram.r32(at + 4), -h * fx, h * fy, h * fx, -h * fy]] });
    } else if (v.kind === 5) {
      const pieces = ram.r32(v.record + 8);
      const quads: number[][] = [];
      for (let p = 0; p < pieces && p < 64; p++) {
        const at = v.record + 12 + 16 * (frame * pieces + p);
        // piece rectangle [x0, y0, x1, y1], y up; sprite_draw_piece's first corner is (x0, y1), its third (x0, y0)
        const r = [8, 10, 12, 14].map((o) => ram.s16(at + o) << shift);
        quads.push([ram.r32(at), ram.r32(at + 4), r[0] * fx, r[3] * fy, r[2] * fx, r[1] * fy]);
      }
      out.push({ position: v.position, tpag: v.eid, quads });
    }
  }
  return out;
}

const GLYPH_SIZE = 400; // text_draw_glyphs: glyph quad size unless ~sx / ~sy say otherwise
const SCREEN_Y = 5 / 8; // the screen-space matrix (8003A144) squashes y by 5/8

/**
 * Quads of the screen-space objects (mode 0x200, the HUD), in pixels from the centre of the 512 x 240 screen, y up.
 * The game's matrix for them is the object's scale (shifted down by the size shift, as the quads are shifted up) with
 * y times 5/8, placed at (pos.x, pos.y) on the screen; their rotation is left out (the HUD does not turn).
 */
export function screenSprites(vm: Gool, views: ObjectView[]): Sprite[] {
  const out: Sprite[] = [];
  for (const v of views) {
    if (!v.screen) continue;
    const shift = sizeShift(v);
    const [fx, fy] = spriteScale(v, shift);
    let tpag = v.eid;
    let quads: number[][];
    if (v.kind === 4 && v.text) {
      tpag = vm.ram.eidAt(v.text.font + 4);
      quads = textQuads(vm.ram, v, shift);
    } else {
      quads = objectSprites(vm, [v])[0]?.quads ?? [];
    }
    // Whole pixels as the GTE gives them, in the screen's y-down terms: the translation is (pos.x >> 8, -pos.y >> 8)
    // and each corner's offset is shifted down (floored) before it is added. Tiles laid edge to edge (the castle
    // levels' rain, CasOC: rows 113 pixels apart, 112.5 high) then meet on the same line, with no gap or overlap.
    const [px, py] = [Math.floor(v.position[0]), -Math.floor(-v.position[1])];
    const sx = (x: number) => Math.floor(x * fx);
    const sy = (y: number) => -Math.floor(-y * fy * SCREEN_Y);
    out.push({
      position: [px, py, 0],
      tpag,
      quads: quads.map(([m, info, x0, y0, x1, y1, ...colors]) => [m, info, sx(x0), sy(y0), sx(x1), sy(y1), ...colors]),
    });
  }
  return out;
}

/**
 * Glyph quads of a text object (text_draw 8001E7D8 → text_draw_glyphs 8001E3D4), in its own units: the frame picks a
 * printf string, formatted with the object's stack values. Font record: [u8 3, u8 0, u16 glyphs, TPAG], then 12 bytes
 * per character from the space: [RGB + flags (0 = nothing drawn), texture info, s16 advance, s16 baseline offset];
 * the space's offset is also the line height. Markup: ~n newline, ~pN plural (skips the next character when value N
 * is 1), ~sxNNN~ / ~syNNN~ size of the next glyph, ~c0 / ~c1 colour. Glyph corners (FUN_80018DBC) take the glyph's RGB,
 * times the object's corner colours (>> 8) after ~c1, which is also how a string starts; ~c0 leaves the glyph's own.
 */
function textQuads(ram: Ram, v: ObjectView, shift: number): number[][] {
  const { font, args, colors } = v.text!;
  let tinted = true;
  let p = v.record + 12;
  for (let n = 0, frame = Math.min(v.frame, Math.max(0, ram.u16(v.record + 2) - 1)); n < frame; ) if (!ram.u8at(p++)) n++;
  let format = "";
  for (let c; (c = ram.u8at(p++)); ) format += String.fromCharCode(c);
  const s = trimEnd(printf(format, args));
  const up = (x: number) => x * 2 ** shift;
  const lineHeight = ram.s16(font + 0x12);

  /** Lays the text out from x = start; adds the glyph quads to `out` if given; returns the right edge. */
  const layout = (start: number, out: number[][] | null): number => {
    let [x, y, right, i] = [start, 0, 0, 0];
    const at = (k: number) => (k < s.length ? s.charCodeAt(k) : 0);
    while (at(i)) {
      let [sx, sy] = [GLYPH_SIZE, GLYPH_SIZE];
      let c = at(i);
      let newline = false;
      while (c === 0x7e) {
        const k = at(i + 1);
        if (k === 0x6e || k === 0x25) {
          newline = true;
          break;
        } else if (k === 0x70) {
          i += args[at(i + 2) - 0x30] === 1 ? 4 : 3;
        } else if (k === 0x73) {
          let j = i + 3;
          while (at(j) && at(j) !== 0x7e) j++;
          const n = parseInt(s.slice(i + 3, j), 10) || 0;
          if (at(i + 2) === 0x78) sx = n;
          else sy = n;
          i = j + 1;
        } else if (k === 0x63) {
          tinted = at(i + 2) === 0x31;
          i += 3;
        } else {
          i += 2;
          c = at(i);
          break;
        }
        c = at(i);
      }
      if (newline) {
        // the character after "~n" is skipped too
        y -= up(lineHeight);
        x = start;
        i += 3;
        continue;
      }
      if (!c) break;
      const g = font + 8 + (c - 32) * 12;
      const x1 = x + up(sx);
      const bottom = y + up(ram.s16(g + 10));
      right = Math.max(right, x1);
      const rgb = ram.r32(g);
      if (out && c >= 32 && rgb) {
        const corners = colors.map((k, n) => ((rgb >>> (8 * (n % 3))) & 255) * (tinted ? k : 256) >> 8);
        out.push([rgb, ram.r32(g + 4), x, bottom, x1, bottom - up(sy), ...corners.map((b) => b & 255)]);
      }
      x += up(ram.s16(g + 8));
      i++;
    }
    return right;
  };
  const quads: number[][] = [];
  layout(v.centred ? -Math.trunc(layout(0, null) / 2) : 0, quads);
  return quads;
}

/** text_draw drops trailing spaces, but keeps the first character. */
function trimEnd(s: string): string {
  let end = s.length;
  while (end > 1 && s[end - 1] === " ") end--;
  return s.slice(0, end);
}

/** The game's sprintf for the integer conversions its strings use (%d %i %u %x %X %c, flags - and 0, width). */
export function printf(format: string, args: number[]): string {
  let next = 0;
  return format.replace(/%([-0]*)(\d*)(?:\.\d+)?([diuxXcs%])/g, (_, flags: string, width: string, conv: string) => {
    if (conv === "%") return "%";
    const v = args[next++] ?? 0;
    let t =
      conv === "x" ? (v >>> 0).toString(16) : conv === "X" ? (v >>> 0).toString(16).toUpperCase()
      : conv === "u" ? String(v >>> 0) : conv === "c" ? String.fromCharCode(v & 0xff) : conv === "s" ? "" : String(v | 0);
    const w = Number(width) || 0;
    if (t.length < w) {
      if (flags.includes("-")) t = t.padEnd(w);
      else if (flags.includes("0") && conv !== "c") t = t.startsWith("-") ? "-" + t.slice(1).padStart(w - 1, "0") : t.padStart(w, "0");
      else t = t.padStart(w);
    }
    return t;
  });
}

/** Sprites as flat quads facing along the camera's right and up axes. */
export function spriteWorlds(sprites: Sprite[], right: number[], up: number[]): World[] {
  return sprites.map((s) => {
    const positions: number[] = [];
    const materials: number[] = [];
    const polys: World["polys"] = [];
    const colors: number[] = [];
    s.quads.forEach(([material, info, x0, y0, x1, y1, ...rgb], q) => {
      const first = positions.length / 3;
      for (const [x, y] of [[x0, y0], [x1, y0], [x0, y1], [x1, y1]]) {
        for (let a = 0; a < 3; a++) positions.push(Math.round(right[a] * x + up[a] * y));
      }
      // text glyphs bring their corner colours; sprites take the RGB of their material word, as sprite_draw (8003A76C)
      // puts it in the quad's colour (128 = the texture as it is; the bridge levels' additive mist bands are 90)
      const own = [0, 8, 16].map((s) => (material >>> s) & 255);
      colors.push(...(rgb.length === 12 ? rgb : [...own, ...own, ...own, ...own]));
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
      colors: Uint8Array.from(colors),
      marked: new Uint8Array(count),
      polys,
      texturePages: [s.tpag],
      materials: Uint32Array.from(materials),
    };
  });
}
