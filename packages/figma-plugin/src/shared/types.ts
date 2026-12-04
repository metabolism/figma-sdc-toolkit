export interface NameReplacementRule {
  pattern: string;
  replacement: string;
  flags?: string;
}

export interface TokensPipelineConfig {
  themesOutputFile?: string;
  responsiveOutputFile?: string;
  typographyOutputFile?: string;
  primitivesCollections?: string[];
  responsiveCollection?: string | null;
  responsiveBaseModeMatch?: string;
  responsiveModeMediaMap?: Record<string, string>;
  scopeAttribute?: string;
  defaultScope?: string;
  collectionScopePrefix?: string | null;
  modeScopedCollections?: string[];
  darkModeMatch?: string;
  lightModeMatch?: string;
  darkSelector?: string;
  excludeTokenPatterns?: string[];
  nameReplacements?: NameReplacementRule[];
  fontRoleMappings?: Record<string, string[]>;
}

export interface TypographyPipelineConfig {
  stripLeadingFolders?: number;
  preferredSourcePrefix?: string;
  excludePrefixes?: string[];
  collapseFontVariants?: boolean;
  renameSegments?: Record<string, string>;
}

export interface ComponentPipelineConfig {
  ignoredProps?: string[];
  statePropNames?: string[];
  statePropName?: string;
  collapseAnimationClones?: boolean;
  preferSassSpaceAliases?: boolean;
  sassSpaceAliasMap?: Record<string, string>;
  propNameMap?: Record<string, string>;
  audit?: {
    requireDescription?: boolean;
    requireTextStyles?: boolean;
    requireBoundColors?: boolean;
    requireBoundSpacing?: boolean;
    disallowedFontFamilies?: string[];
  };
  responsiveProp?: {
    propName: string;
    baseValue: string;
    mobileValue: string;
    mediaQuery: string;
  };
}

export interface IconsPipelineConfig {
  outputDir?: string;
  stripNamePrefixes?: string[];
  replaceMonochromeWithCurrentColor?: boolean;
  generateSprite?: boolean;
  spriteFilename?: string;
}

export interface IconsScanItem {
  slug: string;
  rawName: string;
  width: number;
  height: number;
  svg: string;
}

export interface IconsExportResult {
  outputDir: string;
  iconsCount: number;
  skippedCount: number;
  items: IconsScanItem[];
  files: GeneratedFile[];
}

export interface SdcConfig {
  themeName: string;
  componentsDir: string;
  categories?: string[];
  defaultCategory: string;
  tokensDir: string;
  scssPrelude: string;
  remBase: number;
  pxThreshold: number;
  tokens?: TokensPipelineConfig;
  typography?: TypographyPipelineConfig;
  component?: ComponentPipelineConfig;
  icons?: IconsPipelineConfig;
  defaultTheme?: string;
  defaultBrand?: string;
  themeAttribute?: string;
  themesOutputFile?: string;
  responsiveOutputFile?: string;
  typographyOutputFile?: string;
  stripTypographyThemePrefix?: boolean;
  excludeTypographyPrefixes?: string[];
  darkSelector?: string;
  ignoredProps?: string[];
  statePropName?: string;
  responsive?: {
    propName?: string;
    baseValue?: string;
    mobileValue?: string;
    mediaQuery?: string;
    collectionBreakpoints?: Record<string, string>;
  };
}

export interface GeneratedFile {
  relativePath: string;
  label: string;
  content: string;
}

export interface AuditWarning {
  severity: "warn" | "info";
  category: string;
  message: string;
}

export interface TokensScanResult {
  summary: {
    collectionsCount: number;
    variablesCount: number;
    excludedVariablesCount: number;
    textStylesCount: number;
    exportedPlaceholdersCount: number;
    scopes: string[];
    responsiveModes: string[];
  };
  warnings: AuditWarning[];
  files: {
    themesScss: GeneratedFile;
    responsiveScss: GeneratedFile;
    typographyScss: GeneratedFile;
  };
}

export interface SelectionSummary {
  selectedId: string;
  selectedName: string;
  selectedType: string;
  resolvedTargetId: string;
  resolvedTargetName: string;
  resolvedTargetType: string;
  autoPromotedToSet: boolean;
  suggestedSlug: string;
  suggestedCategory: string;
  variantsCount: number;
  description: string;
  properties: Array<{
    name: string;
    type: string;
    defaultValue: string | boolean;
    variantOptions: string[];
    classification: "ignored" | "state" | "responsive" | "variant" | "prop";
  }>;
}

export interface ComponentGenerateOptions {
  componentSlug: string;
  componentLabel: string;
  category: string;
  collapseAnimationClones: boolean;
}

export interface ComponentAuditItem {
  severity: "error" | "warn" | "info";
  category: string;
  message: string;
  nodeId?: string;
  nodeLabel?: string;
}

export interface ComponentExportResult {
  componentSlug: string;
  category: string;
  notes: string[];
  audit: ComponentAuditItem[];
  files: {
    yml: GeneratedFile;
    twig: GeneratedFile;
    scss: GeneratedFile;
  };
}
