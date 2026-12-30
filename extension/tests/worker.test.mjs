import {test} from 'node:test'
import assert from 'node:assert/strict'
let sequence=0
async function run(fail=false,layout=370,options={}){
  const events=[],messages=[]
  let connect,send
  let zoom=options.zoom??1, scope=options.scope??'per-origin'
  const zoomEvents=[]
  const chrome={
    tabs:{
      async get(){return {url:'https://demo.test/',status:'complete'}},
      async create(params){events.push(params);return {id:99}},
      async remove(id){events.push(['remove',id])},
      async getZoom(){return zoom},
      async getZoomSettings(){return {mode:'automatic',scope}},
      async setZoomSettings(id,settings){scope=settings.scope;zoomEvents.push(scope)},
      async setZoom(id,factor){
        assert.equal(scope,'per-tab')
        zoom=factor
        zoomEvents.push(factor)
      }
    },
    runtime:{onConnect:{addListener(cb){connect=cb}}},
    debugger:{
      async attach(){events.push('attach')},
      async detach(){events.push('detach')},
      async sendCommand(_,cmd,o){
        if (cmd==='DOM.describeNode') return {node:{backendNodeId:2,pseudoElements:[{pseudoType:'before',backendNodeId:3}]}}
        if (cmd==='DOM.getBoxModel') return {model:{border:o.backendNodeId===2?[20,50,440,50,440,300,20,300]:[30,60,170,60,170,78,30,78]}}
        if (cmd==='DOM.getDocument') return {root:{nodeId:1}}
        if (cmd==='DOM.querySelector') return {nodeId:2}
        if (cmd==='CSS.getPlatformFontsForNode') return {fonts:[
          {familyName:'Emoji',glyphCount:1},{familyName:'Real Face',glyphCount:12}]}
        if (cmd==='Page.captureScreenshot') {
          events.push(o.clip || 'viewport',o.captureBeyondViewport)

          return {data:'AAAA'}
        }
        if (options.mobileHeight && o?.width===370) events.push(o.height)
        events.push(o?.width ? [o.width,o.mobile,o.deviceScaleFactor] : o?.enabled??cmd)}
    },
    scripting:{async executeScript({args,target}){
      if (options.background) assert.equal(target.tabId,99)
      if (typeof args[0]==='object'){
        const r=args[0]
        events.push([r.y,r.height])
        return [{result:{...r,y:100,sx:0,sy:r.y-100,vw:1920,vh:1080}}]
      }
      if (!args.length) return [{result:events.includes('attach')?layout:[10,120]}]
      if (typeof args[0]==='number') {events.push(args);return [{}]}
      if (args[1] && zoom!==1) return [{result:{error:'Unexpected CSS width: '+Math.round(args[1]/zoom)}}]
      if (options.probe) return [{result:{fontSamples:[{index:0,selector:'html > body > p'}],
        doc:{fonts:[{family:'Alias',sourceFamily:options.sourceFamily}],root:{children:[],textStyle:{fontIndex:0,fontFamily:'Alias'}}}}}]
      if (options.pseudo) return [{result:{doc:{root:{id:'1',children:[{id:'2',children:[],x:0,y:100}]},viewportWidth:1920,viewportHeight:1080,assets:{},stats:{assetBytes:0,imageCount:0}},
        skipped:1,crops:[{id:'2',x:20,y:150,width:180,height:50}],pseudoSamples:[{id:'2',pseudo:'before',selector:'h1'}]}}]
      if (options.pixels || options.iframes) return [{result:{doc:{root:{id:'1',meta:{tagName:options.tag},children:[]},assets:{},stats:{assetBytes:0,imageCount:0}},
        skipped:1,crops:[{id:'1',x:10,y:options.cropY??15,width:options.cropWidth??32,height:options.cropHeight??32}]}}]
      if (fail && args[1]===370) throw Error('failed')
      return [{result:{doc:{viewportWidth:args[1]}}}]
    }}
  }
  const timer=globalThis.setTimeout
  let samples=0
  globalThis.OffscreenCanvas=class {
    constructor(width,height){this.width=width;this.height=height}
    getContext(){return {drawImage(){},getImageData(){return {data:[0,0,0,255,255*(++samples>(options.blank??0)),0,0,255]}}}}
    async convertToBlob({type}){return {size:options.rejectPNG&&type==='image/png'?20e6:3,type}}
  }
  globalThis.createImageBitmap=async()=>({width:1920,height:1080,close(){}})
  globalThis.FileReader=class {readAsDataURL(blob){this.result='data:'+blob.type+';base64,AAAA';this.onload()}}
  globalThis.chrome=chrome
  globalThis.setTimeout=cb=>cb()
  try {
    await import('../dist/worker.js?test='+sequence++)
    connect({postMessage:m=>messages.push(m),onDisconnect:{addListener(){}},onMessage:{addListener(cb){send=cb}}})
    await send({tabId:1,widths:[1920,370],full:true,...options})
  } finally {
    globalThis.setTimeout=timer
    delete globalThis.chrome
    delete globalThis.OffscreenCanvas
    delete globalThis.createImageBitmap
    delete globalThis.FileReader
  }
  return {zoom,scope,zoomEvents,events:JSON.parse(JSON.stringify(events)),messages}
}
for(const fail of [true,false]) test('responsive restores metrics and scroll after '+(fail?'error':'success'),async()=>{
  const {events,messages}=await run(fail)
  assert.deepEqual(events,['attach',[1920,false,1],true,[370,true,2],false,'Emulation.clearDeviceMetricsOverride','detach',[10,120]])
  if(fail) assert.match(messages.at(-1).error,/failed/)
  else {
    assert.equal(messages.at(-1).done,true)
    assert.deepEqual(messages.filter(m=>m.result).map(m=>m.result.doc.viewportWidth),[1920,370])
  }
})
test('a wide default layout falls back to 370 CSS pixels',async()=>{
  const {events}=await run(false,980)
  assert.deepEqual(events.slice(2,6),[true,[370,true,2],[370,false,2],false])
})
test('custom mobile height and bounded widget PNG are sent to the popup',async()=>{
  const {events,messages}=await run(false,370,{mobileHeight:691,widths:[370],pixels:true})
  assert.ok(events.includes(691))
  assert.deepEqual(events.find(e=>e.scale),{x:10,y:15,width:32,height:32,scale:1})
  const result=messages.find(m=>m.result).result
  assert.equal(result.doc.root.type,'IMAGE')
  assert.equal(result.doc.assets['crop-1'],'data:image/png;base64,AAAA')
  assert.equal(result.skipped,0)
})
test('mobile capture resolves a CSS alias using the rendered platform font',async()=>{
  const {messages}=await run(false,370,{probe:true,widths:[370]})
  const result=messages.find(m=>m.result).result
  assert.equal(result.doc.fonts[0].family,'Real Face')
  assert.equal(result.doc.fonts[0].fallbacks[0],'Alias')
  assert.equal(result.doc.root.textStyle.fontFamily,'Real Face')
  assert.equal(result.fontSamples,undefined)
})

