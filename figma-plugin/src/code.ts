import { renderDocument } from './renderer';
import { extractLocalStyles } from './postprocess';
import type { UIDocument } from './types';

figma.showUI(__html__, { width: 420, height: 560, themeColors: true });

figma.ui.onmessage = async (msg: any) => {
  if (msg.type === 'RENDER_JSON') {
    try {
      const doc: UIDocument = typeof msg.doc === 'string' ? JSON.parse(msg.doc) : msg.doc;
      validateDocument(doc);

      figma.ui.postMessage({ type: 'STATUS', status: 'rendering', message: 'Рендерю документ…' });

      const result = await renderDocument(doc);

      figma.ui.postMessage({ type: 'STATUS', status: 'postprocessing', message: 'Извлекаю стили…' });
      const styles = extractLocalStyles(result);

      figma.ui.postMessage({
        type: 'DONE',
        nodeCount: result.nodeCount,
        durationMs: result.durationMs,
        fontsLoaded: result.fontReport.loaded.length,
        fontsMissing: result.fontReport.missing.length,
        missingFonts: result.fontReport.missing.map(m => m.family),
        colorStyles: styles.colorStyles,
        textStyles: styles.textStyles,
      });

      figma.notify(
        `✅ ${result.nodeCount} нод за ${(result.durationMs / 1000).toFixed(1)}с` +
        (styles.colorStyles ? ` • ${styles.colorStyles} цветовых стилей` : '') +
        (styles.textStyles ? ` • ${styles.textStyles} текстовых стилей` : ''),
        { timeout: 4000 }
      );
    } catch (err: any) {
      figma.ui.postMessage({ type: 'ERROR', message: err.message || String(err) });
      figma.notify(`❌ ${err.message || 'Ошибка'}`, { timeout: 4000 });
    }
  }

  if (msg.type === 'FETCH_FROM_RELAY') {
    try {
      const url = `https://your-relay.example.com/download/${msg.sessionId}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Relay вернул ${res.status}`);
      const doc = await res.json();
      figma.ui.postMessage({ type: 'RELAY_OK', doc });
    } catch (err: any) {
      figma.ui.postMessage({ type: 'ERROR', message: `Relay: ${err.message}` });
    }
  }

  if (msg.type === 'CLOSE') {
    figma.closePlugin();
  }
};

function validateDocument(doc: any): void {
  if (!doc || typeof doc !== 'object') throw new Error('Документ не является объектом');
  if (!doc.root) throw new Error('Отсутствует root-нода');
  if (!doc.version) throw new Error('Отсутствует version');
  if (!doc.assets) doc.assets = {};
  if (!doc.fonts) doc.fonts = [];
  if (!doc.stats) {
    doc.stats = { nodeCount: 0, textCount: 0, imageCount: 0, assetBytes: 0 };
  }
}