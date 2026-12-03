// World collision: a port of the game's zone octree code (move_with_collision 8002BE8C and the routines under it,
// plus the two queries GOOL opcode 0x8E makes). Coordinates are engine units (world units x 256), like object
// positions. Solid objects (crates to stand on, walls made of objects) are not handled yet.
import type { Ram } from "./ram.ts";

const NONE = -999999999; // the game's "nothing found"
const ITEM0 = 0x10, ITEM1 = 0x14;
const BOX = 0x08, ZONE = 0x28, POS = 0x80, VEL = 0xa4, FLAGS = 0xc8, STATE_MASK = 0xd0, COLLIDER = 0x78, ENTRY = 0x20;
const EFFECT = 0x128, FRAME_LANDED = 0x130, LANDING_VEL = 0x134, LAST_EVENT = 0x13c;

const HALF_WIDTH = 0x9600; // the object box used to look for collision data
const HEIGHT = 0x29900; // object height for floors, walls and ceilings
const FEET = 0x3200; // ground and solid cells are walls from this far above the feet
const CELL = 0x800; // wall map resolution: 32 x 32 cells around the object

/** Tables from SCUS_949.00: the object's footprint stamped into the wall map, and the nearest-free-cell search order. */
export interface WallTables {
  /** 32 rows of 32 bits (0x80052CF4): a disc 32 cells wide; bit 31 = column 0. */
  disc: Uint32Array;
  /** 152 (a, b) pairs, 0 <= b <= a <= 16 (0x80052A34), roughly by distance. */
  search: Int8Array;
}

/** Stand-ins for when the executable is not given: the same disc, and offsets sorted by distance (close to the game's order). */
export function computedWallTables(): WallTables {
  // half widths of the top 16 rows; the bottom half mirrors them
  const half = [4, 6, 8, 9, 10, 11, 12, 13, 14, 14, 15, 15, 16, 16, 16, 16];
  const disc = Uint32Array.from({ length: 32 }, (_, row) => {
    const w = half[row < 16 ? row : 31 - row];
    return w === 16 ? 0xffffffff : ((0xffffffff >>> (32 - 2 * w)) << (16 - w)) >>> 0;
  });
  const pairs: number[][] = [];
  for (let a = 1; a <= 16; a++) for (let b = 0; b <= a; b++) pairs.push([a, b]);
  pairs.sort((p, q) => p[0] ** 2 + p[1] ** 2 - (q[0] ** 2 + q[1] ** 2) || q[0] - p[0]);
  return { disc, search: Int8Array.from(pairs.flat()) };
}

/** A cached collision leaf: its value (child & 0x3FFE) and box. */
interface Leaf {
  v: number;
  x0: number; y0: number; z0: number;
  x1: number; y1: number; z1: number;
}

/** What collision needs from the interpreter. */
export interface CollisionHost {
  level: number;
  frameCount: number;
  currentZone: number;
  sendEvent(target: number, event: number, arg: number): void;
}

const cls = (v: number) => (v & 0xe) >> 1;
const code = (v: number) => (v & 0x3f0) >> 4;
const imul = Math.imul;
/** C integer division (truncates toward zero, 32-bit operands). */
const idiv = (a: number, b: number) => (b === 0 ? 0 : Math.trunc((a | 0) / (b | 0)) | 0);

export class Collision {
  private readonly ram: Ram;
  private readonly tables: WallTables;
  private readonly host: CollisionHost;
  // g_collisionCache: leaves of the zones around the last query, reused while queries stay inside its box
  private leaves: Leaf[] = [];
  private readonly cacheBox = [0, 0, 0, 0, 0, 0];
  private cacheZone = 0;
  private cached = false;
  private readonly wallMap = new Uint32Array(32);
  private readonly visited = new Uint32Array(128);
  private stepHeight = 0xf424;
  // move_with_collision remembers a move that did not get anywhere, and drops its sideways part when it repeats
  private stuck = false;
  private readonly stuckMove = [0, 0, 0];

  constructor(ram: Ram, tables: WallTables, host: CollisionHost) {
    this.ram = ram;
    this.tables = tables;
    this.host = host;
  }

  // ----------------------------------------------------------------------------------------------- zones

  private header(zone: number): number {
    return this.ram.r32(zone + ITEM0);
  }

