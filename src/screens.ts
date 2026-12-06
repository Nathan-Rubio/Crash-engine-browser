// The title level's (0x19) screens: the splash pictures, the title, the menus, the Game Over screen and the island
// map. Each screen is a zone of 3D objects (`<id>_pZ`), often over a 2D tile picture (MDAT `<c>MapP`, its IMAG tile
// columns and IPAL palettes). A port of screens_start (80031BF8), screen_load (80031EB4), screen_set_zone (80031D50)
// and screen_render (800326D8). The GOOL objects pick the next screen by writing g[18].
import { entryEid, type Nsf } from "./nsf.ts";
import type { Ram } from "./ram.ts";

/** What the screen code needs from the interpreter. */
export interface ScreenHost {
  readonly ram: Ram;
  global(n: number): number;
  setGlobal(n: number, v: number): void;
  /** gool_list_foreach_postorder(gool_object_kill): every object goes, the player too (in this level). */
  killAll(): void;
  /** g_paused = 0; with `notify` the pause screen hears event 0xC00 first. */
  unpause(notify: boolean): void;
  /** camera_set_path(zone, its path 0, 0, 2) after loading the zone. */
  setZone(zone: number): void;
  /** entity_spawn(mdat, index): the MDAT's own entities (the menus of the 2D screens). */
  spawnEntity(mdat: number, index: number): void;
  /** Writes the projection (level header +0x114, FUN_80017790). */
  setProjection(h: number): void;
  /** progress_reset(1) (80026200): a new game. */
  progressReset(): void;
}

// globals
const G_UPDATE_MASK_NEXT = 4, G_UPDATE_MASK = 9, G_SCREEN_SET = 11, G_GAME_MODE = 17, G_SCREEN = 18, G_MAP_LEVEL = 20;
const G_MAP_X = 44, G_MAP_Y = 45, G_PROGRESS = 47, G_MAP_POSITION = 48, G_PAUSE = 74, G_FADE = 106;

export class Screens {
  /** +0x3598: 0/1 start, 2, 3 shown, 5 fading out, 6 fading in, 7 switch. */
  private state = 0;
  /** +0x35D0: the screen loaded; +0x35D4: the screen asked for (g[18] when it was last seen). */
  private current = 0;
  private requested = 0;
  /** +0x359C: the tile picture is drawn. */
  pictureOn = false;
  /** Words 0, 5, 6: the MDAT entry of the screen, and the picture's scroll in pixels. */
  mdat = 0;
  scroll = [0, 0];
  private readonly host: ScreenHost;

  constructor(host: ScreenHost) {
    this.host = host;
  }

  private g(n: number): number {
    return this.host.global(n) | 0;
  }

  /** screens_start (80031BF8), when the level opens: the screen to show from g_gameMode and g[18]. */
  start(): void {
    const h = this.host;
    h.setGlobal(G_UPDATE_MASK_NEXT, (this.g(G_UPDATE_MASK_NEXT) & 0xfffe3ff0) | 0x20000);
    const mode = this.g(G_GAME_MODE);
    const screen = this.g(G_SCREEN);
    if (mode === 0x200 || mode === 0x600) {
      // Game Over: the Continue screen; a demo that ends: the title
      const s = mode === 0x200 ? 0xc : 5;
      h.setGlobal(G_SCREEN, s);
      this.requested = this.current = s;
      this.state = 1;
    } else if ([0, 0x100, 0x300, 0x400].includes(mode)) {
      this.requested = screen;
      this.current = screen;
      this.state = 1;
    }
    this.load();
  }

  /** screen_load (80031EB4): the zone, projection, update mask and tile picture of screen `current`. */
  private load(): void {
    const h = this.host;
    const s = this.current;
    h.setGlobal(G_PAUSE, 0);
    h.setProjection(s === 6 || s === 0xf ? 0x25 : [5, 8, 0xc, 0xd, 0xe].includes(s) ? 0x37 : 0x5a);
    // the zone and how the screen mixes 3D and 2D: 0 = picture (objects wait for the fade), 1 = 3D only, 3 = both
    let zone = "0a_pZ";
    let mode = 0;
    switch (s) {
      case 5:
        h.progressReset();
        [zone, mode] = ["0c_pZ", 3];
        break;
      case 6:
        [zone, mode] = ["0f_pZ", 1];
        break;
      case 8:
        [zone, mode] = ["0d_pZ", 3];
        break;
      case 0xc:
        [zone, mode] = ["0b_pZ", 1];
        break;
      case 0xd:
      case 0xe:
        [zone, mode] = ["0e_pZ", 1];
        break;
      case 0xf: {
        // the island map: the zone where Crash stands, from the last level played (g[20])
        const at = this.g(G_MAP_LEVEL);
        zone = at === 99 || at < 10 ? (at === 9 ? "1e_pZ" : "1a_pZ") : at - 0x12 >>> 0 > 0x1f ? "2b_pZ" : "3a_pZ";
        mode = 1;
        break;
      }
    }
    if (mode === 0) this.setZone(zone, 0);
    h.setGlobal(G_MAP_X, 0);
    h.setGlobal(G_MAP_Y, 0);
    if (s >= 1 && s <= 4) h.setGlobal(G_SCREEN_SET, ~s);
    else if (mode !== 0) this.setZone(zone, mode);
    else {
      h.setGlobal(G_SCREEN_SET, 0);
      this.pictureOn = true;
    }
    h.setGlobal(G_UPDATE_MASK_NEXT, this.g(G_UPDATE_MASK_NEXT) | 0x200000);
    this.mdat = h.ram.entry(entryEid(`${s.toString(16)}MapP`));
    this.scroll = [0, 0];
    if (!this.mdat || !(this.g(G_UPDATE_MASK_NEXT) & 0x20000) || !this.pictureOn) return;
    const ram = h.ram;
    const head = ram.r32(this.mdat + 0x10);
    for (let i = 0; i < ram.r32(head + 0xc); i++) {
      // an entity waits for the game's progress (s16 at +0x18 against g[47])
      if (ram.s16(ram.r32(this.mdat + 0x18 + 4 * i) + 0x18) >>> 0 <= this.g(G_PROGRESS) >>> 0) h.spawnEntity(this.mdat, i);
    }
  }

