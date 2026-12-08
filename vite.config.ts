import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  base: "./",
  // The SDK spawns its encrypt worker from inside node_modules; keep it out of pre-bundling so the
  // worker URL survives in dev (see APPROACH.md).
  optimizeDeps: { exclude: ["@zama-fhe/sdk"] },
  worker: { format: "es" },
});