  private neighbours(zone: number): number[] {
    const h = this.header(zone);
    const out: number[] = [];
    const n = this.ram.r32(h + 0x210);
    for (let i = 0; i < n && i < 8; i++) {
      const z = this.ram.resolve(h + 0x214 + 4 * i);
      if (z) out.push(z);
    }
    return out;
  }

  /** Zone box (origin, size) in engine units. */
  private zoneBox(zone: number): number[] {
    const c = this.ram.r32(zone + ITEM1);
    return [0, 4, 8, 12, 16, 20].map((o) => this.ram.r32(c + o) << 8);
  }

  private inZone(zone: number, p: number[]): boolean {
    const b = this.zoneBox(zone);
    return [0, 1, 2].every((a) => b[a] <= p[a] && p[a] < b[a] + b[a + 3]);
  }

  /**
   * FUN_80026DD4: the neighbour of `zone` (last first) that contains p, else one of the current zone's, else 0. The
   * game always starts from the current zone; here every entity is alive, so objects start from their own zone.
   */
  zoneAt(zone: number, p: number[]): number {
    for (const list of [zone, this.host.currentZone]) {
      if (!list) continue;
      const n = this.neighbours(list);
      for (let i = n.length - 1; i >= 0; i--) if (this.inZone(n[i], p)) return n[i];
    }
    return 0;
  }

  private zoneOf(obj: number): number {
    return this.ram.r32(obj + ZONE) || this.host.currentZone;
  }

  private zoneFlags(zone: number): number {
    return zone ? this.ram.r32(this.header(zone) + 0x2fc) : 0;
  }

  // ---------------------------------------------------------------------------------------------- octree

  /** octree_collect_leaves for every neighbour zone overlapping the box (collision_cache_refill, 800294B0). */
  private refill(p: number[], zone: number): void {
    const box = this.cacheBox;
    box[0] = p[0] - 0x12c00; box[1] = p[1] - 0x10b80; box[2] = p[2] - 0x12c00;
    box[3] = p[0] + 0x12c00; box[4] = p[1] + 0x3a480; box[5] = p[2] + 0x12c00;
    this.leaves = [];
    this.cached = true;
    this.cacheZone = zone;
    for (const z of this.neighbours(zone)) {
      const b = this.zoneBox(z);
      if (b[0] < box[3] && b[1] < box[4] && b[2] < box[5] && box[0] <= b[0] + b[3] && box[1] <= b[1] + b[4] && box[2] <= b[2] + b[5]) {
        const c = this.ram.r32(z + ITEM1);
        this.collect(c, this.ram.u16(c + 0x1c), 0, b);
      }
    }
  }

  private collect(c: number, child: number, depth: number, b: number[]): void {
    const box = this.cacheBox;
    if (!(b[0] <= box[3] && b[1] <= box[4] && b[2] <= box[5] && box[0] <= b[0] + b[3] && box[1] <= b[1] + b[4] && box[2] <= b[2] + b[5])) return;
    if (child === 0) return;
    if (child & 1) {
      if (this.leaves.length < 0x1000) {
        this.leaves.push({ v: child & 0x3ffe, x0: b[0], y0: b[1], z0: b[2], x1: b[0] + b[3], y1: b[1] + b[4], z1: b[2] + b[5] });
      }
      return;
    }
    const node = c + child;
    this.children(c, depth, b, (i, cb) => this.collect(c, this.ram.u16(node + 2 * i), depth + 1, cb));
  }

  /** Calls fn(child index, child box) for each child of a node: x is the most significant axis, then y, then z. */
  private children(c: number, depth: number, b: number[], fn: (i: number, box: number[]) => boolean | void): void {
    const split = [0x1e, 0x20, 0x22].map((o) => depth < this.ram.s16(c + o));
    const half = [0, 1, 2].map((a) => (split[a] ? idiv(b[a + 3], 2) : b[a + 3]));
    let i = 0;
    for (let x = 0; x < (split[0] ? 2 : 1); x++) {
      for (let y = 0; y < (split[1] ? 2 : 1); y++) {
        for (let z = 0; z < (split[2] ? 2 : 1); z++) {
          const cb = [b[0] + x * half[0], b[1] + y * half[1], b[2] + z * half[2], half[0], half[1], half[2]];
          if (fn(i++, cb)) return;
        }
      }
    }
  }

