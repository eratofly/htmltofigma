import { mapFills } from './renderer';
import type { UIDocument, UINode } from './types';

// One catalog for the complete batch. Reuse matching local styles on repeat imports.
export async function designSystem(documents: UIDocument[], roots: FrameNode[], pending: FrameNode[], created:BaseStyle[], linkText:boolean) {
  const prefix = 'HTML2Figma/' + documents[0].url.replace(/^https?:\/\//,'').split('/')[0] + '/';
  const paints = new Map<string,PaintStyle>();
  const gradients = new Map<string,PaintStyle>();
  const types = new Map<string,TextStyle>();
  const effects = new Map<string,EffectStyle>();
  const spacing = new Map<number,number>(), radii = new Map<number,number>();
  const count = (map:Map<number,number>,value:number)=>{
    if (value>0) map.set(value,(map.get(value)||0)+1);
  };
  function scan(n:UINode) {
    for (const fill of n.fills) {
      if (fill.type==='GRADIENT_LINEAR' || fill.type==='GRADIENT_RADIAL')
        gradientStyle(mapFills([fill],n.width,n.height)[0] as GradientPaint);
    }
    for (const value of Object.values(n.padding || {})) count(spacing,value);
    count(spacing,n.itemSpacing);
    for (const r of new Set(n.cornerRadius)) count(radii,r);
    n.children.forEach(scan);
  }
  const [localPaint,localText,localEffect] = await Promise.all([
    figma.getLocalPaintStylesAsync(),figma.getLocalTextStylesAsync(),figma.getLocalEffectStylesAsync()
  ]);
  const hex = (p:SolidPaint) => '#'+[p.color.r,p.color.g,p.color.b,...((p.opacity??1)<1?[p.opacity!]:[])]
    .map(v=>Math.round(255*v).toString(16).padStart(2,'0')).join('').toUpperCase();
  const textKey = (f:FontName,size:number,line:LineHeight,letter:LetterSpacing) =>
    [f.family,f.style,size,line.unit==='AUTO'?'auto':line.value+line.unit,letter.value+letter.unit].join(' ');
  function paintStyle(p:SolidPaint) {
    const id = hex(p);
    let style = paints.get(id);
    if (!style) {
      style = localPaint.find(s=>s.name.startsWith(prefix) && s.paints.length===1 &&
        s.paints[0].type==='SOLID' && s.paints[0].visible!==false && hex(s.paints[0])===id);
      if (!style) {
        style=figma.createPaintStyle(); created.push(style);
        style.name=prefix+'Colors/'+id; style.paints=[p];
      }
      paints.set(id,style);
    }
    return style;
  }
  function gradientKey(p:GradientPaint) {
    return JSON.stringify([p.type,p.gradientTransform,p.gradientStops.map(s=>[s.position,s.color.r,s.color.g,s.color.b,s.color.a])],
      (_,value)=>typeof value==='number'?Math.round(value*10000)/10000:value);
  }
  function gradientStyle(p:GradientPaint) {
    const key=gradientKey(p);
    let style=gradients.get(key);
    if (!style) {
      style=localPaint.find(s=>s.name.startsWith(prefix+'Gradients/') && s.paints.length===1 &&
        s.paints[0].type===p.type && gradientKey(s.paints[0] as GradientPaint)===key);
      if (!style) {
        style=figma.createPaintStyle(); created.push(style);
        style.name=prefix+'Gradients/'+(p.type==='GRADIENT_LINEAR'?'Linear':'Radial')+' '+(localPaint.length+gradients.size+1);
        style.paints=[p];
      }
      gradients.set(key,style);
    }
    return style;
  }
  async function visit(n:SceneNode) {
    if (n.type==='TEXT' && typeof n.fontSize==='number' && n.fontName!==figma.mixed &&
        n.lineHeight!==figma.mixed && n.letterSpacing!==figma.mixed) {
      const id=textKey(n.fontName,n.fontSize,n.lineHeight,n.letterSpacing);
      let style=types.get(id);
      if (!style) {
        style=localText.find(s=>s.name.startsWith(prefix) && textKey(s.fontName,s.fontSize,s.lineHeight,s.letterSpacing)===id);
        if (!style) {
          style=figma.createTextStyle(); created.push(style);
          style.name=prefix+'Type/'+id; style.fontName=n.fontName; style.fontSize=n.fontSize;
          style.lineHeight=n.lineHeight; style.letterSpacing=n.letterSpacing;
        }
        types.set(id,style);
      }
      if (linkText) await n.setTextStyleIdAsync(style.id);
    }
    if ('fills' in n && Array.isArray(n.fills) && n.fills.length===1) {
      const p=n.fills[0];
      if (p.type==='SOLID' && p.visible!==false && p.opacity!==0) await n.setFillStyleIdAsync(paintStyle(p).id);
    }
    if ('strokes' in n && n.strokes.length===1) {
      const p=n.strokes[0];
      if (p.type==='SOLID' && p.visible!==false && p.opacity!==0) await n.setStrokeStyleIdAsync(paintStyle(p).id);
    }
    if ('effects' in n && n.effects.length) {
      const id=JSON.stringify(n.effects);
      let style=effects.get(id);
      if (!style) {
        style=localEffect.find(s=>s.name.startsWith(prefix) && JSON.stringify(s.effects)===id);
        if (!style) {
          style=figma.createEffectStyle(); created.push(style);
          style.name=prefix+'Effects/'+n.effects[0].type+' '+(localEffect.length+effects.size+1);
          style.effects=n.effects;
        }
        effects.set(id,style);
      }
      await n.setEffectStyleIdAsync(style.id);
    }
    if ('children' in n) for (const child of n.children) await visit(child);
  }
  documents.forEach(d=>scan(d.root));
  for (const root of roots) for (const child of root.children) await visit(child);

  const board=figma.createFrame();
  pending.push(board);
  figma.currentPage.appendChild(board);
  board.name='Design System / '+prefix.split('/')[1];
  board.x=Math.max(...figma.currentPage.children.filter(n=>n.id!==board.id).map(n=>n.x+n.width))+120;
  board.y=roots[0].y;
  const ink={r:0.09,g:0.1,b:0.17};
  const label=(chars:string,x:number,y:number,size=14)=>{
    const text=figma.createText();
    board.appendChild(text);
    text.fontName={family:'Inter',style:'Regular'};
    text.fontSize=size; text.characters=chars; text.x=x; text.y=y;
    text.fills=[{type:'SOLID',color:ink}];
    return text;
  };
  let y=40;
  label('Design System',40,y,34); y+=55;
  label(documents.map(d=>d.viewportWidth+' px').join('   /   '),40,y); y+=48;
  function heading(title:string) {label(title,40,y,22); y+=44;}
  function sample(x:number,w:number,h:number) {
    const rect=figma.createRectangle(); board.appendChild(rect);
    rect.x=x; rect.y=y; rect.resize(w,h); rect.cornerRadius=6;
    rect.fills=[{type:'SOLID',color:{r:0.32,g:0.26,b:0.84}}];
    return rect;
  }
  let i=0;
  if (paints.size) {
    heading('Colors · '+paints.size);
    for (const [id,style] of paints) {
      const x=40+(i%6)*144;
      const rect=sample(x,126,56);
      rect.strokes=[{type:'SOLID',color:ink,opacity:0.12}];
      await rect.setFillStyleIdAsync(style.id);
      label(id,x,y+65);
      if (++i%6===0) y+=108;
    }
    if (i%6) y+=108;
  }
  if (gradients.size) {
    heading('Gradients · '+gradients.size);
    i=0;
    for (const style of gradients.values()) {
      const x=40+(i%3)*288;
      const rect=sample(x,266,72);
      await rect.setFillStyleIdAsync(style.id);
      label(style.name.split('/').pop()!,x,y+80);
      if (++i%3===0) y+=118;
    }
    if (i%3) y+=118;
  }
  if (types.size) {
    heading('Typography · '+types.size);
    for (const style of [...types.values()].sort((a,b)=>b.fontSize-a.fontSize)) {
      // A single editable sample prevents selecting a caption in a different font.
      const line=style.lineHeight;
      const height=line.unit==='AUTO'?'Auto':String(+line.value.toFixed(2))+(line.unit==='PERCENT'?'%':'');
      const name=style.fontName.family+' '+style.fontName.style+' · '+style.fontSize+'/'+height;
      const demo=figma.createText();
      board.appendChild(demo);
      demo.name=name;
      demo.fontName=style.fontName;
      demo.fontSize=style.fontSize;
      demo.lineHeight=style.lineHeight;
      demo.letterSpacing=style.letterSpacing;
      demo.characters=name+'  ·  Aa Бб 0123';
      demo.fills=[{type:'SOLID',color:ink}];
      if (linkText) await demo.setTextStyleIdAsync(style.id);
      demo.textAutoResize='WIDTH_AND_HEIGHT';
      demo.x=40; demo.y=y;
      y+=Math.max(demo.height,style.fontSize)+26;
    }
  }
  for (const [title,map] of [['Spacing',spacing],['Corner radius',radii]] as const) {
    if (!map.size) continue;
    heading(title);
    for (const [v,freq] of [...map].sort((a,b)=>a[0]-b[0])) {
      label(Math.round(v*100)/100+' px  × '+freq,40,y+6);
      if (map===spacing) sample(210,Math.min(v,660),16).cornerRadius=0;
      else sample(210,78,32).cornerRadius=Math.min(v,16);
      y+=46;
    }
    y+=18;
  }
  if (effects.size) {
    heading('Effects');
    for (const style of effects.values()) {
      label(style.name.slice((prefix+'Effects/').length),40,y+12);
      const rect=sample(300,144,42);
      rect.fills=[{type:'SOLID',color:{r:1,g:1,b:1}}];
      await rect.setEffectStyleIdAsync(style.id);
      y+=80;
    }
  }
  board.resize(Math.max(930,...board.children.map(n=>n.x+n.width+40)),y+32);
  return paints.size+gradients.size+types.size+effects.size;
}
