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
| `src/zones.ts` | zones: world list, camera paths, sky colour |
| `src/mesh.ts` | world geometry to GPU vertices, texture lookups resolved per polygon |
| `src/viewer.ts` | WebGL2 drawing (palettes and blending done like the PS1) and the fly camera |
| `src/texture.ts` | texture pages: raw preview |
| `src/levels.ts` | level ID to name table |
| `src/main.ts` | the page: folder picker, level list, level summary |
| `test/dump.ts` | prints a digest of every entry, to compare with the Python tools |

## Next

Animated textures, fog and other world effects, zone outlines and camera paths, then objects and sprites.
