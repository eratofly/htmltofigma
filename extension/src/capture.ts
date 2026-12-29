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

    const expanded = new Set<Element>()
    let extra = 0
    let area = new DOMRect(0,0,innerWidth,innerHeight)
    const overlays = new Map<Element,UINode>()
    const weights = new Map<UINode,number>()
    const backgrounds: Array<() => Promise<void>> = []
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

    // Recover browser line breaks without a DOM measurement for every character.
    function lines(text:Text,range:Range,css:CSSStyleDeclaration) {
      const preserve = /^(pre|pre-wrap|break-spaces)$/.test(css.whiteSpace)
      const clean = (s:string) => preserve ? s : s.replace(/[ \t\r\n]+/g,' ').trim()
      const raw = clean(text.data)
      const rects = Array.from(range.getClientRects())
      if (rects.length<=1) return {raw,measured:true}
      if (preserve || rects.length>80 || css.writingMode?.startsWith('vertical'))
        return {raw,measured:false}
      const rows = rects.filter((r,i)=>!i || r.top > rects[i-1].top + r.height/2)
      const probe = document.createRange()
      const parts:string[] = []
      let start = range.startOffset
      for (const row of rows.slice(1)) {
        let low = start, high = range.endOffset
        while (low < high) {
          const mid = Math.floor((low+high)/2)
          probe.setStart(text,mid)
          probe.setEnd(text,mid+1)
          if (probe.getBoundingClientRect().top < row.top-1) low = mid+1
          else high = mid
        }
        if (low===start || low===range.endOffset) return {raw,measured:false}
        parts.push(clean(text.data.slice(start,low)))
        start = low
      }
      parts.push(clean(text.data.slice(start,range.endOffset)))
      return {raw:parts.join('\n'),measured:true}
    }

    function iconGlyph(chars:string,css:CSSStyleDeclaration,node:UINode) {
      if (!/^[\uE000-\uF8FF]+$/u.test(chars) && !/icon|material symbols|fontawesome/i.test(css.fontFamily)) return false
      if (node.width>1024 || node.height>1024) return false
      const canvas = document.createElement('canvas')
      canvas.width = Math.ceil(node.width*3)
      canvas.height = Math.ceil(node.height*3)
      const ctx = canvas.getContext('2d')
      if (!ctx) return false
      ctx.scale(3,3)
      ctx.font = css.fontStyle+' '+css.fontWeight+' '+css.fontSize+' '+css.fontFamily
      ctx.fillStyle = css.color
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(chars,node.width/2,node.height/2)
      image(canvas,node)
      return node.type==='IMAGE'
    }

    function textNode(text:Text, css:CSSStyleDeclaration, parent:DOMRect, container:UINode) {
      if (!text.data.trim() || !px(css.fontSize)) return
      const range = document.createRange()
      range.selectNodeContents(text)
      if (!/^(pre|pre-wrap|break-spaces)$/.test(css.whiteSpace)) {
        // Exclude only the spaces collapsed out of the exported string.
        range.setStart(text,text.data.search(/\S/))
        range.setEnd(text,text.data.trimEnd().length)
      }
      const box = range.getBoundingClientRect()
      if (!inside(box)) return
      const {raw,measured} = lines(text,range,css)
      const chars = css.textTransform === 'uppercase' ? raw.toUpperCase()
        : css.textTransform === 'lowercase' ? raw.toLowerCase() : raw
      const families = css.fontFamily.split(',').map(name=>name.trim().replace(/["']/g,''))
        .filter(name=>name && !/^(sans-serif|serif|system-ui|ui-sans-serif|monospace|-apple-system|BlinkMacSystemFont)$/i.test(name))
      const [rawFamily='Inter',...fallbacks] = families
      const suffixWeights: Record<string, number> = {'thin':100,'extra light':200,'light':300,'regular':400,'book':400,'medium':500,'semi bold':600,'demi bold':600,'bold':700,'extra bold':800,'black':900,'heavy':900}
      const suffix = rawFamily.match(/\s+(thin|extra\s+light|light|regular|book|medium|semi\s+bold|demi\s+bold|bold|extra\s+bold|black|heavy)$/i)?.[1]
      const family = suffix ? rawFamily.slice(0, -suffix.length).trim() : rawFamily
      const cssWeight = px(css.fontWeight)||400
      const weight = Math.max(100, Math.min(900, Math.round((suffix && cssWeight === 400 ? suffixWeights[suffix.toLowerCase()] : cssWeight)/100)*100))
      const italic = /italic|oblique/.test(css.fontStyle)
      const style = ['','Thin','Extra Light','Light','Regular','Medium','Semi Bold','Bold','Extra Bold','Black'][weight/100] + (italic?' Italic':'')
      const line = px(css.lineHeight)
      const node = layer('TEXT',chars.slice(0,60),box,parent)
      if (iconGlyph(chars,css,node)) {
        node.name = 'Icon'
        container.children.push(node)
        return
      }
      fonts.set(family+'|'+style,{family,style,weight,fallbacks})
      node.measuredLines = measured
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
    function image(el:HTMLImageElement|HTMLCanvasElement, node:UINode, background=false, fit=false) {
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
          if (!background && el instanceof HTMLImageElement && !el.crossOrigin && el.naturalWidth &&
              /^https?:/.test(key) && new URL(key).origin!==location.origin) {
            queueImage(key,node,false,false)
          } else skipped++
          return
        }
      }
      if (background) {
        node.fills.push({type:'IMAGE', imageRef:ref, scaleMode:fit?'FIT':'FILL'})
      } else {
        node.type = 'IMAGE'
        node.imageRef = ref
      }
      stats.imageCount++
    }

    function serializeIcon(el:SVGSVGElement, box:DOMRect) {
      const clone = el.cloneNode(true) as SVGSVGElement
      const styles = ['fill','fill-opacity','fill-rule','stroke','stroke-width','stroke-opacity',
        'stroke-linecap','stroke-linejoin','stroke-dasharray','clip-rule','stop-color','stop-opacity']
      const source = [el,...el.querySelectorAll('*')]
      const copies = [clone,...clone.querySelectorAll('*')]
      for (const [i,copy] of copies.entries()) {
        const original = source[i]
        const css = getComputedStyle(original)
        copy.removeAttribute('style')
        for (const name of styles) {
          const value = css.getPropertyValue(name)
          if (value) copy.setAttribute(name,value.replace(/url\(["']?[^#)]*#([^"')]+)["']?\)/g,'url(#$1)'))
        }
        if (i && css.opacity && css.opacity!=='1') copy.setAttribute('opacity',css.opacity)
        if (copy.localName==='use') {
          const href = copy.getAttribute('href') || copy.getAttribute('xlink:href')
          const target = href?.startsWith('#') && document.getElementById(href.slice(1))
          if (target && !el.contains(target)) {
            const group = document.createElementNS(el.namespaceURI,'g')
            for (const attr of copy.attributes) group.setAttribute(attr.name,attr.value)
            if (target.localName==='symbol') {
              if (!clone.hasAttribute('viewBox') && target.hasAttribute('viewBox'))
                clone.setAttribute('viewBox',target.getAttribute('viewBox')!)
              for (const child of target.children) group.append(child.cloneNode(true))
            } else group.append(target.cloneNode(true))
            copy.replaceWith(group)
          }
        }
      }
      clone.querySelectorAll('script,style,foreignObject,iframe,animate,set').forEach(child=>child.remove())
      for (const child of [clone,...clone.querySelectorAll('*')]) {
        for (const attr of [...child.attributes]) {
          if (/^on/i.test(attr.name) || attr.name==='style' ||
              (attr.localName==='href' && !attr.value.startsWith('#')) || /url\((?!#)/i.test(attr.value))
            child.removeAttribute(attr.name)
        }
      }
      clone.removeAttribute('xmlns') // XMLSerializer supplies the namespace.
      clone.setAttribute('width',String(box.width))
      clone.setAttribute('height',String(box.height))
      return new XMLSerializer().serializeToString(clone)
    }

    function queueBackground(css:CSSStyleDeclaration,node:UINode) {
      const match = (s:string) => /^url\(["']?(.*?)["']?\)$/.exec(s)?.[1]
      const mask = match(css.maskImage)
      const url = mask || match(css.backgroundImage)
      if (!url || !/^(https?:|data:image\/|blob:)/i.test(url)) return
      queueImage(url,node,true,(mask?css.maskSize:css.backgroundSize)==='contain',
        mask ? (color(css.backgroundColor).a ? css.backgroundColor : css.color) : undefined)
    }

    // Generated icons have no DOM node. Restrict reconstruction to explicit
    // image, mask or icon-font content so decorative text stays editable.
    function generatedIcons(el:Element,node:UINode) {
      if (typeof CSS==='undefined' || !(el instanceof HTMLElement)) return
      for (const selector of ['::before','::after']) {
        const css = getComputedStyle(el,selector)
        if (!css.content || css.content==='none' || css.content==='normal' ||
            css.display==='none' || css.visibility==='hidden' || css.opacity==='0') continue
        const chars = css.content.replace(/^["']|["']$/g,'')
        const glyph = /^[\uE000-\uF8FF]+$/u.test(chars) || /icon|fontawesome/i.test(css.fontFamily)
        const contentUrl = /^url\(["']?(.*?)["']?\)$/.exec(css.content)?.[1]
        if (!glyph && !contentUrl && ![css.backgroundImage,css.maskImage].some(v=>v?.startsWith('url('))) continue
        const w = px(css.width) || (glyph ? px(css.fontSize) : node.width)
        const h = px(css.height) || (glyph ? px(css.fontSize) : node.height)
        const x = css.left?.endsWith('px') ? px(css.left) : css.right?.endsWith('px') ?
          node.width-w-px(css.right) : selector==='::before'?0:node.width-w
        const y = css.top?.endsWith('px') ? px(css.top) : css.bottom?.endsWith('px') ?
          node.height-h-px(css.bottom) : (node.height-h)/2
        const icon = layer('FRAME','Icon '+selector,new DOMRect(x,y,w,h),new DOMRect())
        decorate(icon,css)
        if (contentUrl && /^(https?:|data:image\/|blob:)/i.test(contentUrl)) queueImage(contentUrl,icon,true,true)
        else if (!glyph || !chars || !iconGlyph(chars,css,icon)) queueBackground(css,icon)
        if (selector==='::before') node.children.unshift(icon)
        else node.children.push(icon)
      }
    }

    function queueImage(url:string,node:UINode,background:boolean,fit:boolean,tint?:string) {
      backgrounds.push(async()=>{
        const img = new Image()
        img.crossOrigin = 'anonymous'
        img.referrerPolicy = 'no-referrer'
        img.src = url
        try {
          await Promise.race([img.decode(),pause(2500)])
          if (!img.naturalWidth) throw Error()
          if (tint) {
            const canvas = document.createElement('canvas')
            canvas.width = Math.min(2048,Math.ceil(node.width*3))
            canvas.height = Math.min(2048,Math.ceil(node.height*3))
            const ctx = canvas.getContext('2d')!
            ctx.drawImage(img,0,0,canvas.width,canvas.height)
            ctx.globalCompositeOperation = 'source-in'
            ctx.fillStyle = tint
            ctx.fillRect(0,0,canvas.width,canvas.height)
            node.fills = []
            image(canvas,node,true,fit)
          } else image(img,node,background,fit)
        } catch { skipped++ }
      })
    }

    // Only opt into editable Auto Layout when it reproduces all measured origins.
    function simpleFlex(node:UINode,css:CSSStyleDeclaration) {
      if (!['flex','inline-flex'].includes(css.display) || !node.children.length ||
          css.flexWrap!=='nowrap' || !['column','row'].includes(css.flexDirection) ||
          node.strokes.length || node.type!=='FRAME') return
      const row = css.flexDirection==='row'
      const p = node.padding
      let cursor = row?p.left:p.top
      const align = css.alignItems==='center'?'CENTER':css.alignItems==='flex-end'?'MAX':'MIN'
      for (const child of node.children) {
        const available = row ? node.height-p.top-p.bottom-child.height : node.width-p.left-p.right-child.width
        const cross = (row?p.top:p.left) + (align==='CENTER'?available/2:align==='MAX'?available:0)
        if (Math.abs(child.x-(row?cursor:cross))>0.25 || Math.abs(child.y-(row?cross:cursor))>0.25) return
        cursor += (row?child.width:child.height)+node.itemSpacing
      }
      node.layoutMode = row?'HORIZONTAL':'VERTICAL'
      node.counterAxisAlign = align
      for (const child of node.children) child.layoutPositioning='AUTO'
    }

    function inside(box:DOMRect) {
      return box.width>0 && box.height>0 && box.right>area.left && box.left<area.right &&
        box.bottom>area.top && box.top<area.bottom
    }

    function decorate(node:UINode, css:CSSStyleDeclaration) {
      node.opacity = Number(css.opacity || 1)
      node.padding = {top:px(css.paddingTop),right:px(css.paddingRight),bottom:px(css.paddingBottom),left:px(css.paddingLeft)}
      node.itemSpacing = px(css.flexDirection==='column' ? css.rowGap : css.columnGap)
      weights.set(node,px(css.zIndex))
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

    function walk(el:Element, parent:DOMRect, container:UINode, snapshot=false) {
      if (!snapshot && overlays.has(el)) return
      if (el.matches('script,style,template,noscript,head,textarea,select,iframe')) return
      const css = getComputedStyle(el)
      if (css.display==='none' || css.visibility!=='visible' || css.opacity==='0') return
      const box = el.getBoundingClientRect()
      const visible = inside(box)
      const tag = el.localName
      if (tag==='svg' && !visible) return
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
        if (el instanceof SVGSVGElement) {
          node.type = 'VECTOR'
          node.svg = serializeIcon(el,box)
          node.name = el.getAttribute('aria-label') || el.id || el.classList[0] || 'Icon'
          return
        }
        if (node.type==='FRAME') queueBackground(css,node)
      }
      const origin = visible ? box : parent
      for (const child of children) {
        if (child instanceof Text) textNode(child,css,origin,node)
        else if (child instanceof Element) walk(child,origin,node,snapshot)
      }
      if (visible) {
        if (node.type==='FRAME') generatedIcons(el,node)
        node.children.sort((a,b)=>(weights.get(a) || 0)-(weights.get(b) || 0))
        simpleFlex(node,css)
      }
    }

    // Save top-level floating layers before scrolling can dismiss them.
    const root = layer('FRAME','Page',area,area)
    const floating:UINode = {...root,children:[]}
    function snapshotOverlays() {
      for (const el of document.body.querySelectorAll('*')) {
        const css = getComputedStyle(el)
        if (css.position !== 'fixed' && !el.matches('dialog[open],[role="dialog"],[aria-modal="true"]') &&
            !(css.position==='absolute' && px(css.zIndex)>0 && el.matches('[role="alert"],[role="status"],[class*="banner" i]'))) continue
        if (!inside(el.getBoundingClientRect()) || overlays.has(el) || (pane && el.contains(pane))) continue
        let ancestor = el.parentElement
        while (ancestor && !overlays.has(ancestor) && getComputedStyle(ancestor).opacity!=='0')
          ancestor = ancestor.parentElement
        if (ancestor) continue
        const index = floating.children.length
        walk(el,area,floating,true)
        if (floating.children[index]) overlays.set(el,floating.children[index])
      }
    }
    let pane = full && pageHeight()<=innerHeight+16 ? mainPane() : undefined
    snapshotOverlays()
    if (full) {
      if (pageHeight() > innerHeight || scrollY) await preload()
      if (pageHeight() <= innerHeight+16) {
        pane = mainPane()
        if (pane) await preload(pane)
      }
      const pending = Array.from(document.images).filter(img => !img.complete && typeof img.decode === 'function')
      await Promise.race([Promise.allSettled([document.fonts?.ready, ...pending.map(img=>img.decode())]),pause(1200)])
    }
    for (let el:Element|null = pane ?? null; el; el=el.parentElement) expanded.add(el)
    extra = pane ? Math.max(0,pane.scrollHeight-pane.clientHeight) : 0
    const width = full ? Math.max(innerWidth,html.scrollWidth,document.scrollingElement?.scrollWidth ?? 0) : innerWidth
    const height = full ? pageHeight()+extra : innerHeight
    area = new DOMRect(full ? -scrollX : 0, full ? -scrollY : 0, width, height)
    root.width = width
    root.height = height
    root.clipsContent = true
    const bg = color(getComputedStyle(html).backgroundColor)
    if (bg.a) root.fills.push({type:'SOLID',color:bg})
    walk(document.body,area,root)
    root.children.push(...floating.children.sort((a,b)=>(weights.get(a)||0)-(weights.get(b)||0)))
    await Promise.all(backgrounds.map(load=>load()))
    return {doc:{version:'1.0',url:location.origin,capturedAt:new Date().toISOString(),
      viewportWidth:width,viewportHeight:height,root,assets,fonts:[...fonts.values()],stats},skipped,limited}
  } catch (e) {
    return {error:String(e)}
  } finally {
    for (const reset of restore.reverse()) reset()
  }
}
