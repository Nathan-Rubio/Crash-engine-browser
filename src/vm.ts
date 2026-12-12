// GOOL: the game's object scripts. A port of gool_interpret (800201DC) and the object routines around it
// (spawn, state changes, events, per-frame update, physics, entity paths). Function names are the Ghidra names.
// World collision is in collision.ts; sound in audio/sound.ts.
import type { Sound } from "./audio/sound.ts";
import { Camera } from "./camera.ts";
import type { CardDriver, CardHost } from "./memcard.ts";
import { boxesTouch, Collision, computedWallTables, type Solid } from "./collision.ts";
import { entryName, NULL_EID, type Nsf } from "./nsf.ts";
import { projectionDistance } from "./nsd.ts";
import { BASE, Ram } from "./ram.ts";
import { Screens } from "./screens.ts";

// Object fields (byte offsets). Variables start at +0x60: var i = +0x60 + 4i.
const TAG = 0x00, STATUS = 0x04, BOX = 0x08, ENTRY = 0x20, CODE = 0x24, ZONE = 0x28, STATE = 0x2c, LIGHT = 0x30;
const VARS = 0x60, PARENT = 0x64, SIBLING = 0x68, CHILD = 0x6c, CREATOR = 0x70, PLAYER = 0x74, COLLIDER = 0x78;
const SENDER = 0x7c, POS = 0x80, ROT = 0x8c, SCALE = 0x98, VEL = 0xa4, TURN = 0xb0, HEADING = 0xb4, ROTX_TARGET = 0xb8;
const VEC5 = 0xbc, FLAGS = 0xc8, MODE = 0xcc, STATE_MASK = 0xd0, SUBTYPE = 0xd4, ENTITY_ID = 0xd8;
const SP = 0xdc, PC = 0xe0, FP = 0xe4, TRANS = 0xe8, EVENT = 0xec, PENDING = 0xf0, RESULT = 0xf4;
const FRAME_UPDATED = 0xfc, FRAME_ENTERED = 0x100, LOCK = 0x104, ANIM = 0x108, ANIM_FRAME = 0x10c, ENTITY = 0x110;
const PATH_POS = 0x114, PATH_LEN = 0x118, FLOOR_Y = 0x11c, STATE_FLAGS = 0x120, SPEED = 0x124, EFFECT = 0x128;
const FRAME_LANDED = 0x130, LANDING_VEL = 0x134, LAST_EVENT = 0x13c, TURN_X = 0x144, SOUND = 0x14c, PATH_MAX = 0x154;
const LIGHT_CODE = 0x158, EFFECT_FRAME = 0x12c, INSET = 0x148;
const OBJECT_SIZE = 0x25c, PLAYER_SIZE = 0x35c;
// Entry: pointer to item n at +0x10 + 4n. GOOL items: 0 header, 1 code, 2 constants, 3 state map, 4 states, 5 animations.
const ITEM0 = 0x10, ITEM1 = 0x14, ITEM2 = 0x18, ITEM3 = 0x1c, ITEM4 = 0x20, ITEM5 = 0x24;

const OK = -0xff; // "carry on"; other negative results are errors or "done" (-0x19)
const DONE = -0x19;
const LISTS = 9; // g_objectLists 0-7, then the free list
const POOL = 512; // the game has 96 objects, but here every entity of the level is spawned at once
const MAX_STEPS = 200000;

// Pad bits (PS1 order): held buttons are tested by GOOL opcode 0x1A and drive the player's physics.
export const PAD = {
  L2: 0x1, R2: 0x2, L1: 0x4, R1: 0x8, TRIANGLE: 0x10, CIRCLE: 0x20, CROSS: 0x40, SQUARE: 0x80,
  SELECT: 0x100, START: 0x800, UP: 0x1000, RIGHT: 0x2000, DOWN: 0x4000, LEFT: 0x8000,
} as const;
// 0x80052B64: per d-pad combination (held >> 12), [direction 0-7 or 8 = none, angle from the camera, speed scale]
const DIRECTIONS = [
  [8, 0, 0x100], [0, 0x800, 0x100], [2, 0x400, 0x100], [1, 0x600, 0x147], [4, 0, 0x100], [8, 0, 0], [3, 0x200, 0x147],
  [8, 0, 0], [6, 0xc00, 0x100], [7, 0xa00, 0x147], [8, 0, 0], [8, 0, 0], [5, 0xe00, 0x147], [8, 0, 0], [8, 0, 0], [8, 0, 0],
];
// 0x80052C24..: the player's [acceleration, top speed, ?, deceleration], picked by state flags (see physics)
const RUN = {
  stand: [0, 0x7d000, 0, 0], ground: [0x271000, 0x96000, 0x1e, 0x271000], slide: [0x138800, 0x96000, 0x1e, 0x9c400],
  special: [0x190000, 0xaae60, 0xf, 0x19000], effect5: [0x271000, 0xc8000, 0x1e, 0x271000],
  groundSlow: [0x1a0aaa, 0x64000, 0x1e, 0x271000], slideSlow: [0xd0555, 0x64000, 0x1e, 0x9c400],
};
/** lighting_preset's brightness for lighting codes 0x30-0x3F, in percent (0x80052CE4). */
const FLOOR_LIGHT = [2, 16, 30, 44, 58, 72, 86, 100, 112, 124, 136, 148, 160, 172, 184, 196];
const PLAYING = 0x100;

/** FUN_800175D0: frame_end's frame time for a gap between time stamps (17, 34 or 51; longer gaps as they are). */
function frameTime(gap: number): number {
  if (gap < 0) return 0x22;
  if (gap < 0x13) return 0x11;
  if (gap <= 0x23) return 0x22;
  return gap < 0x35 ? 0x33 : gap;
} // g[17] (g_gameMode) while the player has control

/** Tables from SCUS_949.00 (see exe.ts); the wall tables are computed when missing. */
export interface Trig {
  sin: Int16Array;
  atan: Int16Array;
  wallDisc?: Uint32Array;
  wallSearch?: Int8Array;
  /** g_uvTemplates (sprite frame sizes, for the memory card's icons); 16 x 16 when missing. */
  uvTemplates?: Uint8Array;
}

/**
 * The view the frame is drawn with, for objects that move from the world onto the screen (collected fruit): camera
 * axes, and the focal length that maps camera space onto the 512 x 240 screen (x = 192 F x / z, y = 120 F y / z).
 */
export interface ScreenView {
  right: number[];
  up: number[];
  forward: number[];
  focal: number;
  /** Where it looks from (world units), when not the `camera` given to tick (the object view, see objectCamera). */
  eye?: number[];
}

/** What the renderer needs from one live object. */
export interface ObjectView {
  id: number; // the object's RAM address (stable while it lives)
  kind: number; // animation record kind: 1 model, 2 sprite, 4 text, 5 multi-sprite
  record: number; // RAM address of the animation record
  eid: number; // SVTX/CVTX (kind 1) or TPAG
  frame: number;
  position: number[]; // world units
  rotation: number[]; // 4096 = a full turn
  scale: number[]; // 1 = normal; negative x = mirrored
  /** Drawn in screen space (mode 0x200, the HUD): position x/y are pixels from the centre of the 512 x 240 screen. */
  screen: boolean;
  /** A CVTX model (entry type 0x14): only these take the screen matrix with mode 0x200 (model_draw_cvtx 80018A40). */
  cvtx: boolean;
  /** Centred text (mode 0x400). */
  centred: boolean;
  /**
   * Model lights (+0x30, 24 s16, as model_render takes them): three light directions in world space (rows, 4096 = 1),
   * the ambient colour, the three lights' RGB colours, then the ambient's scale (ambient = colour * scale >> 8).
   * Objects in mode 0x100000 take their zone's block each frame (+0x318, or +0x348 for Crash).
   */
  light: number[];
  /** Crash, whose lights the zone's distance effects (Gool.lightEffect) leave alone. */
  player: boolean;
  /** Mode 0x400: also left alone by the distance effects. */
  ownLight: boolean;
  /** +0x138: added to the ordering-table slot of each of a model's polygons (model_render's base, FUN_80018964). */
  orderBias: number;
  /**
   * Text (kind 4): the font record's address, the values on the object's stack that the printf string formats, and the
   * object's corner colours (+0x48: s16 RGB for the top-left, top-right, bottom-left and bottom-right corners, 0x100 = 1).
   */
  text?: { font: number; args: number[]; colors: number[] };
}

/** g_checkpoint, the part the engine uses: Crash's object +0x80-+0xA0, the camera's zone, path index and progress. */
interface Checkpoint {
  crash: number[];
  zone: number;
  path: number;
  progress: number;
  /** 1 when saved at the level start or after a scripted camera path, 0 by a checkpoint crate (g[108]). */
  flag: number;
  /** g[62] when saved (used by the game only after a level reload). */
  boxes: number;
  /** The level it was saved in (+0x30): restoring it from another level (a bonus round) reloads that level. */
  level: number;
  /** The entity flags when saved (+0x38), put back only after such a reload. */
  flags: Int32Array | null;
  /** The zone's EID, kept while the checkpoint belongs to another level (its zone is not loaded). */
  zoneEid?: number;
}

/** Words of a checkpoint carried to the next level, after the globals and the camera's follow state. */
const CARRY_FLAGS = 4096;

export class Gool {
  readonly ram: Ram;
  private readonly trig: Trig;
  private readonly nsf: Nsf;
  private readonly level: number;
  /** World collision (also used directly by tests, and later by the player). */
  readonly world: Collision;
  /** The game's camera; it decides the current zone once Crash is in the level. */
  readonly camera: Camera;
  private readonly lists: number[] = [];
  private readonly globals: number;
  private readonly imm: number;
  private immSlot = 0;
  private readonly args: number;
  private argsSlot = 0;
  private readonly entityFlags: number;
  private readonly header: number;
  private readonly player: number;
  private readonly zones: number[] = [];
  private currentZone = 0;
  /** False until the first zone is entered (enterZone). */
  private zoneReady = false;
  // entity_spawn's crate stack: the last crate entity, the last crate object, and how far crates above drop
  private stackEntity = 0;
  private stackObj = 0;
  private stackDrop = 0x19000;
  /** g_solidObjectBoxes: boxes of the touchable objects this frame (8001EEA8), for touches, floors and walls. */
  private readonly solids: Solid[] = [];
  private current = 0;
  // g_frameCount: the root-counter clock (about 1034 ticks a second) / 0x22, i.e. 30 Hz frames since the console
  // booted, so already in the thousands when a level starts. Scripts compare it with fields that start at 0: Crash's
  // spin budget (spin.code: p14 = 300) is only full when frame - last_spin_frame >= 300; from 1 he could spin only
  // once per 2 s for the first 10 s of every level. One minute of title screen and map is a plausible start.
  private frameCount = 1800;
  private gameTimer = 0;
  /** Checkpoint restores so far (see DarkSource.restores). */
  private restores = 0;
  /** Milliseconds this frame, as the game measures it (g_prevFrame +0x84): 34 at 30 Hz, a demo's recorded times. */
  private dt = 34;
  /**
   * g_demoMode: 0 none, 2 a recording (PBAK) is playing, 3 one waits to start (`demoPending`) or has ended. A level
   * opened in game mode 0x600 (the title left alone) plays its recording.
   */
  private demoMode = 0;
  private demoPending = false;
  private crashUpdated = false; // Crash has had a frame (g_player was set at the top of this one)
  /** The recording (PBAK item): see demoStart. */
  private demo: DataView | null = null;
  /** The next pad record (DAT_800566A8) and the last frame's time stamp (g_curFrame +0x7C). */
  private demoRecord = 0;
  private demoStamp = 0;
  private seed = 0x1234;
  /** Objects stopped for running away (no animation wait within MAX_STEPS instructions) or an unknown opcode. */
  faults = 0;
  /** True once Crash runs (the level has a start entity); until then a stand-in sits at the camera. */
  crashAlive = false;
  // pad_update: held, held last frame, pressed this frame (held and not before), pressed last frame
  private padHeld = 0;
  private padPrevHeld = 0;
  private padPressed = 0;
  private padPrevPressed = 0;
  /**
   * Buttons already held when the level opened, ignored until released. A PlayStation takes seconds to load a level,
   * so the X that picked it on the map is up again by then; here the level opens a frame later, and the held X would
   * skip the camera's opening path (and with it N. Sanity Beach's wake-up, WillC s34.trans).
   */
  private staleButtons = -1;
  private cameraYaw = 0;
  private eye = [0, 0, 0]; // the viewer's camera, world units
  private view: ScreenView | null = null;
  /** Where the sound opcodes go; null = no sound (as the game with sound off). */
  sound: Sound | null = null;
  /** The memory card driver (it outlives the level); null = the card commands do nothing. */
  card: CardDriver | null = null;
  /** Texture pages the scripts wrote to since the viewer last looked (the card's save icons). */
  readonly pageEdits = new Set<Uint8Array>();
  /** g_checkpoint (80057974): where Crash comes back after dying (checkpoint_save / checkpoint_restore). */
  private checkpoint: Checkpoint | null = null;
  /**
   * DAT_800564A0: the checkpoint is in another level (a bonus round's death or end), so this level was loaded to
   * restore it once Crash exists.
   */
  private reloading = false;
  /** checkpoint_restore asked for the checkpoint's level (g_nextLevelId -2); carried along with the globals. */
  private reloadRequested = false;
  private fade = 0; // black over the screen this frame, 0-1 (frame_end's fade)
  /** g_paused: Start toggles it; only the pause screen object runs meanwhile. */
  paused = false;
  /** g_nextLevelId: a level the game asked to switch to (-1 none); 0x19 is the title level (map, menus, Game Over). */
  nextLevel = -1;
  private drawMask = 0xffff; // g_updateMask while this frame's objects ran (it decides which ones are drawn)
  /** The title level's screens (title, menus, Game Over, island map); null in other levels. */
  readonly screens: Screens | null = null;
  /** The projection distance H the screens set (0: the level's own). */
  projection = 0;

  constructor(
    nsf: Nsf, level: number, goolMap: number[], zoneEids: number[], startZone: number | null, trig: Trig, startPath = 0,
    carried: Int32Array | null = null,
  ) {
    this.nsf = nsf;
    this.trig = trig;
    const ram = (this.ram = new Ram(nsf));
    for (let i = 0; i < LISTS; i++) {
      const h = ram.alloc(8);
      ram.w32(h, 2); // list header: tag 2, then the first object
      this.lists.push(h);
    }
    this.globals = ram.alloc(4 * 256);
    ram.w32(this.globals, level << 8); // gool_level_init: g[0] = level ID
    // game_globals_init + progress_reset: a new game
    const g = (n: number, v: number) => ram.w32(this.globals + 4 * n, v);
    if (carried) {
      // the globals live on from the level before (lives, fruit, progress, the map's place); object pointers do not
      carried.subarray(0, 256).forEach((v, n) => g(n, v >= BASE && v < BASE + (16 << 20) ? 0 : v));
      g(0, level << 8);
      // game_loop, on the way to the title level: tries, the checkpoint count and saved items are forgotten
      if (level === 0x19) for (const [n, v] of [[5, 0], [108, 0], [27, 0], [28, 0], [29, 0], [69, -1]]) g(n, v);
    } else {
      g(18, 7); g(19, -1); g(20, 99); g(24, 0x400); g(31, 0x400); g(34, 0xff); g(35, 0xff); g(46, 1); g(47, 1); g(67, 1);
      g(69, -1); g(113, 1);
    }
    g(4, 0xffff); g(9, 0xffff); // g_updateMaskNext / g_updateMask: everything runs (bit 2 = the camera follows)
    this.imm = ram.alloc(8);
    this.args = ram.alloc(8 * 32);
    this.entityFlags = ram.alloc(4 * 4096);
    this.header = ram.alloc(0x14 + 4 * 64);
    ram.w32(this.header, 1);
    ram.w32(this.header + 4, level);
    for (let t = 0; t < 64; t++) ram.w32(this.header + 0x14 + 4 * t, goolMap[t] ?? NULL_EID);
    for (let i = 0; i < POOL; i++) {
      const o = ram.alloc(OBJECT_SIZE);
      this.link(o, this.lists[8]);
    }
    // Stand-in for Crash: never updated, kept at the camera so that scripts measuring the distance to the player wake up
    // when the camera comes near.
    this.player = ram.alloc(PLAYER_SIZE);
    ram.w32(this.player, 1);
    for (const eid of zoneEids) {
      const zone = ram.entry(eid);
      if (zone) this.zones.push(zone);
      if (eid === startZone) this.currentZone = zone;
    }
    this.currentZone ||= this.zones[0] ?? 0;
    this.level = level;
    const fallback = computedWallTables();
    const vm = this;
    this.world = new Collision(
      ram,
      { disc: trig.wallDisc ?? fallback.disc, search: trig.wallSearch ?? fallback.search },
      {
        level,
        get frameCount() { return vm.frameCount; },
        get currentZone() { return vm.currentZone; },
        sendEvent: (target, event, arg, sender = 0) => void vm.sendEvent(sender, target, event, 1, vm.argBuffer([arg])),
        solids: this.solids,
        contact: (a, aBox, b, bBox) => vm.contact(a, aBox, b, bBox),
      },
    );
    this.camera = new Camera(ram, {
      level,
      player: () => (this.crashAlive ? this.player : 0),
      // camera_update runs before pad_update (in Crash's update), so the camera sees last frame's buttons
      padHeld: () => this.padPrevHeld,
      frameCount: () => this.frameCount,
      global: (n) => ram.r32(this.globals + 4 * n),
      setGlobal: (n, v) => ram.w32(this.globals + 4 * n, v),
      sin: (a) => this.sin(a),
      cos: (a) => this.cos(a),
      enterZone: (zone) => this.enterZone(zone),
      save: () => this.checkpointSave(this.player, 1),
      atan2: (x, z) => this.atan2(x, z),
      turn: (from, to, rate) => this.turn(from, to, rate, 0),
      localPoint: (point, origin, r) => this.localPoint(point, origin, r, null),
      modelVertex: (obj, index) => this.modelVertex(obj, index),
    });
    // camera_follow_player's offsets (0x800564A4-B8) are never reset when a level loads: they carry on from the level
    // before, after the 256 globals
    if (carried && carried.length > 256) this.camera.setFollowState(Array.from(carried.subarray(256, 262)));
    // g_checkpoint lives on too (the main level's, while a bonus round runs)
    if (carried && carried.length > 264 && carried[262]) this.checkpoint = this.uncarry(carried.subarray(264));
    this.reloading = !!(carried && carried[263] && this.checkpoint?.level === level);
    if (this.currentZone) this.camera.start(this.currentZone, startPath);
    if ((this.global(17) | 0) === 0x600) this.demoPick();
    // level_init_objects (80011DD0): the HUD in list 1 — lives (g[7]), fruit (g[6]) and bonus tokens (g[14]); the map
    // and three other levels have none, and so do the leftover levels without GOOL entries (04)
    if (![0x19, 0x2d, 0x38, 0x39].includes(level) && (goolMap[4] ?? NULL_EID) !== NULL_EID && goolMap[4]) {
      for (const [n, subtype] of [[7, 0], [6, 1], [14, 5]]) {
        const obj = this.spawn(this.lists[1], 4, subtype, 0, 0, false);
        ram.w32(this.globals + 4 * n, obj < -0xff || obj > 0 ? obj : 0); // RAM addresses are negative as int32; errors are -1..-0xff
      }
    }
    this.levelReset(true);
    if (level === 0x19) {
      this.screens = new Screens({
        ram,
        global: (n) => this.global(n),
        setGlobal: (n, v) => ram.w32(this.globals + 4 * n, v),
        killAll: () => this.killAll(),
        // DAT_8005640C = -1 in both: the music fades back in (quitting the island map's pause screen to the title menu)
        unpause: (notify) => {
          const pauseObject = this.global(12) | 0;
          const closing = notify && this.paused && pauseObject !== 0;
          if (closing) this.sendEvent(0, pauseObject, 0xc00, 1, this.argBuffer([0]));
          if (closing || !notify) this.sound?.pause(false);
          this.paused = false;
        },
        setZone: (zone) => this.camera.start(zone, 0),
        spawnEntity: (mdat, index) => void this.spawnFromEntity(ram.r32(mdat + 0x18 + 4 * index), this.currentZone, mdat),
        setProjection: (h) => (this.projection = projectionDistance(h)),
        progressReset: () => this.progressReset(),
      });
      this.screens.start();
    }
  }

