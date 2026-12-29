import type { UIDocument } from './types';

export interface FontLoadReport {
  loaded: FontName[];
  missing: Array<{ family: string; style: string; fallback: string }>;
  resolved: Record<string, { family: string; style: string }>;
}

const weights = ['thin','extralight','light','regular','medium','semibold','bold','extrabold','black'];
const normalize = (s:string) => s.toLowerCase().replace(/[\s_-]/g, '');
const italic = (s:string) => /italic|oblique/i.test(s);
const key = (family:string, weight:number, slanted:boolean) => JSON.stringify([family,weight,slanted]);

function distance(font:FontName, weight:number, slanted:boolean) {
  const name = normalize(font.style).replace(/italic|oblique/g,'').replace('demibold','semibold')
    .replace('ultralight','extralight').replace('heavy','black');
  const index = weights.indexOf(name || 'regular');
  const actual = index < 0 ? 400 : (index+1)*100;
  return Math.abs(weight-actual) + (italic(font.style) === slanted ? 0 : 1000) + (index < 0 ? 50 : 0);
}

function styleScore(style: string, weight: number, italic: boolean): number {
  const wanted = weightToStyle(weight, italic).toLowerCase();
  const value = style.toLowerCase();
  if (value === wanted) return 100;
  if (value.replace(/\s+italic$/, '') === wanted.replace(/\s+italic$/, '')) return italic === /italic/.test(value) ? 80 : 60;
  if (italic === /italic/.test(value)) return 20;
  return 0;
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

    const familyFonts = available.filter(item => item.fontName.family.toLowerCase() === font.family.toLowerCase());
    const italic = /italic|oblique/i.test(font.style);
    const candidate = familyFonts
      .map(item => ({ item, score: styleScore(item.fontName.style, font.weight, italic) }))
      .sort((a, b) => b.score - a.score)[0];
    const requested = { family: font.family, style: font.style };
    const target = candidate && candidate.score > 0 ? candidate.item.fontName : requested;
    if (await tryLoadFont(target.family, target.style)) {
      report.loaded.push(target);
      report.resolved[key] = target;
      report.resolved[`${font.family}|${weightToStyle(font.weight, italic)}`] = target;
    } else {
      await figma.loadFontAsync({ family: 'Inter', style: 'Regular' });
      report.missing.push({ family: font.family, style: font.style, fallback: 'Inter' });
      report.resolved[key] = { family: 'Inter', style: 'Regular' };
      report.resolved[`${font.family}|${weightToStyle(font.weight, italic)}`] = { family: 'Inter', style: 'Regular' };
    }
    report.resolved.set(id,selected);
    report.loaded.push(selected);
    if (normalize(selected.family)!==normalize(font.family) || distance(selected,font.weight,slanted)>0) {
      report.missing.push({family:font.family,style:font.style,fallback:selected.family+' '+selected.style});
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

  const key = `${family}|${weightToStyle(weight, italic)}`;
  return report.resolved[key] || { family, style: weightToStyle(weight, italic) };
}