  /** Makes sure the cache covers the object box at p (collision_floor_step's test). */
  private ensure(p: number[], zone: number): void {
    const box = this.cacheBox;
    const inside =
      this.cached && this.cacheZone === zone &&
      box[0] <= p[0] - HALF_WIDTH && box[1] <= p[1] && box[2] <= p[2] - HALF_WIDTH &&
      p[0] + HALF_WIDTH < box[3] && p[1] + HEIGHT < box[4] && p[2] + HALF_WIDTH < box[5];
    if (!inside) this.refill(p, zone);
  }

  private static overlaps(l: Leaf, q: number[]): boolean {
    return l.x0 <= q[3] && l.y0 <= q[4] && l.z0 <= q[5] && q[0] <= l.x1 && q[1] <= l.y1 && q[2] <= l.z1;
  }

  // ------------------------------------------------------------------------------------------ the 3 steps

  /** The cell callback (8002C3B8): trigger codes and pits become events. Returns 1 when the cell is not a floor. */
  private cellEvent(obj: number, v: number): number {
    const ram = this.ram;
    const events = [0x700, 0xc00, 0x2100, 0x1f00, 0x1e00, 0xd00, 0x1200, 0x1200, 0x1200, 0x1200, 0x900, 0x2300];
    const c = code(v);
    if (c >= 1 && c <= 12) {
      ram.w32(obj + LAST_EVENT, events[c - 1]);
      ram.w32(obj + FLAGS, ram.r32(obj + FLAGS) | (c >= 7 && c <= 10 ? 0x2000 : 0x400));
      if (c === 11) return 1;
    }
    const k = cls(v);
    if (k === 3) {
      const water = this.host.level === 3 || this.host.level === 7;
      ram.w32(obj + LAST_EVENT, water ? 0x2100 : 0x900);
      ram.w32(obj + FLAGS, ram.r32(obj + FLAGS) | 0x400);
      return water ? 0 : 1;
    }
    return k === 2 || k === 4 ? 1 : 0;
  }

  /** collision_scan_leaves (80038AC4): average top of the ground cells and of the other solid cells under q. */
  private scanFloor(obj: number, q: number[], limit: number): [number, number] {
    let groundN = 0, groundSum = 0, solidN = 0, solidSum = 0;
    for (const l of this.leaves) {
      if (!Collision.overlaps(l, q)) continue;
      const k = cls(l.v), c = code(l.v);
      if ((k === 3 || k === 4 || (c !== 0 && c < 0x27)) && this.cellEvent(obj, l.v | 1)) continue;
      if (l.y1 > limit) continue;
      if (k === 0) { groundN++; groundSum += l.y1; } else { solidN++; solidSum += l.y1; }
    }
    return [groundN ? idiv(groundSum, groundN) : NONE, solidN ? idiv(solidSum, solidN) : NONE];
  }

  /** collision_floor_step (8002C8EC): sets cand.y on the floor and the ground flags; returns the floor or NONE. */
  private floorStep(obj: number, cur: number[], cand: number[]): number {
    const ram = this.ram;
    this.ensure(cand, this.zoneOf(obj));
    let limit = cand[1] + this.stepHeight;
    if (cur[1] - cand[1] > 0) limit += cur[1] - cand[1];
    const q = [cand[0] - 0x640, cand[1], cand[2] - 0x640, cand[0] + 0x640, cand[1] + HEIGHT, cand[2] + 0x640];
    const [ground, solid] = this.scanFloor(obj, q, limit);
    const vy = ram.r32(obj + VEL + 4);
    if ((solid === NONE && ground === NONE) || vy > 0) {
      if (vy > 0) ram.w32(obj + FLAGS, ram.r32(obj + FLAGS) & 0xffdbbffe);
      return NONE;
    }
    // ground cells (class 0) never lift the object; step and solid cells lift it by up to the step height
    let status = 0x40001;
    let floor = solid;
    if (solid === NONE) { status = 1; floor = ground; }
    const objY = ram.r32(obj + POS + 4);
    const highest = solid === NONE ? objY : objY + this.stepHeight;
    const y = highest < floor + 1 ? objY : floor + 1;
    cand[1] = y;
    if (vy < 0) {
      ram.w32(obj + LANDING_VEL, vy);
      ram.w32(obj + VEL + 4, 0);
    }
    ram.w32(obj + FLAGS, ram.r32(obj + FLAGS) | status);
    ram.w32(obj + FRAME_LANDED, this.host.frameCount);
    return y;
  }