  /** progress_reset(1) (80026200): the globals of a new game (the title screen calls it). */
  private progressReset(): void {
    const g = (n: number, v: number) => this.ram.w32(this.globals + 4 * n, v);
    g(69, -1); g(108, 0); g(5, 0); g(25, 0); g(26, 0); g(27, 0); g(28, 0); g(29, 0); g(47, 1); g(63, 0); g(72, 0);
    g(67, 1); g(20, 99); g(46, 1); g(100, 0); g(101, 0); g(113, 1); g(24, this.global(31));
    // FUN_8003D1B4: the memory card file loaded or saved this session is forgotten (it also clears the 0x200-byte
    // g_entityRecords, not ported)
    this.card?.forget();
  }

  /** gool_list_foreach_postorder(gool_object_kill) over every list; in the title level the player goes too. */
  private killAll(): void {
    for (let i = 0; i < 8; i++) {
      for (let o = this.first(this.lists[i]); o; ) {
        const next = this.ram.r32(o + SIBLING);
        this.postorder(o, (t) => this.kill(t, false));
        o = next;
      }
    }
  }

  // ---------------------------------------------------------------------------------------------- level objects

  /** Spawns the objects of the zones around the current one (done every frame by tick); returns how many. */
  spawnEntities(): number {
    if (!this.zoneReady) this.enterZone(this.currentZone);
    const n = this.spawnPending();
    this.reloaded();
    return n;
  }

  /** game_loop after loading a checkpoint's level (g_nextLevelId -2): the objects are in, then checkpoint_restore. */
  private reloaded(): void {
    if (this.reloading && this.crashAlive) this.checkpointRestore();
  }

  /** Runtime flags in the zone header (+0x2DC): 1 objects spawned, 2 spawn pending, 4 entered without staggering. */
  private zoneFlags(zone: number): number {
    return this.ram.r32(this.ram.r32(zone + ITEM0) + 0x2dc);
  }
  private setZoneFlags(zone: number, v: number): void {
    this.ram.w32(this.ram.r32(zone + ITEM0) + 0x2dc, v);
  }

  /**
   * The zone part of camera_set_path (80025A60): objects of zones that stop being neighbours are despawned, and new
   * neighbours are marked for spawning. The current zone is the game camera's (before Crash exists, the viewer's).
   */
  private enterZone(zone: number): void {
    if (!zone) return;
    const old = this.zoneReady ? this.currentZone : 0;
    if (old === zone) return;
    const next = this.world.neighbours(zone);
    if (old) {
      for (const n of this.world.neighbours(old)) {
        if (next.includes(n) || !(this.zoneFlags(n) & 1)) continue;
        this.despawnZone(n);
        this.setZoneFlags(n, this.zoneFlags(n) & ~3);
      }
    }
    // the first zone is entered with everything in place; later ones stagger their crates (see entitySpawn)
    const settled = !old;
    for (const n of next) {
      let f = this.zoneFlags(n);
      if (!(f & 1)) {
        this.stackEntity = this.stackObj = 0;
        this.stackDrop = 0x19000;
        f |= 3;
      }
      this.setZoneFlags(n, settled ? f | 4 : f & ~4);
    }
    this.currentZone = zone;
    this.zoneReady = true;
    // zone_apply_visuals: g[30] = the zone's flags (header +0x2FC; 0x2000 bonus round, 0x10000 the intro's cues)
    this.ram.w32(this.globals + 4 * 30, this.zoneFlagsOf(zone));
  }

  /** The zone's flags (header +0x2FC). */
  private zoneFlagsOf(zone: number): number {
    return this.ram.r32(this.ram.r32(zone + ITEM0) + 0x2fc);
  }

  /** zone_spawn_pending_entities (80025928): spawns the entities of every neighbour zone flagged 2. */
  private spawnPending(): number {
    let spawned = 0;
    for (const zone of this.world.neighbours(this.currentZone)) {
      if (!(this.zoneFlags(zone) & 2)) continue;
      const count = this.ram.r32(this.ram.r32(zone + ITEM0) + 0x20c);
      for (let i = 0; i < count; i++) if (this.entitySpawn(zone, i) < OK) spawned++;
      this.setZoneFlags(zone, this.zoneFlags(zone) & ~2);
    }
    return spawned;
  }

  /**
   * zone_despawn_objects (8001D200 with 8001D11C): every object of the zone gets event 0x1A00 and is killed, unless it
   * is kept (mode 0x1000000, state flags 0x40000) or moved to another zone in its handler.
   */
  private despawnZone(zone: number): void {
    const ram = this.ram;
    const found: number[] = [];
    for (let i = 0; i < 8; i++) {
      for (let o = this.first(this.lists[i]); o; o = ram.r32(o + SIBLING)) this.postorder(o, (x) => found.push(x));
    }
    for (const o of found) {
      if (ram.r32(o + TAG) !== 1 || ram.r32(o + ZONE) !== zone) continue;
      if (ram.r32(o + MODE) & 0x1000000 || ram.r32(o + STATE_FLAGS) & 0x40000) continue;
      this.sendEvent(0, o, 0x1a00, 0, 0);
      if (ram.r32(o + ZONE) === zone) this.kill(o, false);
    }
  }

  /**
   * FUN_8001D264 (GOOL 0x1C sub 12 / 7): zone_despawn_object over every list for each neighbour of the current zone.
   * The zone flags stay as they are, so nothing spawns again. CardC runs it when a card screen opens, which removes
   * the level's objects (a bonus round's SAVE POINT banner among them).
   */
  private despawnNeighbours(): void {
    if (!this.currentZone) return;
    for (const n of this.world.neighbours(this.currentZone)) this.despawnZone(n);
  }

  /** The zone holding p (Crash's or the camera's), starting from the current zone's neighbours. */
  private zoneHolding(p: number[]): number {
    const near = this.world.zoneAt(this.currentZone, p);
    if (near) return near;
    return this.zones.find((z) => this.world.contains(z, p)) ?? 0;
  }

  private entitySpawn(zone: number, index: number): number {
    const ram = this.ram;
    const h = ram.r32(zone + ITEM0);
    return this.spawnFromEntity(ram.r32(zone + ITEM0 + 4 * (index + ram.r32(h + 0x204) + ram.r32(h + 0x208))), zone, zone);
  }

  /**
   * entity_spawn for one entity of `container` (its zone, or a title screen's MDAT); the object belongs to `zone`.
   */
  private spawnFromEntity(entity: number, zone: number, container: number): number {
    const ram = this.ram;
    if (!entity || ram.u8at(entity + 6) !== 3) return -0xe;
    const type = ram.u8at(entity + 0x12);
    const subtype = ram.u8at(entity + 0x13);
    const id = ram.u16(entity + 8);
    // Crash (type 0, IDs 1-4, or the riding types 0x2C/0x30 subtype 0) takes the player object, once
    const isCrash = type === 0 || (id !== 0 && id < 5) || ((type === 0x2c || type === 0x30) && subtype === 0);
    if (isCrash && this.crashAlive) return -0xe;
    // Crates (type 0x22) stacked straight above the previous crate entity sit on it; every gone crate below drops
    // the ones above by a crate height (0x19000).
    let below = 0;
    if (type === 0x22) {
      const prev = this.stackEntity;
      const d = (o: number, add = 0) => Math.abs(ram.s16(entity + o) - (ram.s16(prev + o) + add));
      if (!prev || d(0x14) > 9 || d(0x18) > 9 || d(0x16, 100) > 9) {
        this.stackDrop = 0x19000;
        this.stackObj = 0;
      }
      below = this.stackObj;
      this.stackEntity = entity;
    }
    const flags = this.entityFlags + 4 * (id & 0xfff);
    if (ram.r32(flags) & 3) {
      if (type === 0x22) this.stackDrop += 0x19000;
      return -0xe;
    }
    const obj = isCrash ? this.player : this.freeObject(false);
    if (!obj) return -0x16;
    ram.w32(entity, container); // the game keeps the entity's zone (or MDAT) in its first word (entity_path_eval reads it)
    this.link(obj, this.lists[isCrash ? 6 : 3]);
    ram.w32(obj + STATUS, 3);
    const r = this.objectInit(obj, type, subtype, 0, 0);
    if (r > OK) {
      if (isCrash) this.unlink(obj);
      else this.link(obj, this.lists[8]);
      ram.w32(obj + TAG, isCrash ? 1 : 0);
      return r;
    }
    ram.w32(flags, ram.r32(flags) | 1);
    ram.w32(obj + ENTITY_ID, id << 8);
    ram.w32(obj + ZONE, zone);
    this.copyLight(obj, zone, isCrash);
    if (isCrash) {
      this.crashAlive = true;
      // the title screen sets this when a game starts; in the title level the player is a menu or the map's Crash
      if (this.level !== 0x19) ram.w32(this.globals + 4 * 17, PLAYING);
    }
    // gool_object_spawn saves it unless a level is loading (g_nextLevelId -2 while a checkpoint's level reloads)
    const spawnedCrash = isCrash && this.checkpoint?.level !== this.level && !this.reloading && this.level !== 0x19;
    ram.w32(obj + ENTITY, entity);
    ram.w32(obj + PATH_LEN, ram.u16(entity + 10) << 8);
    if (!(ram.u16(entity + 4) & 1)) {
      for (let a = 0; a < 3; a++) ram.w32(obj + ROT + 4 * a, ram.s16(entity + 0xc + 2 * a));
    }
    for (let a = 0; a < 3; a++) ram.w32(obj + VEC5 + 4 * a, ram.s16(entity + 0xc + 2 * a) << 8);
    const p = [0, 0, 0];
    this.pathEval(obj, 0, p);
    for (let a = 0; a < 3; a++) ram.w32(obj + POS + 4 * a, p[a]);
    // the level's first checkpoint is where Crash starts
    if (spawnedCrash) this.checkpointSave(obj, 1);
    const item0 = ram.r32(ram.r32(obj + ENTRY) + ITEM0);
    if (ram.r32(item0 + 4) === 0x300) this.link(obj, this.lists[4]);
    if (ram.r32(item0) === 0x22) {
      // crates: vel.x links the crate below, vel.y the one above
      ram.w32(obj + VEL, below);
      ram.w32(obj + VEL + 4, 0);
      if (below) ram.w32(below + VEL + 4, obj);
      ram.w32(obj + POS + 4, ram.r32(obj + POS + 4) + 0x19000 - this.stackDrop);
      this.stackObj = obj;
      if (!(this.zoneFlags(zone) & 4)) {
        // crates of a zone entered later start a few frames apart
        const wait = ((ram.r32(obj + POS + 8) >> 4) ^ ram.r32(obj + POS)) & 7;
        ram.w32(obj + LOCK, wait);
        if (wait) ram.w32(obj + MODE, ram.r32(obj + MODE) | 0x10000000);
      }
    }
    return obj;
  }

  /** Every live object that has something to draw. */
  views(): ObjectView[] {
    const out: ObjectView[] = [];
    const ram = this.ram;
    const visit = (obj: number) => {
      for (let o = obj; o; o = ram.r32(o + SIBLING)) {
        if (ram.r32(o + TAG) !== 1) continue;
        const record = ram.r32(o + ANIM);
        if (record && !(ram.r32(o + MODE) & 0x100) && ram.r32(o + STATUS) === 3 && this.drawn(o)) {
          const v = (off: number) => [0, 1, 2].map((a) => ram.r32(o + off + 4 * a));
          const kind = ram.u8at(record);
          const mode = ram.r32(o + MODE);
          let text: ObjectView["text"];
          if (kind === 4) {
            // text_draw (8001E7D8): the font is item 5 word (effect >> 8), or the record's own; printf takes 4 stack values
            const font = ram.r32(o + EFFECT) >>> 8 || ram.r32(record + 8);
            const sp = ram.r32(o + SP);
            text = {
              font: ram.r32(ram.r32(o + ENTRY) + ITEM5) + 4 * font,
              args: [8, 12, 16, 20].map((d) => ram.r32(sp - d)),
              colors: Array.from({ length: 12 }, (_, i) => ram.s16(o + 0x48 + 2 * i)),
            };
          }
          out.push({
            id: o,
            kind,
            record,
            eid: kind === 4 ? 0 : ram.eidAt(record + 4),
            frame: ram.r32(o + ANIM_FRAME) >>> 8,
            position: v(POS).map((x) => x / 256),
            rotation: v(ROT),
            scale: v(SCALE).map((x) => x / 4096),
            screen: (mode & 0x200) !== 0,
            cvtx: kind === 1 && ram.r32(ram.entry(ram.eidAt(record + 4)) + 8) === 0x14,
            centred: (mode & 0x400) !== 0,
            orderBias: ram.r32(o + 0x138) | 0,
            light: this.objectLight(o, mode),
            player: o === this.player,
            ownLight: (mode & 0x400) !== 0,
            text,
          });
        }
        visit(ram.r32(o + CHILD));
      }
    };
    for (let i = 0; i < 8; i++) visit(ram.r32(this.lists[i] + 4));
    return out;
  }

  /**
   * One 30 Hz game frame: every object runs its scripts and physics (gool_update_all). `camera` is in world units,
   * `yaw` in radians (the viewer's), `buttons` the held pad bits (PAD), `view` the camera the frame is drawn with
   * (without it, a level camera looking along -z at that yaw).
   */
  tick(camera: number[], yaw = 0, buttons = 0, view: ScreenView | null = null): void {
    const ram = this.ram;
    this.eye = [...camera];
    this.view = view;
    // game_loop: a recording waiting to start begins once g_player is set at the top of the loop. Crash is spawned
    // later in the loop (zone_spawn_pending_entities), so he has one ordinary frame first: his init spawns Aku Aku
    // and enters warp_in, and then checkpoint_restore's event 0x1300 reaches them both
    if (this.demoPending && this.crashAlive && this.crashUpdated && this.nextLevel === -1) this.demoStart();
    if (this.staleButtons === -1) this.staleButtons = buttons;
    this.staleButtons &= buttons;
    buttons &= ~this.staleButtons;
    // pad_update: up cancels down, left cancels right; "pressed" leaves out L3/R3 (0x600)
    let held = buttons;
    if (held & PAD.UP) held &= ~PAD.DOWN;
    if (held & PAD.LEFT) held &= ~PAD.RIGHT;
    if (this.demoMode === 2) {
      held = this.demoPad(held);
      // gool_update_all: g_frameCount = the frame's clock / 0x22, and a recording's clock is its time stamps
      this.frameCount = Math.floor((this.demoStamp >>> 0) / 0x22);
    }
    else if (this.demoMode === 3) held = 0;
    this.padPrevHeld = this.padHeld;
    this.padPrevPressed = this.padPressed;
    this.padHeld = held;
    this.padPressed = ~this.padPrevHeld & held & 0xf9ff;
    // game_loop: a pending level switch stops this level (the page loads the next one); g_gameMode 0x200 (Game Over),
    // 0x300 and 0x400 (level ends) go back to the title level
    if (this.nextLevel === -1 && this.level !== 0x19 && [0x200, 0x300, 0x400].includes(this.global(17) | 0)) this.nextLevel = 0x19;
    if (this.nextLevel !== -1) return;
    // Start toggles the pause (not on the title, 2D and special levels, unless g[74] allows it)
    if (this.padPressed & PAD.START && this.crashAlive && !this.demoMode) this.togglePause();
    // g[15], the camera's yaw: the viewer's, or in the title level the game camera's (the island map turns with it);
    // 0 under zone flag 0x1000, whose objects are seen without yaw (objectCamera)
    if (this.specialView()) this.cameraYaw = 0;
    else this.cameraYaw = this.screens ? this.camera.rotation[1] & 0xfff : Math.round((yaw / Math.PI) * 2048) & 0xfff;
    ram.w32(this.globals + 4 * 15, this.cameraYaw);
    for (let a = 0; a < 3; a++) ram.w32(this.globals + 4 * (37 + a), Math.round(camera[a] * 256));
    if (!this.crashAlive) {
      for (let a = 0; a < 3; a++) ram.w32(this.player + POS + 4 * a, Math.round(camera[a] * 256));
      ram.w32(this.player + FRAME_UPDATED, this.frameCount);
    }
    // objects live in the zones around the game camera (camera_update, before the objects), or the viewer's camera
    // before Crash exists
    if (!this.zoneReady) this.enterZone(this.currentZone);
    // game_loop: zone_spawn_pending_entities runs before camera_update, so zones the camera enters this frame spawn
    // their objects next frame
    this.spawnPending();
    this.reloaded();
    if (this.crashAlive && this.camera.path) {
      if (!this.paused) this.camera.update();
      // g[37..39]: camera_update leaves the game camera's position there for the scripts, whatever the view
      for (let a = 0; a < 3; a++) ram.w32(this.globals + 4 * (37 + a), this.camera.position[a] | 0);
      // a recording steers by the game camera's yaw of this frame (g[15] after camera_update), whatever the view
      if (this.demoMode === 2 && !this.specialView()) {
        this.cameraYaw = this.camera.rotation[1] & 0xfff;
        ram.w32(this.globals + 4 * 15, this.cameraYaw);
      }
    } else if (!this.screens) {
      const at = this.crashAlive ? ram.r32(this.player + ZONE) : this.zoneHolding(camera.map((v) => Math.round(v * 256)));
      if (at) this.enterZone(at);
    }
    // gool_update_all (8001D5EC); g[79] = g_gameTimer for the scripts (Upstream's spinning leaves ride their paths by it)
    this.solids.length = 0;
    ram.w32(this.globals + 4 * 79, this.gameTimer);
    this.drawMask = this.global(9);
    for (let i = 0; i < 8; i++) this.listForeach(this.lists[i], (o) => this.objectUpdate(o, !this.paused));
    this.crashUpdated = this.crashAlive;
    this.screens?.render();
    if (this.nextLevel !== -1) this.broadcastAll(0x2900); // the level is about to close
    if (!this.paused && this.drawMask & 0x1000) this.gameTimer++;
    this.sound?.frame();
    this.frameEnd();
    this.frameCount++;
  }

