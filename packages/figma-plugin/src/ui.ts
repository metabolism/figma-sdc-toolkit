import {
  ComponentExportResult,
  GeneratedFile,
  IconsExportResult,
  SdcConfig,
  SelectionSummary,
  TokensScanResult,
} from "./shared/types";
import {
  getNormalizedComponentConfig,
  getNormalizedIconsConfig,
  getNormalizedTokensConfig,
  getNormalizedTypographyConfig,
} from "./shared/normalizeConfig";

const BRIDGE_URL = "http://localhost:5173/__figma-sdc";

const DEFAULT_CONFIG: SdcConfig = {
  themeName: "theme",
  componentsDir: "components",
  categories: ["foundations", "highlights", "blocks", "sections"],
  defaultCategory: "foundations",
  tokensDir: "assets/scss/tokens",
  scssPrelude: "assets/scss/sdc",
  remBase: 10,
  pxThreshold: 10,
  tokens: {
    themesOutputFile: "_tokens.scss",
    responsiveOutputFile: "_responsive.scss",
    typographyOutputFile: "_typography.scss",
    primitivesCollections: ["primitives", "colors"],
    responsiveCollection: "responsive",
    scopeAttribute: "data-theme",
    defaultScope: "",
    collectionScopePrefix: null,
    modeScopedCollections: [],
    darkSelector: '[data-mode="dark"]',
    excludeTokenPatterns: [],
    nameReplacements: [],
  },
  typography: {
    stripLeadingFolders: 0,
    preferredSourcePrefix: "",
    excludePrefixes: [],
    collapseFontVariants: true,
  },
};

let activeConfig: SdcConfig = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
let bridgeConnected = false;
let bridgeSupportsGuard = false;
// Garde-fou mémoire local de la session en secours si l'utilisateur n'a pas encore redémarré Vite !
const sessionWrittenPaths = new Set<string>();

type TokenViewKey = "themesScss" | "responsiveScss" | "typographyScss" | "audit";
let currentTokens: TokensScanResult | null = null;
let activeView: TokenViewKey = "themesScss";

type CompFileKey = "yml" | "twig" | "scss" | "audit";
let currentComp: ComponentExportResult | null = null;
let activeCompTab: CompFileKey = "yml";

const statusEl = document.getElementById("bridge-status")!;
const configPreviewEl = document.getElementById("config-preview")!;

// Elements Onglet 1 (Tokens)
const btnScanTokens = document.getElementById("btn-scan-tokens") as HTMLButtonElement;
const inpThemesFile = document.getElementById("inp-themes-file") as HTMLInputElement;
const inpStripFolders = document.getElementById("inp-strip-folders") as HTMLInputElement;
const chkCollapseVariants = document.getElementById("chk-collapse-variants") as HTMLInputElement;
const tokensSummaryEl = document.getElementById("tokens-summary")!;
const tokensPreviewBox = document.getElementById("tokens-preview-box")!;
const tokenFilePathEl = document.getElementById("token-file-path")!;
const tokenEditorEl = document.getElementById("token-code-editor") as HTMLTextAreaElement;
const codeViewContainer = document.getElementById("code-view-container")!;
const auditViewContainer = document.getElementById("audit-view-container")!;
const auditListEl = document.getElementById("audit-list")!;
const tabThemesLabel = document.getElementById("tab-themes-label")!;
const tabAuditLabel = document.getElementById("tab-audit-label")!;
const lblChkThemes = document.getElementById("lbl-chk-themes")!;

// Elements Onglet 2 (Composant SDC)
const selectionSummaryEl = document.getElementById("selection-summary")!;
const compFormEl = document.getElementById("comp-form")!;
const btnGenerateSdc = document.getElementById("btn-generate-sdc") as HTMLButtonElement;
const btnDumpDiag = document.getElementById("btn-dump-diag") as HTMLButtonElement;
const inpCompSlug = document.getElementById("inp-comp-slug") as HTMLInputElement;
const inpCompLabel = document.getElementById("inp-comp-label") as HTMLInputElement;
const selCompCat = document.getElementById("sel-comp-cat") as HTMLSelectElement;
const chkCompClones = document.getElementById("chk-comp-clones") as HTMLInputElement;
const slugExistsWarningEl = document.getElementById("slug-exists-warning")!;

const compPreviewBox = document.getElementById("comp-preview-box")!;
const compFilePathEl = document.getElementById("comp-file-path")!;
const compEditorEl = document.getElementById("comp-code-editor") as HTMLTextAreaElement;
const compNotesEl = document.getElementById("comp-notes")!;
const compCodeContainer = document.getElementById("comp-code-container")!;
const compAuditContainer = document.getElementById("comp-audit-container")!;
const compReadyBannerEl = document.getElementById("comp-ready-banner")!;
const compAuditListEl = document.getElementById("comp-audit-list")!;
const tabCompAuditEl = document.getElementById("tab-comp-audit")!;
const btnCopyDaReport = document.getElementById("btn-copy-da-report") as HTMLButtonElement;
const conflictBoxEl = document.getElementById("conflict-box")!;
const conflictMessageEl = document.getElementById("conflict-message")!;

