import { resolveExportTargetNode } from "./componentExporter";
import { buildRegistry, VariableRegistry } from "./tokensExporter";
import { SdcConfig } from "../shared/types";
import { formatFigmaColor, roundClean, slugify } from "../shared/naming";
import { getNormalizedComponentConfig, getNormalizedTokensConfig } from "../shared/normalizeConfig";

interface DiagNode {
  id: string;
  name: string;
  type: string;
  visible: boolean;
  size: { w: number; h: number; sizingH?: string; sizingV?: string; positioning?: string };
  layout?: {
    mode: string;
    primaryAlign: string;
    counterAlign: string;
    wrap?: string;
    gap: number;
    padding: [number, number, number, number];
    clipsContent?: boolean;
  };
  boundVars?: Record<string, string | string[]>;
  propRefs?: Record<string, string>;
  fills?: Array<{ type: string; color?: string; scaleMode?: string; boundVar?: string }>;
  strokes?: { weight: number | string; bottomOnly?: boolean; paints: Array<{ type: string; color?: string; boundVar?: string }> };
  radius?: number | [number, number, number, number];
  opacity?: number;
  text?: {
    characters: string;
    textStyleName?: string;
    fontFamily?: string;
    fontStyle?: string;
    fontSize?: number | string;
    lineHeight?: unknown;
    textCase?: string;
    textDecoration?: string;
  };
  instance?: {
    mainComponentName: string;
    componentSetName?: string;
    componentProperties?: Record<string, { type: string; value: string | boolean }>;
  };
  children?: DiagNode[];
}

async function resolveVarName(id: string | undefined, registry: VariableRegistry): Promise<string | undefined> {
  if (!id) return undefined;
  let v = registry.variablesById.get(id);
  if (!v) {
    const fetched = await figma.variables.getVariableByIdAsync(id);
    if (fetched) {
      v = fetched;
      registry.variablesById.set(fetched.id, fetched);
    }
  }
  if (!v) return id;
  const col = registry.collectionsById.get(v.variableCollectionId);
  return col ? `${col.name}::${v.name}` : v.name;
}