  /** gool_broadcast_event(0, event): every object hears it. */
  private broadcastAll(event: number): void {
    const ram = this.ram;
    for (let i = 0; i < 8; i++) {
      for (let o = this.first(this.lists[i]); o; ) {
        const next = ram.r32(o + SIBLING);
        this.postorder(o, (t) => this.broadcastTo(t, 0, event, 0, 0, 0));
        o = next;
      }
    }
  }

  /**
   * game_loop's pause: pausing spawns the pause screen (DispC subtype 4) in list 7 as g[12]; unpausing sends it event
   * 0xC (its script then clears g[12]). Not in levels 0x19, 0x2D, 0x38 unless g[74] >= 1, never while g[74] = -1.
   */
  private togglePause(): void {
    const ram = this.ram;
    const g74 = this.global(74) | 0;
    if (([0x19, 0x2d, 0x38].includes(this.level) || g74 === -1) && g74 < 1) return;
    this.paused = !this.paused;
    this.sound?.pause(this.paused);
    const pauseObject = this.global(12) | 0;
    if (!this.paused) {
      if (pauseObject) {
        this.sendEvent(0, pauseObject, 0xc00, 1, this.argBuffer([0]));
        ram.w32(this.globals + 4 * 12, 0);
      }
    } else if (!pauseObject) {
      const obj = this.spawn(this.lists[7], 4, 4, 0, 0, false);
      if (obj > -0x100 && obj <= 0) this.paused = false;
      else ram.w32(this.globals + 4 * 12, obj);
    }
  }

  /**
   * The game-side part of frame_end (80016E5C): the screen fade, g[106] (positive: fading in from black by g[107] a
   * frame; below -2: fading out toward black, then -2; -1/-2: black), and g_updateMask = g_updateMaskNext.
   */
  private frameEnd(): void {
    const g = (n: number) => this.ram.r32(this.globals + 4 * n) | 0;
    let fade = g(106);
    let black = 0;
    if (fade > 0) {
      fade -= g(107);
      black = fade;
    } else if (fade < -2) {
      fade += g(107);
      black = fade + 0x100;
      if (fade === 0 && !(g(9) & 0x200000)) fade = -2;
    } else if (fade < 0) {
      fade = -1;
      black = 0x100;
    }
    this.ram.w32(this.globals + 4 * 106, fade);
    this.fade = Math.max(0, Math.min(0x100, black)) / 0x100;
    this.ram.w32(this.globals + 4 * 9, g(4));
    this.card?.update(this.cardHost);
  }

  /** What the memory card driver reads and writes: globals, the slot names (g[80]) and the slot icons (g[81]). */
  private readonly cardHost: CardHost = {
    global: (n) => this.global(n),
    setGlobal: (n, v) => this.ram.w32(this.globals + 4 * n, v),
    setText: (index, text) => this.cardText(index, text),
    putImage: (frame, palette, pixels) => {
      for (const [mode, data] of [[2, palette], [1, pixels]] as const) {
        const r = data && this.spriteRect(this.global(81), frame, mode);
        if (!r || !data) continue;
        for (let y = 0; y < r.h; y++) r.page.set(data.subarray(2 * r.w * y, 2 * r.w * (y + 1)), 512 * (r.y + y) + 2 * r.x);
        this.pageEdits.add(r.page);
      }
    },
    getImage: (frame) => {
      const read = (mode: 1 | 2) => {
        const r = this.spriteRect(this.global(81), frame, mode);
        const out = new Uint8Array(mode === 2 ? 32 : 128);
        for (let y = 0; r && y < r.h && 2 * r.w * (y + 1) <= out.length; y++) {
          out.set(r.page.subarray(512 * (r.y + y) + 2 * r.x, 512 * (r.y + y) + 2 * (r.x + r.w)), 2 * r.w * y);
        }
        return out;
      };
      return { palette: read(2), pixels: read(1) };
    },
    progressReset: () => this.progressReset(),
  };

  /**
   * FUN_8001A754: 40 characters over string `index` of the text record at g[80] (the strings follow its 12-byte head),
   * mapped as the game does: 7 bits, control characters to spaces, { } to ( ), ~ to {, % to }; padded with spaces.
   */
  private cardText(index: number, text: string): void {
    const ram = this.ram;
    const rec = this.global(80);
    if (!rec) return;
    let p = rec + 12;
    for (let n = 0; n < index; p++) if (!ram.u8at(p)) n++;
    for (let k = 0; k < 40; k++) {
      let c = k < text.length ? text.charCodeAt(k) & 0x7f : 0x20;
      if (c < 0x20) c = 0x20;
      c = ({ 0x7b: 0x28, 0x7d: 0x29, 0x7e: 0x7b, 0x25: 0x7d } as Record<number, number>)[c] ?? c;
      ram.w8(p + k, c);
    }
  }

  /**
   * FUN_8001A5F4: where frame `frame` of sprite record `rec` keeps its pixels (mode 1) or palette (mode 2) inside its
   * texture page: halfword column x, row y, width w in halfwords, height h.
   */
  private spriteRect(rec: number, frame: number, mode: 1 | 2): { page: Uint8Array; x: number; y: number; w: number; h: number } | null {
    const ram = this.ram;
    if (!rec) return null;
    const kind = ram.u8at(rec);
    const f = kind === 2 ? rec + 8 * frame + 8 : kind === 5 ? rec + 16 * frame + 12 : 0;
    const page = f ? this.nsf.textures.get(ram.eidAt(rec + 4)) : undefined;
    if (!f || !page) return null;
    const info = ram.r32(f + 4);
    const fourBit = ((info >>> 20) & 3) === 0;
    if (mode === 2) return { page, x: (ram.u8at(f + 3) & 0xf) << 4, y: (info >>> 6) & 0x7f, w: fourBit ? 16 : 256, h: 1 };
    const t = this.trig.uvTemplates;
    const template = (info >>> 22) * 8;
    const width = t ? t[template + 2] + 1 : 16;
    return { page, x: (info >>> 12) & 0xfe, y: (info & 0x1f) << 2, w: fourBit ? width >> 2 : width >> 1, h: t ? t[template + 5] + 1 : 16 };
  }

  /**
   * gool_object_update's g_updateMask test (8001DA0C): bit 8 lets objects run at all, then per category 0x100 → 0x20,
   * 0x200 → 0x100, 0x300/0x500/0x600 → 0x80, 0x400 → 0x400; objects with mode 0x2000000 or state flags 0x20000 run
   * while bit 0x8000 is set. `always`: the object runs even while paused (the pause screens, DispC subtypes 4 and 7).
   */
  private updateGate(obj: number): { go: number; always: boolean } {
    const ram = this.ram;
    const mask = this.global(9);
    if (!(mask & 8)) return { go: 0, always: false };
    if ((ram.r32(obj + MODE) & 0x2000000 || ram.r32(obj + STATE_FLAGS) & 0x20000) && mask & 0x8000) return { go: 1, always: false };
    const item0 = ram.r32(ram.r32(obj + ENTRY) + ITEM0);
    const category = ram.r32(item0 + 4);
    if (category === 0x300 || category === 0x500 || category === 0x600) return { go: mask & 0x80, always: false };
    if (category === 0x100) return { go: mask & 0x20, always: false };
    if (category === 0x400) return { go: mask & 0x400, always: false };
    if (category === 0x200) {
      const subtype = ram.r32(obj + SUBTYPE);
      return { go: mask & 0x100, always: ram.r32(item0) === 4 && (subtype === 4 || subtype === 7) };
    }
    return { go: 8, always: false };
  }

  /**
   * Its drawing test: g_updateMask bit 4, then per category 0x100 → 0x10, 0x200 → 0x200, 0x300/0x500/0x600 → 0x40,
   * 0x400 → 0x800; mode 0x2000000 or state flags 0x20000 with bit 0x4000.
   */
  private drawn(obj: number): boolean {
    const ram = this.ram;
    const mask = this.drawMask;
    if (!(mask & 4)) return false;
    if ((ram.r32(obj + MODE) & 0x2000000 || ram.r32(obj + STATE_FLAGS) & 0x20000) && mask & 0x4000) return true;
    const category = ram.r32(ram.r32(ram.r32(obj + ENTRY) + ITEM0) + 4);
    if (category === 0x300 || category === 0x500 || category === 0x600) return (mask & 0x40) !== 0;
    if (category === 0x100) return (mask & 0x10) !== 0;
    if (category === 0x200) return (mask & 0x200) !== 0;
    if (category === 0x400) return (mask & 0x800) !== 0;
    return false;
  }

  /** How dark the screen fade makes the picture this frame: 0 none, 1 black. */
  screenFade(): number {
    return this.fade;
  }

  // ---------------------------------------------------------------------------------------------- checkpoints

  /**
   * checkpoint_save (80026460; GOOL 0x1C sub 12 / 0, a checkpoint crate opening; also Crash's first spawn and the end of
   * a scripted camera path, with `flag` 1): Crash's place (the crate's, or g[102-104] once a checkpoint crate is
   * set), unturned, and the camera's zone, path and progress. Not in bonus rounds (zone flag 0x2000).
   */
  private checkpointSave(obj: number, flag: number): void {
    const ram = this.ram;
    const zone = this.camera.zone || this.currentZone;
    if (!zone || ram.r32(ram.r32(zone + ITEM0) + 0x2fc) & 0x2000) return;
    const crash = Array.from({ length: 9 }, (_, i) => ram.r32(this.player + POS + 4 * i));
    if (!(ram.r32(obj + MODE) & 0x200)) for (let a = 0; a < 3; a++) crash[a] = ram.r32(obj + POS + 4 * a);
    const entity = this.global(69) | 0;
    if (entity !== -1 && entity !== 0) for (let a = 0; a < 3; a++) crash[a] = this.global(102 + a);
    crash[3] = crash[4] = crash[5] = 0;
    this.checkpoint = {
      crash, zone, path: this.camera.pathIndex(), progress: this.camera.progress, flag, boxes: this.global(62),
      level: this.level, flags: Int32Array.from({ length: CARRY_FLAGS }, (_, i) => this.ram.r32(this.entityFlags + 4 * i)),
    };
  }

  /**
   * checkpoint_restore (80026650; GOOL 0x1C sub 12 / 1, at the end of every death state, before the warp-in): every
   * object hears event 0x13, the zones around are emptied, the camera goes back to the checkpoint's path with flags 1
   * (every entity may spawn again: broken crates come back), and Crash goes back to the checkpoint's place.
   * A checkpoint saved in another level (Crash dies in, or finishes, a bonus round) loads that level instead
   * (g_nextLevelId -2); once its objects are in, the restore runs again (DAT_800564A0 set): the entity flags and the
   * box count come back as saved, the camera keeps them, and it costs no try.
   */
  private checkpointRestore(cp = this.checkpoint): void {
    const ram = this.ram;
    if (!cp || !this.crashAlive) return;
    if (cp.level !== this.level) {
      this.nextLevel = cp.level;
      this.reloadRequested = true;
      return;
    }
    const reload = this.reloading;
    this.reloading = false;
    const g = (n: number, v: number) => ram.w32(this.globals + 4 * n, v);
    g(60, 0);
    for (let i = 0; i < 8; i++) {
      for (let o = this.first(this.lists[i]); o; ) {
        const next = ram.r32(o + SIBLING);
        this.postorder(o, (t) => this.broadcastTo(t, 0, 0x1300, 0, 0, 0));
        o = next;
      }
    }
    if (this.zoneReady && this.currentZone) {
      for (const n of this.world.neighbours(this.currentZone)) {
        if (!(this.zoneFlags(n) & 1)) continue;
        this.despawnZone(n);
        this.setZoneFlags(n, this.zoneFlags(n) & ~3);
      }
    }
    this.zoneReady = false; // g_currentZone = 0: the checkpoint's zone is entered as a first zone, everything in place
    if (reload && cp.flags) {
      // the saved flags; the checkpoint crate's entity (g[69]) is open (8) and not gone; nothing is spawned (bit 0)
      cp.flags.forEach((v, i) => ram.w32(this.entityFlags + 4 * i, v));
      const entity = this.global(69) | 0;
      if (entity !== -1) {
        const at = this.entityFlags + 4 * (entity >> 8);
        ram.w32(at, (ram.r32(at) & ~2) | 8);
      }
      for (let i = 0; i < CARRY_FLAGS; i++) ram.w32(this.entityFlags + 4 * i, ram.r32(this.entityFlags + 4 * i) & ~1);
    } else {
      // camera_set_path with flags & 1: entity flags 2 (gone) and 4 are cleared
      for (let i = 0; i < 4096; i++) ram.w32(this.entityFlags + 4 * i, ram.r32(this.entityFlags + 4 * i) & ~6);
    }
    this.camera.restart(cp.zone, cp.path, cp.progress);
    if (!this.zoneReady) this.enterZone(cp.zone);
    const o = this.player;
    cp.crash.forEach((v, i) => ram.w32(o + POS + 4 * i, v));
    ram.w32(o + ZONE, this.currentZone);
    ram.w32(o + FRAME_LANDED, 0);
    this.setVec(o + VEL, [0, 0, 0]);
    ram.w32(o + SPEED, 0);
    ram.w32(o + HEADING, ram.r32(o + ROT + 4));
    const collider = ram.r32(o + COLLIDER);
    if (collider) {
      ram.w32(collider + COLLIDER, 0);
      ram.w32(o + COLLIDER, 0);
    }
    this.gameTimer = 0;
    g(2, 0);
    g(4, 0xffff);
    if (!reload) {
      g(5, this.global(5) + 0x100); // tries; Ripper Roo skips his intro once it is set
      g(108, cp.flag ? 0 : this.global(108) + 0x100);
    }
    this.restores++;
    this.levelReset(false);
    // the boxes broken up to the checkpoint (one less when a checkpoint crate set it: it counts again when it opens)
    if (reload) g(62, cp.boxes - ((this.global(69) | 0) !== -1 ? 0x100 : 0));
  }

  /**
   * FUN_800262dc: the resets shared by the level start (level_init_objects, `start`) and checkpoint_restore. At the
   * start some levels also get an object of their own in list 3. The screen fades in from black.
   */
  private levelReset(start: boolean): void {
    const g = (n: number, v: number) => this.ram.w32(this.globals + 4 * n, v);
    const own: Record<number, [number, number]> = { 5: [9, 4], 0x14: [0x17, 6], 0x16: [0x17, 6], 0x17: [0x27, 4], 0x22: [0x35, 0xd], 0x2e: [0x35, 0xd] };
    if (start && own[this.level]) {
      const obj = this.spawn(this.lists[3], own[this.level][0], own[this.level][1], 0, 0, true);
      if (this.level === 0x17) g(8, obj < -0xff || obj > 0 ? obj : 0);
    }
    if (![5, 0xe, 0x14, 0x16, 0x17, 0x22, 0x2e, 0x28, 0x2a].includes(this.level)) g(8, 0);
    g(67, 1); g(62, 0); g(65, 0); g(66, 0); g(74, 0);
    if (this.demoMode !== 2) g(76, 0); // the demo's DEMO sign stays
    this.world.reset(); // move_with_collision(0, 0, 0)
    g(107, 0x20);
    if ((this.global(17) | 0) !== 0x600) g(106, 0x120);
  }

  // ---------------------------------------------------------------------------------------------------- demos

  /**
   * FUN_8002EABC (the level opening in game mode 0x600): the level's recording (PBAK, named pb<n><level>B) waits to
   * start; a level without one ends the demo mode (g_gameMode 0) unless it is the title.
   */
  private demoPick(): void {
    const all = [...this.nsf.entries.values()].filter((e) => e.type === 19);
    if (!all.length) {
      if (this.level !== 0x19) this.ram.w32(this.globals + 4 * 17, 0);
      return;
    }
    // the game picks pb<n> with n random below the count; every level has just pb0
    const item = (all.find((e) => entryName(e.eid)[2] === "0") ?? all[0]).items[0];
    this.demo = new DataView(item.buffer, item.byteOffset, item.byteLength);
    this.demoPending = true;
    this.demoMode = 3;
  }

  /**
   * demo_start (8002E98C): the DEMO sign (DispC subtype 8 in list 1), then the recording's state: +4 random seed,
   * +0xC game timer, +0x50C the last frame's time stamp, +0x510 Crash's box (object +0x08-+0x1F), and +0x10 a
   * checkpoint to restore (Crash's place, the camera's zone, path and progress).
   */
  private demoStart(): void {
    const d = this.demo!;
    const w = (at: number) => d.getInt32(at, true);
    this.demoPending = false;
    this.spawn(this.lists[1], 4, 8, 2, this.argBuffer([0x8e7, 0x4e19]), true);
    this.demoMode = 2;
    this.demoRecord = 0;
    this.seed = w(4) >>> 0;
    this.gameTimer = w(0xc);
    this.demoStamp = w(0x50c);
    for (let i = 0; i < 6; i++) this.ram.w32(this.player + BOX + 4 * i, w(0x510 + 4 * i));
    this.ram.w32(this.globals + 4 * 69, -1);
    const cp = (i: number) => w(0x10 + 4 * i);
    const zone = this.ram.entry(cp(9) >>> 0);
    if (!zone) return;
    const crash = Array.from({ length: 9 }, (_, i) => cp(i));
    this.checkpointRestore({ crash, zone, path: cp(10), progress: cp(11), flag: cp(13), boxes: cp(0x13e), level: this.level, flags: null });
  }

  /**
   * pad_update (800167A4) while a recording plays: pad 1 is the next record's buttons (records at +0x52C: time stamp,
   * buttons; the count at +0). The frame's time is the first record's +0x528, then the gap between stamps as frame_end
   * measures it. Any of Triangle, Circle, X, Square, Select or Start (0x9F0) or the last record ends the recording:
   * the DEMO sign (g[76]) hears event 0xE00 (it then goes back to the title).
   */
  private demoPad(real: number): number {
    const d = this.demo!;
    const at = 0x52c + 8 * this.demoRecord;
    if (this.demoRecord === 0) this.dt = d.getInt32(0x528, true);
    else {
      const stamp = d.getInt32(at, true);
      this.dt = frameTime(stamp - this.demoStamp);
      this.demoStamp = stamp;
    }
    const held = d.getUint32(at + 4, true);
    this.demoRecord++;
    if (real & 0x9f0 || this.demoRecord >= d.getInt32(0, true)) {
      const sign = this.global(76) | 0;
      this.demoMode = sign ? 3 : 0;
      if (sign) this.sendEvent(0, sign, 0xe00, 1, this.argBuffer([0]));
      this.dt = 34;
    }
    this.ram.w32(this.globals + 4 * 43, 0x11); // frame_end: g_frameTicks in a demo
    return held;
  }

