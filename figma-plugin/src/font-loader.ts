import type { UIDocument, UITextStyle, UINode } from './types';

export interface FontLoadReport {
  loaded: FontName[];
  missing: Array<{family:string; style:string; fallback:string}>;
  resolved: Map<string, FontName>;
}

const regular = {family:'Inter', style:'Regular'};
const normalize = (s:string) => s.toLowerCase().replace(/[\s_-]/g,'');
const slanted = (s:string) => /italic|oblique/i.test(s);
const key = (family:string, weight:number, italic:boolean) => JSON.stringify([family,weight,italic]);

// Prefer the actual family, while recognizing static faces exposed as separate
// families, such as "Brand SemiBold" / "Regular" and "Brand" / "Demi Bold".
const suffix = /[ _-]+(thin|hairline|(?:extra|ultra)[ _-]?light|light|regular|book|medium|(?:semi|demi|extra|ultra)[ _-]?bold|bold|black|heavy)$/i;
const weights:Record<string,number> = {
  thin:100, hairline:100, extralight:200, ultralight:200, light:300, book:400, normal:400,
  regular:400, roman:400, medium:500, semibold:600, demibold:600, bold:700,
  extrabold:800, ultrabold:800, heavy:900, black:900
};

function describe(font:FontName) {
  const family=font.family.replace(/[ _-]+(italic|oblique)$/i,'');
  const match=family.match(suffix) || family.match(/(Thin|ExtraLight|UltraLight|Light|Regular|Book|Medium|SemiBold|DemiBold|ExtraBold|UltraBold|Bold|Black|Heavy)$/);
  const base=match ? family.slice(0,match.index) : family;
  const style=normalize(font.style).replace(/italic|oblique/g,'');
  const familyWeight=match && weights[normalize(match[1])];
  const weight=(familyWeight && (!style || style==='regular') ? familyWeight : weights[style]) ||
    Number(style.match(/^[1-9]00$/)?.[0]) || 400;
  return {font, label:base, base:normalize(base), family:normalize(font.family), weight,
    italic:slanted(font.style) || family!==font.family, known:!style || !!weights[style] || !!familyWeight};
}

// Older captures encode the weight inside the CSS family ("Onest Medium", 400).
function requestedWeight(family:string, style:string, weight:number) {
  return weight && weight!==400 ? weight : describe({family,style}).weight;
}

// Legacy documents may omit the font table or only store the CSS name on the layer.
function usedFonts(doc:UIDocument) {
  const fonts:UIDocument['fonts']=[];
  const indices=new Map<string,number>();
  function visit(node:UINode) {
    if (node.type==='TEXT' && node.textStyle) {
      const ts=node.textStyle;
      const source=ts.fontIndex===undefined
        ? doc.fonts.find(f=>f.family===ts.fontFamily && f.weight===ts.fontWeight && slanted(f.style)===(ts.fontStyle==='ITALIC'))
        : doc.fonts[ts.fontIndex];
      const family=ts.fontFamily || source?.family || 'Inter';
      const style=source?.style || (ts.fontStyle==='ITALIC'?'Italic':'Regular');
      const weight=requestedWeight(source?.sourceFamily || family,style,ts.fontWeight || source?.weight || 400);
      const italic=ts.fontStyle==='ITALIC' || slanted(source?.sourceFamily || family) || slanted(style);
      const id=JSON.stringify([family,weight,italic,source?.sourceFamily,source?.fallbacks,source?.platformFamily]);
      if (!indices.has(id)) {
        indices.set(id,fonts.length);
        fonts.push({...source,family,weight,style:italic && !slanted(style)?style+' Italic':style});
      }
      ts.fontIndex=indices.get(id);
    }
    node.children.forEach(visit);
  }
  visit(doc.root);
  // Cached documents are checked again at render time. Keep indices and faces in sync.
  doc.fonts=fonts;
  return fonts;
}

interface FontCheck {
  id:string;
  family:string;
  weight:number;
  italic:boolean;
  status:'available'|'nearest'|'missing';
  selected:FontName;
  approved:boolean;
}

export async function checkFonts(docs:UIDocument[], choices:Record<string,string>={}, allowFallback=false) {
  await figma.loadFontAsync(regular);
  const available=(await figma.listAvailableFontsAsync()).map(item=>describe(item.fontName));
  if (!available.some(f=>f.family==='inter' && f.font.style==='Regular')) available.push(describe(regular));
  const families=[...new Set(available.map(f=>f.font.family))].sort();
  const attempts=new Map<string,boolean>();
  const checks=new Map<string,FontCheck>();
  const reports:FontLoadReport[]=[];

  async function match(family:string,weight:number,italic:boolean,style:string) {
    const name=normalize(family);
    const base=describe({family,style:'Regular'}).base;
    const score=(face:ReturnType<typeof describe>) =>
      (face.italic===italic ? 0 : 1000) + Math.abs(face.weight-weight) +
      (face.family===name ? 0 : 2) + (face.known ? 0 : 10) +
      (normalize(face.font.style)===normalize(style) ? 0 : 1);
    const candidates=available.filter(f=>f.family===name || f.base===base).sort((a,b)=>score(a)-score(b));
    for (const face of candidates) {
      const id=JSON.stringify(face.font);
      if (!attempts.has(id)) {
        try {
          await figma.loadFontAsync(face.font);
          attempts.set(id,true);
        } catch { attempts.set(id,false); }
      }
      if (attempts.get(id)) return face;
    }
  }

  for (const doc of docs) {
    const report:FontLoadReport={loaded:[],missing:[],resolved:new Map()};
    for (const entry of usedFonts(doc)) {
      const italic=slanted(entry.style);
      const weight=entry.weight;
      const primary=entry.sourceFamily || entry.family;
      const {base:id,label:family}=describe({family:primary,style:entry.style});
      const original=await match(primary,weight,italic,entry.style);
      const choice=Object.prototype.hasOwnProperty.call(choices,id) ? choices[id] : '';
      let face=original;
      if (!face && choice) face=await match(choice,weight,italic,entry.style);
      const approved=!!original || (choice ? !!face : allowFallback);
      if (!face) {
        for (const fallback of [entry.family,...(entry.fallbacks || []),entry.platformFamily,'Inter']) {
          if (!fallback) continue;
          face=await match(fallback,weight,italic,entry.style);
          if (face) break;
        }
      }
      const selected=face?.font || regular;
      const exact=original && original.weight===weight && original.italic===italic;
      const status=!original?'missing':exact?'available':'nearest';
      checks.set(JSON.stringify([id,weight,italic,status,selected]),{id,family,weight,italic,status,selected,approved});
      report.loaded.push(selected);
      report.resolved.set(key(entry.family,weight,italic),selected);
      if (!exact) {
        const requestedStyle=describe({family,style:entry.style}).weight===weight
          ? entry.style : String(weight)+(italic?' Italic':'');
        report.missing.push({family,style:requestedStyle,fallback:selected.family+' '+selected.style});
      }
    }
    reports.push(report);
  }
  const rows=[...checks.values()];
  const blocked=[...new Set(rows.filter(r=>!r.approved).map(r=>r.family))];
  return {reports,rows,blocked,families};
}

export function resolveFontForNode(style: UITextStyle | undefined, report:FontLoadReport):FontName {
  if (!style) return regular;
  if (style.fontIndex!==undefined && report.loaded[style.fontIndex]) return report.loaded[style.fontIndex];
  return report.resolved.get(key(style.fontFamily,style.fontWeight || 400,style.fontStyle==='ITALIC')) || regular;
}
