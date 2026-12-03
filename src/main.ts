import { LEVEL_NAMES } from "./levels.ts";
import { entryCount, loadingBanner } from "./nsd.ts";
import { entryName, loadNsf, TYPES } from "./nsf.ts";

interface LevelFiles {
  id: number;
  nsf: File;
  nsd: File;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const folder = $<HTMLInputElement>("folder");
const status = $("status");
const levelList = $("levels");
const detail = $("detail");
let request = 0;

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

async function showLevel(level: LevelFiles): Promise<void> {
  const mine = ++request;
  const title = `${hex(level.id)} ${LEVEL_NAMES[level.id] ?? "(no name)"}`;
  status.textContent = `Reading ${title}...`;
  try {
    const [nsfData, nsd] = await Promise.all([bytes(level.nsf), bytes(level.nsd)]);
    if (mine !== request) return; // another level was picked meanwhile
    const start = performance.now();
    const nsf = loadNsf(nsfData);
    const ms = performance.now() - start;

    detail.replaceChildren();
    const banner = loadingBanner(nsd);
    if (banner) {
      const canvas = document.createElement("canvas");
      canvas.width = banner.width;
      canvas.height = banner.height;
      canvas.getContext("2d")!.putImageData(new ImageData(banner.rgba, banner.width, banner.height), 0, 0);
      detail.append(canvas);
    }

    const groups = new Map<number, string[]>();
    for (const e of nsf.entries.values()) {
      const names = groups.get(e.type) ?? [];
      names.push(entryName(e.eid));
      groups.set(e.type, names);
    }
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

    const chunks = [...nsf.chunkTypes.values()].reduce((a, b) => a + b, 0);
    status.textContent =
      `${title}: ${chunks} chunks, ${nsf.entries.size} entries read, ${entryCount(nsd)} listed in the NSD, ${ms.toFixed(0)} ms`;
  } catch (err) {
    if (mine === request) status.textContent = `Could not read ${title}: ${err}`;
  }
}

folder.addEventListener("change", () => {
  request++;
  const levels = findLevels(folder.files ?? []);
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
  status.textContent = levels.length ? `${levels.length} levels found. Pick one.` : "No NSF/NSD pairs in that folder.";
});