  /** Crash's position (world units), heading (4096 = a full turn) and state, or null when he is not in the level. */
  crash(): { position: number[]; heading: number; state: number; grounded: boolean } | null {
    if (!this.crashAlive || this.screens) return null; // the title level's player is a menu or the map's Crash
    const ram = this.ram;
    const o = this.player;
    return {
      position: [0, 1, 2].map((a) => ram.r32(o + POS + 4 * a) / 256),
      heading: ram.r32(o + ROT + 4),
      state: ram.r32(o + STATE),
      grounded: (ram.r32(o + FLAGS) & 1) !== 0,
    };
  }

  /**
   * The dark levels' light (world_atmosphere_update, 0x28 / 0x2A): at Aku Aku (g[16]) or else Crash, on while g[54]
   * is set. Null without either.
   */
  darkSource(): { position: number[]; on: number; restores: number } | null {
    const obj = this.global(16) || this.player;
    if (!obj) return null;
    return { position: [0, 1, 2].map((a) => this.ram.r32(obj + POS + 4 * a) / 256), on: this.global(54), restores: this.restores };
  }

  /** Live objects, for tests and tools: address, entry name, state, subtype and position (world units). */
  objects(): { id: number; entry: string; state: number; subtype: number; position: number[] }[] {
    const ram = this.ram;
    const out: { id: number; entry: string; state: number; subtype: number; position: number[] }[] = [];
    for (let i = 0; i < 8; i++) {
      this.treeFind(this.lists[i], (o) => {
        if (ram.r32(o + TAG) === 1 && ram.r32(o + ENTRY) && o !== this.player) {
          out.push({
            id: o,
            entry: entryName(ram.r32(ram.r32(o + ENTRY) + 4)),
            state: ram.r32(o + STATE),
            subtype: ram.r32(o + SUBTYPE),
            position: this.vec(o + POS).map((v) => v / 256),
          });
        }
        return 0;
      });
    }
    return out;
  }

  /** Object entities of every zone, for tests and tools: GOOL entry name, subtype and first path point (world units). */
  entities(): { entry: string; subtype: number; position: number[] }[] {
    const ram = this.ram;
    const out: { entry: string; subtype: number; position: number[] }[] = [];
    for (const zone of this.zones) {
      const h = ram.r32(zone + ITEM0);
      const box = ram.r32(zone + ITEM1);
      const shift = ram.r32(zone + 8) === 7 ? 2 : 0;
      for (let i = 0; i < ram.r32(h + 0x20c); i++) {
        const entity = ram.r32(zone + ITEM0 + 4 * (i + ram.r32(h + 0x204) + ram.r32(h + 0x208)));
        if (!entity || ram.u8at(entity + 6) !== 3) continue;
        const eid = ram.r32(this.header + 0x14 + 4 * ram.u8at(entity + 0x12));
        out.push({
          entry: eid === NULL_EID ? "?" : entryName(eid),
          subtype: ram.u8at(entity + 0x13),
          position: [0, 1, 2].map((a) => (ram.s16(entity + 0x14 + 2 * a) << shift) + ram.r32(box + 4 * a)),
        });
      }
    }
    return out;
  }

  /** The title screen's tile picture to draw this frame (its MDAT entry's EID and scroll), or null. */
  picture(): { eid: number; scroll: number[] } | null {
    const p = this.screens?.picture();
    return p ? { eid: this.ram.r32(p.mdat + 4) >>> 0, scroll: p.scroll } : null;
  }

  /**
   * The screen is cleared to the zone's colour this frame (g_updateMask 0x2000, frame_end); without it, to black (the
   * memory card screens turn it off along with the world).
   */
  skyCleared(): boolean {
    return (this.drawMask & 0x2000) !== 0;
  }

  /** The world geometry is drawn this frame (g_updateMask bit 1, game_loop). */
  worldShown(): boolean {
    return (this.drawMask & 1) !== 0;
  }

  /** g_gameTimer: frames of unpaused play, the clock of the world's texture animations. */
  timer(): number {
    return this.gameTimer;
  }

  /** The MIDI entry (EID) the current zone plays (zone header +0x304; NULL_EID for none), or 0 without a zone. */
  musicRef(): number {
    const zone = this.camera.zone || this.currentZone;
    if (!zone || !this.zoneReady) return 0;
    const ref = this.ram.r32(this.ram.r32(zone + ITEM0) + 0x304);
    // a resolved reference points at the entry, whose EID is at +4
    return ref & 1 ? ref : ref < 0 ? this.ram.r32(ref + 4) : NULL_EID;
  }

  /** A world point (x.8) in the camera's space (x.8): x right, y up, z forward (FUN_800248A0, for the sound's pan). */
  viewPoint(p: number[]): number[] {
    const v = this.view ?? this.defaultView();
    const eye = v.eye ?? this.eye;
    const rel = p.map((x, i) => x / 256 - eye[i]);
    const dot = (a: number[]) => a[0] * rel[0] + a[1] * rel[1] + a[2] * rel[2];
    return [v.right, v.up, v.forward].map((a) => Math.round(dot(a) * 256));
  }

  /** The level camera the viewer stands for when it gives no view: looking along -z, turned by the yaw. */
  private defaultView(): ScreenView {
    const yaw = (this.cameraYaw / 2048) * Math.PI;
    return {
      right: [Math.cos(yaw), 0, -Math.sin(yaw)],
      up: [0, 1, 0],
      forward: [-Math.sin(yaw), 0, -Math.cos(yaw)],
      focal: 1 / Math.tan((25 * Math.PI) / 180),
    };
  }

  /** EID of the zone the camera is in (g_currentZone), or 0. */
  zoneEid(): number {
    const zone = this.camera.zone || this.currentZone;
    return zone ? this.ram.r32(zone + 4) >>> 0 : 0;
  }

  /**
   * The map nodes the level circles light up for (FUN_8001A460 with g[73] and g[75]): node n < 32 by bit n of g[73],
   * the others by g[75]; node -1 is bit 31.
   */
  nodeReached(node: number): boolean {
    const word = node < 32 ? this.global(73) : this.global(75);
    return ((word >>> ((node < 32 ? node : node - 32) & 31)) & 1) !== 0;
  }

  /** Is this object still alive? */
  alive(id: number): boolean {
    return this.ram.r32(id + TAG) === 1;
  }

  /** All 256 globals, then the camera's follow offsets, to carry into the next level. */
  globalWords(): Int32Array {
    const cp = this.checkpoint;
    return Int32Array.from([
      ...Array.from({ length: 256 }, (_, n) => this.global(n)),
      ...this.camera.followState(),
      cp ? 1 : 0,
      this.reloadRequested ? 1 : 0,
      ...(cp ? this.carry(cp) : []),
    ]);
  }

  /** g_checkpoint as words for the next level: level, zone EID, path, progress, flag, boxes, Crash's 9, entity flags. */
  private carry(cp: Checkpoint): number[] {
    const zone = cp.zone ? this.ram.r32(cp.zone + 4) | 0 : cp.zoneEid ?? 0;
    return [cp.level, zone, cp.path, cp.progress, cp.flag, cp.boxes, ...cp.crash, ...(cp.flags ?? new Int32Array(CARRY_FLAGS))];
  }

  private uncarry(w: Int32Array): Checkpoint {
    const level = w[0];
    const zoneEid = w[1] >>> 0;
    return {
      level, zoneEid, path: w[2], progress: w[3], flag: w[4], boxes: w[5], crash: Array.from(w.subarray(6, 15)),
      zone: level === this.level ? this.ram.entry(zoneEid) : 0,
      flags: Int32Array.from(w.subarray(15, 15 + CARRY_FLAGS)),
    };
  }

  /** g[n], the game's globals. */
  global(n: number): number {
    return this.ram.r32(this.globals + 4 * n);
  }

  /** Puts Crash at p (world units) with no speed, in the zone holding p. */
  placeCrash(p: number[]): void {
    if (!this.crashAlive) return;
    const q = p.map((v) => Math.round(v * 256));
    this.setVec(this.player + POS, q);
    this.setVec(this.player + VEL, [0, 0, 0]);
    const zone = this.zoneHolding(q) || this.zones.find((z) => this.world.contains(z, q)) || 0;
    if (zone) this.ram.w32(this.player + ZONE, zone);
    this.camera.seat(this.zones);
  }

  /** The game camera's place (world units) and angles (pitch, yaw, roll; 4096 to a turn), once Crash is in the level. */
  gameCamera(): { position: number[]; rotation: number[] } | null {
    if ((!this.crashAlive && !this.screens) || !this.camera.path) return null;
    return { position: this.camera.position.map((v) => v / 256), rotation: [...this.camera.rotation] };
  }

  /**
   * The separate view the objects are drawn with in zones with flag 0x1000 (Cortex's airship, level 0x1F): the world
   * (the burning castle) turns with the game camera around its ring of paths, while Crash, Cortex and the deck are seen
   * from a fixed place. camera_setup_matrices (80017A14) then gives the object matrix (0x80057824) a 0x7D tilt and no
   * yaw, and its position (0x80057888) bobs from y 0xDC1E0 with the game timer; x and z keep their values from
   * FUN_80017790 (0 and 0x5DC000, as no other zone of the level copies the game camera in). Null elsewhere.
   */
  objectCamera(): { position: number[]; rotation: number[] } | null {
    if (!this.gameCamera() || !this.specialView()) return null;
    const t = this.gameTimer % 128; // the C remainder, negative for a negative timer
    const y = 0xdc1e0 + Math.abs((t - 64) * 800);
    return { position: [0, y / 256, 0x5dc000 / 256], rotation: [-0x7d, 0, 0] };
  }

  /** Zone flag 0x1000 in the current zone: objects get their own fixed view (objectCamera) and g[15] is 0. */
  private specialView(): boolean {
    const zone = this.camera.zone || this.currentZone;
    return !!zone && this.zoneReady && !!(this.ram.r32(this.ram.r32(zone + ITEM0) + 0x2fc) & 0x1000);
  }

  /**
   * gool_test_controller (opcode 0x1A). Bits 0-11 buttons, 12-13 which word (0 none, 1 pressed, 2 held, 3 pressed now
   * or last frame), 14-15 direction test (1 newly pressed, 2 held, 3 held now or last frame), 16-19 direction (0-7,
   * 8 none, 9-12 up/right/down/left buttons), bit 20 inverts.
   */
  private testController(w: number): number {
    const dir = (word: number) => DIRECTIONS[(word & 0xf000) >> 12][0];
    const sel = (w >>> 12) & 3;
    let r = 1;
    if (sel === 1) r = this.padPressed & 0xfff & w;
    else if (sel === 2) r = this.padHeld & 0xfff & w;
    else if (sel === 3) r = w & 0xfff & (this.padPressed | this.padPrevPressed);
    if (!r) return (w >>> 20) & 1;
    const want = (w >>> 16) & 0xf;
    const mode = (w >>> 14) & 3;
    const bit = [0x1000, 0x2000, 0x4000, 0x8000][want - 9];
    if (mode === 1) r = bit ? this.padPressed & bit : Number(want === dir(this.padHeld) && want !== dir(this.padPrevHeld));
    else if (mode === 2) r = bit ? this.padHeld & bit : Number(want === dir(this.padHeld));
    else if (mode === 3) r = Number(want === dir(this.padHeld) || want === dir(this.padPrevHeld));
    if (w & 0x100000) r = Number(!r);
    return r ? 1 : 0;
  }

  // ------------------------------------------------------------------------------------------------- lists

  /** First object under a list header (tag 2) or an object. */
  private first(node: number): number {
    return this.ram.r32(node) === 2 ? this.ram.r32(node + 4) : this.ram.r32(node + CHILD);
  }
  private setFirst(node: number, obj: number): void {
    this.ram.w32(this.ram.r32(node) === 2 ? node + 4 : node + CHILD, obj);
  }

  /** Moves obj to the front of parent's children. */
  private link(obj: number, parent: number): void {
    const ram = this.ram;
    this.unlink(obj);
    ram.w32(obj + PARENT, parent);
    ram.w32(obj + SIBLING, this.first(parent));
    this.setFirst(parent, obj);
  }

  /** Takes obj out of its parent's children. */
  private unlink(obj: number): void {
    const ram = this.ram;
    const old = ram.r32(obj + PARENT);
    if (old) {
      let o = this.first(old);
      if (o === obj) this.setFirst(old, ram.r32(obj + SIBLING));
      else {
        for (; o && ram.r32(o + SIBLING) !== obj; o = ram.r32(o + SIBLING));
        if (o) ram.w32(o + SIBLING, ram.r32(obj + SIBLING));
      }
    }
    ram.w32(obj + PARENT, 0);
    ram.w32(obj + SIBLING, 0);
  }

  /** gool_list_foreach: top-level objects, then their children depth first; a result of -0x19 kills the object. */
  private listForeach(list: number, fn: (obj: number) => number): void {
    const ram = this.ram;
    const walk = (obj: number) => {
      if (fn(obj) === DONE) {
        this.kill(obj, false);
        return;
      }
      for (let c = ram.r32(obj + CHILD); c && ram.r32(c) !== 0; ) {
        const next = ram.r32(c + SIBLING);
        walk(c);
        c = next;
      }
    };
    for (let o = this.first(list); o; ) {
      const next = ram.r32(o + SIBLING);
      walk(o);
      o = next;
    }
  }

  /** gool_tree_foreach: depth first, stops at the first non-zero result. */
  private treeFind(node: number, fn: (obj: number) => number): number {
    if (!node) return 0;
    if (this.ram.r32(node) !== 2) {
      const r = fn(node);
      if (r) return r;
    }
    for (let c = this.first(node); c; ) {
      const next = this.ram.r32(c + SIBLING);
      const r = this.treeFind(c, fn);
      if (r) return r;
      c = next;
    }
    return 0;
  }

  /** Children first, then the node (FUN_8001b6f0). */
  private postorder(obj: number, fn: (o: number) => void): void {
    for (let c = this.ram.r32(obj + CHILD); c; ) {
      const next = this.ram.r32(c + SIBLING);
      this.postorder(c, fn);
      c = next;
    }
    fn(obj);
  }

  private freeObject(reclaim: boolean): number {
    let obj = this.first(this.lists[8]);
    while (!obj && reclaim) {
      const victim = this.treeFind(this.lists[3], (o) => (this.ram.r32(o + STATE_FLAGS) & 0x80000 ? o : 0));
      if (!victim) break;
      this.kill(victim, false);
      obj = this.first(this.lists[8]);
    }
    return obj;
  }

  // -------------------------------------------------------------------------------------- object life cycle

  /** An object's model lights (see ObjectView.light): its own, or its zone's in mode 0x100000 (gool_object_render). */
  private objectLight(obj: number, mode: number): number[] {
    let at = obj + LIGHT;
    if (mode & 0x100000) {
      const zone = this.ram.r32(obj + ZONE) || this.currentZone;
      at = this.ram.r32(zone + ITEM0) + (obj === this.player ? 0x348 : 0x318);
    }
    return Array.from({ length: 24 }, (_, i) => this.ram.s16(at + 2 * i));
  }

  /**
   * The current zone's distance effect on object lights (header +0x2E4, FUN_800180CC): 2 = brighten with depth past
   * the fog start, 3 = darken, 4 = lit from Crash or Aku Aku (the dark levels), 0 = none; with its lighting block.
   */
  lightEffect(): { mode: number; base: number[] } {
    const zone = this.camera.zone || this.currentZone;
    if (!zone) return { mode: 0, base: [] };
    const h = this.ram.r32(zone + ITEM0);
    return { mode: this.ram.r32(h + 0x2e4) | 0, base: Array.from({ length: 24 }, (_, i) => this.ram.u16(h + 0x318 + 2 * i)) };
  }

  /** The zone's lighting block for objects (+0x318) or for Crash (+0x348). */
  private copyLight(obj: number, zone: number, crash = false): void {
    const h = this.ram.r32((zone || this.currentZone) + ITEM0);
    for (let i = 0; i < 0x30; i += 4) this.ram.w32(obj + LIGHT + i, this.ram.r32(h + (crash ? 0x348 : 0x318) + i));
  }

  /** gool_object_spawn: a new object as the first child of `parent`. Returns the object or an error code. */
  private spawn(parent: number, type: number, subtype: number, argc: number, argv: number, reclaim: boolean): number {
    if (type === 0 && subtype === 0) return -0x16; // Crash
    const obj = this.freeObject(reclaim);
    if (!obj) return -0x16;
    this.link(obj, parent);
    this.ram.w32(obj + STATUS, 3);
    const r = this.objectInit(obj, type, subtype, argc, argv);
    this.copyLight(obj, this.ram.r32(obj + ZONE));
    return r < -0xfe ? obj : r;
  }

  /** gool_object_init: clears the object, takes position from an object parent, picks the GOOL entry and state. */
  private objectInit(obj: number, type: number, subtype: number, argc: number, argv: number): number {
    const ram = this.ram;
    const size = obj === this.player ? PLAYER_SIZE : OBJECT_SIZE;
    for (let o = BOX; o < size; o += 4) if (o < PARENT || o > CHILD) ram.w32(obj + o, 0);
    ram.w32(obj + LIGHT_CODE, 0xffff);
    ram.w32(obj + SOUND, -2);
    ram.w32(obj + TAG, 1);
    const parent = ram.r32(obj + PARENT);
    if (ram.r32(parent) === 1) {
      ram.w32(obj + ZONE, ram.r32(parent + ZONE));
      for (let o = 0; o < 0x24; o += 4) ram.w32(obj + POS + o, ram.r32(parent + POS + o));
    } else {
      for (let a = 0; a < 3; a++) ram.w32(obj + SCALE + 4 * a, 0x1000);
    }
    if (type < 6 ? type >= 4 : type === 0x1d) ram.w32(obj + ZONE, 0);
    if (ram.r32(obj + STATUS) !== 3) return -0xe;
    const slot = this.header + 0x14 + 4 * type;
    if (type >= 0x40 || ram.r32(slot) === NULL_EID) return -0xe;
    const entry = ram.resolve(slot);
    if (!entry || ram.r32(entry + 8) !== 11) return -0xe;
    ram.w32(obj + ENTRY, entry);
    ram.w32(obj + VARS, obj);
    ram.w32(obj + PLAYER, this.player);
    ram.w32(obj + SUBTYPE, subtype);
    const item0 = ram.r32(entry + ITEM0);
    const state = ram.u16(ram.r32(entry + ITEM3) + 2 * (ram.r32(item0 + 0x10) + subtype));
    if (state === 0xff) return -0x1b;
    return this.changeState(obj, state, argc, argv) < -0xfe ? OK : -0xe;
  }

