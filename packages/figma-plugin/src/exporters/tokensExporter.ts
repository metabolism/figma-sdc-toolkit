import {
  AuditWarning,
  SdcConfig,
  TokensPipelineConfig,
  TokensScanResult,
  TypographyPipelineConfig,
} from "../shared/types";
import {
  formatFigmaColor,
  formatNumericValue,
  inferFontWeight,
  inferIsItalic,
  isExcludedToken,
  levenshteinDistance,
  roundClean,
  slugify,
  styleVariantNeutralityScore,
  textStyleToPlaceholder,
  variableToCssName,
} from "../shared/naming";
import {
  getNormalizedTokensConfig,
  getNormalizedTypographyConfig,
} from "../shared/normalizeConfig";

export interface VariableRegistry {
  collectionsById: Map<string, VariableCollection>;
  variablesById: Map<string, Variable>;
  exportedCssColIds: Set<string>;
}

function isVariableAlias(val: VariableValue): val is VariableAlias {
  return (
    typeof val === "object" &&
    val !== null &&
    "type" in val &&
    (val as VariableAlias).type === "VARIABLE_ALIAS"
  );
}

export async function buildRegistry(): Promise<{
  registry: VariableRegistry;
  textStyles: TextStyle[];
}> {
  const collectionsById = new Map<string, VariableCollection>();
  const variablesById = new Map<string, Variable>();
  const textStylesById = new Map<string, TextStyle>();

  const localCollections = await figma.variables.getLocalVariableCollectionsAsync();
  for (const col of localCollections) {
    collectionsById.set(col.id, col);
  }

  const localVars = await figma.variables.getLocalVariablesAsync();
  for (const v of localVars) {
    variablesById.set(v.id, v);
  }

  const localTextStyles = await figma.getLocalTextStylesAsync();
  for (const ts of localTextStyles) {
    textStylesById.set(ts.id, ts);
  }

  const visitedVarIds = new Set<string>();
  const visitedStyleIds = new Set<string>();

  function collectFromNode(node: SceneNode) {
    if ("boundVariables" in node && node.boundVariables) {
      const bv = node.boundVariables as Record<string, unknown>;
      for (const key of Object.keys(bv)) {
        const binding = bv[key];
        if (Array.isArray(binding)) {
          for (const item of binding) {
            if (item && typeof item === "object" && "id" in item) {
              visitedVarIds.add(String((item as { id: string }).id));
            }
          }
        } else if (binding && typeof binding === "object" && "id" in binding) {
          visitedVarIds.add(String((binding as { id: string }).id));
        }
      }
    }

    if (node.type === "TEXT" && typeof node.textStyleId === "string" && node.textStyleId) {
      visitedStyleIds.add(node.textStyleId);
    }

    if ("children" in node) {
      for (const child of node.children) {
        collectFromNode(child);
      }
    }
  }

  for (const topNode of figma.currentPage.children) {
    collectFromNode(topNode);
  }

  for (const varId of visitedVarIds) {
    if (!variablesById.has(varId)) {
      const v = await figma.variables.getVariableByIdAsync(varId);
      if (v) {
        variablesById.set(v.id, v);
        if (!collectionsById.has(v.variableCollectionId)) {
          const col = await figma.variables.getVariableCollectionByIdAsync(
            v.variableCollectionId
          );
          if (col) collectionsById.set(col.id, col);
        }
      }
    }
  }

  for (const styleId of visitedStyleIds) {
    if (!textStylesById.has(styleId)) {
      const st = await figma.getStyleByIdAsync(styleId);
      if (st && st.type === "TEXT") {
        textStylesById.set(st.id, st as TextStyle);
      }
    }
  }

  return {
    registry: { collectionsById, variablesById, exportedCssColIds: new Set<string>() },
    textStyles: Array.from(textStylesById.values()),
  };
}