  /** screen_set_zone (80031D50). */
  private setZone(name: string, mode: number): void {
    const h = this.host;
    h.unpause(false);
    h.killAll();
    if (mode === 1) {
      h.setGlobal(G_UPDATE_MASK_NEXT, 0xffff);
      this.pictureOn = false;
    } else if (mode === 0) {
      h.setGlobal(G_UPDATE_MASK_NEXT, (this.g(G_UPDATE_MASK_NEXT) & 0xfffe3ff0) | 0x20000);
      this.pictureOn = true;
    } else if (mode === 3) {
      h.setGlobal(G_UPDATE_MASK_NEXT, 0x2fffc);
      this.pictureOn = true;
    }
    const zone = h.ram.entry(entryEid(name));
    if (zone) h.setZone(zone);
  }

  /** screen_render (800326D8), after the objects each frame: fades between screens and switches them. */
  render(): void {
    const h = this.host;
    if (this.state === 0 || this.state === 1) {
      h.setGlobal(G_FADE, 0x120);
      h.setGlobal(G_UPDATE_MASK_NEXT, this.g(G_UPDATE_MASK_NEXT) | 0xc);
      this.state = 6;
    } else if (this.state === 2) {
      this.state = 6;
      h.setGlobal(G_FADE, 0x120);
    }
    if (this.state === 5) {
      if (this.g(G_FADE) === 0) {
        this.state = 7;
        h.setGlobal(G_UPDATE_MASK_NEXT, this.g(G_UPDATE_MASK_NEXT) & ~0xc);
      }
    } else if (this.state === 6) {
      if (this.g(G_FADE) === 0) this.state = 3;
    } else if (this.state === 7) {
      h.killAll();
      this.state = 1;
      this.current = this.requested;
      this.load();
      return;
    }
    const screen = this.g(G_SCREEN);
    if (screen !== this.requested) {
      h.unpause(true);
      h.setGlobal(G_FADE, -0x100);
      this.requested = screen;
      this.state = 5;
    }
  }

  /** The screen being shown, and whether its tile picture is drawn this frame (g_updateMask 0x20000). */
  picture(): { mdat: number; scroll: number[] } | null {
    return this.pictureOn && this.mdat && this.g(G_UPDATE_MASK) & 0x20000 ? { mdat: this.mdat, scroll: this.scroll } : null;
  }

  screen(): number {
    return this.current;
  }
}

/** A screen's tile picture as RGBA (colour 0 of a palette is transparent, like on the PS1). */
export interface Picture {
  width: number;
  height: number;
  rgba: Uint8Array;
}

/** Decodes MDAT `eid` with its IMAG columns and IPAL palettes (as tools/screens.py). */
export function decodePicture(nsf: Nsf, eid: number): Picture | null {
  const mdat = nsf.entries.get(eid);
  if (!mdat || mdat.type !== 17) return null;
  const head = new DataView(mdat.items[0].buffer, mdat.items[0].byteOffset, mdat.items[0].byteLength);
  const w = (i: number) => head.getUint32(4 * i, true);
  const [cols, rows] = [w(0), w(1)];
  const width = cols * 16, height = rows * 16;
  const rgba = new Uint8Array(width * height * 4);
  const palettes = new Map<number, Uint8Array | null>();
  const palette = (index: number) => {
    let p = palettes.get(index);
    if (p !== undefined) return p;
    const items = nsf.entries.get(w(0x1e + Math.floor(index / 120)))?.items;
    const item = items?.[index % 120];
    p = null;
    if (item) {
      const dv = new DataView(item.buffer, item.byteOffset, item.byteLength);
      p = new Uint8Array(256 * 4);
      for (let i = 0; i < 256; i++) {
        const c = dv.getUint16(2 * i, true);
        p.set([((c & 31) * 255) / 31, (((c >> 5) & 31) * 255) / 31, (((c >> 10) & 31) * 255) / 31, c ? 255 : 0], 4 * i);
      }
    }
    palettes.set(index, p);
    return p;
  };
  for (let cx = 0; cx < cols; cx++) {
    const column = nsf.entries.get(w(0x6c + cx));
    if (!column) continue;
    for (let cy = 0; cy < Math.min(rows, column.items.length); cy++) {
      const tile = column.items[cy];
      const header = new DataView(tile.buffer, tile.byteOffset, 4).getUint32(0, true);
      if (header & 0x80000000) continue; // empty tile
      const pal = palette(header & 0x1ff);
      if (!pal) continue;
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const c = tile[4 + 16 * y + x];
          rgba.set(pal.subarray(4 * c, 4 * c + 4), 4 * ((cy * 16 + y) * width + cx * 16 + x));
        }
      }
    }
  }
  return { width, height, rgba };
}
