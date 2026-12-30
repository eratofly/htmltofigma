import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { capture } from '../dist/capture.js'

function page(markup, setup) {
  const {window:w} = new JSDOM('<body>'+markup, {url:'https://demo.test/private?token=hidden',runScripts:'outside-only'})
  const rect = (...args) => new w.DOMRect(...args)
  w.scrollY = 100
  w.scrollTo = ({top}) => { w.scrollY = top }
  w.setTimeout = cb => queueMicrotask(cb)
  Object.defineProperty(w.document.documentElement,'scrollHeight',{value:1800,configurable:true})
  w.Element.prototype.getBoundingClientRect = function() {
    return this.tagName==='BODY' ? rect(0,-w.scrollY,1024,1800) : rect(20,Number(this.dataset.y || 50)+100-w.scrollY,200,80)
  }
  w.Range.prototype.getBoundingClientRect = () => rect(30,160-w.scrollY,70,20)
  w.Range.prototype.getClientRects = function(){return [this.getBoundingClientRect()]}
  setup?.(w)
  // Exercise the serialized function without access to popup module bindings.
  return w.eval('('+capture.toString()+')')
}

test('full document: local coordinates, fonts, redaction and hidden content',async()=>{
  const run = page(`<div style="background:rgb(255,0,0);font-family:Inter;font-weight:700;font-size:16px;line-height:24px">Hello</div>
    <p hidden>Secret</p><textarea>Secret</textarea><input type=password value=Secret>`)
  const {doc} = await run(true)
  assert.equal(doc.version,'1.0')
  assert.equal(doc.viewportHeight,1800)
  assert.equal(doc.url,'https://demo.test')
  const box = doc.root.children[0].children[0]
  assert.equal(box.y,150)
  assert.equal(box.fills[0].color.r,1)
  const text = box.children[0]
  assert.equal(text.characters,'Hello')
  assert.equal(text.x,10)
  assert.equal(text.y,8)
  assert.equal(doc.fonts[0].style,'Bold')
  assert.equal(doc.stats.textCount,1)
  assert.doesNotMatch(JSON.stringify(doc),/Secret|token/)
})

test('viewport after scroll clips off-screen boxes',async()=>{
  const run = page('<div></div><div data-y="1200"></div>')
  const {doc} = await run(false)
  const body = doc.root.children[0]
  assert.equal(body.y,-100)
  assert.equal(body.children.length,1)
  assert.equal(body.y+body.children[0].y,50)
  assert.equal((await run(true)).doc.root.children[0].children.length,2)
})

test('missing image does not break export',async()=>{
  const {doc,skipped} = await page('<img src="/missing"><div></div>')(true)
  assert.equal(skipped,1)
  assert.equal(doc.stats.imageCount,0)
  assert.equal(doc.root.children[0].children.length,2)
})

test('two instances share one embedded image',async()=>{
  const run = page('<img src="/photo"><img src="/photo">', w=>{
    for (const img of w.document.images) {
      Object.defineProperties(img,{naturalWidth:{value:40},naturalHeight:{value:30}})
    }
    w.HTMLCanvasElement.prototype.getContext = () => ({drawImage(){}})
    w.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,AAAA'
  })
  const {doc} = await run(true)
  const [a,b] = doc.root.children[0].children
  assert.equal(doc.stats.imageCount,2)
  assert.equal(a.imageRef,b.imageRef)
  assert.equal(doc.stats.assetBytes,3)
  assert.equal(Object.keys(doc.assets).length,1)
  assert.match(doc.assets[a.imageRef],/^data:image\/png/)
})

test('scrolling loads new content, follows document growth and restores position',async()=>{
  let win
  const offsets = []
  const run = page('<div></div>', w=>{
    win = w
    w.scrollTo = ({top})=>{
      offsets.push(top)
      w.scrollY = top
      if (top === 1032) {
        Object.defineProperty(w.document.documentElement,'scrollHeight',{value:2800})
        w.document.body.insertAdjacentHTML('beforeend','<section id="lazy" data-y="2400"></section>')
      }
    }
  })
  await run(false)
  assert.equal(offsets.length,0)
  const {doc,limited} = await run(true)
  assert.equal(limited,false)
  assert.ok(offsets.includes(2032))
  assert.equal(doc.viewportHeight,2800)
  assert.equal(doc.root.children[0].children.at(-1).name,'lazy')
  assert.equal(win.scrollY,100)
})

