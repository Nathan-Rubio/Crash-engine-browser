// The game page: just the game, from the boot screens on, played from files read out of the player's own disc image.
import { AudioOutput } from "./audio/output.ts";
import { checkGame, Disc, wantedFile } from "./disc.ts";
import { readExe, type ExeTables } from "./exe.ts";
import { forget, keepStored, readStored, store, storedNames } from "./gamefiles.ts";
import { CardDriver } from "./memcard.ts";
import { loadNsf } from "./nsf.ts";
import { downloadCard, insertCard, startLevel, storedCard } from "./session.ts";
import { Viewer } from "./viewer.ts";
import type { Gool } from "./vm.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>("view");
const setup = $("setup"), ready = $("ready"), menu = $("menu"), loading = $("loading"), menuButton = $("menuButton");
const setupStatus = $("setupStatus"), menuStatus = $("menuStatus");
const progress = $<HTMLProgressElement>("progress");

/** Written last when a disc image has been read, so a half-finished copy is never played from. */
const COMPLETE = "_COMPLETE";
const TITLE_LEVEL = 0x19;
const VOLUME_KEY = "nsf-engine.volume";

const audio = new AudioOutput();
const memoryCard = new CardDriver(storedCard());
let viewer: Viewer | null = null;
let exeTables: ExeTables | null = null;
let running: Gool | null = null;
let playing = false;
let request = 0;

const levelName = (id: number, ext: "NSF" | "NSD") => `S${id.toString(16).toUpperCase().padStart(7, "0")}.${ext}`;

function say(el: HTMLElement, text: string, error = false): void {
  el.textContent = text;
  el.classList.toggle("error", error);
}

// ---- first visit: the disc image ---------------------------------------------------------------------------------

async function importDisc(files: File[]): Promise<void> {
  const image = files.filter((f) => !/\.cue$/i.test(f.name)).sort((a, b) => b.size - a.size)[0];
  if (!image) {
    say(setupStatus, "That is the .cue file only: open the .bin file next to it (or both together).", true);
    return;
  }
  $<HTMLButtonElement>("pick").disabled = true;
  progress.hidden = false;
  progress.value = 0;
  try {
    say(setupStatus, `Reading ${image.name}…`);
    const disc = await Disc.open(image);
    const all = await disc.files();
    const problem = await checkGame(disc, all);
    if (problem) throw new Error(problem);
    const wanted = all.filter((f) => wantedFile(f.name));
    if (!wanted.some((f) => f.name.toUpperCase() === levelName(TITLE_LEVEL, "NSF"))) throw new Error("the disc image has no level files");
    await forget();
    const total = wanted.reduce((n, f) => n + f.size, 0);
    let read = 0;
    for (const f of wanted) {
      await store(f.name, await disc.read(f));
      read += f.size;
      progress.value = read / total;
      say(setupStatus, `Copying the game files: ${Math.round((100 * read) / total)} %`);
    }
    await store(COMPLETE, new Uint8Array(1));
    await keepStored();
    say(setupStatus, "");
    progress.hidden = true;
    await showReady();
  } catch (err) {
    progress.hidden = true;
    const text = err instanceof Error ? err.message : String(err);
    const full = /quota|space/i.test(text) ? "The browser has no room for the game files (about 220 MB). Free some space and try again." : text;
    say(setupStatus, `Could not use ${image.name}: ${full}`, true);
  } finally {
    $<HTMLButtonElement>("pick").disabled = false;
  }
}

$("pick").addEventListener("click", () => $<HTMLInputElement>("disc").click());
$<HTMLInputElement>("disc").addEventListener("change", (e) => {
  const input = e.target as HTMLInputElement;
  const files = [...(input.files ?? [])];
  input.value = "";
  if (files.length) void importDisc(files);
});

// ---- playing ----------------------------------------------------------------------------------------------------

async function showReady(): Promise<void> {
  const exe = await readStored("SCUS_949.00");
  exeTables = exe ? readExe(exe) : null;
  setup.hidden = true;
  ready.hidden = false;
  $("start").focus();
}

