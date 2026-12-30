import type { UINode, UIDocument, UIFill, UIEffect } from './types';
import { resolveFontForNode, type FontLoadReport } from './font-loader';

export interface RenderResult {
  rootFrame: FrameNode;
  nodeCount: number;
  fontReport: FontLoadReport;
  durationMs: number;
}

// ─── Утилиты ───

function rgba(c: { r: number; g: number; b: number; a: number }): RGB {
  return { r: c.r, g: c.g, b: c.b };
}

async function makeImagePaint(dataUrl: string): Promise<ImagePaint> {
  const commaIdx = dataUrl.indexOf(',');
  const isBase64 = dataUrl.startsWith('data:') && commaIdx > -1;

  let bytes: Uint8Array;
  if (isBase64) {
    const b64 = dataUrl.slice(commaIdx + 1);
    bytes = figma.base64Decode(b64);
  } else {
    // URL — скачиваем через fetch (разрешён в manifest)
    const res = await fetch(dataUrl);
    const buf = await res.arrayBuffer();
    bytes = new Uint8Array(buf);
  }

  const image = figma.createImage(bytes);
  return { type: 'IMAGE', scaleMode: 'FILL', imageHash: image.hash };
}

export function mapFills(fills: UIFill[], width:number, height:number): Paint[] {
  return fills.map(f => {
    if (f.type === 'SOLID') {
      return {
        type: 'SOLID' as const,
        color: rgba(f.color),
        opacity: f.color.a * (f.opacity ?? 1),
      };
    }
    if (f.type === 'GRADIENT_RADIAL') {
      const sx=0.5/f.rx,sy=0.5/f.ry;
      return {type:'GRADIENT_RADIAL',gradientStops:f.stops,
        gradientTransform:[[sx,0,0.5-sx*f.cx],[0,sy,0.5-sy*f.cy]]} as GradientPaint;
    }
    if (f.type === 'GRADIENT_LINEAR') {
      // Project normalized frame coordinates onto the CSS gradient line.
      const rad=(f.angle ?? 180)*Math.PI/180;
      const x=width*Math.sin(rad), y=-height*Math.cos(rad);
      const length=Math.abs(x)+Math.abs(y) || 1;
      const a=x/length,b=y/length;
      return {type:'GRADIENT_LINEAR',gradientStops:f.stops,
        gradientTransform:[[a,b,(1-a-b)/2],[-b,a,(1+b-a)/2]]} as GradientPaint;
    }
    if (f.type === 'IMAGE') {
      // Заполним асинхронно в buildNode
      return { type: 'SOLID' as const, color: { r: 0, g: 0, b: 0 }, opacity: 0 };
    }
    return { type: 'SOLID' as const, color: { r: 1, g: 1, b: 1 }, opacity: 0 };
  });
}

function mapEffects(effects: UIEffect[]): Effect[] {
  return effects.map(e => {
    if (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW') {
      return {
        type: e.type,
        color: { ...rgba(e.color), a: e.color.a },
        offset: e.offset,
        radius: e.radius,
        spread: e.spread || 0,
        visible: true,
        blendMode: 'NORMAL',
      } as Effect;
    }
    return {
      type: e.type,
      blurType: 'NORMAL',
      radius: e.radius,
      visible: true,
    } as Effect;
  });
}

// ─── Построение ноды ───

