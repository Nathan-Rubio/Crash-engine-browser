// The game's camera: it rides the zones' camera paths, following Crash, and switching paths (and so zones) through
// their links. A port of camera_update (8002B2BC), camera_follow_player (8002A82C), the nearest-point searches
// (8002A0C4, 8002A3EC), camera_path_move_toward (80029F6C), camera_set_path (80025A60, camera part) and
// camera_path_eval (800296A8), and camera_focus_object (8002BAB4). Positions are x.8 world units, angles 4096 to a turn.
import type { Ram } from "./ram.ts";

/** What the camera needs from the interpreter. */
export interface CameraHost {
  /** Crash's object, or 0 when he is not in the level. */
  player(): number;
  /** Held pad bits (PS1 order: 0x1000 up, 0x2000 right, 0x4000 down, 0x8000 left, 0xF0 face buttons). */
  padHeld(): number;
  frameCount(): number;
  /** Level ID from the level header (level 3 looks further ahead). */
  level: number;
  global(n: number): number;
  setGlobal(n: number, v: number): void;
  sin(a: number): number;
  cos(a: number): number;
  /** Zone switch (despawns the zones left behind, marks the new neighbours for spawning). */
  enterZone(zone: number): void;
  /** checkpoint_save(player, &g_checkpoint, 1), when a scripted path hands over to the next one. */
  save(): void;
  /** FUN_8004301C: the angle of (x, z). */
  atan2(x: number, z: number): number;
  /** gool_turn_angle (800243A0) without an object: `from` turned toward `to` by `rate` per second. */
  turn(from: number, to: number, rate: number): number;
  /** transform_local_point without a scale: origin + the point turned by r (pitch, yaw, roll). */
  localPoint(point: number[], origin: number[], r: number[]): number[];
  /** Vertex `index` of an object's current model frame in the world, or null. */
  modelVertex(obj: number, index: number): number[] | null;
}

const ITEM0 = 0x10, ITEM1 = 0x14;
const POS = 0x80, V56 = 0x140;
const G_UPDATE_MASK = 9, G_GAME_MODE = 17, G_MAP_YAW = 64, G_LEVEL_DONE_FRAME = 65, G_MAP_STEP = 66;
// the focus camera: frames since it started (scripts reset it to 0), the object and its vertex, zoom and turn speeds
const G_FOCUS_FRAMES = 10, G_FOCUS = 36, G_FOCUS_VERTEX = 49, G_FOCUS_ZOOM = 56, G_FOCUS_TURN = 57;
const FOCUS_DISTANCE = 0x2ab98, FOCUS_HEIGHT = 120000, FOCUS_RISE = 0x19000, FOCUS_SPIN = 0x16;
const PLAYING = 0x100;

// camera path header
const LINKS = 0x08, POINTS = 0x1e, MODE = 0x20, LENGTH = 0x22, VALUE = 0x24, DIR_X = 0x2c, DIR_Y = 0x2e, DIR_Z = 0x30;
const FIRST_POINT = 0x32;

/** A candidate camera place (the game's 13-word records). */
interface Candidate {
  path: number;
  other: number; // the linked path, 0 for the current one
  progress: number; // where on `path`
  end: number; // the end of the current path the link leaves from (unused here, kept for the record)
  linkEnd: number; // the end of the linked path it enters at
  steps: number; // progress units to get there
  distance: number; // from Crash (with the offsets) to that point
  link: number; // link byte 0 (bit 1 = leaves the start, bit 2 = leaves the end); for the current path 1 back, 2 on
  enter: number; // 1 = enters the linked path at its end, 2 at its start
  pan: number;
  ahead: number;
  height: number;
  inside: boolean; // the nearest point is inside the path, not clamped to an end
}

