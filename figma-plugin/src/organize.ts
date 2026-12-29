import type { UINode } from './types';

const names:Record<string,string> = {
  header:'Header',banner:'Header',footer:'Footer',contentinfo:'Footer',nav:'Navigation',navigation:'Navigation',
  main:'Main',section:'Section',article:'Article',aside:'Sidebar',dialog:'Dialog',button:'Button',
  a:'Link',link:'Link',form:'Form',input:'Input',textbox:'Input',label:'Label',ul:'List',ol:'List',
  list:'List',li:'List item',listitem:'List item',table:'Table',tr:'Row',td:'Cell',th:'Column header',
  h1:'Heading 1',h2:'Heading 2',h3:'Heading 3',h4:'Heading 4',heading:'Heading',p:'Paragraph',
  img:'Image',svg:'Icon',search:'Search',tab:'Tab',menu:'Menu',alert:'Alert'
};

export function organize(root: UINode) {
  let removed = 0;
  function visit(n:UINode, parent?:UINode):UINode[] {
    const tag = n.meta?.tagName || '';
    const role = n.meta?.role || '';
    const old = n.name;
    const hint = old.match(/(?:^|[-_])(card|avatar|logo|badge|sidebar|toolbar|hero|modal|search|button|btn|title|price)(?:$|[-_])/i)?.[1];
    const kind = names[role] || (hint ? hint.toLowerCase()==='btn'?'Button':hint[0].toUpperCase()+hint.slice(1).toLowerCase() : names[tag]);
    const children:UINode[] = [];
    for (const child of n.children) children.push(...visit(child,n));
    n.children = children;
    if (n.type==='TEXT') return [n];
    const empty = !n.fills.length && !n.strokes.length && !n.effects.length && !n.imageRef && !n.svg;
    if (parent && (tag==='div' || tag==='span') && !role && !kind && !n.meta?.label &&
        empty && n.type==='FRAME' && !n.rotation && n.opacity===1 && !n.clipsContent &&
        n.layoutMode==='NONE' && parent.layoutMode==='NONE' && children.length<=1 &&
        !Object.values(n.padding).some(Boolean)) {
      for (const child of children) {child.x+=n.x; child.y+=n.y;}
      removed++;
      return children;
    }
    const label = n.meta?.label || (children.length===1 ? children[0].characters?.trim().slice(0,40) : '');
    if (kind) n.name = kind + (label && label!==kind ? ' / '+label : '');
    else if (tag && tag!=='body') {
      const readable = old!==tag && !/^(css-|sc-|[a-z0-9]{10,}$)|[0-9]{4}/i.test(old);
      n.name = n.meta?.label || (readable ? old.replace(/[-_]+/g,' ') : n.layoutMode==='HORIZONTAL'?'Row':children.length>1?'Group':'Container');
    }
    return [n];
  }
  visit(root);
  return removed;
}