test('fixed height app expands scroll pane and all clipping ancestors',async()=>{
  let pane
  const run = page('<div style="overflow-y:hidden"><main style="overflow-y:auto"><article data-y="2100"></article></main></div>',w=>{
    w.scrollY = 0
    Object.defineProperty(w.document.documentElement,'scrollHeight',{value:768})
    pane = w.document.querySelector('main')
    Object.defineProperties(pane,{scrollHeight:{value:2300},clientHeight:{value:700},clientWidth:{value:900}})
    pane.scrollTop = 300
    pane.scrollTo = ({top})=>{pane.scrollTop=top}
    w.document.body.getBoundingClientRect = ()=>new w.DOMRect(0,0,1024,768)
    pane.parentElement.getBoundingClientRect = pane.getBoundingClientRect = ()=>new w.DOMRect(0,68,900,700)
    pane.firstChild.getBoundingClientRect = ()=>new w.DOMRect(0,2168-pane.scrollTop,100,60)
  })
  const {doc} = await run(true)
  const body = doc.root.children[0]
  const wrapper = body.children[0]
  const main = wrapper.children[0]
  assert.equal(doc.viewportHeight,2368)
  assert.equal(body.height,2368)
  assert.equal(wrapper.height,2300)
  assert.equal(main.height,2300)
  assert.equal(main.children[0].y,2100)
  assert.equal(pane.scrollTop,300)
  assert.equal((await run(false)).doc.viewportHeight,768)
})

test('fixed banner survives removal while scrolling and overlays the page', async()=>{
  const run = page('<div id="banner" style="position:fixed;z-index:10"></div><main></main>', w=>{
    w.scrollTo = ({top})=>{
      w.scrollY = top
      w.document.getElementById('banner')?.remove()
    }
  })
  const {doc} = await run(true)
  assert.equal(doc.root.children.at(-1).name,'banner')
  assert.equal(doc.root.children[0].children.length,1)
  assert.equal(doc.stats.nodeCount,4)
})

test('inline icons resolve sprite symbols and remove active content',async()=>{
  const {doc} = await page(`<svg style="display:none"><symbol id="logo"><path d="M0 0L8 8" onclick="alert(1)"/></symbol></svg>
    <svg aria-label="Logo"><use href="#logo"/></svg>`)(false)
  const icon = doc.root.children[0].children[0]
  assert.equal(icon.type,'VECTOR')
  assert.match(icon.svg,/M0 0L8 8/)
  assert.doesNotMatch(icon.svg,/onclick|<use/)
  assert.equal(icon.name,'Logo')
})

test('measured flex padding and fallback font list are preserved',async()=>{
  const {doc} = await page(`<div style="font-family:Brand,Arial,sans-serif;font-size:16px;display:flex;flex-direction:row;flex-wrap:nowrap;padding:10px;column-gap:8px">Hi</div>`)(false)
  const frame = doc.root.children[0].children[0]
  assert.equal(frame.padding.left,10)
  assert.equal(frame.itemSpacing,8)
  assert.equal(frame.layoutMode,'HORIZONTAL')
  assert.equal(doc.fonts[0].fallbacks[0],'Arial')
})

test('weather label keeps the line break measured in the browser',async()=>{
  const run = page('<div style="font-size:16px;line-height:20px">Магнитное поле</div>',w=>{
    const rect = i=>new w.DOMRect(30,60+i*20,80,20)
    w.Range.prototype.getClientRects = ()=>[rect(0),rect(1)]
    w.Range.prototype.getBoundingClientRect = function(){
      return this.endOffset-this.startOffset===1 ? rect(this.startOffset>=10?1:0) : new w.DOMRect(30,60,80,40)
    }
  })
  const {doc} = await run(false)
  const label = doc.root.children[0].children[0].children[0]
  assert.equal(label.characters,'Магнитное\nполе')
  assert.equal(label.measuredLines,true)
})

test('icon font is exported as pixels instead of a private-use character',async()=>{
  const run=page('<div style="font-size:16px">&#xe001;</div>',w=>{
    w.HTMLCanvasElement.prototype.getContext = ()=>({scale(){},fillText(){},drawImage(){}})
    w.HTMLCanvasElement.prototype.toDataURL = ()=>'data:image/png;base64,AAAA'
  })
  const {doc} = await run(false)
  const icon = doc.root.children[0].children[0].children[0]
  assert.equal(icon.type,'IMAGE')
  assert.equal(doc.stats.imageCount,1)
  assert.equal(doc.stats.textCount,0)
})

