import { checkFonts } from './font-loader';
import { renderDocument } from './renderer';
import { organize } from './organize';
import { designSystem } from './postprocess';
import type { UIDocument } from './types';

figma.showUI(__html__, { width: 460, height: 690, themeColors: true });

function imports() {
  return figma.currentPage.children.filter((node): node is FrameNode =>
    node.type === 'FRAME' && !node.locked && (node.getPluginData('html2figma') === '1' ||
      (/^📄 .+ @ \d+×\d+$/.test(node.name) && node.children.length === 1 && node.children[0].name === 'Page')));
}

function parseDocuments(value:unknown) {
  const input = typeof value === 'string' ? JSON.parse(value) : value;
  const docs: UIDocument[] = Array.isArray(input?.documents) ? input.documents : [input];
  if (!docs.length || docs.length>2) throw Error('Ожидается один или два экрана.');
  docs.forEach(validateDocument);
  return docs;
}

let busy = false;
figma.ui.onmessage = async (msg: any) => {
  if (msg.type === 'GET_TARGETS') {
    const items = imports().map((node,index) => ({
      id:node.id, label:`${index+1}. ${node.name} (x ${Math.round(node.x)}, y ${Math.round(node.y)})`
    }));
    figma.ui.postMessage({type:'TARGETS',items});
    return;
  }
  if (msg.type === 'CHECK_FONTS') {
    try {
      const {rows,blocked,families}=await checkFonts(parseDocuments(msg.doc),msg.choices);
      figma.ui.postMessage({type:'FONT_CHECK',request:msg.request,rows,blocked,families});
    } catch (error) {
      figma.ui.postMessage({type:'FONT_CHECK',request:msg.request,error:error instanceof Error ? error.message : String(error)});
    }
    return;
  }
  if (msg.type === 'RENDER_JSON') {
    if (busy) return;
    busy = true;
    const pending: FrameNode[] = [];
    const created: BaseStyle[] = [];
    try {
      const previous = msg.replaceId ? imports().find(node => node.id === msg.replaceId) : undefined;
      if (msg.replaceId && !previous) throw Error('Фрейм недоступен. Откройте плагин заново.');
      const docs=parseDocuments(msg.doc);
      const {reports,blocked}=await checkFonts(docs,msg.choices,msg.allowFallback===true);
      if (blocked.length) throw Error('В Figma недоступны шрифты: '+blocked.join(', ')+'. Выберите замену или повторите проверку.');
      let removed = 0, count = 0;
      const replacements = new Set<string>();
      for (const [index,doc] of docs.entries()) {
        figma.ui.postMessage({type:'STATUS',message:`Создаю экран ${index+1} из ${docs.length} · ${doc.viewportWidth} px…`});
        if (msg.clean) removed += organize(doc.root);
        const result = await renderDocument(doc,reports[index],index===0 ? previous : undefined);
        pending.push(result.rootFrame);
        count += result.nodeCount;
        for (const f of result.fontReport.missing) replacements.add(f.family+' '+f.style+' → '+f.fallback);
      }
      let styles=0;
      if (msg.system) {
        figma.ui.postMessage({type:'STATUS',message:'Собираю дизайн-систему…'});
        styles=await designSystem(docs,[...pending],pending,created,msg.linkText === true);
      }
      if (previous && !imports().some(node => node.id === msg.replaceId)) throw Error('Исходный фрейм изменился.');
      figma.viewport.scrollAndZoomIntoView(pending);
      if (previous) previous.remove();
      pending.length=0;
      created.length=0;
      busy=false;
      figma.closePlugin(
        `Экранов: ${docs.length}. Слоёв: ${count}. Убрано обёрток: ${removed}. Стилей: ${styles}.` +
        (replacements.size ? ' Замены: '+[...replacements].slice(0,3).join(', ') : '')
      );
    } catch (err: any) {
      busy=false;
      for (const node of pending.reverse()) if (!node.removed) node.remove();
      for (const style of created) style.remove();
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