export class Camera {
  zone = 0;
  path = 0;
  progress = 0;
  /** x.8 world units. */
  readonly position = [0, 0, 0];
  /** Pitch, yaw, roll. */
  readonly rotation = [0, 0, 0];
  // camera_follow_player's smoothed offsets (initial values from the executable's data)
  private ahead = -0x12c00; // along z, flipped by d-pad up/down
  private distance = 0x6a400; // along z, from the path (+0x24 when DIR_Z is set)
  private height = 0x3e800; // along y, from the path (+0x24 when DIR_Y is set)
  private pan = 0; // along x in zones with flag 0x4000, flipped by d-pad left/right
  private aheadFlip = 0;
  private panFlip = 0;
  private lastStep = 0;
  // camera_focus_object's state (0x800565C4-D8): yaw step of the first 9 frames, distance, orbit angle and its
  // per-frame step, and the yaw it orbits from
  private focusStep = 0;
  private focusDistance = 0;
  private focusSpin = 0;
  private focusSpinStep = 0;
  private focusYaw = 0;

  private readonly ram: Ram;
  private readonly host: CameraHost;

  /** camera_follow_player's state, in the order of its globals 0x800564A4-B8 (the game keeps it across levels). */
  followState(): number[] {
    return [this.ahead, this.distance, this.aheadFlip, this.panFlip, this.height, this.pan];
  }

  setFollowState(s: number[]): void {
    if (s.length < 6) return;
    [this.ahead, this.distance, this.aheadFlip, this.panFlip, this.height, this.pan] = s;
  }

  constructor(ram: Ram, host: CameraHost) {
    this.ram = ram;
    this.host = host;
  }

  /** The level's start (FUN_800253A0): path `index` of the start zone, at its first point. */
  start(zone: number, index: number): void {
    const path = this.pathOf(zone, index);
    if (path) this.setPath(zone, path, 0);
  }

  /** Back to a checkpoint (checkpoint_restore): path `index` of `zone` at `progress`, entering the zone afresh. */
  restart(zone: number, index: number, progress: number): void {
    const path = this.pathOf(zone, index);
    this.zone = 0;
    if (path) this.setPath(zone, path, progress);
  }

  /** Index of the current path in its zone (checkpoint_save keeps this). */
  pathIndex(): number {
    const count = this.ram.r32(this.ram.r32(this.zone + ITEM0) + 0x208);
    for (let i = 0; i < count; i++) if (this.pathOf(this.zone, i) === this.path) return i;
    return 0;
  }

  /**
   * After a teleport (tests, debugging): the camera point nearest to where it would follow Crash from, on any path of
   * the given zones. The game itself only moves the camera along paths and links (and from checkpoints).
   */
  seat(zones: number[]): void {
    const player = this.host.player();
    if (!player) return;
    const want = [0, 1, 2].map((a) => this.ram.r32(player + POS + 4 * a) + [this.pan, this.height, this.distance][a]);
    let best: [number, number, number] | null = null;
    let bestDistance = Infinity;
    for (const zone of zones) {
      for (let i = 0; i < this.ram.r32(this.ram.r32(zone + ITEM0) + 0x208); i++) {
        const path = this.pathOf(zone, i);
        if (!path) continue;
        for (let k = 0; k < this.count(path); k++) {
          const p = this.point(path, k);
          const d = Math.hypot(p[0] - want[0], p[1] - want[1], p[2] - want[2]);
          if (d < bestDistance) [best, bestDistance] = [[zone, path, k * 256], d];
        }
      }
    }
    if (best) this.setPath(...best);
  }

  /** camera_update: once per frame, before the objects. */
  update(): void {
    const ram = this.ram;
    const player = this.host.player();
    if (!player || !this.path) return;
    // g_updateMask: 0x10000 = camera_focus_object (Crash's death close-ups); without bit 2 the camera stays where it
    // is (Crash falling to his death)
    const mask = this.host.global(G_UPDATE_MASK);
    if (mask & 0x10000) {
      this.focus(mask);
      return;
    }
    if (!(mask & 2)) return;
    switch (ram.s16(this.path + MODE)) {
      case 0:
        this.host.setGlobal(G_GAME_MODE, PLAYING);
        return;
      case 1:
      case 3:
        this.scripted();
        return;
      case 5:
      case 6:
        this.host.setGlobal(G_GAME_MODE, PLAYING);
        this.follow(player);
        return;
      case 7:
        this.turnToward();
        return;
      case 8:
        this.step();
        return;
      default:
        return;
    }
  }

