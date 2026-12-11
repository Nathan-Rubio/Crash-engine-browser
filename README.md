# nsf-engine

A browser engine (TypeScript, Vite, WebGL2) that reads PS1 NSD/NSF level files.

No game data is included. The page asks for a folder of files extracted from your own disc and reads them
locally in the browser; nothing is uploaded.

## Run

    npm install
    npm run dev

Open the address it prints, choose your `extracted` folder and pick a level. Pick **19 Title and island map** to play
from the start, as on the console: the Universal and Naughty Dog screens, the title menu (Enter is Start, Space is X),
then the island map, where the arrows walk Crash between the levels you have reached and X enters one.

Click the view to play: arrows or WASD move Crash, Space or K jumps, J, Shift or L spins, Enter (Start) pauses and
Backspace (Select) on the pause screen quits to the map. A gamepad works too (standard mapping, left stick or d-pad). The camera menu (or C, which cycles) picks the view: **Game camera** (the
default) follows the level's own camera paths with the game's field of view; **Orbit camera** is a chase camera you turn
by dragging (or with the right stick) and zoom with the wheel; **Free camera** flies around the level (WASD, Q/E,
Shift faster) while Crash waits until you switch back. The view is always 4:3, the PS1 screen's shape, with black bars
around it on wider windows.

Dying works as in the game: the screen fades to black, Crash loses a life and warps back in at the last checkpoint crate
he opened (or the level start), and the crates broken since come back. Losing the last life is Game Over: the game goes
back to its title level for the "Continue?" screen (yes refills the lives and opens the map). Quitting from the pause
screen and finishing a level go back to the island map. When the game switches levels, its state goes along (lives,
fruit, the levels reached, where Crash stands on the map), so the title level and the levels you play need to be in
the selection; a level whose files are missing starts the current one again instead.

Saving works as on the console, through the game's own screens: LOAD GAME and PASSWORD on the title menu, the save
screen after a bonus round or a gem, and the password shown instead. Memory card slot 1 holds a raw 128 KB PS1 card
image kept in the browser's storage, so saves stay between visits. **Memory card** puts in another card image (a
DuckStation `.mcd`, for instance, so saves go both ways) and **Save card file** downloads the current one. On the card
screens X confirms, Triangle (I) goes back and Circle (L) asks for a password.

The Scripts tab shows the level's GOOL scripts decompiled into readable pseudo-code, one object type at a time.

## The game page (for players)

`play.html` (open `/play.html` on the dev server) is just the game, for people who don't need the tools: the window is
the screen, it starts at the boot screens like a console, and only the game camera is used. On the first visit it asks
for a disc image of the player's own copy (North American Crash Bandicoot, SCUS-94900, as a `.bin` or `.iso`), reads
the 89 files the engine needs out of it (about 220 MB) and keeps them in the browser (IndexedDB), so later visits start
at once. Esc or the corner button opens a menu: controls, full screen, volume, the memory card (load or download a card
file) and "Forget the game files". The game stands still while the menu is open.

**Publishing it:** `.github/workflows/pages.yml` builds the site on every push to `main` and publishes it on GitHub
Pages, with the game page as the front page and the developer page at `dev.html`. Only the engine's code is published.
To turn it on: in the repository's Settings → Pages, set Source to "GitHub Actions" (GitHub Pages is free for public
repositories). The game is then at `https://<user>.github.io/<repository>/`.

## GOOL decompiler

    node tools/decompile.ts <extracted folder> [level ids] [--out dir] [--entry Name] [--print]

Decompiles every GOOL entry of the chosen levels (all by default), prints per-level statistics and any problems, and
writes one `<Entry>.gool` listing per entry (`<Entry>@<level>.gool` when an entry differs between levels). Listings
go to `../gool_listings/decompiled` by default. They are derived from game data, so keep them out of this
repository (`*.gool` is ignored). `--print --entry WillC` writes one entry to stdout instead.