  /** Stamps the footprint disc centred on cell (x, z), relative to the object, into the wall map (800389A8). */
  private stamp(x: number, z: number): void {
    const word = (z + 32) * 2 + (x < 0 ? 0 : 1);
    const bit = 1 << (x < 0 ? x + 32 : x);
    if (this.visited[word] & bit) return;
    this.visited[word] |= bit;
    const disc = this.tables.disc;
    for (let i = Math.max(0, -z); i < Math.min(32, 32 - z); i++) {
      this.wallMap[z + i] |= x < 0 ? disc[i] << -x : disc[i] >>> x;
    }
  }

  /** collision_build_wall_map (8003864C): every wall cell's outline, widened by the footprint. */
  private buildWallMap(invincible: boolean, yStep: number, yFeet: number, yTop: number, cx: number, cz: number): void {
    for (const l of this.leaves) {
      const k = cls(l.v), c = code(l.v);
      if (k === 3 || k === 4) continue;
      const wall = k === 1 ? yStep < l.y1 && l.y0 < yTop : (c === 0 || c > 0x26 || invincible) && yFeet < l.y1 && l.y0 < yTop;
      if (!wall) continue;
      const xa = Math.floor((l.x0 - cx) / CELL), xb = Math.floor((l.x1 - cx) / CELL);
      const za = Math.floor((l.z0 - cz) / CELL), zb = Math.floor((l.z1 - cz) / CELL);
      // walk the outline 8 cells at a time: the disc is 32 cells wide, so the stamps overlap
      if (-32 < za && za < 32) for (let x = xa; ; x += 8) { if (x > -32) { if (x >= 32 || x >= xb) break; this.stamp(x, za); } }
      if (-32 < xb && xb < 32) for (let z = za; ; z += 8) { if (z > -32) { if (z >= 32 || z >= zb) break; this.stamp(xb, z); } }
      if (-32 < zb && zb < 32) for (let x = xb; ; x -= 8) { if (x < 32) { if (x <= -32 || x <= xa) break; this.stamp(x, zb); } }
      if (-32 < xa && xa < 32) for (let z = zb; ; z -= 8) { if (z < 32) { if (z <= -32 || z <= za) break; this.stamp(xa, z); } }
    }
  }

  /** collision_walls_step (8002DF50). */
  private wallsStep(cur: number[], obj: number): void {
    if (this.zoneFlags(this.zoneOf(obj)) & 0x100000) return;
    const ram = this.ram;
    this.wallMap.fill(0);
    this.visited.fill(0);
    const effect = ram.r32(obj + EFFECT);
    const invincible = (effect >= 2 && effect <= 4) || (ram.r32(obj + STATE_MASK) & 2) !== 0;
    const y = ram.r32(obj + POS + 4);
    this.buildWallMap(invincible, y + this.stepHeight, y + FEET, cur[1] + HEIGHT, cur[0], cur[2]);
  }

  private free(x: number, z: number): boolean {
    return x >>> 0 < 32 && z >>> 0 < 32 && !(this.wallMap[z] & (0x80000000 >>> x));
  }

  /** collision_wall_map_add: adds (set) or removes (!set) the plain boxes of some cells, for the stuck fallback. */
  private wallMapAdd(set: boolean, pass: number, p: number[]): number {
    let count = 0;
    for (const l of this.leaves) {
      const k = cls(l.v) + 1;
      if (k === 5) continue;
      if (pass === 0 ? k !== 2 : k === 2) continue;
      const bottom = l.y0 - p[1], top = l.y1 - p[1];
      if (pass === 0 ? !(bottom <= 0x6400 && top > -0x19001) : top < 0) continue;
      count++;
      const xa = Math.trunc((l.x0 - p[0]) / CELL), xb = Math.trunc((l.x1 - p[0]) / CELL);
      const za = Math.trunc((l.z0 - p[2]) / CELL), zb = Math.trunc((l.z1 - p[2]) / CELL);
      let mask = 0xffffffff;
      if (xb + 16 < 32) {
        if (xb + 16 <= 0) continue;
        mask = (0xffffffff << (32 - (xb + 16))) >>> 0;
      }
      const left = xa + 15;
      if (left >= 32) continue;
      if (left >= 0) mask = (mask & ~((0x80000000 >> left) >>> 0)) >>> 0;
      if (!mask) continue;
      for (let row = Math.max(0, za + 16); row < Math.min(32, zb + 16); row++) {
        this.wallMap[row] = set ? this.wallMap[row] | mask : this.wallMap[row] & ~mask;
      }
    }
    return count;
  }