  /**
   * camera_focus_object (8002BAB4): looks at vertex g[49] of g[36]'s model. Over the first 9 frames (g[10] counts
   * them) the yaw turns to face it; then the camera stays at that yaw (orbiting by 0x16 a frame while g_updateMask has
   * 0x40000), rises toward 120000 above the vertex, closes in to 0x2AB98 at g[56] a frame and tips its pitch toward it
   * at g[57] (half that when the turn left is under 0x72). Crash's death sets g[36] = himself, g[49] = 1, g[56] = 25,
   * g[57] = 341 and the mask 0x5C73C.
   */
  private focus(mask: number): void {
    const host = this.host;
    const target = host.modelVertex(host.global(G_FOCUS), host.global(G_FOCUS_VERTEX) >> 8);
    if (!target) return;
    const [pos, rot] = [this.position, this.rotation];
    const dx = (pos[0] - target[0]) >> 8;
    const dy = (pos[1] - target[1]) >> 8;
    const dz = (pos[2] - target[2]) >> 8;
    const flat = Math.floor(Math.sqrt(dx * dx + dz * dz));
    const toward = host.atan2(-dx, -dz);
    const frames = host.global(G_FOCUS_FRAMES) | 0;
    if (frames < 9) {
      if (frames === 0) this.focusStep = Math.trunc(angleDiff(rot[1], toward + 0x800) / 9);
      this.focusDistance = flat << 8;
      this.focusSpin = 0;
      this.focusSpinStep = FOCUS_SPIN;
      rot[1] += this.focusStep;
      this.focusYaw = toward + 0x800;
      host.setGlobal(G_FOCUS_FRAMES, frames + 1);
    }
    const pitch = -host.atan2(dy, flat);
    const turn = host.global(G_FOCUS_TURN) | 0;
    rot[0] = host.turn(rot[0], pitch, angleDiff(rot[0], pitch) < 0x72 ? Math.trunc(turn / 2) : turn);
    if (mask & 0x40000) {
      this.focusSpin += this.focusSpinStep;
      rot[1] += this.focusSpinStep;
    }
    pos[1] = approach(pos[1], target[1] + FOCUS_HEIGHT, FOCUS_RISE);
    this.focusDistance = approach(flat << 8, FOCUS_DISTANCE, host.global(G_FOCUS_ZOOM) | 0);
    const at = host.localPoint([0, 0, this.focusDistance], [target[0], pos[1], target[2]], [0, this.focusYaw + this.focusSpin, 0]);
    for (let a = 0; a < 3; a++) pos[a] = at[a];
  }

  /**
   * Mode 7, the island map: the camera circles the island along a ring of paths until it faces g[64] (the map Crash's
   * heading). g[66]: 0 holds; -1 jumps to the point whose yaw is g[64], then 1; 1-4 and 7+ step one point a frame
   * toward g[64] (bit 4 = four points at once); 5 and 6 step forward. Going back walks the ring forward to the point
   * just before this one.
   */
  private turnToward(): void {
    const ram = this.ram;
    const host = this.host;
    let dir = host.global(G_MAP_STEP) | 0;
    const target = host.global(G_MAP_YAW);
    if (dir === 0) return;
    let turn: number;
    if (dir === -1) {
      dir = 1;
      turn = -(target & 0xfff);
    } else if (dir === 5 || dir === 6) turn = 0x22;
    else {
      const d = angleDiff(this.rotation[1], target);
      turn = Math.abs(d) < 0x17 ? 0 : Math.sign(d);
    }
    const jumping = (host.global(G_MAP_STEP) | 0) === -1;
    const fast = dir & 4;
    let path = this.path;
    let progress = this.progress;
    let found = 0;
    let foundProgress = 0;
    for (;;) {
      const at = progress;
      if (turn === 0) break;
      found = path;
      foundProgress = at;
      if (jumping && Math.abs(angleDiff(ram.s16(path + FIRST_POINT + 12 * (at >> 8) + 8), Math.abs(turn))) < 0x17) break;
      let next = at + (fast ? 0x400 : 0x100);
      if (next >= this.count(path) << 8) {
        // off the end: the link that matches the direction (any one if there is a single link), else one not marked 4
        const links = ram.r32(path + LINKS);
        let pick = -1;
        for (let k = 0; k < links; k++) {
          const end = ram.u8at(path + 0x0f + 4 * k);
          if (end === dir || (pick === -1 && (links === 1 || (dir & 3) === (end & 3)))) pick = k;
        }
        if (pick === -1) for (let k = 0; k < links && pick === -1; k++) if (!(ram.u8at(path + 0x0f + 4 * k) & 4)) pick = k;
        if (pick === -1) break;
        const linked = this.linkPath(path, pick);
        if (!linked.path) break;
        const start = ram.u8at(path + 0x0f + 4 * pick) & 1;
        path = linked.path;
        next = start ? 0 : (this.count(path) - 1) * 256;
        if (fast) {
          [found, foundProgress] = [path, next];
          break;
        }
      } else if (fast) {
        [found, foundProgress] = [path, next];
        break;
      }
      if (turn > 0) {
        [found, foundProgress] = [path, next];
        break;
      }
      progress = next;
      if (path === this.path && next >> 8 === this.progress >> 8) break;
    }
    if (jumping) host.setGlobal(G_MAP_STEP, dir);
    if (!found || (found === this.path && foundProgress === this.progress)) return;
    this.setPath(this.zoneOf(found), found, foundProgress);
  }