// Elements Onglet 3 (Icônes SVG)
let currentIcons: IconsExportResult | null = null;
let focusedIconIndex = 0;
let selectedIconIndices: Set<number> = new Set();
let lastClickedIconIndex: number | null = null;
let pendingIconBatchToWrite: GeneratedFile[] = [];
let pendingExistingIconPaths: Set<string> = new Set();

const btnScanIcons = document.getElementById("btn-scan-icons") as HTMLButtonElement;
const inpIconsDir = document.getElementById("inp-icons-dir") as HTMLInputElement;
const chkIconsCurrentColor = document.getElementById("chk-icons-currentcolor") as HTMLInputElement;
const chkIconsSprite = document.getElementById("chk-icons-sprite") as HTMLInputElement;
const iconsSummaryEl = document.getElementById("icons-summary")!;
const iconsPreviewBox = document.getElementById("icons-preview-box")!;
const iconsSelCountEl = document.getElementById("icons-sel-count")!;
const btnIconsSelAll = document.getElementById("btn-icons-sel-all") as HTMLButtonElement;
const btnIconsSelNone = document.getElementById("btn-icons-sel-none") as HTMLButtonElement;
const iconsGridEl = document.getElementById("icons-grid")!;
const iconSelectedPathEl = document.getElementById("icon-selected-path")!;
const iconCodeEditorEl = document.getElementById("icon-code-editor") as HTMLTextAreaElement;
const iconsConflictBoxEl = document.getElementById("icons-conflict-box")!;
const iconsConflictMsgEl = document.getElementById("icons-conflict-msg")!;
const btnWriteSelectedIcons = document.getElementById("btn-write-selected-icons") as HTMLButtonElement;
const btnWriteAllIcons = document.getElementById("btn-write-icons") as HTMLButtonElement;


document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const tab = (btn as HTMLElement).dataset.tab!;
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById(`panel-${tab}`)!.classList.add("active");
  });
});

document.querySelectorAll("#panel-tokens .subtab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (!currentTokens) return;
    saveCurrentTokenBuffer();
    activeView = (btn as HTMLElement).dataset.view as TokenViewKey;
    document.querySelectorAll("#panel-tokens .subtab-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    renderActiveTokenView();
  });
});

document.querySelectorAll(".comp-subtab").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (!currentComp) return;
    saveCurrentCompBuffer();
    activeCompTab = (btn as HTMLElement).dataset.cfile as CompFileKey;
    document.querySelectorAll(".comp-subtab").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    renderActiveCompFile();
  });
});

tokenEditorEl.addEventListener("input", saveCurrentTokenBuffer);
compEditorEl.addEventListener("input", saveCurrentCompBuffer);

function saveCurrentTokenBuffer() {
  if (!currentTokens || activeView === "audit") return;
  currentTokens.files[activeView].content = tokenEditorEl.value;
}

function saveCurrentCompBuffer() {
  if (!currentComp || activeCompTab === "audit") return;
  currentComp.files[activeCompTab].content = compEditorEl.value;
}

function populateCategoriesSelect(preferred?: string) {
  const cats =
    activeConfig.categories && activeConfig.categories.length
      ? activeConfig.categories
      : ["foundations", "highlights", "blocks", "sections"];
  const currentVal = preferred || selCompCat.value || activeConfig.defaultCategory || cats[0];
  selCompCat.innerHTML = cats
    .map((c) => `<option value="${c}" ${c === currentVal ? "selected" : ""}>${c}</option>`)
    .join("");
}

function syncUiInputsFromConfig() {
  const tCfg = getNormalizedTokensConfig(activeConfig);
  const tyCfg = getNormalizedTypographyConfig(activeConfig);
  const cCfg = getNormalizedComponentConfig(activeConfig);

  inpThemesFile.value = tCfg.themesOutputFile;
  inpStripFolders.value = String(tyCfg.stripLeadingFolders);
  chkCollapseVariants.checked = tyCfg.collapseFontVariants;
  const iCfg = getNormalizedIconsConfig(activeConfig);
  chkCompClones.checked = cCfg.collapseAnimationClones;
  inpIconsDir.value = iCfg.outputDir;
  chkIconsCurrentColor.checked = iCfg.replaceMonochromeWithCurrentColor;
  chkIconsSprite.checked = iCfg.generateSprite;

  tabThemesLabel.textContent = tCfg.themesOutputFile;
  lblChkThemes.textContent = `Écrire ${tCfg.themesOutputFile}`;

  populateCategoriesSelect();
  configPreviewEl.textContent = JSON.stringify(activeConfig, null, 2);
}

function applyUiInputsToConfig() {
  if (!activeConfig.tokens) activeConfig.tokens = {};
  if (!activeConfig.typography) activeConfig.typography = {};

  activeConfig.tokens.themesOutputFile = inpThemesFile.value.trim() || "_tokens.scss";
  activeConfig.typography.stripLeadingFolders = Math.max(
    0,
    parseInt(inpStripFolders.value || "0", 10) || 0
  );
  activeConfig.typography.collapseFontVariants = chkCollapseVariants.checked;
  configPreviewEl.textContent = JSON.stringify(activeConfig, null, 2);
}