/** Starts a level from the stored files; `carried` = the globals of the level before (null: a new game). */
async function play(id: number, carried: Int32Array | null): Promise<void> {
  const mine = ++request;
  const slow = setTimeout(() => (loading.hidden = false), 300);
  try {
    const [nsf, nsd] = await Promise.all([readStored(levelName(id, "NSF")), readStored(levelName(id, "NSD"))]);
    if (mine !== request) return;
    if (!nsf || !nsd) throw new Error(`level ${id.toString(16).toUpperCase()} is missing from the stored game files`);
    if (!viewer) {
      viewer = new Viewer(canvas);
      viewer.lockCamera = true;
      viewer.onLevelRequest = (next) => void play(next, running?.globalWords() ?? null);
    }
    running = startLevel(viewer, id, loadNsf(nsf), nsd, carried, exeTables, audio, memoryCard).vm;
    viewer.setCameraMode("game");
  } catch (err) {
    openMenu();
    say(menuStatus, `${err instanceof Error ? err.message : err}. Try "Forget the game files" and open the disc image again.`, true);
  } finally {
    clearTimeout(slow);
    loading.hidden = true;
  }
}

$("start").addEventListener("click", () => {
  ready.hidden = true;
  playing = true;
  void audio.start();
  canvas.focus();
  void play(TITLE_LEVEL, null);
});

// ---- the menu ---------------------------------------------------------------------------------------------------

function openMenu(): void {
  if (!playing || !menu.hidden) return;
  menu.hidden = false;
  if (viewer) viewer.frozen = true;
  audio.paused = true;
  say(menuStatus, "");
  $("resume").focus();
}

function closeMenu(): void {
  if (menu.hidden) return;
  menu.hidden = true;
  if (viewer) viewer.frozen = false;
  audio.paused = false;
  canvas.focus();
}

window.addEventListener(
  "keydown",
  (e) => {
    if (e.code !== "Escape" || !playing) return;
    e.preventDefault();
    e.stopPropagation();
    if (menu.hidden) openMenu();
    else closeMenu();
  },
  { capture: true },
);
menuButton.addEventListener("click", () => (menu.hidden ? openMenu() : closeMenu()));
$("resume").addEventListener("click", closeMenu);
menu.addEventListener("click", (e) => {
  if (e.target === menu) closeMenu(); // a click beside the card
});

// the menu button shows while the mouse moves, then fades
let idle = 0;
window.addEventListener("pointermove", () => {
  if (!playing) return;
  menuButton.classList.add("shown");
  clearTimeout(idle);
  idle = window.setTimeout(() => menuButton.classList.remove("shown"), 2000);
});

$("fullscreen").addEventListener("click", () => {
  if (document.fullscreenElement) void document.exitFullscreen();
  else void document.documentElement.requestFullscreen?.().catch(() => say(menuStatus, "This browser does not allow full screen here.", true));
});
document.addEventListener("fullscreenchange", () => {
  $("fullscreen").textContent = document.fullscreenElement ? "Leave full screen" : "Full screen";
});

const volume = $<HTMLInputElement>("volume");
const savedVolume = Number(localStorage.getItem(VOLUME_KEY) ?? 100);
volume.value = String(Number.isFinite(savedVolume) ? savedVolume : 100);
audio.volume = Number(volume.value) / 100;
volume.addEventListener("input", () => {
  audio.volume = Number(volume.value) / 100;
  localStorage.setItem(VOLUME_KEY, volume.value);
});

$("cardLoad").addEventListener("click", () => $<HTMLInputElement>("cardFile").click());
$<HTMLInputElement>("cardFile").addEventListener("change", async (e) => {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  const problem = insertCard(memoryCard, new Uint8Array(await file.arrayBuffer()));
  if (problem) say(menuStatus, `${file.name} is ${problem}.`, true);
  else say(menuStatus, `${file.name} is in the memory card slot.`);
});
$("cardSave").addEventListener("click", () => downloadCard(memoryCard, "crash-memory-card.mcd"));

$("forget").addEventListener("click", async () => {
  if (!confirm("Forget the game files? You will need to open the disc image again. Your memory card stays.")) return;
  await forget();
  location.reload();
});

// ---- start ------------------------------------------------------------------------------------------------------

async function boot(): Promise<void> {
  if ((await storedNames()).includes(COMPLETE)) await showReady();
  else {
    setup.hidden = false;
    $("pick").focus();
  }
}
void boot();