  /**
   * Mode 8, the bridges between the islands: one point a frame, forward when g[66] bit 0 is set, else back; off an
   * end through the link whose byte 0 matches (g[66] & 3) ^ 3. Arriving on a path of another mode sets g[66] = 1.
   */
  private step(): void {
    const ram = this.ram;
    const dir = this.host.global(G_MAP_STEP);
    const links = ram.r32(this.path + LINKS);
    let pick = -1;
    for (let k = 0; k < links; k++) {
      if ((ram.u8at(this.path + 0x0c + 4 * k) & 3) === ((dir & 3) ^ 3)) {
        pick = k;
        break;
      }
    }
    const viaLink = () => {
      const linked = this.linkPath(this.path, pick);
      const start = ram.u8at(this.path + 0x0f + 4 * pick) & 1;
      if (linked.path) this.setPath(linked.zone, linked.path, start ? 0 : (this.count(linked.path) - 1) * 256);
    };
    if (!(dir & 1)) {
      if ((this.progress >> 8) - 1 >= 0) this.setPath(this.zone, this.path, this.progress - 0x100);
      else if (pick !== -1) viaLink();
    } else if ((this.progress >> 8) + 1 < this.count(this.path)) this.setPath(this.zone, this.path, this.progress + 0x100);
    else if (pick !== -1) viaLink();
    if (ram.s16(this.path + MODE) !== 8) this.host.setGlobal(G_MAP_STEP, 1);
  }

  // ---------------------------------------------------------------------------------------------------- path data

  private zoneFlags(zone: number): number {
    return this.ram.r32(this.ram.r32(zone + ITEM0) + 0x2fc);
  }

  private origin(zone: number): number[] {
    const item1 = this.ram.r32(zone + ITEM1);
    return [0, 4, 8].map((o) => this.ram.r32(item1 + o));
  }

  /** Path `index` of a zone (camera paths come after the header items); remembers its zone at +4 like the game. */
  private pathOf(zone: number, index: number): number {
    const ram = this.ram;
    const header = ram.r32(zone + ITEM0);
    if (index >= ram.r32(header + 0x208)) return 0;
    const path = ram.r32(zone + 0x10 + 4 * (ram.r32(header + 0x204) + index));
    if (path) ram.w32(path + 4, zone);
    return path;
  }

  private zoneOf(path: number): number {
    return this.ram.r32(path + 4);
  }

  /** Link i of a path: the neighbour zone (by index in the zone's list) and the path there. */
  private linkPath(path: number, i: number): { zone: number; path: number } {
    const ram = this.ram;
    const at = path + 0x0c + 4 * i;
    const zone = ram.resolve(ram.r32(this.zoneOf(path) + ITEM0) + 0x214 + 4 * ram.u8at(at + 1));
    return { zone, path: zone ? this.pathOf(zone, ram.u8at(at + 2)) : 0 };
  }