function renderActiveTokenView() {
  if (!currentTokens) return;

  if (activeView === "audit") {
    codeViewContainer.style.display = "none";
    auditViewContainer.style.display = "flex";
    if (currentTokens.warnings.length === 0) {
      auditListEl.innerHTML = `<div class="audit-item">Aucune anomalie détectée.</div>`;
    } else {
      auditListEl.innerHTML = currentTokens.warnings
        .map(
          (w) =>
            `<div class="audit-item ${w.severity === "warn" ? "audit-item--warn" : ""}">` +
            `<strong>${w.category} :</strong> ${w.message}</div>`
        )
        .join("");
    }
    return;
  }

  auditViewContainer.style.display = "none";
  codeViewContainer.style.display = "flex";
  const f = currentTokens.files[activeView];
  tokenFilePathEl.textContent = f.relativePath;
  tokenEditorEl.value = f.content;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderActiveCompFile() {
  if (!currentComp) return;

  if (activeCompTab === "audit") {
    compCodeContainer.style.display = "none";
    compAuditContainer.style.display = "flex";

    const errCount = currentComp.audit.filter((a) => a.severity === "error").length;
    const warnCount = currentComp.audit.filter((a) => a.severity === "warn").length;
    const infoCount = currentComp.audit.filter((a) => a.severity === "info").length;

    if (errCount === 0 && warnCount === 0) {
      compReadyBannerEl.className = "ready-banner ready-banner--ok";
      compReadyBannerEl.textContent =
        infoCount > 0
          ? `✅ Prêt pour Dev (${infoCount} note(s) mineure(s))`
          : "✅ 100% Prêt pour Dev — aucune anomalie détectée !";
    } else if (errCount > 0) {
      compReadyBannerEl.className = "ready-banner ready-banner--error";
      compReadyBannerEl.textContent = `⛔ À corriger avant Ready for Dev : ${errCount} erreur(s), ${warnCount} alerte(s)`;
    } else {
      compReadyBannerEl.className = "ready-banner ready-banner--warn";
      compReadyBannerEl.textContent = `⚠️ Vérifications conseillées : ${warnCount} alerte(s)${infoCount ? `, ${infoCount} info(s)` : ""}`;
    }

    if (currentComp.audit.length === 0) {
      compAuditListEl.innerHTML = `<div class="audit-item">Tous les tokens, Text Styles et propriétés de ce composant sont propres.</div>`;
    } else {
      compAuditListEl.innerHTML = currentComp.audit
        .map((a) => {
          const sevClass =
            a.severity === "error"
              ? "audit-item--error"
              : a.severity === "warn"
              ? "audit-item--warn"
              : "";
          const badgeIcon =
            a.severity === "error" ? "⛔" : a.severity === "warn" ? "⚠️" : "ℹ️";
          const focusBtn = a.nodeId
            ? `<button class="btn-focus-node" data-nodeid="${escapeHtml(a.nodeId)}" title="Sélectionner et zoomer sur ce calque dans Figma">Cibler</button>`
            : "";
          return (
            `<div class="audit-item ${sevClass}">` +
            `<div class="audit-item__head"><strong>${badgeIcon} ${escapeHtml(a.category)}</strong>${focusBtn}</div>` +
            `<div>${escapeHtml(a.message)}</div>` +
            `</div>`
          );
        })
        .join("");

      compAuditListEl.querySelectorAll(".btn-focus-node").forEach((btn) => {
        btn.addEventListener("click", () => {
          const nodeId = (btn as HTMLElement).dataset.nodeid;
          if (!nodeId) return;
          parent.postMessage(
            { pluginMessage: { type: "FOCUS_NODE", nodeId } },
            "*"
          );
        });
      });
    }
    return;
  }

  compAuditContainer.style.display = "none";
  compCodeContainer.style.display = "flex";
  const f = currentComp.files[activeCompTab];
  compFilePathEl.textContent = f.relativePath;
  compEditorEl.value = f.content;
}

btnCopyDaReport.addEventListener("click", () => {
  if (!currentComp) return;
  const lines: string[] = [
    `### Retour Audit Figma — \`${currentComp.componentSlug}\``,
  ];
  if (currentComp.audit.length === 0) {
    lines.push(`- ✅ Prêt pour Dev (aucune anomalie détectée).`);
  } else {
    for (const a of currentComp.audit) {
      const icon = a.severity === "error" ? "⛔" : a.severity === "warn" ? "⚠️" : "ℹ️";
      const targetHint = a.nodeLabel ? ` *(calque : ${a.nodeLabel})*` : "";
      lines.push(`- [ ] ${icon} **${a.category}** : ${a.message}${targetHint}`);
    }
  }
  const md = lines.join("\n");
  const ta = document.createElement("textarea");
  ta.value = md;
  document.body.appendChild(ta);
  ta.select();
  document.execCommand("copy");
  document.body.removeChild(ta);
  parent.postMessage(
    {
      pluginMessage: {
        type: "NOTIFY",
        message: "Checklist DA copiée dans le presse-papiers !",
      },
    },
    "*"
  );
});

let checkDebounceTimer: number | null = null;
function scheduleSlugCollisionCheck() {
  if (checkDebounceTimer) window.clearTimeout(checkDebounceTimer);
  checkDebounceTimer = window.setTimeout(() => {
    checkComponentCollisionLive();
  }, 180);
}

async function checkComponentCollisionLive(): Promise<string[]> {
  conflictBoxEl.style.display = "none";
  if (!bridgeConnected) {
    slugExistsWarningEl.style.display = "none";
    return [];
  }

  const slug = inpCompSlug.value.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  const cat = selCompCat.value || activeConfig.defaultCategory || "foundations";
  if (!slug) {
    slugExistsWarningEl.style.display = "none";
    return [];
  }

  const compDir = `${(activeConfig.componentsDir || "components").replace(/\/+$/, "")}/${cat}/${slug}`;
  const candidatePaths = [
    `${compDir}/${slug}.component.yml`,
    `${compDir}/${slug}.twig`,
    `${compDir}/${slug}.scss`,
  ];

  try {
    const res = await fetch(`${BRIDGE_URL}/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paths: candidatePaths }),
    });
    if (res.status === 404) {
      bridgeSupportsGuard = false;
      const memConflicts = candidatePaths.filter((p) => sessionWrittenPaths.has(p));
      slugExistsWarningEl.style.display = "block";
      slugExistsWarningEl.textContent =
        "⚠️ Bridge Vite d'ancienne version détecté : mets à jour packages/vite-bridge et redémarre Vite pour vérifier le disque !";
      return memConflicts;
    }
    if (!res.ok) {
      slugExistsWarningEl.style.display = "none";
      return [];
    }
    bridgeSupportsGuard = true;
    const data = (await res.json()) as { ok: boolean; existing?: string[] };
    const existing = data.existing || [];
    if (existing.length > 0) {
      slugExistsWarningEl.style.display = "block";
      slugExistsWarningEl.textContent = `⚠️ "${cat}/${slug}" existe déjà sur le disque (${existing.length} fichier(s)).`;
    } else {
      slugExistsWarningEl.style.display = "none";
    }
    return existing;
  } catch {
    slugExistsWarningEl.style.display = "none";
    return [];
  }
}

inpCompSlug.addEventListener("input", scheduleSlugCollisionCheck);
selCompCat.addEventListener("change", scheduleSlugCollisionCheck);

async function loadBridgeConfig() {
  try {
    const healthRes = await fetch(`${BRIDGE_URL}/health`, { method: "GET" });
    if (healthRes.ok) {
      const hData = (await healthRes.json()) as { version?: string; capabilities?: string[] };
      bridgeSupportsGuard = Boolean(hData.version && hData.capabilities?.includes("check"));
    }

    const res = await fetch(`${BRIDGE_URL}/config`, { method: "GET" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as Partial<SdcConfig>;
    activeConfig = Object.assign({}, JSON.parse(JSON.stringify(DEFAULT_CONFIG)), data);
    bridgeConnected = true;

    if (bridgeSupportsGuard) {
      statusEl.className = "status status--ok";
      statusEl.textContent = `Bridge Vite connecté (${activeConfig.themeName})`;
    } else {
      statusEl.className = "status status--warn";
      statusEl.textContent = `Bridge Vite obsolète (${activeConfig.themeName}) — redémarre Vite !`;
    }

    parent.postMessage(
      { pluginMessage: { type: "SAVE_FALLBACK_CONFIG", payload: activeConfig } },
      "*"
    );
  } catch {
    bridgeConnected = false;
    bridgeSupportsGuard = false;
    statusEl.className = "status status--warn";
    statusEl.textContent = "Mode autonome (Audit DS & Téléchargement)";
  }
  syncUiInputsFromConfig();
  await checkComponentCollisionLive();
}

function downloadFile(filename: string, content: string) {
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

async function writeFiles(
  files: Array<{ relativePath: string; content: string }>,
  options: { forceDownload?: boolean; overwrite?: boolean; onConflict?: (conflicts: string[]) => void } = {}
) {
  const { forceDownload = false, overwrite = false, onConflict } = options;

  if (bridgeConnected && !forceDownload) {
    // Pré-vérification explicite avant l'envoi (et blocage si vieux bridge non redémarré !)
    if (!overwrite) {
      if (bridgeSupportsGuard) {
        const checkRes = await fetch(`${BRIDGE_URL}/check`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ paths: files.map((f) => f.relativePath) }),
        });
        if (checkRes.ok) {
          const checkData = (await checkRes.json()) as { existing?: string[] };
          if (checkData.existing && checkData.existing.length > 0) {
            if (onConflict) onConflict(checkData.existing);
            parent.postMessage(
              {
                pluginMessage: {
                  type: "NOTIFY",
                  message: "Écriture bloquée : fichiers déjà existants sur le disque.",
                  error: true,
                },
              },
              "*"
            );
            return;
          }
        }
      } else {
        // Si l'utilisateur n'a pas encore mis à jour/redémarré Vite, bloque toute réécriture dans la même session
        // ou demande confirmation explicite pour éviter un écrasement aveugle !
        const memConflicts = files
          .map((f) => f.relativePath)
          .filter((p) => sessionWrittenPaths.has(p));
        if (memConflicts.length > 0) {
          if (onConflict) onConflict(memConflicts);
          parent.postMessage(
            {
              pluginMessage: {
                type: "NOTIFY",
                message: "Écriture bloquée : déjà exporté dans cette session (redémarre Vite pour le check disque).",
                error: true,
              },
            },
            "*"
          );
          return;
        }
      }
    }

    const res = await fetch(`${BRIDGE_URL}/write`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ files, overwrite }),
    });
    const result = await res.json();

    if (res.status === 409 && result.code === "CONFLICT") {
      if (onConflict) {
        onConflict(result.conflicts || []);
      }
      parent.postMessage(
        {
          pluginMessage: {
            type: "NOTIFY",
            message: "Écriture bloquée : ce composant existe déjà (voir alerte).",
            error: true,
          },
        },
        "*"
      );
      return;
    }

    if (!res.ok || !result.ok) {
      throw new Error(result.error || "Échec d'écriture via le bridge");
    }

    for (const f of files) {
      sessionWrittenPaths.add(f.relativePath);
    }

    conflictBoxEl.style.display = "none";
    await checkComponentCollisionLive();

    parent.postMessage(
      {
        pluginMessage: {
          type: "NOTIFY",
          message: `Écrit : ${result.written.join(", ")}`,
        },
      },
      "*"
    );
    return;
  }

  for (const file of files) {
    const parts = file.relativePath.split("/");
    const filename = parts[parts.length - 1] || "export.txt";
    downloadFile(filename, file.content);
  }
  parent.postMessage(
    {
      pluginMessage: {
        type: "NOTIFY",
        message: "Fichiers téléchargés.",
      },
    },
    "*"
  );
}

btnScanTokens.addEventListener("click", () => {
  applyUiInputsToConfig();
  btnScanTokens.disabled = true;
  btnScanTokens.textContent = "Scan...";
  parent.postMessage(
    { pluginMessage: { type: "SCAN_TOKENS", config: activeConfig } },
    "*"
  );
});

function getSelectedTokenFiles(): GeneratedFile[] {
  if (!currentTokens) return [];
  saveCurrentTokenBuffer();
  const selected: GeneratedFile[] = [];
  if ((document.getElementById("chk-themes") as HTMLInputElement).checked) {
    selected.push(currentTokens.files.themesScss);
  }
  if ((document.getElementById("chk-responsive") as HTMLInputElement).checked) {
    selected.push(currentTokens.files.responsiveScss);
  }
  if ((document.getElementById("chk-typography") as HTMLInputElement).checked) {
    selected.push(currentTokens.files.typographyScss);
  }
  return selected;
}

document.getElementById("btn-write-tokens")!.addEventListener("click", async () => {
  const files = getSelectedTokenFiles();
  if (!files.length) return;
  try {
    await writeFiles(files, { overwrite: true });
  } catch (err) {
    parent.postMessage(
      {
        pluginMessage: {
          type: "NOTIFY",
          message: err instanceof Error ? err.message : "Erreur d'écriture",
          error: true,
        },
      },
      "*"
    );
  }
});

document.getElementById("btn-download-tokens")!.addEventListener("click", async () => {
  const files = getSelectedTokenFiles();
  if (!files.length) return;
  await writeFiles(files, { forceDownload: true });
});

btnDumpDiag.addEventListener("click", () => {
  btnDumpDiag.disabled = true;
  btnDumpDiag.textContent = "Dump...";
  parent.postMessage(
    {
      pluginMessage: {
        type: "DUMP_DIAGNOSTIC",
        config: activeConfig,
      },
    },
    "*"
  );
});

btnGenerateSdc.addEventListener("click", () => {
  conflictBoxEl.style.display = "none";
  btnGenerateSdc.disabled = true;
  btnGenerateSdc.textContent = "Analyse...";
  parent.postMessage(
    {
      pluginMessage: {
        type: "GENERATE_COMPONENT",
        config: activeConfig,
        options: {
          componentSlug: inpCompSlug.value.trim() || "component",
          componentLabel: inpCompLabel.value.trim() || "Component",
          category: selCompCat.value || activeConfig.defaultCategory || "foundations",
          collapseAnimationClones: chkCompClones.checked,
        },
      },
    },
    "*"
  );
});

function getSelectedCompFiles(): GeneratedFile[] {
  if (!currentComp) return [];
  saveCurrentCompBuffer();
  const selected: GeneratedFile[] = [];
  if ((document.getElementById("chk-write-yml") as HTMLInputElement).checked) {
    selected.push(currentComp.files.yml);
  }
  if ((document.getElementById("chk-write-twig") as HTMLInputElement).checked) {
    selected.push(currentComp.files.twig);
  }
  if ((document.getElementById("chk-write-scss") as HTMLInputElement).checked) {
    selected.push(currentComp.files.scss);
  }
  return selected;
}

document.getElementById("btn-write-comp")!.addEventListener("click", async () => {
  const files = getSelectedCompFiles();
  if (!files.length) return;
  try {
    await writeFiles(files, {
      overwrite: false,
      onConflict: (conflicts) => {
        conflictMessageEl.textContent = `Conflit détecté (${conflicts.length} fichier(s) déjà présent(s)) : ${conflicts.map((c) => c.split("/").pop()).join(", ")}`;
        conflictBoxEl.style.display = "block";
      },
    });
  } catch (err) {
    parent.postMessage(
      {
        pluginMessage: {
          type: "NOTIFY",
          message: err instanceof Error ? err.message : "Erreur d'écriture SDC",
          error: true,
        },
      },
      "*"
    );
  }
});

document.getElementById("btn-force-overwrite")!.addEventListener("click", async () => {
  const files = getSelectedCompFiles();
  if (!files.length) return;
  try {
    await writeFiles(files, { overwrite: true });
  } catch (err) {
    parent.postMessage(
      {
        pluginMessage: {
          type: "NOTIFY",
          message: err instanceof Error ? err.message : "Erreur d'écrasement SDC",
          error: true,
        },
      },
      "*"
    );
  }
});

document.getElementById("btn-cancel-overwrite")!.addEventListener("click", () => {
  conflictBoxEl.style.display = "none";
});

document.getElementById("btn-download-comp")!.addEventListener("click", async () => {
  const files = getSelectedCompFiles();
  if (!files.length) return;
  await writeFiles(files, { forceDownload: true });
});


function saveCurrentIconBuffer() {
  if (!currentIcons || !currentIcons.files[focusedIconIndex]) return;
  const edited = iconCodeEditorEl.value;
  currentIcons.files[focusedIconIndex].content = edited;
  if (currentIcons.items[focusedIconIndex]) {
    currentIcons.items[focusedIconIndex].svg = edited;
  }
}

iconCodeEditorEl.addEventListener("input", saveCurrentIconBuffer);

function updateIconsSelectionUi() {
  if (!currentIcons) return;
  const selCount = selectedIconIndices.size;
  const totalCount = currentIcons.items.length;
  iconsSelCountEl.textContent = `${selCount} / ${totalCount} sélectionnée(s) (Maj+clic = plage)`;
  btnWriteSelectedIcons.disabled = selCount === 0;
  btnWriteSelectedIcons.textContent = `Exporter la sélection (${selCount})`;
  btnWriteAllIcons.textContent = `Tout exporter (${totalCount})`;
}

function renderIconsGridAndSelected() {
  if (!currentIcons || currentIcons.files.length === 0) return;

  iconsGridEl.innerHTML = currentIcons.items
    .map((it, idx) => {
      const isSel = selectedIconIndices.has(idx);
      const isFoc = idx === focusedIconIndex;
      return (
        `<div class="icon-cell ${isSel ? "selected" : ""} ${isFoc ? "focused" : ""}" data-iidx="${idx}" title="${escapeHtml(it.rawName)} (${it.width}x${it.height}) — Clic : (dé)cocher">` +
        `<span class="icon-cell__check">${isSel ? "✓" : ""}</span>` +
        `<div class="icon-cell__svg">${it.svg}</div>` +
        `<div class="icon-cell__name">${escapeHtml(it.slug)}</div>` +
        `</div>`
      );
    })
    .join("");

  iconsGridEl.querySelectorAll(".icon-cell").forEach((cell) => {
    cell.addEventListener("click", (ev) => {
      saveCurrentIconBuffer();
      const idx = parseInt((cell as HTMLElement).dataset.iidx || "0", 10) || 0;
      const mouseEv = ev as MouseEvent;

      if (mouseEv.shiftKey && lastClickedIconIndex !== null) {
        const start = Math.min(lastClickedIconIndex, idx);
        const end = Math.max(lastClickedIconIndex, idx);
        const shouldSelect = !selectedIconIndices.has(idx);
        for (let i = start; i <= end; i++) {
          if (shouldSelect) selectedIconIndices.add(i);
          else selectedIconIndices.delete(i);
        }
      } else {
        if (selectedIconIndices.has(idx)) {
          selectedIconIndices.delete(idx);
        } else {
          selectedIconIndices.add(idx);
        }
      }

      lastClickedIconIndex = idx;
      focusedIconIndex = idx;
      updateIconsSelectionUi();
      renderIconsGridAndSelected();
    });
  });

  updateIconsSelectionUi();

  const activeFile = currentIcons.files[focusedIconIndex] || currentIcons.files[0];
  if (activeFile) {
    iconSelectedPathEl.textContent = activeFile.relativePath;
    iconCodeEditorEl.value = activeFile.content;
  }
}

btnIconsSelAll.addEventListener("click", () => {
  if (!currentIcons) return;
  for (let i = 0; i < currentIcons.items.length; i++) {
    selectedIconIndices.add(i);
  }
  renderIconsGridAndSelected();
});

btnIconsSelNone.addEventListener("click", () => {
  selectedIconIndices.clear();
  renderIconsGridAndSelected();
});

btnScanIcons.addEventListener("click", () => {
  iconsConflictBoxEl.style.display = "none";
  btnScanIcons.disabled = true;
  btnScanIcons.textContent = "Scan...";
  parent.postMessage(
    {
      pluginMessage: {
        type: "SCAN_ICONS",
        config: activeConfig,
        options: {
          outputDir: inpIconsDir.value.trim() || "assets/media/icons",
          replaceMonochromeWithCurrentColor: chkIconsCurrentColor.checked,
          generateSprite: chkIconsSprite.checked,
        },
      },
    },
    "*"
  );
});

async function triggerIconsBatchWrite(targetFiles: GeneratedFile[]) {
  if (!targetFiles.length) return;
  saveCurrentIconBuffer();
  pendingIconBatchToWrite = targetFiles;
  iconsConflictBoxEl.style.display = "none";
  try {
    await writeFiles(targetFiles, {
      overwrite: false,
      onConflict: (conflicts) => {
        pendingExistingIconPaths = new Set(conflicts);
        const newCount = targetFiles.length - conflicts.length;
        iconsConflictMsgEl.textContent = `${conflicts.length} icône(s) sur ${targetFiles.length} existent déjà (${newCount} nouvelle(s)).`;
        iconsConflictBoxEl.style.display = "block";
      },
    });
  } catch (err) {
    parent.postMessage(
      {
        pluginMessage: {
          type: "NOTIFY",
          message: err instanceof Error ? err.message : "Erreur d'écriture des icônes",
          error: true,
        },
      },
      "*"
    );
  }
}

btnWriteSelectedIcons.addEventListener("click", async () => {
  if (!currentIcons) return;
  saveCurrentIconBuffer();
  const selectedFiles: GeneratedFile[] = [];
  const sortedIndices = Array.from(selectedIconIndices).sort((a, b) => a - b);
  for (const idx of sortedIndices) {
    if (currentIcons.files[idx]) {
      selectedFiles.push(currentIcons.files[idx]);
    }
  }
  // Si l'option _sprite.svg a été générée (dernier fichier au-delà de items.length), on ne l'ajoute sur "Tout exporter" ou si tout est coché
  await triggerIconsBatchWrite(selectedFiles);
});

btnWriteAllIcons.addEventListener("click", async () => {
  if (!currentIcons || !currentIcons.files.length) return;
  await triggerIconsBatchWrite(currentIcons.files);
});

document.getElementById("btn-force-icons")!.addEventListener("click", async () => {
  if (!pendingIconBatchToWrite.length) return;
  saveCurrentIconBuffer();
  iconsConflictBoxEl.style.display = "none";
  await writeFiles(pendingIconBatchToWrite, { overwrite: true });
});

document.getElementById("btn-skip-existing-icons")!.addEventListener("click", async () => {
  if (!pendingIconBatchToWrite.length) return;
  saveCurrentIconBuffer();
  iconsConflictBoxEl.style.display = "none";
  const onlyNew = pendingIconBatchToWrite.filter(
    (f) => !pendingExistingIconPaths.has(f.relativePath)
  );
  if (onlyNew.length === 0) {
    parent.postMessage(
      {
        pluginMessage: {
          type: "NOTIFY",
          message: "Aucune nouvelle icône à ajouter dans ce lot.",
        },
      },
      "*"
    );
    return;
  }
  await writeFiles(onlyNew, { overwrite: false });
});

document.getElementById("btn-refresh")!.addEventListener("click", () => {
  loadBridgeConfig();
});

document.getElementById("btn-test-write")!.addEventListener("click", async () => {
  try {
    await writeFiles(
      [
        {
          relativePath: `${activeConfig.componentsDir}/${activeConfig.defaultCategory}/_ping.txt`,
          content: `Bridge OK pour ${activeConfig.themeName} (${new Date().toISOString()})\n`,
        },
      ],
      { overwrite: true }
    );
  } catch (err) {
    parent.postMessage(
      {
        pluginMessage: {
          type: "NOTIFY",
          message: err instanceof Error ? err.message : "Erreur de test",
          error: true,
        },
      },
      "*"
    );
  }
});

window.onmessage = (event) => {
  const msg = event.data && event.data.pluginMessage;
  if (!msg) return;

  if (msg.type === "FALLBACK_CONFIG_LOADED" && !bridgeConnected && msg.payload) {
    activeConfig = Object.assign({}, JSON.parse(JSON.stringify(DEFAULT_CONFIG)), msg.payload);
    syncUiInputsFromConfig();
  }

  if (msg.type === "TOKENS_GENERATED") {
    btnScanTokens.disabled = false;
    btnScanTokens.textContent = "Rescanner";
    currentTokens = msg.payload as TokensScanResult;

    const s = currentTokens.summary;
    const warnCount = currentTokens.warnings.filter((w) => w.severity === "warn").length;

    tabThemesLabel.textContent = currentTokens.files.themesScss.label;
    lblChkThemes.textContent = `Écrire ${currentTokens.files.themesScss.label}`;
    tabAuditLabel.textContent = `Audit DS (${currentTokens.warnings.length})`;

    tokensSummaryEl.style.display = "flex";
    tokensSummaryEl.innerHTML = [
      `<span class="badge">${s.variablesCount} vars</span>`,
      `<span class="badge">${s.exportedPlaceholdersCount} échelles typo</span>`,
      s.scopes.length > 0 ? `<span class="badge">${s.scopes.length} scopes</span>` : `<span class="badge">:root</span>`,
      warnCount > 0 ? `<span class="badge badge--warn">${warnCount} alertes</span>` : "",
    ].join("");

    tokensPreviewBox.style.display = "flex";
    renderActiveTokenView();
  }

  if (msg.type === "TOKENS_ERROR") {
    btnScanTokens.disabled = false;
    btnScanTokens.textContent = "Scanner";
  }

  if (msg.type === "SELECTION_CHANGED") {
    conflictBoxEl.style.display = "none";
    const sel = msg.payload as SelectionSummary | null;
    if (!sel) {
      selectionSummaryEl.textContent = "Sélectionne un composant ou une variante.";
      compFormEl.style.display = "none";
      btnGenerateSdc.disabled = true;
      btnDumpDiag.disabled = true;
      return;
    }

    btnGenerateSdc.disabled = false;
    btnDumpDiag.disabled = false;
    compFormEl.style.display = "block";

    const promotedNote = sel.autoPromotedToSet
      ? ` ➔ ComponentSet "${sel.resolvedTargetName}" (${sel.variantsCount} var.)`
      : ` (${sel.resolvedTargetType})`;
    selectionSummaryEl.textContent = `${sel.selectedName}${promotedNote}`;

    inpCompSlug.value = sel.suggestedSlug;
    inpCompLabel.value = sel.resolvedTargetName.split("/").pop()?.trim() || sel.suggestedSlug;
    populateCategoriesSelect(sel.suggestedCategory);
    checkComponentCollisionLive();


  }

  if (msg.type === "COMPONENT_GENERATED") {
    btnGenerateSdc.disabled = false;
    btnGenerateSdc.textContent = "Ré-analyser";
    currentComp = msg.payload as ComponentExportResult;

    document.getElementById("tab-comp-yml")!.textContent = ".yml";
    document.getElementById("tab-comp-twig")!.textContent = ".twig";
    document.getElementById("tab-comp-scss")!.textContent = ".scss";

    const importantIssues = currentComp.audit.filter(
      (a) => a.severity === "error" || a.severity === "warn"
    ).length;
    tabCompAuditEl.textContent =
      importantIssues > 0 ? `Audit DA (${importantIssues})` : `Audit DA ✅`;

    // Si le plugin tourne en mode autonome chez la DA (hors Vite), ouvre directement l'onglet Audit DA !
    if (!bridgeConnected) {
      activeCompTab = "audit";
      document.querySelectorAll(".comp-subtab").forEach((b) => b.classList.remove("active"));
      tabCompAuditEl.classList.add("active");
    }

    compNotesEl.innerHTML = currentComp.notes.map((n) => `• ${n}`).join("<br/>");
    compPreviewBox.style.display = "flex";
    renderActiveCompFile();
    checkComponentCollisionLive();
  }

  if (msg.type === "DIAGNOSTIC_READY") {
    btnDumpDiag.disabled = false;
    btnDumpDiag.textContent = "Dump JSON";
    const { filename, json } = msg.payload as { filename: string; json: string };
    downloadFile(filename, json);
    parent.postMessage(
      {
        pluginMessage: {
          type: "NOTIFY",
          message: `Dump téléchargé : ${filename}`,
        },
      },
      "*"
    );
  }

  if (msg.type === "DIAGNOSTIC_ERROR") {
    btnDumpDiag.disabled = false;
    btnDumpDiag.textContent = "Dump JSON";
  }

  if (msg.type === "ICONS_GENERATED") {
    btnScanIcons.disabled = false;
    btnScanIcons.textContent = "Ré-extraire";
    currentIcons = msg.payload as IconsExportResult;
    focusedIconIndex = 0;
    selectedIconIndices = new Set();
    lastClickedIconIndex = null;

    iconsSummaryEl.style.display = "flex";
    iconsSummaryEl.innerHTML = [
      `<span class="badge badge--ok">${currentIcons.iconsCount} SVG prêts</span>`,
      currentIcons.skippedCount > 0
        ? `<span class="badge">${currentIcons.skippedCount} doublons ignorés</span>`
        : "",
    ].join("");

    if (currentIcons.iconsCount > 0) {
      iconsPreviewBox.style.display = "flex";
      renderIconsGridAndSelected();
    } else {
      iconsPreviewBox.style.display = "none";
    }
  }

  if (msg.type === "ICONS_ERROR") {
    btnScanIcons.disabled = false;
    btnScanIcons.textContent = "Extraire";
  }

  if (msg.type === "COMPONENT_ERROR") {
    btnGenerateSdc.disabled = false;
    btnGenerateSdc.textContent = "Analyser";
  }
};

parent.postMessage({ pluginMessage: { type: "READY" } }, "*");
loadBridgeConfig();