test('the mobile platform probe does not replace a declared website family',async()=>{
  const {messages}=await run(false,370,{probe:true,sourceFamily:'Alias',widths:[370]})
  const {doc}=messages.find(m=>m.result).result
  assert.equal(doc.fonts[0].family,'Alias')
  assert.equal(doc.fonts[0].platformFamily,'Real Face')
  assert.equal(doc.root.textStyle.fontFamily,'Alias')
})

test('full page screenshot clip for an embedded demo below the fold',async()=>{
  const {events}=await run(false,370,{widths:[1920],pixels:true,cropY:1550})
  const clip=events.findIndex(e=>e.y===1550)
  assert.ok(clip>=0)
  assert.equal(events[clip+1],true)
})

for (const zoom of [0.8,0.7]) test('adaptive export at '+zoom*100+'% restores zoom after success and failure',async()=>{
  for (const fail of [false,true]) {
    const result=await run(fail,370,{zoom})
    assert.deepEqual(result.zoomEvents,['per-tab',1,zoom,'per-origin'])
    assert.equal(result.zoom,zoom)
    assert.equal(result.scope,'per-origin')
    assert.deepEqual(result.events.at(-1),[10,120])
    if (fail) assert.match(result.messages.at(-1).error,/failed/)
    else {
      assert.equal(result.messages.at(-1).done,true)
      assert.deepEqual(result.messages.filter(m=>m.result).map(m=>m.result.doc.viewportWidth),[1920,370])
    }
  }
})