  /** FUN_8001cdd0: kills obj and its children and returns them to the free list. */
  private kill(obj: number, notify: boolean): void {
    const ram = this.ram;
    if (!obj || (obj === this.player && this.level !== 0x19) || ram.r32(obj + TAG) !== 1) return;
    if (notify) this.sendEvent(0, obj, 0x1a00, 0, 0);
    for (let c = ram.r32(obj + CHILD); c; ) {
      const next = ram.r32(c + SIBLING);
      this.kill(c, notify);
      c = next;
    }
    const flags = this.entityFlags + 4 * ((ram.r32(obj + ENTITY_ID) >> 8) & 0xfff);
    ram.w32(flags, ram.r32(flags) & ~1);
    ram.w32(obj + TAG, 0);
    ram.w32(obj + STATUS, 0);
    if (obj !== this.player) this.link(obj, this.lists[8]);
    else {
      this.unlink(obj); // g_player = 0
      this.crashAlive = false;
    }
  }

  private push(obj: number, v: number): void {
    const sp = this.ram.r32(obj + SP);
    this.ram.w32(sp, v);
    this.ram.w32(obj + SP, sp + 4);
  }
  private pop(obj: number): number {
    const sp = this.ram.r32(obj + SP) - 4;
    this.ram.w32(obj + SP, sp);
    return this.ram.r32(sp);
  }

  /** FUN_8001d914: a call frame [tag, return pc, packed sp/fp offsets]; argc arguments below it are dropped on return. */
  private pushFrame(obj: number, argc: number, tag: number): void {
    const ram = this.ram;
    const sp = ram.r32(obj + SP);
    const fp = ram.r32(obj + FP);
    ram.w32(obj + FP, sp);
    this.push(obj, tag);
    this.push(obj, ram.r32(obj + PC));
    this.push(obj, ((sp - 4 * argc - obj - VARS) & 0xffff) | ((fp - obj - VARS) << 16));
  }

  /** gool_object_change_state. */
  private changeState(obj: number, state: number, argc: number, argv: number): number {
    const ram = this.ram;
    const pending = ram.r32(obj + PENDING);
    if (state === 0xff || ram.r32(obj + MODE) & 0x10000000) return -0xe;
    ram.w32(obj + STATE, state);
    const entry = ram.r32(obj + ENTRY);
    const d = ram.r32(entry + ITEM4) + 16 * state;
    ram.w32(obj + STATE_MASK, ram.r32(d + 4));
    const code = ram.resolve(ram.r32(entry + ITEM2) + 4 * ram.u16(d + 8));
    ram.w32(obj + CODE, code);
    const at = (o: number) => (ram.u16(d + o) === 0x3fff ? 0 : ram.r32(code + ITEM1) + 4 * ram.u16(d + o));
    ram.w32(obj + PC, at(0xe));
    ram.w32(obj + EVENT, at(0xa));
    ram.w32(obj + TRANS, at(0xc));
    ram.w32(obj + PENDING, 0);
    ram.w32(obj + FP, obj + VARS);
    ram.w32(obj + SP, obj + VARS + 4 * ram.r32(ram.r32(entry + ITEM0) + 0xc));
    ram.w32(obj + FLAGS, ram.r32(obj + FLAGS) | 0x20020);
    ram.w32(obj + STATE_FLAGS, ram.r32(d));
    for (let i = 0; i < argc; i++) this.push(obj, ram.r32(argv + 4 * i));
    this.pushFrame(obj, argc, 0xffff);
    if (!pending) this.push(obj, 0);
    else {
      this.pushFrame(obj, 0, 0xffff);
      ram.w32(obj + PC, pending);
      const r = this.interpret(obj, 0x13, null);
      if (r > OK) return r;
    }
    ram.w32(obj + FRAME_ENTERED, this.frameCount);
    const trans = ram.r32(obj + TRANS);
    if (trans) {
      if (obj !== this.current) return OK;
      this.pushFrame(obj, 0, 0xffff);
      ram.w32(obj + PC, trans);
      const r = this.interpret(obj, 3, null);
      if (r > OK) return r;
    }
    return OK;
  }

  /** gool_object_update: trans block every frame, the code block once its animation wait is over, then physics. */
  private objectUpdate(obj: number, run: boolean): number {
    const ram = this.ram;
    if (ram.r32(obj + STATUS) !== 3) return -0xff;
    const gate = this.updateGate(obj);
    if (!gate.go || !(run || gate.always)) return -0xff;
    this.current = obj;
    try {
      const mode = ram.r32(obj + MODE);
      if (mode & 0x10000000 && ram.r32(obj + LOCK) !== 0) {
        const left = ram.r32(obj + LOCK) - 1;
        ram.w32(obj + LOCK, left);
        if (!left) ram.w32(obj + MODE, mode & ~0x10000000);
        return OK;
      }
      ram.w32(obj + FRAME_UPDATED, this.frameCount);
      // touchable objects updated after Crash put their box in the table now, and test it against him
      if (mode & 0x10 && ram.r32(this.player + FRAME_UPDATED) === this.frameCount) this.touch(obj);
      const trans = ram.r32(obj + TRANS);
      if (trans) {
        const sp = ram.r32(obj + SP);
        const fp = ram.r32(obj + FP);
        ram.w32(obj + FP, sp);
        this.push(obj, 0xffff);
        this.push(obj, ram.r32(obj + PC));
        this.push(obj, ((sp - obj - VARS) & 0xffff) | ((fp - obj - VARS) << 16));
        ram.w32(obj + PC, trans);
        const r = this.interpret(obj, 3, null);
        if (r > OK) return r;
      }
      const wait = ram.r32(ram.r32(obj + SP) - 4);
      if (wait >>> 24 <= ((this.frameCount - (wait & 0xffffff)) >>> 0)) {
        ram.w32(obj + SP, ram.r32(obj + SP) - 4);
        const r = this.interpret(obj, 4, null);
        if (r > OK) return r;
      }
      this.effect(obj);
      this.physics(obj);
      ram.w32(obj + FLAGS, ram.r32(obj + FLAGS) & ~0x20);
      return OK;
    } finally {
      this.current = 0;
    }
  }

  // ------------------------------------------------------------------------------------------------ events

  private argBuffer(values: number[]): number {
    this.argsSlot = (this.argsSlot + 1) & 7;
    const a = this.args + 32 * this.argsSlot;
    values.forEach((v, i) => this.ram.w32(a + 4 * i, v));
    return a;
  }

  /** gool_send_event(sender, target, event, argc, argv). */
  private sendEvent(sender: number, target: number, event: number, argc: number, argv: number): number {
    const ram = this.ram;
    if (!target || ram.r32(target + TAG) !== 1 || !ram.r32(target + ENTRY)) {
      if (sender) ram.w32(sender + RESULT, 0);
      return OK;
    }
    if (sender) ram.w32(sender + RESULT, 1);
    ram.w32(target + SENDER, sender);
    let r = -0x1a;
    let state = 0;
    if (ram.r32(target + EVENT)) {
      this.push(target, event);
      this.push(target, argv);
      const sp = ram.r32(target + SP);
      const fp = ram.r32(target + FP);
      ram.w32(target + FP, sp);
      this.push(target, 0xffff);
      this.push(target, ram.r32(target + PC));
      this.push(target, ((sp - 8 - target - VARS) & 0xffff) | ((fp - target - VARS) << 16));
      ram.w32(target + PC, ram.r32(target + EVENT));
      const result = [0, 0];
      r = this.interpret(target, 8, result);
      if (r !== -0x1a) {
        if (r > OK) return r;
        state = result[0];
      }
      if (sender) ram.w32(sender + RESULT, result[1]);
    }
    const entry = ram.r32(target + ENTRY);
    if (r > OK) {
      const events = ram.r32(ram.r32(entry + ITEM0) + 0x10);
      state = event >> 8 < events ? ram.u16(ram.r32(entry + ITEM3) + 2 * (event >> 8)) : 0xff;
      if (sender) ram.w32(sender + RESULT, Number(state !== 0xff));
      if (state & 0x8000) {
        ram.w32(target + LAST_EVENT, event);
        for (let i = 0; i < argc; i++) this.push(target, ram.r32(argv + 4 * i));
        this.pushFrame(target, argc, 0xffff);
        ram.w32(target + PC, ram.r32(entry + ITEM1) + 4 * (state & 0x7fff));
        return this.interpret(target, 3, null);
      }
    }
    if (state === 0xff) return OK;
    let mask = ram.r32(target + STATE_MASK);
    if (event === 0x1800 || event === 0x1900 || event === 0x2500) mask &= ~2;
    // Crash blinking (effect 2, 3 or 4: after a hit Aku Aku took, or a respawn) also refuses states with 0x1002
    const effect = ram.r32(target + EFFECT);
    if (target === this.player && effect >= 2 && effect <= 4) mask |= 0x1002;
    if (!(mask & ram.r32(ram.r32(entry + ITEM4) + 16 * state))) {
      ram.w32(target + LAST_EVENT, event);
      if (event === 0x1800 || event === 0x1900) ram.w32(target + FLAGS, ram.r32(target + FLAGS) | 0x10000);
      this.changeState(target, state, argc, argv);
      return OK;
    }
    if (sender) ram.w32(sender + RESULT, 0);
    return OK;
  }

  /** World-space bounding box of an object: [min x, y, z, max x, y, z]. */
  private box(obj: number): number[] {
    const r = this.ram;
    return [0, 1, 2, 3, 4, 5].map((i) => r.r32(obj + POS + 4 * (i % 3)) + r.r32(obj + BOX + 4 * i));
  }

  /**
   * gool_broadcast_to (80024CC8): delivers a broadcast to one object if it passes the filter. `count` is the broadcast's
   * delivery count. Filter 5 (Aku Aku's invincibility ramming the objects around him) tests the target's box against
   * the sender's position ± its +0xB0/+0xB4/+0xB8 words, and past the third delivery only every fifth one goes out.
   */
  private broadcastTo(target: number, sender: number, event: number, argc: number, argv: number, filter: number, count = { n: 0 }): void {
    const ram = this.ram;
    const category = () => ram.r32(ram.r32(ram.r32(target + ENTRY) + ITEM0) + 4);
    if (filter >= 3 && category() !== 0x300 && category() !== 0x400) return;
    if (filter === 5) {
      const t = this.box(target);
      const p = [0, 1, 2].map((a) => ram.r32(sender + POS + 4 * a));
      const r = [0, 1, 2].map((a) => ram.r32(sender + TURN + 4 * a));
      const s = [...p.map((v, a) => v - r[a]), ...p.map((v, a) => v + r[a])];
      if (!(t[1] <= s[4] && s[1] < t[4] && s[0] < t[3] && s[2] < t[5] && t[0] <= s[3] && t[2] <= s[5])) return;
      if (count.n > 2 && count.n % 5 !== 0) {
        count.n++;
        return;
      }
    } else if (filter !== 0) {
      const s = this.box(sender);
      let hit: boolean;
      if (filter === 2 || filter === 3) {
        const p = [0, 1, 2].map((a) => ram.r32(target + POS + 4 * a));
        hit = p[0] >= s[0] && p[1] >= s[1] && p[2] >= s[2] && p[0] < s[3] && p[1] < s[4] && p[2] < s[5];
      } else {
        const t = this.box(target);
        hit = t[1] <= s[4] && s[1] < t[4] && s[0] < t[3] && s[2] < t[5] && t[0] <= s[3] && t[2] <= s[5];
      }
      if (!hit) return;
    }
    count.n++;
    this.sendEvent(sender, target, event, argc, argv);
  }

  // -------------------------------------------------------------------------------------------- the interpreter

  /** gool_operand_ref: decodes a 12-bit operand to an address. */
  private ref(obj: number, op: number): number {
    const ram = this.ram;
    if (!(op & 0x800)) return ram.r32(ram.r32(obj + (op & 0x400 ? CODE : ENTRY)) + ITEM2) + 4 * (op & 0x3ff);
    if (!(op & 0x400)) {
      if (!(op & 0x200)) return this.immediate((op << 23) >> 15);
      if (!(op & 0x100)) return this.immediate((op << 24) >> 20);
      if (!(op & 0x80)) return ram.r32(obj + FP) + ((op << 25) >> 23);
      return op === 0xbe0 ? 0 : 1; // 0xBF0: "two values on the stack" marker, never dereferenced
    }
    if (op & 0x200) {
      if ((op & 0x1ff) === 0x1f) {
        const sp = ram.r32(obj + SP) - 4;
        ram.w32(obj + SP, sp);
        return sp;
      }
      return obj + VARS + 4 * (op & 0x1ff);
    }
    const link = ram.r32(obj + VARS + ((op >> 4) & 0x1c));
    return link ? link + VARS + 4 * (op & 0x3f) : 0;
  }

  private immediate(v: number): number {
    this.immSlot ^= 1;
    const a = this.imm + 4 * this.immSlot;
    this.ram.w32(a, v);
    return a;
  }

  /** Source operand: own variable, stack (pops) or anything gool_operand_ref decodes. */
  private src(obj: number, op: number): number {
    return this.ref(obj, op & 0xfff);
  }

  /** Destination operand: like src, but the stack pushes. */
  private dst(obj: number, op: number): number {
    if ((op & 0xfff) === 0xe1f) {
      const sp = this.ram.r32(obj + SP);
      this.ram.w32(obj + SP, sp + 4);
      return sp;
    }
    return this.ref(obj, op & 0xfff);
  }

  /** 6-bit variable field (0x1F = stack): branch conditions, 0x18, 0x87. */
  private varRef(obj: number, index: number, push: boolean): number {
    if (index !== 0x1f) return obj + VARS + 4 * index;
    const sp = this.ram.r32(obj + SP);
    this.ram.w32(obj + SP, push ? sp + 4 : sp - 4);
    return push ? sp : sp - 4;
  }

  private sin(a: number): number {
    a &= 0xfff;
    const t = this.trig.sin;
    if (a < 0x800) return a < 0x400 ? t[a] : t[0x800 - a];
    return a < 0xc00 ? -t[a - 0x800] : -t[0x1000 - a];
  }
  private cos(a: number): number {
    return this.sin(a + 0x400);
  }

  /** FUN_8004301c: angle of the vector (x, z); 4096 = a full turn. */
  private atan2(x: number, z: number): number {
    const negZ = z < 0, negX = x < 0;
    z = Math.abs(z);
    x = Math.abs(x);
    if (!x && !z) return 0;
    let r: number;
    if (x < z) r = this.trig.atan[Math.min(1024, x & 0x7fe00000 ? Math.trunc(x / (z >> 10)) : Math.trunc((x << 10) / z))];
    else r = 0x400 - this.trig.atan[Math.min(1024, z & 0x7fe00000 ? Math.trunc(z / (x >> 10)) : Math.trunc((z << 10) / x))];
    if (negZ) r = 0x800 - r;
    return negX ? -r : r;
  }

  private randMod(n: number): number {
    if (!n) return 0;
    this.seed = (Math.imul(this.seed, 0x41c64e6d) + 0x3039) >>> 0;
    return (Math.floor(this.seed / 15) % 0x7ffffff) % n;
  }

  /** x * frame time / 1024, the way the game scales speeds per frame. */
  private perFrame(x: number): number {
    return Math.trunc(Math.imul(x, Math.min(this.dt, 0x66)) / 1024);
  }

  /** FUN_800243a0: turns angle `from` toward `to` by rate per second; sets status bits on obj. */
  private turn(from: number, to: number, rate: number, obj: number): number {
    const ram = this.ram;
    const full = Math.imul(rate, Math.min(this.dt, 0x66));
    let step = Math.trunc(full / 1024);
    from &= 0xfff;
    to &= 0xfff;
    let d = to - from;
    if (Math.abs(d) > 0x800) d = d < 1 ? d + 0x1000 : d - 0x1000;
    let dist = Math.abs(d);
    if (obj && ram.r32(obj + MODE) & 0x20000000 && dist < step * 4) {
      if (dist < step * 2) step = dist < step ? step >> 3 : step >> 2;
      else step = dist < step * 3 ? step >> 1 : (step * 3) >> 2;
    }
    if (dist < step) {
      if (obj) ram.w32(obj + FLAGS, ram.r32(obj + FLAGS) | 0x800);
      return to;
    }
    dist = Math.abs(dist);
    if (dist === 0x800 && to > 0x7ff) d = -d;
    if (d < 0) {
      if (obj) ram.w32(obj + FLAGS, ram.r32(obj + FLAGS) | 8);
      return (from - step) & 0xfff;
    }
    if (obj) ram.w32(obj + FLAGS, ram.r32(obj + FLAGS) & ~8);
    return (from + step) & 0xfff;
  }

  /** FUN_80024528: the "alternate turn" (mode 0x80000). */
  private turnAlt(from: number, to: number, rate: number, obj: number): number {
    const step = Math.trunc(Math.imul(rate, Math.min(this.dt, 0x66)) / 1024);
    let d = (to & 0xfff) - (from & 0xfff);
    if (Math.abs(d) > 0x800) d = d < 1 ? d + 0x1000 : d - 0x1000;
    if (d !== 0 && (Math.abs(step) <= Math.abs(d) || (step ^ d) < 0)) return ((from & 0xfff) + step) & 0xfff;
    if (obj) this.ram.w32(obj + FLAGS, this.ram.r32(obj + FLAGS) | 0x800);
    return to & 0xfff;
  }

  /** FUN_80029b90: cheap 3D distance (largest axis + a quarter of the other two). */
  private distance(a: number[], b: number[]): number {
    const d = [0, 1, 2].map((i) => Math.abs(a[i] - b[i]));
    if (d[0] >= d[1] && d[0] >= d[2]) return ((d[1] + d[2]) >> 2) + d[0];
    if (d[1] >= d[0] && d[1] >= d[2]) return ((d[0] + d[2]) >> 2) + d[1];
    return ((d[1] + d[0]) >> 2) + d[2];
  }

  private vec(a: number): number[] {
    return [this.ram.r32(a), this.ram.r32(a + 4), this.ram.r32(a + 8)];
  }
  private setVec(a: number, v: number[]): void {
    for (let i = 0; i < 3; i++) this.ram.w32(a + 4 * i, v[i]);
  }