  /** collision_resolve_walls (8002E3F8): the free cell nearest to the wanted one, or null when stuck. */
  private resolveWalls(cur: number[], tx: number, tz: number, obj: number, depth: number): [number, number] | null {
    const ram = this.ram;
    const open = this.zoneFlags(this.zoneOf(obj)) & 0x100000;
    const collider = ram.r32(obj + COLLIDER);
    const riding = collider !== 0 && ram.r32(ram.r32(ram.r32(collider + ENTRY) + ITEM0)) === 0x22;
    const s = this.tables.search;
    for (;;) {
      if (open || this.free(tx, tz)) return [tx, tz];
      for (let i = 0; i < s.length; i += 2) {
        const a = s[i], b = s[i + 1];
        const tries = a !== b ? [[a, b], [a, -b], [-a, b], [-a, -b], [b, a], [b, -a], [-b, a], [-b, -a]] : [[a, b], [a, -b], [-a, b], [-a, -b]];
        for (const [dx, dz] of tries) if (this.free(tx + dx, tz + dz)) return [tx + dx, tz + dz];
      }
      if ((tx === 16 && tz === 16) || riding || this.wallMap.every((w) => w === 0xffffffff)) break;
      tx = tz = 16;
      depth++;
    }
    if (depth < 0x100 && !riding && this.wallMapAdd(false, 0, cur)) {
      this.wallMapAdd(true, 1, cur);
      return this.resolveWalls(cur, tx, tz, obj, 0x100);
    }
    ram.w32(obj + FLAGS, ram.r32(obj + FLAGS) | 0x100000);
    return null;
  }

  /** collision_scan_ceiling (80038DF8) over ground and step cells: average bottom, or NONE. */
  private ceiling(obj: number, cand: number[]): number {
    const q = [cand[0] - 0x2580, cand[1] + 0x1f2c0, cand[2] - 0x2580, cand[0] + 0x2580, cand[1] + HEIGHT, cand[2] + 0x2580];
    let n = 0, sum = 0;
    for (const l of this.leaves) {
      const k = cls(l.v);
      if ((k === 0 || k === 1) && Collision.overlaps(l, q)) { n++; sum += l.y0; }
    }
    let c = n ? idiv(sum, n) : NONE;
    const zone = this.zoneOf(obj);
    // zone flag 0x20000: no going up once the head is out of the zones
    if (this.zoneFlags(zone) & 0x20000 && !this.zoneAt(zone, [cand[0], q[4], cand[2]])) {
      const cap = this.zoneBox(zone)[1];
      if (cap < q[4]) c = cap;
    }
    return c;
  }

  /** FUN_8002D18C: keeps the object's zone up to date and stops it at the bottom of its zone (or kills it there). */
  private zoneCheck(obj: number, cand: number[]): void {
    const ram = this.ram;
    const host = this.host;
    const found = this.zoneAt(this.zoneOf(obj), cand);
    if (found) ram.w32(obj + ZONE, found);
    else if (ram.r32(obj + ZONE)) {
      const zone = ram.r32(obj + ZONE);
      const bottom = this.zoneBox(zone)[1] - ram.r32(obj + BOX + 4);
      if (cand[1] < bottom) {
        let clamp = true;
        if (host.level === 0x17) host.sendEvent(obj, 0x2100, 0);
        if (this.zoneFlags(zone) & 2 && ram.r32(obj + EFFECT) !== 2) {
          host.sendEvent(obj, 0x900, 0x6400);
          clamp = false;
        }
        if (clamp) {
          cand[1] = bottom;
          ram.w32(obj + LANDING_VEL, ram.r32(obj + VEL + 4));
          ram.w32(obj + VEL + 4, 0);
          ram.w32(obj + FLAGS, ram.r32(obj + FLAGS) | 1);
          ram.w32(obj + FRAME_LANDED, host.frameCount);
        }
      }
    }
    const zone = ram.r32(obj + ZONE);
    if (zone && this.zoneFlags(zone) & 4 && ram.r32(obj + POS + 4) < ram.r32(this.header(zone) + 0x300)) {
      if (host.level === 0xf || host.level === 0x18) host.sendEvent(obj, 0x2100, 160000);
    }
  }