  private count(path: number): number {
    return this.ram.u16(path + POINTS);
  }

  /** Point i of a path: position (x.8) and angles. */
  private point(path: number, i: number): number[] {
    const ram = this.ram;
    const o = this.origin(this.zoneOf(path));
    const at = path + FIRST_POINT + 12 * i;
    return [0, 1, 2].map((a) => (ram.s16(at + 2 * a) + o[a]) * 256).concat([0, 1, 2].map((a) => ram.s16(at + 6 + 2 * a)));
  }

  // ------------------------------------------------------------------------------------------------- moving it

  /** camera_set_path, the camera part: clamps the progress, switches zones, and evaluates the place. */
  setPath(zone: number, path: number, progress: number): void {
    if (!zone || !path) return;
    const max = this.count(path) * 256 - 1;
    const p = progress < max ? Math.max(0, progress) : max;
    if (zone !== this.zone) {
      this.zone = zone;
      this.host.enterZone(zone);
    }
    this.path = path;
    this.progress = p;
    const at = this.evaluate(path, p);
    for (let a = 0; a < 3; a++) {
      this.position[a] = at[a];
      this.rotation[a] = at[3 + a];
    }
  }

  /** camera_path_eval: between point n and n + 1; past the last point it blends into a linked path (link bit 1). */
  private evaluate(path: number, progress: number): number[] {
    const ram = this.ram;
    const p = Math.abs(progress);
    const i = p >> 8;
    const f = p & 0xff;
    const a = this.point(path, i);
    let b: number[] | null = null;
    if (i === this.count(path) - 1 && f) {
      for (let k = 0; k < ram.r32(path + LINKS); k++) {
        if (!(ram.u8at(path + 0x0c + 4 * k) & 2)) continue;
        const next = this.linkPath(path, k);
        if (next.path && ram.s16(next.path + MODE) !== 1) {
          b = this.point(next.path, ram.u8at(path + 0x0f + 4 * k) & 2 ? this.count(next.path) - 1 : 0);
        }
        break;
      }
    }
    b ??= this.point(path, Math.min(i + 1, this.count(path) - 1));
    const out = a.map((v, k) => v + ((((k === 4 ? angleDiff(v, b[k]) : b[k] - v) * f) | 0) >> 8));
    return out;
  }

  /** Mode 1/3: one point per frame with the controls off, then on through link 0 (a face button skips it). */
  private scripted(): void {
    const ram = this.ram;
    const pad = this.host.padHeld();
    const skip = (pad & 0xf0) !== 0 && !(this.zoneFlags(this.zone) & 0x81000);
    for (;;) {
      if (!(this.zoneFlags(this.zone) & 0x1000)) this.host.setGlobal(G_GAME_MODE, 0);
      if ((this.progress >> 8) + 1 < this.count(this.path) && !skip) break;
      if (!ram.r32(this.path + LINKS)) return;
      const next = this.linkPath(this.path, 0);
      const progress = ram.u8at(this.path + 0x0f) & 1 ? 0 : (this.count(next.path) - 1) * 256;
      this.setPath(next.zone, next.path, progress);
      if (!(this.zoneFlags(this.zone) & 0x1000)) this.host.save();
      if (!skip) return;
      const mode = ram.s16(this.path + MODE);
      if (mode !== 1 && mode !== 3) return;
    }
    this.setPath(this.zone, this.path, this.progress + 0x100);
  }