test('padded SVG keeps its outer target and inner art dimensions',async()=>{
  const run=page('<svg style="padding:8px"><circle cx="12" cy="12" r="10"/></svg>',w=>{
    w.document.querySelector('svg').getBoundingClientRect=()=>new w.DOMRect(30,40,40,40)
  })
  const {doc}=await run(false)
  const target=doc.root.children[0].children[0]
  assert.equal(target.width,40)
  const art=target.children[0]
  assert.deepEqual([art.x,art.y,art.width,art.height],[8,8,24,24])
  assert.match(art.svg,/width="24"/)
})

test('object-fit contain uses image proportions and asymmetric padding',async()=>{
  const run=page('<img style="padding:4px 8px;object-fit:contain;object-position:50% 50%" src="/logo">',w=>{
    const img=w.document.images[0]
    Object.defineProperties(img,{naturalWidth:{value:40},naturalHeight:{value:20}})
    img.getBoundingClientRect=()=>new w.DOMRect(0,0,48,48)
    w.HTMLCanvasElement.prototype.getContext=()=>({drawImage(){}})
    w.HTMLCanvasElement.prototype.toDataURL=()=>'data:image/png;base64,AAAA'
  })
  const {doc}=await run(false)
  const art=doc.root.children[0].children[0].children[0]
  assert.deepEqual([art.x,art.y,art.width,art.height],[8,16,32,16])
})

test('centered CSS icon keeps transparent padding inside the background',async()=>{
  const draws=[]
  const run=page('<div style="background-image:url(https://demo.test/icon.png);background-size:20px 20px;background-position:50% 50%"></div>',w=>{
    w.document.querySelector('div').getBoundingClientRect=()=>new w.DOMRect(0,0,44,44)
    w.Image=class {
      naturalWidth=20
      naturalHeight=20
      async decode(){}
    }
    w.HTMLCanvasElement.prototype.getContext=()=>({scale(){},drawImage(img,...args){draws.push(args)}})
    w.HTMLCanvasElement.prototype.toDataURL=()=>'data:image/png;base64,AAAA'
  })
  const {doc}=await run(false)
  assert.deepEqual(draws[0],[12,12,20,20])
  assert.equal(doc.stats.imageCount,1)
})

test('collapsed menu cannot promote its text or fixed descendants above the hero',async()=>{
  const run=page(`<div id="collapsed" style="overflow:hidden"><div id="products"></div>
    <div style="position:fixed" id="search"></div></div>
    <button aria-controls="panel" aria-expanded="false"></button>
    <div id="panel" style="position:fixed"><div id="prices"></div></div>
    <main id="hero"></main>`,w=>{
    w.document.querySelector('#collapsed').getBoundingClientRect=()=>new w.DOMRect(0,40,370,0)
  })
  const {doc}=await run(true)
  assert.doesNotMatch(JSON.stringify(doc),/products|search|prices/)
  assert.match(JSON.stringify(doc),/hero/)
})
test('overlapping fixed widgets follow the browser paint order',async()=>{
  const run=page('<div id="cookies" style="position:fixed"></div><div id="gifts" style="position:fixed"></div>',w=>{
    w.document.elementsFromPoint=()=>[w.document.querySelector('#cookies'),w.document.querySelector('#gifts')]
  })
  const {doc}=await run(false)
  assert.equal(doc.root.children.at(-1).name,'cookies')
})
test('widget crops follow the requested area and require pixels mode',async()=>{
  const run=page('<iframe style="position:fixed"></iframe><iframe data-y="1550"></iframe>')
  const enabled=await run(true,undefined,true)
  assert.equal(enabled.crops.length,2)
  assert.ok(enabled.crops.some(c=>c.y===1650))
  assert.equal((await run(false,undefined,true)).crops.length,1)
  assert.equal(enabled.crops[0].width,200)
  assert.equal((await run(true)).crops.length,0)
})

