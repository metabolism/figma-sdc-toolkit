import { NameReplacementRule, TypographyPipelineConfig } from "./types";

export function slugify(input: string): string {
  return input
    .replace(/œ/gi, "oe")
    .replace(/æ/gi, "ae")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function snakeCase(input: string): string {
  return slugify(input).replace(/-/g, "_");
}

export function titleCase(input: string): string {
  const clean = input.replace(/[-_/]+/g, " ").trim();
  if (!clean) return "Component";
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

/**
 * Vérifie si un nom brut de variable Figma doit être ignoré via `excludeTokenPatterns`.
 */
export function isExcludedToken(rawName: string, patterns: string[] = []): boolean {
  if (!patterns.length) return false;
  const trimmed = rawName.trim();
  for (const pat of patterns) {
    try {
      const re = new RegExp(pat, "i");
      if (re.test(trimmed)) return true;
    } catch {
      // Ignore regex malformée
    }
  }
  return false;
}

/**
 * Convertit un chemin de variable Figma en Custom Property CSS (--xxx).
 */
export function variableToCssName(
  rawName: string,
  replacements: NameReplacementRule[] = []
): string {
  let cleaned = rawName.trim();

  for (const rule of replacements) {
    try {
      const re = new RegExp(rule.pattern, rule.flags || "i");
      cleaned = cleaned.replace(re, rule.replacement);
    } catch {
      // Ignore regex malformée
    }
  }

  const parts = cleaned
    .split("/")
    .map((segment) => slugify(segment))
    .filter(Boolean);

  return `--${parts.join("-")}`;
}

const FONT_VARIANT_TOKENS = new Set([
  "thin",
  "hairline",
  "extralight",
  "ultralight",
  "light",
  "regular",
  "normal",
  "book",
  "roman",
  "medium",
  "semibold",
  "demibold",
  "bold",
  "extrabold",
  "ultrabold",
  "black",
  "heavy",
  "italic",
  "oblique",
  "uppercase",
  "lowercase",
  "capitalize",
]);

function stripVariantWordsFromSlug(slug: string): string {
  const tokens = slug.split("-").filter(Boolean);
  const kept = tokens.filter((t) => !FONT_VARIANT_TOKENS.has(t));
  return kept.join("-");
}

export function textStyleToPlaceholder(
  rawName: string,
  typoConfig: TypographyPipelineConfig = {}
): string {
  const stripCount = Math.max(0, typoConfig.stripLeadingFolders || 0);
  const collapseVariants = typoConfig.collapseFontVariants !== false;
  const renameMap = typoConfig.renameSegments || {};

  let segments = rawName
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);

  if (stripCount > 0 && segments.length > stripCount) {
    segments = segments.slice(stripCount);
  }

  const processed: string[] = [];

  for (const rawSeg of segments) {
    let s = slugify(rawSeg);
    if (collapseVariants) {
      s = stripVariantWordsFromSlug(s);
    }
    if (!s) continue;
    if (renameMap[s] !== undefined) {
      s = slugify(renameMap[s]);
      if (!s) continue;
    }
    processed.push(s);
  }

  const deduped: string[] = [];
  for (const p of processed) {
    if (deduped.length > 0) {
      const prev = deduped[deduped.length - 1];
      if (p === prev) continue;
      if (!collapseVariants && p.startsWith(`${prev}-`)) {
        deduped[deduped.length - 1] = p;
        continue;
      }
    }
    deduped.push(p);
  }

  if (deduped.length === 0) {
    return `%${slugify(rawName) || "text"}`;
  }

  return `%${deduped.join("-")}`;
}

export function styleVariantNeutralityScore(rawName: string, fontStyleName: string): number {
  const combined = `${rawName} ${fontStyleName}`.toLowerCase();
  let penalty = 0;
  if (/italic|oblique/.test(combined)) penalty += 4;
  if (/uppercase|lowercase|capitalize/.test(combined)) penalty += 4;
  if (/bold|black|heavy|semibold|demibold|light|thin|medium/.test(combined)) penalty += 2;
  if (/regular|normal|roman|book/.test(combined)) penalty -= 1;
  return penalty;
}

const UNITLESS_PATTERNS = [
  /columns?$/i,
  /colums$/i,
  /font-weight/i,
  /weight$/i,
  /z-index/i,
  /opacity/i,
  /ratio/i,
];

const ALWAYS_PX_PATTERNS = [/breakpoint/i];

export function isUnitlessToken(rawName: string): boolean {
  return UNITLESS_PATTERNS.some((re) => re.test(rawName));
}

export function isAlwaysPxToken(rawName: string): boolean {
  return ALWAYS_PX_PATTERNS.some((re) => re.test(rawName));
}

export function roundClean(val: number, decimals = 4): number {
  const factor = Math.pow(10, decimals);
  return Math.round(val * factor) / factor;
}

export function formatNumericValue(
  val: number,
  rawName: string,
  remBase: number,
  pxThreshold: number
): string {
  if (val === 0) return "0";
  if (isUnitlessToken(rawName)) {
    return String(roundClean(val, 3));
  }
  if (isAlwaysPxToken(rawName) || val >= 999) {
    return `${Math.round(val)}px`;
  }
  if (Math.abs(val) < pxThreshold) {
    return `${roundClean(val, 2)}px`;
  }
  return `${roundClean(val / remBase, 4)}rem`;
}

export function formatFigmaColor(color: RGBA | RGB, opacityOverride?: number): string {
  const r = Math.round(color.r * 255);
  const g = Math.round(color.g * 255);
  const b = Math.round(color.b * 255);
  const baseA = "a" in color ? color.a : 1;
  const a = roundClean(opacityOverride !== undefined ? baseA * opacityOverride : baseA, 3);

  if (a >= 1) {
    const hex = [r, g, b]
      .map((c) => c.toString(16).padStart(2, "0"))
      .join("");
    return `#${hex}`;
  }

  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export function inferFontWeight(fontStyleName: string, fullStyleTitle = ""): number {
  const combined = `${fontStyleName} ${fullStyleTitle}`.toLowerCase();
  if (combined.includes("thin") || combined.includes("hairline")) return 100;
  if (combined.includes("extralight") || combined.includes("ultralight")) return 200;
  if (combined.includes("light")) return 300;
  if (combined.includes("semibold") || combined.includes("demibold")) return 600;
  if (combined.includes("extrabold") || combined.includes("ultrabold")) return 800;
  if (combined.includes("black") || combined.includes("heavy")) return 900;
  if (combined.includes("bold")) return 700;
  if (combined.includes("medium")) return 500;
  return 400;
}

export function inferIsItalic(fontStyleName: string, fullStyleTitle = ""): boolean {
  return /italic|oblique/i.test(`${fontStyleName} ${fullStyleTitle}`);
}

export function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 2) return 99;
  const dp: number[] = [];
  for (let j = 0; j <= b.length; j++) dp[j] = j;
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const temp = dp[j];
      if (a[i - 1] === b[j - 1]) {
        dp[j] = prev;
      } else {
        dp[j] = 1 + Math.min(prev, dp[j], dp[j - 1]);
      }
      prev = temp;
    }
  }
  return dp[b.length];
}

/**
 * Calcule le chemin relatif POSIX entre le dossier d'un composant SDC et le prélude SCSS du thème.
 * Ex: fromDir = "components/foundations/button", toFile = "assets/scss/sdc"
 * -> "../../../assets/scss/sdc"
 */
export function computeRelativeScssImport(fromDir: string, toFileNoExt: string): string {
  const fromParts = fromDir.replace(/\\/g, "/").split("/").filter(Boolean);
  const toParts = toFileNoExt.replace(/\\/g, "/").replace(/\.scss$/i, "").split("/").filter(Boolean);

  let common = 0;
  while (
    common < fromParts.length &&
    common < toParts.length &&
    fromParts[common] === toParts[common]
  ) {
    common++;
  }

  const upCount = fromParts.length - common;
  const ups = upCount > 0 ? Array(upCount).fill("..") : ["."];
  const rest = toParts.slice(common);
  return [...ups, ...rest].join("/");
}
