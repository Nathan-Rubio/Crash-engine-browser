import { AudioOutput } from "./audio/output.ts";
import { decompileLevel, type Decompiled, type GoolSource } from "./gool/decompile.ts";
import { LEVEL_NAMES } from "./levels.ts";
import { Atmosphere } from "./atmosphere.ts";
import { readExe, type ExeTables } from "./exe.ts";
import { buildMesh, STRIDE } from "./mesh.ts";
import { CARD_SIZE, CardDriver, CardImage } from "./memcard.ts";
import { entryCount, goolMap, loadingBanner, projection, startPath, startZone } from "./nsd.ts";
import { modelFrame, objectSprites, screenSprites, spriteWorlds } from "./objects.ts";
import { entryEid, entryName, loadNsf, NULL_EID, TYPES, type Nsf } from "./nsf.ts";
import { decodePicture } from "./screens.ts";
import { pagePreview } from "./texture.ts";
import { type CameraMode, Viewer } from "./viewer.ts";
import { computedTrig, Gool } from "./vm.ts";
import { decodeWgeo, withNodes, type World } from "./wgeo.ts";
import { decodeZone, type CameraPoint } from "./zones.ts";

interface LevelFiles {
  id: number;
  nsf: File;
  nsd: File;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const status = $("status");
const levelList = $("levels");
const detail = $("detail");
let request = 0;
/** The levels found in the selection, their list buttons, and the level being shown. */
let found: { level: LevelFiles; button: HTMLButtonElement }[] = [];
let shown: LevelFiles | null = null;
let viewer: Viewer | null = null;
/** The running level's interpreter (its globals go on to the next level the game asks for). */
let running: Gool | null = null;
let start: CameraPoint | null = null;
/** The level's GOOL entries; decompiled the first time the Scripts tab shows them. */
let scripts: {
  sources: GoolSource[];
  typeName: (t: number) => string | undefined;
  known: Set<number>;
  results: Map<string, Decompiled> | null;
} | null = null;
/** Tables from SCUS_949.00. Without them the world is drawn with vertex colours only. */
let exeTables: ExeTables | null = null;
/** Sound effects and music; the browser lets them start at the first click or key press. */
const audio = new AudioOutput();

/**
 * Memory card slot 1: a raw 128 KB card image (DuckStation's .mcd format) kept in the browser's storage, so saves stay
 * between visits. The driver lives as long as the page, like the game's, which allocates it at boot.
 */
const CARD_KEY = "nsf-engine.memcard";
function storedCard(): CardImage {
  try {
    const text = localStorage.getItem(CARD_KEY);
    if (text) {
      const raw = atob(text);
      if (raw.length === CARD_SIZE) return keep(new CardImage(Uint8Array.from(raw, (c) => c.charCodeAt(0))));
    }
  } catch {
    // no storage (private window) or a broken entry: start with a blank card
  }
  return keep(new CardImage());
}
function keep(image: CardImage): CardImage {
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
const memoryCard = new CardDriver(storedCard());

const hex = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");
const bytes = async (f: File) => new Uint8Array(await f.arrayBuffer());

function findLevels(files: Iterable<File>): LevelFiles[] {
  const found = new Map<number, Partial<LevelFiles>>();
  for (const f of files) {
    const m = /^S([0-9A-F]{7})\.(NSF|NSD)$/i.exec(f.name);
    if (!m) continue;
    const id = parseInt(m[1], 16);
    const level = found.get(id) ?? { id };
    level[m[2].toLowerCase() as "nsf" | "nsd"] = f;
    found.set(id, level);
  }
  return [...found.values()].filter((l): l is LevelFiles => !!l.nsf && !!l.nsd).sort((a, b) => a.id - b.id);
}

function drawImage(image: ImageData): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  canvas.getContext("2d")!.putImageData(image, 0, 0);
  return canvas;
}

/** Builds the 3D view of a level and returns a line about it for the status bar. */
function showWorld(id: number, nsf: Nsf, nsd: Uint8Array, carried: Int32Array | null): string {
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
  running = vm;
  vm.card = memoryCard;
  audio.sound.start(nsf, id, vm);
  vm.sound = audio.sound;
  const atmosphere = new Atmosphere(id, exeTables);
  atmosphere.onThunder = (t) => audio.sound.thunder(entryEid(t.name), t.pitch, t.delay, t.volume);
  const spawned = vm.spawnEntities();
  if (!viewer) {
    viewer = new Viewer($<HTMLCanvasElement>("view"));
    viewer.onModeChange = showMode;
    viewer.onLevelRequest = levelRequest;
  }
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
  start = firstZone?.paths.find((p) => p.length)?.[0] ?? null;
  if (start) viewer.moveTo(start);
  showMode();

  const meshes = [world, ...skies.values()];
  const polys = meshes.reduce((n, m) => n + m.data.byteLength, 0) / (3 * STRIDE);
  const problems = meshes.reduce((n, m) => n + m.problems, 0);
  const who = vm.screens ? ", title screens (Enter = Start, Space = X)" : vm.crash() ? "" : ", no Crash in this level";
  return `${polys} polygons, ${spawned} objects running their scripts${who}` + (problems ? `, ${problems} with problems` : "") +
    (exeTables ? "" : ", no textures (SCUS_949.00 not in the selection)");
}

/**
 * Marks the level's button and shows it; `note` goes after the status line once it is loaded. `carried`: the globals
 * of the level before (lives, fruit, progress), when the game itself switches levels; null starts a new game.
 */
function pickLevel(level: LevelFiles, note = "", carried: Int32Array | null = null): void {
  levelList.querySelector("[aria-current]")?.removeAttribute("aria-current");
  found.find((f) => f.level === level)?.button.setAttribute("aria-current", "true");
  void showLevel(level, note, carried);
}

/**
 * The game asked for another level (g_nextLevelId): the island map picked one, or a level ended, was quit, or the
 * lives ran out (all three go back to the title level 0x19). The globals go along, as they do in the game.
 */
function levelRequest(id: number, gameMode: number, paused: boolean): void {
  const target = found.find((f) => f.level.id === id)?.level;
  const carried = running?.globalWords() ?? null;
  if (target) {
    pickLevel(target, "", carried);
    return;
  }
  if (!shown) return;
  const why =
    gameMode === 0x200 ? "Game Over" : paused ? "Quit to the map" : gameMode === 0x300 || gameMode === 0x400 ? "Level finished" : `Level ${hex(id)} asked for`;
  const where = id === 0x19 ? "the title level (S0000019) is not in the selection" : `level ${hex(id)} is not in the selection`;
  pickLevel(shown, `${why}: ${where}, so this level starts again as a new game.`);
}

async function showLevel(level: LevelFiles, note = "", carried: Int32Array | null = null): Promise<void> {
  const mine = ++request;
  shown = level;
  const title = `${hex(level.id)} ${LEVEL_NAMES[level.id] ?? "(no name)"}`;
  status.textContent = `Reading ${title}...`;
  try {
    const [nsfData, nsd] = await Promise.all([bytes(level.nsf), bytes(level.nsd)]);
    if (mine !== request) return; // another level was picked meanwhile
    const began = performance.now();
    const nsf = loadNsf(nsfData);
    const ms = performance.now() - began;

    detail.replaceChildren();
    const banner = loadingBanner(nsd);
    if (banner) detail.append(drawImage(new ImageData(banner.rgba, banner.width, banner.height)));

    const groups = new Map<number, string[]>();
    for (const e of nsf.entries.values()) {
      const names = groups.get(e.type) ?? [];
      names.push(entryName(e.eid));
      groups.set(e.type, names);
    }
    if (nsf.textures.size) groups.set(5, [...nsf.textures.keys()].map(entryName));
    const table = document.createElement("table");
    const addRow = (tag: "th" | "td", cells: string[]) => {
      const row = table.insertRow();
      for (const text of cells) {
        const cell = document.createElement(tag);
        cell.textContent = text;
        row.append(cell);
      }
    };
    addRow("th", ["Type", "Count", "Entries"]);
    for (const [type, names] of [...groups].sort((a, b) => a[0] - b[0])) {
      addRow("td", [TYPES[type] ?? String(type), String(names.length), names.sort().join(" ")]);
    }
    detail.append(table);

    const heading = document.createElement("h2");
    heading.textContent = "Texture pages (raw 4-bit view, no palette)";
    detail.append(heading);
    for (const [eid, page] of nsf.textures) {
      const name = document.createElement("div");
      name.textContent = entryName(eid);
      detail.append(name, drawImage(pagePreview(page)));
    }

    setScripts(nsf, nsd);
    const world = showWorld(level.id, nsf, nsd, carried);
    const chunks = [...nsf.chunkTypes.values()].reduce((a, b) => a + b, 0);
    status.textContent =
      `${title}: ${chunks} chunks, ${nsf.entries.size + nsf.textures.size} entries read, ${entryCount(nsd)} listed in the NSD, ${ms.toFixed(0)} ms; ${world}` +
      (note ? `. ${note}` : "");
  } catch (err) {
    if (mine === request) status.textContent = `Could not read ${title}: ${err}`;
  }
}

async function showFiles(files: File[]): Promise<void> {
  const mine = ++request;
  const exe = files.find((f) => f.name.toUpperCase() === "SCUS_949.00");
  const table = exe ? readExe(await bytes(exe)) : null;
  if (mine !== request) return;
  exeTables = table;
  const levels = findLevels(files);
  detail.replaceChildren();
  found = levels.map((level) => {
    const button = document.createElement("button");
    button.textContent = `${hex(level.id)}  ${LEVEL_NAMES[level.id] ?? "(no name)"}`;
    button.addEventListener("click", () => pickLevel(level));
    return { level, button };
  });
  levelList.replaceChildren(...found.map((f) => f.button));
  status.textContent = levels.length ? `${levels.length} levels found. Pick one.` : "No levels found: each one needs both its .NSF and .NSD file.";
}

for (const id of ["folder", "files"]) {
  const input = $<HTMLInputElement>(id);
  input.addEventListener("change", () => {
    if (!input.files?.length) return;
    showFiles([...input.files]).catch((err) => (status.textContent = `Could not read the files: ${err}`));
  });
}

// Memory card: put in a card image (a DuckStation .mcd, for instance) or save the current one as a file
$<HTMLInputElement>("cardFile").addEventListener("change", async (e) => {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  const data = await bytes(file);
  input.value = "";
  if (data.length !== CARD_SIZE) {
    status.textContent = `${file.name} is not a memory card image: a raw PS1 card is ${CARD_SIZE} bytes (DuckStation's .mcd, .mcr).`;
    return;
  }
  const image = keep(new CardImage(data));
  image.onChange?.();
  memoryCard.insert(image);
  const saves = image.files().filter((f) => f.name.startsWith("BASCUS-94900")).length;
  status.textContent = `Memory card: ${file.name} is in slot 1 (${image.files().length} files, ${saves} Crash Bandicoot saves).`;
});
$("cardSave").addEventListener("click", () => {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([memoryCard.card.data.slice()], { type: "application/octet-stream" }));
  link.download = "nsf-engine-card.mcd";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
});

