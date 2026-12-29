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