async function serializeNodeTree(
  node: SceneNode,
  registry: VariableRegistry,
  depth = 0,
  maxDepth = 10
): Promise<DiagNode> {
  const out: DiagNode = {
    id: node.id,
    name: node.name,
    type: node.type,
    visible: node.visible,
    size: {
      w: roundClean(node.width, 1),
      h: roundClean(node.height, 1),
      sizingH: "layoutSizingHorizontal" in node ? String(node.layoutSizingHorizontal) : undefined,
      sizingV: "layoutSizingVertical" in node ? String(node.layoutSizingVertical) : undefined,
      positioning: "layoutPositioning" in node && node.layoutPositioning !== "AUTO" ? String(node.layoutPositioning) : undefined,
    },
  };

  // Auto-layout
  if ("layoutMode" in node && node.layoutMode && node.layoutMode !== "NONE") {
    out.layout = {
      mode: node.layoutMode,
      primaryAlign: node.primaryAxisAlignItems,
      counterAlign: node.counterAxisAlignItems,
      wrap: node.layoutWrap !== "NO_WRAP" ? node.layoutWrap : undefined,
      gap: node.itemSpacing,
      padding: [
        node.paddingTop || 0,
        node.paddingRight || 0,
        node.paddingBottom || 0,
        node.paddingLeft || 0,
      ],
      clipsContent: "clipsContent" in node ? Boolean(node.clipsContent) : undefined,
    };
  }

  // Component property references (`characters`, `visible`, `mainComponent`)
  if ("componentPropertyReferences" in node && node.componentPropertyReferences) {
    const refs = node.componentPropertyReferences as Record<string, string>;
    if (Object.keys(refs).length > 0) {
      out.propRefs = Object.assign({}, refs);
    }
  }

  // Bound variables on node
  if ("boundVariables" in node && node.boundVariables) {
    const bv = node.boundVariables as Record<string, unknown>;
    const resolvedBv: Record<string, string | string[]> = {};
    for (const [k, raw] of Object.entries(bv)) {
      if (Array.isArray(raw)) {
        const arr: string[] = [];
        for (const item of raw) {
          if (item && typeof item === "object" && "id" in item) {
            const vn = await resolveVarName(String((item as { id: string }).id), registry);
            if (vn) arr.push(vn);
          }
        }
        if (arr.length) resolvedBv[k] = arr;
      } else if (raw && typeof raw === "object" && "id" in raw) {
        const vn = await resolveVarName(String((raw as { id: string }).id), registry);
        if (vn) resolvedBv[k] = vn;
      }
    }
    if (Object.keys(resolvedBv).length > 0) {
      out.boundVars = resolvedBv;
    }
  }

  // Fills (including IMAGE fills!)
  if ("fills" in node && Array.isArray(node.fills)) {
    const visibleFills = node.fills.filter((p) => p.visible !== false);
    if (visibleFills.length > 0) {
      const fList: NonNullable<DiagNode["fills"]> = [];
      for (const p of visibleFills) {
        if (p.type === "SOLID") {
          const bVar = p.boundVariables && p.boundVariables.color
            ? await resolveVarName(p.boundVariables.color.id, registry)
            : undefined;
          fList.push({
            type: "SOLID",
            color: formatFigmaColor(p.color, p.opacity),
            boundVar: bVar,
          });
        } else if (p.type === "IMAGE") {
          fList.push({
            type: "IMAGE",
            scaleMode: p.scaleMode,
          });
        } else {
          fList.push({ type: p.type });
        }
      }
      out.fills = fList;
    }
  }

  // Strokes
  if ("strokes" in node && Array.isArray(node.strokes)) {
    const visStrokes = node.strokes.filter((s) => s.visible !== false);
    if (visStrokes.length > 0) {
      const sList: Array<{ type: string; color?: string; boundVar?: string }> = [];
      for (const s of visStrokes) {
        if (s.type === "SOLID") {
          const bVar = s.boundVariables && s.boundVariables.color
            ? await resolveVarName(s.boundVariables.color.id, registry)
            : undefined;
          sList.push({
            type: "SOLID",
            color: formatFigmaColor(s.color, s.opacity),
            boundVar: bVar,
          });
        } else {
          sList.push({ type: s.type });
        }
      }
      const weight = "strokeWeight" in node ? (typeof node.strokeWeight === "number" ? node.strokeWeight : "mixed") : 1;
      const bottomOnly =
        "strokeBottomWeight" in node &&
        "strokeTopWeight" in node &&
        typeof node.strokeBottomWeight === "number" &&
        node.strokeBottomWeight > 0 &&
        (node as FrameNode).strokeTopWeight === 0;
      out.strokes = { weight, bottomOnly: bottomOnly || undefined, paints: sList };
    }
  }

  // Radius
  if ("cornerRadius" in node) {
    if (typeof node.cornerRadius === "number" && node.cornerRadius > 0) {
      out.radius = node.cornerRadius;
    } else if (node.cornerRadius === figma.mixed && "topLeftRadius" in node) {
      out.radius = [
        node.topLeftRadius,
        node.topRightRadius,
        node.bottomRightRadius,
        node.bottomLeftRadius,
      ];
    }
  }

  if ("opacity" in node && typeof node.opacity === "number" && node.opacity < 1) {
    out.opacity = roundClean(node.opacity, 3);
  }

  // TEXT specifics
  if (node.type === "TEXT") {
    let textStyleName: string | undefined;
    if (typeof node.textStyleId === "string" && node.textStyleId) {
      const st = await figma.getStyleByIdAsync(node.textStyleId);
      if (st) textStyleName = st.name;
    }
    const fn = node.fontName !== figma.mixed ? node.fontName : undefined;
    out.text = {
      characters: node.characters,
      textStyleName,
      fontFamily: fn ? fn.family : "mixed",
      fontStyle: fn ? fn.style : "mixed",
      fontSize: node.fontSize !== figma.mixed ? node.fontSize : "mixed",
      lineHeight: node.lineHeight !== figma.mixed ? node.lineHeight : "mixed",
      textCase: node.textCase !== figma.mixed && node.textCase !== "ORIGINAL" ? node.textCase : undefined,
      textDecoration: node.textDecoration !== figma.mixed && node.textDecoration !== "NONE" ? node.textDecoration : undefined,
    };
  }

  // INSTANCE specifics (nested sub-components like Button, Tag, Brand Logo, Icon!)
  if (node.type === "INSTANCE") {
    const mainComp = await node.getMainComponentAsync();
    const parentSet = mainComp && mainComp.parent && mainComp.parent.type === "COMPONENT_SET"
      ? mainComp.parent.name
      : undefined;
    const instProps: Record<string, { type: string; value: string | boolean }> = {};
    if (node.componentProperties) {
      for (const [pk, pv] of Object.entries(node.componentProperties)) {
        instProps[pk] = { type: pv.type, value: pv.value };
      }
    }
    out.instance = {
      mainComponentName: mainComp ? mainComp.name : node.name,
      componentSetName: parentSet,
      componentProperties: Object.keys(instProps).length > 0 ? instProps : undefined,
    };
    // For nested instances (e.g. Button inside Card), we don't need to recurse 6 levels inside Button's internal scroll/label clones unless depth <= 1!
    if (depth >= 1) {
      return out;
    }
  }

  if ("children" in node && depth < maxDepth) {
    const ch: DiagNode[] = [];
    for (const c of node.children) {
      ch.push(await serializeNodeTree(c, registry, depth + 1, maxDepth));
    }
    if (ch.length > 0) out.children = ch;
  }

  return out;
}

