import { defineConfig } from "vite";

// Two pages: index.html (the developer page: levels, scripts, cameras) and play.html (just the game). Relative asset
// paths, so the build works from any folder (GitHub Pages serves it under /<repository>/).
export default defineConfig({
  base: "./",
  build: {
    rollupOptions: {
      input: { index: "index.html", play: "play.html" },
    },
  },
});
