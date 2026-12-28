import type { RenderResult } from './renderer';

interface ColorKey {
  r: number; g: number; b: number; a: number;
}

function colorKey(c: RGB | RGBA): string {
  const r = Math.round((c.r as number) * 255);
  const g = Math.round((c.g as number) * 255);
  const b = Math.round((c.b as number) * 255);
  const a = 'a' in c ? Math.round((c.a as number) * 100) : 100;
  return `${r},${g},${b},${a}`;
}

function colorName(c: RGB | RGBA): string {
  const r = Math.round((c.r as number) * 255);
  const g = Math.round((c.g as number) * 255);
  const b = Math.round((c.b as number) * 255);
  return `Color/${r}-${g}-${b}`;
}

export function extractLocalStyles(result: RenderResult): {
  colorStyles: number;
  textStyles: number;
} {
  const colorMap = new Map<string, { paint: Paint; name: string; style: PaintStyle | null }>();
  const textStylesCreated = new Set<string>();
  let colorStylesCount = 0;
  let textStylesCount = 0;

  const walk = (node: SceneNode) => {
    // Цвета из fills
    if ('fills' in node && Array.isArray((node as any).fills)) {
      for (const fill of (node as any).fills) {
        if (fill.type === 'SOLID' && fill.visible !== false) {
          const key = colorKey(fill.color);
          if (!colorMap.has(key)) {
            const style = figma.createPaintStyle();
            style.name = colorName(fill.color);
            style.paints = [fill];
            colorMap.set(key, { paint: fill, name: style.name, style });
            colorStylesCount++;
          }
        }
      }
    }

    // Текстовые стили
    if (node.type === 'TEXT') {
      const text = node as TextNode;
      const font = text.fontName as FontName;
      const size = text.fontSize;
      if (typeof size === 'number') {
        const key = `${font.family}|${font.style}|${size}`;
        if (!textStylesCreated.has(key)) {
          const style = figma.createPaintStyle; // нет, это для paint
          const ts = figma.createTextStyle();
          ts.name = `Type/${font.family} ${font.style} ${size}`;
          ts.fontName = font;
          ts.fontSize = size;
          const lh = text.lineHeight;
          if (lh && (lh as any).unit === 'PIXELS') {
            ts.lineHeight = { value: (lh as any).value, unit: 'PIXELS' };
          }
          textStylesCreated.add(key);
          textStylesCount++;
        }
      }
    }

    if ('children' in node) {
      for (const child of (node as any).children) walk(child);
    }
  };

  walk(result.rootFrame);

  return { colorStyles: colorStylesCount, textStyles: textStylesCount };
}