export async function generateDiagnosticDump(
  selected: SceneNode,
  config: SdcConfig
): Promise<{ filename: string; json: string }> {
  const { registry } = await buildRegistry();
  const tCfg = getNormalizedTokensConfig(config);
  const cCfg = getNormalizedComponentConfig(config);
  if (selected.type === "SECTION") {
    const setsInSection: ComponentSetNode[] = [];
    function findSets(n: SceneNode) {
      if (n.type === "COMPONENT_SET") {
        setsInSection.push(n);
        return;
      }
      if ("children" in n) {
        for (const c of n.children) findSets(c);
      }
    }
    for (const c of selected.children) findSets(c);

    if (setsInSection.length > 0) {
      const componentsSummary = [];
      for (const cs of setsInSection) {
        const variants = cs.children.filter((c): c is ComponentNode => c.type === "COMPONENT");
        const prefScope = tCfg.defaultScope ? slugify(tCfg.defaultScope) : "";
        const sampleVar =
          variants.find((v) => {
            const n = v.name.toLowerCase();
            return (!prefScope || slugify(n).includes(prefScope)) && /default|defaut|ferme|yes/.test(slugify(n));
          }) ||
          cs.defaultVariant ||
          variants[0];

        componentsSummary.push({
          id: cs.id,
          name: cs.name,
          description: cs.description,
          variantsCount: variants.length,
          componentPropertyDefinitions: cs.componentPropertyDefinitions,
          variantNames: variants.slice(0, 40).map((v) => v.name),
          sampleVariantName: sampleVar ? sampleVar.name : null,
          sampleTree: sampleVar ? await serializeNodeTree(sampleVar, registry, 0, 10) : null,
        });
      }

      const sectionSlug = slugify(selected.name) || "section";
      return {
        filename: `${sectionSlug}.section-dump.json`,
        json: JSON.stringify(
          {
            exportedAt: new Date().toISOString(),
            sectionName: selected.name,
            componentsCount: componentsSummary.length,
            components: componentsSummary,
          },
          null,
          2
        ),
      };
    }
  }

  const { target, referenceVariant, autoPromotedToSet } = await resolveExportTargetNode(selected);

  const cleanTargetName = target.name.split("/").pop()?.trim() || target.name;
  const slug = slugify(cleanTargetName) || "component";

  if (target.type === "COMPONENT_SET") {
    const allVariants = target.children.filter((c): c is ComponentNode => c.type === "COMPONENT");
    const propDefs = target.componentPropertyDefinitions;

    // Pick representative variants to serialize in full:
    // 1. Selected / referenceVariant
    // 2. target.defaultVariant
    // 3. For each non-ignored VARIANT axis option, 1 variant matching default brand/light/default state
    const sampledVariantsMap = new Map<string, { reason: string; node: ComponentNode }>();

    if (referenceVariant) {
      sampledVariantsMap.set(referenceVariant.id, {
        reason: "selected_variant",
        node: referenceVariant,
      });
    }
    if (target.defaultVariant && !sampledVariantsMap.has(target.defaultVariant.id)) {
      sampledVariantsMap.set(target.defaultVariant.id, {
        reason: "default_variant",
        node: target.defaultVariant,
      });
    }

    const baseCompareNode = referenceVariant || target.defaultVariant || allVariants[0];
    const baseProps = baseCompareNode.variantProperties || {};

    for (const [rawKey, def] of Object.entries(propDefs)) {
      if (def.type !== "VARIANT") continue;
      const cleanName = rawKey.replace(/#.*$/, "").trim();
      const isIgnored = cCfg.ignoredProps.some(
        (ig) => slugify(ig) === slugify(cleanName)
      );
      if (isIgnored) continue;

      for (const opt of def.variantOptions || []) {
        // Find variant closest to baseProps but with rawKey = opt (and defaultScope if possible)
        let best: ComponentNode | null = null;
        let bestScore = -1;
        for (const v of allVariants) {
          const vp = v.variantProperties || {};
          if (vp[rawKey] !== opt) continue;
          let score = 0;
          for (const [bk, bv] of Object.entries(baseProps)) {
            if (bk === rawKey) continue;
            if (vp[bk] === bv) score += 2;
          }
          for (const [vk, vv] of Object.entries(vp)) {
            if (/brand|theme/i.test(vk) && tCfg.defaultScope && slugify(vv) === slugify(tCfg.defaultScope)) {
              score += 3;
            }
            if (/state/i.test(vk) && /default|normal/i.test(vv)) {
              score += 2;
            }
          }
          if (score > bestScore) {
            bestScore = score;
            best = v;
          }
        }
        if (best && !sampledVariantsMap.has(best.id) && sampledVariantsMap.size < 16) {
          sampledVariantsMap.set(best.id, {
            reason: `${cleanName}=${opt}`,
            node: best,
          });
        }
      }
    }

    const sampledTrees: Array<{
      reason: string;
      id: string;
      name: string;
      variantProperties: Record<string, string> | null;
      resolvedModes: Record<string, string>;
      tree: DiagNode;
    }> = [];

    for (const { reason, node } of sampledVariantsMap.values()) {
      const resolvedModes: Record<string, string> = {};
      if ("resolvedVariableModes" in node && node.resolvedVariableModes) {
        for (const [colId, modeId] of Object.entries(node.resolvedVariableModes)) {
          const col = registry.collectionsById.get(colId);
          if (col) {
            const m = col.modes.find((mo) => mo.modeId === modeId);
            resolvedModes[col.name] = m ? m.name : modeId;
          }
        }
      }
      sampledTrees.push({
        reason,
        id: node.id,
        name: node.name,
        variantProperties: node.variantProperties,
        resolvedModes,
        tree: await serializeNodeTree(node, registry, 0, 8),
      });
    }

    const payload = {
      exportedAt: new Date().toISOString(),
      selectedNode: { id: selected.id, name: selected.name, type: selected.type },
      autoPromotedToSet,
      componentSet: {
        id: target.id,
        name: target.name,
        description: target.description,
        totalVariantsCount: allVariants.length,
        defaultVariantName: target.defaultVariant ? target.defaultVariant.name : null,
        componentPropertyDefinitions: propDefs,
        allVariantsIndex: allVariants.slice(0, 120).map((v) => ({
          id: v.id,
          name: v.name,
          w: roundClean(v.width, 1),
          h: roundClean(v.height, 1),
          props: v.variantProperties,
        })),
      },
      sampledVariantTrees: sampledTrees,
    };

    return {
      filename: `${slug}.figma-dump.json`,
      json: JSON.stringify(payload, null, 2),
    };
  }

  // Single component / frame / instance
  const singleTree = await serializeNodeTree(target, registry, 0, 8);
  const payload = {
    exportedAt: new Date().toISOString(),
    selectedNode: { id: selected.id, name: selected.name, type: selected.type },
    target: {
      id: target.id,
      name: target.name,
      type: target.type,
      description: "description" in target ? target.description : "",
      componentPropertyDefinitions:
        target.type === "COMPONENT" ? target.componentPropertyDefinitions : undefined,
      tree: singleTree,
    },
  };

  return {
    filename: `${slug}.figma-dump.json`,
    json: JSON.stringify(payload, null, 2),
  };
}
