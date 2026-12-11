// What both pages share: building a running level (world, objects, sound) into the viewer, and memory card slot 1.
import { Atmosphere } from "./atmosphere.ts";
import type { AudioOutput } from "./audio/output.ts";
import type { ExeTables } from "./exe.ts";
import { buildMesh, STRIDE } from "./mesh.ts";
import { CARD_SIZE, CardDriver, CardImage } from "./memcard.ts";
import { goolMap, projection, startPath, startZone } from "./nsd.ts";
import { modelFrame, objectSprites, screenSprites, spriteWorlds } from "./objects.ts";
import { entryEid, type Nsf } from "./nsf.ts";
import { decodePicture } from "./screens.ts";
import type { Viewer } from "./viewer.ts";
import { computedTrig, Gool } from "./vm.ts";
import { decodeWgeo, withNodes, type World } from "./wgeo.ts";
import { decodeZone, type CameraPoint } from "./zones.ts";

export interface Running {
  vm: Gool;
  /** The first camera point of the start zone (where the free camera starts). */
  start: CameraPoint | null;
  spawned: number;
  polygons: number;
  problems: number;
}

/**
 * Starts level `id` in the viewer: its world and skies, its objects running their scripts, its sound. `carried`: the
 * globals of the level before (lives, fruit, progress), when the game itself switches levels; null starts a new game.
 */
export function startLevel(
  viewer: Viewer,
  id: number,
  nsf: Nsf,
  nsd: Uint8Array,
  carried: Int32Array | null,
  exeTables: ExeTables | null,
  audio: AudioOutput,
  card: CardDriver,
): Running {
  const all = [...nsf.entries.values()];
  const worlds = new Map(all.filter((e) => e.type === 3).map((e) => [e.eid, decodeWgeo(e.items)]));
  const zones = new Map(all.filter((e) => e.type === 7).map((e) => [e.eid, decodeZone(e.items)]));
  const firstZone = zones.get(startZone(nsd) ?? -1) ?? zones.values().next().value;

  const layers = new Map([...nsf.textures.keys()].map((eid, i) => [eid, i]));
  const build = (list: World[]) => buildMesh(list, layers, exeTables !== null);
  const world = build([...worlds.values()].filter((w) => !w.sky));
  const skies = new Map([...worlds].filter(([, w]) => w.sky).map(([eid, w]) => [eid, build([w])]));
  const solid = [...worlds].filter(([, w]) => !w.sky);
  const worldParts =
    id === 0x19 ? (reached: (node: number) => boolean) => new Map(solid.map(([eid, w]) => [eid, build([withNodes(w, reached)])])) : undefined;
  const vm = new Gool(nsf, id, goolMap(nsd), [...zones.keys()], startZone(nsd), exeTables ?? computedTrig(), startPath(nsd), carried);
  vm.card = card;
  audio.sound.start(nsf, id, vm);
  vm.sound = audio.sound;
  const atmosphere = new Atmosphere(id, exeTables);
  atmosphere.onThunder = (t) => audio.sound.thunder(entryEid(t.name), t.pitch, t.delay, t.volume);
  const spawned = vm.spawnEntities();
  viewer.load({
    id,
    world,
    skies,
    zones: [...zones.values()],
    zonesByEid: zones,
    worldParts,
    projection: projection(nsd),
    objects: {
      vm,
      model: (eid, frame) => {
        const model = modelFrame(nsf, eid, frame);
        return model ? build([model]) : null;
      },
      sprites: (views, right, up) => build(spriteWorlds(objectSprites(vm, views, true), right, up)),
      hud: (views) => build(spriteWorlds(screenSprites(vm, views), [1, 0, 0], [0, 1, 0])),
    },
    picture: (eid) => decodePicture(nsf, eid),
    pages: [...nsf.textures.values()],
    uvTemplates: exeTables?.uvTemplates ?? null,
    atmosphere,
  });
  const start = firstZone?.paths.find((p) => p.length)?.[0] ?? null;
  if (start) viewer.moveTo(start);
  const meshes = [world, ...skies.values()];
  return {
    vm,
    start,
    spawned,
    polygons: meshes.reduce((n, m) => n + m.data.byteLength, 0) / (3 * STRIDE),
    problems: meshes.reduce((n, m) => n + m.problems, 0),
  };
}

/**
 * Memory card slot 1: a raw 128 KB card image (DuckStation's .mcd format) kept in the browser's storage, so saves stay
 * between visits. The driver lives as long as the page, like the game's, which allocates it at boot.
 */
const CARD_KEY = "nsf-engine.memcard";

export function storedCard(): CardImage {
  try {
    const text = localStorage.getItem(CARD_KEY);
    if (text) {
      const raw = atob(text);
      if (raw.length === CARD_SIZE) return keepCard(new CardImage(Uint8Array.from(raw, (c) => c.charCodeAt(0))));
    }
  } catch {
    // no storage (private window) or a broken entry: start with a blank card
  }
  return keepCard(new CardImage());
}

/** Saves the card to the browser's storage whenever it changes. */
export function keepCard(image: CardImage): CardImage {
  image.onChange = () => {
    let raw = "";
    for (let i = 0; i < image.data.length; i += 0x8000) raw += String.fromCharCode(...image.data.subarray(i, i + 0x8000));
    try {
      localStorage.setItem(CARD_KEY, btoa(raw));
    } catch {
      // storage full or unavailable: the card lasts until the page closes
    }
  };
  return image;
}

/** Puts a card image file in slot 1; an error message if it is not one. */
export function insertCard(card: CardDriver, data: Uint8Array): string | null {
  if (data.length !== CARD_SIZE) return `not a memory card image: a raw PS1 card is ${CARD_SIZE} bytes (DuckStation's .mcd, .mcr)`;
  const image = keepCard(new CardImage(data));
  image.onChange?.();
  card.insert(image);
  return null;
}

/** Downloads the card in slot 1 as a file. */
export function downloadCard(card: CardDriver, name: string): void {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([card.card.data.slice()], { type: "application/octet-stream" }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