test('normal zoom is untouched and existing tab-only zoom stays tab-only',async()=>{
  assert.deepEqual((await run()).zoomEvents,[])
  const result=await run(false,370,{zoom:0.8,scope:'per-tab'})
  assert.deepEqual(result.zoomEvents,[1,0.8])
  assert.equal(result.scope,'per-tab')
})

test('current width iframe crop scrolls into view without changing zoom or metrics',async()=>{
  const {events,messages,zoomEvents}=await run(false,370,{widths:[0],zoom:0.8,pixels:true,tag:'iframe',cropY:1650})
  assert.deepEqual(zoomEvents,[])
  assert.deepEqual(events.slice(0,2),['attach',[1650,32]])
  assert.deepEqual(events.slice(-2),['detach',[10,120]])
  assert.equal(messages.find(m=>m.result).result.doc.root.type,'IMAGE')
})

test('DevTools geometry adjusts the ::before layer and its PNG together',async()=>{
  const {events,messages}=await run(false,370,{widths:[1920],pixels:true,pseudo:true})
  const result=messages.find(m=>m.result).result
  const logo=result.doc.root.children[0]
  assert.deepEqual([logo.x,logo.y,logo.width,logo.height],[10,10,140,18])
  assert.deepEqual(events.find(e=>e.scale),{x:30,y:60,width:140,height:18,scale:1})
  assert.equal(result.pseudoSamples,undefined)
})

test('iframe screenshot has independent switch, bounded scale and JPEG retry',async()=>{
  const {events,messages}=await run(false,370,{widths:[0],iframes:true,pixels:false,tag:'iframe',cropWidth:1500,cropHeight:2000,rejectPNG:true})
  const shots=events.filter(e=>e.scale)
  assert.equal(shots.length,1)
  assert.ok(shots[0].scale<1)
  const result=messages.find(m=>m.result).result
  assert.equal(result.iframeShots,1)
  assert.equal(result.doc.assets['crop-1'],'data:image/jpeg;base64,AAAA')
  assert.equal(result.skipped,0)
})

test('iframe waits for a painted viewport and does not report blank pixels as a success',async()=>{
  for (const blank of [2,10]) {
    const {events,messages}=await run(false,370,{widths:[1920],iframes:true,tag:'iframe',cropWidth:1398,cropHeight:749,cropY:1354,blank})
    const result=messages.find(m=>m.result).result
    assert.equal(events.filter(e=>e==='viewport').length,Math.min(blank+1,4))
    assert.equal(result.iframeShots||0,blank===2?1:0)
    assert.equal(result.skipped,blank===2?0:1)
  }
})

test('temporary inactive tab is removed after successful and failed export',async()=>{
  for (const fail of [true,false]){
    const {events,messages}=await run(fail,370,{background:true})
    assert.deepEqual(events[0],{url:'https://demo.test/',active:false})
    assert.deepEqual(events.at(-1),['remove',99])
    assert.equal(!!messages.at(-1).done,!fail)
  }
})

test('a corner of an overlay cannot turn a flat iframe screenshot into a successful capture',async()=>{
  globalThis.chrome={runtime:{onConnect:{addListener(){}}}}
  try {
    const {hasFrameContent}=await import('../dist/worker.js?test='+sequence++)
    const rgba=new Uint8ClampedArray(64*36*4)
    for (let i=0;i<rgba.length;i+=4) rgba.set([251,244,236,255],i)
    rgba.fill(100,rgba.length-4*40)
    assert.equal(hasFrameContent(rgba),false)
    rgba.fill(60,0,4*200)
    assert.equal(hasFrameContent(rgba),true)
  } finally {delete globalThis.chrome}
})