test('font suffixes, italic and variable weights survive capture',async()=>{
  const {doc}=await page(`<div style="font-family:Brand-SemiBold-Italic;font-size:16px">Пример</div>
    <div style="font-family:Brand;font-variation-settings:'wght' 535;font-size:16px">Sample</div>`)(false)
  const [a,b]=doc.fonts
  assert.deepEqual([a.family,a.style,a.weight],['Brand','Semi Bold Italic',600])
  assert.equal(b.weight,535)
  assert.equal(doc.root.children[0].children[1].children[0].textStyle.fontIndex,1)
})

test('current width capture retains the first CSS choice for Cyrillic',async()=>{
  const run=page('<div style="font-family:LatinOnly, Brand; font-size:16px">Пример</div>',w=>{
    w.CanvasRenderingContext2D=class {}
    w.HTMLCanvasElement.prototype.getContext=()=>({
      measureText(){return {width:this.font.includes('Brand')?95:this.font.endsWith('serif')?70:100}}
    })
  })
  const {doc}=await run(false)
  assert.equal(doc.fonts[0].family,'LatinOnly')
  assert.equal(doc.fonts[0].fallbacks[0],'Brand')
})

test('decode lazy picture before export and restore original attributes',async()=>{
  let win
  const actions=[]
  const run=page('<picture><source data-srcset="/large.jpg 2x"><img loading="lazy" src="/placeholder.gif" data-src="/photo.jpg"></picture>',w=>{
    win=w
    const img=w.document.images[0]
    const source=w.document.querySelector('source')
    Object.defineProperty(img,'complete',{value:true})
    img.decode=async()=>{
      actions.push([img.getAttribute('loading'),img.getAttribute('src'),source.getAttribute('srcset')])
      await Promise.resolve()
      Object.defineProperties(img,{naturalWidth:{value:40},naturalHeight:{value:20}})
    }
    w.HTMLCanvasElement.prototype.getContext=()=>({drawImage(){actions.push('draw')}})
    w.HTMLCanvasElement.prototype.toDataURL=()=>'data:image/png;base64,AAAA'
  })
  const {doc}=await run(true)
  assert.deepEqual(actions,[['eager','/photo.jpg','/large.jpg 2x'],'draw'])
  assert.equal(doc.stats.imageCount,1)
  assert.equal(win.document.images[0].getAttribute('loading'),'lazy')
  assert.equal(win.document.images[0].getAttribute('src'),'/placeholder.gif')
  assert.equal(win.document.querySelector('source').hasAttribute('srcset'),false)
})

test('image inserted on scroll is decoded in the final pass',async()=>{
  const run=page('<main></main>',w=>{
    w.scrollTo=({top})=>{
      w.scrollY=top
      if(top<=0 || w.document.images.length) return
      const img=w.document.createElement('img')
      img.dataset.lazySrc='/late.jpg'
      img.decode=async()=>{
        if(img.getAttribute('src')==='/late.jpg') Object.defineProperties(img,{naturalWidth:{value:64},naturalHeight:{value:64}})
      }
      w.document.body.append(img)
    }
    w.HTMLCanvasElement.prototype.getContext=()=>({drawImage(){}})
    w.HTMLCanvasElement.prototype.toDataURL=()=>'data:image/png;base64,AAAA'
  })
  const {doc,skipped}=await run(true)
  assert.equal(doc.stats.imageCount,1)
  assert.equal(skipped,0)
})

test('linear gradient on a banner preserves direction and interpolated stops',async()=>{
  const run=page('<div></div>',w=>{
    const css=w.getComputedStyle
    w.getComputedStyle=el=>{
      const style=css(el)
      if(el.tagName==='DIV') Object.defineProperty(style,'backgroundImage',{value:'linear-gradient(90deg, rgb(255, 0, 0), rgb(0, 0, 0), rgb(255, 0, 255))'})
      return style
    }
  })
  const {doc}=await run(false)
  const fill=doc.root.children[0].children[0].fills[0]
  assert.equal(fill.angle,90)
  assert.equal(fill.stops[1].position,0.5)
})

test('lazy background uses the resolved Bitrix upload path',async()=>{
  let src
  const run=page('<div data-bg="/upload/iblock/abc/banner.jpg"></div>',w=>{
    w.Image=class {
      naturalWidth=20
      naturalHeight=20
      async decode(){src=this.src}
    }
    w.HTMLCanvasElement.prototype.getContext=()=>({scale(){},drawImage(){}})
    w.HTMLCanvasElement.prototype.toDataURL=()=>'data:image/png;base64,AAAA'
  })
  const {doc}=await run(false)
  assert.equal(src,'https://demo.test/upload/iblock/abc/banner.jpg')
  assert.equal(doc.stats.imageCount,1)
})

