/**
 * Variable scopes and code syntax — the metadata that decides where a
 * variable shows up in Figma's pickers and what Dev Mode prints for it.
 *
 * Pure: the plugin applies what this returns. Figma throws an opaque error for
 * a scope that does not fit the variable's type (FONT_SIZE on a COLOR), so the
 * check happens here, before anything is written, with the list that fits.
 */

export type VarType = "COLOR" | "FLOAT" | "STRING" | "BOOLEAN";

/** Which scopes Figma accepts per variable type (plugin typings, 2026-12). */
export const SCOPES_BY_TYPE: Record<VarType, readonly string[]> = {
  COLOR: ["ALL_SCOPES", "ALL_FILLS", "FRAME_FILL", "SHAPE_FILL", "TEXT_FILL", "STROKE_COLOR", "EFFECT_COLOR"],
  FLOAT: [
    "ALL_SCOPES", "TEXT_CONTENT", "CORNER_RADIUS", "WIDTH_HEIGHT", "GAP", "OPACITY", "STROKE_FLOAT",
    "EFFECT_FLOAT", "FONT_WEIGHT", "FONT_SIZE", "LINE_HEIGHT", "LETTER_SPACING", "PARAGRAPH_SPACING",
    "PARAGRAPH_INDENT",
  ],
  STRING: ["ALL_SCOPES", "TEXT_CONTENT", "FONT_FAMILY", "FONT_STYLE"],
  BOOLEAN: ["ALL_SCOPES"],
};

export type MetaResult<T> = { ok: true; value: T } | { ok: false; message: string; hint: string };

/**
 * `scopes: []` hides a variable from every picker — the usual choice for
 * primitives (blue/500) that only semantic tokens should alias.
 */
export function normalizeScopes(type: VarType, raw: unknown): MetaResult<string[]> {
  if (!Array.isArray(raw) || raw.some((s) => typeof s !== "string")) {
    return { ok: false, message: "scopes must be an array of scope names.", hint: `For ${type}: ${SCOPES_BY_TYPE[type].join(", ")}. [] hides it from every picker (primitives).` };
  }
  const allowed = SCOPES_BY_TYPE[type];
  const scopes = [...new Set((raw as string[]).map((s) => s.trim().toUpperCase()))];
  const bad = scopes.filter((s) => !allowed.includes(s));
  if (bad.length > 0) {
    return { ok: false, message: `Scope(s) ${bad.join(", ")} do not fit a ${type} variable.`, hint: `For ${type}: ${allowed.join(", ")}.` };
  }
  if (scopes.includes("ALL_SCOPES") && scopes.length > 1) {
    return { ok: false, message: "ALL_SCOPES cannot be combined with other scopes.", hint: "Pass [\"ALL_SCOPES\"] alone, or list the specific scopes." };
  }
  // Figma reads ALL_FILLS as covering the three fill scopes and rejects the mix.
  if (scopes.includes("ALL_FILLS") && scopes.some((s) => s === "FRAME_FILL" || s === "SHAPE_FILL" || s === "TEXT_FILL")) {
    return { ok: false, message: "ALL_FILLS already covers FRAME_FILL / SHAPE_FILL / TEXT_FILL.", hint: "Pass ALL_FILLS, or the specific fill scopes, not both." };
  }
  return { ok: true, value: scopes };
}

export type Platform = "WEB" | "ANDROID" | "iOS";
const PLATFORM_KEYS: Record<string, Platform> = { web: "WEB", android: "ANDROID", ios: "iOS" };

const words = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[/\s._-]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());

/** `color/primary/500` → kebab `color-primary-500`, camel `colorPrimary500`, snake `color_primary_500`. */
export function nameForms(name: string): { kebab: string; camel: string; snake: string; name: string } {
  const w = words(name);
  return {
    name: w.join("-"),
    kebab: w.join("-"),
    snake: w.join("_"),
    camel: w.map((x, i) => (i === 0 ? x : x.charAt(0).toUpperCase() + x.slice(1))).join(""),
  };
}

/**
 * codeSyntax: { WEB: "var(--{kebab})", ANDROID: "{camel}", iOS: "{camel}" }.
 * Placeholders {name}/{kebab}/{camel}/{snake} are filled from the variable
 * name, so one template serves a whole setupTokens call. `null` removes the
 * platform. Keys are case-insensitive (web/Web/WEB).
 */
export function resolveCodeSyntax(raw: unknown, varName: string): MetaResult<Array<{ platform: Platform; value: string | null }>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "codeSyntax must be an object keyed by platform.", hint: 'Example: { WEB: "var(--{kebab})", ANDROID: "{camel}", iOS: "{camel}" }.' };
  }
  const forms = nameForms(varName);
  const out: Array<{ platform: Platform; value: string | null }> = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const platform = PLATFORM_KEYS[k.toLowerCase()];
    if (!platform) {
      return { ok: false, message: `Unknown codeSyntax platform "${k}".`, hint: "Platforms: WEB, ANDROID, iOS." };
    }
    if (v === null) {
      out.push({ platform, value: null });
      continue;
    }
    if (typeof v !== "string" || v.trim() === "") {
      return { ok: false, message: `codeSyntax.${platform} must be a non-empty string (or null to remove it).`, hint: 'Placeholders: {name} {kebab} {camel} {snake}, e.g. "var(--{kebab})".' };
    }
    out.push({ platform, value: v.replace(/\{(name|kebab|camel|snake)\}/g, (_, f: keyof typeof forms) => forms[f]) });
  }
  return { ok: true, value: out };
}
