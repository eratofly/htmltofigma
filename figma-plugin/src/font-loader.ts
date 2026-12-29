import type { UIDocument } from './types';

export interface FontLoadReport {
  loaded: FontName[];
  missing: Array<{ family: string; style: string; fallback: string }>;
  resolved: Map<string, FontName>;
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

export async function loadAllFonts(doc: UIDocument): Promise<FontLoadReport> {
  const report: FontLoadReport = { loaded: [], missing: [], resolved: new Map() };
  const regular = {family:'Inter',style:'Regular'};
  await figma.loadFontAsync(regular);
  const families = new Map<string,FontName[]>();
  for (const {fontName} of await figma.listAvailableFontsAsync()) {
    const id = normalize(fontName.family);
    if (!families.has(id)) families.set(id,[]);
    families.get(id)!.push(fontName);
  }
  for (const font of doc.fonts) {
    const slanted = italic(font.style);
    const id = key(font.family,font.weight,slanted);
    if (report.resolved.has(id)) continue;
    let selected = regular;
    const names = new Set([font.family,...(font.fallbacks || []),'Inter']);
    outer: for (const name of names) {
      const candidates = [...(families.get(normalize(name)) || [])];
      const score = (f:FontName) => normalize(f.style) === normalize(font.style) ? -1 : distance(f,font.weight,slanted);
      candidates.sort((a,b)=>score(a)-score(b));
      for (const candidate of candidates) {
        try {
          await figma.loadFontAsync(candidate);
          selected = candidate;
          break outer;
        } catch { /* A listed font may be unavailable locally. */ }
      }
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
): FontName {
  return report.resolved.get(key(node.fontFamily || 'Inter', node.fontWeight || 400, node.fontStyle==='ITALIC'))
    || {family:'Inter',style:'Regular'};
}
