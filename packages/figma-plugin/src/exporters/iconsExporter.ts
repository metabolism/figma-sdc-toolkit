import {
  GeneratedFile,
  IconsExportResult,
  IconsScanItem,
  SdcConfig,
} from "../shared/types";
import { roundClean, slugify } from "../shared/naming";
import { getNormalizedIconsConfig } from "../shared/normalizeConfig";

function hasVisibleTextInside(node: SceneNode): boolean {
  if (!node.visible) return false;
  if (node.type === "TEXT") return true;
  if ("children" in node) {
    return node.children.some((c) => hasVisibleTextInside(c));
  }
  return false;
}

function hasAnyVectorGraphicInside(node: SceneNode): boolean {
  if (!node.visible) return false;
  if (
    node.type === "VECTOR" ||
    node.type === "BOOLEAN_OPERATION" ||
    node.type === "STAR" ||
    node.type === "POLYGON" ||
    node.type === "ELLIPSE" ||
    node.type === "LINE"
  ) {
    return true;
  }
  if ("children" in node) {
    return node.children.some((c) => hasAnyVectorGraphicInside(c));
  }
  return false;
}

function isIconSizedBox(node: SceneNode, maxDim = 64): boolean {
  return (
    node.visible &&
    node.width >= 8 &&
    node.height >= 8 &&
    node.width <= maxDim &&
    node.height <= maxDim
  );
}

function stripConfiguredPrefixes(rawName: string, prefixes: string[]): string {
  let cleaned = rawName.trim();
  for (const pref of prefixes) {
    const p = pref.trim();
    if (!p) continue;
    if (cleaned.toLowerCase().startsWith(p.toLowerCase())) {
      cleaned = cleaned.slice(p.length).trim();
      break;
    }
  }
  // Si le nom a encore un slash type "Icons/Activité", garde la partie descriptive
  if (cleaned.includes("/")) {
    const segs = cleaned.split("/").map((s) => s.trim()).filter(Boolean);
    if (segs.length > 1 && /^(icônes?|icones?|icons?|pictos?)$/i.test(segs[0])) {
      cleaned = segs.slice(1).join("-");
    }
  }
  return cleaned;
}

/**
 * Optimise le SVG exporté par Figma :
 * - Convertit la couleur monochrome (ex: `#001841` de `Icon/Default`) en `currentColor`
 *   tout en préservant intactes les icônes/logos multicolores (> 1 couleur distincte) !
 */
export function optimizeIconSvg(
  rawSvg: string,
  useCurrentColor: boolean
): string {
  let svg = rawSvg.trim();

  if (useCurrentColor) {
    const colorAttrRegex = /\b(fill|stroke)="(#[0-9a-fA-F]{3,8}|rgba?\([^"]+\))"/g;
    const distinctColors = new Set<string>();
    let match: RegExpExecArray | null;
    while ((match = colorAttrRegex.exec(svg)) !== null) {
      distinctColors.add(match[2].toLowerCase());
    }

    // Ne remplace par currentColor que si l'icône est monochrome (1 seule couleur)
    if (distinctColors.size === 1) {
      svg = svg.replace(
        /\b(fill|stroke)="(#[0-9a-fA-F]{3,8}|rgba?\([^"]+\))"/g,
        '$1="currentColor"'
      );
    }
  }

  return `${svg}\n`;
}

function buildSvgSprite(items: IconsScanItem[]): string {
  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" style="display: none;">`,
  ];

  for (const it of items) {
    const vbMatch = it.svg.match(/\bviewBox="([^"]+)"/i);
    const viewBox = vbMatch ? vbMatch[1] : `0 0 ${it.width} ${it.height}`;
    const inner = it.svg
      .replace(/^<svg[^>]*>/i, "")
      .replace(/<\/svg>\s*$/i, "")
      .trim();

    lines.push(`  <symbol id="icon-${it.slug}" viewBox="${viewBox}">`);
    for (const innerLine of inner.split(/\r?\n/)) {
      if (innerLine.trim()) {
        lines.push(`    ${innerLine.trim()}`);
      }
    }
    lines.push(`  </symbol>`);
  }

  lines.push(`</svg>`, ``);
  return lines.join("\n");
}

async function resolveIconRawTitle(node: SceneNode): Promise<string> {
  if (node.type === "INSTANCE") {
    const main = await node.getMainComponentAsync();
    if (main) {
      if (main.parent && main.parent.type === "COMPONENT_SET") {
        return main.parent.name;
      }
      if (main.name && !/^property\s*1=/i.test(main.name)) {
        return main.name;
      }
    }
  }
  if (
    node.type === "COMPONENT" &&
    node.parent &&
    node.parent.type === "COMPONENT_SET"
  ) {
    // Si c'est une variante d'un ComponentSet d'icônes (ex: name=arrow), prend la valeur de variante
    const vp = node.variantProperties;
    if (vp) {
      const vals = Object.values(vp);
      if (vals.length === 1) return vals[0];
    }
  }
  return node.name;
}

/**
 * Collecte tous les nœuds d'icônes (COMPONENT ou INSTANCE <= 64x64 sans texte interne, ex: grille `Icons`)
 * contenus dans la sélection Figma (ou sur la page courante si rien n'est sélectionné).
 */
