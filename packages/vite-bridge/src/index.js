import fs from "node:fs/promises";
import path from "node:path";

const BRIDGE_VERSION = "0.13.0";

function resolveSafeTargetPath(resolvedRoot, relativePath) {
  const normalizedRel = path
    .normalize(relativePath)
    .replace(/^(\.\.[/\\])+/, "");
  const targetPath = path.resolve(resolvedRoot, normalizedRel);
  const rootWithSep = resolvedRoot.endsWith(path.sep)
    ? resolvedRoot
    : `${resolvedRoot}${path.sep}`;

  if (!targetPath.startsWith(rootWithSep)) {
    throw new Error(`Accès refusé hors de themeRoot : ${relativePath}`);
  }
  return { normalizedRel, targetPath };
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Middleware Vite générique pour synchroniser les exports du plugin Figma
 * directement dans l'arborescence d'un thème Drupal, avec protection anti-écrasement.
 */
export function figmaSdcBridge(options = {}) {
  const {
    themeRoot,
    configFile = "figma-sdc.config.json",
  } = options;

  if (!themeRoot) {
    throw new Error("[figma-sdc-bridge] L'option `themeRoot` est obligatoire.");
  }

  const resolvedRoot = path.resolve(themeRoot);
  const resolvedConfigPath = path.resolve(resolvedRoot, configFile);

  return {
    name: "figma-sdc-bridge",
    configureServer(server) {
      server.middlewares.use("/__figma-sdc", async (req, res) => {
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type");
        res.setHeader("Access-Control-Expose-Headers", "X-Figma-Sdc-Bridge");
        res.setHeader("Access-Control-Allow-Private-Network", "true");
        res.setHeader("X-Figma-Sdc-Bridge", BRIDGE_VERSION);

        if (req.method === "OPTIONS") {
          res.statusCode = 204;
          return res.end();
        }

        const urlPath = (req.url || "").split("?")[0];

        if (req.method === "GET" && urlPath === "/health") {
          res.setHeader("Content-Type", "application/json");
          return res.end(
            JSON.stringify({
              ok: true,
              version: BRIDGE_VERSION,
              capabilities: ["check", "overwrite-guard"],
            })
          );
        }

        if (req.method === "GET" && urlPath === "/config") {
          try {
            const raw = await fs.readFile(resolvedConfigPath, "utf-8");
            res.setHeader("Content-Type", "application/json");
            return res.end(raw);
          } catch {
            res.statusCode = 404;
            res.setHeader("Content-Type", "application/json");
            return res.end(
              JSON.stringify({
                error: `Fichier de configuration introuvable : ${configFile}`,
              })
            );
          }
        }

        if (req.method === "POST" && urlPath === "/check") {
          let body = "";
          req.on("data", (chunk) => {
            body += chunk;
          });
          req.on("end", async () => {
            try {
              const parsed = JSON.parse(body || "{}");
              const paths = Array.isArray(parsed.paths) ? parsed.paths : [];
              const existing = [];

              for (const rel of paths) {
                if (typeof rel !== "string") continue;
                const { normalizedRel, targetPath } = resolveSafeTargetPath(resolvedRoot, rel);
                if (await fileExists(targetPath)) {
                  existing.push(normalizedRel);
                }
              }

              res.setHeader("Content-Type", "application/json");
              res.end(JSON.stringify({ ok: true, version: BRIDGE_VERSION, existing }));
            } catch (err) {
              res.statusCode = 400;
              res.setHeader("Content-Type", "application/json");
              res.end(
                JSON.stringify({
                  ok: false,
                  error: err instanceof Error ? err.message : "Erreur de vérification",
                })
              );
            }
          });
          return;
        }

        if (req.method === "POST" && urlPath === "/write") {
          let body = "";
          req.on("data", (chunk) => {
            body += chunk;
          });

          req.on("end", async () => {
            try {
              const parsed = JSON.parse(body || "{}");
              const files = Array.isArray(parsed.files) ? parsed.files : [];
              const allowOverwrite = parsed.overwrite === true;

              const prepared = [];
              const conflicts = [];

              for (const file of files) {
                if (!file || typeof file.relativePath !== "string" || typeof file.content !== "string") {
                  throw new Error("Format de fichier invalide dans le payload.");
                }
                const { normalizedRel, targetPath } = resolveSafeTargetPath(
                  resolvedRoot,
                  file.relativePath
                );
                const exists = await fileExists(targetPath);
                if (exists && !allowOverwrite) {
                  conflicts.push(normalizedRel);
                }
                prepared.push({ normalizedRel, targetPath, content: file.content });
              }

              if (conflicts.length > 0) {
                res.statusCode = 409;
                res.setHeader("Content-Type", "application/json");
                return res.end(
                  JSON.stringify({
                    ok: false,
                    code: "CONFLICT",
                    conflicts,
                    error: `Fichier(s) déjà existant(s) : ${conflicts.join(", ")}`,
                  })
                );
              }

              const written = [];
              for (const item of prepared) {
                await fs.mkdir(path.dirname(item.targetPath), { recursive: true });
                await fs.writeFile(item.targetPath, item.content, "utf-8");
                written.push(item.normalizedRel);
              }

              res.setHeader("Content-Type", "application/json");
              res.end(JSON.stringify({ ok: true, version: BRIDGE_VERSION, written }));
            } catch (err) {
              res.statusCode = 400;
              res.setHeader("Content-Type", "application/json");
              res.end(
                JSON.stringify({
                  ok: false,
                  error: err instanceof Error ? err.message : "Erreur inconnue",
                })
              );
            }
          });
          return;
        }

        res.statusCode = 404;
        res.end();
      });
    },
  };
}