test('flex arrow sits after measured label, gap and margin, not at right edge',async()=>{
  const run=page('<button style="display:flex;justify-content:center;column-gap:8px;font-size:16px">Buy</button>',w=>{
    const css=w.getComputedStyle
    w.CSS={supports:()=>false}
    w.getComputedStyle=(el,pseudo)=>{
      if (!pseudo) return css(el)
      if (el.tagName!=='BUTTON'||pseudo!=='::after') return {content:'none'}
      const style=css(el)
      Object.assign(style,{content:'""',width:'16px',height:'16px',backgroundColor:'rgb(0, 0, 0)',marginLeft:'4px'})
      return style
    }
  })
  const {doc}=await run(false)
  const button=doc.root.children[0].children[0]
  const icon=button.children.find(n=>n.name==='Icon ::after')
  assert.equal(icon.x,10+70+8+4)
})

test('newsletter has a placeholder and submit caption but excludes typed data',async()=>{
  const run=page(`<input type=email placeholder="Email" style="border:1px solid rgb(0,0,0);padding-left:12px;font-size:16px">
    <input type=submit value="Subscribe" style="font-size:16px">
    <input type=email value="private@example.org" placeholder="secret" style="font-size:16px">`)
  const {doc}=await run(false)
  const [email,submit,filled]=doc.root.children[0].children
  assert.equal(email.children[0].characters,'Email')
  assert.equal(email.children[0].x,13)
  assert.equal(submit.children[0].characters,'Subscribe')
  assert.equal(submit.children[0].textStyle.textAlignHorizontal,'CENTER')
  assert.equal(filled.children.length,0)
  assert.doesNotMatch(JSON.stringify(doc),/private@example|secret/)
})

test('continuation after an inline link keeps separate browser origins',async()=>{
  const run=page('<p style="font-size:14px;line-height:20px"><a>Privacy</a>All emails include an unsubscribe link</p>',w=>{
    const rect=i=>new w.DOMRect(i?30:140,60+i*20,80,20)
    w.Range.prototype.getClientRects=function(){return this.startContainer.data.startsWith('All')?[rect(0),rect(1)]:[rect(0)]}
    w.Range.prototype.getBoundingClientRect=function(){
      return this.endOffset-this.startOffset===1?rect(this.startOffset>=22?1:0):new w.DOMRect(30,60,190,40)
    }
  })
  const {doc}=await run(false)
  const [,first,next]=doc.root.children[0].children[0].children
  assert.equal(first.characters,'All emails include an')
  assert.equal(first.x,120)
  assert.equal(next.characters,'unsubscribe link')
  assert.equal(next.x,10)
  assert.equal(next.y-first.y,20)
})

test('button captures joined font weights and a generated arrow',async()=>{
  const run=page('<button style="font-family:EuclidCircularBSemiBold;font-size:16px;display:flex;column-gap:8px">Create a course</button>',w=>{
    const css=w.getComputedStyle
    w.CSS={supports:()=>false}
    w.getComputedStyle=(el,pseudo)=>{
      if (!pseudo) return css(el)
      if (el.tagName!=='BUTTON'||pseudo!=='::after') return {content:'none'}
      const style=css(el)
      Object.assign(style,{content:'"→"',width:'16px',height:'16px'})
      return style
    }
  })
  const {doc}=await run(false)
  const [label,arrow]=doc.root.children[0].children[0].children
  assert.equal(label.textStyle.fontWeight,600)
  assert.equal(label.textStyle.fontFamily,'EuclidCircularB')
  assert.equal(arrow.children[0].characters,'→')
  assert.equal(arrow.x,88)
})

function mockPseudo(w,styles) {
  const computed=w.getComputedStyle
  w.CSS={supports:()=>false}
  w.getComputedStyle=(el,selector)=>{
    if (!selector) return computed(el)
    const style=styles[el.localName+selector]
    if (!style) return {content:'none'}
    return Object.assign(computed(el),style)
  }
  w.HTMLCanvasElement.prototype.getContext=()=>({measureText:s=>({width:s.length*8}),drawImage(){},scale(){}})
  w.HTMLCanvasElement.prototype.toDataURL=()=>'data:image/png;base64,AAAA'
}

