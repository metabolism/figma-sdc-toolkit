import {
  ComponentExportResult,
  ComponentGenerateOptions,
  ComponentPipelineConfig,
  SdcConfig,
  SelectionSummary,
  TokensPipelineConfig,
  TypographyPipelineConfig,
} from "../shared/types";
import {
  computeRelativeScssImport,
  formatFigmaColor,
  formatNumericValue,
  inferFontWeight,
  inferIsItalic,
  isExcludedToken,
  roundClean,
  slugify,
  snakeCase,
  textStyleToPlaceholder,
  titleCase,
  variableToCssName,
} from "../shared/naming";
import {
  getNormalizedComponentConfig,
  getNormalizedTokensConfig,
  getNormalizedTypographyConfig,
} from "../shared/normalizeConfig";
import { buildRegistry, VariableRegistry } from "./tokensExporter";
import { auditComponentForDa } from "./componentAuditor";

function sanitizeFigmaText(raw: string): string {
  return raw
    .replace(/[\u2028\u2029\r\n]+/g, " ")
    .replace(/\u00a0/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}


export async function resolveExportTargetNode(
  selected: SceneNode
): Promise<{
  target: ComponentSetNode | ComponentNode | FrameNode | InstanceNode;
  referenceVariant: ComponentNode | null;
  autoPromotedToSet: boolean;
}> {
  let curr: BaseNode | null = selected;
  let clickedVariant: ComponentNode | null = null;

  while (curr && curr.type !== "PAGE" && curr.type !== "DOCUMENT") {
    if (curr.type === "COMPONENT") {
      clickedVariant = curr;
      if (curr.parent && curr.parent.type === "COMPONENT_SET") {
        return {
          target: curr.parent,
          referenceVariant: clickedVariant,
          autoPromotedToSet: true,
        };
      }
      return {
        target: curr,
        referenceVariant: curr,
        autoPromotedToSet: false,
      };
    }
    if (curr.type === "COMPONENT_SET") {
      return {
        target: curr,
        referenceVariant: clickedVariant,
        autoPromotedToSet: curr.id !== selected.id,
      };
    }
    curr = curr.parent;
  }

  if (selected.type === "INSTANCE") {
    const mainComp = await selected.getMainComponentAsync();
    if (mainComp) {
      if (mainComp.parent && mainComp.parent.type === "COMPONENT_SET") {
        return {
          target: mainComp.parent,
          referenceVariant: mainComp,
          autoPromotedToSet: true,
        };
      }
      return {
        target: mainComp,
        referenceVariant: mainComp,
        autoPromotedToSet: true,
      };
    }
    return { target: selected, referenceVariant: null, autoPromotedToSet: false };
  }

  // Si l'utilisateur a cliqué sur une Frame de présentation (ex: planche UI contenant le ComponentSet plus bas)
  if ("children" in selected) {
    const foundSets: ComponentSetNode[] = [];
    const foundInstances: InstanceNode[] = [];
    function searchBoard(n: SceneNode, depth: number) {
      if (depth > 6) return;
      if (n.type === "COMPONENT_SET") {
        foundSets.push(n);
        return;
      }
      if (n.type === "INSTANCE" && !/^title$/i.test(n.name.trim())) {
        foundInstances.push(n);
        return;
      }
      if ("children" in n) {
        for (const c of n.children) searchBoard(c, depth + 1);
      }
    }
    for (const c of selected.children) searchBoard(c, 1);

    if (foundSets.length > 0) {
      const matchingByName = foundSets.find(
        (cs) => slugify(cs.name) === slugify(selected.name)
      );
      const chosenSet = matchingByName || foundSets[0];
      return {
        target: chosenSet,
        referenceVariant: chosenSet.defaultVariant,
        autoPromotedToSet: true,
      };
    }

    if (foundInstances.length === 1) {
      const mainComp = await foundInstances[0].getMainComponentAsync();
      if (mainComp) {
        if (mainComp.parent && mainComp.parent.type === "COMPONENT_SET") {
          return {
            target: mainComp.parent,
            referenceVariant: mainComp,
            autoPromotedToSet: true,
          };
        }
        return {
          target: mainComp,
          referenceVariant: mainComp,
          autoPromotedToSet: true,
        };
      }
    }
  }

  return {
    target: selected as FrameNode,
    referenceVariant: null,
    autoPromotedToSet: false,
  };
}

function cleanPropKey(rawKey: string): string {
  return rawKey.replace(/#.*$/, "").trim();
}

function mapPropId(
  cleanName: string,
  cCfg: Required<ComponentPipelineConfig>
): string {
  const rawSnake = snakeCase(cleanName);
  return cCfg.propNameMap[rawSnake] || cCfg.propNameMap[cleanName] || rawSnake;
}

function classifyProperty(
  cleanName: string,
  defType: ComponentPropertyType,
  cCfg: Required<ComponentPipelineConfig>
): "ignored" | "state" | "responsive" | "variant" | "prop" {
  const lower = cleanName.toLowerCase();
  const slug = slugify(cleanName);

  if (
    cCfg.ignoredProps.some(
      (ig) => ig.toLowerCase() === lower || slugify(ig) === slug
    )
  ) {
    return "ignored";
  }

  if (
    defType === "VARIANT" &&
    cCfg.statePropNames.some(
      (st) => st.toLowerCase() === lower || slugify(st) === slug
    )
  ) {
    return "state";
  }

  if (
    defType === "VARIANT" &&
    cCfg.responsiveProp &&
    slugify(cCfg.responsiveProp.propName) === slug
  ) {
    return "responsive";
  }

  if (defType === "VARIANT") {
    return "variant";
  }

  return "prop";
}

function guessCategoryFromAncestors(node: BaseNode, config: SdcConfig): string {
  const categories = config.categories || ["foundations", "highlights", "blocks", "sections"];
  let curr: BaseNode | null = node.parent;
  while (curr && curr.type !== "PAGE" && curr.type !== "DOCUMENT") {
    const n = curr.name.toLowerCase();
    for (const cat of categories) {
      if (n.includes(cat.toLowerCase())) return cat;
    }
    if (n.includes("atom") && categories.includes("foundations")) return "foundations";
    if (n.includes("molecule") && categories.includes("highlights")) return "highlights";
    if (n.includes("organism") && categories.includes("sections")) return "sections";
    curr = curr.parent;
  }
  return config.defaultCategory || categories[0] || "foundations";
}

export async function inspectNodeForUi(
  selected: SceneNode,
  config: SdcConfig
): Promise<SelectionSummary> {
  const cCfg = getNormalizedComponentConfig(config);
  const { target, autoPromotedToSet } = await resolveExportTargetNode(selected);

  const cleanComponentName = target.name.split("/").pop()?.trim() || target.name;
  const suggestedSlug = slugify(cleanComponentName) || "component";
  const suggestedCategory = guessCategoryFromAncestors(target, config);

  const properties: SelectionSummary["properties"] = [];
  let variantsCount = 1;

  if (target.type === "COMPONENT_SET") {
    variantsCount = target.children.length;
    for (const [rawKey, def] of Object.entries(target.componentPropertyDefinitions)) {
      const cleanName = cleanPropKey(rawKey);
      properties.push({
        name: cleanName,
        type: def.type,
        defaultValue: def.defaultValue,
        variantOptions: def.variantOptions || [],
        classification: classifyProperty(cleanName, def.type, cCfg),
      });
    }
  } else if (target.type === "COMPONENT") {
    for (const [rawKey, def] of Object.entries(target.componentPropertyDefinitions || {})) {
      const cleanName = cleanPropKey(rawKey);
      properties.push({
        name: cleanName,
        type: def.type,
        defaultValue: def.defaultValue,
        variantOptions: def.variantOptions || [],
        classification: classifyProperty(cleanName, def.type, cCfg),
      });
    }
  }

  return {
    selectedId: selected.id,
    selectedName: selected.name,
    selectedType: selected.type,
    resolvedTargetId: target.id,
    resolvedTargetName: target.name,
    resolvedTargetType: target.type,
    autoPromotedToSet,
    suggestedSlug,
    suggestedCategory,
    variantsCount,
    description: "description" in target ? target.description || "" : "",
    properties,
  };
}

// ============================================================================
// EXTRACTION STRICTE DES STYLES FIGMA (ATOME & MOLÉCULE)
// ============================================================================

type StyleMap = Map<string, string>;

interface ExportContext {
  config: SdcConfig;
  tCfg: Required<TokensPipelineConfig>;
  tyCfg: Required<TypographyPipelineConfig>;
  cCfg: Required<ComponentPipelineConfig>;
  registry: VariableRegistry;
  notes: string[];
}

function markExportedCollections(ctx: ExportContext) {
  const primitiveSlugs = new Set(ctx.tCfg.primitivesCollections.map((s) => slugify(s)));
  for (const col of ctx.registry.collectionsById.values()) {
    if (!primitiveSlugs.has(slugify(col.name))) {
      ctx.registry.exportedCssColIds.add(col.id);
    }
  }
}

function firstAlias(
  raw: VariableAlias | VariableAlias[] | undefined
): VariableAlias | undefined {
  if (!raw) return undefined;
  return Array.isArray(raw) ? raw[0] : raw;
}

async function resolveBoundCssRef(
  rawAlias: VariableAlias | VariableAlias[] | undefined,
  fallbackValue: string,
  ctx: ExportContext,
  allowSassSpaceAlias = true
): Promise<string> {
  const alias = firstAlias(rawAlias);
  if (!alias || !alias.id) return fallbackValue;

  let v = ctx.registry.variablesById.get(alias.id);
  if (!v) {
    const fetched = await figma.variables.getVariableByIdAsync(alias.id);
    if (fetched) {
      v = fetched;
      ctx.registry.variablesById.set(fetched.id, fetched);
    }
  }
  if (!v) return fallbackValue;

  if (isExcludedToken(v.name, ctx.tCfg.excludeTokenPatterns)) {
    return fallbackValue;
  }

  if (!ctx.registry.exportedCssColIds.has(v.variableCollectionId)) {
    return fallbackValue;
  }

  const cssName = variableToCssName(v.name, ctx.tCfg.nameReplacements);

  if (
    allowSassSpaceAlias &&
    ctx.cCfg.preferSassSpaceAliases &&
    ctx.cCfg.sassSpaceAliasMap[cssName]
  ) {
    return ctx.cCfg.sassSpaceAliasMap[cssName];
  }

  return `var(${cssName})`;
}

async function extractPaintCss(
  paints: readonly Paint[] | PluginAPI["mixed"],
  boundPaintAliases: readonly VariableAlias[] | undefined,
  ctx: ExportContext,
  ignoreIfExcludedToken = false
): Promise<string | null> {
  if (paints === figma.mixed || !Array.isArray(paints)) {
    return null;
  }
  const visiblePaint = paints.find((p) => p.visible !== false);
  if (!visiblePaint) {
    return null;
  }

  if (visiblePaint.type === "SOLID") {
    const fallbackHex = formatFigmaColor(visiblePaint.color, visiblePaint.opacity);
    const alias =
      (visiblePaint.boundVariables && visiblePaint.boundVariables.color) ||
      (boundPaintAliases && boundPaintAliases[0]);

    if (alias && alias.id) {
      let v = ctx.registry.variablesById.get(alias.id);
      if (!v) {
        const fetched = await figma.variables.getVariableByIdAsync(alias.id);
        if (fetched) {
          v = fetched;
          ctx.registry.variablesById.set(fetched.id, fetched);
        }
      }
      if (v && isExcludedToken(v.name, ctx.tCfg.excludeTokenPatterns)) {
        return ignoreIfExcludedToken ? null : fallbackHex;
      }
    }

    return resolveBoundCssRef(alias, fallbackHex, ctx, false);
  }

  return null;
}

function getMediaFillKind(node: SceneNode): "image" | "video" | null {
  if (!("fills" in node) || node.fills === figma.mixed || !Array.isArray(node.fills)) {
    return null;
  }
  for (const p of node.fills) {
    if (p.visible === false) continue;
    if (p.type === "VIDEO") return "video";
    if (p.type === "IMAGE") return "image";
  }
  return null;
}

function isWireframeMediaPlaceholder(node: SceneNode): boolean {
  if (node.type !== "RECTANGLE" && (node.type !== "FRAME" || node.children.length > 0)) {
    return false;
  }
  const n = node.name.trim().toLowerCase();
  if (/^(image|img|photo|visuel|thumbnail|video|cover|map|carte)$/i.test(n)) {
    return true;
  }
  if ("componentPropertyReferences" in node && node.componentPropertyReferences?.visible) {
    if (/image|photo|visuel|video|media/i.test(node.componentPropertyReferences.visible)) {
      return true;
    }
  }
  return false;
}

function isDividerNode(node: SceneNode): boolean {
  if (node.type === "LINE") return true;
  if (
    node.type === "VECTOR" &&
    (node.height <= 1 || node.width <= 1 || /divider|separator|separateur|line/i.test(node.name))
  ) {
    return "strokes" in node && Array.isArray(node.strokes) && node.strokes.length > 0;
  }
  return false;
}

function hasMediaFill(node: SceneNode): boolean {
  return getMediaFillKind(node) !== null || isWireframeMediaPlaceholder(node);
}

/**
 * Détecte un nœud purement média (IMAGE/VIDEO ou rectangle wireframe nommé `image`/`map` ou FRAME ne contenant que background/overlay)
 */
function findNestedPureMediaKind(node: SceneNode): "image" | "video" | null {
  const direct = getMediaFillKind(node);
  if (direct) {
    if (!("children" in node) || node.children.length === 0) return direct;
  } else if (isWireframeMediaPlaceholder(node)) {
    return /video/i.test(node.name) ? "video" : "image";
  }
  if (!("children" in node) || node.children.length === 0) {
    return direct;
  }
  let foundKind: "image" | "video" | null = direct;
  for (const ch of node.children) {
    if (!ch.visible) continue;
    if (ch.type === "TEXT" || ch.type === "INSTANCE" || ch.type === "LINE") {
      return null;
    }
    const chMedia = getMediaFillKind(ch);
    if (chMedia) {
      foundKind = chMedia === "video" ? "video" : foundKind || "image";
      continue;
    }
    if (/^(overlay|shadow|shape|gradient|mask)$/i.test(ch.name.trim())) {
      continue;
    }
    return null;
  }
  return foundKind;
}

function combineShorthand(
  top: string,
  right: string,
  bottom: string,
  left: string
): string {
  if (top === right && right === bottom && bottom === left) return top;
  if (top === bottom && right === left) return `${top} ${right}`;
  if (right === left) return `${top} ${right} ${bottom}`;
  return `${top} ${right} ${bottom} ${left}`;
}

async function extractBoxAndVisualStyles(
  node: SceneNode,
  ctx: ExportContext,
  options: { includeFixedSquareOrMediaDims?: boolean; isMediaBlock?: boolean } = {}
): Promise<StyleMap> {
  const styles: StyleMap = new Map();
  const bv = ("boundVariables" in node && node.boundVariables
    ? node.boundVariables
    : {}) as Record<string, VariableAlias | VariableAlias[] | undefined>;

  if ("layoutPositioning" in node && node.layoutPositioning === "ABSOLUTE") {
    styles.set("position", "absolute");
    styles.set("inset", "0");
  }

  const hasAbsoluteChild =
    "children" in node &&
    node.children.some(
      (c) => "layoutPositioning" in c && c.layoutPositioning === "ABSOLUTE"
    );
  if (hasAbsoluteChild && !styles.has("position")) {
    styles.set("position", "relative");
  }

  if ("layoutMode" in node && (node.layoutMode === "HORIZONTAL" || node.layoutMode === "VERTICAL")) {
    styles.set("display", "flex");
    if (node.layoutMode === "VERTICAL") {
      styles.set("flex-direction", "column");
    }

    const primaryMap: Record<string, string> = {
      MIN: "flex-start",
      CENTER: "center",
      MAX: "flex-end",
      SPACE_BETWEEN: "space-between",
    };
    const counterMap: Record<string, string> = {
      MIN: "flex-start",
      CENTER: "center",
      MAX: "flex-end",
      BASELINE: "baseline",
    };

    const jc = primaryMap[node.primaryAxisAlignItems];
    if (jc && jc !== "flex-start") styles.set("justify-content", jc);

    const ai = counterMap[node.counterAxisAlignItems];
    if (ai && ai !== "stretch") styles.set("align-items", ai);

    if (node.layoutWrap === "WRAP") {
      styles.set("flex-wrap", "wrap");
    }

    if (node.itemSpacing > 0 && node.primaryAxisAlignItems !== "SPACE_BETWEEN") {
      const fbGap = formatNumericValue(
        node.itemSpacing,
        "gap",
        ctx.config.remBase,
        ctx.config.pxThreshold
      );
      const colGapExpr = await resolveBoundCssRef(bv.itemSpacing, fbGap, ctx);
      const crossSpacing =
        node.layoutWrap === "WRAP" && "counterAxisSpacing" in node && typeof node.counterAxisSpacing === "number"
          ? node.counterAxisSpacing
          : null;

      if (crossSpacing !== null && crossSpacing > 0 && crossSpacing !== node.itemSpacing) {
        const fbRowGap = formatNumericValue(
          crossSpacing,
          "gap",
          ctx.config.remBase,
          ctx.config.pxThreshold
        );
        const rowGapExpr = await resolveBoundCssRef(bv.counterAxisSpacing, fbRowGap, ctx);
        styles.set("gap", `${rowGapExpr} ${colGapExpr}`);
      } else {
        styles.set("gap", colGapExpr);
      }
    }

    const pt = node.paddingTop || 0;
    const pr = node.paddingRight || 0;
    const pb = node.paddingBottom || 0;
    const pl = node.paddingLeft || 0;
    if (pt > 0 || pr > 0 || pb > 0 || pl > 0) {
      const ptExpr = await resolveBoundCssRef(
        bv.paddingTop,
        formatNumericValue(pt, "padding", ctx.config.remBase, ctx.config.pxThreshold),
        ctx
      );
      const prExpr = await resolveBoundCssRef(
        bv.paddingRight,
        formatNumericValue(pr, "padding", ctx.config.remBase, ctx.config.pxThreshold),
        ctx
      );
      const pbExpr = await resolveBoundCssRef(
        bv.paddingBottom,
        formatNumericValue(pb, "padding", ctx.config.remBase, ctx.config.pxThreshold),
        ctx
      );
      const plExpr = await resolveBoundCssRef(
        bv.paddingLeft,
        formatNumericValue(pl, "padding", ctx.config.remBase, ctx.config.pxThreshold),
        ctx
      );
      styles.set("padding", combineShorthand(ptExpr, prExpr, pbExpr, plExpr));
    }
  }

  const dimFields: Array<[string, string]> = [
    ["width", "width"],
    ["height", "height"],
    ["minWidth", "min-width"],
    ["maxWidth", "max-width"],
    ["minHeight", "min-height"],
    ["maxHeight", "max-height"],
  ];
  for (const [figmaKey, cssProp] of dimFields) {
    const dimAlias = bv[figmaKey];
    const rawNum = (node as unknown as Record<string, unknown>)[figmaKey];
    if (dimAlias && typeof rawNum === "number") {
      const fb = formatNumericValue(rawNum, cssProp, ctx.config.remBase, ctx.config.pxThreshold);
      styles.set(cssProp, await resolveBoundCssRef(dimAlias, fb, ctx));
    }
  }

  if (options.includeFixedSquareOrMediaDims) {
    const sH = "layoutSizingHorizontal" in node ? node.layoutSizingHorizontal : undefined;
    const sV = "layoutSizingVertical" in node ? node.layoutSizingVertical : undefined;
    const isAbs = styles.get("position") === "absolute";

    if (!isAbs && sH === "FIXED" && sV === "FIXED" && (node.width <= 160 || options.isMediaBlock)) {
      if (!styles.has("width") && node.width <= 300) {
        styles.set("width", formatNumericValue(node.width, "width", ctx.config.remBase, ctx.config.pxThreshold));
      }
      if (!styles.has("height") && node.height <= 300) {
        styles.set("height", formatNumericValue(node.height, "height", ctx.config.remBase, ctx.config.pxThreshold));
      }
    } else if (sV === "FIXED" && sH === "FILL" && node.height > 0 && hasAbsoluteChild) {
      if (!styles.has("min-height")) {
        styles.set("min-height", formatNumericValue(node.height, "height", ctx.config.remBase, ctx.config.pxThreshold));
      }
    }
  }

  if (isDividerNode(node) && "strokes" in node && Array.isArray(node.strokes)) {
    const strokeVal = await extractPaintCss(
      node.strokes,
      bv.strokes as VariableAlias[] | undefined,
      ctx
    );
    if (strokeVal) {
      const w = typeof node.strokeWeight === "number" ? node.strokeWeight : 1;
      const wStr = formatNumericValue(w, "border-width", ctx.config.remBase, ctx.config.pxThreshold);
      const isVerticalInFlex =
        ("layoutSizingVertical" in node && node.layoutSizingVertical === "FILL") ||
        (node.width <= 1 && node.height > 4);
      if (isVerticalInFlex) {
        styles.set("border-left", `${wStr} solid ${strokeVal}`);
        styles.set("align-self", "stretch");
      } else {
        styles.set("border-top", `${wStr} solid ${strokeVal}`);
        styles.set("width", "100%");
      }
    }
    return styles;
  }

  // N'émet pas `background-color: #ffffff` inutile sur un pur conteneur d'image/vidéo couvrante
  if (node.type !== "TEXT" && "fills" in node && !options.isMediaBlock) {
    const bgVal = await extractPaintCss(
      node.fills,
      bv.fills as VariableAlias[] | undefined,
      ctx
    );
    if (bgVal) {
      styles.set("background-color", bgVal);
    }
  }

  if (node.type !== "TEXT" && "strokes" in node && Array.isArray(node.strokes) && node.strokes.length > 0) {
    const strokeVal = await extractPaintCss(
      node.strokes,
      bv.strokes as VariableAlias[] | undefined,
      ctx
    );
    if (strokeVal) {
      const weight =
        "strokeWeight" in node && typeof node.strokeWeight === "number"
          ? node.strokeWeight
          : 1;
      const wStr = formatNumericValue(
        weight,
        "border-width",
        ctx.config.remBase,
        ctx.config.pxThreshold
      );

      const hasBottomOnly =
        "strokeBottomWeight" in node &&
        "strokeTopWeight" in node &&
        typeof node.strokeBottomWeight === "number" &&
        typeof node.strokeTopWeight === "number" &&
        node.strokeBottomWeight > 0 &&
        node.strokeTopWeight === 0 &&
        (node as FrameNode).strokeLeftWeight === 0 &&
        (node as FrameNode).strokeRightWeight === 0;

      if (hasBottomOnly) {
        const bwStr = formatNumericValue(
          (node as FrameNode).strokeBottomWeight,
          "border-width",
          ctx.config.remBase,
          ctx.config.pxThreshold
        );
        styles.set("border-bottom", `${bwStr} solid ${strokeVal}`);
      } else if (weight > 0) {
        styles.set("border", `${wStr} solid ${strokeVal}`);
      }
    }
  }

  if ("cornerRadius" in node) {
    if (typeof node.cornerRadius === "number" && node.cornerRadius > 0) {
      const rAlias = firstAlias(bv.topLeftRadius) || firstAlias(bv.bottomLeftRadius);
      const fbRad = formatNumericValue(
        node.cornerRadius,
        "border-radius",
        ctx.config.remBase,
        ctx.config.pxThreshold
      );
      const rExpr = await resolveBoundCssRef(rAlias, fbRad, ctx, false);
      styles.set("border-radius", rExpr);
    } else if (node.cornerRadius === figma.mixed && "topLeftRadius" in node) {
      const tl = await resolveBoundCssRef(
        bv.topLeftRadius,
        formatNumericValue(node.topLeftRadius, "radius", ctx.config.remBase, ctx.config.pxThreshold),
        ctx,
        false
      );
      const tr = await resolveBoundCssRef(
        bv.topRightRadius,
        formatNumericValue(node.topRightRadius, "radius", ctx.config.remBase, ctx.config.pxThreshold),
        ctx,
        false
      );
      const br = await resolveBoundCssRef(
        bv.bottomRightRadius,
        formatNumericValue(node.bottomRightRadius, "radius", ctx.config.remBase, ctx.config.pxThreshold),
        ctx,
        false
      );
      const bl = await resolveBoundCssRef(
        bv.bottomLeftRadius,
        formatNumericValue(node.bottomLeftRadius, "radius", ctx.config.remBase, ctx.config.pxThreshold),
        ctx,
        false
      );
      styles.set("border-radius", combineShorthand(tl, tr, br, bl));
    }
  }

  if (
    options.isMediaBlock ||
    ("clipsContent" in node &&
      node.clipsContent &&
      (hasAbsoluteChild || styles.has("border-radius")))
  ) {
    if (styles.has("border-radius") || hasAbsoluteChild || options.isMediaBlock) {
      styles.set("overflow", "hidden");
    }
  }

  if ("effects" in node && Array.isArray(node.effects)) {
    const shadows: string[] = [];
    for (const eff of node.effects) {
      if (eff.visible === false) continue;
      if (eff.type === "DROP_SHADOW" || eff.type === "INNER_SHADOW") {
        const x = formatNumericValue(eff.offset.x, "shadow", ctx.config.remBase, ctx.config.pxThreshold);
        const y = formatNumericValue(eff.offset.y, "shadow", ctx.config.remBase, ctx.config.pxThreshold);
        const blur = formatNumericValue(eff.radius, "shadow", ctx.config.remBase, ctx.config.pxThreshold);
        const spread = eff.spread
          ? ` ${formatNumericValue(eff.spread, "shadow", ctx.config.remBase, ctx.config.pxThreshold)}`
          : "";
        const col = formatFigmaColor(eff.color);
        const inset = eff.type === "INNER_SHADOW" ? "inset " : "";
        shadows.push(`${inset}${x} ${y} ${blur}${spread} ${col}`);
      }
    }
    if (shadows.length > 0) {
      styles.set("box-shadow", shadows.join(", "));
    }
  }

  if ("opacity" in node && typeof node.opacity === "number" && node.opacity < 1) {
    styles.set("opacity", String(roundClean(node.opacity, 3)));
  }

  return styles;
}

async function extractTextNodeStyles(
  textNode: TextNode,
  ctx: ExportContext
): Promise<{ extendPlaceholder: string | null; styles: StyleMap }> {
  const styles: StyleMap = new Map();
  let extendPlaceholder: string | null = null;
  let styleTitle = "";

  // Supporte à la fois un `textStyleId` uniforme ET un texte mixte (ex: "Antarctique" Regular + "authentique" Italic !)
  let effectiveStyleId: string | null = null;
  if (typeof textNode.textStyleId === "string" && textNode.textStyleId) {
    effectiveStyleId = textNode.textStyleId;
  } else if (textNode.textStyleId === figma.mixed) {
    try {
      const segs = textNode.getStyledTextSegments(["textStyleId"]);
      const firstWithStyle = segs.find((s) => s.textStyleId);
      if (firstWithStyle) effectiveStyleId = firstWithStyle.textStyleId;
    } catch {
      // Ignore
    }
  }

  if (effectiveStyleId) {
    const st = await figma.getStyleByIdAsync(effectiveStyleId);
    if (st && st.type === "TEXT") {
      styleTitle = st.name;
      extendPlaceholder = textStyleToPlaceholder(st.name, ctx.tyCfg);
    }
  }

  const bv = (textNode.boundVariables || {}) as Record<
    string,
    VariableAlias | VariableAlias[] | undefined
  >;

  const fontName = textNode.fontName !== figma.mixed ? textNode.fontName : null;
  const fontStyleStr = fontName ? fontName.style : "";

  if (!extendPlaceholder) {
    // Même sans TextStyle lié, utilise `bv.fontSize` (qui est un tableau sur les TEXT dans Figma !)
    if (typeof textNode.fontSize === "number") {
      const fbFs = formatNumericValue(
        textNode.fontSize,
        "font-size",
        ctx.config.remBase,
        ctx.config.pxThreshold
      );
      styles.set("font-size", await resolveBoundCssRef(bv.fontSize, fbFs, ctx, false));
    }
    if (textNode.lineHeight !== figma.mixed) {
      if (textNode.lineHeight.unit === "PIXELS") {
        const fbLh = formatNumericValue(
          textNode.lineHeight.value,
          "line-height",
          ctx.config.remBase,
          ctx.config.pxThreshold
        );
        styles.set("line-height", await resolveBoundCssRef(bv.lineHeight, fbLh, ctx, false));
      } else if (textNode.lineHeight.unit === "PERCENT") {
        styles.set("line-height", String(roundClean(textNode.lineHeight.value / 100, 3)));
      }
    }
  }

  if (ctx.tyCfg.collapseFontVariants || !extendPlaceholder) {
    const weight = inferFontWeight(fontStyleStr, styleTitle);
    if (weight !== 400) {
      styles.set("font-weight", String(weight));
    }
    if (inferIsItalic(fontStyleStr, styleTitle)) {
      styles.set("font-style", "italic");
    }
    if (textNode.textCase !== figma.mixed) {
      if (textNode.textCase === "UPPER" || /uppercase/i.test(styleTitle)) {
        styles.set("text-transform", "uppercase");
      } else if (textNode.textCase === "LOWER") {
        styles.set("text-transform", "lowercase");
      }
    }
  }

  if (textNode.textDecoration !== figma.mixed) {
    if (textNode.textDecoration === "UNDERLINE") {
      styles.set("text-decoration", "underline");
    } else if (textNode.textDecoration === "STRIKETHROUGH") {
      styles.set("text-decoration", "line-through");
    }
  }

  const colorVal = await extractPaintCss(
    textNode.fills,
    bv.fills as VariableAlias[] | undefined,
    ctx,
    true
  );
  if (colorVal) {
    styles.set("color", colorVal);
  }

  return { extendPlaceholder, styles };
}

// ============================================================================
// DÉTECTION ATOME VS MOLÉCULE, MÉDIAS, BOUCLES RÉPÉTÉES & INCLUDE() PROPRES
// ============================================================================

interface FigmaDefProp {
  rawKey: string;
  cleanName: string;
  propId: string;
  type: ComponentPropertyType | "MEDIA" | "ARRAY_MEDIA";
  defaultValue: string | boolean;
  resolvedDefaultHint?: string;
}

interface SdcIncludeSpec {
  sdcId: string;
  props: Array<{ key: string; valueExpr: string }>;
}

interface DomTreeNode {
  bemElement: string;
  kind:
    | "container"
    | "media"
    | "media-loop"
    | "divider"
    | "text-prop"
    | "text-static"
    | "sdc-include"
    | "icon-slot";
  mediaType?: "image" | "video";
  mediaPropId?: string;
  loopArrayPropId?: string;
  loopItemBem?: string;
  visiblePropId?: string;
  textPropId?: string;
  staticTranslatableText?: string;
  swapPropId?: string;
  sdcInclude?: SdcIncludeSpec;
  extendPlaceholder?: string | null;
  styles?: StyleMap;
  children: DomTreeNode[];
}

function isPrototypeArtifactNode(node: SceneNode, collapseClones: boolean): boolean {
  const n = node.name.trim();
  if (collapseClones && /[-_\s](copy|clone|duplicate|hover)$/i.test(n)) {
    return true;
  }
  if (/^cursor[-_/\s]/i.test(n) || n.toLowerCase() === "cursor") {
    return true;
  }
  return false;
}

async function detectIsCompoundMolecule(
  root: SceneNode,
  collapseClones: boolean
): Promise<boolean> {
  let textCount = 0;
  let hasMediaOrLine = false;
  let hasSubComponentInstance = false;

  async function inspect(node: SceneNode, isRoot: boolean) {
    if (!isRoot && isPrototypeArtifactNode(node, collapseClones)) return;

    if (!isRoot && node.type === "INSTANCE") {
      const main = await node.getMainComponentAsync();
      const setParent = main && main.parent && main.parent.type === "COMPONENT_SET" ? main.parent : null;
      const compName = setParent ? setParent.name : main ? main.name : node.name;
      if (/^cursor/i.test(compName)) return;
      const isSimpleIcon =
        !setParent &&
        (/icon|icône|icone|picto|arrow|flèche|fleche/i.test(compName) ||
          (node.width <= 28 && node.height <= 28));
      if (!isSimpleIcon) {
        hasSubComponentInstance = true;
      }
      return;
    }

    if (isDividerNode(node) || hasMediaFill(node)) {
      hasMediaOrLine = true;
    }
    if (node.type === "TEXT") {
      textCount++;
      return;
    }

    if ("children" in node) {
      for (const c of node.children) {
        await inspect(c, false);
      }
    }
  }

  await inspect(root, true);
  return hasMediaOrLine || hasSubComponentInstance || textCount > 2;
}

/**
 * Inspecte l'intérieur d'une INSTANCE enfant pour savoir quelles propriétés `TEXT`
 * sont réellement attachées à un calque VISIBLE dans cette variante d'instance !
 * Élimine 100 % des props masquées comme `subtext: 'Rappel immédiat'` ou `label` sur un bouton `icon-only` !
 */
function collectVisibleCharacterRefsInInstance(instNode: InstanceNode): Set<string> {
  const visibleCharRefs = new Set<string>();
  function walk(n: SceneNode) {
    if (!n.visible) return;
    if (n.type === "TEXT" && n.componentPropertyReferences && n.componentPropertyReferences.characters) {
      visibleCharRefs.add(n.componentPropertyReferences.characters);
    }
    if ("children" in n) {
      for (const c of n.children) walk(c);
    }
  }
  for (const ch of instNode.children) {
    walk(ch);
  }
  return visibleCharRefs;
}

async function buildSdcIncludeFromInstance(
  instNode: InstanceNode,
  ctx: ExportContext
): Promise<SdcIncludeSpec | null> {
  const mainComp = await instNode.getMainComponentAsync();
  const parentSet =
    mainComp && mainComp.parent && mainComp.parent.type === "COMPONENT_SET"
      ? mainComp.parent
      : null;

  const rawCompName = parentSet
    ? parentSet.name
    : mainComp
    ? mainComp.name
    : instNode.name;

  if (/^cursor/i.test(rawCompName.trim())) {
    return null;
  }

  const isSimpleIcon =
    !parentSet &&
    (/^(icône|icone|icon|picto)\s*[/\-:]/i.test(rawCompName.trim()) ||
      (instNode.width <= 24 && instNode.height <= 24 && !instNode.componentProperties));
  if (isSimpleIcon) {
    return null;
  }

  const childSlug = slugify(rawCompName.split("/").pop() || rawCompName);
  const sdcId = `${ctx.config.themeName || "theme"}:${childSlug}`;

  const childDefaults = new Map<string, string | boolean>();
  if (parentSet) {
    for (const [rk, def] of Object.entries(parentSet.componentPropertyDefinitions)) {
      childDefaults.set(rk, def.defaultValue);
    }
  } else if (mainComp && mainComp.componentPropertyDefinitions) {
    for (const [rk, def] of Object.entries(mainComp.componentPropertyDefinitions)) {
      childDefaults.set(rk, def.defaultValue);
    }
  }

  const visibleCharRefs = collectVisibleCharacterRefsInInstance(instNode);

  const passedProps: Array<{ key: string; valueExpr: string }> = [];
  if (instNode.componentProperties) {
    for (const [rawKey, propObj] of Object.entries(instNode.componentProperties)) {
      const cleanName = cleanPropKey(rawKey);
      const cls = classifyProperty(cleanName, propObj.type, ctx.cCfg);

      if (cls === "ignored" || cls === "state" || cls === "responsive") continue;
      if (propObj.type === "INSTANCE_SWAP") continue;

      const propKey = mapPropId(cleanName, ctx.cCfg);
      const defVal = childDefaults.get(rawKey);

      if (propObj.type === "VARIANT") {
        const valSlug = slugify(String(propObj.value));
        const defSlug = defVal !== undefined ? slugify(String(defVal)) : "";
        if (valSlug && valSlug !== defSlug) {
          passedProps.push({ key: propKey, valueExpr: yamlOrTwigSingleQuote(valSlug) });
        }
      } else if (propObj.type === "BOOLEAN") {
        const bVal = Boolean(propObj.value);
        if (defVal !== undefined && Boolean(defVal) === bVal) continue;
        passedProps.push({ key: propKey, valueExpr: bVal ? "true" : "false" });
      } else if (propObj.type === "TEXT") {
        // Ne passe une prop TEXT à `include()` QUE si le calque texte correspondant est réellement visible dans l'instance !
        if (visibleCharRefs.size > 0 && !visibleCharRefs.has(rawKey)) {
          continue;
        }
        if (visibleCharRefs.size === 0) {
          // Cas où l'instance est en mode `icon-only` (aucun calque TEXT visible)
          continue;
        }
        const sVal = sanitizeFigmaText(String(propObj.value || ""));
        if (!sVal) continue;
        passedProps.push({ key: propKey, valueExpr: yamlOrTwigSingleQuote(sVal) });
      }
    }
  }

  return { sdcId, props: passedProps };
}

function yamlOrTwigSingleQuote(str: string): string {
  const clean = sanitizeFigmaText(str).replace(/'/g, "\'");
  return `'${clean}'`;
}

function isStaticUiLabelNode(node: TextNode, depth: number, hasBoundCharProp: boolean): boolean {
  if (hasBoundCharProp) return false;
  const layerSlug = slugify(node.name);
  const txt = sanitizeFigmaText(node.characters);
  if (!txt || txt.length > 30) return false;
  if (/\d|[€$£%]|\|/.test(txt)) return false;
  if (depth >= 2 && (layerSlug === "label" || layerSlug === "caption")) {
    return true;
  }
  return false;
}

async function buildMoleculeDomAndStyles(
  variantRoot: ComponentNode | FrameNode | InstanceNode,
  rawKeyToPropId: Map<string, string>,
  figmaProps: FigmaDefProp[],
  ctx: ExportContext
): Promise<{
  rootStyles: StyleMap;
  domChildren: DomTreeNode[];
  elementStyleMap: Map<string, { extendPlaceholder: string | null; styles: StyleMap }>;
}> {
  const rootMediaKind = getMediaFillKind(variantRoot);
  const rootStyles = await extractBoxAndVisualStyles(variantRoot, ctx, {
    includeFixedSquareOrMediaDims: true,
  });
  const elementStyleMap = new Map<
    string,
    { extendPlaceholder: string | null; styles: StyleMap }
  >();
  const usedBemElements = new Map<string, number>();

  function allocateBemName(preferredRaw: string, parentHint?: string): string {
    let base = slugify(preferredRaw) || "item";
    if (usedBemElements.has(base) && parentHint && slugify(parentHint) !== base) {
      const withParent = `${slugify(parentHint)}-${base}`;
      if (!usedBemElements.has(withParent)) {
        base = withParent;
      }
    }
    const count = usedBemElements.get(base) || 0;
    usedBemElements.set(base, count + 1);
    return count === 0 ? base : `${base}-${count + 1}`;
  }

  function ensureAutoProp(
    preferredName: string,
    title: string,
    sampleVal: string,
    type: ComponentPropertyType | "MEDIA" | "ARRAY_MEDIA" = "TEXT",
    hint?: string
  ): string {
    let propId = mapPropId(preferredName, ctx.cCfg);
    let idx = 2;
    while (
      figmaProps.some(
        (p) => p.propId === propId && p.rawKey.startsWith("__auto_") && p.type !== type
      ) ||
      figmaProps.some(
        (p) =>
          p.propId === propId &&
          p.rawKey.startsWith("__auto_") &&
          type === "TEXT" &&
          String(p.defaultValue) !== sampleVal
      )
    ) {
      propId = `${mapPropId(preferredName, ctx.cCfg)}_${idx++}`;
    }
    if (!figmaProps.some((p) => p.propId === propId)) {
      figmaProps.push({
        rawKey: `__auto_${propId}`,
        cleanName: title,
        propId,
        type,
        defaultValue: sampleVal,
        resolvedDefaultHint: hint,
      });
    }
    return propId;
  }

  async function visitChild(
    node: SceneNode,
    depth: number,
    parentName?: string
  ): Promise<DomTreeNode | null> {
    if (isPrototypeArtifactNode(node, ctx.cCfg.collapseAnimationClones)) {
      return null;
    }

    const refs = ("componentPropertyReferences" in node && node.componentPropertyReferences) || {};
    const visiblePropId = refs.visible ? rawKeyToPropId.get(refs.visible) : undefined;

    if (!node.visible && !visiblePropId) {
      return null;
    }

    // 1. INSTANCE
    if (node.type === "INSTANCE") {
      const main = await node.getMainComponentAsync();
      const rawMainName = main ? main.name : node.name;
      if (/^cursor/i.test(rawMainName.trim())) {
        return null;
      }

      const includeSpec = await buildSdcIncludeFromInstance(node, ctx);
      if (includeSpec) {
        const bem = allocateBemName(node.name, parentName);
        return {
          bemElement: bem,
          kind: "sdc-include",
          visiblePropId,
          sdcInclude: includeSpec,
          children: [],
        };
      }

      const swapPropId = refs.mainComponent ? rawKeyToPropId.get(refs.mainComponent) : undefined;
      const bem = allocateBemName(node.name || "icon", parentName);
      return {
        bemElement: bem,
        kind: "icon-slot",
        visiblePropId,
        swapPropId,
        children: [],
      };
    }

    // 2. LINE ou VECTOR séparateur (`divider`)
    if (isDividerNode(node)) {
      const bem = allocateBemName(node.name || "divider", parentName);
      const lineStyles = await extractBoxAndVisualStyles(node, ctx);
      if (lineStyles.size > 0) {
        elementStyleMap.set(bem, { extendPlaceholder: null, styles: lineStyles });
      }
      return {
        bemElement: bem,
        kind: "divider",
        visiblePropId,
        styles: lineStyles,
        children: [],
      };
    }

    // 3. TEXT
    if (node.type === "TEXT") {
      const boundTextPropId = refs.characters ? rawKeyToPropId.get(refs.characters) : undefined;
      const isStrike =
        node.textDecoration !== figma.mixed && node.textDecoration === "STRIKETHROUGH";
      const cleanChars = sanitizeFigmaText(node.characters);

      let rawBemCandidate = node.name;
      if (isStrike && slugify(rawBemCandidate) === "price") {
        rawBemCandidate = "price-old";
      }
      const bem = allocateBemName(rawBemCandidate, parentName);
      const tExt = await extractTextNodeStyles(node, ctx);
      if (tExt.extendPlaceholder || tExt.styles.size > 0) {
        elementStyleMap.set(bem, tExt);
      }

      if (isStaticUiLabelNode(node, depth, Boolean(boundTextPropId))) {
        return {
          bemElement: bem,
          kind: "text-static",
          visiblePropId,
          staticTranslatableText: cleanChars,
          extendPlaceholder: tExt.extendPlaceholder,
          styles: tExt.styles,
          children: [],
        };
      }

      let finalPropId = boundTextPropId;
      if (!finalPropId) {
        let candidatePropName = bem;
        if (visiblePropId && /^show_/.test(visiblePropId) && slugify(node.name) === "price") {
          candidatePropName = visiblePropId.replace(/^show_/, "");
        } else if (slugify(node.name) === "label" && parentName) {
          candidatePropName = `${parentName}_label`;
        }
        finalPropId = ensureAutoProp(
          candidatePropName,
          titleCase(candidatePropName),
          cleanChars,
          "TEXT"
        );
      }

      return {
        bemElement: bem,
        kind: "text-prop",
        visiblePropId,
        textPropId: finalPropId,
        extendPlaceholder: tExt.extendPlaceholder,
        styles: tExt.styles,
        children: [],
      };
    }

    // 4. Bloc Média pur (RECTANGLE/FRAME avec fill IMAGE/VIDEO ou FRAME `media`/`image` ne contenant que background/overlay)
    const pureMediaKind = findNestedPureMediaKind(node);
    if (pureMediaKind) {
      const bem = allocateBemName(node.name || "media", parentName);
      const mStyles = await extractBoxAndVisualStyles(node, ctx, {
        includeFixedSquareOrMediaDims: true,
        isMediaBlock: true,
      });
      // Style par défaut propre pour l'image/vidéo interne couvrante
      elementStyleMap.set(bem, { extendPlaceholder: null, styles: mStyles });

      const propBaseName =
        slugify(node.name) === "thumbnail" ? "thumbnail" : pureMediaKind === "video" ? "video" : "image";
      const dimHint = `Dimensions maquette : ${Math.round(node.width)}x${Math.round(node.height)}px`;
      const mediaPropId = ensureAutoProp(
        propBaseName,
        titleCase(propBaseName),
        "",
        "MEDIA",
        dimHint
      );

      return {
        bemElement: bem,
        kind: "media",
        mediaType: pureMediaKind,
        mediaPropId,
        visiblePropId,
        styles: mStyles,
        children: [],
      };
    }

    if (
      node.type === "RECTANGLE" ||
      node.type === "VECTOR" ||
      node.type === "STAR" ||
      node.type === "POLYGON" ||
      node.type === "ELLIPSE" ||
      node.type === "GROUP"
    ) {
      return null;
    }

    // 5. Conteneur FRAME (avec détection de listes médias répétées ET de rangées d'icônes/étoiles vectorielles !)
    if ("children" in node) {
      const visShapes = node.children.filter(
        (c) => c.visible && (c.type === "STAR" || c.type === "VECTOR" || c.type === "BOOLEAN_OPERATION")
      );
      if (
        visShapes.length >= 2 &&
        visShapes.length === node.children.filter((c) => c.visible).length &&
        visShapes.every((c) => slugify(c.name) === slugify(visShapes[0].name))
      ) {
        const shapeGroupName =
          slugify(node.name) === "row" || slugify(node.name) === "stack"
            ? `${slugify(visShapes[0].name)}s`
            : node.name;
        const bem = allocateBemName(shapeGroupName, parentName);
        const containerStyles = await extractBoxAndVisualStyles(node, ctx);
        const firstShapeBv = ("boundVariables" in visShapes[0] && visShapes[0].boundVariables
          ? visShapes[0].boundVariables
          : {}) as Record<string, VariableAlias[] | undefined>;
        if ("fills" in visShapes[0]) {
          const shapeColor = await extractPaintCss(visShapes[0].fills, firstShapeBv.fills, ctx);
          if (shapeColor) containerStyles.set("color", shapeColor);
        }
        if (containerStyles.size > 0) {
          elementStyleMap.set(bem, { extendPlaceholder: null, styles: containerStyles });
        }
        return {
          bemElement: bem,
          kind: "icon-slot",
          visiblePropId,
          styles: containerStyles,
          children: [],
        };
      }
      const visChildren = node.children.filter(
        (c) =>
          (c.visible || ("componentPropertyReferences" in c && c.componentPropertyReferences?.visible)) &&
          !/^shape$/i.test(c.name.trim())
      );
      if (visChildren.length === 0) {
        return null;
      }

      // Détecte une liste de N >= 2 items médias répétés portant le même nom (ex: `thumbnails > media x 5`) !
      const allSameMediaItems =
        visChildren.length >= 2 &&
        visChildren.every(
          (c) =>
            slugify(c.name) === slugify(visChildren[0].name) &&
            findNestedPureMediaKind(c) !== null
        );

      if (allSameMediaItems) {
        const containerBem = allocateBemName(node.name || "items", parentName);
        const containerStyles = await extractBoxAndVisualStyles(node, ctx);
        if (containerStyles.size > 0) {
          elementStyleMap.set(containerBem, {
            extendPlaceholder: null,
            styles: containerStyles,
          });
        }

        const firstItem = visChildren[0];
        const singularHint = node.name.replace(/s$/i, "") || firstItem.name || "item";
        const itemBem = allocateBemName(singularHint);
        const itemStyles = await extractBoxAndVisualStyles(firstItem, ctx, {
          includeFixedSquareOrMediaDims: true,
          isMediaBlock: true,
        });
        elementStyleMap.set(itemBem, { extendPlaceholder: null, styles: itemStyles });

        const dimHint = `Liste de médias (${Math.round(firstItem.width)}x${Math.round(firstItem.height)}px dans Figma)`;
        const arrayPropId = ensureAutoProp(
          node.name,
          titleCase(node.name),
          "",
          "ARRAY_MEDIA",
          dimHint
        );

        ctx.notes.push(
          `Liste répétée "${node.name}" (${visChildren.length} items) factorisée en boucle Twig \`for item in ${arrayPropId}\`.`
        );

        return {
          bemElement: containerBem,
          kind: "media-loop",
          loopArrayPropId: arrayPropId,
          loopItemBem: itemBem,
          visiblePropId,
          styles: containerStyles,
          children: [],
        };
      }

      const childNodes: DomTreeNode[] = [];
      for (const ch of node.children) {
        const built = await visitChild(ch, depth + 1, node.name);
        if (built) childNodes.push(built);
      }

      if (childNodes.length === 0) return null;

      const boxStyles = await extractBoxAndVisualStyles(node, ctx, {
        includeFixedSquareOrMediaDims: true,
      });

      const hasVisualImpact =
        boxStyles.has("padding") ||
        boxStyles.has("background-color") ||
        boxStyles.has("border") ||
        boxStyles.has("border-radius") ||
        boxStyles.has("position") ||
        boxStyles.has("min-height");

      if (childNodes.length === 1 && !hasVisualImpact && !visiblePropId) {
        return childNodes[0];
      }

      const bem = allocateBemName(node.name || "group", parentName);
      if (boxStyles.size > 0) {
        elementStyleMap.set(bem, { extendPlaceholder: null, styles: boxStyles });
      }

      return {
        bemElement: bem,
        kind: "container",
        visiblePropId,
        styles: boxStyles,
        children: childNodes,
      };
    }

    return null;
  }

  const domChildren: DomTreeNode[] = [];
  // Si la racine elle-même porte un fill IMAGE/VIDEO sans calque média dédié
  if (rootMediaKind) {
    const mediaPropId = ensureAutoProp(
      "image",
      "Image",
      "",
      "MEDIA",
      `Dimensions maquette : ${Math.round(variantRoot.width)}x${Math.round(variantRoot.height)}px`
    );
    const bgBem = allocateBemName("media");
    const bgStyles: StyleMap = new Map([
      ["position", "absolute"],
      ["inset", "0"],
      ["overflow", "hidden"],
    ]);
    elementStyleMap.set(bgBem, { extendPlaceholder: null, styles: bgStyles });
    rootStyles.set("position", "relative");
    domChildren.push({
      bemElement: bgBem,
      kind: "media",
      mediaType: rootMediaKind,
      mediaPropId,
      styles: bgStyles,
      children: [],
    });
  }

  if ("children" in variantRoot) {
    for (const topChild of variantRoot.children) {
      const built = await visitChild(topChild, 1, undefined);
      if (built) domChildren.push(built);
    }
  }

  return { rootStyles, domChildren, elementStyleMap };
}

// ============================================================================
// EXTRACTION ATOME (Button, Tag, Badge...)
// ============================================================================

interface BoundAtomItem {
  bemElement: string;
  kind: "text" | "instance";
  textPropId?: string;
  visiblePropId?: string;
  swapPropId?: string;
  staticFallbackText?: string;
}

function findAtomDirectTexts(root: SceneNode, collapseClones: boolean): TextNode[] {
  const found: TextNode[] = [];
  function walk(n: SceneNode, isRoot: boolean) {
    if (!isRoot && isPrototypeArtifactNode(n, collapseClones)) return;
    if (!isRoot && n.type === "INSTANCE") return;
    if (n.type === "TEXT") {
      found.push(n);
      return;
    }
    if ("children" in n) {
      for (const c of n.children) walk(c, false);
    }
  }
  walk(root, true);
  return found;
}

function getEffectiveVisibleRef(node: SceneNode, stopAt: BaseNode): string | undefined {
  let curr: BaseNode | null = node;
  while (curr && curr.id !== stopAt.id) {
    if ("componentPropertyReferences" in curr && curr.componentPropertyReferences) {
      const visRef = curr.componentPropertyReferences.visible;
      if (visRef) return visRef;
    }
    curr = curr.parent;
  }
  return undefined;
}

function extractAtomBoundElements(
  baseVariant: ComponentNode | FrameNode | InstanceNode,
  rawKeyToPropId: Map<string, string>,
  collapseClones: boolean,
  notes: string[]
): BoundAtomItem[] {
  const items: BoundAtomItem[] = [];
  let cloneSkipped = false;

  function walk(node: SceneNode) {
    if (collapseClones && /[-_\s](copy|clone|duplicate|hover)$/i.test(node.name.trim())) {
      cloneSkipped = true;
      return;
    }
    if (/^cursor/i.test(node.name.trim())) return;

    const refs = ("componentPropertyReferences" in node && node.componentPropertyReferences) || {};
    const visRaw = getEffectiveVisibleRef(node, baseVariant);
    const visiblePropId = visRaw ? rawKeyToPropId.get(visRaw) : undefined;

    if (node.type === "TEXT") {
      const charRaw = refs.characters;
      const textPropId = charRaw ? rawKeyToPropId.get(charRaw) : undefined;
      items.push({
        bemElement: slugify(node.name) || "text",
        kind: "text",
        textPropId,
        visiblePropId,
        staticFallbackText: sanitizeFigmaText(node.characters),
      });
      return;
    }

    if (node.type === "INSTANCE") {
      const swapRaw = refs.mainComponent;
      const swapPropId = swapRaw ? rawKeyToPropId.get(swapRaw) : undefined;
      if (node.visible || visiblePropId || swapPropId) {
        items.push({
          bemElement: slugify(node.name) || "icon",
          kind: "instance",
          visiblePropId,
          swapPropId,
        });
      }
      return;
    }

    if ("children" in node) {
      for (const child of node.children) walk(child);
    }
  }

  if ("children" in baseVariant) {
    for (const topChild of baseVariant.children) walk(topChild);
  }

  if (cloneSkipped) {
    notes.push("Doublons d'animation Figma (`*-copy`) ignorés.");
  }

  const usedBem = new Map<string, number>();
  for (const it of items) {
    const count = usedBem.get(it.bemElement) || 0;
    usedBem.set(it.bemElement, count + 1);
    if (count > 0) it.bemElement = `${it.bemElement}-${count + 1}`;
  }

  return items;
}

async function extractVariantSnapshot(
  variantNode: ComponentNode | FrameNode | InstanceNode,
  isMolecule: boolean,
  ctx: ExportContext
): Promise<{
  rootExtend: string | null;
  rootStyles: StyleMap;
  childBlocks: Map<string, { extendPlaceholder: string | null; styles: StyleMap }>;
}> {
  const rootStyles = await extractBoxAndVisualStyles(variantNode, ctx, {
    includeFixedSquareOrMediaDims: true,
  });
  let rootExtend: string | null = null;
  const childBlocks = new Map<
    string,
    { extendPlaceholder: string | null; styles: StyleMap }
  >();

  if (isMolecule) {
    return { rootExtend: null, rootStyles, childBlocks };
  }

  const textNodes = findAtomDirectTexts(
    variantNode,
    ctx.cCfg.collapseAnimationClones
  );

  if (textNodes.length > 0) {
    const primaryText = textNodes[0];
    const pExt = await extractTextNodeStyles(primaryText, ctx);
    rootExtend = pExt.extendPlaceholder;
    for (const [k, v] of pExt.styles.entries()) {
      rootStyles.set(k, v);
    }

    for (let i = 1; i < textNodes.length; i++) {
      const secNode = textNodes[i];
      const secSlug = slugify(secNode.name) || `text-${i + 1}`;
      const secExt = await extractTextNodeStyles(secNode, ctx);

      const uniqueExtend =
        secExt.extendPlaceholder && secExt.extendPlaceholder !== rootExtend
          ? secExt.extendPlaceholder
          : null;
      const uniqueStyles: StyleMap = new Map();
      for (const [k, v] of secExt.styles.entries()) {
        if (rootStyles.get(k) !== v) {
          uniqueStyles.set(k, v);
        }
      }

      if (uniqueExtend || uniqueStyles.size > 0) {
        childBlocks.set(secSlug, {
          extendPlaceholder: uniqueExtend,
          styles: uniqueStyles,
        });
      }
    }
  }

  return { rootExtend, rootStyles, childBlocks };
}

function detectForcedDarkModeOnVariant(
  node: SceneNode,
  ctx: ExportContext
): boolean {
  if (!("resolvedVariableModes" in node) || !node.resolvedVariableModes) return false;
  const darkRe = new RegExp(ctx.tCfg.darkModeMatch, "i");
  for (const [colId, modeId] of Object.entries(node.resolvedVariableModes)) {
    const col = ctx.registry.collectionsById.get(colId);
    if (!col) continue;
    const m = col.modes.find((mo) => mo.modeId === modeId);
    if (m && darkRe.test(m.name)) {
      return true;
    }
  }
  return false;
}

function computeCleanCssDiff(
  baseExtend: string | null,
  cascadeActiveMap: StyleMap,
  targetExtend: string | null,
  targetMap: StyleMap,
  detectRemovedVisuals: boolean,
  baseVisualMapForRemovals?: StyleMap
): { extendDiff: string | null; propDiffs: StyleMap } {
  const propDiffs: StyleMap = new Map();
  const extendDiff = targetExtend && targetExtend !== baseExtend ? targetExtend : null;

  for (const [k, v] of targetMap.entries()) {
    const activeVal = cascadeActiveMap.get(k);
    if (activeVal === v) continue;

    if ((k === "border" || k === "border-bottom") && activeVal) {
      const prevMatch = activeVal.match(/^(\S+\s+solid)\s+(.+)$/);
      const nextMatch = v.match(/^(\S+\s+solid)\s+(.+)$/);
      if (prevMatch && nextMatch && prevMatch[1] === nextMatch[1]) {
        const colorProp = k === "border" ? "border-color" : "border-bottom-color";
        propDiffs.set(colorProp, nextMatch[2]);
        continue;
      }
    }

    propDiffs.set(k, v);
  }

  if (detectRemovedVisuals && baseVisualMapForRemovals) {
    for (const [bk] of baseVisualMapForRemovals.entries()) {
      if (!targetMap.has(bk)) {
        if (bk === "background-color" && cascadeActiveMap.get("background-color") !== "transparent") {
          propDiffs.set("background-color", "transparent");
        } else if (bk === "border" && cascadeActiveMap.get("border") !== "0") {
          propDiffs.set("border", "0");
        } else if (bk === "padding" && cascadeActiveMap.get("padding") !== "0") {
          propDiffs.set("padding", "0");
        } else if (bk === "border-radius" && cascadeActiveMap.get("border-radius") !== "0") {
          propDiffs.set("border-radius", "0");
        } else if (bk === "gap" && cascadeActiveMap.get("gap") !== "0") {
          propDiffs.set("gap", "0");
        } else if (
          bk === "flex-direction" &&
          baseVisualMapForRemovals.get("flex-direction") === "column"
        ) {
          propDiffs.set("flex-direction", "row");
        }
      }
    }
  }

  return { extendDiff, propDiffs };
}

function mapStateNameToSelector(stateVal: string): string | null {
  const s = slugify(stateVal);
  if (s === "hover" || s === "survol") return "&:hover";
  if (s === "focus" || s === "focused" || s === "focus-visible") return "&:focus-visible";
  if (s === "pressed" || s === "active") return "&:active";
  if (s === "disabled" || s === "desactive" || s === "inactive") return "&:disabled";
  return null;
}

interface ParsedVariant {
  node: ComponentNode;
  props: Record<string, string>;
}

function parseVariantProps(variant: ComponentNode): Record<string, string> {
  const out: Record<string, string> = {};
  if (variant.variantProperties) {
    for (const [k, v] of Object.entries(variant.variantProperties)) {
      out[cleanPropKey(k).toLowerCase()] = v;
    }
  }
  return out;
}

export async function generateComponentSdc(
  selected: SceneNode,
  options: ComponentGenerateOptions,
  config: SdcConfig
): Promise<ComponentExportResult> {
  const { registry } = await buildRegistry();
  const tCfg = getNormalizedTokensConfig(config);
  const tyCfg = getNormalizedTypographyConfig(config);
  const cCfg = getNormalizedComponentConfig(config);
  cCfg.collapseAnimationClones = options.collapseAnimationClones;

  const notes: string[] = [];
  const ctx: ExportContext = { config, tCfg, tyCfg, cCfg, registry, notes };
  markExportedCollections(ctx);

  const { target, referenceVariant, autoPromotedToSet } =
    await resolveExportTargetNode(selected);

  if (autoPromotedToSet) {
    notes.push(`Remonté vers ComponentSet "${target.name}".`);
  }

  const slug = slugify(options.componentSlug) || "component";
  const label = options.componentLabel.trim() || titleCase(slug);
  const category = slugify(options.category) || config.defaultCategory || "foundations";
  const compDir = `${(config.componentsDir || "components").replace(/\/+$/, "")}/${category}/${slug}`;
  const preludeImport = computeRelativeScssImport(
    compDir,
    config.scssPrelude || "assets/scss/sdc"
  );

  // ==========================================================================
  // CAS 1 : COMPONENT_SET
  // ==========================================================================
  if (target.type === "COMPONENT_SET") {
    const allVariants = target.children.filter(
      (c): c is ComponentNode => c.type === "COMPONENT"
    );
    const parsedVariants: ParsedVariant[] = allVariants.map((node) => ({
      node,
      props: parseVariantProps(node),
    }));

    const variantAxes: Array<{
      rawName: string;
      cleanName: string;
      propSlug: string;
      defaultValue: string;
      options: string[];
      classification: "ignored" | "state" | "responsive" | "variant";
    }> = [];

    const figmaNonVariantProps: FigmaDefProp[] = [];
    const rawKeyToPropId = new Map<string, string>();

    for (const [rawKey, def] of Object.entries(target.componentPropertyDefinitions)) {
      const cleanName = cleanPropKey(rawKey);
      const cls = classifyProperty(cleanName, def.type, cCfg);
      if (def.type === "VARIANT") {
        variantAxes.push({
          rawName: rawKey,
          cleanName,
          propSlug: mapPropId(cleanName, cCfg),
          defaultValue: String(def.defaultValue),
          options: def.variantOptions || [],
          classification: cls === "prop" ? "variant" : cls,
        });
      } else if (cls !== "ignored") {
        const propId = mapPropId(cleanName, cCfg);
        rawKeyToPropId.set(rawKey, propId);

        let resolvedDefaultHint: string | undefined;
        if (def.type === "INSTANCE_SWAP" && typeof def.defaultValue === "string") {
          const swappedNode = await figma.getNodeByIdAsync(def.defaultValue);
          if (swappedNode) {
            resolvedDefaultHint = swappedNode.name;
          }
        }

        figmaNonVariantProps.push({
          rawKey,
          cleanName,
          propId,
          type: def.type,
          defaultValue:
            typeof def.defaultValue === "string"
              ? sanitizeFigmaText(def.defaultValue)
              : def.defaultValue,
          resolvedDefaultHint,
        });
      }
    }

    // Reclassifie intelligemment un axe nommé "État"/"State" s'il contient de vrais modificateurs métier
    // (ex: Ouvert/Fermé sur un accordéon, Sélectionné/Défaut, Mis en avant/Défaut) plutôt que de simples :hover/:disabled ou slides prototypes !
    for (const axis of variantAxes) {
      if (axis.classification === "state") {
        const hasBusinessModifierState = axis.options.some((opt) => {
          const s = slugify(opt);
          if (/^(default|defaut|normal|rest|initial)$/.test(s)) return false;
          if (mapStateNameToSelector(opt) !== null) return false;
          if (/^(slide|step|frame|transition)[-0-9]*$/i.test(s)) return false;
          return true;
        });
        if (hasBusinessModifierState) {
          axis.classification = "variant";
        }
      }
    }

    const defaultVarProps = parseVariantProps(target.defaultVariant);
    const refVarProps = referenceVariant ? parseVariantProps(referenceVariant) : {};

    const pinnedValues: Record<string, string> = {};
    for (const axis of variantAxes) {
      const key = axis.cleanName.toLowerCase();
      if (axis.classification === "ignored") {
        if (/brand|theme|marque/i.test(key) && tCfg.defaultScope) {
          const match = axis.options.find(
            (o) => slugify(o) === slugify(tCfg.defaultScope)
          );
          pinnedValues[key] = match || refVarProps[key] || defaultVarProps[key] || axis.options[0];
        } else if (/mode/i.test(key)) {
          const lightRe = new RegExp(tCfg.lightModeMatch, "i");
          const match = axis.options.find((o) => lightRe.test(o));
          pinnedValues[key] = match || defaultVarProps[key] || axis.options[0];
        } else {
          pinnedValues[key] = refVarProps[key] || defaultVarProps[key] || axis.options[0];
        }
      } else if (axis.classification === "state") {
        const match = axis.options.find((o) => /default|defaut|normal|rest|initial/i.test(slugify(o)));
        pinnedValues[key] = match || axis.defaultValue || axis.options[0];
      } else if (axis.classification === "responsive") {
        const match = axis.options.find(
          (o) => slugify(o) === slugify(cCfg.responsiveProp.baseValue)
        );
        pinnedValues[key] = match || axis.defaultValue || axis.options[0];
      } else {
        // Pour un axe d'état métier (ex: Fermé/Ouvert, Défaut/Sélectionné), privilégie l'état neutre/fermé comme base CSS
        const neutralStateMatch = axis.options.find((o) =>
          /^(default|defaut|ferme|closed|collapsed|normal|unselected)$/i.test(slugify(o))
        );
        pinnedValues[key] =
          neutralStateMatch || refVarProps[key] || defaultVarProps[key] || axis.defaultValue || axis.options[0];
      }
    }

    function findBestMatchingVariant(
      desiredProps: Record<string, string>,
      strictKeys: string[] = []
    ): ComponentNode | null {
      let best: ComponentNode | null = null;
      let bestScore = -1;

      for (const pv of parsedVariants) {
        let strictOk = true;
        for (const sk of strictKeys) {
          if (
            pv.props[sk] === undefined ||
            slugify(pv.props[sk]) !== slugify(desiredProps[sk] || "")
          ) {
            strictOk = false;
            break;
          }
        }
        if (!strictOk) continue;

        let score = 0;
        for (const [dk, dv] of Object.entries(desiredProps)) {
          if (pv.props[dk] !== undefined && slugify(pv.props[dk]) === slugify(dv)) {
            score += 2;
          }
        }
        if (score > bestScore) {
          bestScore = score;
          best = pv.node;
        }
      }
      return best;
    }

    const baseVariant =
      findBestMatchingVariant(pinnedValues) ||
      referenceVariant ||
      target.defaultVariant;

    const isMolecule = await detectIsCompoundMolecule(
      baseVariant,
      options.collapseAnimationClones
    );

    let moleculeDomChildren: DomTreeNode[] = [];
    let atomBoundElements: BoundAtomItem[] = [];
    let baseSnap: {
      rootExtend: string | null;
      rootStyles: StyleMap;
      childBlocks: Map<string, { extendPlaceholder: string | null; styles: StyleMap }>;
    };

    if (isMolecule) {
      // Si le composant est un accordéon/dépliant (variante "Ouvert"/"Open"/"Expanded"),
      // on extrait le DOM complet et les styles des sous-éléments depuis la variante ouverte,
      // tout en gardant les styles racines de `baseVariant` (ex: Fermé) !
      let domSourceVariant = baseVariant;
      for (const axis of variantAxes) {
        if (axis.classification !== "variant") continue;
        const openOpt = axis.options.find((o) =>
          /^(ouvert|open|expanded|active)$/i.test(slugify(o))
        );
        if (openOpt) {
          const aKey = axis.cleanName.toLowerCase();
          const openQuery = Object.assign({}, pinnedValues, { [aKey]: openOpt });
          const foundOpen = findBestMatchingVariant(openQuery, [aKey]);
          if (foundOpen && foundOpen.id !== baseVariant.id) {
            domSourceVariant = foundOpen;
            notes.push(
              `Structure DOM extraite depuis la variante "${axis.cleanName}=${openOpt}" pour inclure le contenu déplié.`
            );
            break;
          }
        }
      }

      const molBuilt = await buildMoleculeDomAndStyles(
        domSourceVariant,
        rawKeyToPropId,
        figmaNonVariantProps,
        ctx
      );
      const baseRootOnly =
        domSourceVariant.id === baseVariant.id
          ? molBuilt.rootStyles
          : await extractBoxAndVisualStyles(baseVariant, ctx, {
              includeFixedSquareOrMediaDims: true,
            });
      moleculeDomChildren = molBuilt.domChildren;
      baseSnap = {
        rootExtend: null,
        rootStyles: baseRootOnly,
        childBlocks: molBuilt.elementStyleMap,
      };
    } else {
      atomBoundElements = extractAtomBoundElements(
        baseVariant,
        rawKeyToPropId,
        options.collapseAnimationClones,
        notes
      );
      for (const el of atomBoundElements) {
        if (el.kind === "text" && !el.textPropId) {
          const fallbackPropId = mapPropId(el.bemElement || "text", cCfg);
          el.textPropId = fallbackPropId;
          if (!figmaNonVariantProps.some((p) => p.propId === fallbackPropId)) {
            figmaNonVariantProps.push({
              rawKey: fallbackPropId,
              cleanName: titleCase(el.bemElement),
              propId: fallbackPropId,
              type: "TEXT",
              defaultValue: el.staticFallbackText || "",
            });
          }
        }
      }
      baseSnap = await extractVariantSnapshot(baseVariant, false, ctx);
    }

    const baseForcesDark = detectForcedDarkModeOnVariant(baseVariant, ctx);
    if (baseForcesDark) {
      notes.push(
        `Mode Figma Dark actif sur cette variante (pense à [data-mode="dark"]).`
      );
    }

    const stateAxis = variantAxes.find((a) => a.classification === "state");
    const responsiveAxis = variantAxes.find((a) => a.classification === "responsive");
    const exposedVariantAxes = variantAxes.filter((a) => a.classification === "variant");

    const baseStateBlocks: Array<{ selector: string; styles: StyleMap }> = [];
    const baseStatesBySelector = new Map<string, StyleMap>();

    if (stateAxis) {
      const stKey = stateAxis.cleanName.toLowerCase();
      const strictKeysForBaseState = isMolecule
        ? [stKey, ...exposedVariantAxes.map((a) => a.cleanName.toLowerCase())]
        : [stKey];

      for (const stOpt of stateAxis.options) {
        if (slugify(stOpt) === slugify(pinnedValues[stKey])) continue;
        const pseudo = mapStateNameToSelector(stOpt);
        if (!pseudo) continue;

        const query = Object.assign({}, pinnedValues, { [stKey]: stOpt });
        const stVariant = findBestMatchingVariant(query, strictKeysForBaseState);
        if (!stVariant) continue;

        const stSnap = await extractVariantSnapshot(stVariant, isMolecule, ctx);
        const diff = computeCleanCssDiff(
          baseSnap.rootExtend,
          baseSnap.rootStyles,
          stSnap.rootExtend,
          stSnap.rootStyles,
          false
        );
        if (diff.propDiffs.size > 0) {
          baseStateBlocks.push({ selector: pseudo, styles: diff.propDiffs });
          baseStatesBySelector.set(pseudo, diff.propDiffs);
        }
      }
    }

    let mobileDiffStyles: { extendDiff: string | null; propDiffs: StyleMap } | null = null;
    if (responsiveAxis) {
      const rKey = responsiveAxis.cleanName.toLowerCase();
      const mobOpt = responsiveAxis.options.find(
        (o) => slugify(o) === slugify(cCfg.responsiveProp.mobileValue)
      );
      if (mobOpt) {
        const strictKeysForMob = [
          rKey,
          ...exposedVariantAxes.map((a) => a.cleanName.toLowerCase()),
        ];
        const query = Object.assign({}, pinnedValues, { [rKey]: mobOpt });
        const mobVariant = findBestMatchingVariant(query, strictKeysForMob);
        if (mobVariant) {
          const mobSnap = await extractVariantSnapshot(mobVariant, isMolecule, ctx);
          const diff = computeCleanCssDiff(
            baseSnap.rootExtend,
            baseSnap.rootStyles,
            mobSnap.rootExtend,
            mobSnap.rootStyles,
            false
          );
          if (diff.extendDiff || diff.propDiffs.size > 0) {
            mobileDiffStyles = diff;
          }
        }
      }
    }

    const optionSlugCounts = new Map<string, number>();
    for (const ax of exposedVariantAxes) {
      for (const opt of ax.options) {
        const s = slugify(opt);
        optionSlugCounts.set(s, (optionSlugCounts.get(s) || 0) + 1);
      }
    }

    const modifierBlocks: Array<{
      axisPropSlug: string;
      optionRaw: string;
      optionSlug: string;
      modifierName: string;
      forcesDarkNote: boolean;
      extendDiff: string | null;
      propDiffs: StyleMap;
      stateBlocks: Array<{ selector: string; styles: StyleMap }>;
    }> = [];

    const exportedVariantAxes: Array<{
      propSlug: string;
      cleanName: string;
      defaultSlug: string;
      options: Array<{ raw: string; slug: string; modifierName: string }>;
    }> = [];

    for (const axis of exposedVariantAxes) {
      const aKey = axis.cleanName.toLowerCase();
      const baseOptRaw = pinnedValues[aKey];
      const baseOptSlug = slugify(baseOptRaw);
      const axisOptionsMeta: Array<{ raw: string; slug: string; modifierName: string }> = [];

      for (const opt of axis.options) {
        const optSlug = slugify(opt);
        const needsAxisPrefix =
          (optionSlugCounts.get(optSlug) || 0) > 1 ||
          /^(true|false|yes|no|on|off|none)$/i.test(optSlug);
        const modName = needsAxisPrefix
          ? `${slugify(axis.cleanName)}-${optSlug}`
          : optSlug;

        axisOptionsMeta.push({ raw: opt, slug: optSlug, modifierName: modName });

        if (optSlug === baseOptSlug) continue;

        const strict = [aKey];
        if (stateAxis) strict.push(stateAxis.cleanName.toLowerCase());
        const query = Object.assign({}, pinnedValues, { [aKey]: opt });
        const optVariant = findBestMatchingVariant(query, strict);
        if (!optVariant) continue;

        const optSnap = await extractVariantSnapshot(optVariant, isMolecule, ctx);
        const optForcesDark =
          detectForcedDarkModeOnVariant(optVariant, ctx) !== baseForcesDark &&
          detectForcedDarkModeOnVariant(optVariant, ctx);

        const diff = computeCleanCssDiff(
          baseSnap.rootExtend,
          baseSnap.rootStyles,
          optSnap.rootExtend,
          optSnap.rootStyles,
          true,
          baseSnap.rootStyles
        );

        const modEffectiveDefault: StyleMap = new Map(baseSnap.rootStyles);
        for (const [dk, dv] of diff.propDiffs.entries()) {
          modEffectiveDefault.set(dk, dv);
        }

        const modStateBlocks: Array<{ selector: string; styles: StyleMap }> = [];
        if (stateAxis) {
          const stKey = stateAxis.cleanName.toLowerCase();
          for (const stOpt of stateAxis.options) {
            if (slugify(stOpt) === slugify(pinnedValues[stKey])) continue;
            const pseudo = mapStateNameToSelector(stOpt);
            if (!pseudo) continue;

            const stQuery = Object.assign({}, query, { [stKey]: stOpt });
            const stVar = findBestMatchingVariant(stQuery, [aKey, stKey]);
            if (!stVar) continue;

            const inheritedCascadeOnState: StyleMap = new Map(modEffectiveDefault);
            const basePseudoDiffs = baseStatesBySelector.get(pseudo);
            if (basePseudoDiffs) {
              for (const [pk, pv] of basePseudoDiffs.entries()) {
                if (!diff.propDiffs.has(pk)) {
                  inheritedCascadeOnState.set(pk, pv);
                }
              }
            }

            const stSnap = await extractVariantSnapshot(stVar, isMolecule, ctx);
            const stDiff = computeCleanCssDiff(
              optSnap.rootExtend,
              inheritedCascadeOnState,
              stSnap.rootExtend,
              stSnap.rootStyles,
              false
            );
            if (stDiff.propDiffs.size > 0) {
              modStateBlocks.push({ selector: pseudo, styles: stDiff.propDiffs });
            }
          }
        }

        if (
          diff.extendDiff ||
          diff.propDiffs.size > 0 ||
          modStateBlocks.length > 0 ||
          optForcesDark
        ) {
          modifierBlocks.push({
            axisPropSlug: axis.propSlug,
            optionRaw: opt,
            optionSlug: optSlug,
            modifierName: modName,
            forcesDarkNote: optForcesDark,
            extendDiff: diff.extendDiff,
            propDiffs: diff.propDiffs,
            stateBlocks: modStateBlocks,
          });
        }
      }

      exportedVariantAxes.push({
        propSlug: axis.propSlug,
        cleanName: axis.cleanName,
        defaultSlug: baseOptSlug,
        options: axisOptionsMeta,
      });
    }

    const hasMediaImgRule = isMolecule && hasAnyMediaInDom(moleculeDomChildren);

    const ymlContent = buildComponentYml({
      label,
      category,
      description: target.description || "",
      variantAxes: exportedVariantAxes,
      figmaProps: figmaNonVariantProps,
    });

    const twigContent = isMolecule
      ? buildMoleculeTwig({
          slug,
          variantAxes: exportedVariantAxes,
          domChildren: moleculeDomChildren,
        })
      : buildAtomTwig({
          slug,
          variantAxes: exportedVariantAxes,
          boundElements: atomBoundElements,
        });

    const scssContent = buildComponentScss({
      slug,
      preludeImport,
      baseForcesDark,
      baseExtend: baseSnap.rootExtend,
      baseStyles: baseSnap.rootStyles,
      childBlocks: baseSnap.childBlocks,
      hasMediaImgRule,
      domChildrenForMedia: moleculeDomChildren,
      baseStateBlocks,
      mobileMediaQuery: cCfg.responsiveProp.mediaQuery,
      mobileDiffStyles,
      modifierBlocks,
    });

    const audit = await auditComponentForDa({
      target,
      baseVariant,
      config,
      tCfg,
      cCfg,
      registry,
    });

    return {
      componentSlug: slug,
      category,
      notes,
      audit,
      files: {
        yml: {
          label: `${slug}.component.yml`,
          relativePath: `${compDir}/${slug}.component.yml`,
          content: ymlContent,
        },
        twig: {
          label: `${slug}.twig`,
          relativePath: `${compDir}/${slug}.twig`,
          content: twigContent,
        },
        scss: {
          label: `${slug}.scss`,
          relativePath: `${compDir}/${slug}.scss`,
          content: scssContent,
        },
      },
    };
  }

  // ==========================================================================
  // CAS 2 : COMPOSANT SIMPLE OU FRAME AUTONOME
  // ==========================================================================
  const rawKeyToPropId = new Map<string, string>();
  const figmaProps: FigmaDefProp[] = [];

  if (target.type === "COMPONENT") {
    for (const [rawKey, def] of Object.entries(target.componentPropertyDefinitions || {})) {
      const cleanName = cleanPropKey(rawKey);
      const cls = classifyProperty(cleanName, def.type, cCfg);
      if (cls === "ignored") continue;
      const propId = mapPropId(cleanName, cCfg);
      rawKeyToPropId.set(rawKey, propId);
      figmaProps.push({
        rawKey,
        cleanName,
        propId,
        type: def.type,
        defaultValue:
          typeof def.defaultValue === "string"
            ? sanitizeFigmaText(def.defaultValue)
            : def.defaultValue,
      });
    }
  }

  const isMolecule = await detectIsCompoundMolecule(
    target,
    options.collapseAnimationClones
  );

  if (isMolecule) {
    const molBuilt = await buildMoleculeDomAndStyles(
      target,
      rawKeyToPropId,
      figmaProps,
      ctx
    );
    const molAudit = await auditComponentForDa({
      target,
      baseVariant: target,
      config,
      tCfg,
      cCfg,
      registry,
    });

    return {
      componentSlug: slug,
      category,
      notes,
      audit: molAudit,
      files: {
        yml: {
          label: `${slug}.component.yml`,
          relativePath: `${compDir}/${slug}.component.yml`,
          content: buildComponentYml({
            label,
            category,
            description: "description" in target ? target.description || "" : "",
            variantAxes: [],
            figmaProps,
          }),
        },
        twig: {
          label: `${slug}.twig`,
          relativePath: `${compDir}/${slug}.twig`,
          content: buildMoleculeTwig({
            slug,
            variantAxes: [],
            domChildren: molBuilt.domChildren,
          }),
        },
        scss: {
          label: `${slug}.scss`,
          relativePath: `${compDir}/${slug}.scss`,
          content: buildComponentScss({
            slug,
            preludeImport,
            baseForcesDark: detectForcedDarkModeOnVariant(target, ctx),
            baseExtend: null,
            baseStyles: molBuilt.rootStyles,
            childBlocks: molBuilt.elementStyleMap,
            hasMediaImgRule: hasAnyMediaInDom(molBuilt.domChildren),
            domChildrenForMedia: molBuilt.domChildren,
            baseStateBlocks: [],
            mobileMediaQuery: cCfg.responsiveProp.mediaQuery,
            mobileDiffStyles: null,
            modifierBlocks: [],
          }),
        },
      },
    };
  }

  const atomEls = extractAtomBoundElements(
    target,
    rawKeyToPropId,
    options.collapseAnimationClones,
    notes
  );
  for (const el of atomEls) {
    if (el.kind === "text" && !el.textPropId) {
      const fallbackPropId = mapPropId(el.bemElement || "text", cCfg);
      el.textPropId = fallbackPropId;
      if (!figmaProps.some((p) => p.propId === fallbackPropId)) {
        figmaProps.push({
          rawKey: fallbackPropId,
          cleanName: titleCase(el.bemElement),
          propId: fallbackPropId,
          type: "TEXT",
          defaultValue: el.staticFallbackText || "",
        });
      }
    }
  }
  const singleSnap = await extractVariantSnapshot(target, false, ctx);

  const atomAudit = await auditComponentForDa({
    target,
    baseVariant: target,
    config,
    tCfg,
    cCfg,
    registry,
  });

  return {
    componentSlug: slug,
    category,
    notes,
    audit: atomAudit,
    files: {
      yml: {
        label: `${slug}.component.yml`,
        relativePath: `${compDir}/${slug}.component.yml`,
        content: buildComponentYml({
          label,
          category,
          description: "description" in target ? target.description || "" : "",
          variantAxes: [],
          figmaProps,
        }),
      },
      twig: {
        label: `${slug}.twig`,
        relativePath: `${compDir}/${slug}.twig`,
        content: buildAtomTwig({
          slug,
          variantAxes: [],
          boundElements: atomEls,
        }),
      },
      scss: {
        label: `${slug}.scss`,
        relativePath: `${compDir}/${slug}.scss`,
        content: buildComponentScss({
          slug,
          preludeImport,
          baseForcesDark: false,
          baseExtend: singleSnap.rootExtend,
          baseStyles: singleSnap.rootStyles,
          childBlocks: singleSnap.childBlocks,
          hasMediaImgRule: false,
          domChildrenForMedia: [],
          baseStateBlocks: [],
          mobileMediaQuery: cCfg.responsiveProp.mediaQuery,
          mobileDiffStyles: null,
          modifierBlocks: [],
        }),
      },
    },
  };
}

function hasAnyMediaInDom(nodes: DomTreeNode[]): boolean {
  for (const n of nodes) {
    if (n.kind === "media" || n.kind === "media-loop") return true;
    if (hasAnyMediaInDom(n.children)) return true;
  }
  return false;
}

function collectMediaBemSlugs(nodes: DomTreeNode[], out = new Set<string>()): Set<string> {
  for (const n of nodes) {
    if (n.kind === "media") out.add(n.bemElement);
    if (n.kind === "media-loop" && n.loopItemBem) out.add(n.loopItemBem);
    collectMediaBemSlugs(n.children, out);
  }
  return out;
}

// ============================================================================
// TEMPLATES YAML, TWIG & SCSS
// ============================================================================

function yamlQuote(str: string): string {
  const clean = sanitizeFigmaText(str).replace(/'/g, "''");
  return `'${clean}'`;
}

function buildComponentYml(params: {
  label: string;
  category: string;
  description: string;
  variantAxes: Array<{
    propSlug: string;
    cleanName: string;
    defaultSlug: string;
    options: Array<{ raw: string; slug: string; modifierName: string }>;
  }>;
  figmaProps: FigmaDefProp[];
}): string {
  const lines: string[] = [
    `$schema: https://git.drupalcode.org/project/drupal/-/raw/HEAD/core/assets/schemas/v1/metadata.schema.json`,
    `name: ${yamlQuote(params.label)}`,
    `status: stable`,
    `group: ${yamlQuote(titleCase(params.category))}`,
  ];

  if (params.description.trim()) {
    lines.push(`description: ${yamlQuote(params.description)}`);
  }

  lines.push(`props:`);
  lines.push(`  type: object`);
  lines.push(`  properties:`);

  const emitted = new Set<string>();

  for (const ax of params.variantAxes) {
    if (emitted.has(ax.propSlug)) continue;
    emitted.add(ax.propSlug);

    lines.push(`    ${ax.propSlug}:`);
    lines.push(`      type: string`);
    lines.push(`      title: ${yamlQuote(titleCase(ax.cleanName))}`);
    lines.push(`      default: ${yamlQuote(ax.defaultSlug)}`);
    lines.push(`      enum:`);
    for (const opt of ax.options) {
      lines.push(`        - ${yamlQuote(opt.slug)}`);
    }
    lines.push(`      examples:`);
    lines.push(`        - ${yamlQuote(ax.defaultSlug)}`);
  }

  for (const fp of params.figmaProps) {
    if (emitted.has(fp.propId)) continue;
    emitted.add(fp.propId);

    lines.push(`    ${fp.propId}:`);
    if (fp.type === "BOOLEAN") {
      const bVal = Boolean(fp.defaultValue);
      lines.push(`      type: boolean`);
      lines.push(`      title: ${yamlQuote(fp.cleanName)}`);
      lines.push(`      default: ${bVal ? "true" : "false"}`);
    } else if (fp.type === "MEDIA") {
      lines.push(`      type: string`);
      lines.push(`      title: ${yamlQuote(fp.cleanName)}`);
      if (fp.resolvedDefaultHint) {
        lines.push(`      description: ${yamlQuote(fp.resolvedDefaultHint)}`);
      }
    } else if (fp.type === "ARRAY_MEDIA") {
      lines.push(`      type: array`);
      lines.push(`      title: ${yamlQuote(fp.cleanName)}`);
      if (fp.resolvedDefaultHint) {
        lines.push(`      description: ${yamlQuote(fp.resolvedDefaultHint)}`);
      }
      lines.push(`      items:`);
      lines.push(`        type: string`);
    } else if (fp.type === "INSTANCE_SWAP") {
      lines.push(`      type: string`);
      lines.push(`      title: ${yamlQuote(fp.cleanName)}`);
      if (fp.resolvedDefaultHint) {
        lines.push(
          `      description: ${yamlQuote(`Instance par défaut dans Figma : ${fp.resolvedDefaultHint}`)}`
        );
      }
      lines.push(`      default: ''`);
    } else {
      const strVal = sanitizeFigmaText(String(fp.defaultValue || ""));
      lines.push(`      type: string`);
      lines.push(`      title: ${yamlQuote(fp.cleanName)}`);
      lines.push(`      default: ${yamlQuote(strVal)}`);
      if (strVal) {
        lines.push(`      examples:`);
        lines.push(`        - ${yamlQuote(strVal)}`);
      }
    }
  }

  lines.push(``);
  return lines.join("\n");
}

function buildClassesHeaderTwig(
  slug: string,
  variantAxes: Array<{
    propSlug: string;
    cleanName: string;
    defaultSlug: string;
    options: Array<{ raw: string; slug: string; modifierName: string }>;
  }>
): string[] {
  const lines: string[] = [];
  if (variantAxes.length === 0) {
    lines.push(`{% set classes = ['${slug}'] %}`);
  } else {
    lines.push(`{% set classes = [`);
    lines.push(`  '${slug}',`);
    for (const ax of variantAxes) {
      const sampleNonDefault = ax.options.find((o) => o.slug !== ax.defaultSlug);
      const usesPrefix =
        sampleNonDefault &&
        sampleNonDefault.modifierName.startsWith(`${slugify(ax.cleanName)}-`);
      const modPrefix = usesPrefix ? `${slug}--${slugify(ax.cleanName)}-` : `${slug}--`;
      lines.push(
        `  ${ax.propSlug} and ${ax.propSlug} != '${ax.defaultSlug}' ? '${modPrefix}' ~ ${ax.propSlug},`
      );
    }
    lines.push(`] %}`);
  }
  lines.push(``);
  return lines;
}

function buildAtomTwig(params: {
  slug: string;
  variantAxes: Array<{
    propSlug: string;
    cleanName: string;
    defaultSlug: string;
    options: Array<{ raw: string; slug: string; modifierName: string }>;
  }>;
  boundElements: BoundAtomItem[];
}): string {
  const { slug, variantAxes, boundElements } = params;
  const lines = buildClassesHeaderTwig(slug, variantAxes);

  lines.push(`<div{{ attributes.addClass(classes) }}>`);

  for (const el of boundElements) {
    if (el.kind === "text" && el.textPropId) {
      const cond = el.visiblePropId
        ? `${el.visiblePropId} and ${el.textPropId}`
        : el.textPropId;
      lines.push(`  {% if ${cond} %}`);
      lines.push(`    <span class="${slug}__${el.bemElement}">{{ ${el.textPropId} }}</span>`);
      lines.push(`  {% endif %}`);
    } else if (el.kind === "instance") {
      if (el.visiblePropId && el.swapPropId) {
        lines.push(`  {% if ${el.visiblePropId} %}`);
        lines.push(`    <span class="${slug}__${el.bemElement}">{{ ${el.swapPropId} }}</span>`);
        lines.push(`  {% endif %}`);
      } else if (el.visiblePropId) {
        lines.push(`  {% if ${el.visiblePropId} %}`);
        lines.push(`    <span class="${slug}__${el.bemElement}"></span>`);
        lines.push(`  {% endif %}`);
      } else if (el.swapPropId) {
        lines.push(`  {% if ${el.swapPropId} %}`);
        lines.push(`    <span class="${slug}__${el.bemElement}">{{ ${el.swapPropId} }}</span>`);
        lines.push(`  {% endif %}`);
      } else {
        lines.push(`  <span class="${slug}__${el.bemElement}"></span>`);
      }
    }
  }

  lines.push(`</div>`);
  lines.push(``);
  return lines.join("\n");
}

function buildMoleculeTwig(params: {
  slug: string;
  variantAxes: Array<{
    propSlug: string;
    cleanName: string;
    defaultSlug: string;
    options: Array<{ raw: string; slug: string; modifierName: string }>;
  }>;
  domChildren: DomTreeNode[];
}): string {
  const { slug, variantAxes, domChildren } = params;
  const lines = buildClassesHeaderTwig(slug, variantAxes);

  function emitNode(node: DomTreeNode, indent: string) {
    const innerIndent = node.visiblePropId ? `${indent}  ` : indent;
    if (node.visiblePropId) {
      lines.push(`${indent}{% if ${node.visiblePropId} %}`);
    }

    if (node.kind === "text-static" && node.staticTranslatableText) {
      lines.push(
        `${innerIndent}<span class="${slug}__${node.bemElement}">{{ ${yamlOrTwigSingleQuote(
          node.staticTranslatableText
        )}|t }}</span>`
      );
    } else if (node.kind === "text-prop" && node.textPropId) {
      if (!node.visiblePropId) {
        lines.push(`${innerIndent}{% if ${node.textPropId} %}`);
        lines.push(
          `${innerIndent}  <div class="${slug}__${node.bemElement}">{{ ${node.textPropId} }}</div>`
        );
        lines.push(`${innerIndent}{% endif %}`);
      } else {
        lines.push(
          `${innerIndent}<div class="${slug}__${node.bemElement}">{{ ${node.textPropId} }}</div>`
        );
      }
    } else if (node.kind === "sdc-include" && node.sdcInclude) {
      const inc = node.sdcInclude;
      if (inc.props.length === 0) {
        lines.push(`${innerIndent}{{ include('${inc.sdcId}', {}, with_context = false) }}`);
      } else {
        const inlineProps = inc.props.map((p) => `${p.key}: ${p.valueExpr}`).join(", ");
        lines.push(
          `${innerIndent}{{ include('${inc.sdcId}', { ${inlineProps} }, with_context = false) }}`
        );
      }
    } else if (node.kind === "media" && node.mediaPropId) {
      lines.push(`${innerIndent}{% if ${node.mediaPropId} %}`);
      lines.push(`${innerIndent}  <div class="${slug}__${node.bemElement}">`);
      lines.push(`${innerIndent}    {{ ${node.mediaPropId} }}`);
      lines.push(`${innerIndent}  </div>`);
      lines.push(`${innerIndent}{% endif %}`);
    } else if (node.kind === "media-loop" && node.loopArrayPropId && node.loopItemBem) {
      lines.push(`${innerIndent}{% if ${node.loopArrayPropId} %}`);
      lines.push(`${innerIndent}  <div class="${slug}__${node.bemElement}">`);
      lines.push(`${innerIndent}    {% for item in ${node.loopArrayPropId} %}`);
      lines.push(`${innerIndent}      <div class="${slug}__${node.loopItemBem}">`);
      lines.push(`${innerIndent}        {{ item }}`);
      lines.push(`${innerIndent}      </div>`);
      lines.push(`${innerIndent}    {% endfor %}`);
      lines.push(`${innerIndent}  </div>`);
      lines.push(`${innerIndent}{% endif %}`);
    } else if (node.kind === "divider") {
      lines.push(
        `${innerIndent}<span class="${slug}__${node.bemElement}" aria-hidden="true"></span>`
      );
    } else if (node.kind === "icon-slot") {
      if (node.swapPropId) {
        lines.push(
          `${innerIndent}<span class="${slug}__${node.bemElement}">{{ ${node.swapPropId} }}</span>`
        );
      } else {
        lines.push(`${innerIndent}<span class="${slug}__${node.bemElement}"></span>`);
      }
    } else if (node.kind === "container") {
      lines.push(`${innerIndent}<div class="${slug}__${node.bemElement}">`);
      for (const ch of node.children) {
        emitNode(ch, `${innerIndent}  `);
      }
      lines.push(`${innerIndent}</div>`);
    }

    if (node.visiblePropId) {
      lines.push(`${indent}{% endif %}`);
    }
  }

  lines.push(`<div{{ attributes.addClass(classes) }}>`);
  for (const ch of domChildren) {
    emitNode(ch, "  ");
  }
  lines.push(`</div>`);
  lines.push(``);
  return lines.join("\n");
}

function emitCssProps(lines: string[], styles: StyleMap, indent: string) {
  for (const [prop, val] of styles.entries()) {
    lines.push(`${indent}${prop}: ${val};`);
  }
}

function buildComponentScss(params: {
  slug: string;
  preludeImport: string;
  baseForcesDark: boolean;
  baseExtend: string | null;
  baseStyles: StyleMap;
  childBlocks: Map<string, { extendPlaceholder: string | null; styles: StyleMap }>;
  hasMediaImgRule: boolean;
  domChildrenForMedia: DomTreeNode[];
  baseStateBlocks: Array<{ selector: string; styles: StyleMap }>;
  mobileMediaQuery: string;
  mobileDiffStyles: { extendDiff: string | null; propDiffs: StyleMap } | null;
  modifierBlocks: Array<{
    axisPropSlug: string;
    optionRaw: string;
    optionSlug: string;
    modifierName: string;
    forcesDarkNote: boolean;
    extendDiff: string | null;
    propDiffs: StyleMap;
    stateBlocks: Array<{ selector: string; styles: StyleMap }>;
  }>;
}): string {
  const {
    slug,
    preludeImport,
    baseForcesDark,
    baseExtend,
    baseStyles,
    childBlocks,
    domChildrenForMedia,
    baseStateBlocks,
    mobileMediaQuery,
    mobileDiffStyles,
    modifierBlocks,
  } = params;

  const mediaBemSlugs = collectMediaBemSlugs(domChildrenForMedia);

  const lines: string[] = [`@use "${preludeImport}" as *;`, ``];

  if (baseForcesDark) {
    lines.push(`// Note Figma : la variante de base sélectionnée active le mode sombre ([data-mode="dark"])`);
  }
  lines.push(`.${slug} {`);

  if (baseExtend) {
    lines.push(`  @extend ${baseExtend};`);
  }

  emitCssProps(lines, baseStyles, "  ");

  if (mobileDiffStyles) {
    lines.push(``);
    lines.push(`  @media #{${mobileMediaQuery}} {`);
    if (mobileDiffStyles.extendDiff) {
      lines.push(`    @extend ${mobileDiffStyles.extendDiff};`);
    }
    emitCssProps(lines, mobileDiffStyles.propDiffs, "    ");
    lines.push(`  }`);
  }

  for (const sb of baseStateBlocks) {
    lines.push(``);
    lines.push(`  ${sb.selector} {`);
    emitCssProps(lines, sb.styles, "    ");
    lines.push(`  }`);
  }

  for (const [childSlug, childData] of childBlocks.entries()) {
    const isMedia = mediaBemSlugs.has(childSlug);
    if (!childData.extendPlaceholder && childData.styles.size === 0 && !isMedia) {
      continue;
    }
    lines.push(``);
    lines.push(`  &__${childSlug} {`);
    if (childData.extendPlaceholder) {
      lines.push(`    @extend ${childData.extendPlaceholder};`);
    }
    emitCssProps(lines, childData.styles, "    ");
    if (isMedia) {
      lines.push(`    picture,`);
      lines.push(`    img {`);
      lines.push(`      width: 100%;`);
      lines.push(`      height: 100%;`);
      lines.push(`      object-fit: cover;`);
      lines.push(`    }`);
    }
    lines.push(`  }`);
  }

  for (const mod of modifierBlocks) {
    lines.push(``);
    lines.push(`  // ${mod.axisPropSlug}: ${mod.optionRaw}`);
    if (mod.forcesDarkNote) {
      lines.push(`  // Note Figma : cette variante active le mode sombre ([data-mode="dark"])`);
    }
    lines.push(`  &--${mod.modifierName} {`);
    if (mod.extendDiff) {
      lines.push(`    @extend ${mod.extendDiff};`);
    }
    emitCssProps(lines, mod.propDiffs, "    ");

    for (const msb of mod.stateBlocks) {
      lines.push(``);
      lines.push(`    ${msb.selector} {`);
      emitCssProps(lines, msb.styles, "      ");
      lines.push(`    }`);
    }

    lines.push(`  }`);
  }

  lines.push(`}`);
  lines.push(``);
  return lines.join("\n");
}
