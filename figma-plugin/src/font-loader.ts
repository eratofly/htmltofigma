import type { UIDocument } from './types';

export interface FontLoadReport {
  loaded: Array<{ family: string; style: string }>;
  missing: Array<{ family: string; style: string; fallback: string }>;
}

const FIGMA_STYLE_MAP: Record<number, string> = {
  100: 'Thin', 200: 'Extra Light', 300: 'Light',
  400: 'Regular', 500: 'Medium', 600: 'Semi Bold',
  700: 'Bold', 800: 'Extra Bold', 900: 'Black',
};

function weightToStyle(weight: number, italic: boolean): string {
  const base = FIGMA_STYLE_MAP[weight] || 'Regular';
  return italic ? `${base} Italic` : base;
}

async function tryLoadFont(family: string, style: string): Promise<boolean> {
  try {
    await figma.loadFontAsync({ family, style });
    return true;
  } catch {
    return false;
  }
}

export async function loadAllFonts(doc: UIDocument): Promise<FontLoadReport> {
  const report: FontLoadReport = { loaded: [], missing: [] };
  const seen = new Set<string>();

  // Всегда грузим Inter Regular как фолбечик
  await figma.loadFontAsync({ family: 'Inter', style: 'Regular' });

  for (const font of doc.fonts) {
    const key = `${font.family}|${font.style}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const loaded = await tryLoadFont(font.family, font.style);
    if (loaded) {
      report.loaded.push({ family: font.family, style: font.style });
    } else {
      // Пробуем другие варианты style для этой гарнитуры
      const altStyle = weightToStyle(font.weight, font.fontStyle === 'ITALIC');
      const altLoaded = await tryLoadFont(font.family, altStyle);
      if (altLoaded) {
        report.loaded.push({ family: font.family, style: altStyle });
      } else {
        // Фолбечик на Inter
        await figma.loadFontAsync({ family: 'Inter', style: 'Regular' });
        report.missing.push({
          family: font.family,
          style: font.style,
          fallback: 'Inter',
        });
      }
    }
  }

  return report;
}

export function resolveFontForNode(
  node: { fontFamily?: string; fontWeight?: number; fontStyle?: string },
  report: FontLoadReport
): { family: string; style: string } {
  const family = node.fontFamily || 'Inter';
  const weight = node.fontWeight || 400;
  const italic = node.fontStyle === 'ITALIC';

  const wasMissing = report.missing.some(m => m.family === family);
  if (wasMissing) {
    return { family: 'Inter', style: weightToStyle(weight, italic) === 'Regular' ? 'Regular' : weightToStyle(weight, false) };
  }
  return { family, style: weightToStyle(weight, italic) };
}