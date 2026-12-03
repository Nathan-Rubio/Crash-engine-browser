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
| `src/vm.ts` | GOOL interpreter ported from the game: spawning, states, events, bytecode, animation, physics, Crash's pad input and run physics |
| `src/collision.ts` | world collision ported from the game: zone octrees, floor/wall/ceiling steps, ray and ground queries |
| `src/model.ts` | SVTX/CVTX frame + TGEO model to world-style geometry |
| `src/objects.ts` | turns running objects into model matrices and camera-facing sprites |
| `src/mesh.ts` | world geometry to GPU vertices |
| `src/viewer.ts` | WebGL2 drawing (palettes, blending, texture animation, fog and light done like the PS1), the chase camera and the fly camera, keyboard and gamepad input |
| `src/texture.ts` | texture pages: raw preview |
| `src/levels.ts` | level ID to name table |
| `src/main.ts` | the page: folder picker, level list, level summary |
| `test/dump.ts` | prints a digest of every entry, to compare with the Python tools |
| `test/vm.ts` | runs the interpreter on every level without a browser: `node test/vm.ts <extracted folder> [level ids]` |
| `test/collision.ts` | drops and walks a probe at Crash's start in every level: `node test/collision.ts <extracted folder> [level ids]` |
| `test/player.ts` | plays Crash in every level (jump, run, spin) with a scripted pad: `node test/player.ts <extracted folder> [level ids]` |

## Next

Solid objects and touch tests (crates to stand on and break, fruit, enemies), the game's camera paths, HUD, sound, the game's model lighting, SLST draw order.
