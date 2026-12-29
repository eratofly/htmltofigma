import type { UIDocument } from './types';

export interface FontLoadReport {
  loaded: Array<{ family: string; style: string }>;
  missing: Array<{ family: string; style: string; fallback: string }>;
  resolved: Record<string, { family: string; style: string }>;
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

function styleScore(style: string, weight: number, italic: boolean): number {
  const wanted = weightToStyle(weight, italic).toLowerCase();
  const value = style.toLowerCase();
  if (value.replace(/\s/g,'') === wanted.replace(/\s/g,'')) return 100;
  if (value.replace(/\s+italic$/, '') === wanted.replace(/\s+italic$/, '')) return italic === /italic/.test(value) ? 80 : 60;
  if (italic === /italic/.test(value)) return 20;
  return 0;
}

function normalizeFamily(family: string): string {
  return family.toLowerCase()
    .replace(/\b(thin|extra\s*light|light|regular|book|medium|semi\s*bold|demi\s*bold|bold|extra\s*bold|black|heavy|italic|oblique)\b/g, '')
    .replace(/\s+/g, ' ').trim();
}

export async function loadAllFonts(doc: UIDocument): Promise<FontLoadReport> {
  const report: FontLoadReport = { loaded: [], missing: [], resolved: {} };
  const seen = new Set<string>();
  // listAvailableFontsAsync lets us accept fonts whose Figma style name differs
  // from the CSS name (for example "Book" instead of "Regular").
  const available = await figma.listAvailableFontsAsync();

  // Всегда грузим Inter Regular как фолбечик
  await figma.loadFontAsync({ family: 'Inter', style: 'Regular' });

  for (const font of doc.fonts) {
    const key = `${font.family}|${font.style}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const familyFonts = available.filter(item =>
      item.fontName.family.toLowerCase() === font.family.toLowerCase() ||
      normalizeFamily(item.fontName.family) === normalizeFamily(font.family)
    );

    const italic = /italic|oblique/i.test(font.style);
    let target: FontName = { family:'Inter',style:'Regular' };
    outer: for (const family of [font.family,...(font.fallbacks || []),'Inter']) {
      const candidates = available.filter(item=>item.fontName.family.toLowerCase()===family.toLowerCase())
        .map(item=>item.fontName)
        .sort((a,b)=>styleScore(b.style,font.weight,italic)-styleScore(a.style,font.weight,italic));
      for (const candidate of candidates) {
        if (await tryLoadFont(candidate.family,candidate.style)) {
          target=candidate;
          break outer;
        }
      }
    }
    report.loaded.push(target);
    report.resolved[key] = target;
    report.resolved[`${font.family}|${weightToStyle(font.weight,italic)}`] = target;
    if (target.family.toLowerCase()!==font.family.toLowerCase() || styleScore(target.style,font.weight,italic)<100)
      report.missing.push({family:font.family,style:font.style,fallback:target.family+' '+target.style});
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

  const key = `${family}|${weightToStyle(weight, italic)}`;
  return report.resolved[key] || { family, style: weightToStyle(weight, italic) };
}