  /** camera_follow_player: the nearest place to a point near Crash, on this path or a linked one; jump or ease there. */
  private follow(player: number): void {
    const ram = this.ram;
    const host = this.host;
    const path = this.path;
    const count = this.count(path);
    const index = this.progress >> 8;
    const pad = host.padHeld();
    const crash = [0, 1, 2].map((a) => ram.r32(player + POS + 4 * a));
    // which ends of the path are near: links leaving from those ends count
    let near = 0;
    if (index < count >> 1 || index < 0x32) near |= 1;
    if (count >> 1 <= index || count - index < 0x32) near |= 2;

    const flags = this.zoneFlags(this.zone);
    if (!(flags & 0x80) && this.distance > 0x31fff) {
      if (pad & 0x1000) this.aheadFlip = 0;
      else if (pad & 0x4000) this.aheadFlip = 1;
    } else {
      this.aheadFlip = flags & 0x8000 ? 1 : 0;
    }
    if (pad & 0x8000) this.panFlip = 0;
    else if (pad & 0x2000) this.panFlip = 1;
    if (!this.aheadFlip) this.ahead = Math.max(-0x12c00, this.ahead - 0x3200);
    else this.ahead = Math.min(host.level === 3 ? 0x4b000 : 0x12c00, this.ahead + 0x3200);
    if (!(flags & 0x4000)) {
      this.pan = 0;
    } else {
      const d = ram.s16(path + DIR_X);
      if (d) {
        if (!this.panFlip) {
          if (d < 0 ? this.pan - 0x6400 > -0x4b001 : this.pan - 0x6400 >= 0) this.pan -= 0x6400;
          else this.pan = d < 0 ? -0x4b000 : 0;
        } else if (d < 1 ? this.pan + 0x6400 < 1 : this.pan + 0x6400 < 0x4b001) {
          this.pan += 0x6400;
        } else {
          this.pan = d > 0 ? 0x4b000 : 0;
        }
      }
    }

    // height and distance targets: from the linked paths at the near ends, then this path's own
    let heightTo = 0;
    let distanceTo = 0;
    const links = ram.r32(path + LINKS);
    for (let i = 0; i < links; i++) {
      if (!(ram.u8at(path + 0x0c + 4 * i) & near)) continue;
      const other = this.linkPath(path, i).path;
      if (!other) continue;
      if (ram.s16(other + DIR_Y)) heightTo = ram.s16(other + VALUE) << 8;
      if (ram.s16(other + DIR_Z)) distanceTo = ram.s16(other + VALUE) << 8;
    }
    const ownHeight = ram.s16(path + DIR_Y) !== 0;
    const ownDistance = ram.s16(path + DIR_Z) !== 0;
    if (ownHeight) heightTo = ram.s16(path + VALUE) << 8;
    if (ownDistance) distanceTo = ram.s16(path + VALUE) << 8;
    if (distanceTo && index > 10 && index < count - 10) {
      this.distance = ownDistance ? approach(this.distance, distanceTo, 0x1900) : distanceTo;
    }
    const ahead = this.distance + this.ahead + ram.r32(player + V56);
    if (heightTo) this.height = ownHeight ? approach(this.height, heightTo, 0x6400) : heightTo;

    const fresh = (): Candidate => ({
      path: 0, other: 0, progress: 0, end: 0, linkEnd: 0, steps: 0, distance: 0, link: 0, enter: 0,
      pan: this.pan, ahead, height: this.height, inside: true,
    });
    const target = (along: boolean) =>
      along ? [crash[0] + this.pan, crash[1] + this.height, crash[2] + ahead] : crash.slice();
    const candidates: Candidate[] = [];
    const own = fresh();
    const alongOwn = ram.s16(path + DIR_Z) === 0;
    if (alongOwn ? this.nearestAlong(target(true), path, own, 0, false) : this.nearestAxis(target(false), path, own, 0, false)) {
      own.steps = Math.abs(this.progress - own.progress);
      own.link = own.progress < this.progress ? 1 : 2;
      candidates.push(own);
    }
    for (let i = 0; i < links; i++) {
      const at = path + 0x0c + 4 * i;
      const linkFlags = ram.u8at(at + 3);
      if (!((!(linkFlags & 4) || (host.frameCount() - host.global(G_LEVEL_DONE_FRAME)) >>> 0 < 0x10) && ram.u8at(at) & near)) continue;
      const other = this.linkPath(path, i).path;
      if (!other) continue;
      const same = (o: number) => Math.abs(ram.s16(other + o)) === Math.abs(ram.s16(path + o));
      const differ = !(same(DIR_X) && same(DIR_Y) && same(DIR_Z));
      const c = fresh();
      const along = ram.s16(other + DIR_Z) === 0;
      if (!(along ? this.nearestAlong(target(true), other, c, linkFlags, differ) : this.nearestAxis(target(false), other, c, linkFlags, differ))) continue;
      let travelled: number;
      if (!(ram.u8at(at) & 1)) {
        c.end = count * 256 - 1;
        travelled = c.end - this.progress;
      } else {
        c.end = 0;
        travelled = this.progress;
      }
      if (!(linkFlags & 1)) {
        c.linkEnd = this.count(other) * 256 - 1;
        c.enter = 1;
        c.steps = travelled + (this.count(other) * 256 - (c.progress + 1)) + 0x100;
      } else {
        c.linkEnd = 0;
        c.enter = 2;
        c.steps = travelled + c.progress + 0x100;
      }
      c.link = ram.u8at(at);
      candidates.push(c);
    }
    if (!candidates.length) return;

    // a scripted path wins; else prefer places inside a path, then the nearest
    let best = candidates[0];
    let bestDistance = 0x7fffffff;
    for (const c of candidates) {
      if (ram.s16(c.path + MODE) === 1) {
        best = c;
        break;
      }
      if (Number(best.inside) < Number(c.inside) || (c.distance < bestDistance && Number(best.inside) <= Number(c.inside))) {
        bestDistance = c.distance;
        best = c;
      }
    }
    const steps = best.steps;
    if (!steps) return;
    if (ram.s16(path + LENGTH) * steps < 0x7531) {
      this.setPath(this.zoneOf(best.path), best.path, best.progress);
      this.lastStep = steps;
      return;
    }
    if (steps < 0x201) this.lastStep = Math.trunc(steps / 2);
    else if (steps <= 0x4ff) this.lastStep = 0x200;
    else this.lastStep = Math.min(Math.trunc(steps / 2) + 0x100, this.lastStep + 0x100);
    this.moveToward(this.lastStep, best);
  }

