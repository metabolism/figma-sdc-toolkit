import {
  ComponentPipelineConfig,
  IconsPipelineConfig,
  SdcConfig,
  TokensPipelineConfig,
  TypographyPipelineConfig,
} from "./types";

export function getNormalizedTokensConfig(config: SdcConfig): Required<TokensPipelineConfig> {
  const t = config.tokens || {};
  return {
    themesOutputFile: t.themesOutputFile || config.themesOutputFile || "_tokens.scss",
    responsiveOutputFile: t.responsiveOutputFile || config.responsiveOutputFile || "_responsive.scss",
    typographyOutputFile: t.typographyOutputFile || config.typographyOutputFile || "_typography.scss",
    primitivesCollections: t.primitivesCollections || ["primitives", "colors"],
    responsiveCollection:
      t.responsiveCollection !== undefined ? t.responsiveCollection : "responsive",
    responsiveBaseModeMatch: t.responsiveBaseModeMatch || "1440|desktop|default",
    responsiveModeMediaMap:
      t.responsiveModeMediaMap ||
      (config.responsive && config.responsive.collectionBreakpoints) || {
        "1920": "$from-4k",
        tablet: "$to-tablet",
        mobile: "$to-phone",
      },
    scopeAttribute: t.scopeAttribute || config.themeAttribute || "data-theme",
    defaultScope: t.defaultScope || config.defaultTheme || config.defaultBrand || "",
    collectionScopePrefix:
      t.collectionScopePrefix !== undefined ? t.collectionScopePrefix : null,
    modeScopedCollections: t.modeScopedCollections || [],
    darkModeMatch: t.darkModeMatch || "dark|sombre",
    lightModeMatch: t.lightModeMatch || "light|clair|default",
    darkSelector: t.darkSelector || config.darkSelector || '[data-mode="dark"]',
    excludeTokenPatterns: t.excludeTokenPatterns || [],
    nameReplacements: t.nameReplacements || [],
    fontRoleMappings: t.fontRoleMappings || {
      primary: ["heading", "title", "primary", "display"],
      secondary: ["body", "text", "secondary"],
    },
  };
}

export function getNormalizedTypographyConfig(
  config: SdcConfig
): Required<TypographyPipelineConfig> {
  const ty = config.typography || {};
  let stripFolders = 0;
  if (typeof ty.stripLeadingFolders === "number") {
    stripFolders = ty.stripLeadingFolders;
  } else if (config.stripTypographyThemePrefix === true) {
    stripFolders = 1;
  }

  return {
    stripLeadingFolders: stripFolders,
    preferredSourcePrefix: ty.preferredSourcePrefix || "",
    excludePrefixes: ty.excludePrefixes || config.excludeTypographyPrefixes || [],
    collapseFontVariants:
      ty.collapseFontVariants !== undefined ? ty.collapseFontVariants : true,
    renameSegments: ty.renameSegments || {},
  };
}

export function getNormalizedComponentConfig(
  config: SdcConfig
): Required<ComponentPipelineConfig> {
  const c = config.component || {};
  const singleState = c.statePropName || config.statePropName;
  const stateNames = c.statePropNames || (singleState ? [singleState] : ["states", "state", "etat", "états"]);

  return {
    ignoredProps: c.ignoredProps || config.ignoredProps || ["brand", "_mode", "mode", "theme"],
    statePropNames: stateNames,
    statePropName: stateNames[0] || "states",
    collapseAnimationClones:
      c.collapseAnimationClones !== undefined ? c.collapseAnimationClones : true,
    preferSassSpaceAliases:
      c.preferSassSpaceAliases !== undefined ? c.preferSassSpaceAliases : false,
    sassSpaceAliasMap: c.sassSpaceAliasMap || {
      "--space-4xs": "$space-4xs",
      "--space-3xs": "$space-3xs",
      "--space-2xs": "$space-2xs",
      "--space-xs": "$space-xs",
      "--space-s": "$space-s",
      "--space-md": "$space-m",
      "--space-lg": "$space-l",
      "--space-xl": "$space-xl",
      "--space-2xl": "$space-2xl",
      "--space-3xl": "$space-3xl",
    },
    propNameMap: c.propNameMap || {},
    audit: Object.assign(
      {
        requireDescription: true,
        requireTextStyles: true,
        requireBoundColors: true,
        requireBoundSpacing: true,
        disallowedFontFamilies: ["Inter"],
      },
      c.audit || {}
    ),
    responsiveProp: c.responsiveProp || {
      propName: (config.responsive && config.responsive.propName) || "desktop",
      baseValue: (config.responsive && config.responsive.baseValue) || "Yes",
      mobileValue: (config.responsive && config.responsive.mobileValue) || "No",
      mediaQuery: (config.responsive && config.responsive.mediaQuery) || "$to-phone",
    },
  };
}

export function getNormalizedIconsConfig(
  config: SdcConfig
): Required<IconsPipelineConfig> {
  const ic = config.icons || {};
  return {
    outputDir: (ic.outputDir || "assets/media/icons").replace(/\/+$/, ""),
    stripNamePrefixes: ic.stripNamePrefixes || ["Icône /", "Icone /", "Icon /", "Icons /"],
    replaceMonochromeWithCurrentColor:
      ic.replaceMonochromeWithCurrentColor !== undefined
        ? ic.replaceMonochromeWithCurrentColor
        : true,
    generateSprite: Boolean(ic.generateSprite),
    spriteFilename: ic.spriteFilename || "_sprite.svg",
  };
}
