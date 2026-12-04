import fs from "node:fs/promises";
import path from "node:path";

const root = import.meta.dirname ? path.resolve(import.meta.dirname, "..") : process.cwd();
const pluginDir = path.join(root, "packages/figma-plugin");
const outDir = path.join(root, "dist-da-plugin");

await fs.rm(outDir, { recursive: true, force: true });
await fs.mkdir(path.join(outDir, "dist"), { recursive: true });

await fs.copyFile(path.join(pluginDir, "manifest.json"), path.join(outDir, "manifest.json"));
await fs.copyFile(path.join(pluginDir, "dist/code.js"), path.join(outDir, "dist/code.js"));
await fs.copyFile(path.join(pluginDir, "dist/ui.html"), path.join(outDir, "dist/ui.html"));

console.log("✅ Dossier prêt à envoyer à la DA :", outDir);
console.log("Il ne contient que 3 fichiers (manifest.json, dist/code.js, dist/ui.html) importables sans Node ni terminal !");
