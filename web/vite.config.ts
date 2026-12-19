import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const engine = process.env.DIFFUSION_ENGINE ?? "http://127.0.0.1:8787";

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  // `vite build --mode static`: one script and one stylesheet, which `diffusion export` inlines into a single HTML
  // file with the review's data.
  build:
    mode === "static"
      ? { outDir: "dist-static", assetsInlineLimit: 1e9, rolldownOptions: { output: { codeSplitting: false } } }
      : undefined,
  server: { host: "127.0.0.1", port: 5173, proxy: { "/api": { target: engine, changeOrigin: false } } },
  test: { environment: "jsdom", globals: true, setupFiles: ["src/test/setup.ts"] },
}));