export async function scanAndExportIcons(
  config: SdcConfig,
  overrideOptions?: {
    outputDir?: string;
    replaceMonochromeWithCurrentColor?: boolean;
    generateSprite?: boolean;
  }
): Promise<IconsExportResult> {
  const iCfg = getNormalizedIconsConfig(config);
  const outputDir = (
    (overrideOptions && overrideOptions.outputDir) ||
    iCfg.outputDir
  ).replace(/\/+$/, "");
  const useCurrentColor =
    overrideOptions && overrideOptions.replaceMonochromeWithCurrentColor !== undefined
      ? overrideOptions.replaceMonochromeWithCurrentColor
      : iCfg.replaceMonochromeWithCurrentColor;
  const generateSprite =
    overrideOptions && overrideOptions.generateSprite !== undefined
      ? overrideOptions.generateSprite
      : iCfg.generateSprite;

  const roots: readonly SceneNode[] =
    figma.currentPage.selection.length > 0
      ? figma.currentPage.selection
      : figma.currentPage.children;

  const candidateNodes: SceneNode[] = [];

  function isUiComponentVariantSet(cs: ComponentSetNode): boolean {
    const propKeys = Object.keys(cs.componentPropertyDefinitions || {});
    if (propKeys.length > 1) return true;
    return propKeys.some((k) =>
      /^(type|states?|états?|etats?|brand|marque|mode|content|desktop)$/i.test(
        k.replace(/#.*$/, "").trim()
      )
    );
  }

  async function walk(node: SceneNode) {
    if (!node.visible) return;

    // Ignore les curseurs de démo Figma
    if (/^cursor[-_/\s]/i.test(node.name.trim())) return;

    // Ignore les ComponentSet de composants UI (ex: variantes icon-only 43x43 de Button !)
    if (node.type === "COMPONENT_SET" && isUiComponentVariantSet(node)) {
      return;
    }

    if (
      (node.type === "COMPONENT" || node.type === "INSTANCE") &&
      isIconSizedBox(node, 64) &&
      !hasVisibleTextInside(node) &&
      hasAnyVectorGraphicInside(node)
    ) {
      if (
        node.type === "COMPONENT" &&
        node.parent &&
        node.parent.type === "COMPONENT_SET" &&
        isUiComponentVariantSet(node.parent)
      ) {
        return;
      }
      if (node.type === "INSTANCE") {
        const main = await node.getMainComponentAsync();
        if (
          main &&
          main.parent &&
          main.parent.type === "COMPONENT_SET" &&
          isUiComponentVariantSet(main.parent)
        ) {
          // C'est une instance d'un bouton icon-only : on descend éventuellement chercher son icône interne plutôt que d'exporter le bouton !
          for (const ch of node.children) {
            await walk(ch);
          }
          return;
        }
      }
      candidateNodes.push(node);
      return;
    }

    if ("children" in node) {
      for (const ch of node.children) {
        await walk(ch);
      }
    }
  }

  for (const r of roots) {
    await walk(r);
  }

  // Fallback si la planche d'icônes utilise de simples FRAMEs 24x24 (ni COMPONENT ni INSTANCE)
  if (candidateNodes.length === 0) {
    function walkFrames(node: SceneNode) {
      if (!node.visible) return;
      if (
        node.type === "FRAME" &&
        isIconSizedBox(node, 64) &&
        !hasVisibleTextInside(node) &&
        hasAnyVectorGraphicInside(node)
      ) {
        candidateNodes.push(node);
        return;
      }
      if ("children" in node) {
        for (const ch of node.children) walkFrames(ch);
      }
    }
    for (const r of roots) {
      walkFrames(r);
    }
  }

  const itemsBySlug = new Map<string, IconsScanItem>();
  let skippedCount = 0;

  for (const node of candidateNodes) {
    const rawTitle = await resolveIconRawTitle(node);
    const stripped = stripConfiguredPrefixes(rawTitle, iCfg.stripNamePrefixes);
    const slug = slugify(stripped);

    if (!slug || /^(group|frame|vector|shape|rectangle)$/i.test(slug)) {
      // Si l'icône s'appelait juste "group" ou "icon", essaie le nom de sa cellule parente (ex: Frame "Activité" > Frame "icon")
      const parentName =
        node.parent && node.parent.type === "FRAME" ? node.parent.name : "";
      const fallbackSlug = slugify(
        stripConfiguredPrefixes(parentName, iCfg.stripNamePrefixes)
      );
      if (!fallbackSlug) {
        skippedCount++;
        continue;
      }
      if (itemsBySlug.has(fallbackSlug)) {
        skippedCount++;
        continue;
      }
      const svgRaw = await node.exportAsync({ format: "SVG_STRING" });
      itemsBySlug.set(fallbackSlug, {
        slug: fallbackSlug,
        rawName: parentName || rawTitle,
        width: roundClean(node.width, 1),
        height: roundClean(node.height, 1),
        svg: optimizeIconSvg(svgRaw, useCurrentColor),
      });
      continue;
    }

    // Dédoublonne proprement (ex: si une icône apparaît plusieurs fois dans la sélection)
    if (itemsBySlug.has(slug)) {
      skippedCount++;
      continue;
    }

    const svgRaw = await node.exportAsync({ format: "SVG_STRING" });
    itemsBySlug.set(slug, {
      slug,
      rawName: rawTitle,
      width: roundClean(node.width, 1),
      height: roundClean(node.height, 1),
      svg: optimizeIconSvg(svgRaw, useCurrentColor),
    });
  }

  const sortedItems = Array.from(itemsBySlug.values()).sort((a, b) =>
    a.slug.localeCompare(b.slug)
  );

  const files: GeneratedFile[] = sortedItems.map((it) => ({
    label: `${it.slug}.svg`,
    relativePath: `${outputDir}/${it.slug}.svg`,
    content: it.svg,
  }));

  if (generateSprite && sortedItems.length > 0) {
    files.push({
      label: iCfg.spriteFilename,
      relativePath: `${outputDir}/${iCfg.spriteFilename}`,
      content: buildSvgSprite(sortedItems),
    });
  }

  return {
    outputDir,
    iconsCount: sortedItems.length,
    skippedCount,
    items: sortedItems,
    files,
  };
}