  /** move_step (8002D384): one sub-step from cur by s; returns the new position. */
  private moveStep(obj: number, cur: number[], s: number[]): number[] {
    const ram = this.ram;
    const cand = [cur[0] + s[0], cur[1] + s[1], cur[2] + s[2]];
    this.floorStep(obj, cur, cand);
    this.wallsStep(cur, obj);
    const tx = Math.trunc((cand[0] - cur[0]) / CELL) + 16;
    const tz = Math.trunc((cand[2] - cur[2]) / CELL) + 16;
    const r = this.resolveWalls(cur, tx, tz, obj, 0);
    // sideways moves snap to the wall map's cells
    cand[0] = r ? (r[0] - 16) * CELL + cur[0] : cur[0];
    cand[2] = r ? (r[1] - 16) * CELL + cur[2] : cur[2];
    if ((tx !== 16 || tz !== 16) && r && r[0] === tx && r[1] === tz) ram.w32(obj + FLAGS, ram.r32(obj + FLAGS) | 0x100);
    const c = this.ceiling(obj, cand);
    if (c !== NONE && c - 1 < cand[1] + HEIGHT) {
      if (cur[1] < c - 0x29901) cand[1] = c - 0x29901;
      ram.w32(obj + FLAGS, ram.r32(obj + FLAGS) | 0x80);
      if (ram.r32(obj + VEL + 4) > 0) ram.w32(obj + VEL + 4, 0);
    }
    this.zoneCheck(obj, cand);
    return cand;
  }

  /** move_with_collision (8002BE8C): moves the object by `move` (one frame of velocity) against the world. */
  move(obj: number, move: number[]): void {
    const ram = this.ram;
    const level = this.host.level;
    this.stepHeight = level === 0x11 || level === 0x1e ? 0x27ac4 : 0xf424;
    const pos = [0, 1, 2].map((a) => ram.r32(obj + POS + 4 * a));
    const d = [...move];
    if (this.stuck && [0, 1, 2].every((a) => Math.abs(this.stuckMove[a] - move[a]) < 10)) d[0] = d[2] = 0;
    // move_substeps: steps of at most 0x6400 sideways and 0x25800 up or down
    const n = Math.max(Math.trunc(Math.abs(d[0]) / 0x6400), Math.trunc(Math.abs(d[1]) / 0x25800), Math.trunc(Math.abs(d[2]) / 0x6400)) + 1;
    const s = d.map((v) => Math.trunc(v / n));
    let cur = pos;
    for (let guard = 0; (d[0] || d[1] || d[2]) && guard < 64; guard++) {
      for (let a = 0; a < 3; a++) if (Math.abs(d[a]) < Math.abs(s[a])) s[a] = d[a];
      if (!s[0] && !s[1] && !s[2]) s.splice(0, 3, ...d); // the game would loop forever here
      cur = this.moveStep(obj, cur, s);
      for (let a = 0; a < 3; a++) d[a] -= s[a];
    }
    const still = [0, 1, 2].every((a) => Math.abs(ram.r32(obj + POS + 4 * a) - cur[a]) < 2);
    if (!this.stuck && (move[0] || move[2]) && still) {
      this.stuckMove.splice(0, 3, ...move);
      this.stuck = true;
    } else this.stuck = false;
    for (let a = 0; a < 3; a++) ram.w32(obj + POS + 4 * a, cur[a]);
    const flags = ram.r32(obj + FLAGS);
    if (flags & 0x400 && (!(flags & 1) || ram.r32(obj + LAST_EVENT) !== 0x900)) {
      this.host.sendEvent(obj, ram.r32(obj + LAST_EVENT), 0x6400);
    }
  }

  // ---------------------------------------------------------------------------------------- 0x8E queries

  /**
   * FUN_80028644, opcode 0x8E sub 1: drops p to the top of the first solid cell at or below it. Returns the cell's raw
   * value (odd), or 0 when p leaves the zones.
   */
  groundBelow(obj: number, p: number[]): number {
    const zone = this.zoneOf(obj);
    for (let guard = 0; guard < 256; guard++) {
      const z = this.zoneAt(zone, p);
      if (!z) return 0;
      const c = this.ram.r32(z + ITEM1);
      const [leaf, box] = this.leafAt(c, this.ram.u16(c + 0x1c), 0, this.zoneBox(z), p);
      const empty = leaf === 0 || (leaf & 0xe) === 6 || (leaf & 0x3f0) === 0xb0 || (leaf & 0xe) === 8;
      if (!empty) {
        p[1] = box[1] + box[4];
        return leaf;
      }
      p[1] = box[1] - 1;
    }
    return 0;
  }