type Tab = "tab3d" | "tabEntries" | "tabScripts";
function showTab(id: Tab): void {
  for (const t of ["tab3d", "tabEntries", "tabScripts"] as Tab[]) $(t).setAttribute("aria-pressed", String(id === t));
  $("view").hidden = id !== "tab3d";
  detail.hidden = id !== "tabEntries";
  $("scripts").hidden = id !== "tabScripts";
  if (id === "tabScripts") showScript();
}

/** Lists the level's GOOL entries in the Scripts tab (Crash first, then by name). */
function setScripts(nsf: Nsf, nsd: Uint8Array): void {
  const map = goolMap(nsd);
  const sources = [...nsf.entries.values()]
    .filter((e) => e.type === 11)
    .map((e) => ({ name: entryName(e.eid), eid: e.eid, items: e.items }))
    .sort((a, b) => Number(b.name === "WillC") - Number(a.name === "WillC") || a.name.localeCompare(b.name));
  const known = new Set([...nsf.entries.keys(), ...nsf.textures.keys()].map((e) => e >>> 0));
  scripts = { sources, typeName: (t) => (map[t] !== undefined && map[t] !== NULL_EID ? entryName(map[t]) : undefined), known, results: null };
  const select = $<HTMLSelectElement>("scriptEntry");
  select.replaceChildren(
    ...sources.map((g) => {
      const option = document.createElement("option");
      option.value = option.textContent = g.name;
      return option;
    }),
  );
  if (!$("scripts").hidden) showScript();
}