test('block ::before logo is above the heading and retains its own artwork',async()=>{
  const run=page('<h1 style="padding-top:6px;font-size:30px">Turn slides into courses</h1>',w=>{
    mockPseudo(w,{'h1::before':{display:'block',content:'url("https://demo.test/logo.svg") / "iSpring Suite AI"',width:'140px',height:'18px',marginTop:'3px'}})
    w.HTMLImageElement.prototype.decode=async function(){
      assert.equal(this.src,'https://demo.test/logo.svg')
      Object.defineProperties(this,{naturalWidth:{value:140},naturalHeight:{value:18}})
    }
  })
  const {doc}=await run(false)
  const [logo,label]=doc.root.children[0].children[0].children
  assert.deepEqual([logo.name,logo.y,logo.width,logo.height],['Icon ::before',9,140,18])
  assert.equal(logo.fills[0].type,'IMAGE')
  assert.equal(label.characters,'Turn slides into courses')
})

test('generated content remains editable and CSS escapes are decoded',async()=>{
  const run=page('<div data-brand="iSpring Suite" style="font-size:16px"></div>',w=>{
    mockPseudo(w,{'div::before':{content:'attr(data-brand) " AI"',display:'block',lineHeight:'20px'},
      'div::after':{content:'"\\2192 " / "Go"',display:'inline'}})
  })
  const {doc}=await run(false)
  const [before,after]=doc.root.children[0].children[0].children
  assert.equal(before.children[0].characters,'iSpring Suite AI')
  assert.equal(after.children[0].characters,'→')
})

test('ordered list marker respects start and an explicit value',async()=>{
  const run=page('<ol start="4"><li style="font-size:14px">A</li><li value="9" style="font-size:14px">B</li></ol>',w=>{
    mockPseudo(w,{'li::marker':{content:'normal'}})
  })
  const {doc}=await run(false)
  const [first,second]=doc.root.children[0].children[0].children
  assert.equal(first.children[0].children[0].characters,'4.')
  assert.equal(second.children[0].children[0].characters,'9.')
})

test('::first-letter and ::first-line avoid duplicating the first character',async()=>{
  const run=page('<p style="font-size:16px">Hello</p>',w=>{
    mockPseudo(w,{'p::first-line':{fontWeight:'700'},'p::first-letter':{fontSize:'32px'}})
  })
  const {doc}=await run(false)
  const [initial,rest]=doc.root.children[0].children[0].children
  assert.equal(initial.characters,'H')
  assert.equal(initial.textStyle.fontSize,32)
  assert.equal(rest.characters,'ello')
  assert.equal(rest.textStyle.fontWeight,700)
})

test('zero-height logo anchor keeps its visible absolute ::before',async()=>{
  const run=page('<div></div>',w=>{
    w.document.querySelector('div').getBoundingClientRect=()=>new w.DOMRect(30,60,200,0)
    mockPseudo(w,{'div::before':{content:'"iSpring Suite AI"',position:'absolute',top:'-20px',left:'4px',fontSize:'16px',width:'130px',height:'18px'}})
  })
  const {doc}=await run(false)
  const logo=doc.root.children[0].children[0]
  assert.equal(logo.children[0].characters,'iSpring Suite AI')
  assert.deepEqual([logo.x,logo.y],[34,140])
})

function backgroundPage(value,setup){
  return page('<div style="background-color:rgb(255,255,255)">Heading</div>',w=>{
    const css=w.getComputedStyle
    w.getComputedStyle=el=>{
      const style=css(el)
      if(el.tagName==='DIV') Object.defineProperty(style,'backgroundImage',{value})
      return style
    }
    setup?.(w)
  })
}

test('multiple gradients preserve CSS foreground, alpha, center and hard stops',async()=>{
  const {doc}=await backgroundPage('linear-gradient(to right, #fff 0px 50px, rgba(0, 0, 0, 0.4) 100%), radial-gradient(circle 40px at 25% 50%, #f00, transparent)')(false)
  const [solid,radial,linear]=doc.root.children[0].children[0].fills
  assert.equal(solid.type,'SOLID')
  assert.deepEqual([radial.type,radial.cx,radial.cy,radial.rx,radial.ry],['GRADIENT_RADIAL',0.25,0.5,0.2,0.5])
  assert.equal(radial.stops[1].color.a,0)
  assert.equal(linear.type,'GRADIENT_LINEAR')
  assert.equal(linear.angle,90)
  assert.equal(linear.stops[1].position,0.25)
  assert.equal(linear.stops[2].color.a,0.4)
})

