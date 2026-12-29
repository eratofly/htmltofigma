import type { UIDocument, UINode, UIColor, UIFontEntry } from '../../figma-plugin/src/types'

// Chrome serializes this function into the isolated world. Keep helpers inside.
export async function capture(full: boolean): Promise<{doc: UIDocument, skipped:number, limited:boolean} | {error:string}> {
  const restore: Array<() => void> = []
  try {
    const html = document.documentElement
    const pageHeight = () => Math.max(innerHeight, html.scrollHeight, document.scrollingElement?.scrollHeight ?? 0)
    const pause = (ms:number) => new Promise<void>(resolve => setTimeout(resolve, ms))
    let limited = false
    const deadline = Date.now() + 15000

    // A dashboard can have a stationary document and its own scrolling content pane.
    function mainPane() {
      let best: HTMLElement | undefined
      let score = 0
      for (const el of [document.body, ...document.body.querySelectorAll<HTMLElement>('*')]) {
        if (el === document.scrollingElement || el.clientHeight < innerHeight*0.4 ||
            el.clientWidth < innerWidth*0.35 || el.scrollHeight <= el.clientHeight+2) continue
        if (!['scroll','auto','overlay'].includes(getComputedStyle(el).overflowY)) continue
        const rect = el.getBoundingClientRect()
        const visibleWidth = Math.max(0, Math.min(rect.right,innerWidth)-Math.max(0,rect.left))
        const visibleHeight = Math.max(0, Math.min(rect.bottom,innerHeight)-Math.max(0,rect.top))
        if (visibleWidth*visibleHeight > score) {
          score = visibleWidth*visibleHeight
          best = el
        }
      }
      return best
    }

    async function preload(pane?:HTMLElement) {
      const target = pane ?? window
      const start = pane ? pane.scrollTop : scrollY
      const move = (top:number) => target.scrollTo({top,behavior:'instant'})
      const position = () => pane ? pane.scrollTop : scrollY
      const size = () => pane ? pane.clientHeight : innerHeight
      const end = () => Math.max(0,(pane ? pane.scrollHeight : pageHeight())-size())
      restore.push(() => move(start))
      move(0)
      await pause(100)
      while (true) {
        const y = position()
        if (y >= end()-1) {
          // Intersection observers may append another batch at the bottom.
          await pause(400)
          if (position() >= end()-1) break
        }
        if (Date.now() >= deadline) { limited = true; break }
        move(Math.min(end(),position()+Math.max(1,Math.floor(size()*0.85))))
        await pause(120)
        if (position() <= y && position() < end()-1) { limited = true; break }
      }
      move(0)
      await pause(120)
    }

    let pane:HTMLElement | undefined
    if (full) {
      if (pageHeight() > innerHeight || scrollY) await preload()
      if (pageHeight() <= innerHeight+16) {
        pane = mainPane()
        if (pane) await preload(pane)
      }
      const pending = Array.from(document.images).filter(img => !img.complete && typeof img.decode === 'function')
      await Promise.race([Promise.allSettled([document.fonts?.ready, ...pending.map(img=>img.decode())]),pause(1200)])
    }
    const expanded = new Set<Element>()
    for (let el:Element|null = pane ?? null; el; el=el.parentElement) expanded.add(el)
    const extra = pane ? Math.max(0,pane.scrollHeight-pane.clientHeight) : 0
    const width = full ? Math.max(innerWidth,html.scrollWidth,document.scrollingElement?.scrollWidth ?? 0) : innerWidth
    const height = full ? pageHeight()+extra : innerHeight
    const area = new DOMRect(full ? -scrollX : 0, full ? -scrollY : 0, width, height)
    const stats = {nodeCount:0, textCount:0, imageCount:0, assetBytes:0}
    const fonts = new Map<string, UIFontEntry>()
    const assets: Record<string,string> = {}
    const refs = new Map<string,string>()
    let skipped = 0
    const px = (value:string) => parseFloat(value) || 0
    const colors = new Map<string, UIColor>()
    let context: CanvasRenderingContext2D | null | undefined
    function color(value:string): UIColor {
      const transparent = {r:0,g:0,b:0,a:0}
      if (!value || value === 'transparent') return transparent
      const cached = colors.get(value)
      if (cached) return cached
      let result: UIColor
      if (/^rgba?\([\d., ]+\)$/.test(value)) {
        const [r,g,b,a=1] = value.match(/[\d.]+/g)!.map(Number)
        result = {r:r/255,g:g/255,b:b/255,a}
      } else {
        // Modern CSS colors such as oklch() need conversion to Figma's sRGB.
        if (typeof CSS === 'undefined' || !CSS.supports('color',value)) return transparent
        context ??= document.createElement('canvas').getContext('2d',{willReadFrequently:true})
        if (!context) return transparent
        context.clearRect(0,0,1,1)
        context.fillStyle = value
        context.fillRect(0,0,1,1)
        const [r,g,b,a] = context.getImageData(0,0,1,1).data
        result = {r:r/255,g:g/255,b:b/255,a:a/255}
      }
      colors.set(value,result)
      return result
    }

    function layer(type:UINode['type'], name:string, box:DOMRect, parent:DOMRect): UINode {
      if (++stats.nodeCount > 25000) throw Error('Больше 25 000 слоёв. Выберите видимую область.')
      return {
        id:String(stats.nodeCount), type, name, x:box.left-parent.left, y:box.top-parent.top,
        width:Math.max(1,box.width), height:Math.max(1,box.height),
        rotation:0, visible:true, opacity:1, fills:[], strokes:[], effects:[],
        cornerRadius:[0,0,0,0], clipsContent:false, layoutMode:'NONE',
        primaryAxisAlign:'MIN', counterAxisAlign:'MIN', itemSpacing:0,
        padding:{top:0,right:0,bottom:0,left:0}, layoutSizingH:'FIXED',
        layoutSizingV:'FIXED', layoutPositioning:'ABSOLUTE', children:[]
      }
    }

    function textNode(text:Text, css:CSSStyleDeclaration, parent:DOMRect, container:UINode) {
      if (!text.data.trim() || !px(css.fontSize)) return
      const range = document.createRange()
      range.selectNodeContents(text)
      const box = range.getBoundingClientRect()
      if (!inside(box)) return
      const raw = /^(pre|pre-wrap|break-spaces)$/.test(css.whiteSpace)
        ? text.data : text.data.replace(/[ \t\r\n]+/g,' ').trim()
      const chars = css.textTransform === 'uppercase' ? raw.toUpperCase()
        : css.textTransform === 'lowercase' ? raw.toLowerCase() : raw
      const family = css.fontFamily.split(',')[0].trim().replace(/["']/g,'') || 'Inter'
      const weight = Math.max(100, Math.min(900, Math.round((px(css.fontWeight)||400)/100)*100))
      const italic = /italic|oblique/.test(css.fontStyle)
      const style = ['','Thin','Extra Light','Light','Regular','Medium','Semi Bold','Bold','Extra Bold','Black'][weight/100] + (italic?' Italic':'')
      fonts.set(family+'|'+style,{family,style,weight})
      const line = px(css.lineHeight)
      const node = layer('TEXT',chars.slice(0,60),box,parent)
      node.characters = chars
      node.fills.push({type:'SOLID',color:color(css.color)})
      if (line) {
        const extra = line - range.getClientRects()[0].height
        node.y -= extra/2
        node.height = Math.max(1,node.height+extra)
      }
      node.textStyle = {
        fontFamily:family, fontWeight:weight, fontStyle:italic?'ITALIC':'NORMAL', fontSize:px(css.fontSize),
        lineHeight:line?{unit:'PIXELS',value:line}:{unit:'AUTO'}, letterSpacing:px(css.letterSpacing),
        textAlignHorizontal:css.textAlign==='center'?'CENTER':css.textAlign==='right'?'RIGHT':'LEFT',
        textAlignVertical:'TOP'
      }
      container.children.push(node)
      stats.textCount++
    }

    // Only read pixels already available to this page. Never export signed image URLs.
    function image(el:HTMLImageElement|HTMLCanvasElement, node:UINode) {
      const key = el instanceof HTMLImageElement ? el.currentSrc || el.src : node.id
      let ref = refs.get(key)
      if (!ref) {
        try {
          const w = el instanceof HTMLImageElement ? el.naturalWidth : el.width
          const h = el instanceof HTMLImageElement ? el.naturalHeight : el.height
          if (!w || !h) throw Error()
          const scale = Math.min(1,2048/Math.max(w,h))
          const canvas = document.createElement('canvas')
          canvas.width = Math.max(1,Math.round(w*scale))
          canvas.height = Math.max(1,Math.round(h*scale))
          canvas.getContext('2d')!.drawImage(el,0,0,canvas.width,canvas.height)
          const data = canvas.toDataURL()
          if (!data.startsWith('data:image/png') || stats.assetBytes + data.length*0.75 > 16*1024*1024) throw Error()
          ref = 'img-'+node.id
          refs.set(key,ref)
          assets[ref] = data
          stats.assetBytes += Math.floor(data.split(',')[1].replace(/=+$/,'').length*0.75)
        } catch {
          skipped++
          return
        }
      }
      node.type = 'IMAGE'
      node.imageRef = ref
      stats.imageCount++
    }

    function inside(box:DOMRect) {
      return box.width>0 && box.height>0 && box.right>area.left && box.left<area.right &&
        box.bottom>area.top && box.top<area.bottom
    }

    function decorate(node:UINode, css:CSSStyleDeclaration) {
      node.opacity = Number(css.opacity || 1)
      node.clipsContent = [css.overflowX,css.overflowY].some(v=>['hidden','clip','scroll','auto'].includes(v))
      const bg = color(css.backgroundColor)
      if (bg.a) node.fills.push({type:'SOLID',color:bg})
      const radius = (s:string) => {
        const side = Math.min(node.width,node.height)
        return Math.min(side/2,s.endsWith('%') ? px(s)*side/100 : px(s))
      }
      node.cornerRadius = [radius(css.borderTopLeftRadius),radius(css.borderTopRightRadius),
        radius(css.borderBottomRightRadius),radius(css.borderBottomLeftRadius)]
      const stroke = color(css.borderTopColor)
      if (px(css.borderTopWidth) && stroke.a && css.borderWidth===css.borderTopWidth)
        node.strokes.push({type:'SOLID',weight:px(css.borderTopWidth),color:stroke,align:'INSIDE'})
      for (const shadow of css.boxShadow.split(/,(?![^(]*\))/)) {
        const rgba = shadow.match(/rgba?\([^)]+\)/)?.[0]
        const lengths = shadow.match(/-?[\d.]+px/g)?.map(px)
        if (!rgba || !lengths || lengths.length<2) continue
        const [x,y,radius=0,spread=0] = lengths
        node.effects.push({type:shadow.includes('inset')?'INNER_SHADOW':'DROP_SHADOW',
          color:color(rgba),offset:{x,y},radius,spread})
      }
    }

    function walk(el:Element, parent:DOMRect, container:UINode) {
      if (el.matches('script,style,template,noscript,head,textarea,select,iframe,svg')) return
      const css = getComputedStyle(el)
      if (css.display==='none' || css.visibility!=='visible' || css.opacity==='0') return
      const box = el.getBoundingClientRect()
      const visible = inside(box)
      const tag = el.localName
      const children = el.shadowRoot?.childNodes ?? el.childNodes
      if (!visible && !children.length) return
      const node = visible ? layer('FRAME',el.id || el.classList[0] || tag,box,parent) : container
      if (visible) {
        decorate(node,css)
        // Enlarge only the exported frames, leaving the live layout untouched.
        if (expanded.has(el)) node.height += extra
        if (full && el === document.body && !expanded.has(el) && node.clipsContent)
          node.height = Math.max(node.height,area.bottom-box.top)
        if (el instanceof HTMLImageElement || el instanceof HTMLCanvasElement) image(el,node)
        container.children.push(node)
      }
      const origin = visible ? box : parent
      for (const child of children) {
        if (child instanceof Text) textNode(child,css,origin,node)
        else if (child instanceof Element) walk(child,origin,node)
      }
    }

    const root = layer('FRAME','Page',area,area)
    root.clipsContent = true
    const bg = color(getComputedStyle(html).backgroundColor)
    if (bg.a) root.fills.push({type:'SOLID',color:bg})
    walk(document.body,area,root)
    return {doc:{version:'1.0',url:location.origin,capturedAt:new Date().toISOString(),
      viewportWidth:width,viewportHeight:height,root,assets,fonts:[...fonts.values()],stats},skipped,limited}
  } catch (e) {
    return {error:String(e)}
  } finally {
    for (const reset of restore.reverse()) reset()
  }
}
