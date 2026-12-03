import { LEVEL_NAMES } from "./levels.ts";
import { Atmosphere } from "./atmosphere.ts";
import { readExe, type ExeTables } from "./exe.ts";
import { buildMesh, STRIDE } from "./mesh.ts";
import { entryCount, goolMap, loadingBanner, startZone } from "./nsd.ts";
import { modelFrame, objectSprites, spriteWorlds } from "./objects.ts";
import { entryName, loadNsf, TYPES, type Nsf } from "./nsf.ts";
import { pagePreview } from "./texture.ts";
import { Viewer } from "./viewer.ts";
import { computedTrig, Gool } from "./vm.ts";
import { decodeWgeo, type World } from "./wgeo.ts";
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
let viewer: Viewer | null = null;
let start: CameraPoint | null = null;
/** Tables from SCUS_949.00. Without them the world is drawn with vertex colours only. */
let exeTables: ExeTables | null = null;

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
function showWorld(id: number, nsf: Nsf, nsd: Uint8Array): string {
  const all = [...nsf.entries.values()];
  const worlds = new Map(all.filter((e) => e.type === 3).map((e) => [e.eid, decodeWgeo(e.items)]));
  const zones = new Map(all.filter((e) => e.type === 7).map((e) => [e.eid, decodeZone(e.items)]));
  const firstZone = zones.get(startZone(nsd) ?? -1) ?? zones.values().next().value;

  const layers = new Map([...nsf.textures.keys()].map((eid, i) => [eid, i]));
  const build = (list: World[]) => buildMesh(list, layers, exeTables !== null);
  const world = build([...worlds.values()].filter((w) => !w.sky));
  const skies = new Map([...worlds].filter(([, w]) => w.sky).map(([eid, w]) => [eid, build([w])]));
  const vm = new Gool(nsf, id, goolMap(nsd), [...zones.keys()], startZone(nsd), exeTables ?? computedTrig());
  const spawned = vm.spawnEntities();
  if (!viewer) {
    viewer = new Viewer($<HTMLCanvasElement>("view"));
    viewer.onPlayChange = showMode;
  }
  viewer.load({
    id,
    world,
    skies,
    zones: [...zones.values()],
    objects: {
      vm,
      model: (eid, frame) => {
        const model = modelFrame(nsf, eid, frame);
        return model ? build([model]) : null;
      },
      sprites: (views, right, up) => build(spriteWorlds(objectSprites(vm, views), right, up)),
    },
    pages: [...nsf.textures.values()],
    uvTemplates: exeTables?.uvTemplates ?? null,
    atmosphere: new Atmosphere(id, exeTables),
  });
  start = firstZone?.paths.find((p) => p.length)?.[0] ?? null;
  if (start) viewer.moveTo(start);
  showMode();

  const meshes = [world, ...skies.values()];
  const polys = meshes.reduce((n, m) => n + m.data.byteLength, 0) / (3 * STRIDE);
  const problems = meshes.reduce((n, m) => n + m.problems, 0);
  return `${polys} polygons, ${spawned} objects running their scripts${vm.crash() ? "" : ", no Crash in this level"}` + (problems ? `, ${problems} with problems` : "") +
    (exeTables ? "" : ", no textures (SCUS_949.00 not in the selection)");
}

async function showLevel(level: LevelFiles): Promise<void> {
  const mine = ++request;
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

    const world = showWorld(level.id, nsf, nsd);
    const chunks = [...nsf.chunkTypes.values()].reduce((a, b) => a + b, 0);
    status.textContent =
      `${title}: ${chunks} chunks, ${nsf.entries.size + nsf.textures.size} entries read, ${entryCount(nsd)} listed in the NSD, ${ms.toFixed(0)} ms; ${world}`;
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
  levelList.replaceChildren(
    ...levels.map((level) => {
      const button = document.createElement("button");
      button.textContent = `${hex(level.id)}  ${LEVEL_NAMES[level.id] ?? "(no name)"}`;
      button.addEventListener("click", () => {
        levelList.querySelector("[aria-current]")?.removeAttribute("aria-current");
        button.setAttribute("aria-current", "true");
        void showLevel(level);
      });
      return button;
    }),
  );
  status.textContent = levels.length ? `${levels.length} levels found. Pick one.` : "No levels found: each one needs both its .NSF and .NSD file.";
}

for (const id of ["folder", "files"]) {
  const input = $<HTMLInputElement>(id);
  input.addEventListener("change", () => {
    if (!input.files?.length) return;
    showFiles([...input.files]).catch((err) => (status.textContent = `Could not read the files: ${err}`));
  });
}

function showTab(id: "tab3d" | "tabEntries"): void {
  $("tab3d").setAttribute("aria-pressed", String(id === "tab3d"));
  $("tabEntries").setAttribute("aria-pressed", String(id === "tabEntries"));
  $("view").hidden = id !== "tab3d";
  detail.hidden = id !== "tabEntries";
}

$("tab3d").addEventListener("click", () => showTab("tab3d"));
$("tabEntries").addEventListener("click", () => showTab("tabEntries"));
$("textured").addEventListener("change", (e) => {
  if (viewer) viewer.textured = (e.target as HTMLInputElement).checked;
});
$("effects").addEventListener("change", (e) => {
  if (viewer) viewer.effects = (e.target as HTMLInputElement).checked;
});
$("objects").addEventListener("change", (e) => {
  if (viewer) viewer.showObjects = (e.target as HTMLInputElement).checked;
});
$("reset").addEventListener("click", () => {
  if (viewer && start) viewer.moveTo(start);
});
$("camera").addEventListener("click", () => viewer?.setPlay(!viewer.play));

/** Shows the controls for the current mode on the bar. */
function showMode(): void {
  if (!viewer) return;
  const playing = viewer.playing();
  $("camera").setAttribute("aria-pressed", String(!viewer.play));
  $("help").textContent = playing
    ? "Click the view. Arrows/WASD move, Space/K jump, J/Shift or L spin, drag to turn the camera, wheel to zoom, C free camera. Gamepads work too"
    : "Click the view, then WASD to fly, Q/E down/up, Shift faster, drag to look, wheel for speed" +
      (viewer.play ? "" : ", C to follow Crash");
}