test('gradient stays above a loaded image even if a different URL fails',async()=>{
  const {doc,skipped}=await backgroundPage('url("https://demo.test/bad"), linear-gradient(45deg, rgb(255,0,0), transparent), url("https://demo.test/a,b")',w=>{
    w.Image=class {
      get naturalWidth(){return this.src.endsWith('bad')?0:10}
      naturalHeight=10
      async decode(){if(!this.naturalWidth)throw Error('bad')}
    }
    w.HTMLCanvasElement.prototype.getContext=()=>({drawImage(){},scale(){}})
    w.HTMLCanvasElement.prototype.toDataURL=()=>'data:image/png;base64,AAAA'
  })(false)
  const fills=doc.root.children[0].children[0].fills
  assert.deepEqual(Array.from(fills,f=>f.type),['SOLID','IMAGE','GRADIENT_LINEAR'])
  assert.ok(doc.assets[fills[1].imageRef])
  assert.equal(skipped,1)
})

test('conic and repeating backgrounds render separately from the DOM children',async()=>{
  const svg=[]
  const {doc}=await backgroundPage('conic-gradient(red, blue), repeating-linear-gradient(red 0px, blue 5px)',w=>{
    w.HTMLImageElement.prototype.decode=async function(){
      svg.push(decodeURIComponent(this.src))
      Object.defineProperties(this,{naturalWidth:{value:200},naturalHeight:{value:80}})
    }
    w.HTMLCanvasElement.prototype.getContext=()=>({drawImage(){}})
    w.HTMLCanvasElement.prototype.toDataURL=()=>'data:image/png;base64,AAAA'
  })(false)
  assert.equal(svg.length,2)
  assert.match(svg[0],/repeating-linear-gradient/)
  assert.match(svg[1],/conic-gradient/)
  assert.doesNotMatch(svg.join(''),/Heading/)
  assert.equal(doc.stats.imageCount,2)
})

test('iframe-only screenshots include large demos without including video',async()=>{
  const run=page('<iframe></iframe><video></video>',w=>{
    Object.defineProperty(w.document.documentElement,'scrollHeight',{value:4000})
    w.document.querySelector('iframe').getBoundingClientRect=()=>new w.DOMRect(0,200-w.scrollY,1000,2500)
  })
  const {crops,iframeCount}=await run(true,undefined,false,true)
  assert.equal(iframeCount,1)
  assert.equal(crops.length,1)
  assert.deepEqual([crops[0].width,crops[0].height],[1000,2500])
  assert.equal((await run(true,undefined,true,false)).iframeCount,0)
})

test('partially visible iframe captures only visible pixels and moves the image layer',async()=>{
  const run=page('<iframe></iframe>',w=>{
    w.document.querySelector('iframe').getBoundingClientRect=()=>new w.DOMRect(-10,-50,300,120)
  })
  const {doc,crops}=await run(false,undefined,false,true)
  const frame=doc.root.children[0].children[0]
  assert.deepEqual([frame.x,frame.y,frame.width,frame.height],[0,100,290,70])
  assert.deepEqual([crops[0].x,crops[0].y,crops[0].width,crops[0].height],[0,100,290,70])
})

test('a gradient ::before behind opaque cards retains the blur that extends past them',async()=>{
  const run=page('<div class="need__items-wrapper" style="position:relative"><article style="background:white"></article></div>',w=>{
    mockPseudo(w,{'div::before':{content:'""',position:'absolute',top:'0px',left:'0px',width:'100%',height:'100%',
      backgroundImage:'linear-gradient(268.53deg, rgb(209, 214, 246) 1.54%, rgb(255, 240, 246) 98.46%)',
      filter:'blur(24px)',zIndex:'-1'}})
  })
  const {doc}=await run(false)
  const [gradient,card]=doc.root.children[0].children[0].children
  assert.equal(card.meta.tagName,'article')
  assert.equal(gradient.fills[0].type,'GRADIENT_LINEAR')
  assert.equal(gradient.effects[0].type,'LAYER_BLUR')
  assert.equal(gradient.effects[0].radius,48)
  assert.equal(gradient.clipsContent,false)
})