  /** camera_path_move_toward (80029F6C): `steps` along the current path toward c, crossing into its linked path. */
  private moveToward(steps: number, c: Candidate): void {
    const count = this.count(this.path);
    let zone = this.zone;
    let path = this.path;
    let progress: number;
    if (!(c.link & 2)) {
      if (!c.other || this.progress - steps >= 0) {
        progress = this.progress - steps;
      } else {
        let over = steps - this.progress;
        if (!(c.enter & 2)) over = -over;
        progress = Math.max(c.progress, over + c.linkEnd);
        path = c.other;
        zone = this.zoneOf(path);
      }
    } else if (c.other && (steps + this.progress) >> 8 >= count) {
      let over = steps + this.progress - count * 256 - 1;
      if (!(c.enter & 2)) over = -over;
      progress = Math.min(c.progress, over + c.linkEnd);
      path = c.other;
      zone = this.zoneOf(path);
    } else {
      progress = steps + this.progress;
    }
    this.setPath(zone, path, progress);
  }

  /** The player's point (with the candidate's offsets) relative to point `index` of `path`, in world units. */
  private fromPlayer(path: number, index: number, c: Candidate): number[] {
    const player = this.host.player();
    const p = this.point(path, index);
    const offset = [c.pan, c.height, c.ahead];
    return [0, 1, 2].map((a) => ((this.ram.r32(player + POS + 4 * a) + offset[a]) >> 8) - (p[a] >> 8));
  }

  /** The ends a link may not enter within (path bytes +0x1C / +0x1D), when entering a path facing another way. */
  private margins(path: number, linkFlags: number, check: boolean): number[] {
    if (!check) return [0, 0];
    return [linkFlags & 1 ? this.ram.u8at(path + 0x1c) : 0, linkFlags & 2 ? this.ram.u8at(path + 0x1d) : 0];
  }

