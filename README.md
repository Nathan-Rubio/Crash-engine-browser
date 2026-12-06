# nsf-engine

A browser engine (TypeScript, Vite, WebGL2) that reads PS1 NSD/NSF level files.

No game data is included. The page asks for a folder of files extracted from your own disc and reads them
locally in the browser; nothing is uploaded.

## Run

    npm install
    npm run dev

Open the address it prints, choose your `extracted` folder and pick a level.

Click the view to play: arrows or WASD move Crash, Space or K jumps, J, Shift or L spins, drag turns the camera and
the wheel zooms. A gamepad works too (standard mapping, left stick or d-pad, right stick turns the camera). Press C or
"Free camera" to fly around the level instead (WASD, Q/E, Shift faster); Crash waits until you switch back.

The Scripts tab shows the level's GOOL scripts decompiled into readable pseudo-code, one object type at a time.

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
| `src/nsd.ts` | NSD header: entry count, loading banner |
| `src/wgeo.ts` | world geometry |
| `src/zones.ts` | zones: world list, camera paths, sky colour, objects |
| `src/exe.ts` | tables read from SCUS_949.00 (UV templates, light flicker) |
| `src/atmosphere.ts` | per-level light animation |
| `src/ram.ts` | flat PS1-style memory: entries copied in at 0x80000000+ with the game's loaded layout |
| `src/vm.ts` | GOOL interpreter ported from the game: per-zone spawning (crate stacks included), states, events, bytecode, animation, physics, touch tests between Crash and objects, Crash's pad input and run physics, the HUD objects |
| `src/gool/decompile.ts` | GOOL decompiler: lifts bytecode into expressions, builds control flow, structures it and prints pseudo-code |
| `src/gool/names.json` | names the decompiler uses for variables, globals, events, buttons and per-entry states |
| `src/collision.ts` | collision ported from the game: zone octrees, floor/wall/ceiling steps, solid objects (crates to stand on, object walls, crates hit from below), ray and ground queries |
| `src/model.ts` | SVTX/CVTX frame + TGEO model to world-style geometry |
| `src/objects.ts` | turns running objects into model matrices, camera-facing sprites, and the screen-space HUD (sprites and printf text in the game's fonts) |
| `src/mesh.ts` | world geometry to GPU vertices |
| `src/viewer.ts` | WebGL2 drawing (palettes, blending, texture animation, fog and light done like the PS1), the chase camera and the fly camera, keyboard and gamepad input |
| `src/texture.ts` | texture pages: raw preview |
| `src/levels.ts` | level ID to name table |
| `src/main.ts` | the page: folder picker, level list, level summary, Scripts tab |
| `tools/decompile.ts` | GOOL decompiler command line (see above) |
| `test/dump.ts` | prints a digest of every entry, to compare with the Python tools |
| `test/vm.ts` | runs the interpreter on every level without a browser: `node test/vm.ts <extracted folder> [level ids]` |
| `test/collision.ts` | drops and walks a probe at Crash's start in every level: `node test/collision.ts <extracted folder> [level ids]` |
| `test/touch.ts` | Crash against crates (landing, spinning) and fruit in every level: `node test/touch.ts <extracted folder> [level ids]` |
| `test/player.ts` | plays Crash in every level (jump, run, spin) with a scripted pad: `node test/player.ts <extracted folder> [level ids]` |

## Next

The game's camera paths, the pause screen, respawning at checkpoints, sound, the game's model lighting, SLST draw order.