export async function resolveRawPrimitive(
  variable: Variable,
  modeId: string,
  preferredModeNames: string[],
  registry: VariableRegistry,
  depth = 0
): Promise<Exclude<VariableValue, VariableAlias> | null> {
  if (depth > 10) return null;
  let val = variable.valuesByMode[modeId];
  if (val === undefined) {
    const col = registry.collectionsById.get(variable.variableCollectionId);
    if (col) val = variable.valuesByMode[col.defaultModeId];
  }
  if (val === undefined) return null;

  if (isVariableAlias(val)) {
    let targetVar = registry.variablesById.get(val.id);
    if (!targetVar) {
      const fetched = await figma.variables.getVariableByIdAsync(val.id);
      if (fetched) {
        targetVar = fetched;
        registry.variablesById.set(fetched.id, fetched);
      }
    }
    if (!targetVar) return null;

    let targetCol = registry.collectionsById.get(targetVar.variableCollectionId);
    if (!targetCol) {
      const fetchedCol = await figma.variables.getVariableCollectionByIdAsync(
        targetVar.variableCollectionId
      );
      if (fetchedCol) {
        targetCol = fetchedCol;
        registry.collectionsById.set(fetchedCol.id, fetchedCol);
      }
    }

    let nextModeId = targetCol ? targetCol.defaultModeId : Object.keys(targetVar.valuesByMode)[0];
    if (targetCol && targetCol.modes.length > 1) {
      for (const pref of preferredModeNames) {
        if (!pref) continue;
        const found = targetCol.modes.find((m) => slugify(m.name) === slugify(pref));
        if (found) {
          nextModeId = found.modeId;
          break;
        }
      }
    }
    return resolveRawPrimitive(targetVar, nextModeId, preferredModeNames, registry, depth + 1);
  }

  return val;
}

function formatResolvedPrimitive(
  val: Exclude<VariableValue, VariableAlias>,
  semanticVarName: string,
  config: SdcConfig
): string | null {
  if (typeof val === "number") {
    return formatNumericValue(val, semanticVarName, config.remBase, config.pxThreshold);
  }
  if (typeof val === "string") {
    if (/font-family/i.test(semanticVarName)) {
      return `'${val}', sans-serif`;
    }
    return val;
  }
  if (typeof val === "boolean") {
    return val ? "1" : "0";
  }
  if (typeof val === "object" && val !== null && "r" in val) {
    return formatFigmaColor(val as RGBA);
  }
  return null;
}

async function resolveVariableValue(
  variable: Variable,
  modeId: string,
  preferredModeNames: string[],
  registry: VariableRegistry,
  config: SdcConfig
): Promise<string | null> {
  const prim = await resolveRawPrimitive(variable, modeId, preferredModeNames, registry, 0);
  if (prim === null) return null;
  return formatResolvedPrimitive(prim, variable.name, config);
}