  /** FUN_8002832C: the leaf holding p (upper half when p >= the middle). */
  private leafAt(c: number, child: number, depth: number, b: number[], p: number[]): [number, number[]] {
    if (child === 0 || child & 1) return [child, b];
    let found: [number, number[]] = [0, b];
    const node = c + child;
    this.children(c, depth, b, (i, cb) => {
      const inside = [0, 1, 2].every((a) => (cb[a + 3] === b[a + 3] ? true : cb[a] === b[a] ? p[a] < cb[a] + cb[a + 3] : p[a] >= cb[a]));
      if (!inside) return false;
      found = this.leafAt(c, this.ram.u16(node + 2 * i), depth + 1, cb, p);
      return true;
    });
    return found;
  }

  /**
   * FUN_800277EC, opcode 0x8E sub 0: moves p along d through empty cells until it meets a solid one, then puts p on
   * that cell's face and reverses d's component across it (a bounce). Returns the cell value, or 1 when p leaves the
   * zones.
   */
  lineTest(obj: number, p: number[], d: number[]): number {
    if (!d[0] && !d[1] && !d[2]) return 0;
    const zone = this.zoneOf(obj);
    for (let guard = 0; guard < 1024; guard++) {
      const z = this.zoneAt(zone, p);
      if (!z) return 1;
      const c = this.ram.r32(z + ITEM1);
      const hit = this.lineCell(c, this.ram.u16(c + 0x1c), 0, this.zoneBox(z), p, d);
      if (hit) return hit;
    }
    return 1;
  }

  /** FUN_80026FF0 for the cell holding p: crosses it if empty (returns 0), bounces off it if solid. */
  private lineCell(c: number, child: number, depth: number, b: number[], p: number[], d: number[]): number {
    if (child !== 0 && !(child & 1)) {
      const node = c + child;
      let r = 0;
      let entered = false;
      this.children(c, depth, b, (i, cb) => {
        if (![0, 1, 2].every((a) => cb[a] < p[a] && p[a] <= cb[a] + cb[a + 3])) return false;
        entered = true;
        r = this.lineCell(c, this.ram.u16(node + 2 * i), depth + 1, cb, p, d);
        return true;
      });
      if (!entered) p.splice(0, 3, ...p.map((v, a) => v + (d[a] > 0 ? 1 : d[a] < 0 ? -1 : 0))); // off a cell edge
      return r;
    }
    if (child === 0) {
      let t = 0x7fffffff;
      for (let a = 0; a < 3; a++) {
        if (!d[a]) continue;
        const edge = d[a] < 1 ? b[a] : b[a] + b[a + 3];
        const ta = idiv(imul(edge - p[a], 0x100), d[a]);
        if (ta < t) t = ta;
      }
      t = (t + 0x100) | 0;
      for (let a = 0; a < 3; a++) p[a] = (imul(t, d[a]) >> 8) + p[a];
      return 0;
    }
    const face = [0, 1, 2].map((a) => (d[a] < 0 ? b[a] + b[a + 3] : b[a]));
    const tAt = (a: number) => idiv(imul(face[a] - (p[a] - d[a]), 0x100), d[a]);
    let axis = -1;
    let t = -0x80000000;
    if (d[0]) { const tx = tAt(0); if (tx > -0x80000000) { axis = 0; t = tx; } }
    if (d[2]) {
      const tz = tAt(2);
      if (!(tz <= t && Math.abs(d[2]) <= Math.abs(d[0]))) { axis = 2; t = tz; }
    }
    if (d[1]) {
      const ty = tAt(1);
      if (t < ty || (axis === 0 && Math.abs(d[0]) < Math.abs(d[1])) || (axis === 2 && Math.abs(d[2]) < Math.abs(d[1]))) axis = 1;
    }
    if (axis >= 0) {
      d[axis] = -d[axis];
      p[axis] = face[axis];
    }
    return child;
  }
}
