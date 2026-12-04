import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import path from "node:path";

const __dirname = import.meta.dirname;

export default defineConfig(({ mode }) => {
  if (mode === "code") {
    return {
      build: {
        target: "es2017",
        emptyOutDir: false,
        outDir: path.resolve(__dirname, "dist"),
        minify: false,
        rollupOptions: {
          input: path.resolve(__dirname, "src/code.ts"),
          output: {
            format: "iife",
            entryFileNames: "code.js",
          },
        },
      },
    };
  }

  return {
    root: path.resolve(__dirname, "src"),
    plugins: [viteSingleFile()],
    build: {
      target: "es2017",
      emptyOutDir: false,
      outDir: path.resolve(__dirname, "dist"),
      rollupOptions: {
        input: path.resolve(__dirname, "src/ui.html"),
      },
    },
  };
});