async function generateResponsiveScss(
  registry: VariableRegistry,
  config: SdcConfig,
  tCfg: Required<TokensPipelineConfig>,
  warnings: AuditWarning[]
): Promise<{ scss: string; modes: string[]; excludedCount: number }> {
  let excludedCount = 0;
  if (!tCfg.responsiveCollection) {
    return {
      scss: `// Export responsive désactivé dans la configuration.\n`,
      modes: [],
      excludedCount,
    };
  }

  const targetSlug = slugify(tCfg.responsiveCollection);
  const responsiveCol = Array.from(registry.collectionsById.values()).find(
    (c) => slugify(c.name) === targetSlug
  );

  if (!responsiveCol) {
    return {
      scss: `// Aucune collection "${tCfg.responsiveCollection}" trouvée dans ce fichier.\n`,
      modes: [],
      excludedCount,
    };
  }

  registry.exportedCssColIds.add(responsiveCol.id);

  const varsInCol = Array.from(registry.variablesById.values())
    .filter((v) => {
      if (v.variableCollectionId !== responsiveCol.id) return false;
      if (isExcludedToken(v.name, tCfg.excludeTokenPatterns)) {
        excludedCount++;
        return false;
      }
      return true;
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const baseRegex = new RegExp(tCfg.responsiveBaseModeMatch, "i");
  const baseMode =
    responsiveCol.modes.find((m) => baseRegex.test(m.name)) ||
    responsiveCol.modes.find((m) => m.modeId === responsiveCol.defaultModeId) ||
    responsiveCol.modes[0];

  const bpMap = tCfg.responsiveModeMediaMap;

  const baseDeclarations = new Map<string, string>();
  for (const v of varsInCol) {
    const cssName = variableToCssName(v.name, tCfg.nameReplacements);
    const val = await resolveVariableValue(
      v,
      baseMode.modeId,
      [baseMode.name],
      registry,
      config
    );
    if (val !== null) {
      baseDeclarations.set(cssName, val);
    }
  }

  const lines: string[] = [
    `// Généré automatiquement par Figma to Drupal SDC Exporter`,
    `// Collection : ${responsiveCol.name} (Base : ${baseMode.name})`,
    `@use "../config" as *;`,
    ``,
    `:root {`,
  ];

  for (const [prop, val] of baseDeclarations.entries()) {
    lines.push(`  ${prop}: ${val};`);
  }
  lines.push(`}`);

  for (const mode of responsiveCol.modes) {
    if (mode.modeId === baseMode.modeId) continue;

    const modeLower = mode.name.toLowerCase();
    let mediaVar: string | null = null;
    for (const key of Object.keys(bpMap)) {
      if (modeLower.includes(key.toLowerCase())) {
        mediaVar = bpMap[key];
        break;
      }
    }

    const diffs: Array<[string, string]> = [];
    for (const v of varsInCol) {
      const cssName = variableToCssName(v.name, tCfg.nameReplacements);
      const val = await resolveVariableValue(
        v,
        mode.modeId,
        [mode.name],
        registry,
        config
      );
      if (val !== null && baseDeclarations.get(cssName) !== val) {
        diffs.push([cssName, val]);
      }
    }

    if (diffs.length === 0) continue;

    lines.push(``);
    lines.push(`// Mode : ${mode.name}`);
    if (mediaVar) {
      lines.push(`@media #{${mediaVar}} {`);
      lines.push(`  :root {`);
      for (const [prop, val] of diffs) {
        lines.push(`    ${prop}: ${val};`);
      }
      lines.push(`  }`);
      lines.push(`}`);
    } else {
      warnings.push({
        severity: "warn",
        category: "Responsive",
        message: `Mode "${mode.name}" ignoré (aucune règle correspondante dans responsiveModeMediaMap).`,
      });
    }
  }

  lines.push(``);
  return {
    scss: lines.join("\n"),
    modes: responsiveCol.modes.map((m) => m.name),
    excludedCount,
  };
}

async function generateThemesScss(
  registry: VariableRegistry,
  config: SdcConfig,
  tCfg: Required<TokensPipelineConfig>,
  warnings: AuditWarning[]
): Promise<{ scss: string; scopes: string[]; excludedCount: number }> {
  const collections = Array.from(registry.collectionsById.values());
  const allVars = Array.from(registry.variablesById.values());
  let excludedCount = 0;

  const primitiveSlugs = new Set(tCfg.primitivesCollections.map((n) => slugify(n)));
  const responsiveSlug = tCfg.responsiveCollection ? slugify(tCfg.responsiveCollection) : "";

  const prefixSlug = tCfg.collectionScopePrefix ? slugify(tCfg.collectionScopePrefix) : "";
  const modeScopedSlugs = new Set(tCfg.modeScopedCollections.map((n) => slugify(n)));

  const prefixScopedCols = prefixSlug
    ? collections.filter((c) => slugify(c.name).startsWith(`${prefixSlug}-`) || slugify(c.name).startsWith(prefixSlug))
    : [];

  const modeScopedCols = collections.filter((c) => modeScopedSlugs.has(slugify(c.name)));

  const lightRegex = new RegExp(tCfg.lightModeMatch, "i");
  const darkRegex = new RegExp(tCfg.darkModeMatch, "i");
  const darkAttr = tCfg.darkSelector;

  if (prefixScopedCols.length === 0 && modeScopedCols.length === 0) {
    const semanticCols = collections.filter((c) => {
      const s = slugify(c.name);
      return !primitiveSlugs.has(s) && s !== responsiveSlug;
    });

    const lightProps = new Map<string, string>();
    const darkDiffs = new Map<string, string>();

    for (const col of semanticCols) {
      registry.exportedCssColIds.add(col.id);
      const lightMode = col.modes.find((m) => lightRegex.test(m.name)) || col.modes[0];
      const darkMode = col.modes.find((m) => darkRegex.test(m.name) && m.modeId !== lightMode.modeId);
      const cVars = allVars
        .filter((v) => {
          if (v.variableCollectionId !== col.id) return false;
          if (isExcludedToken(v.name, tCfg.excludeTokenPatterns)) {
            excludedCount++;
            return false;
          }
          return true;
        })
        .sort((a, b) => a.name.localeCompare(b.name));

      for (const v of cVars) {
        const cssName = variableToCssName(v.name, tCfg.nameReplacements);
        const lVal = await resolveVariableValue(v, lightMode.modeId, [lightMode.name], registry, config);
        if (lVal !== null) lightProps.set(cssName, lVal);
        if (darkMode) {
          const dVal = await resolveVariableValue(v, darkMode.modeId, [darkMode.name], registry, config);
          if (dVal !== null && dVal !== lVal) darkDiffs.set(cssName, dVal);
        }
      }
    }

    const lines = [
      `// Généré automatiquement par Figma to Drupal SDC Exporter`,
      `:root {`,
    ];
    for (const [k, v] of lightProps.entries()) lines.push(`  ${k}: ${v};`);
    if (darkDiffs.size > 0) {
      lines.push(``, `  &${darkAttr},`, `  ${darkAttr} & {`);
      for (const [k, v] of darkDiffs.entries()) lines.push(`    ${k}: ${v};`);
      lines.push(`  }`);
    }
    lines.push(`}`, ``);

    return { scss: lines.join("\n"), scopes: [], excludedCount };
  }

  const scopeSet = new Set<string>();

  function extractScopeFromColName(colName: string): string {
    const colSlug = slugify(colName);
    const rawPrefix = slugify(tCfg.collectionScopePrefix || "");
    if (rawPrefix && colSlug.startsWith(`${rawPrefix}-`)) {
      return colSlug.slice(rawPrefix.length + 1);
    }
    if (rawPrefix && colSlug.startsWith(rawPrefix)) {
      return colSlug.slice(rawPrefix.length).replace(/^-+/, "");
    }
    return colSlug;
  }

  for (const mc of modeScopedCols) {
    registry.exportedCssColIds.add(mc.id);
    for (const m of mc.modes) scopeSet.add(slugify(m.name));
  }
  for (const pc of prefixScopedCols) {
    registry.exportedCssColIds.add(pc.id);
    const s = extractScopeFromColName(pc.name);
    if (s) scopeSet.add(s);
  }

  const configuredDefault = slugify(tCfg.defaultScope || "");
  const orderedScopes = Array.from(scopeSet).sort((a, b) => {
    if (configuredDefault && a === configuredDefault) return -1;
    if (configuredDefault && b === configuredDefault) return 1;
    return a.localeCompare(b);
  });
  const effectiveDefault =
    configuredDefault && scopeSet.has(configuredDefault)
      ? configuredDefault
      : orderedScopes[0] || "";

  const primitiveCols = collections.filter((c) => primitiveSlugs.has(slugify(c.name)));
  const perScopeKeys = new Map<string, Set<string>>();

  const lines: string[] = [
    `// Généré automatiquement par Figma to Drupal SDC Exporter`,
    `// Sélecteur de scope : [${tCfg.scopeAttribute}]`,
    ``,
  ];

  for (const scopeSlug of orderedScopes) {
    const lightProps = new Map<string, string>();
    const darkDiffs = new Map<string, string>();

    for (const pCol of primitiveCols) {
      const fontVars = allVars
        .filter(
          (v) =>
            v.variableCollectionId === pCol.id &&
            /font-family/i.test(v.name) &&
            v.name.split("/").map((seg) => slugify(seg)).includes(scopeSlug)
        )
        .sort((a, b) => a.name.localeCompare(b.name));

      let idx = 0;
      for (const fv of fontVars) {
        const val = await resolveVariableValue(
          fv,
          pCol.defaultModeId,
          [scopeSlug],
          registry,
          config
        );
        if (!val) continue;

        if (/demo|trial/i.test(val)) {
          warnings.push({
            severity: "warn",
            category: `Police (${scopeSlug})`,
            message: `Police d'évaluation détectée : ${val}`,
          });
        }

        const leaf = slugify(fv.name.split("/").pop() || "");
        let matchedRole: string | null = null;
        for (const [roleName, keywords] of Object.entries(tCfg.fontRoleMappings)) {
          if (keywords.some((kw) => leaf.includes(slugify(kw)))) {
            matchedRole = roleName;
            break;
          }
        }
        if (!matchedRole) {
          const roleKeys = Object.keys(tCfg.fontRoleMappings);
          if (idx < roleKeys.length) matchedRole = roleKeys[idx];
        }

        const propName = matchedRole ? `--font-${slugify(matchedRole)}` : `--font-${leaf || idx + 1}`;
        if (!lightProps.has(propName)) {
          lightProps.set(propName, val);
        }
        idx++;
      }
    }

    for (const mCol of modeScopedCols) {
      const targetMode =
        mCol.modes.find((m) => slugify(m.name) === scopeSlug) ||
        mCol.modes.find((m) => m.modeId === mCol.defaultModeId);

      if (!targetMode) continue;
      const cVars = allVars
        .filter((v) => {
          if (v.variableCollectionId !== mCol.id) return false;
          if (isExcludedToken(v.name, tCfg.excludeTokenPatterns)) {
            if (scopeSlug === effectiveDefault) excludedCount++;
            return false;
          }
          return true;
        })
        .sort((a, b) => a.name.localeCompare(b.name));

      for (const v of cVars) {
        const cssName = variableToCssName(v.name, tCfg.nameReplacements);
        const val = await resolveVariableValue(
          v,
          targetMode.modeId,
          [targetMode.name, scopeSlug],
          registry,
          config
        );
        if (val !== null) lightProps.set(cssName, val);
      }
    }

    const matchingPrefixCol = prefixScopedCols.find(
      (c) => extractScopeFromColName(c.name) === scopeSlug
    );

    if (prefixScopedCols.length > 0 && !matchingPrefixCol) {
      warnings.push({
        severity: "info",
        category: "Scope incomplet",
        message: `Aucune collection "${tCfg.collectionScopePrefix}${scopeSlug}" trouvée.`,
      });
    } else if (matchingPrefixCol) {
      const keySet = new Set<string>();
      perScopeKeys.set(scopeSlug, keySet);

      const lightMode =
        matchingPrefixCol.modes.find((m) => lightRegex.test(m.name)) ||
        matchingPrefixCol.modes[0];
      const darkMode = matchingPrefixCol.modes.find(
        (m) => darkRegex.test(m.name) && m.modeId !== lightMode.modeId
      );

      const mVars = allVars
        .filter((v) => {
          if (v.variableCollectionId !== matchingPrefixCol.id) return false;
          if (isExcludedToken(v.name, tCfg.excludeTokenPatterns)) {
            excludedCount++;
            return false;
          }
          return true;
        })
        .sort((a, b) => a.name.localeCompare(b.name));

      for (const v of mVars) {
        const cssName = variableToCssName(v.name, tCfg.nameReplacements);
        keySet.add(cssName);

        const lightVal = await resolveVariableValue(
          v,
          lightMode.modeId,
          [lightMode.name, scopeSlug],
          registry,
          config
        );
        if (lightVal !== null) lightProps.set(cssName, lightVal);

        if (darkMode) {
          const darkVal = await resolveVariableValue(
            v,
            darkMode.modeId,
            [darkMode.name, scopeSlug],
            registry,
            config
          );
          if (darkVal !== null && darkVal !== lightVal) {
            darkDiffs.set(cssName, darkVal);
          }
        }
      }
    }

    if (lightProps.size === 0 && darkDiffs.size === 0) continue;

    const selector =
      scopeSlug === effectiveDefault
        ? `:root,\n[${tCfg.scopeAttribute}="${scopeSlug}"]`
        : `[${tCfg.scopeAttribute}="${scopeSlug}"]`;

    lines.push(`${selector} {`);
    for (const [prop, val] of lightProps.entries()) {
      lines.push(`  ${prop}: ${val};`);
    }

    if (darkDiffs.size > 0) {
      lines.push(``);
      lines.push(`  &${darkAttr},`);
      lines.push(`  ${darkAttr} & {`);
      for (const [prop, val] of darkDiffs.entries()) {
        lines.push(`    ${prop}: ${val};`);
      }
      lines.push(`  }`);
    }

    lines.push(`}`);
    lines.push(``);
  }

  const baseKeys = perScopeKeys.get(effectiveDefault);
  if (baseKeys) {
    const baseKeyArr = Array.from(baseKeys);
    for (const [slug, otherKeys] of perScopeKeys.entries()) {
      if (slug === effectiveDefault) continue;

      const missing: string[] = [];
      const orphans: string[] = [];
      const typos: string[] = [];

      for (const k of otherKeys) {
        if (!baseKeys.has(k)) {
          const closeMatch = baseKeyArr.find((bk) => levenshteinDistance(k, bk) <= 2);
          if (closeMatch) {
            typos.push(`"${k}" (proche de "${closeMatch}")`);
          } else {
            orphans.push(k);
          }
        }
      }

      for (const bk of baseKeyArr) {
        if (!otherKeys.has(bk)) {
          missing.push(bk);
        }
      }

      if (typos.length > 0) {
        warnings.push({
          severity: "warn",
          category: `Coquille probable (${slug})`,
          message: typos.join(" ; "),
        });
      }
      if (orphans.length > 0) {
        warnings.push({
          severity: "warn",
          category: `Tokens spécifiques (${slug})`,
          message: `Absents de ${effectiveDefault} : ${orphans.slice(0, 6).join(", ")}${orphans.length > 6 ? "..." : ""}`,
        });
      }
      if (missing.length > 0) {
        warnings.push({
          severity: "info",
          category: `Écart (${slug})`,
          message: `${missing.length} token(s) de ${effectiveDefault} non définis dans ${slug}.`,
        });
      }
    }
  }

  return {
    scss: lines.join("\n"),
    scopes: orderedScopes,
    excludedCount,
  };
}

async function generateTypographyScss(
  textStyles: TextStyle[],
  registry: VariableRegistry,
  config: SdcConfig,
  tCfg: Required<TokensPipelineConfig>,
  tyCfg: Required<TypographyPipelineConfig>,
  warnings: AuditWarning[]
): Promise<{ scss: string; count: number }> {
  const excludeLower = tyCfg.excludePrefixes.map((p) => p.toLowerCase());
  const prefPrefixLower = tyCfg.preferredSourcePrefix.toLowerCase();

  const filteredStyles = textStyles.filter((st) => {
    const lower = st.name.toLowerCase();
    return !excludeLower.some((pref) => lower.startsWith(pref));
  });

  if (filteredStyles.length < textStyles.length) {
    warnings.push({
      severity: "info",
      category: "Styles exclus",
      message: `${textStyles.length - filteredStyles.length} Text Style(s) ignorés via excludePrefixes.`,
    });
  }

  const sorted = filteredStyles.slice().sort((a, b) => {
    if (prefPrefixLower) {
      const aPref = a.name.toLowerCase().startsWith(prefPrefixLower) ? 0 : 1;
      const bPref = b.name.toLowerCase().startsWith(prefPrefixLower) ? 0 : 1;
      if (aPref !== bPref) return aPref - bPref;
    }
    if (tyCfg.collapseFontVariants) {
      const aScore = styleVariantNeutralityScore(a.name, a.fontName.style);
      const bScore = styleVariantNeutralityScore(b.name, b.fontName.style);
      if (aScore !== bScore) return aScore - bScore;
    }
    return a.name.localeCompare(b.name);
  });

  const lines: string[] = [
    `// Généré automatiquement par Figma to Drupal SDC Exporter`,
    tyCfg.collapseFontVariants
      ? `// Échelles typographiques pures (graisse, italique et casse gérés au niveau composant)`
      : `// Placeholders typographiques complets`,
    `@use "../config" as *;`,
    ``,
  ];

  if (sorted.length === 0) {
    lines.push(`// Aucun Text Style retenu.`);
    return { scss: lines.join("\n"), count: 0 };
  }

  async function resolveBoundCssVar(
    binding: VariableAlias | undefined,
    fallbackFormatted: string
  ): Promise<string> {
    if (!binding || !binding.id) return fallbackFormatted;
    let v = registry.variablesById.get(binding.id);
    if (!v) {
      const fetched = await figma.variables.getVariableByIdAsync(binding.id);
      if (fetched) {
        v = fetched;
        registry.variablesById.set(fetched.id, fetched);
      }
    }
    if (!v) return fallbackFormatted;

    if (/font-family/i.test(v.name)) {
      const leaf = slugify(v.name.split("/").pop() || "");
      for (const [roleName, keywords] of Object.entries(tCfg.fontRoleMappings)) {
        if (keywords.some((kw) => leaf.includes(slugify(kw)))) {
          return `$font-${slugify(roleName)}`;
        }
      }
      return `var(--font-${leaf}, ${fallbackFormatted})`;
    }

    if (registry.exportedCssColIds.has(v.variableCollectionId)) {
      const cssVarName = variableToCssName(v.name, tCfg.nameReplacements);
      return `var(${cssVarName}, ${fallbackFormatted})`;
    }

    const col = registry.collectionsById.get(v.variableCollectionId);
    const primVal = await resolveRawPrimitive(
      v,
      col ? col.defaultModeId : Object.keys(v.valuesByMode)[0],
      [tCfg.defaultScope],
      registry,
      0
    );
    if (typeof primVal === "number") {
      return formatNumericValue(primVal, v.name, config.remBase, config.pxThreshold);
    }
    if (typeof primVal === "string") {
      if (/weight/i.test(v.name)) return String(inferFontWeight(primVal, v.name));
      return primVal;
    }
    return fallbackFormatted;
  }

  const emittedPlaceholders = new Set<string>();

  for (const style of sorted) {
    const placeholder = textStyleToPlaceholder(style.name, tyCfg);

    if (emittedPlaceholders.has(placeholder)) {
      continue;
    }
    emittedPlaceholders.add(placeholder);

    const bv = (style.boundVariables || {}) as Record<string, VariableAlias | undefined>;

    const rawFamily = `'${style.fontName.family}', sans-serif`;
    const fontFamilyExpr = await resolveBoundCssVar(bv.fontFamily, rawFamily);

    const fallbackSize = formatNumericValue(
      style.fontSize,
      "font-size",
      config.remBase,
      config.pxThreshold
    );
    const fontSizeExpr = await resolveBoundCssVar(bv.fontSize, fallbackSize);

    let fallbackLh = "normal";
    if (style.lineHeight.unit === "PIXELS") {
      fallbackLh = formatNumericValue(
        style.lineHeight.value,
        "line-height",
        config.remBase,
        config.pxThreshold
      );
    } else if (style.lineHeight.unit === "PERCENT") {
      fallbackLh = String(roundClean(style.lineHeight.value / 100, 3));
    }
    const lineHeightExpr = await resolveBoundCssVar(bv.lineHeight, fallbackLh);

    let fallbackLs = "0";
    if (style.letterSpacing.value !== 0) {
      if (style.letterSpacing.unit === "PIXELS") {
        fallbackLs = formatNumericValue(
          style.letterSpacing.value,
          "letter-spacing",
          config.remBase,
          config.pxThreshold
        );
      } else if (style.letterSpacing.unit === "PERCENT") {
        fallbackLs = `${roundClean(style.letterSpacing.value / 100, 4)}em`;
      }
    }
    const letterSpacingExpr = await resolveBoundCssVar(bv.letterSpacing, fallbackLs);

    lines.push(`// Base : ${style.name}`);
    lines.push(`${placeholder} {`);
    lines.push(`  font-family: ${fontFamilyExpr};`);
    lines.push(`  font-size: ${fontSizeExpr};`);
    if (!tyCfg.collapseFontVariants) {
      const isItalic = inferIsItalic(style.fontName.style, style.name);
      const inferredWeight = inferFontWeight(style.fontName.style, style.name);
      let fontWeightExpr = await resolveBoundCssVar(bv.fontWeight, String(inferredWeight));
      if (fontWeightExpr === "400" && inferredWeight !== 400) {
        fontWeightExpr = String(inferredWeight);
      }
      lines.push(`  font-style: ${isItalic ? "italic" : "normal"};`);
      lines.push(`  font-weight: ${fontWeightExpr};`);
    }
    lines.push(`  line-height: ${lineHeightExpr};`);
    if (letterSpacingExpr !== "0") {
      lines.push(`  letter-spacing: ${letterSpacingExpr};`);
    }
    if (!tyCfg.collapseFontVariants) {
      const isUppercaseByName = /uppercase/i.test(style.name);
      if (("textCase" in style && style.textCase === "UPPER") || isUppercaseByName) {
        lines.push(`  text-transform: uppercase;`);
      } else if ("textCase" in style && style.textCase === "LOWER") {
        lines.push(`  text-transform: lowercase;`);
      } else if ("textCase" in style && style.textCase === "TITLE") {
        lines.push(`  text-transform: capitalize;`);
      }
    }
    lines.push(`}`);
    lines.push(``);
  }

  return { scss: sortEmittedTypographyBlocks(lines.join("\n")), count: emittedPlaceholders.size };
}

function sortEmittedTypographyBlocks(rawScss: string): string {
  const parts = rawScss.split("\n\n");
  if (parts.length <= 2) return rawScss;
  const header = parts[0];
  const blocks = parts.slice(1).filter((b) => b.trim().length > 0);
  blocks.sort((a, b) => {
    const matchA = a.match(/^%[a-z0-9-]+/m);
    const matchB = b.match(/^%[a-z0-9-]+/m);
    const nameA = matchA ? matchA[0] : a;
    const nameB = matchB ? matchB[0] : b;
    return nameA.localeCompare(nameB);
  });
  return `${header}\n\n${blocks.join("\n\n")}\n`;
}

export async function scanAndGenerateTokens(
  config: SdcConfig
): Promise<TokensScanResult> {
  const { registry, textStyles } = await buildRegistry();
  const warnings: AuditWarning[] = [];

  const tCfg = getNormalizedTokensConfig(config);
  const tyCfg = getNormalizedTypographyConfig(config);

  const responsiveRes = await generateResponsiveScss(registry, config, tCfg, warnings);
  const themesRes = await generateThemesScss(registry, config, tCfg, warnings);
  const totalExcluded = responsiveRes.excludedCount + themesRes.excludedCount;

  if (totalExcluded > 0) {
    warnings.push({
      severity: "info",
      category: "Tokens filtrés",
      message: `${totalExcluded} occurrence(s) exclues via excludeTokenPatterns.`,
    });
  }

  const typoRes = await generateTypographyScss(
    textStyles,
    registry,
    config,
    tCfg,
    tyCfg,
    warnings
  );

  const tokensDir = (config.tokensDir || "assets/scss/tokens").replace(/\/+$/, "");

  return {
    summary: {
      collectionsCount: registry.collectionsById.size,
      variablesCount: registry.variablesById.size,
      excludedVariablesCount: totalExcluded,
      textStylesCount: textStyles.length,
      exportedPlaceholdersCount: typoRes.count,
      scopes: themesRes.scopes,
      responsiveModes: responsiveRes.modes,
    },
    warnings,
    files: {
      themesScss: {
        label: tCfg.themesOutputFile,
        relativePath: `${tokensDir}/${tCfg.themesOutputFile}`,
        content: themesRes.scss,
      },
      responsiveScss: {
        label: tCfg.responsiveOutputFile,
        relativePath: `${tokensDir}/${tCfg.responsiveOutputFile}`,
        content: responsiveRes.scss,
      },
      typographyScss: {
        label: tCfg.typographyOutputFile,
        relativePath: `${tokensDir}/${tCfg.typographyOutputFile}`,
        content: typoRes.scss,
      },
    },
  };
}
