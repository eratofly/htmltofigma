import type { UIDocument, UINode, UIFill, UIColor, UIFontEntry } from '../../figma-plugin/src/types'

// Chrome serializes this function into the isolated world. Keep helpers inside.
export async function capture(full: boolean, requestedWidth?:number, pixels=false, iframes=pixels): Promise<{
  iframeCount?:number, iframeShots?:number, framePaths?:Record<string,string>,
  pseudoSamples?:{selector:string,pseudo:string,id:string}[],
  fontSamples?:{index:number,selector:string}[],
  crops?:{id:string,x:number,y:number,width:number,height:number}[], rasterized?:number, doc: UIDocument, skipped:number, limited:boolean} | {error:string}> {
  const restore: Array<() => void> = []
  try {
    if (requestedWidth) {
      // Wait for media queries, web fonts and breakpoint-specific transitions.
      const timeout = (ms:number)=>new Promise(resolve=>setTimeout(resolve,ms))
      const until = Date.now()+1800
      let previous = '', stable = 0
      do {
        await timeout(90)
        const box = document.body.getBoundingClientRect()
        const signature = [innerWidth,box.width,box.height,document.documentElement.scrollHeight].join(':')
        stable = signature===previous ? stable+1 : 0
        previous = signature
      } while ((stable<2 || document.fonts?.status==='loading') && Date.now()<until)
    }
    if (requestedWidth && innerWidth!==requestedWidth && document.documentElement.clientWidth!==requestedWidth) throw Error(`Ожидалось ${requestedWidth} px, получено ${innerWidth} px`)
    if (document.fonts?.status==='loading') {
      await Promise.race([document.fonts.ready,new Promise(resolve=>setTimeout(resolve,1500))])
    }
    const html = document.documentElement
    const pageHeight = () => Math.max(innerHeight, html.scrollHeight, document.scrollingElement?.scrollHeight ?? 0)
    const pause = (ms:number) => new Promise<void>(resolve => setTimeout(resolve, ms))
    let limited = false
    // Keep browser source selection (picture, srcset, sizes and DPR) intact.
    // Restore only attributes that the page itself has not changed in the meantime.
    function temporarily(el:Element,name:string,value:string) {
      const old=el.getAttribute(name)
      if (old===value) return
      el.setAttribute(name,value)
      restore.push(()=>{
        if (el.getAttribute(name)!==value) return
        if (old===null) el.removeAttribute(name)
        else el.setAttribute(name,old)
      })
    }

    function requestDeferred(el:Element) {
      const attr=(name:string)=>el.getAttribute('data-'+name)?.trim()
      const srcset=attr('srcset') || attr('lazy-srcset')
      const sizes=attr('sizes')
      if (sizes && sizes!=='auto' && !el.hasAttribute('sizes')) temporarily(el,'sizes',sizes)
      if (srcset && !el.getAttribute('srcset')) temporarily(el,'srcset',srcset)
      if (!(el instanceof HTMLImageElement)) return
      const src=attr('src') || attr('lazy-src') || attr('original') || attr('lazy') || attr('lazyload') || attr('bx-src')
      const current=el.getAttribute('src') || ''
      const placeholder=!current || el.naturalWidth===1 || /^(data:image\/|about:blank)|placeholder|transparent|spacer\.gif|blank\.gif/i.test(current)
      if (src && (placeholder || el.matches('.lazyload,.lazyloading,[loading="lazy"]'))) {
        try {
          const url=new URL(src,document.baseURI)
          if (['http:','https:','blob:'].includes(url.protocol) || /^data:image\//i.test(src))
            temporarily(el,'src',src)
        } catch { /* Leave invalid lazy-loading metadata alone. */ }
      }
      if (el.getAttribute('loading')==='lazy') temporarily(el,'loading','eager')
    }

    function prepareImages() {
      const images=Array.from(document.images).filter(img=>{
        if (full) return true
        const rect=img.getBoundingClientRect()
        return rect.bottom>=0 && rect.top<innerHeight && rect.right>=0 && rect.left<innerWidth
      })
      for (const img of images) {
        if (img.parentElement?.localName==='picture')
          img.parentElement.querySelectorAll('source').forEach(requestDeferred)
        requestDeferred(img)
      }
      return images
    }

    // Decode completed responses too: complete may be true for placeholders or broken files.
    const decoded=new WeakMap<HTMLImageElement,string>()
    async function waitForImages(maxWait:number) {
      const end=Date.now()+maxWait
      for (let pass=0;pass<4;pass++) {
        const images=prepareImages()
        await pause(60)
        const tasks:Promise<void>[]=[]
        for (const img of images) {
          const src=img.currentSrc || img.src || img.srcset
          if (!src || typeof img.decode!=='function' || decoded.get(img)===src) continue
          tasks.push(img.decode().then(()=>{
            if ((img.currentSrc || img.src || img.srcset)===src) decoded.set(img,src)
          }))
        }
        if (document.fonts?.status==='loading') tasks.push(document.fonts.ready.then(()=>{}))
        if (!tasks.length && pass>0) break
        let timeout:number|undefined
        const settled=await Promise.race([
          Promise.allSettled(tasks).then(()=>true),
          new Promise<boolean>(resolve=>{timeout=window.setTimeout(()=>resolve(false),Math.max(1,end-Date.now()))})
        ])
        clearTimeout(timeout)
        if (!settled || Date.now()>=end) break
        await pause(100)
      }
    }

    let deadline = 0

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
    const framePaths:Record<string,string>={}
    let iframeCount=0
    let skipped = 0
    const failed = new Set<UINode>()
    function unavailable(node:UINode) {
      if (!failed.has(node)) skipped++
      failed.add(node)
    }
    const px = (value:string) => parseFloat(value) || 0
    const colors = new Map<string, UIColor>()
    let context: CanvasRenderingContext2D | null | undefined
    function color(value:string): UIColor {
      const transparent = {r:0,g:0,b:0,a:0}
      if (!value || value === 'transparent') return transparent
      const cached = colors.get(value)
      if (cached) return cached
      let result: UIColor
      if (/^#(?:[a-f\d]{3,4}|[a-f\d]{6}|[a-f\d]{8})$/i.test(value)) {
        const hex=value.length<=5?value.slice(1).replace(/./g,c=>c+c):value.slice(1)
        const [r,g,b,a=1]=hex.match(/../g)!.map(pair=>parseInt(pair,16)/255)
        result={r,g,b,a}
      } else if (/^rgba?\([\d., ]+\)$/.test(value)) {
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
      const raw = clean(text.data.slice(range.startOffset,range.endOffset))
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
      return {raw:parts.join('\n'),measured:true,parts,rows}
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

    const samples = new Map<number,{selector:string,score:number}>()
    function sampleFont(text:Text,index:number) {
      // Only a representative element per face/script. No DOM mutations or selectors in the exported document.
      const host=text.parentElement
      if (!requestedWidth || !host || host.getRootNode()!==document || index>=48) return
      const score=Math.min(100,text.data.trim().length)+(host.childElementCount===0?100:0)
      if ((samples.get(index)?.score || 0)>=score) return
      samples.set(index,{selector:selectorFor(host),score})
    }
    function selectorFor(host:Element) {
      const path:string[]=[]
      for(let el:Element|null=host; el && el!==html; el=el.parentElement){
        let nth=1
        for(let sibling=el.previousElementSibling;sibling;sibling=sibling.previousElementSibling) nth++
        path.unshift(el.localName+':nth-child('+nth+')')
      }
      return path.length?'html > '+path.join(' > '):'html'
    }
    // Keep the declared CSS stack. A temporary browser fallback must not replace the first family.
    function browserStack(css:CSSStyleDeclaration) {
      return (css.fontFamily.match(/"[^"]*"|'[^']*'|[^,'"]+/g) || [])
        .map(name=>name.trim().replace(/^["']|["']$/g,''))
        .filter(name=>name && !/^(sans-serif|serif|system-ui|ui-sans-serif|monospace|-apple-system|BlinkMacSystemFont)$/i.test(name))
    }
    const fontIds=new Map<string,number>()
    const faceWeights:Record<string,number>={thin:100,extralight:200,ultralight:200,light:300,regular:400,book:400,medium:500,semibold:600,demibold:600,bold:700,extrabold:800,ultrabold:800,black:900,heavy:900}
    function textNode(text:Text, css:CSSStyleDeclaration, parent:DOMRect, container:UINode) {
      if (!text.data.trim() || !px(css.fontSize)) return
      const range = document.createRange()
      range.selectNodeContents(text)
      if (!/^(pre|pre-wrap|break-spaces)$/.test(css.whiteSpace)) {
        // Exclude only the spaces collapsed out of the exported string.
        range.setStart(text,text.data.search(/\S/))
        range.setEnd(text,text.data.trimEnd().length)
      }
      const host=text.parentElement
      let firstLine=css
      if (host && typeof CSS!=='undefined' && /^(block|list-item|flow-root|inline-block)$/.test(css.display) &&
          Array.from(host.childNodes).find(n=>n instanceof Element || n.textContent?.trim())===text) {
        const different=(a:CSSStyleDeclaration,b:CSSStyleDeclaration)=>a.fontSize &&
          (a.fontSize!==b.fontSize || a.fontFamily!==b.fontFamily || a.fontWeight!==b.fontWeight ||
           a.fontStyle!==b.fontStyle || a.color!==b.color || a.letterSpacing!==b.letterSpacing ||
           a.textTransform!==b.textTransform || a.textDecorationLine!==b.textDecorationLine)
        const lineStyle=getComputedStyle(host,'::first-line')
        if (different(lineStyle,css)) firstLine=lineStyle
        const letterStyle=getComputedStyle(host,'::first-letter')
        if (different(letterStyle,firstLine) && different(letterStyle,css)) {
          const start=range.startOffset
          const letter=text.data.slice(start).match(/^[\p{P}]*[^\s]\p{M}*/u)?.[0]
          if (letter) {
            const initial=range.cloneRange()
            initial.setEnd(text,start+letter.length)
            const rect=initial.getBoundingClientRect()
            if (inside(rect)) addText(letter,letterStyle,rect,parent,container,true,rect.height,text)
            const next=start+letter.length+text.data.slice(start+letter.length).search(/\S|$/)
            if (next>=range.endOffset) return
            range.setStart(text,next)
          }
        }
      }
      const box = range.getBoundingClientRect()
      if (!inside(box)) return
      const {raw,measured,parts,rows} = lines(text,range,css)
      // A run after an inline link may begin halfway across the first line.
      // Its union rectangle starts at the left edge of the following line.
      if (parts && rows && (firstLine!==css || rows.some(row=>Math.abs(row.left-rows[0].left)>0.5))) {
        rows.forEach((row,i)=>{
          if (parts[i] && inside(row)) addText(parts[i],i===0?firstLine:css,row,parent,container,true,row.height,text)
        })
      } else addText(raw,firstLine,box,parent,container,measured,range.getClientRects()[0]?.height || box.height,text)
    }

    function addText(raw:string,css:CSSStyleDeclaration,box:DOMRect,parent:DOMRect,container:UINode,
                     measured:boolean,glyphHeight:number,text?:Text,align?:'LEFT'|'CENTER'|'RIGHT') {
      const chars = css.textTransform === 'uppercase' ? raw.toUpperCase()
        : css.textTransform === 'lowercase' ? raw.toLowerCase() : raw
      const script=/[а-яё]/i.test(chars)?'cyrl':/[a-z]/i.test(chars)?'latin':'other'
      const families=browserStack(css)
      const [rawFamily='Inter',...fallbacks]=families
      const base=rawFamily.replace(/[ _-]+(italic|oblique)$/i,'')
      const suffix=base.match(/[ _-]+(thin|(?:extra|ultra)[ _-]?light|light|regular|book|medium|(?:semi|demi|extra|ultra)[ _-]?bold|bold|black|heavy)$/i) ||
        base.match(/(Thin|ExtraLight|UltraLight|Light|Regular|Book|Medium|SemiBold|DemiBold|ExtraBold|UltraBold|Bold|Black|Heavy)$/)
      const family=(suffix ? base.slice(0,suffix.index) : base) || rawFamily
      const cssWeight=css.fontWeight==='bold'?700:px(css.fontWeight)||400
      const axis=css.fontVariationSettings?.match(/["']wght["']\s+([\d.]+)/i)
      const weight=axis ? Number(axis[1]) : suffix && cssWeight===400 ?
        faceWeights[suffix[1].toLowerCase().replace(/[ _-]/g,'')] : cssWeight
      const italic=/italic|oblique/.test(css.fontStyle) || rawFamily!==base
      const bucket=Math.max(1,Math.min(9,Math.round(weight/100)))
      const style=['','Thin','Extra Light','Light','Regular','Medium','Semi Bold','Bold','Extra Bold','Black'][bucket]+(italic?' Italic':'')
      const line = px(css.lineHeight)
      const node = layer('TEXT',chars.slice(0,60),box,parent)
      if (iconGlyph(chars,css,node)) {
        node.name = 'Icon'
        container.children.push(node)
        return
      }
      const fontKey=JSON.stringify([css.fontFamily,family,weight,italic,requestedWidth?script:''])
      const fontIndex=fontIds.get(fontKey) ?? fontIds.size
      fontIds.set(fontKey,fontIndex)
      fonts.set(fontKey,{family,style,weight,fallbacks,sourceFamily:families[0]})
      if (text) sampleFont(text,fontIndex)
      node.measuredLines = measured
      node.characters = chars
      node.fills.push({type:'SOLID',color:color(css.color)})
      if (line) {
        const extra = line - glyphHeight
        node.y -= extra/2
        node.height = Math.max(1,node.height+extra)
      }
      node.textStyle = {
        fontIndex, fontFamily:family, fontWeight:weight, fontStyle:italic?'ITALIC':'NORMAL', fontSize:px(css.fontSize),
        lineHeight:line?{unit:'PIXELS',value:line}:{unit:'AUTO'}, letterSpacing:px(css.letterSpacing),
        textDecoration:css.textDecorationLine?.includes('underline')?'UNDERLINE':undefined,
        textAlignHorizontal:align || (css.textAlign==='center'?'CENTER':css.textAlign==='right'?'RIGHT':'LEFT'),
        textAlignVertical:'TOP'
      }
      container.children.push(node)
      stats.textCount++
    }

    function inputLabel(el:HTMLInputElement,css:CSSStyleDeclaration,box:DOMRect,node:UINode) {
      // Only public button captions and empty-field hints. Never export typed values.
      const button=['submit','reset','button'].includes(el.type)
      if (!button && (!['text','email','tel','url','search','number'].includes(el.type) || el.value)) return
      const label=button?el.getAttribute('value'):el.placeholder
      if (!label?.trim()) return
      const style=button || typeof CSS==='undefined'?css:getComputedStyle(el,'::placeholder')
      if (style.opacity==='0' || style.visibility==='hidden') return
      const content=contentBox(box,css)
      if (!content.width || !content.height) return
      const align=button?'CENTER':css.textAlign==='right'?'RIGHT':css.textAlign==='center'?'CENTER':'LEFT'
      addText(label,style,content,box,node,true,content.height,undefined,align)
      const child=node.children.at(-1)
      if (child?.textStyle) {
        child.textStyle.textAlignVertical='CENTER'
        child.opacity=Number(style.opacity || 1)
      }
    }

    // Only read pixels already available to this page. Never export signed image URLs.
    type ImageFill=Extract<UIFill,{type:'IMAGE'}>
    let assetId=0
    function image(el:HTMLImageElement|HTMLCanvasElement, node:UINode, background=false, fit=false, slot?:ImageFill) {
      const key = el instanceof HTMLImageElement ? el.currentSrc || el.src : 'canvas:'+node.id+'-'+(++assetId)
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
          const ctx=canvas.getContext('2d')!
          ctx.drawImage(el,0,0,canvas.width,canvas.height)
          let data=canvas.toDataURL()
          // Large opaque photos otherwise exhaust the JSON budget early on long pages.
          if (data.length>384*1024 && el instanceof HTMLImageElement) {
            const rgba=ctx.getImageData(0,0,canvas.width,canvas.height).data
            let opaque=true
            for (let i=3;i<rgba.length;i+=4) if (rgba[i]!==255) {opaque=false;break}
            if (opaque) {
              const jpeg=canvas.toDataURL('image/jpeg',0.93)
              if (jpeg.length<data.length && jpeg.startsWith('data:image/jpeg')) data=jpeg
            }
          }
          if (!/^data:image\/(png|jpeg);base64,/.test(data) || stats.assetBytes + data.length*0.75 > 16*1024*1024) {
            unavailable(node)
            return
          }
          ref = 'img-'+node.id+'-'+(++assetId)
          refs.set(key,ref)
          assets[ref] = data
          stats.assetBytes += Math.floor(data.split(',')[1].replace(/=+$/,'').length*0.75)
        } catch {
          if (!background && el instanceof HTMLImageElement && !el.crossOrigin && el.naturalWidth &&
              /^https?:/.test(key) && new URL(key).origin!==location.origin) {
            queueImage(key,node,false,false)
          } else unavailable(node)
          return
        }
      }
      if (background) {
        const paint:ImageFill={type:'IMAGE', imageRef:ref, scaleMode:fit?'FIT':'FILL'}
        if (slot) Object.assign(slot,paint)
        else node.fills.push(paint)
      } else {
        node.type = 'IMAGE'
        node.imageRef = ref
      }
      stats.imageCount++
    }

    // Work in CSS pixels. A padded SVG/img has its own content box inside
    // the hit target; only that inner box should scale with the graphic.
    function contentBox(box:DOMRect,css:CSSStyleDeclaration) {
      const x=px(css.borderLeftWidth)+px(css.paddingLeft)
      const y=px(css.borderTopWidth)+px(css.paddingTop)
      return new DOMRect(box.x+x,box.y+y,
        Math.max(0,box.width-x-px(css.paddingRight)-px(css.borderRightWidth)),
        Math.max(0,box.height-y-px(css.paddingBottom)-px(css.borderBottomWidth)))
    }

    function position(value:string,space:number) {
      const calc=/^calc\(([-\d.]+)%\s*([+-])\s*([\d.]+)px\)$/.exec(value)
      if (calc) return space*Number(calc[1])/100+(calc[2]==='-'?-1:1)*Number(calc[3])
      if (value==='center') return space/2
      if (value==='right' || value==='bottom') return space
      return value.endsWith('%') ? space*px(value)/100 : px(value)
    }

    function imageBox(area:DOMRect,w:number,h:number,size:string,offset:string) {
      const [sx,sy='auto']=size.split(/\s+/)
      const [left,top='50%']=offset.match(/calc\([^)]+\)|\S+/g) || ['0%']
      const ratio=w/h
      if (size==='contain' || size==='cover' || size==='scale-down') {
        const scale=size==='cover'?Math.max(area.width/w,area.height/h):
          Math.min(area.width/w,area.height/h,size==='scale-down'?1:Infinity)
        w*=scale; h*=scale
      } else if (size==='fill') {
        w=area.width; h=area.height
      } else {
        if (sx!=='auto') w=position(sx,area.width)
        if (sy!=='auto') h=position(sy,area.height)
        if (sy==='auto') h=w/ratio
        else if (sx==='auto') w=h*ratio
      }
      return new DOMRect(area.x+position(left,area.width-w),area.y+position(top,area.height-h),w,h)
    }

    function media(el:HTMLImageElement|HTMLCanvasElement|SVGSVGElement,node:UINode,box:DOMRect,css:CSSStyleDeclaration) {
      const content=contentBox(box,css)
      if (!content.width || !content.height) return
      let bounds=content
      if (el instanceof HTMLImageElement && el.naturalWidth && el.naturalHeight && css.objectFit) {
        bounds=imageBox(content,el.naturalWidth,el.naturalHeight,css.objectFit,css.objectPosition || '50% 50%')
      }
      const inset=content.width!==box.width || content.height!==box.height
      const crop=bounds.width>content.width || bounds.height>content.height
      const wrapped=inset || bounds.width!==box.width || bounds.height!==box.height ||
        node.fills.length || node.strokes.length || node.effects.length
      let target=node
      if (wrapped) {
        let parent=node, origin=box
        if (crop && inset) {
          parent=layer('FRAME','Crop',content,box)
          node.children.push(parent)
          origin=content
        }
        if (crop || node.cornerRadius.some(Boolean)) parent.clipsContent=true
        target=layer('FRAME','Artwork',bounds,origin)
        parent.children.push(target)
      }
      if (el instanceof SVGSVGElement) {
        target.type='VECTOR'
        target.svg=serializeIcon(el,bounds)
        if (Array.from(el.querySelectorAll('use')).some(use=>{
          const href=use.getAttribute('href') || use.getAttribute('xlink:href')
          return href && (!href.startsWith('#') || !document.getElementById(href.slice(1)))
        })) unavailable(target)
        target.name=el.getAttribute('aria-label') || el.id || el.classList[0] || 'Icon'
      } else image(el,target)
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

    // Keep nested color functions and data URLs intact when splitting CSS layers.
    function cssList(value:string) {
      const parts:string[]=[]
      let start=0, depth=0, quote=''
      for (let i=0;i<value.length;i++) {
        const c=value[i]
        if (c==='\\') {i++;continue}
        if (quote) {if (quote===c) quote='';continue}
        if (c==='"' || c==="'") quote=c
        else if (c==='(') depth++
        else if (c===')') depth--
        else if (!depth && c===',') {parts.push(value.slice(start,i).trim());start=i+1}
      }
      parts.push(value.slice(start).trim())
      return parts
    }

    function gradient(value:string,node:UINode):UIFill|undefined {
      const match=/^(linear|radial)-gradient\((.*)\)$/.exec(value)
      if (!match) return
      const parts=cssList(match[2])
      const {width:w,height:h}=node
      let angle=180, length=h
      let radial:{cx:number,cy:number,rx:number,ry:number}|undefined
      if (match[1]==='linear') {
        const direction=parts[0]
        if (/^-?[\d.]+deg$/.test(direction)) angle=px(parts.shift()!)
        else if (direction.startsWith('to ')) {
          parts.shift()
          const x=direction.includes('right')?1:direction.includes('left')?-1:0
          const y=direction.includes('bottom')?1:direction.includes('top')?-1:0
          angle=Math.atan2(x*h,-y*w)*180/Math.PI
        }
        const rad=angle*Math.PI/180
        length=Math.abs(w*Math.sin(rad))+Math.abs(h*Math.cos(rad))
      } else {
        const spec=/^(circle|ellipse|closest-|farthest-|at |[\d.]+(?:px|%))/.test(parts[0])?parts.shift()!:''
        const [shape,center='center center']=spec.split(/\bat\s+/)
        let [left,top='center']=center.trim().split(/\s+/)
        if (/^(top|bottom)$/.test(left) || /^(left|right)$/.test(top)) [left,top]=[top,left]
        if (!/^(left|center|right|-?[\d.]+(?:px|%))$/.test(left) ||
            !/^(top|center|bottom|-?[\d.]+(?:px|%))$/.test(top) || center.trim().split(/\s+/).length>2) return
        const x=position(left,w),y=position(top,h)
        const edge=shape.includes('closest')?Math.min:Math.max
        const dx=edge(Math.abs(x),Math.abs(w-x)),dy=edge(Math.abs(y),Math.abs(h-y))
        const radii=shape.match(/[\d.]+(?:px|%)/g)
        let rx:number,ry:number
        if (radii) {
          rx=position(radii[0],w)
          ry=radii[1]?position(radii[1],h):rx
        } else if (shape.includes('circle')) {
          rx=ry=shape.includes('side')?edge(dx,dy):Math.hypot(dx,dy)
        } else {
          const scale=shape.includes('side')?1:Math.SQRT2
          rx=dx*scale;ry=dy*scale
        }
        if (!(rx>0 && ry>0)) return
        length=rx
        radial={cx:x/w,cy:y/h,rx:rx/w,ry:ry/h}
      }
      const stops=[]
      for (const part of parts) {
        const stop=/^([\w-]+\(.*\)|transparent|#[\da-f]+|[a-z]+)((?:\s+[\d.]+(?:px|%)){0,2})$/i.exec(part)
        if (!stop || (typeof CSS!=='undefined' && !CSS.supports('color',stop[1]) && !/^rgba?\(/.test(stop[1]))) return
        const positions=stop[2].trim().split(/\s+/)
        for (const offset of positions) {
          const pos=offset?position(offset,length)/length:NaN
          if (pos>1 || pos<0) return
          stops.push({color:color(stop[1]),position:pos})
        }
      }
      if (stops.length<2) return
      if (isNaN(stops[0].position)) stops[0].position=0
      if (isNaN(stops[stops.length-1].position)) stops[stops.length-1].position=1
      let left=0
      for (let k=1;k<stops.length;k++) {
        if (isNaN(stops[k].position)) continue
        const a=stops[left].position, b=stops[k].position=Math.max(a,stops[k].position)
        for(let m=left+1;m<k;m++) stops[m].position=a+(b-a)*(m-left)/(k-left)
        left=k
      }
      return radial?{type:'GRADIENT_RADIAL',...radial,stops}:{type:'GRADIENT_LINEAR',angle,stops}
    }

    // Render just the CSS paint, never the element's text or other children.
    function gradientImage(value:string,node:UINode,size:string,offset:string,repeat:string) {
      const div=document.createElementNS('http://www.w3.org/1999/xhtml','div')
      div.style.width='100%'
      div.style.height='100%'
      div.style.backgroundImage=value
      div.style.backgroundSize=size
      div.style.backgroundPosition=offset
      div.style.backgroundRepeat=repeat
      if (!div.style.backgroundImage) return
      const {width,height}=node
      const scale=Math.min(1,2048/Math.max(width,height))
      const svg='<svg xmlns="http://www.w3.org/2000/svg" width="'+Math.ceil(width*scale)+'" height="'+Math.ceil(height*scale)+'" viewBox="0 0 '+width+' '+height+'" preserveAspectRatio="none"><foreignObject width="100%" height="100%">'+new XMLSerializer().serializeToString(div)+'</foreignObject></svg>'
      return 'data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg)
    }

    function queueBackground(css:CSSStyleDeclaration,node:UINode,el?:Element) {
      const match = (s:string) => /^url\((?:"([^"]+)"|'([^']+)'|([^)]*))\)/.exec(s)?.slice(1).find(Boolean)
      const mask = match(css.maskImage)
      const bg=css.backgroundImage || 'none'
      const layers=mask?[css.maskImage]:cssList(bg)
      const property=(value:string,i:number,fallback:string)=>{
        const list=cssList(value || fallback)
        return list[i%list.length]
      }
      // CSS lists the foreground first. Reserve each paint's place before async decoding.
      for (let i=layers.length-1;i>=0;i--) {
        const value=layers[i]
        const size=property(mask?css.maskSize:css.backgroundSize,i,'auto')
        const offset=property(mask?css.maskPosition:css.backgroundPosition,i,'0% 0%')
        let url=mask || match(value)
        if (!mask && /^(?:repeating-)?(?:linear|radial|conic)-gradient\(/.test(value)) {
          const paint=/^(auto|auto auto|cover|contain|100% 100%)$/.test(size)?gradient(value,node):undefined
          if (paint) {node.fills.push(paint);continue}
          url=gradientImage(value,node,size,offset,property(css.backgroundRepeat,i,'repeat'))
          if (url) queueImage(url,node,true,false)
          else unavailable(node)
          continue
        }
        if (!url && el && bg==='none') {
          const src=el.getAttribute('data-bg') || el.getAttribute('data-background-image') || el.getAttribute('data-background')
          if (src) {
            try { url=new URL(match(src) || src,document.baseURI).href } catch { continue }
          }
        }
        if (!url || !/^(https?:|data:image\/|blob:)/i.test(url)) continue
        const origin=property(mask?css.maskOrigin:css.backgroundOrigin,i,'padding-box')
        let area=new DOMRect(0,0,node.width,node.height)
        if (origin==='content-box') area=contentBox(area,css)
        else if (origin==='padding-box') area=new DOMRect(px(css.borderLeftWidth),px(css.borderTopWidth),
          node.width-px(css.borderLeftWidth)-px(css.borderRightWidth),node.height-px(css.borderTopWidth)-px(css.borderBottomWidth))
        queueImage(url,node,true,size==='contain',
          mask ? (color(css.backgroundColor).a ? css.backgroundColor : css.color) : undefined,{area,size,offset})
      }
    }

    // CSSOM serializes generated strings with quotes, CSS escapes and optional alt text.
    function generatedContent(value:string,el:HTMLElement) {
      let text='', url=''
      const unescapeCSS=(s:string)=>s.replace(/\\([\da-f]{1,6}\s?|.)/gi,(_,code:string)=>{
        if (!/^[\da-f]/i.test(code)) return code
        const n=parseInt(code,16)
        return n && n<=0x10ffff ? String.fromCodePoint(n) : '\uFFFD'
      })
      const tokens=/\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|url\((?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^)]*))\)|attr\(([\w-]+)\))/gy
      for (let token=tokens.exec(value);token;token=tokens.exec(value)) {
        if (token[6]) {
          if (/^(data-|title$|aria-label$|alt$)/i.test(token[6])) text+=el.getAttribute(token[6]) || ''
        } else if (token[1]!==undefined || token[2]!==undefined) text+=unescapeCSS(token[1] ?? token[2])
        else url=unescapeCSS(token[3] ?? token[4] ?? token[5]).trim()
      }
      return {text,url}
    }

    const listIndices=new WeakMap<Element,number>()
    function listMarker(el:HTMLElement,host:CSSStyleDeclaration) {
      const kind=host.listStyleType || (el.parentElement?.localName==='ol'?'decimal':'disc')
      if (kind==='none') return ''
      if (kind==='disc' || kind==='circle' || kind==='square') return {disc:'•',circle:'◦',square:'▪'}[kind]
      if (kind.startsWith('"')) return generatedContent(kind,el).text
      const list=el.parentElement
      if (!list) return ''
      if (!listIndices.has(el)) {
        const items=Array.from(list.children).filter(item=>item.localName==='li' || getComputedStyle(item).display.includes('list-item'))
        const reverse=list.hasAttribute('reversed')
        let ordinal=Number(list.getAttribute('start') ?? (reverse?items.length:1))
        for (const item of items) {
          if (item.hasAttribute('value')) ordinal=Number(item.getAttribute('value'))
          listIndices.set(item,ordinal)
          ordinal+=reverse?-1:1
        }
      }
      const index=listIndices.get(el) ?? 1
      if (/^(lower|upper)-(alpha|latin)$/.test(kind) && index>=1 && index<=26)
        return String.fromCharCode((kind.startsWith('upper')?64:96)+index)+'.'
      return String(index).padStart(kind==='decimal-leading-zero'?2:1,'0')+'.'
    }

    const pseudoSamples:{selector:string,pseudo:string,id:string}[]=[]
    function generatedLayers(el:Element,node:UINode,host:CSSStyleDeclaration,anchor=false) {
      if (typeof CSS==='undefined' || !(el instanceof HTMLElement)) return
      const selectors=['::before','::after']
      if (host.display.includes('list-item')) selectors.push('::marker')
      if (el instanceof HTMLInputElement && el.type==='file') selectors.push('::file-selector-button')
      for (const selector of selectors) {
        const css = getComputedStyle(el,selector)
        const marker=selector==='::marker'
        const normal=!css.content || css.content==='normal'
        if ((normal && !marker && selector!=='::file-selector-button') || css.content==='none' ||
            css.display==='none' || css.visibility==='hidden' || css.opacity==='0') continue
        const content=generatedContent(css.content || '',el)
        const chars=marker && normal && !host.listStyleImage?.startsWith('url(')?listMarker(el,host):content.text
        const contentUrl=marker && normal ? generatedContent(host.listStyleImage || '',el).url : content.url
        const glyph=!!chars && (/^[\uE000-\uF8FF]+$/u.test(chars) || /icon|material symbols|fontawesome/i.test(css.fontFamily))
        const highlight=!chars && (color(css.backgroundColor).a>0 || css.backgroundImage?.includes('gradient('))
        const hasPaint=highlight || [css.backgroundImage,css.maskImage,css.boxShadow,css.backdropFilter].some(v=>v && v!=='none') ||
          [css.borderTopWidth,css.borderRightWidth,css.borderBottomWidth,css.borderLeftWidth].some(v=>px(v)>0)
        const rasterOnly=pixels && !chars && !contentUrl && (selector==='::file-selector-button' ||
          /(?:counters?\(|open-quote|close-quote)/.test(css.content) ||
          [css.borderLeftWidth,css.borderRightWidth,css.borderBottomWidth].some(v=>px(v)!==px(css.borderTopWidth)) ||
          (!!css.clipPath && css.clipPath!=='none'))
        if (!chars && !contentUrl && !hasPaint && !rasterOnly) continue
        const abs = css.position==='absolute' || css.position==='fixed'
        const p=node.padding
        const before=selector!=='::after'
        const inset=(s:string)=>s && /(?:px|%)$/.test(s)
        const ml=px(css.marginLeft), mr=px(css.marginRight), mt=px(css.marginTop), mb=px(css.marginBottom)
        const font=px(css.fontSize)||px(host.fontSize)||16
        const block=css.display==='block' && !abs && !host.display.includes('flex')
        const dx=px(css.paddingLeft)+px(css.paddingRight)+px(css.borderLeftWidth)+px(css.borderRightWidth)
        const dy=px(css.paddingTop)+px(css.paddingBottom)+px(css.borderTopWidth)+px(css.borderBottomWidth)
        let textWidth=font
        if (chars && !glyph && chars.length>1) {
          const ctx=document.createElement('canvas').getContext('2d')
          if (ctx) {
            ctx.font=css.fontStyle+' '+css.fontWeight+' '+font+'px '+css.fontFamily
            textWidth=ctx.measureText(chars).width+px(css.letterSpacing)*chars.length
          } else textWidth=chars.length*font*0.55
        }
        const autoWidth=abs && inset(css.left) && inset(css.right)?
          node.width-position(css.left,node.width)-position(css.right,node.width)-ml-mr:
          chars && !block?textWidth+dx:node.width-p.left-p.right-ml-mr
        const autoHeight=abs && inset(css.top) && inset(css.bottom)?
          node.height-position(css.top,node.height)-position(css.bottom,node.height)-mt-mb:
          chars?(px(css.lineHeight)||font)+dy:node.height
        const w=Math.max(1,inset(css.width)?position(css.width,node.width)+(css.boxSizing==='content-box'?dx:0):autoWidth)
        const h=Math.max(1,inset(css.height)?position(css.height,node.height)+(css.boxSizing==='content-box'?dy:0):autoHeight)
        let x=before?p.left+ml:node.width-p.right-w-mr
        let y=(node.height+p.top-p.bottom-h+mt-mb)/2
        if (marker) {
          x=p.left-(host.listStylePosition==='inside'?0:w+font*0.4)
          y=p.top
        } else if (abs) {
          if (inset(css.left)) x=position(css.left,node.width)+ml
          else if (inset(css.right)) x=node.width-w-position(css.right,node.width)-mr
          if (inset(css.top)) y=position(css.top,node.height)+mt
          else if (inset(css.bottom)) y=node.height-h-position(css.bottom,node.height)-mb
        } else if (block || (host.display.includes('flex') && host.flexDirection==='column')) {
          y=before?p.top+mt:node.height-p.bottom-mb-h
          x=host.alignItems==='center'?(node.width+p.left-p.right-w+ml-mr)/2:p.left+ml
        } else if (host.display.includes('flex') && host.flexDirection!=='row-reverse' && host.direction!=='rtl') {
          const siblings=node.children.filter(n=>!n.name.startsWith('Icon ::'))
          if (siblings.length && host.justifyContent!=='space-between') {
            const gap=px(host.columnGap)
            x=before?Math.min(...siblings.map(n=>n.x))-gap-mr-w:Math.max(...siblings.map(n=>n.x+n.width))+gap+ml
          } else if (!siblings.length && host.justifyContent==='center') x=(node.width+p.left-p.right-w+ml-mr)/2
        }
        if (css.transform && css.transform!=='none') {
          const transform=new DOMMatrixReadOnly(css.transform)
          x+=transform.e; y+=transform.f
        }
        const icon=layer('FRAME',(css.backgroundImage?.includes('gradient(')?'Gradient ':'Icon ')+selector,new DOMRect(x,y,w,h),new DOMRect())
        decorate(icon,css)
        if (rasterOnly) unavailable(icon)
        else if (contentUrl && /^(https?:|data:image\/|blob:)/i.test(contentUrl)) queueImage(contentUrl,icon,true,true)
        else queueBackground(css,icon)
        if (chars && !(glyph && iconGlyph(chars,css,icon))) {
          const bounds=new DOMRect(0,0,w,h)
          const inner=contentBox(bounds,css)
          addText(chars,css,inner,bounds,icon,!block,inner.height,undefined,marker?'RIGHT':undefined)
          icon.name=selector+' / '+chars.slice(0,40)
        }
        if (highlight && abs && !contentUrl && !css.maskImage?.startsWith('url(') && !css.backgroundImage?.startsWith('url(')) weights.set(icon,Math.min(-1,px(css.zIndex)))
        if (before) node.children.unshift(icon)
        else node.children.push(icon)
        if (!anchor && (requestedWidth || pixels) && pseudoSamples.length<300 && el.getRootNode()===document)
          pseudoSamples.push({selector:selectorFor(el),pseudo:selector.slice(2),id:icon.id})
      }
    }

    function queueImage(url:string,node:UINode,background:boolean,fit:boolean,tint?:string,layout?:{area:DOMRect,size:string,offset:string}) {
      const slot:ImageFill={type:'IMAGE',imageRef:'',scaleMode:'FILL'}
      if (background && !tint) node.fills.push(slot)
      backgrounds.push(async()=>{
        const img = new Image()
        img.crossOrigin = 'anonymous'
        img.referrerPolicy = 'no-referrer'
        img.src = url
        try {
          await Promise.race([img.decode(),pause(10000)])
          if (!img.naturalWidth) throw Error()
          if (layout && (tint || Math.max(node.width,node.height)<=512 || node.name.startsWith('Icon ::'))) {
            const b=imageBox(layout.area,img.naturalWidth,img.naturalHeight,layout.size,layout.offset)
            const canvas = document.createElement('canvas')
            canvas.width = Math.min(2048,Math.ceil(node.width*3))
            canvas.height = Math.min(2048,Math.ceil(node.height*3))
            const ctx = canvas.getContext('2d')!
            ctx.scale(canvas.width/node.width,canvas.height/node.height)
            ctx.drawImage(img,b.x,b.y,b.width,b.height)
            if (tint) {
              ctx.globalCompositeOperation = 'source-in'
              ctx.fillStyle = tint
              ctx.fillRect(0,0,node.width,node.height)
              node.fills = []
            }
            image(canvas,node,true,false,tint?undefined:slot)
          } else image(img,node,background,fit,slot)
        } catch { unavailable(node) }
        finally {
          if (!slot.imageRef) {
            const index=node.fills.indexOf(slot)
            if (index!==-1) node.fills.splice(index,1)
          }
        }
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
      node.clipsContent = [css.overflowX || css.overflow,css.overflowY || css.overflow].some(v=>['hidden','clip','scroll','auto'].includes(v))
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
      // CSS blur uses Gaussian sigma. Keep the effect on the generated layer
      // so its halo extends beyond opaque children drawn above it.
      for (const type of ['LAYER_BLUR','BACKGROUND_BLUR'] as const) {
        const filter=type==='LAYER_BLUR'?css.filter:css.backdropFilter
        if (!filter?.includes('blur(')) continue
        const radii=Array.from(filter.matchAll(/blur\(\s*([\d.]+)px\s*\)/g),m=>Number(m[1]))
        const radius=2*Math.hypot(...radii)
        if (radius>0 && Number.isFinite(radius)) node.effects.push({type,radius})
      }
      for (const shadow of css.boxShadow.split(/,(?![^(]*\))/)) {
        const rgba = shadow.match(/rgba?\([^)]+\)/)?.[0]
        const lengths = shadow.match(/-?[\d.]+px/g)?.map(px)
        if (!rgba || !lengths || lengths.length<2) continue
        const [x,y,radius=0,spread=0] = lengths
        node.effects.push({type:shadow.includes('inset')?'INNER_SHADOW':'DROP_SHADOW',
          color:color(rgba),offset:{x,y},radius,spread})
      }
    }

    const closedPanels=new Set(Array.from(document.querySelectorAll('[aria-expanded="false"][aria-controls]'))
      .flatMap(el=>(el.getAttribute('aria-controls') || '').split(/\s+/)))
    // Don't promote descendants of collapsed drawers into the visible parent.
    function hidden(el:Element, css:CSSStyleDeclaration, box:DOMRect) {
      if (css.display==='none' || css.visibility==='hidden' || css.visibility==='collapse' ||
          css.opacity==='0' || css.contentVisibility==='hidden') return true
      if (el.id && closedPanels.has(el.id) && !el.matches('[aria-expanded]')) return true
      if (css.display==='contents') return false
      if (css.clipPath==='inset(50%)' || css.clipPath==='inset(100%)' ||
          css.clip==='rect(0px, 0px, 0px, 0px)') return true
      const clipped=(axis:string)=>['hidden','clip','auto','scroll'].includes(axis)
      if ((!box.width && clipped(css.overflowX || css.overflow)) ||
          (!box.height && clipped(css.overflowY || css.overflow))) return true
      if (el.matches('nav,aside,[role="navigation"],[role="menu"],[role="dialog"],[class*="menu" i],[class*="drawer" i]')) {
        if (el.matches('[inert],[aria-hidden="true"]')) return true
        // A closed drawer translated below the viewport is still inside a long page.
        if (css.position==='fixed' && (box.top>=innerHeight || box.bottom<=0)) return true
      }
      return false
    }

    function clippedByParent(el:Element,box:DOMRect) {
      for (let ancestor=el.parentElement; ancestor && ancestor!==document.body; ancestor=ancestor.parentElement) {
        const css=getComputedStyle(ancestor)
        const bounds=ancestor.getBoundingClientRect()
        if (hidden(ancestor,css,bounds)) return true
        if (css.display==='contents') continue
        if (['hidden','clip','auto','scroll'].includes(css.overflowY || css.overflow) &&
            (box.bottom<=bounds.top || box.top>=bounds.bottom)) return true
        if (['hidden','clip','auto','scroll'].includes(css.overflowX || css.overflow) &&
            (box.right<=bounds.left || box.left>=bounds.right)) return true
      }
      return false
    }

    // z-index on a child cannot escape the parent's stacking context.
    const owners=new Map<UINode,Element>()
    const stacks=new Map<UINode,number[]>()
    function stack(el:Element) {
      const path:number[]=[]
      for (let current:Element|null=el; current; current=current.parentElement) {
        const css=getComputedStyle(current)
        if ((css.zIndex && css.zIndex!=='auto') || ['fixed','sticky'].includes(css.position) ||
            (css.transform && css.transform!=='none') || css.isolation==='isolate' || Number(css.opacity || 1)<1)
          path.unshift(px(css.zIndex))
      }
      return path
    }
    function compareOverlays(a:UINode,b:UINode) {
      const first=owners.get(a), second=owners.get(b)
      if (first && second && document.elementsFromPoint) {
        const left=Math.max(a.x,b.x,0), right=Math.min(a.x+a.width,b.x+b.width,innerWidth)
        const top=Math.max(a.y,b.y,0), bottom=Math.min(a.y+a.height,b.y+b.height,innerHeight)
        if (right>left && bottom>top) {
          const elements=document.elementsFromPoint((left+right)/2,(top+bottom)/2)
          const i=elements.findIndex(el=>first.contains(el)), j=elements.findIndex(el=>second.contains(el))
          if (i>=0 && j>=0 && i!==j) return j-i
        }
      }
      const x=stacks.get(a) || [], y=stacks.get(b) || []
      for(let i=0;i<Math.max(x.length,y.length);i++){
        const diff=(x[i]||0)-(y[i]||0)
        if (diff) return diff
      }
      return 0
    }

    function walk(el:Element, parent:DOMRect, container:UINode, snapshot=false) {
      if (!snapshot && overlays.has(el)) return
      if (el.matches('script,style,template,noscript,head,textarea,select') ||
          (el.localName==='iframe' && !iframes)) return
      const css = getComputedStyle(el)
      const box = el.getBoundingClientRect()
      if (hidden(el,css,box)) return
      if (css.position==='fixed' && box.width && box.height &&
          (box.left>=innerWidth || box.right<=0 || box.top>=innerHeight || box.bottom<=0)) return
      const visible = inside(box)
      const tag = el.localName
      if (tag==='svg' && !visible) return
      const children = el.shadowRoot?.childNodes ?? el.childNodes
      // A zero-size anchor may still paint absolute generated layers outside its box.
      if (!visible && (!box.width || !box.height) && el instanceof HTMLElement && typeof CSS!=='undefined') {
        const anchor:UINode={...container,x:box.x-parent.x,y:box.y-parent.y,width:box.width,height:box.height,children:[]}
        anchor.padding={top:px(css.paddingTop),right:px(css.paddingRight),bottom:px(css.paddingBottom),left:px(css.paddingLeft)}
        generatedLayers(el,anchor,css,true)
        for (const child of anchor.children) {
          if (!inside(new DOMRect(box.x+child.x,box.y+child.y,child.width,child.height))) continue
          child.x+=anchor.x
          child.y+=anchor.y
          child.opacity*=Number(css.opacity || 1)
          container.children.push(child)
        }
      }
      if (!visible && !children.length) return
      const node = visible ? layer('FRAME',el.id || el.classList[0] || tag,box,parent) : container
      if (visible) {
        node.meta = {tagName:tag,role:el.getAttribute('role') || undefined,
          label:(el.getAttribute('aria-label') || el.getAttribute('alt') || '').trim().slice(0,60) || undefined}
        decorate(node,css)
        // Enlarge only the exported frames, leaving the live layout untouched.
        if (expanded.has(el)) node.height += extra
        if (full && el === document.body && !expanded.has(el) && node.clipsContent)
          node.height = Math.max(node.height,area.bottom-box.top)
        container.children.push(node)
        if (el instanceof HTMLInputElement) inputLabel(el,css,box,node)
        if (tag==='iframe' || tag==='video') {
          if (tag==='video' && el instanceof HTMLVideoElement && el.poster && !pixels) {
            queueImage(el.poster,node,false,false)
            return
          }
          node.fills=[]
          if (tag==='iframe') {
            iframeCount++
            if (el.getRootNode()===document) framePaths[node.id]=selectorFor(el)
          }
          node.name=tag==='iframe'?'Iframe screenshot':'Embedded widget'
          unavailable(node)
          return
        }
        if (el instanceof SVGSVGElement || el instanceof HTMLImageElement || el instanceof HTMLCanvasElement) {
          media(el,node,box,css)
          return
        }
        if (node.type==='FRAME') queueBackground(css,node,el)
      }
      const origin = visible ? box : parent
      for (const child of children) {
        if (child instanceof Text) textNode(child,css,origin,node)
        else if (child instanceof Element) walk(child,origin,node,snapshot)
      }
      if (visible) {
        if (node.type==='FRAME') generatedLayers(el,node,css)
        node.children.sort((a,b)=>(weights.get(a) || 0)-(weights.get(b) || 0))
        simpleFlex(node,css)
      }
    }

    // Save top-level floating layers before scrolling can dismiss them.
    const root = layer('FRAME','Page',area,area)
    const floating:UINode = {...root,children:[]}
    const backdrops=new Map<UINode,UINode>()
    function snapshotOverlays() {
      for (const el of document.body.querySelectorAll('*')) {
        const css = getComputedStyle(el)
        if (css.position !== 'fixed' && !el.matches('dialog[open],[role="dialog"],[aria-modal="true"]') &&
            !(css.position==='absolute' && px(css.zIndex)>0 && el.matches('[role="alert"],[role="status"],[class*="banner" i]'))) continue
        if (!inside(el.getBoundingClientRect()) || overlays.has(el) || (pane && el.contains(pane))) continue
        let ancestor = el.parentElement
        while (ancestor && !overlays.has(ancestor) && getComputedStyle(ancestor).opacity!=='0')
          ancestor = ancestor.parentElement
        if (ancestor || clippedByParent(el,el.getBoundingClientRect())) continue
        const index = floating.children.length
        walk(el,area,floating,true)
        const overlay=floating.children[index]
        if (overlay) {
          if (typeof CSS!=='undefined' && el.matches('dialog[open]') && el.matches(':modal')) {
            const style=getComputedStyle(el,'::backdrop')
            const backdrop=layer('FRAME','::backdrop',area,area)
            decorate(backdrop,style)
            queueBackground(style,backdrop)
            backdrops.set(overlay,backdrop)
          }
          overlays.set(el,overlay)
          owners.set(overlay,el)
          stacks.set(overlay,stack(el))
        }
      }
    }
    // Warm up native lazy loading before taking any snapshot, including fixed banners.
    await waitForImages(full ? 2500 : 10000)
    deadline=Date.now()+15000
    let pane = full && pageHeight()<=innerHeight+16 ? mainPane() : undefined
    snapshotOverlays()
    if (full) {
      if (pageHeight() > innerHeight || scrollY) await preload()
      if (pageHeight() <= innerHeight+16) {
        pane = mainPane()
        if (pane) await preload(pane)
      }
      // Intersection observers can add or swap sources while the page scrolls.
      await waitForImages(10000)
    }
    // Some support widgets are inserted during lazy loading.
    if (full && (pixels || iframes)) snapshotOverlays()
    for (let el:Element|null = pane ?? null; el; el=el.parentElement) expanded.add(el)
    extra = pane ? Math.max(0,pane.scrollHeight-pane.clientHeight) : 0
    const width = requestedWidth || (full ? Math.max(innerWidth,html.scrollWidth,document.scrollingElement?.scrollWidth ?? 0) : innerWidth)
    const height = full ? pageHeight()+extra : innerHeight
    area = new DOMRect(full ? -scrollX : 0, full ? -scrollY : 0, width, height)
    root.width = width
    root.height = height
    root.clipsContent = true
    const bg = color(getComputedStyle(html).backgroundColor)
    if (bg.a) root.fills.push({type:'SOLID',color:bg})
    queueBackground(getComputedStyle(html),root)
    walk(document.body,area,root)
    for (const overlay of floating.children.sort(compareOverlays)) {
      const backdrop=backdrops.get(overlay)
      if (backdrop) root.children.push(backdrop)
      root.children.push(overlay)
    }
    await Promise.all(backgrounds.map(load=>load()))
    // Only request bounded, visible leaf regions. No full screenshot in the JSON.
    const crops:{id:string,x:number,y:number,width:number,height:number}[]=[]
    const embeds:typeof crops=[]
    function collect(n:UINode, left:number, top:number) {
      const x=left+n.x, y=top+n.y
      if (failed.has(n) && !n.children.length && n.width>=2 && n.height>=2) {
        if (n.meta?.tagName==='iframe' && iframes && embeds.length<24) {
          // A viewport export only captures the visible intersection. Keep page
          // coordinates for Chrome and parent-relative coordinates for Figma.
          const leftEdge=Math.max(0,x), rightEdge=Math.min(innerWidth,x+n.width)
          const topEdge=Math.max(full && !pane?-scrollY:0,y)
          const bottomEdge=Math.min(full && !pane?height-scrollY:innerHeight,y+n.height)
          const w=rightEdge-leftEdge, h=bottomEdge-topEdge
          if (w>=2 && h>=2) {
            n.x+=leftEdge-x
            n.y+=topEdge-y
            n.width=w
            n.height=h
            embeds.push({id:n.id,x:leftEdge+scrollX,y:topEdge+scrollY,width:w,height:h})
          }
        } else if (pixels && crops.length<24 && x>=0 && x+n.width<=innerWidth+0.5 && n.width*n.height<=2200000 &&
          ((full && !pane && y+scrollY>=0 && y+scrollY+n.height<=height+0.5) ||
           (y>=0 && y+n.height<=innerHeight+0.5))) {
          crops.push({id:n.id,x:x+scrollX,y:y+scrollY,width:n.width,height:n.height})
        }
      }
      for (const child of n.children) collect(child,x,y)
    }
    if ((pixels || iframes) && failed.size) collect(root,area.left,area.top)
    const fontSamples=Array.from(samples,([index,{selector}])=>({index,selector}))
    return {iframeCount,framePaths,fontSamples,pseudoSamples,crops:embeds.concat(crops).slice(0,24),doc:{version:'1.0',url:location.origin,capturedAt:new Date().toISOString(),
      viewportWidth:width,viewportHeight:height,root,assets,fonts:[...fonts.values()],stats},skipped,limited}
  } catch (e) {
    return {error:String(e)}
  } finally {
    for (const reset of restore.reverse()) reset()
  }
}
