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
test('only visible widget areas become PNG candidates and only when enabled',async()=>{
  const run=page('<iframe style="position:fixed"></iframe><iframe data-y="1550"></iframe>')
  const enabled=await run(true,undefined,true)
  assert.equal(enabled.crops.length,1)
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