async function buildNode(
  node: UINode,
  parent: (BaseNode & ChildrenMixin),
  assets: Record<string, string>,
  fontReport: FontLoadReport,
  counters: { nodes: number, paints: Map<string,ImagePaint>, gradientImages?:Record<string,string>, index:number }
): Promise<SceneNode | null> {
  if (!node.visible) return null;

  counters.nodes++;
  if (counters.nodes % 150 === 0) {
    figma.ui.postMessage({type:'STATUS',message:`Создано слоёв ${counters.nodes}…`});
    await new Promise(resolve=>setTimeout(resolve,0));
  }
  async function paintFor(ref:string) {
    const cached=counters.paints.get(ref);
    if (cached) return cached;
    const paint=await makeImagePaint(assets[ref]);
    counters.paints.set(ref,paint);
    return paint;
  }

  if (node.type === 'VECTOR' && node.svg) {
    try {
      const icon = figma.createNodeFromSvg(node.svg);
      parent.appendChild(icon);
      icon.name = node.name;
      icon.x = node.x;
      icon.y = node.y;
      icon.opacity = node.opacity;
      icon.resize(Math.max(1,node.width),Math.max(1,node.height));
      applyLayoutSizing(icon,node);
      return icon;
    } catch (error) {
      console.warn('SVG import failed',node.name,error);
      return null;
    }
  }

  // ─── TEXT ───
  if (node.type === 'TEXT') {
    const text = figma.createText();
    const ts = node.textStyle;
    const font = resolveFontForNode(ts, fontReport);

    try {
      text.fontName = { family: font.family, style: font.style };
    } catch {
      text.remove();
      throw Error(`Figma не смогла применить ${font.family} ${font.style}. Проверьте доступность шрифта.`);
    }

    text.characters = node.characters || '';
    text.fontSize = ts?.fontSize || 16;

    if (ts?.lineHeight && ts.lineHeight.unit === 'PIXELS' && ts.lineHeight.value) {
      text.lineHeight = { value: ts.lineHeight.value, unit: 'PIXELS' };
    } else if (ts?.lineHeight && ts.lineHeight.unit === 'PERCENT' && ts.lineHeight.value) {
      text.lineHeight = { value: ts.lineHeight.value, unit: 'PERCENT' };
    } else {
      text.lineHeight = { unit: 'AUTO' };
    }

    if (ts?.letterSpacing) {
      text.letterSpacing = { value: ts.letterSpacing, unit: 'PIXELS' };
    }

    if (ts?.textDecoration) text.textDecoration=ts.textDecoration;
    text.textAlignHorizontal = ts?.textAlignHorizontal || 'LEFT';
    text.textAlignVertical = ts?.textAlignVertical || 'TOP';

    const solidFill = node.fills.find(f => f.type === 'SOLID');
    if (solidFill && solidFill.type === 'SOLID') {
      text.fills = [{ type: 'SOLID', color: rgba(solidFill.color), opacity: solidFill.color.a }];
    }

    // Measure using the actual Figma font. Even a fractional width difference
    // can wrap the last digit of a browser line in a fixed-size text layer.
    const lineHeight = ts?.lineHeight?.unit === 'PIXELS' ? ts.lineHeight.value : ts?.fontSize;
    const single = !text.characters.includes('\n') && lineHeight && node.height <= lineHeight * 1.25;
    let width = node.width;
    if (node.measuredLines || single) {
      text.textAutoResize = 'WIDTH_AND_HEIGHT';
      width = Math.max(width, Math.ceil(text.width + 0.1));
    }
    const offset = text.textAlignHorizontal === 'CENTER' ? 0.5 : text.textAlignHorizontal === 'RIGHT' ? 1 : 0;
    text.x = node.x - (width - node.width) * offset;
    text.y = node.y;
    text.textAutoResize = 'NONE';
    text.resize(Math.max(1, width), Math.max(1, node.height));
    text.name = node.name;
    text.opacity = node.opacity;

    parent.appendChild(text);
    applyLayoutSizing(text, node);
    return text;
  }

  // ─── IMAGE ───
  if (node.type === 'IMAGE' && node.imageRef) {
    const rect = figma.createRectangle();
    rect.x = node.x;
    rect.y = node.y;
    rect.resize(Math.max(1, node.width), Math.max(1, node.height));
    rect.name = node.name;
    rect.opacity = node.opacity;
    applyCorners(rect, node.cornerRadius);

    const dataUrl = assets[node.imageRef];
    if (dataUrl) {
      try {
        const paint = await paintFor(node.imageRef);
        rect.fills = [paint];
      } catch (e) {
        console.warn('Image failed', node.imageRef, e);
        rect.fills = [{ type: 'SOLID', color: { r: 0.9, g: 0.9, b: 0.9 } }];
      }
    } else {
      rect.fills = [{ type: 'SOLID', color: { r: 0.95, g: 0.95, b: 0.95 } }];
    }

    parent.appendChild(rect);
    applyLayoutSizing(rect, node);
    return rect;
  }

  // ─── FRAME / GROUP ───
  const frame = figma.createFrame();
  frame.x = node.x;
  frame.y = node.y;
  frame.resize(Math.max(1, node.width), Math.max(1, node.height));
  frame.name = node.name;
  frame.opacity = node.opacity;
  frame.rotation = node.rotation || 0;
  frame.clipsContent = node.clipsContent;

  // Fills (с асинхронной подгрузкой картинок)
  const paints = mapFills(node.fills,node.width,node.height);
  for (let i = 0; i < node.fills.length; i++) {
    const f = node.fills[i];
    const png=counters.gradientImages?.[counters.index+'/'+node.id+'/'+i];
    if (png && (f.type==='GRADIENT_LINEAR' || f.type==='GRADIENT_RADIAL') && png.startsWith('data:image/png;base64,')) {
      try { paints[i]=await makeImagePaint(png); } catch { /* Keep the native gradient. */ }
    }
    if (f.type === 'IMAGE' && assets[f.imageRef]) {
      try {
        paints[i] = { ...await paintFor(f.imageRef), scaleMode: f.scaleMode };
      } catch { /* Leave a failed background transparent. */ }
    }
  }
  frame.fills = paints.filter(p=>p.opacity!==0);

  // Strokes
  if (node.strokes.length > 0) {
    const s = node.strokes[0];
    frame.strokes = [{ type: 'SOLID', color: rgba(s.color), opacity: s.color.a }];
    frame.strokeWeight = s.weight;
    frame.strokeAlign = s.align;
  } else {
    frame.strokes = [];
  }

  // Effects
  frame.effects = mapEffects(node.effects);

  // Corners
  applyCorners(frame, node.cornerRadius);

  // Auto Layout
  if (node.layoutMode !== 'NONE') {
    frame.layoutMode = node.layoutMode;
    frame.primaryAxisSizingMode = 'FIXED';
    frame.counterAxisSizingMode = 'FIXED';
    frame.resize(Math.max(1,node.width),Math.max(1,node.height));
    frame.primaryAxisAlignItems = node.primaryAxisAlign === 'SPACE_BETWEEN'
      ? 'SPACE_BETWEEN'
      : node.primaryAxisAlign;
    frame.counterAxisAlignItems = node.counterAxisAlign === 'SPACE_BETWEEN' ? 'MIN' : node.counterAxisAlign;
    frame.itemSpacing = node.itemSpacing;
    frame.paddingTop = node.padding.top;
    frame.paddingRight = node.padding.right;
    frame.paddingBottom = node.padding.bottom;
    frame.paddingLeft = node.padding.left;
  }

  parent.appendChild(frame);

  // Дети
  const placed: Array<{source:UINode, layer:SceneNode}> = [];
  for (const child of node.children) {
    const layer = await buildNode(child, frame, assets, fontReport, counters);
    if (layer && node.layoutMode !== 'NONE') placed.push({source:child,layer});
  }

  applyLayoutSizing(frame, node);
  // A fallback font or pixel rounding can move every following icon.
  // Keep Auto Layout only where the actual Figma positions agree with the DOM.
  if (node.layoutMode !== 'NONE' && (placed.length !== node.children.length ||
      placed.some(({source,layer}) => Math.abs(layer.x-source.x)>0.5 || Math.abs(layer.y-source.y)>0.5))) {
    frame.layoutMode = 'NONE';
    frame.resize(Math.max(1,node.width),Math.max(1,node.height));
    for (const {source,layer} of placed) {
      layer.x=source.x;
      layer.y=source.y;
    }
  }
  return frame;
}