function showScript(): void {
  const text = $("scriptText");
  const info = $("scriptInfo");
  if (!scripts || !scripts.sources.length) {
    text.textContent = scripts ? "This level has no GOOL scripts." : "Pick a level first.";
    info.textContent = "";
    return;
  }
  if (!scripts.results) {
    const began = performance.now();
    scripts.results = decompileLevel(scripts.sources, { typeName: scripts.typeName, knownEids: scripts.known });
    console.log(`decompiled ${scripts.sources.length} GOOL entries in ${(performance.now() - began).toFixed(0)} ms`);
  }
  const name = $<HTMLSelectElement>("scriptEntry").value;
  const r = scripts.results.get(name);
  if (!r) return;
  text.textContent = r.text;
  text.scrollTop = 0;
  const s = r.stats;
  info.textContent = `${s.functions} entry points, ${s.instructions} instructions, ${s.gotos} gotos` +
    (s.problems.length ? `, ${s.problems.length} problems (listed at the end)` : "") +
    ". Decompiled from the GOOL bytecode; names ending in ? are guesses.";
}

$("tab3d").addEventListener("click", () => showTab("tab3d"));
$("tabEntries").addEventListener("click", () => showTab("tabEntries"));
$("tabScripts").addEventListener("click", () => showTab("tabScripts"));
$("scriptEntry").addEventListener("change", showScript);
$("textured").addEventListener("change", (e) => {
  if (viewer) viewer.textured = (e.target as HTMLInputElement).checked;
});
$("effects").addEventListener("change", (e) => {
  if (viewer) viewer.effects = (e.target as HTMLInputElement).checked;
});
$("objects").addEventListener("change", (e) => {
  if (viewer) viewer.showObjects = (e.target as HTMLInputElement).checked;
});
$("sound").addEventListener("change", (e) => {
  audio.enabled = (e.target as HTMLInputElement).checked;
});
$("reset").addEventListener("click", () => {
  if (viewer && start) viewer.moveTo(start);
});
$("camera").addEventListener("change", (e) => viewer?.setCameraMode((e.target as HTMLSelectElement).value as CameraMode));

/** Shows the controls for the current camera on the bar. */
function showMode(): void {
  if (!viewer) return;
  const mode = viewer.cameraMode;
  $<HTMLSelectElement>("camera").value = mode;
  const pad = "Click the view. Arrows/WASD move, Space/K jump, J/Shift or L spin, Enter pause (then Backspace quits)";
  $("help").textContent = !viewer.playing()
    ? "Click the view, then WASD to fly, Q/E down/up, Shift faster, drag to look, wheel for speed, C to change camera"
    : mode === "orbit"
      ? `${pad}, drag to turn the camera, wheel to zoom, C to change camera. Gamepads work too`
      : `${pad}, C to change camera. Gamepads work too`;
}