  /** gool_interpret(obj, flags, event result). Returns OK, DONE (-0x19), -0x1a (event not handled) or an error. */
  private interpret(obj: number, flags: number, eventResult: number[] | null): number {
    const ram = this.ram;
    let cond = 0;
    for (let steps = 0; steps < MAX_STEPS; steps++) {
      const pc = ram.r32(obj + PC);
      ram.w32(obj + PC, pc + 4);
      const w = ram.r32(pc);
      const op = w >>> 24;
      const A = (w >>> 12) & 0xfff;
      const B = w & 0xfff;
      const sp = () => ram.r32(obj + SP);
      // two-operand ops: A is read (and popped) first, then B
      const two = (): [number, number] => {
        const a = ram.r32(this.src(obj, A));
        return [a, ram.r32(this.src(obj, B))];
      };
      const store = (v: number) => {
        const d = this.dst(obj, B);
        if (d) ram.w32(d, v);
      };
      switch (op) {
        case 0x00: { const [a, b] = two(); this.push(obj, (b + a) | 0); break; }
        case 0x01: { const [a, b] = two(); this.push(obj, (b - a) | 0); break; }
        case 0x02: { const [a, b] = two(); this.push(obj, Math.imul(a, b)); break; }
        case 0x03: { const [a, b] = two(); this.push(obj, a ? Math.trunc(b / a) | 0 : 0); break; }
        case 0x04: { const [a, b] = two(); this.push(obj, Number(a === b)); break; }
        case 0x05: { const [a, b] = two(); this.push(obj, Number(b !== 0 && a !== 0)); break; }
        case 0x06: { const [a, b] = two(); this.push(obj, Number(b !== 0 || a !== 0)); break; }
        case 0x07: { const [a, b] = two(); this.push(obj, a & b); break; }
        case 0x08: { const [a, b] = two(); this.push(obj, a | b); break; }
        case 0x09: { const [a, b] = two(); this.push(obj, Number(b < a)); break; }
        case 0x0a: { const [a, b] = two(); this.push(obj, Number(b <= a)); break; }
        case 0x0b: { const [a, b] = two(); this.push(obj, Number(b > a)); break; }
        case 0x0c: { const [a, b] = two(); this.push(obj, Number(b >= a)); break; }
        case 0x0d: { const [a, b] = two(); this.push(obj, a ? b % a | 0 : 0); break; }
        case 0x0e: { const [a, b] = two(); this.push(obj, a ^ b); break; }
        case 0x0f: { const [a, b] = two(); this.push(obj, Number((a & b) === a)); break; }
        case 0x10: { const [a, b] = two(); this.push(obj, (this.randMod((a - b) | 0) + b) | 0); break; }
        case 0x11: store(ram.r32(this.src(obj, A))); break;
        case 0x12: store(Number(ram.r32(this.src(obj, A)) === 0)); break;
        case 0x13:
        case 0x22:
        case 0x25: {
          let step = 0x100, target: number;
          if (A === 0xbf0) {
            step = this.pop(obj);
            target = this.pop(obj);
          } else target = ram.r32(this.src(obj, A));
          const pb = this.src(obj, B);
          if (op === 0x13) {
            if (!pb) break;
            const v = ram.r32(pb);
            let next: number, speed: number;
            if (target < 0) {
              next = v - step;
              if (next <= target) next = -2 * step - target;
              speed = -Math.abs(next);
            } else {
              next = v + step;
              if (target <= next) next = 2 * step - target;
              speed = Math.abs(next);
            }
            store(next);
            this.push(obj, speed);
          } else if (!pb) this.push(obj, 0);
          else if (op === 0x22) {
            const v = ram.r32(pb), s = Math.abs(step), d = target - v;
            this.push(obj, s > 0 && Math.abs(d) < s ? target : v + (d < 1 ? -s : s));
          } else this.push(obj, this.turn(ram.r32(pb), target, step, 0));
          break;
        }
        case 0x14: store(this.src(obj, A)); break;
        case 0x15: {
          const [a, b] = two();
          this.push(obj, a < 0 ? b >> (-a & 31) : b << (a & 31));
          break;
        }
        case 0x16:
        case 0x26: {
          const pa = this.src(obj, A);
          const pb = this.src(obj, B);
          if (!pb) break;
          if (op === 0x26) {
            this.push(obj, pb);
            if (pa) this.push(obj, pa);
          } else {
            const a = pa ? ram.r32(pa) : 0;
            this.push(obj, ram.r32(pb));
            if (pa) this.push(obj, a);
          }
          break;
        }
        case 0x17: store(~ram.r32(this.src(obj, A))); break;
        case 0x18: {
          const d = this.varRef(obj, (w >>> 14) & 0x3f, true);
          ram.w32(d, (w & 0x3fff) === 0x3fff ? 0 : ram.r32(ram.r32(obj + ENTRY) + ITEM1) + 4 * (w & 0x3fff));
          break;
        }
        case 0x19: store(Math.abs(ram.r32(this.src(obj, A))) | 0); break;
        case 0x1a: this.push(obj, this.testController(w & 0x1fffff)); break;
        case 0x1b: { const [a, b] = two(); this.push(obj, (b + this.perFrame(a)) | 0); break; }
        case 0x1c: this.misc(obj, w); break;
        case 0x1d: {
          const a = ram.r32(this.src(obj, A));
          const b = ram.r32(this.src(obj, B));
          if (!a) {
            this.push(obj, 0);
            break;
          }
          const big = a > 0xffff;
          const s = this.sin((Math.trunc((b << 11) / a) | 0) - 0x400);
          this.push(obj, Math.imul((s + 0x1000) >> (big ? 2 : 0), a) >> (big ? 11 : 13));
          break;
        }
        case 0x1e: { const [a, b] = two(); this.push(obj, b ? ((a + this.gameTimer) | 0) % b : 0); break; }
        case 0x1f: this.push(obj, ram.r32(this.globals + 4 * ((ram.r32(this.src(obj, B)) >> 8) & 0xff))); break;
        case 0x20: {
          const v = ram.r32(this.src(obj, A));
          ram.w32(this.globals + 4 * ((ram.r32(this.src(obj, B)) >> 8) & 0xff), v);
          break;
        }
        case 0x21: {
          const [a, b] = two();
          let d = (a & 0xfff) - (b & 0xfff);
          if (Math.abs(d) > 0x800) d = d < 1 ? d + 0x1000 : d - 0x1000;
          this.push(obj, d);
          break;
        }
        case 0x23: {
          const link = ram.r32(obj + VARS + ((w >>> 10) & 0x1c));
          this.push(obj, ram.u16(link + LIGHT + ((w >>> 14) & 0x7e)));
          break;
        }
        case 0x24: {
          const link = ram.r32(obj + VARS + ((w >>> 10) & 0x1c));
          ram.w16(link + LIGHT + 2 * ((w >>> 15) & 0x3f), ram.r32(this.src(obj, B)));
          break;
        }
        case 0x27: {
          const a = ram.r32(this.src(obj, A));
          const d = this.dst(obj, B);
          if (d) ram.w32(d, ram.r32(ram.r32(obj + ENTRY) + ITEM5) + 4 * (a >>> 8));
          break;
        }
        case 0x80:
        case 0x81:
          break;
        case 0x82:
        case 0x88:
        case 0x89: {
          const kind = (w >>> 22) & 3;
          const test = (w >>> 20) & 3;
          if (test === 0) cond = 1;
          else if (test === 1) cond = ram.r32(this.varRef(obj, (w >>> 14) & 0x3f, false));
          else if (test === 2) cond = Number(ram.r32(this.varRef(obj, (w >>> 14) & 0x3f, false)) === 0);
          if (op !== 0x82 && !(flags & 8)) return -0xe;
          const branch = () => {
            ram.w32(obj + PC, ram.r32(obj + PC) + ((w << 22) >> 20));
            ram.w32(obj + SP, sp() - ((w >>> 8) & 0x3c));
          };
          if (op === 0x82) {
            if (!cond) break;
            if (kind === 0) branch();
            else if (kind === 1) {
              let mask = ram.r32(obj + STATE_MASK);
              const effect = ram.r32(obj + EFFECT);
              if (effect >= 2 && effect <= 4) mask |= 0x1002;
              const state = w & 0x3fff;
              if (!(mask & ram.r32(ram.r32(ram.r32(obj + ENTRY) + ITEM4) + 16 * state))) {
                const r = this.changeState(obj, state, 0, 0);
                if (r < -0xfe && flags & 2) return r;
                ram.w32(obj + SP, sp() - 4);
              }
            } else if (kind === 2) {
              const r = this.ret(obj);
              if (flags & 8) {
                if (!(flags & 0x20)) return -0x1a;
                if (eventResult) eventResult[0] = 0xff;
                return OK;
              }
              if (flags & 1 || r.result > OK) {
                if (flags & 0x10 && r.result < -0xfe) this.push(obj, 0);
                return r.result;
              }
              if (r.saved !== 0xffff) flags = (flags & 0xffff0000) | r.saved;
            }
            break;
          }
          // 0x88 / 0x89: accept or reject an event (event handler mode only)
          if (!cond) {
            if (kind === 0) branch();
            break;
          }
          flags |= 0x20;
          if (eventResult) eventResult[1] = Number(op !== 0x88);
          if (kind === 1 || kind === 2) {
            const r = this.ret(obj);
            if (r.result > OK) return r.result;
            if (eventResult) eventResult[0] = kind === 1 ? w & 0x3fff : 0xff;
            return OK;
          }
          break;
        }
        case 0x83:
        case 0x84: {
          if (op === 0x83) {
            ram.w32(obj + ANIM_FRAME, (w & 0x7f) << 8);
            ram.w32(obj + ANIM, ram.r32(ram.r32(obj + ENTRY) + ITEM5) + ((w >>> 5) & 0x7fc));
          } else ram.w32(obj + ANIM_FRAME, ram.r32(this.src(obj, B)));
          this.push(obj, (((w >>> 16) & 0x3f) << 24) | (this.frameCount & 0xffffff));
          const dir = (w >>> 22) & 3;
          const sx = ram.r32(obj + SCALE);
          if ((dir === 0 && sx < 0) || (dir === 1 && sx > 0) || dir === 2) ram.w32(obj + SCALE, -sx);
          const mode = ram.r32(obj + MODE);
          if (op === 0x84 || (mode & 0x18 && (!this.far(obj) || mode < 0))) this.updateBox(obj);
          if (flags & 4) return OK;
          break;
        }
        case 0x85: this.vectorOp(obj, w); break;
        case 0x86: {
          const s = sp();
          const fp = ram.r32(obj + FP);
          ram.w32(obj + FP, s);
          this.push(obj, flags);
          this.push(obj, ram.r32(obj + PC));
          this.push(obj, ((s - ((w >>> 18) & 0x3c) - obj - VARS) & 0xffff) | ((fp - obj - VARS) << 16));
          ram.w32(obj + PC, (w & 0x3fff) === 0x3fff ? 0 : ram.r32(ram.r32(obj + ENTRY) + ITEM1) + 4 * (w & 0x3fff));
          flags &= ~9;
          break;
        }
        case 0x87:
        case 0x8f:
        case 0x90: {
          const target = op === 0x8f ? 0 : ram.r32(obj + VARS + ((w >>> 19) & 0x1c));
          const pb = this.src(obj, B);
          ram.w32(obj + FLAGS, ram.r32(obj + FLAGS) & ~0x20000);
          const enabled = ram.r32(this.varRef(obj, (w >>> 12) & 0x3f, false));
          const argc = (w >>> 18) & 7;
          if (!enabled || (op !== 0x8f && !target) || !pb) ram.w32(obj + RESULT, 0);
          else {
            const values = Array.from({ length: argc }, (_, i) => ram.r32(sp() - 4 * (argc - i)));
            const argv = this.argBuffer(values);
            const event = ram.r32(pb);
            if (op === 0x87) this.sendEvent(obj, target, event, argc, argv);
            else {
              const filter = (w >>> 21) & 7;
              const count = { n: 0 };
              const deliver = (t: number) => this.broadcastTo(t, obj, event, argc, argv, filter, count);
              if (op === 0x8f) {
                for (let i = 0; i < 8; i++) {
                  for (let o = this.first(this.lists[i]); o; ) {
                    const next = ram.r32(o + SIBLING);
                    this.postorder(o, deliver);
                    o = next;
                  }
                }
              } else {
                for (let c = this.first(target); c; ) {
                  const next = ram.r32(c + SIBLING);
                  for (let g = ram.r32(c + CHILD); g; ) {
                    const after = ram.r32(g + SIBLING);
                    this.postorder(g, deliver);
                    g = after;
                  }
                  deliver(c);
                  c = next;
                }
              }
            }
          }
          if (!(ram.r32(obj + FLAGS) & 0x20000)) ram.w32(obj + SP, sp() - ((w >>> 16) & 0x1c));
          else {
            if (flags & 2) return OK;
            ram.w32(obj + SP, sp() - 4);
          }
          break;
        }
        case 0x8a:
        case 0x91: {
          let count = w & 0x3f;
          const argc = (w >>> 20) & 0xf;
          let drop = argc;
          if (!count) {
            drop = argc + 1;
            count = ram.r32(sp() - 4 * drop);
          }
          for (let i = 0; i < count; i++) {
            const child = this.spawn(obj, (w >>> 12) & 0xff, (w >>> 6) & 0x3f, argc, sp() - 4 * argc, op === 0x91);
            if (child < -0xfe) {
              ram.w32(child + CREATOR, obj);
              ram.w32(obj + RESULT, child);
            } else ram.w32(obj + RESULT, 0);
          }
          ram.w32(obj + SP, sp() - 4 * drop);
          break;
        }
        case 0x8b: {
          // entry paging, with every entry resident: 1/6 load (FUN_80015118), 2 unload, 3 "is it loaded?" (1),
          // 4 free pages, 5 pages the n entries on the stack still need (0). Crash's warp-in waits on 3 and checks 5 <= 4.
          const what = ram.r32(this.ref(obj, A));
          const pb = this.ref(obj, B);
          if (what === 1 || what === 2 || what === 6) ram.w32(obj + RESULT, 0);
          else if (what === 3) this.push(obj, 1);
          else if (what === 4) this.push(obj, 8);
          else if (what === 5) {
            const n = ram.r32(pb);
            ram.w32(obj + SP, sp() - 4 * n);
            this.push(obj, 0);
          }
          break;
        }
        case 0x8c: {
          // sound_play: sample entry *B at volume (s16) *A (A is bits 12-23, read first); the handle goes to +0x14C
          const volume = this.src(obj, A);
          const sample = this.src(obj, B);
          ram.w32(obj + SOUND, this.sound ? this.sound.play(obj, ram.r32(sample), ram.s16(volume)) : 0);
          break;
        }
        case 0x8d: {
          // sound_control: what (bits 20-23, 15 = stop) on the sound in variable bits 12-17 (0 = the next sound, 0x1F =
          // popped), with the value at operand bits 0-11; bit 18 = stop when the fades end, bit 19 = fade to the value
          const at = this.src(obj, B);
          const k = (w >>> 12) & 0x3f;
          const target = k ? ram.r32(this.varRef(obj, k, false)) : 0;
          let op = (w >>> 20) & 0xf;
          if (op === 15) op = 0x80000000;
          if (w & 0x40000) op |= 0x40000000;
          if (w & 0x80000) op |= 0x20000000;
          this.sound?.control(target, op >>> 0, at, obj);
          break;
        }
        case 0x8e: this.collision(obj, w); break;
        default:
          this.faults++;
          return -0xe;
      }
    }
    this.faults++;
    return -0xe;
  }

  /** The return part of opcode 0x82: unwinds one call frame. */
  private ret(obj: number): { result: number; saved: number } {
    const ram = this.ram;
    const fp = ram.r32(obj + FP);
    ram.w32(obj + SP, fp + 8);
    const packed = ram.r32(fp + 8);
    if (!(packed >>> 16)) return { result: DONE, saved: 0xffff };
    ram.w32(obj + PC, ram.r32(fp + 4));
    const saved = ram.u16(fp);
    ram.w32(obj + SP, obj + VARS + (packed & 0xffff));
    ram.w32(obj + FP, obj + VARS + (packed >>> 16));
    return { result: OK, saved };
  }

  /** FUN_80029c90 against the player: 1 when obj is outside a 0x7D000 x 0xAF000 x 0x7D000 box around it. */
  private far(obj: number): boolean {
    const p = this.vec(obj + POS), q = this.vec(this.player + POS);
    const out = Math.abs(p[0] - q[0]) > 0x7d000 || Math.abs(p[1] - q[1]) > 0xaf000 || Math.abs(p[2] - q[2]) > 0x7d000;
    if (out) this.ram.w32(obj + FLAGS, this.ram.r32(obj + FLAGS) | 0x8000);
    return out;
  }

  /** The SVTX/CVTX frame an animation record points at, as bytes. */
  private modelFrame(record: number, frame: number): Uint8Array | null {
    if (this.ram.u8at(record) !== 1) return null;
    const e = this.nsf.entries.get(this.ram.eidAt(record + 4));
    return e && (e.type === 1 || e.type === 20) ? e.items[Math.min(frame, e.items.length - 1)] ?? null : null;
  }

  /** FUN_8001d33c: collision box from the current frame and the scale. */
  private updateBox(obj: number): void {
    const ram = this.ram;
    const record = ram.r32(obj + ANIM);
    if (!record) return;
    const scale = this.vec(obj + SCALE);
    const sx = Math.abs(scale[0]);
    const s = [sx, scale[1], scale[2], sx, scale[1], scale[2]];
    if (ram.u8at(record) === 1) {
      const f = this.modelFrame(record, ram.r32(obj + ANIM_FRAME) >>> 8);
      if (!f || f.length < 0x2c) return;
      const dv = new DataView(f.buffer, f.byteOffset, f.byteLength);
      // Crash's box also moves with the frame's offset (+0x2C), so it follows him through his animations
      const shift = (i: number) => (obj === this.player && f.length >= 0x38 ? dv.getInt32(0x2c + 4 * (i % 3), true) : 0);
      for (let i = 0; i < 6; i++) {
        ram.w32(obj + BOX + 4 * i, Math.imul((dv.getInt32(0x14 + 4 * i, true) + shift(i)) >> 8, s[i]) >> 4);
      }
    } else {
      for (let i = 0; i < 3; i++) {
        const h = Math.imul(i ? scale[i] : sx, 200) >> 4;
        ram.w32(obj + BOX + 4 * (i + 3), h);
        ram.w32(obj + BOX + 4 * i, -h);
      }
    }
  }