Each listing has the entry's events, subtypes and states, then one function per entry point (state code, trans and
event handlers, subroutines) with structured `if`/`while`/`do` blocks and named variables, globals, events and
states. Names come from `src/gool/names.json` (shared names, plus per-entry names such as Crash's states); a
trailing `?` marks a guess. Every lifted instruction is checked to appear exactly once in the output; anything
that does not fit is reported as a problem. Level 04 holds an older build of the scripts and is not expected to
decompile cleanly.

## Layout

| File | Does |
|---|---|
| `src/nsf.ts` | NSF chunks (with decompression), entries, entry names |
| `src/screens.ts` | the title level's screens (splash pictures, title menu, Game Over, island map): which zone, projection and tile picture each one uses, the fades between them, and the MDAT/IMAG/IPAL picture decoder |
| `src/nsd.ts` | NSD header: entry count, loading banner, start zone and camera path, GOOL map, projection distance |
| `src/wgeo.ts` | world geometry |
| `src/zones.ts` | zones: world list, camera paths, sky colour, objects |
| `src/exe.ts` | tables read from SCUS_949.00 (UV templates, light flicker) |
| `src/atmosphere.ts` | per-level light animation |
| `src/camera.ts` | the game's camera ported: camera paths and their links between zones, scripted paths, the follow camera's look-ahead/pan/height/distance offsets and nearest-point search, and the island map's modes (7 turns around the island toward Crash, 8 steps along the bridges) |
| `src/ram.ts` | flat PS1-style memory: entries copied in at 0x80000000+ with the game's loaded layout |
| `src/vm.ts` | GOOL interpreter ported from the game: per-zone spawning (crate stacks included), states, events, bytecode, animation, physics, touch tests between Crash and objects, Crash's pad input and run physics, the HUD objects, checkpoints (save, restore after a death), the screen fade, the pause, the update mask, level switch requests |
| `src/gool/decompile.ts` | GOOL decompiler: lifts bytecode into expressions, builds control flow, structures it and prints pseudo-code |
| `src/gool/names.json` | names the decompiler uses for variables, globals, events, buttons and per-entry states |
| `src/memcard.ts` | the memory card: a raw PS1 card image (directory, blocks, format) and the game's card driver ported (card checks, the slot list with titles and icons, load, save, format), behind the GOOL card commands the title level's card screens use |
| `src/collision.ts` | collision ported from the game: zone octrees, floor/wall/ceiling steps, solid objects (crates to stand on, object walls, crates hit from below), ray and ground queries |
| `src/model.ts` | SVTX/CVTX frame + TGEO model to world-style geometry |
| `src/objects.ts` | turns running objects into model matrices, camera-facing sprites, and the screen-space HUD (sprites and printf text in the game's fonts) |
| `src/mesh.ts` | world geometry to GPU vertices |
| `src/viewer.ts` | WebGL2 drawing (palettes, blending, texture animation, fog and light done like the PS1), the game, orbit and fly cameras, keyboard and gamepad input |
| `src/texture.ts` | texture pages: raw preview |
| `src/levels.ts` | level ID to name table |
| `src/main.ts` | the developer page: folder picker, level list, level summary, Scripts tab |
| `src/play.ts`, `play.html`, `src/play.css` | the game page: disc image import, Play screen, menu |
| `src/session.ts` | what both pages share: starting a level in the viewer, memory card slot 1 in the browser's storage |
| `src/disc.ts` | reads files out of a disc image (raw 2352-byte `.bin` or 2048-byte `.iso`, ISO 9660) and checks it is SCUS-94900 |
| `src/gamefiles.ts` | the game page's copy of the game files in IndexedDB |
| `src/audio/spu.ts` | software SPU: VAG ADPCM voices, ADSR envelopes, Gaussian interpolation, reverb, 44100 Hz mix |
| `src/audio/music.ts` | level music: VAB instruments, SEP sequences, a libsnd-style sequencer |
| `src/audio/sound.ts` | the game's sound code: GOOL 0x8C / 0x8D sound effect voices, pan, fades, music per zone |
| `src/audio/host.ts`, `worklet.ts`, `output.ts` | the SPU and sequencer in an AudioWorklet, started by the first click or key |
| `tools/decompile.ts` | GOOL decompiler command line (see above) |
| `test/dump.ts` | prints a digest of every entry, to compare with the Python tools |
| `test/vm.ts` | runs the interpreter on every level without a browser: `node test/vm.ts <extracted folder> [level ids]` |
| `test/collision.ts` | drops and walks a probe at Crash's start in every level: `node test/collision.ts <extracted folder> [level ids]` |
| `test/touch.ts` | Crash against crates (landing, spinning) and fruit in every level: `node test/touch.ts <extracted folder> [level ids]` |
| `test/player.ts` | plays Crash in every level (jump, run, spin) with a scripted pad: `node test/player.ts <extracted folder> [level ids]` |
| `test/memcard.ts` | saves to a blank card (or a copy of one given) through the game's save screen, then loads it back from the title menu: `node test/memcard.ts <extracted folder> [card image]` |
| `test/disc.ts` | reads a disc image and compares the files the engine needs with an extracted folder: `node test/disc.ts <disc image> <extracted folder>` |
| `test/sound.ts` | plays every level with sound and reports music and effects: `node test/sound.ts <extracted folder> [level ids] [--wav <level>]` |

## Known differences

Small differences from the real game, to fix if they turn out to matter in play:

- In the title demos, the game camera's position can be a few units off the real game's on a few frames (Crash and the
  objects match on every frame). Not seen outside the demos yet.
- Levels 26 and 2D play no music; not yet checked whether the real game plays any there. (04 is a leftover test level
  with no sound at all.)
- The world is drawn with a depth buffer, not in the game's own polygon order (SLST), so overlapping see-through or
  coplanar world pieces can be drawn in a different order. The draw-order work is parked in a git stash.
- Only the seven title demos have been checked frame by frame against the real game; other levels, bosses and the
  ending have only been played.