function applyCorners(node: RectangleNode | FrameNode, r: [number, number, number, number]): void {
  if (r[0] === r[1] && r[1] === r[2] && r[2] === r[3]) {
    node.cornerRadius = r[0];
  } else {
    node.topLeftRadius = r[0];
    node.topRightRadius = r[1];
    node.bottomRightRadius = r[2];
    node.bottomLeftRadius = r[3];
  }
}

function applyLayoutSizing(node: SceneNode, ir: UINode): void {
  if (!('layoutSizingHorizontal' in node)) return;
  const parent = node.parent;
  const autoLayout = parent?.type === 'FRAME' &&
    (parent.layoutMode === 'HORIZONTAL' || parent.layoutMode === 'VERTICAL');
  if (autoLayout && ir.layoutPositioning === 'ABSOLUTE') {
    node.layoutPositioning = 'ABSOLUTE';
  }
  const canFill = autoLayout && node.layoutPositioning !== 'ABSOLUTE';
  const canHug = node.type === 'TEXT' || (node.type === 'FRAME' && node.layoutMode !== 'NONE');
  const sizing = (mode: UINode['layoutSizingH']) => {
    if (mode === 'FILL' && canFill) return 'FILL';
    if (mode === 'HUG' && canHug) return 'HUG';
    return 'FIXED';
  };
  node.layoutSizingHorizontal = sizing(ir.layoutSizingH);
  node.layoutSizingVertical = sizing(ir.layoutSizingV);
}

// ─── Публичный API ───

export async function renderDocument(doc: UIDocument, fontReport:FontLoadReport, previous?: FrameNode, gradientImages?:Record<string,string>, index=0): Promise<RenderResult> {
  const start = Date.now();
  const counters = { nodes: 0, paints:new Map<string,ImagePaint>(), gradientImages,index };


  figma.notify(`⏳ Рендерю ${doc.stats.nodeCount} нод…`);

  // Корневой фрейм = viewport страницы
  const page = figma.currentPage;
  const rightmost = page.children.reduce<SceneNode | undefined>((right,node) =>
    !right || node.x + node.width > right.x + right.width ? node : right, undefined);
  const root = figma.createFrame();
  try {
    root.setPluginData('html2figma','1');
    root.x = previous ? previous.x : rightmost ? rightmost.x + rightmost.width + 120 : 0;
    root.y = previous ? previous.y : rightmost ? rightmost.y : 0;
    root.name = `📄 ${safeHostname(doc.url)} @ ${doc.viewportWidth}×${doc.viewportHeight}`;
    root.resize(doc.viewportWidth, doc.viewportHeight);
    root.fills = [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }];
    root.clipsContent = true;
    root.layoutMode = 'NONE';

    if (previous) page.insertChild(page.children.indexOf(previous),root);
    else page.appendChild(root);

    await buildNode(doc.root, root, doc.assets, fontReport, counters);

    return {
      rootFrame: root,
      nodeCount: counters.nodes,
      fontReport,
      durationMs: Date.now() - start,
    };
  } catch (error) {
    if (!root.removed) root.remove();
    throw error;
  }
}

function safeHostname(url: string): string {
  try { return new URL(url).hostname; } catch { return 'page'; }
}