  /** Opcode 0x1C: operations on a linked object (bits 12-14), sub-op in bits 20-23, 5-bit immediate in bits 15-19. */
  private misc(obj: number, w: number): void {
    const ram = this.ram;
    const pb = this.src(obj, w & 0xfff);
    const imm = (w << 12) >> 27;
    const link = ram.r32(obj + VARS + ((w >>> 10) & 0x1c));
    const flagsOf = (v: number) => this.entityFlags + 4 * ((v >> 8) & 0xfff);
    switch ((w >>> 20) & 0xf) {
      case 0:
        if (pb) this.push(obj, ram.r32(pb) ? ram.r32(ram.r32(pb) + 4 * imm) : 0);
        break;
      case 1:
      case 6: {
        let p = this.vec(((w >>> 20) & 0xf) === 6 ? pb : obj + POS);
        let q = this.vec(link + POS);
        if (imm & 2) {
          p = [p[0], 0, p[2]];
          q = [q[0], 0, q[2]];
        }
        if (imm & 1) {
          const d = p.map((v, i) => (v - q[i]) >> 8);
          this.push(obj, Math.floor(Math.sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2])) << 8);
        } else this.push(obj, this.distance(p, q));
        break;
      }
      case 2: {
        const p = this.vec(link + POS), q = this.vec(pb);
        const vertical = ram.r32(obj + MODE) & 0x200200;
        this.push(obj, this.atan2(q[0] - p[0], vertical ? q[1] - p[1] : q[2] - p[2]) & 0xfff);
        break;
      }
      case 3:
        this.push(obj, ram.r32(link + VARS + 4 * (ram.r32(pb) >>> 8)));
        break;
      case 4: {
        const index = ram.r32(pb) >>> 8;
        ram.w32(link + VARS + 4 * index, this.pop(obj));
        break;
      }
      case 5: {
        const p = this.vec(obj + POS), q = this.vec(link + POS);
        let d = (this.atan2(q[0] - p[0], q[2] - p[2]) & 0xfff) - (ram.r32(obj + HEADING) & 0xfff);
        if (Math.abs(d) > 0x7ff) d = -d & 0xfff;
        this.push(obj, d);
        break;
      }
      case 7: {
        if (!pb) break;
        const id = ram.r32(pb);
        let found = 0;
        if (id && ram.r32(flagsOf(id)) & 1) {
          for (const l of [3, 4]) {
            found ||= this.treeFind(this.lists[l], (o) => (ram.r32(o + ENTITY_ID) === id ? o : 0));
          }
        }
        this.push(obj, found);
        break;
      }
      case 8:
        if (pb) {
          const f = flagsOf(ram.r32(pb));
          ram.w32(f, imm ? ram.r32(f) & ~2 : ram.r32(f) | 2);
        }
        break;
      case 10:
        if (pb && imm >= 0 && imm < 10) {
          const f = flagsOf(ram.r32(pb));
          const v = ram.r32(f);
          const table: Record<number, number> = { 0: v & ~4, 1: v | 4, 2: v & ~8, 3: v | 8, 4: v & ~8, 5: v | 8, 8: v & ~1, 9: v | 1 };
          if (imm in table) ram.w32(f, table[imm]);
        }
        break;
      case 11:
        if (imm >= 1 && imm <= 3) {
          const v = pb ? ram.r32(flagsOf(ram.r32(pb))) : 0;
          this.push(obj, pb ? (imm === 1 ? ((v >> 1) ^ 1) & 1 : v & (imm === 2 ? 4 : 8)) : 0);
        }
        break;
      case 12:
        if (imm === 9 && pb) this.nextLevel = ram.r32(pb) >> 8; // set_next_level
        else if (imm === 11) this.progressReset(); // progress_reset(1): Continue after a Game Over (lives back)
        else if (imm === 5) this.sound?.musicFadeOut();
        else if (imm === 6 && pb) this.sound?.musicVariant(ram.r32(pb)); // Aku Aku's tune (value 3 << 8) or back
        else if (imm === 0) this.checkpointSave(obj, 0);
        else if (imm === 1) this.checkpointRestore();
        else if (imm === 2 && pb) this.link(obj, this.lists[(ram.r32(pb) >>> 8) & 7]);
        else if (imm === 7) this.despawnNeighbours(); // the card screens clear the level's objects
        else if (imm === 8) {
          const p = this.vec(link + POS), q = this.vec(pb);
          const dx = (p[0] - q[0]) >> 8, dz = (p[2] - q[2]) >> 8;
          this.push(obj, this.atan2(p[1] - q[1], Math.floor(Math.sqrt(dx * dx + dz * dz)) << 8));
        }
        break;
      case 13: {
        // nearest object of the given categories that would take event *B (find_nearest_cb over list 4)
        const event = pb ? ram.r32(pb) : 0xff;
        const me = link;
        let best = 0, bestDistance = 0x7fffffff;
        this.treeFind(this.lists[4], (o) => {
          if (o === me) return 0;
          const entry = ram.r32(o + ENTRY);
          const category = ram.r32(ram.r32(entry + ITEM0) + 4);
          if (!((1 << ((category >> 8) & 0x1f)) & (((w >>> 15) & 0x1f) >>> 0))) return 0;
          const d = this.distance(this.vec(o + POS), this.vec(me + POS));
          if (d >= bestDistance) return 0;
          // FUN_8001BAB0: would o take the event?
          if (event !== 0xff) {
            const slot = ram.u16(ram.r32(entry + ITEM3) + 2 * (event >> 8));
            const effect = ram.r32(o + EFFECT);
            const blinking = effect >= 2 && effect <= 4;
            if (slot !== 0xff) {
              if (!(slot & 0x8000)) {
                // a state change: refused by the state mask (more of it while blinking)
                const mask = ram.r32(o + STATE_MASK) | (blinking ? 0x1002 : 0);
                if (mask & ram.r32(ram.r32(entry + ITEM4) + 16 * slot)) return 0;
              } else if (event === 0xf00) {
                // a handler: for 0xF00 it is asked (FUN_800252C0, argument 0x100) and answers in the asker's v38
                ram.w32(o + SENDER, me);
                this.push(o, 0x100);
                this.pushFrame(o, 1, 0xffff);
                ram.w32(o + PC, ram.r32(entry + ITEM1) + 4 * (slot & 0x7fff));
                this.interpret(o, 3, null);
                if (!ram.r32(me + VARS + 4 * 38)) return 0;
              }
            } else {
              // no entry for it: a hit (0x300) on an object that can be hurt, 0xA00 without state flag 0x800, and
              // 0x1D00 (an enemy sent flying) still count
              const hurtable = event === 0x300 && !blinking && !(ram.r32(o + STATE_MASK) & 2);
              if (!hurtable && !(event === 0xa00 && !(ram.r32(o + STATE_FLAGS) & 0x800)) && event !== 0x1d00) return 0;
            }
          }
          best = o;
          bestDistance = d;
          return 0;
        });
        this.push(obj, best);
        break;
      }
      case 14: {
        const p = this.vec(pb), b = this.box(link);
        this.push(obj, Number(b[0] <= p[0] && b[1] <= p[1] && b[2] <= p[2] && p[0] < b[3] && p[1] < b[4] && p[2] < b[5]));
        break;
      }
      case 15: // memory card command imm (FUN_8003D4EC) with the raw value at B
        ram.w32(obj + RESULT, this.card ? this.card.command(imm, pb ? ram.r32(pb) : 0, this.cardHost) : 0);
        break;
    }
  }

  /**
   * transform_local_point (8002465C): origin + Ry(r.z) Rx(r.x) Ry(r.y - r.z) (scale * point), in the game's fixed point:
   * 4.12 matrices multiplied on the GTE (MulMatrix 80042C2C: each element >> 12), the columns scaled with 16-bit results
   * (ScaleMatrix 80042D6C), the point / 16 (towards 0), then 32-bit products and sums >> 12 (ApplyMatrixLV 80019144), * 16.
   */
  private localPoint(point: number[], origin: number[], r: number[], scale: number[] | null): number[] {
    const ry = (a: number) => { const s = this.sin(a), c = this.cos(a); return [[c, 0, s], [0, 0x1000, 0], [-s, 0, c]]; };
    const rx = (a: number) => { const s = this.sin(a), c = this.cos(a); return [[0x1000, 0, 0], [0, c, -s], [0, s, c]]; };
    const clamp = (v: number) => Math.max(-0x8000, Math.min(0x7fff, v));
    const mul = (a: number[][], b: number[][]) =>
      a.map((row) => [0, 1, 2].map((j) => clamp(Math.floor((row[0] * b[0][j] + row[1] * b[1][j] + row[2] * b[2][j]) / 4096))));
    let m = mul(mul(ry(r[2]), rx(r[0])), ry(-((r[2] - r[1]) & 0xfff)));
    if (scale) m = m.map((row) => row.map((v, j) => ((Math.imul(v, scale[j]) >> 12) << 16) >> 16));
    const p = point.map((v) => Math.trunc(v / 16) | 0);
    return [0, 1, 2].map((i) => {
      const sum = (((Math.imul(m[i][0], p[0]) + Math.imul(m[i][1], p[1])) | 0) + Math.imul(m[i][2], p[2])) | 0;
      return (Math.imul(sum >> 12, 16) + origin[i]) | 0;
    });
  }

  /**
   * A world point (x.8) on the 512 x 240 screen through the viewer's camera: pixels from the centre (y up), and a depth
   * chosen so that the game's size rule (scale × 280 / depth) keeps a sprite the size it had in the world.
   */
  private screenPoint(p: number[]): number[] {
    const v = this.view ?? this.defaultView();
    const eye = v.eye ?? this.eye;
    const rel = p.map((x, i) => x / 256 - eye[i]);
    const dot = (a: number[]) => a[0] * rel[0] + a[1] * rel[1] + a[2] * rel[2];
    const z = Math.max(1, dot(v.forward));
    return [
      Math.round(((192 * v.focal * dot(v.right)) / z) * 256),
      Math.round(((120 * v.focal * dot(v.up)) / z) * 256),
      Math.round(((z * 280) / (192 * v.focal)) * 256),
    ];
  }

  /** Opcode 0x85: vector operations on the object's vectors (a = bits 12-14, b = bits 15-17). */
  private vectorOp(obj: number, w: number): void {
    const ram = this.ram;
    const va = obj + POS + 12 * ((w >>> 12) & 7);
    const vb = obj + POS + 12 * ((w >>> 15) & 7);
    const pb = this.src(obj, w & 0xfff);
    switch ((w >>> 18) & 7) {
      case 0:
        if (pb && ram.r32(obj + ENTITY)) {
          const p = this.vec(va);
          this.pathEval(obj, ram.r32(pb), p);
          this.setVec(va, p);
          ram.w32(obj + FLOOR_Y, p[1]);
        }
        break;
      case 1: {
        // project_to_screen (800249E0): b = a on the screen (x, y up, depth); a scale vector at B shrinks with the depth
        const out = this.screenPoint(this.vec(va));
        this.setVec(vb, out);
        const d = out[2] >> 8;
        if (pb && ram.r32(pb) && d) for (let i = 0; i < 3; i++) ram.w32(pb + 4 * i, Math.trunc((ram.r32(pb + 4 * i) * 280) / d));
        break;
      }
      case 7: // camera space
        this.setVec(vb, [0, 0, 0]);
        break;
      case 2: {
        const speed = ram.r32(pb);
        const heading = ram.r32(obj + HEADING) & 0xfff;
        ram.w32(va, Math.imul(this.sin(heading) >> 4, speed) >> 8);
        const along = Math.imul(this.cos(heading) >> 4, speed) >> 8;
        ram.w32(va + (ram.r32(obj + MODE) & 0x200200 ? 4 : 8), along);
        ram.w32(obj + SPEED, speed);
        break;
      }
      case 4:
      case 5: {
        const z = ram.r32(pb);
        const y = this.pop(obj);
        const x = this.pop(obj);
        const four = ((w >>> 18) & 7) === 4;
        const angles = this.vec(four ? obj + ROT : obj + TURN);
        this.setVec(vb, this.localPoint([x, y, z], this.vec(va), angles, four ? this.vec(obj + SCALE) : null));
        break;
      }
      case 6: {
        const at = this.modelVertex(ram.r32(obj + VARS + ((w >>> 19) & 0x1c)), ram.r32(pb) >>> 8);
        if (at) this.setVec(va, at);
        break;
      }
    }
  }

  /**
   * Vertex `index` of an object's current model frame, in the world (x.8): the frame's bytes (x, y, z around 0x80) plus
   * its offset, times 0x400, scaled by the object and the model, turned and placed like the object. Null without a
   * model frame. Used by opcode 0x85 sub 6 (attachment points) and camera_focus_object (8002BAB4).
   */
  private modelVertex(other: number, index: number): number[] | null {
    const ram = this.ram;
    const record = other ? ram.r32(other + ANIM) : 0;
    const f = record ? this.modelFrame(record, ram.r32(other + ANIM_FRAME) >>> 8) : null;
    const tgeo = f ? this.nsf.entries.get(new DataView(f.buffer, f.byteOffset).getUint32(4, true)) : undefined;
    if (!f || !tgeo) return null;
    const dv = new DataView(f.buffer, f.byteOffset, f.byteLength);
    const v = 0x38 + 6 * index;
    if (v + 3 > f.length) return null;
    const local = [0, 1, 2].map((a) => (f[v + a] - 0x80 + dv.getInt32(8 + 4 * a, true)) * 0x400);
    const h = new DataView(tgeo.items[0].buffer, tgeo.items[0].byteOffset);
    const scale = this.vec(other + SCALE).map((s, a) => Math.imul(s, h.getInt32(4 + 4 * a, true)) >> 12);
    return this.localPoint(local, this.vec(other + POS), this.vec(other + ROT), scale);
  }

  /**
   * Opcode 0x8E: collision queries (sub = bits 18-20). 0 bounces a point from the object's middle along vector a, 1
   * drops the object's position to the floor below it; both leave the point in vector b and the cell in the result.
   * 2-5 are the floor light probes (floorLight); 6 relights the object from its entity's code (relightFromEntity).
   */
  private collision(obj: number, w: number): void {
    const ram = this.ram;
    const B = w & 0xfff;
    this.ref(obj, B);
    const va = obj + POS + 12 * ((w >>> 12) & 7);
    const vb = obj + POS + 12 * ((w >>> 15) & 7);
    const sub = (w >>> 18) & 7;
    if (sub === 6) {
      this.relightFromEntity(obj);
      return;
    }
    const p = this.vec(obj + POS);
    let out = [0, 0, 0];
    if (sub === 0) {
      p[1] += Math.trunc(ram.r32(obj + BOX + 0x10) / 2);
      out = this.vec(va);
      ram.w32(obj + RESULT, this.world.lineTest(obj, p, out));
    } else if (sub === 1) {
      ram.w32(obj + RESULT, this.world.groundBelow(obj, p));
    } else this.floorLight(obj, sub === 3 || sub === 5, sub === 3); // the result is left as it was
    if (B !== 0xbe0) this.setVec(this.dst(obj, B), out);
    this.setVec(vb, p);
  }

  /**
   * floor_light_probe (80028E3C) for opcode 0x8E subs 3 and 5: the object's parent takes the light of the floor under
   * the object (relight), sub 3 easing toward it. Crash's shadow does this every frame, which is what darkens him in
   * the shade and brings his colours back after a death that faded them out. Needs mode 0x4000000 on both.
   */
  private floorLight(obj: number, relight: boolean, smooth: boolean): void {
    const ram = this.ram;
    const parent = ram.r32(obj + PARENT);
    if (!relight || !(ram.r32(obj + MODE) & 0x4000000)) return; // subs 2 and 4 only search: nothing is kept
    if (!parent || !(ram.r32(parent + MODE) & 0x4000000)) return;
    const zone = ram.r32(obj + ZONE) || this.currentZone;
    if (!zone) return;
    const zAxis = (ram.r32(ram.r32(zone + ITEM0) + 0x2fc) & 1) !== 0;
    const { cell, obj: solid } = this.world.lightProbe(obj, this.vec(obj + POS), zAxis);
    let code = -1;
    if (solid) {
      code = ram.r32(solid + LIGHT_CODE) | 0;
      if (code < 0) {
        code = -code;
        smooth = false;
      }
    } else if (cell && (cell & 0x3f0) >> 4 > 0x26) code = (cell & 0x3f0) >> 4;
    const crash = obj === this.player || parent === this.player;
    const at = ram.r32(parent + ZONE) || this.currentZone;
    this.relight(parent, ram.r32(at + ITEM0) + (crash ? 0x348 : 0x318), code, smooth);
  }

  /** FUN_8002940C, opcode 0x8E sub 6: the object takes the light of its entity's lighting code (crates). */
  private relightFromEntity(obj: number): void {
    const ram = this.ram;
    const entity = ram.r32(obj + ENTITY);
    const zone = ram.r32(obj + ZONE) || this.currentZone;
    if (!entity || !zone) return;
    let code = ((ram.u16(entity + 4) >> 3) & 0x3f0) >> 4;
    if (code < 0x27) code = -1;
    const crash = obj === this.player || ram.r32(obj + PARENT) === this.player;
    this.relight(obj, ram.r32(zone + ITEM0) + (crash ? 0x348 : 0x318), code, false);
  }

  /**
   * FUN_80027F50: the object's 24 lights become the zone block at `block` changed by lighting code `code`
   * (lightingPreset); with `smooth` each entry moves at most 0x15E toward its new value per call. Crash with state
   * flag 0x20 always gets code 0x37 (unchanged).
   */
  private relight(obj: number, block: number, code: number, smooth: boolean): void {
    const ram = this.ram;
    if (obj === this.player && ram.r32(obj + STATE_FLAGS) & 0x20) code = 0x37;
    const want = this.lightingPreset(code, block);
    for (let i = 0; i < 24; i++) {
      const at = obj + LIGHT + 2 * i;
      let v = want[i];
      if (smooth) {
        const now = ram.s16(at);
        if (v - now > 0x15e) v = now + 0x15e;
        else if (v - now < -0x15e) v = now - 0x15e;
      }
      ram.w16(at, v);
    }
  }

  /**
   * lighting_preset (80027BC4): the 24 lights of the zone block at `block` for lighting code `code`. Codes 0x30-0x3F
   * scale the light directions and the ambient colour by 2-196 % (0x37 = 100 %); 0x28-0x2F are per-level specials
   * (black where a level has none); anything else, -1 included, leaves the block as it is.
   */
  private lightingPreset(code: number, block: number): number[] {
    const base = Array.from({ length: 24 }, (_, i) => this.ram.s16(block + 2 * i));
    // FUN_80027A4C: directions (0-8) and ambient colour (9-11) per channel by percent, colours and scales copied
    const scaled = (r: number, g: number, b: number) => {
      const f = [r, g, b].map((pct) => Math.trunc((pct << 12) / 100));
      return base.map((v, i) => (i < 12 ? (Math.trunc((v * f[i % 3]) / 4096) << 16) >> 16 : v));
    };
    if (code <= 0x26) return scaled(100, 100, 100);
    let out = scaled(0, 0, 0);
    const set = (values: [number, number][]) => {
      for (const [i, v] of values) out[i] = (v << 16) >> 16;
    };
    const level = this.level;
    if (code === 0x28 && level === 0x13) {
      out = scaled(100, 100, 100);
      set([[13, 0x3b0], [14, 0x3b0], [16, 0xf9], [21, 0], [22, 0xff], [23, 0xff], [12, 0], [15, 0], [17, 0xff], [18, 0], [19, 100], [20, 0xff]]);
    } else if (code === 0x28 && level === 7) {
      set([[0, 0], [1, 0xde67], [2, 0], [3, 0xf11f], [4, 0xf971], [5, 0xa3d], [6, 0xdeb], [7, 0x1333], [8, 0xfee2], [9, 0], [10, 0xff], [11, 0xff]]);
      set([[12, 0xc0], [13, 0xff], [14, 0xc0], [15, 0xe0], [16, 400], [17, 0xe0], [18, 0x104], [19, 0xf0], [20, 0xf0], [21, 0xff], [22, 0xff], [23, 0xff]]);
    } else if (code === 0x28 && level === 3) {
      set([[0, 0], [1, 0xde67], [2, 0], [3, 0xf11f], [4, 0xf971], [5, 0xa3d], [6, 0xdeb], [7, 0x1333], [8, 0xfee2], [9, 0], [10, 0xff], [11, 0xff]]);
      set([[12, 0], [13, 0xff], [14, 0], [15, 0x58], [16, 0x27d], [17, 0x5a], [18, 0x11c], [19, 0x80], [20, 0x80], [21, 0xff], [22, 0xff], [23, 0xff]]);
    } else if ((level === 0x1c || level === 0x1d) && code <= 0x2c) {
      out = scaled([0x32, 0x4b, 100, 0x7d, 0x96][code - 0x28], 100, 100);
    }
    if (code > 0x27 && code < 0x30) return out;
    const pct = code >= 0x30 && code < 0x40 ? FLOOR_LIGHT[code - 0x30] : 100;
    return scaled(pct, pct, pct);
  }

  // ------------------------------------------------------------------------------------------- physics, paths

  /** gool_object_physics, without the touch tests. */
  private physics(obj: number): void {
    const ram = this.ram;
    const mode = ram.r32(obj + MODE);
    if (mode & 0x80 && ram.r32(this.globals + 4 * 17) === PLAYING) this.controls(obj);
    let flags = ram.r32(obj + FLAGS);
    if (flags & 1 && ram.r32(obj + LAST_EVENT) !== 0x1200) flags &= ~0x2000;
    ram.w32(obj + FLAGS, flags & 0xffcaa07e);
    if (mode & 1) ram.w32(obj + ROT + 4, this.turn(ram.r32(obj + ROT + 4), ram.r32(obj + HEADING), ram.r32(obj + TURN), obj));
    if (mode & 0x80000) {
      ram.w32(obj + ROT + 4, this.turnAlt(ram.r32(obj + ROT + 4), ram.r32(obj + HEADING), ram.r32(obj + TURN), obj));
    }
    if (mode & 0x2000) ram.w32(obj + ROT, this.turn(ram.r32(obj + ROT), ram.r32(obj + ROTX_TARGET), ram.r32(obj + TURN_X), 0));
    if (ram.r32(ram.r32(ram.r32(obj + ENTRY) + ITEM0)) !== 5) ram.w32(obj + COLLIDER, 0);
    if (mode & 0x40) {
      const before = this.vec(obj + POS);
      const step = this.vec(obj + VEL).map((v) => this.perFrame(v));
      if (mode & 8) {
        ram.w32(obj + LAST_EVENT, 0xff);
        this.world.move(obj, step);
      } else this.setVec(obj + POS, before.map((v, i) => v + step[i]));
      if (mode & 0x8000) {
        const p = [0, 0, 0];
        this.pathEval(obj, 0, p);
        ram.w32(obj + FLOOR_Y, p[1]);
        if (ram.r32(obj + FLAGS) & 0x200) this.setVec(obj + POS, before);
      }
      if (mode & 0x1000) {
        const cap = ram.r32(obj + ROTX_TARGET);
        this.setVec(obj + VEL, this.vec(obj + VEL).map((v) => (v >= cap ? cap : v < -cap ? -cap : v)));
      }
      if (mode & 0x4000 && ram.r32(obj + POS + 4) <= ram.r32(obj + FLOOR_Y)) {
        ram.w32(obj + POS + 4, ram.r32(obj + FLOOR_Y));
        ram.w32(obj + FLAGS, ram.r32(obj + FLAGS) | 1);
        ram.w32(obj + FRAME_LANDED, this.frameCount);
        if (ram.r32(obj + VEL + 4) < 0) {
          ram.w32(obj + LANDING_VEL, ram.r32(obj + VEL + 4));
          ram.w32(obj + VEL + 4, 0);
        }
      }
    }
    if (mode & 0x20) {
      const vy = ram.r32(obj + VEL + 4) - Math.min(this.dt, 0x66) * 4000;
      ram.w32(obj + VEL + 4, Math.max(vy, -0x2ee000));
    }
    // touchable objects updated before Crash put their box in the table for his movement to find
    const now = ram.r32(obj + MODE);
    if (now & 0x10 && ram.r32(this.player + FRAME_UPDATED) !== ram.r32(obj + FRAME_UPDATED) && !this.far(obj)) {
      this.touch(obj);
    }
  }

  /**
   * FUN_8001EEA8: adds the object's world box to the frame's table (the model box turned to the nearest quarter of
   * its heading) and, if Crash already moved this frame, tests it against his box.
   */
  private touch(obj: number): void {
    const ram = this.ram;
    if (ram.r32(obj + FLAGS) & 0x8000) {
      this.updateBox(obj);
      ram.w32(obj + FLAGS, ram.r32(obj + FLAGS) & ~0x8000);
    }
    const b = (i: number) => ram.r32(obj + BOX + 4 * i);
    const pos = this.vec(obj + POS);
    let box: number[];
    const record = ram.r32(obj + ANIM);
    const frame = record && ram.u8at(record) === 1 ? this.modelFrame(record, ram.r32(obj + ANIM_FRAME) >>> 8) : null;
    if (frame && frame.length >= 0x38) {
      const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      const offset = [0, 1, 2].map((a) => dv.getInt32(0x2c + 4 * a, true));
      const yaw = ram.r32(obj + ROT + 4) & 0xfff;
      const c =
        yaw === 0 && ram.r32(obj + SCALE) === 0x1000
          ? pos.map((v, a) => v + offset[a])
          : this.localPoint(offset, pos, this.vec(obj + ROT), this.vec(obj + SCALE));
      if (yaw >= 0x200 && yaw <= 0xe00) {
        if (yaw < 0x600) box = [c[0] + b(2), c[1] + b(1), c[2] - b(3), c[0] + b(5), c[1] + b(4), c[2] - b(0)];
        else if (yaw < 0xa00) box = [c[0] + b(0), c[1] + b(1), c[2] - b(5), c[0] + b(3), c[1] + b(4), c[2] - b(2)];
        else box = [c[0] - b(5), c[1] + b(1), c[2] + b(0), c[0] - b(2), c[1] + b(4), c[2] + b(3)];
      } else box = [0, 1, 2, 3, 4, 5].map((i) => c[i % 3] + b(i));
    } else box = [0, 1, 2, 3, 4, 5].map((i) => pos[i % 3] + b(i));
    this.solids.push({ box, obj });
    if (!this.crashAlive || ram.r32(this.player + FRAME_UPDATED) !== ram.r32(obj + FRAME_UPDATED)) return;
    const crash = this.box(this.player);
    if (boxesTouch(crash, box)) this.contact(obj, box, this.player, crash);
    else ram.w32(obj + COLLIDER, 0);
  }

  /**
   * FUN_80024AD4: a and b touch. Each becomes the other's collider (vars v6), unless a already touches something
   * nearer; an object with an inset (+0x148) gets flag 0x1000 when the other box reaches its inner box.
   */
  private contact(a: number, aBox: number[], b: number, bBox: number[]): void {
    const ram = this.ram;
    const c = ram.r32(a + COLLIDER);
    if (c && c !== b) {
      if (ram.r32(b + STATE_FLAGS) & 0x800) {
        ram.w32(b + COLLIDER, a);
        return;
      }
      const near = this.distance(this.vec(a + POS), this.vec(c + POS));
      if (near <= this.distance(this.vec(a + POS), this.vec(b + POS)) && !(ram.r32(c + STATE_FLAGS) & 0x800)) return;
    }
    ram.w32(a + COLLIDER, b);
    ram.w32(b + COLLIDER, a);
    const inner = (box: number[], d: number) => [box[0] + d, box[1], box[2] + d, box[3] - d, box[4], box[5] - d];
    const ia = ram.r32(a + INSET), ib = ram.r32(b + INSET);
    if (ia && boxesTouch(inner(aBox, ia), bBox)) ram.w32(a + FLAGS, ram.r32(a + FLAGS) | 0x1000);
    if (ib && boxesTouch(inner(bBox, ib), aBox)) ram.w32(b + FLAGS, ram.r32(b + FLAGS) | 0x1000);
  }

  /**
   * gool_object_effect (8001EB28): effects 3, 4 and 5 run out after 0x1C4, 0x3C and 0x25A frames, and 6 and 7 give the
   * pad back after 16 frames (7 also on landing); while effect 4 lasts, enemies touched get 0xA00. Effects 2-5 pulse
   * the light scale (light[21..23]) with the game timer, and an effect running out puts the zone's back; with no effect
   * Crash takes the zone's scale every frame (mode 0x4000000). Crash gets effect 4 on a respawn: his blink, and what
   * brings his colours back after a death that faded them out.
   */
  private effect(obj: number): void {
    const ram = this.ram;
    let effect = ram.r32(obj + EFFECT);
    const age = (this.frameCount - ram.r32(obj + EFFECT_FRAME)) >>> 0;
    const scale = (at: number) => {
      for (let i = 0; i < 3; i++) ram.w16(obj + LIGHT + 0x2a + 2 * i, ram.u16(at + 0x2a + 2 * i));
    };
    const zoneScale = () => {
      ram.w32(obj + EFFECT, (effect = 0));
      const zone = ram.r32(obj + ZONE) || this.currentZone;
      scale(ram.r32(zone + ITEM0) + (obj === this.player ? 0x348 : 0x318));
    };
    if (effect === 6 || effect === 7) {
      if (age < 0x10 && (effect === 6 || !(ram.r32(obj + FLAGS) & 1))) return;
      ram.w32(obj + EFFECT, 0);
      ram.w32(obj + MODE, ram.r32(obj + MODE) | 0x80);
      return;
    }
    if (effect === 1) return;
    if (effect < 2 || effect > 5) {
      if (obj === this.player && ram.r32(obj + MODE) & 0x4000000) scale(ram.r32((ram.r32(obj + ZONE) || this.currentZone) + ITEM0) + 0x348);
      return;
    }
    if (effect === 4 && age > 0x3c) zoneScale();
    if (effect === 3 && age >= 0x1c4) zoneScale();
    else if (effect === 4) {
      const c = ram.r32(obj + COLLIDER);
      const cat = c ? ram.r32(ram.r32(ram.r32(c + ENTRY) + ITEM0) + 4) : 0;
      if (cat === 0x300) this.sendEvent(obj, c, 0xa00, 1, this.argBuffer([0]));
    }
    if (effect === 5 && age > 0x25a) zoneScale();
    const t = this.gameTimer % 4; // the C remainder
    const v = t * 0x100 < 0x100 ? t * 0x100 + 0x7f : 0x47f - t * 0x100;
    for (let i = 0; i < 3; i++) ram.w16(obj + LIGHT + 0x2a + 2 * i, v);
  }

  /** The player block of gool_object_physics (mode 0x80): the d-pad sets speed and heading, relative to the camera. */
  private controls(obj: number): void {
    const ram = this.ram;
    const stateFlags = ram.r32(obj + STATE_FLAGS);
    const flags = ram.r32(obj + FLAGS);
    let t = RUN.stand;
    if (stateFlags & 4) t = flags & 0x2000 ? RUN.groundSlow : RUN.ground;
    if (ram.r32(obj + EFFECT) === 5) t = RUN.effect5;
    if (stateFlags & 8) t = flags & 0x2000 ? RUN.slideSlow : RUN.slide;
    if (stateFlags & 0x10) t = RUN.special;
    const [direction, angle, scale] = DIRECTIONS[(this.padHeld & 0xf000) >> 12];
    const dt = Math.min(this.dt, 0x66);
    const per = (rate: number) => Math.trunc((dt * rate) / 1024);
    let speed = ram.r32(obj + SPEED);
    let heading = ram.r32(obj + HEADING);
    if (direction === 8) {
      speed = Math.max(0, speed - per(t[3]));
    } else {
      const target = (angle + this.cameraYaw) & 0xfff;
      let diff = Math.abs(target - heading);
      if (diff > 0x800) diff = 0x1000 - diff;
      if (!(stateFlags & 8)) {
        if (speed < 0x101 || diff < 0x401) {
          heading = target;
          speed += per(t[0]);
        } else speed = 0;
      } else {
        // sliding: speed builds up along the old heading and turning is gradual
        speed += (per(t[0]) * (this.cos(diff) >> 6)) >> 6;
        if (speed < 0x101) heading = target;
        else if (diff < 0x7c8) heading = this.turn(heading, target, 0xf00, 0);
        else speed = Math.max(0, speed - per(t[3]));
      }
      if (speed > t[1]) speed = t[1];
    }
    ram.w32(obj + SPEED, speed);
    ram.w32(obj + HEADING, heading);
    const v = (scale * speed) >> 8;
    ram.w32(obj + VEL, ((this.sin(heading) >> 4) * v) >> 8);
    ram.w32(obj + VEL + 8, ((this.cos(heading) >> 4) * v) >> 8);
  }

  /**
   * entity_path_eval: point at `progress` (x.8 fixed point) along the object's entity path, into out. With mode 0x8000
   * the point is the projection of the object onto the path instead, and the distance from it goes to vec5.y.
   */
  private pathEval(obj: number, progress: number, out: number[]): number {
    const ram = this.ram;
    const entity = ram.r32(obj + ENTITY);
    if (!obj || !entity) return -0xe;
    const zone = ram.r32(entity);
    // zone entities are in 4-unit steps from the zone's corner; a title screen's MDAT entities are raw positions
    const inZone = ram.r32(zone + 8) === 7;
    const shift = inZone ? 2 : 0;
    const box = ram.r32(zone + ITEM1);
    const origin = inZone ? [ram.r32(box), ram.r32(box + 4), ram.r32(box + 8)] : [0, 0, 0];
    const count = ram.u16(entity + 10);
    let index = Math.abs(progress) >> 8;
    let frac = progress & 0xff;
    if (index === count - 1 && index !== 0) {
      frac += 0x100;
      index = count - 2;
    }
    const point = (i: number) => [0, 1, 2].map((a) => ((ram.s16(entity + 0x14 + 6 * i + 2 * a) << shift) + origin[a]) * 256);
    const p0 = point(index);
    for (let a = 0; a < 3; a++) out[a] = p0[a];
    if (count === 1) return 1;
    const p1 = point(index + 1);
    const d = p1.map((v, a) => v - p0[a]);
    const mode = ram.r32(obj + MODE);
    if (mode & 0x8000) {
      const ex = d[0] >> 8, ez = d[2] >> 8;
      const len = Math.floor(Math.sqrt(ex * ex + ez * ez));
      if (!len) return -0xe;
      const pos = this.vec(obj + POS);
      const dot = Math.imul((pos[0] - p0[0]) >> 4, d[0] >> 4) + Math.imul((pos[2] - p0[2]) >> 4, d[2] >> 4);
      const along = Math.trunc(dot / len);
      frac = Math.trunc(along / len);
      if (frac > 0xff && progress >> 8 < count - 1) return this.pathEval(obj, (index + 1) * 0x100, out);
      const fx = Math.trunc(Math.imul(along >> 4, d[0] >> 4) / len) + p0[0];
      const fz = Math.trunc(Math.imul(along >> 4, d[2] >> 4) / len) + p0[2];
      const ax = Math.abs(fx - pos[0]), az = Math.abs(fz - pos[2]);
      let off = az < ax ? ax + Math.trunc(az / 2) : az + Math.trunc(ax / 2);
      if (ram.r32(obj + PATH_MAX) < off || (frac < 0 && index === 0) || frac > 0xff) {
        ram.w32(obj + FLAGS, ram.r32(obj + FLAGS) | 0x200);
      }
      const side = Math.imul(d[2], pos[0] >> 8) - Math.imul(d[0], pos[2] >> 8) - Math.imul(p0[0] >> 8, p1[2]) +
        Math.imul(p0[2] >> 8, p1[0]);
      if (side < 0) off = -off;
      ram.w32(obj + VEC5 + 4, off);
    }
    const before = ram.r32(obj + FLAGS);
    let now = ram.r32(obj + PATH_POS) < 0 || count - 1 <= progress >> 8 ? before | 4 : before & ~4;
    now = (now & 4) === (before & 4) || now & 0x10 ? now & ~0x10 : now | 0x10;
    ram.w32(obj + FLAGS, now);
    const flat = (x: number, z: number) => {
      const ax = Math.abs(x), az = Math.abs(z);
      return az < ax ? ax + Math.trunc(az / 2) : az + Math.trunc(ax / 2);
    };
    if (mode & 4) {
      const back = mode & 2 && ram.r32(obj + FLAGS) & 4;
      const heading = this.atan2(back ? -d[0] : d[0], back ? -d[2] : d[2]);
      ram.w32(obj + HEADING, heading);
      if (mode & 0x800) {
        ram.w32(obj + ROT + 8, heading); // the decompiler lost this call's arguments; the heading is the likely pair
        ram.w32(obj + ROTX_TARGET, -this.atan2(d[1], flat(d[0], d[2])));
      }
    } else if (mode & 0x800) {
      ram.w32(obj + ROTX_TARGET, this.atan2(d[1], flat(d[0], d[2])));
      ram.w32(obj + ROT + 8, this.atan2(-d[0], -d[2]));
    }
    for (let a = 0; a < 3; a++) out[a] = p0[a] + (Math.imul(d[a], frac) >> 8);
    return count;
  }
}

/** Rotation matrix the game uses for objects (model_setup_transform, transform_local_point). Rows of 3. */
export function rotation(r: number[], sin: (a: number) => number, cos: (a: number) => number): number[][] {
  const a = r[2], b = r[0], c = r[1] - r[2];
  const [sa, ca, sb, cb, sc, cc] = [sin(a), cos(a), sin(b), cos(b), sin(c), cos(c)];
  // columns: images of the local x, y and z axes
  const x = [ca * cc - cb * sa * sc, sb * sc, -(sa * cc + cb * ca * sc)];
  const y = [sa * sb, cb, ca * sb];
  const z = [ca * sc + cb * sa * cc, -sb * cc, cb * ca * cc - sa * sc];
  return [0, 1, 2].map((i) => [x[i], y[i], z[i]]);
}

/** Trig tables computed here when SCUS_949.00 is not available. */
export function computedTrig(): Trig {
  const sin = Int16Array.from({ length: 1025 }, (_, i) => Math.round(4096 * Math.sin((i / 4096) * 2 * Math.PI)));
  const atan = Int16Array.from({ length: 1025 }, (_, i) => Math.round((Math.atan(i / 1024) / (2 * Math.PI)) * 4096));
  return { sin, atan };
}

export { BASE };
