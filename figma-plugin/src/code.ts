import { renderDocument } from './renderer';
import { extractLocalStyles } from './postprocess';
import type { UIDocument } from './types';

figma.showUI(__html__, { width: 420, height: 560, themeColors: true });

function imports() {
  return figma.currentPage.children.filter((node): node is FrameNode =>
    node.type === 'FRAME' && !node.locked && (node.getPluginData('html2figma') === '1' ||
      (/^📄 .+ @ \d+×\d+$/.test(node.name) && node.children.length === 1 && node.children[0].name === 'Page')));
}

figma.ui.onmessage = async (msg: any) => {
  if (msg.type === 'GET_TARGETS') {
    const items = imports().map((node,index) => ({
      id:node.id, label:`${index+1}. ${node.name} (x ${Math.round(node.x)}, y ${Math.round(node.y)})`
    }));
    figma.ui.postMessage({type:'TARGETS',items});
    return;
  }
  if (msg.type === 'RENDER_JSON') {
    let pending: FrameNode | undefined;
    try {
      const previous = msg.replaceId ? imports().find(node => node.id === msg.replaceId) : undefined;
      if (msg.replaceId && !previous) throw Error('Фрейм недоступен. Откройте плагин заново.');
      const doc: UIDocument = typeof msg.doc === 'string' ? JSON.parse(msg.doc) : msg.doc;
      validateDocument(doc);

      figma.ui.postMessage({ type: 'STATUS', status: 'rendering', message: 'Рендерю документ…' });

      const result = await renderDocument(doc,previous);
      pending = result.rootFrame;

      figma.ui.postMessage({ type: 'STATUS', status: 'postprocessing', message: 'Извлекаю стили…' });
      const styles = extractLocalStyles(result);

      if (previous && !imports().some(node => node.id === msg.replaceId)) throw Error('Исходный фрейм изменился.');
      figma.viewport.scrollAndZoomIntoView([pending]);
      if (previous) previous.remove();
      pending = undefined;
      const substitutions = result.fontReport.missing;
      const examples = substitutions.slice(0, 3).map(f => f.family + ' ' + f.style + ' → ' + f.fallback);
      figma.closePlugin(
        `Создано слоёв: ${result.nodeCount}. Стилей: ${styles.colorStyles + styles.textStyles}.` +
        (examples.length ? ` Замены шрифтов (${substitutions.length}): ${examples.join(', ')}` : '')
      );
    } catch (err: any) {
      if (pending && !pending.removed) pending.remove();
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