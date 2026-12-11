import { hash, type DB } from "./db.js";

export const modes = ["light", "dark", "glass", "system"] as const;
export const fonts = ["inter", "system", "serif", "mono"] as const;
export const fontSizes = ["small", "default", "large"] as const;
export const accentPattern = /^#[0-9a-fA-F]{6}$/;

type Settings = {
  mode: string | null;
  accent: string | null;
  font: string | null;
  font_size: string | null;
};

export async function readBoardTheme(db: DB, workspaceId: string): Promise<Settings | undefined> {
  return (await db.query<Settings>("SELECT mode,accent,font,font_size FROM workspace_settings WHERE workspace_id=$1", [workspaceId])).rows[0];
}

const fontFamilies = {
  system: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  serif: 'Georgia, "Times New Roman", serif',
  mono: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
};
const fontScales = { small: 0.9, large: 1.15 };

export function boardThemeSettings(row?: Settings) {
  return {
    mode: modes.find(mode => mode === row?.mode) ?? "system",
    accent: row?.accent && accentPattern.test(row.accent) ? row.accent.toLowerCase() : null,
    font: fonts.find(font => font === row?.font) ?? "inter",
    font_size: fontSizes.find(size => size === row?.font_size) ?? "default",
  };
}

function luminance(hex: string) {
  const [r, g, b] = hex.slice(1).match(/../g)!.map(value => {
    const channel = parseInt(value, 16) / 255;
    return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
  });
  return .2126 * r + .7152 * g + .0722 * b;
}

export function boardThemeCss(row?: Settings) {
  const { accent, font, font_size } = boardThemeSettings(row);
  const variables: string[] = [];
  if (accent) {
    const light = luminance(accent);
    const white = 1.05 / (light + .05);
    const dark = (light + .05) / (luminance("#111111") + .05);
    variables.push(
      "--accent: " + accent,
      "--accent-hover: color-mix(in srgb, " + accent + " 85%, var(--text))",
      "--accent-contrast: " + (white >= dark ? "#ffffff" : "#111111"),
    );
  }
  if (font !== "inter") variables.push("--font-family: " + fontFamilies[font]);
  if (font_size !== "default") variables.push("--font-scale: " + fontScales[font_size]);
  return variables.length ? ":root:is([data-theme], :not([data-theme])) {\n  " + variables.join(";\n  ") + ";\n}\n" : "";
}

export const boardThemeVersion = (row?: Settings) =>
  hash(JSON.stringify([boardThemeCss(row), boardThemeSettings(row).mode])).slice(0, 16);
