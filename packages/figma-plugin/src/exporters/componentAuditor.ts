import {
  ComponentAuditItem,
  ComponentPipelineConfig,
  SdcConfig,
  TokensPipelineConfig,
} from "../shared/types";
import { levenshteinDistance, roundClean, slugify } from "../shared/naming";
import { VariableRegistry } from "./tokensExporter";

function cleanPropName(rawKey: string): string {
  return rawKey.replace(/#.*$/, "").trim();
}

function isPrototypeCloneOrArtifact(name: string): boolean {
  const n = name.trim();
  return (
    /[-_\s](copy|clone|duplicate|hover)$/i.test(n) ||
    /^cursor[-_/\s]/i.test(n) ||
    n.toLowerCase() === "cursor"
  );
}

/**
 * Audit "Ready for Dev" générique d'un composant ou ComponentSet Figma.
 * Détecte les oublis de branchement de variables/styles, les propriétés fantômes,
 * les erreurs de nommage, les valeurs décimales accidentelles et les incohérences entre variantes,
 * avec pointeur direct (`nodeId`) vers le calque Figma concerné pour la DA !
 */
export async function auditComponentForDa(params: {
  target: ComponentSetNode | ComponentNode | FrameNode | InstanceNode;
  baseVariant: ComponentNode | FrameNode | InstanceNode;
  config: SdcConfig;
  tCfg: Required<TokensPipelineConfig>;
  cCfg: Required<ComponentPipelineConfig>;
  registry: VariableRegistry;
}): Promise<ComponentAuditItem[]> {
  const { target, baseVariant, tCfg, cCfg, registry } = params;
  const auditRules = cCfg.audit || {};
  const items: ComponentAuditItem[] = [];
  const seenKeys = new Set<string>();

  function pushAudit(item: ComponentAuditItem) {
    const dedupKey = `${item.category}::${item.message}`;
    if (seenKeys.has(dedupKey)) return;
    seenKeys.add(dedupKey);
    items.push(item);
  }

  // Construire la liste des noms de tokens CSS connus (sans `--`) pour repérer les coquilles d'options de variantes (ex: `tertiairy` vs `tertiary`)
  const knownTokenWords = new Set<string>();
  for (const v of registry.variablesById.values()) {
    for (const seg of v.name.split(/[\/-]+/)) {
      const s = slugify(seg);
      if (s.length >= 5) knownTokenWords.add(s);
    }
  }

  // 1. Vérification de la description du composant
  if (
    auditRules.requireDescription !== false &&
    ("description" in target) &&
    (!target.description || !target.description.trim())
  ) {
    pushAudit({
      severity: "info",
      category: "Documentation",
      message: `Aucune description renseignée sur "${target.name}" (utile pour Storybook et les specs dev).`,
      nodeId: target.id,
      nodeLabel: target.name,
    });
  }

  // 2. Audit au niveau du COMPONENT_SET (axes de variantes, props fantômes, cohérence inter-variantes)
  if (target.type === "COMPONENT_SET") {
    const allVariants = target.children.filter(
      (c): c is ComponentNode => c.type === "COMPONENT"
    );
    const propDefs = target.componentPropertyDefinitions || {};

    // Collecte toutes les références de propriétés utilisées dans AU MOINS une variante
    const usedPropRefsCount = new Map<string, number>();
    const variantsUsingCharProp = new Map<string, Set<string>>();

    function scanRefsInVariant(vNode: ComponentNode) {
      function walkRefs(n: SceneNode) {
        if ("componentPropertyReferences" in n && n.componentPropertyReferences) {
          for (const [refType, refKey] of Object.entries(n.componentPropertyReferences)) {
            if (!refKey) continue;
            usedPropRefsCount.set(refKey, (usedPropRefsCount.get(refKey) || 0) + 1);
            if (refType === "characters") {
              if (!variantsUsingCharProp.has(refKey)) {
                variantsUsingCharProp.set(refKey, new Set());
              }
              variantsUsingCharProp.get(refKey)!.add(vNode.id);
            }
          }
        }
        // Ne pas descendre dans les instances enfants pour les refs du parent
        if (n.id !== vNode.id && n.type === "INSTANCE") return;
        if ("children" in n) {
          for (const ch of n.children) walkRefs(ch);
        }
      }
      walkRefs(vNode);
    }

    for (const v of allVariants) {
      scanRefsInVariant(v);
    }

    const stateKeywords = /^(hover|survol|pressed|active|focus|focused|disabled|desactive)$/i;

    for (const [rawKey, def] of Object.entries(propDefs)) {
      const cleanName = cleanPropName(rawKey);

      // 2a. Propriétés laissées avec le nom par défaut Figma ("Property 1", etc.)
      if (/^(property|propriete|propriété)\s*\d*$/i.test(cleanName)) {
        pushAudit({
          severity: "error",
          category: "Nommage propriété",
          message: `La propriété "${cleanName}" a gardé son nom Figma par défaut. Renomme-la explicitement (ex: type, layout, state).`,
          nodeId: target.id,
          nodeLabel: target.name,
        });
      }

      if (def.type === "VARIANT") {
        const opts = def.variantOptions || [];
        const isStateAxis = cCfg.statePropNames.some(
          (st) => slugify(st) === slugify(cleanName)
        );

        for (const opt of opts) {
          // Options par défaut "Variant2", "Variant3"
          if (/^variant\s*\d+$/i.test(opt.trim())) {
            const badVar = allVariants.find(
              (v) => v.variantProperties && v.variantProperties[rawKey] === opt
            );
            pushAudit({
              severity: "error",
              category: "Nommage variante",
              message: `Valeur par défaut "${opt}" non renommée dans la propriété "${cleanName}".`,
              nodeId: badVar ? badVar.id : target.id,
              nodeLabel: badVar ? badVar.name : target.name,
            });
          }

          // Intrus d'état glissé dans un axe non-état (ex: "Pressed" dans "brand" !)
          if (!isStateAxis && stateKeywords.test(opt.trim())) {
            const badVar = allVariants.find(
              (v) => v.variantProperties && v.variantProperties[rawKey] === opt
            );
            pushAudit({
              severity: "error",
              category: "Axe incohérent",
              message: `"${opt}" ressemble à un état interactif mais est rangé dans la propriété "${cleanName}".`,
              nodeId: badVar ? badVar.id : target.id,
              nodeLabel: badVar ? badVar.name : target.name,
            });
          }

          // Coquille orthographique probable par rapport aux tokens du Design System (ex: "tertiairy" vs "tertiary")
          const optSlug = slugify(opt);
          if (optSlug.length >= 5 && !knownTokenWords.has(optSlug)) {
            for (const kw of knownTokenWords) {
              if (levenshteinDistance(optSlug, kw) === 1) {
                pushAudit({
                  severity: "warn",
                  category: "Orthographe variante",
                  message: `Variante "${cleanName}=${opt}" : coquille probable par rapport au token "${kw}".`,
                  nodeId: target.id,
                  nodeLabel: `${cleanName}=${opt}`,
                });
                break;
              }
            }
          }
        }
      } else {
        // 2b. Propriétés BOOLEAN / TEXT / INSTANCE_SWAP jamais reliées à aucun calque !
        const count = usedPropRefsCount.get(rawKey) || 0;
        if (count === 0) {
          pushAudit({
            severity: "warn",
            category: "Propriété non liée",
            message: `La propriété "${cleanName}" (${def.type}) est déclarée sur le composant mais n'est reliée à aucun calque.`,
            nodeId: target.id,
            nodeLabel: target.name,
          });
        } else if (def.type === "TEXT") {
          // 2c. Propriété TEXT liée sur certaines variantes mais oubliée sur la variante sélectionnée !
          const usedSet = variantsUsingCharProp.get(rawKey);
          if (
            usedSet &&
            usedSet.size > 0 &&
            usedSet.size < allVariants.length &&
            "id" in baseVariant &&
            !usedSet.has(baseVariant.id)
          ) {
            pushAudit({
              severity: "warn",
              category: "Liaison partielle",
              message: `La propriété texte "${cleanName}" est liée sur ${usedSet.size}/${allVariants.length} variantes, mais pas sur la variante "${baseVariant.name}".`,
              nodeId: baseVariant.id,
              nodeLabel: baseVariant.name,
            });
          }
        }
      }
    }

    // 2d. Vérifie les conflits de marque/mode sur les sous-composants INSTANCE à travers les variantes de la marque par défaut
    const defScopeSlug = tCfg.defaultScope ? slugify(tCfg.defaultScope) : "";
    const variantsToCheckInstances = allVariants.filter((v) => {
      if (!defScopeSlug || !v.variantProperties) return true;
      for (const [vk, vv] of Object.entries(v.variantProperties)) {
        if (/brand|theme|marque/i.test(vk)) {
          return slugify(vv) === defScopeSlug;
        }
      }
      return true;
    });

    for (const v of variantsToCheckInstances.slice(0, 20)) {
      const parentProps = v.variantProperties || {};
      let parentBrand: string | null = null;
      for (const [pk, pv] of Object.entries(parentProps)) {
        if (/^(brand|theme|marque)$/i.test(pk.trim())) {
          parentBrand = pv;
          break;
        }
      }
      if (!parentBrand) continue;

      function checkChildInstances(n: SceneNode) {
        if (!n.visible || isPrototypeCloneOrArtifact(n.name)) return;
        if (n.type === "INSTANCE" && n.componentProperties) {
          for (const [ik, iv] of Object.entries(n.componentProperties)) {
            if (iv.type === "VARIANT" && /^(brand|theme|marque)$/i.test(cleanPropName(ik))) {
              if (slugify(String(iv.value)) !== slugify(parentBrand!)) {
                pushAudit({
                  severity: "warn",
                  category: "Sous-composant désynchronisé",
                  message: `Dans "${v.name}", l'instance "${n.name}" est restée sur "${cleanPropName(ik)}=${iv.value}" au lieu de "${parentBrand}".`,
                  nodeId: n.id,
                  nodeLabel: `${n.name} (${v.name})`,
                });
              }
            }
          }
          return;
        }
        if ("children" in n) {
          for (const c of n.children) checkChildInstances(c);
        }
      }
      for (const ch of v.children) checkChildInstances(ch);
    }
  }

  // 3. Inspection approfondie de l'arbre de la variante de référence (Styles texte, Couleurs en dur, Spacings, Padding H/V inversés, Dimensions décimales)
  const disallowedFonts = new Set(
    (auditRules.disallowedFontFamilies || ["Inter"]).map((f) => f.toLowerCase())
  );

  async function inspectTreeNodes(node: SceneNode, isRoot: boolean) {
    if (!node.visible && !isRoot) return;
    if (!isRoot && isPrototypeCloneOrArtifact(node.name)) return;

    // Ne descend pas à l'intérieur des instances enfants (leurs problèmes appartiennent à leur propre composant maître)
    if (!isRoot && node.type === "INSTANCE") return;

    const bv = ("boundVariables" in node && node.boundVariables
      ? node.boundVariables
      : {}) as Record<string, VariableAlias | VariableAlias[] | undefined>;

    // 3a. Dimensions ou rayons décimaux accidentels (ex: radius 17.169px ou taille 329.8px suite à un redimensionnement manuel à l'outil Scale)
    if ("cornerRadius" in node && typeof node.cornerRadius === "number" && node.cornerRadius > 0) {
      if (Math.abs(node.cornerRadius - Math.round(node.cornerRadius)) > 0.05) {
        pushAudit({
          severity: "warn",
          category: "Valeur décimale",
          message: `Rayon de bordure non entier (${roundClean(node.cornerRadius, 2)}px) sur "${node.name}" (probablement dû à un redimensionnement Scale).`,
          nodeId: node.id,
          nodeLabel: node.name,
        });
      }
    }

    // 3b. Vérification inversion H-padding / V-padding sur les variables liées !
    const paddingChecks: Array<{ side: string; expectedAxis: "h" | "v"; alias?: VariableAlias }> = [
      {
        side: "paddingLeft",
        expectedAxis: "h",
        alias: bv.paddingLeft as VariableAlias | undefined,
      },
      {
        side: "paddingRight",
        expectedAxis: "h",
        alias: bv.paddingRight as VariableAlias | undefined,
      },
      {
        side: "paddingTop",
        expectedAxis: "v",
        alias: bv.paddingTop as VariableAlias | undefined,
      },
      {
        side: "paddingBottom",
        expectedAxis: "v",
        alias: bv.paddingBottom as VariableAlias | undefined,
      },
    ];

    for (const pc of paddingChecks) {
      if (!pc.alias || !pc.alias.id) continue;
      const v =
        registry.variablesById.get(pc.alias.id) ||
        (await figma.variables.getVariableByIdAsync(pc.alias.id));
      if (!v) continue;
      const vLower = v.name.toLowerCase();
      if (pc.expectedAxis === "h" && /(^|[\/-])(v-padding|vertical-padding)/.test(vLower)) {
        pushAudit({
          severity: "warn",
          category: "Token inversé (H/V)",
          message: `Sur "${node.name}", ${pc.side} (horizontal) est branché sur un token vertical "${v.name}".`,
          nodeId: node.id,
          nodeLabel: node.name,
        });
      } else if (pc.expectedAxis === "v" && /(^|[\/-])(h-padding|horizontal-padding)/.test(vLower)) {
        pushAudit({
          severity: "warn",
          category: "Token inversé (H/V)",
          message: `Sur "${node.name}", ${pc.side} (vertical) est branché sur un token horizontal "${v.name}".`,
          nodeId: node.id,
          nodeLabel: node.name,
        });
      }
    }

    // 3c. Espacements Auto-Layout non liés à un token (`gap` / `padding` en dur)
    if (
      auditRules.requireBoundSpacing !== false &&
      "layoutMode" in node &&
      (node.layoutMode === "HORIZONTAL" || node.layoutMode === "VERTICAL")
    ) {
      if (
        node.itemSpacing > 0 &&
        node.primaryAxisAlignItems !== "SPACE_BETWEEN" &&
        !bv.itemSpacing &&
        node.children.filter((c) => c.visible).length > 1
      ) {
        pushAudit({
          severity: "info",
          category: "Espacement en dur",
          message: `Gap de ${roundClean(node.itemSpacing, 1)}px non lié à une variable sur "${node.name}".`,
          nodeId: node.id,
          nodeLabel: node.name,
        });
      }

      const hasUnboundPad =
        (node.paddingTop > 0 && !bv.paddingTop) ||
        (node.paddingRight > 0 && !bv.paddingRight) ||
        (node.paddingBottom > 0 && !bv.paddingBottom) ||
        (node.paddingLeft > 0 && !bv.paddingLeft);

      if (hasUnboundPad) {
        pushAudit({
          severity: "info",
          category: "Padding en dur",
          message: `Padding (${node.paddingTop}/${node.paddingRight}/${node.paddingBottom}/${node.paddingLeft}px) non lié à une variable sur "${node.name}".`,
          nodeId: node.id,
          nodeLabel: node.name,
        });
      }
    }

    // 3d. Couleurs SOLID non liées à une variable (hors overlays/ombres décoratifs)
    if (
      auditRules.requireBoundColors !== false &&
      "fills" in node &&
      Array.isArray(node.fills) &&
      !/^(overlay|shadow|shape|background|image|thumbnail)$/i.test(node.name.trim())
    ) {
      for (const p of node.fills) {
        if (p.visible === false || p.type !== "SOLID") continue;
        const hasBoundColor =
          Boolean(p.boundVariables && p.boundVariables.color) ||
          Boolean(Array.isArray(bv.fills) && bv.fills.length > 0);
        if (!hasBoundColor) {
          pushAudit({
            severity: "warn",
            category: "Couleur non tokenisée",
            message: `Couleur de remplissage en dur sur "${node.name}" (${node.type}) — devrait pointer vers un token.`,
            nodeId: node.id,
            nodeLabel: node.name,
          });
        }
      }
    }

    // 3e. Contrôles spécifiques aux calques TEXT (Text Style manquant, police wireframe Inter, saut de ligne forcé)
    if (node.type === "TEXT") {
      if (node.fontName !== figma.mixed) {
        if (disallowedFonts.has(node.fontName.family.toLowerCase())) {
          pushAudit({
            severity: "error",
            category: "Police wireframe",
            message: `Le texte "${node.name}" utilise encore la police "${node.fontName.family}" au lieu d'une police du Design System.`,
            nodeId: node.id,
            nodeLabel: node.name,
          });
        }
      }

      if (auditRules.requireTextStyles !== false) {
        if (node.textStyleId === "") {
          pushAudit({
            severity: "warn",
            category: "Text Style manquant",
            message: `Aucun Text Style appliqué sur le calque texte "${node.name}" ("${node.characters.slice(0, 28)}").`,
            nodeId: node.id,
            nodeLabel: node.name,
          });
        } else if (node.textStyleId === figma.mixed) {
          pushAudit({
            severity: "info",
            category: "Style texte mixte",
            message: `Le calque "${node.name}" mélange plusieurs styles (ex: Regular + Italic dans le même bloc).`,
            nodeId: node.id,
            nodeLabel: node.name,
          });
        }
      }

      if (/[\u2028\u2029]/.test(node.characters)) {
        pushAudit({
          severity: "info",
          category: "Césure manuelle",
          message: `Saut de ligne forcé (Shift+Entrée) détecté dans "${node.name}" — préférer la largeur du bloc pour le responsive.`,
          nodeId: node.id,
          nodeLabel: node.name,
        });
      }
    }

    // 3f. Calques laissés avec un nom générique auto-généré ("Frame 12", "Group 4")
    if (/^(frame|group|rectangle)\s+\d+$/i.test(node.name.trim())) {
      pushAudit({
        severity: "warn",
        category: "Nom de calque",
        message: `Calque "${node.name}" non renommé sémantiquement (génère des classes BEM peu lisibles).`,
        nodeId: node.id,
        nodeLabel: node.name,
      });
    }

    if ("children" in node) {
      for (const ch of node.children) {
        await inspectTreeNodes(ch, false);
      }
    }
  }

  await inspectTreeNodes(baseVariant, true);

  // Tri par sévérité : error -> warn -> info
  const rank: Record<ComponentAuditItem["severity"], number> = {
    error: 0,
    warn: 1,
    info: 2,
  };
  items.sort((a, b) => rank[a.severity] - rank[b.severity]);

  return items;
}
