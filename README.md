# nsf-engine

A browser engine (TypeScript, Vite, WebGL2) that reads PS1 NSD/NSF level files.

No game data is included. The page asks for a folder of files extracted from your own disc and reads them
locally in the browser; nothing is uploaded.

## Run

    npm install
    npm run dev

Open the address it prints, choose your `extracted` folder and pick a level.

## Layout

| File | Does |
|---|---|
| `src/nsf.ts` | NSF chunks (with decompression), entries, entry names |
| `src/nsd.ts` | NSD header: entry count, loading banner |
| `src/wgeo.ts` | world geometry |
| `src/zones.ts` | zones: world list, camera paths, sky colour, objects |
| `src/exe.ts` | tables read from SCUS_949.00 (UV templates, light flicker) |
| `src/atmosphere.ts` | per-level light animation |
| `src/gool.ts` | GOOL entries: each object's starting animation and its animation records |
| `src/model.ts` | SVTX/CVTX frame + TGEO model to world-style geometry |
| `src/objects.ts` | places zone objects (models and camera-facing sprites) in their starting pose |
| `src/mesh.ts` | world geometry to GPU vertices |
| `src/viewer.ts` | WebGL2 drawing (palettes, blending, texture animation, fog and light done like the PS1) and the fly camera |
| `src/texture.ts` | texture pages: raw preview |
| `src/levels.ts` | level ID to name table |
| `src/main.ts` | the page: folder picker, level list, level summary |
| `test/dump.ts` | prints a digest of every entry, to compare with the Python tools |

## Next

Object rotation and animation (needs a GOOL interpreter), the game's model lighting, SLST draw order, zone outlines and camera paths.
