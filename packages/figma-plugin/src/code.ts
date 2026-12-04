import { ComponentGenerateOptions, SdcConfig } from "./shared/types";
import { scanAndGenerateTokens } from "./exporters/tokensExporter";
import {
  generateComponentSdc,
  inspectNodeForUi,
} from "./exporters/componentExporter";
import { generateDiagnosticDump } from "./exporters/diagnosticInspector";
import { scanAndExportIcons } from "./exporters/iconsExporter";

type PluginMessage =
  | { type: "READY" }
  | { type: "UPDATE_ACTIVE_CONFIG"; payload: SdcConfig }
  | { type: "SAVE_FALLBACK_CONFIG"; payload: SdcConfig }
  | { type: "SCAN_TOKENS"; config: SdcConfig }
  | { type: "GENERATE_COMPONENT"; options: ComponentGenerateOptions; config: SdcConfig }
  | { type: "DUMP_DIAGNOSTIC"; config: SdcConfig }
  | { type: "FOCUS_NODE"; nodeId: string }
  | {
      type: "SCAN_ICONS";
      config: SdcConfig;
      options: { outputDir: string; replaceMonochromeWithCurrentColor: boolean; generateSprite: boolean };
    }
  | { type: "NOTIFY"; message: string; error?: boolean }
  | { type: "CLOSE" };

const STORAGE_KEY = "figma_sdc_exporter_fallback_config";

let currentConfig: SdcConfig = {
  themeName: "steroids",
  componentsDir: "components",
  defaultCategory: "foundations",
  tokensDir: "assets/scss/tokens",
  scssPrelude: "assets/scss/sdc",
  remBase: 10,
  pxThreshold: 10,
};

figma.showUI(__html__, { width: 350, height: 620 });

async function inspectSelection() {
  const selection = figma.currentPage.selection;

  if (!selection.length) {
    figma.ui.postMessage({
      type: "SELECTION_CHANGED",
      payload: null,
    });
    return;
  }

  try {
    const summary = await inspectNodeForUi(selection[0], currentConfig);
    figma.ui.postMessage({
      type: "SELECTION_CHANGED",
      payload: summary,
    });
  } catch (err) {
    figma.ui.postMessage({
      type: "SELECTION_CHANGED",
      payload: null,
    });
  }
}

figma.on("selectionchange", () => {
  inspectSelection();
});

figma.ui.onmessage = async (msg: PluginMessage) => {
  if (msg.type === "READY") {
    const savedConfig = await figma.clientStorage.getAsync(STORAGE_KEY);
    if (savedConfig) {
      currentConfig = savedConfig;
    }
    figma.ui.postMessage({
      type: "FALLBACK_CONFIG_LOADED",
      payload: savedConfig || null,
    });
    await inspectSelection();
    return;
  }

  if (msg.type === "UPDATE_ACTIVE_CONFIG") {
    currentConfig = msg.payload;
    await inspectSelection();
    return;
  }

  if (msg.type === "SAVE_FALLBACK_CONFIG") {
    currentConfig = msg.payload;
    await figma.clientStorage.setAsync(STORAGE_KEY, msg.payload);
    await inspectSelection();
    return;
  }

  if (msg.type === "SCAN_TOKENS") {
    try {
      currentConfig = msg.config;
      const result = await scanAndGenerateTokens(msg.config);
      figma.ui.postMessage({
        type: "TOKENS_GENERATED",
        payload: result,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Erreur lors du scan des tokens";
      figma.notify(message, { error: true });
      figma.ui.postMessage({
        type: "TOKENS_ERROR",
        error: message,
      });
    }
    return;
  }

  if (msg.type === "GENERATE_COMPONENT") {
    const selection = figma.currentPage.selection;
    if (!selection.length) {
      figma.notify("Sélectionne d'abord un composant ou une variante dans Figma.", {
        error: true,
      });
      figma.ui.postMessage({ type: "COMPONENT_ERROR" });
      return;
    }
    try {
      currentConfig = msg.config;
      const result = await generateComponentSdc(
        selection[0],
        msg.options,
        msg.config
      );
      figma.ui.postMessage({
        type: "COMPONENT_GENERATED",
        payload: result,
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Erreur lors de la génération du composant SDC";
      figma.notify(message, { error: true });
      figma.ui.postMessage({ type: "COMPONENT_ERROR" });
    }
    return;
  }

  if (msg.type === "DUMP_DIAGNOSTIC") {
    const selection = figma.currentPage.selection;
    if (!selection.length) {
      figma.notify("Sélectionne d'abord un nœud ou composant à inspecter.", {
        error: true,
      });
      figma.ui.postMessage({ type: "DIAGNOSTIC_ERROR" });
      return;
    }
    try {
      currentConfig = msg.config;
      const dump = await generateDiagnosticDump(selection[0], msg.config);
      figma.ui.postMessage({
        type: "DIAGNOSTIC_READY",
        payload: dump,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Erreur d'extraction JSON";
      figma.notify(message, { error: true });
      figma.ui.postMessage({ type: "DIAGNOSTIC_ERROR" });
    }
    return;
  }

  if (msg.type === "SCAN_ICONS") {
    try {
      currentConfig = msg.config;
      const result = await scanAndExportIcons(msg.config, msg.options);
      if (result.iconsCount === 0) {
        figma.notify("Aucune icône (<= 64x64px) détectée dans la sélection.", {
          error: true,
        });
      }
      figma.ui.postMessage({
        type: "ICONS_GENERATED",
        payload: result,
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Erreur lors de l'export des icônes SVG";
      figma.notify(message, { error: true });
      figma.ui.postMessage({ type: "ICONS_ERROR" });
    }
    return;
  }

  if (msg.type === "FOCUS_NODE") {
    try {
      const node = await figma.getNodeByIdAsync(msg.nodeId);
      if (node && "visible" in node) {
        figma.currentPage.selection = [node as SceneNode];
        figma.viewport.scrollAndZoomIntoView([node as SceneNode]);
      } else {
        figma.notify("Calque introuvable sur la page active.", { error: true });
      }
    } catch {
      figma.notify("Impossible de cibler ce calque.", { error: true });
    }
    return;
  }

  if (msg.type === "NOTIFY") {
    figma.notify(msg.message, { error: Boolean(msg.error) });
    return;
  }

  if (msg.type === "CLOSE") {
    figma.closePlugin();
  }
};