  /** FUN_8002A0C4: nearest place on a straight path, projecting the target on its direction (+0x2C..+0x30). */
  private nearestAlong(t: number[], path: number, c: Candidate, linkFlags: number, check: boolean): boolean {
    const ram = this.ram;
    const p0 = this.point(path, 0);
    c.inside = true;
    const dy = (t[1] >> 4) - (p0[1] >> 8) * 16;
    const dot = (ram.s16(path + DIR_X) * ((t[0] >> 4) - (p0[0] >> 8) * 16) + ram.s16(path + DIR_Y) * dy +
      ram.s16(path + DIR_Z) * ((t[2] >> 4) - (p0[2] >> 8) * 16)) >> 8;
    const length = ram.s16(path + LENGTH);
    if (!length) return false;
    let progress = Math.trunc(dot / length);
    let index = progress >> 8;
    if (path === this.path) {
      c.other = 0;
    } else {
      if (ram.s16(path + DIR_X) && dy < -0x3200 && this.zoneFlags(this.zone) & 0x40000) return false;
      c.other = path;
    }
    const [m0, m1] = this.margins(path, linkFlags, check);
    const count = this.count(path);
    if (index < m0) {
      if (m0 || path !== this.path) return false;
      progress = index = 0;
      c.inside = false;
    } else if (index >= count - m1) {
      if (m1 || path !== this.path) return false;
      progress = count * 256 - 1;
      index = count - 1;
      c.inside = false;
    }
    const d = this.fromPlayer(path, index, c);
    if (!c.inside && d.some((v) => Math.abs(v) > 0xc80)) return false;
    c.path = path;
    c.progress = progress;
    c.distance = Math.floor(Math.hypot(d[0], d[1], d[2]));
    return true;
  }

  /** FUN_8002A3EC: nearest place on a path whose points each face their own way (DIR_Z set: the "axis" paths). */
  private nearestAxis(t: number[], path: number, c: Candidate, linkFlags: number, check: boolean): boolean {
    const ram = this.ram;
    const count = this.count(path);
    const forward = ram.s16(path + DIR_Z) >= 1;
    c.inside = true;
    let best = -1;
    let prevAbs = 0;
    let prev = 0;
    for (let i = 0; i < count; i++) {
      const p = this.point(path, i);
      const s = this.host.sin(p[4]);
      const co = this.host.cos(p[4]);
      const u = (c.ahead * -16 - (((t[0] >> 8) - (p[0] >> 8)) * s + ((t[2] >> 8) - (p[2] >> 8)) * co)) | 0;
      const au = Math.abs(u);
      const beforeFirst = forward ? u > 0 : u < 0;
      if (i === 0 && beforeFirst) {
        best = 0;
        if (Math.abs(u) > 0x1f400) c.inside = false;
        break;
      }
      if (i === count - 1 && (forward ? u < 0 : u > 0)) {
        if (Math.abs(u) > 0x1f400) c.inside = false;
        best = count * 256 - 1;
        break;
      }
      if (i === 0) {
        best = 0;
        prevAbs = au;
        prev = u;
      } else if (au < prevAbs) {
        if ((u ^ prev) >= 0) best = i << 8;
        else best += Math.trunc((prevAbs * 256) / (au + prevAbs));
        prevAbs = au;
        prev = u;
      }
    }
    c.other = path === this.path ? 0 : path;
    const [m0, m1] = this.margins(path, linkFlags, check);
    if (best >> 8 < m0) {
      if (m0 || path !== this.path) return false;
      best = 0;
      c.inside = false;
    } else if (count - m1 <= best >> 8) {
      if (m1 || path !== this.path) return false;
      best = count * 256 - 1;
      c.inside = false;
    }
    const d = this.fromPlayer(path, Math.max(0, best >> 8), c);
    c.path = path;
    c.progress = best;
    c.distance = Math.floor(Math.hypot(d[0], d[1], d[2]));
    return true;
  }
}

/** FUN_80024628: `from` moved toward `to` by at most `step`. */
function approach(from: number, to: number, step: number): number {
  const d = to - from;
  if (step > 0 && Math.abs(d) < step) return to;
  return from + (d < 1 ? -step : step);
}

/** FUN_800245F0: the shortest signed turn from a to b (4096 to a turn). */
function angleDiff(a: number, b: number): number {
  const d = (b & 0xfff) - (a & 0xfff);
  if (Math.abs(d) > 0x800) return d < 1 ? d + 0x1000 : d - 0x1000;
  return d;
}
