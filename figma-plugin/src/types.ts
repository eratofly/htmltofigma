// Скопировано из packages/shared/src/types.ts
// В продакшене — импорт через workspace

export type UINodeType = 'FRAME' | 'TEXT' | 'IMAGE' | 'VECTOR' | 'GROUP';
export type LayoutMode = 'HORIZONTAL' | 'VERTICAL' | 'NONE';
export type AxisAlign = 'MIN' | 'CENTER' | 'MAX' | 'SPACE_BETWEEN';
export type LayoutSizing = 'FIXED' | 'HUG' | 'FILL';
export type LayoutPositioning = 'AUTO' | 'ABSOLUTE';
export type TextAlignH = 'LEFT' | 'CENTER' | 'RIGHT' | 'JUSTIFIED';
export type TextAlignV = 'TOP' | 'CENTER' | 'BOTTOM';

export interface UIColor { r: number; g: number; b: number; a: number; }
export type UICornerRadius = [number, number, number, number];

export interface UIPadding { top: number; right: number; bottom: number; left: number; }

export type UIFill =
  | { type: 'SOLID'; color: UIColor; opacity?: number }
  | { type: 'IMAGE'; imageRef: string; scaleMode: 'FILL' | 'FIT' }
  | { type: 'GRADIENT_RADIAL'; cx:number; cy:number; rx:number; ry:number; stops: Array<{ position: number; color: UIColor }> }
  | { type: 'GRADIENT_LINEAR'; angle?: number; stops: Array<{ position: number; color: UIColor }> };

export interface UIStroke {
  type: 'SOLID';
  color: UIColor;
  weight: number;
  align: 'INSIDE' | 'OUTSIDE' | 'CENTER';
}

export type UIEffect =
  | { type: 'DROP_SHADOW' | 'INNER_SHADOW'; color: UIColor; offset: { x: number; y: number }; radius: number; spread: number }
  | { type: 'LAYER_BLUR' | 'BACKGROUND_BLUR'; radius: number };

export interface UITextStyle {
  fontIndex?: number;
  fontFamily: string;
  fontWeight: number;
  fontStyle: 'NORMAL' | 'ITALIC';
  fontSize: number;
  lineHeight: { unit: 'PIXELS' | 'PERCENT' | 'AUTO'; value?: number };
  letterSpacing: number;
  textDecoration?: 'UNDERLINE';
  textAlignHorizontal: TextAlignH;
  textAlignVertical: TextAlignV;
}

export interface UINode {
  id: string;
  type: UINodeType;
  name: string;
  x: number; y: number; width: number; height: number;
  rotation: number;
  visible: boolean;
  opacity: number;
  fills: UIFill[];
  strokes: UIStroke[];
  effects: UIEffect[];
  cornerRadius: UICornerRadius;
  clipsContent: boolean;
  layoutMode: LayoutMode;
  primaryAxisAlign: AxisAlign;
  counterAxisAlign: AxisAlign;
  itemSpacing: number;
  padding: UIPadding;
  layoutSizingH: LayoutSizing;
  layoutSizingV: LayoutSizing;
  layoutPositioning: LayoutPositioning;
  characters?: string;
  measuredLines?: boolean;
  textStyle?: UITextStyle;
  imageRef?: string;
  vectorPath?: string;
  svg?: string;
  children: UINode[];
  meta?: { role?: string; label?: string; tagName?: string; className?: string; htmlId?: string };
}

export interface UIFontEntry {
  sourceFamily?: string;
  platformFamily?: string;
  fallbacks?: string[];
  family: string;
  style: string;
  weight: number;
}

export interface UIDocument {
  version: string;
  url: string;
  capturedAt: string;
  viewportWidth: number;
  viewportHeight: number;
  root: UINode;
  assets: Record<string, string>;
  fonts: UIFontEntry[];
  stats: { nodeCount: number; textCount: number; imageCount: number; assetBytes: number };
}