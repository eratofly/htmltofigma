import { capture } from './capture.js'

type Target = {tabId:number}
type Request = {tabId:number,widths:number[],full:boolean,mobileHeight?:number,pixels?:boolean,iframes?:boolean,background?:boolean}
type Result = Awaited<ReturnType<typeof capture>>
export type Reply = {progress:string} | {result:Result} | {error:string} | {done:true}
export interface Port {
  postMessage(message:Request|Reply):void
  disconnect():void
  onMessage:{addListener(cb:(msg:any)=>void):void}
  onDisconnect:{addListener(cb:()=>void):void}
}

type ZoomSettings = {mode:'automatic'|'manual'|'disabled',scope:'per-origin'|'per-tab'}

declare const chrome: {
  tabs:{
    get(id:number):Promise<{url?:string,status?:string}>
    create(params:{url:string,active:false}):Promise<{id?:number}>
    remove(id:number):Promise<void>
    getZoom(id:number):Promise<number>
    getZoomSettings(id:number):Promise<ZoomSettings>
    setZoomSettings(id:number,settings:ZoomSettings):Promise<void>
    setZoom(id:number,factor:number):Promise<void>
  }
  runtime:{onConnect:{addListener(cb:(port:Port)=>void):void}}
  debugger:{
    attach(t:Target,v:string):Promise<void>
    detach(t:Target):Promise<void>
    sendCommand(t:Target,m:string,params?:object):Promise<unknown>
  }
  scripting:{executeScript<T extends (...args:any[])=>any>(o:{target:Target,func:T,args:Parameters<T>}):Promise<{result?:Awaited<ReturnType<T>>}[]>}
}

// Use the same coordinate system for host and pseudo-element, including after scrolling.
async function measureGenerated(target:Target, result:Extract<Result,{doc:unknown}>) {
  const samples=result.pseudoSamples
  delete result.pseudoSamples
  if (!samples?.length) return
  const send=(method:string,params?:object)=>chrome.debugger.sendCommand(target,method,params)
  type Layer=typeof result.doc.root
  const layers=new Map<string,Layer>()
  function visit(n:Layer) { layers.set(n.id,n); n.children.forEach(visit) }
  visit(result.doc.root)
  async function box(backendNodeId:number) {
    const {model}=await send('DOM.getBoxModel',{backendNodeId}) as {model:{border:number[]}}
    const xs=model.border.filter((_,i)=>i%2===0), ys=model.border.filter((_,i)=>i%2===1)
    const x=Math.min(...xs), y=Math.min(...ys)
    return {x,y,width:Math.max(...xs)-x,height:Math.max(...ys)-y}
  }
  type Pseudo={backendNodeId:number,pseudoType:string}
  try {
    await send('DOM.enable')
    const {root}=await send('DOM.getDocument',{depth:0}) as {root:{nodeId:number}}
    const groups=new Map<string,typeof samples>()
    for (const sample of samples) {
      if (!groups.has(sample.selector)) groups.set(sample.selector,[])
      groups.get(sample.selector)!.push(sample)
    }
    const queue=Array.from(groups.entries())
    async function next() {
      while (queue.length) {
        const [selector,entries]=queue.pop()!
        try {
          const {nodeId}=await send('DOM.querySelector',{nodeId:root.nodeId,selector}) as {nodeId:number}
          if (!nodeId) continue
          const {node}=await send('DOM.describeNode',{nodeId,depth:1}) as {node:{backendNodeId:number,pseudoElements?:Pseudo[]}}
          if (!node.pseudoElements?.length) continue
          const host=await box(node.backendNodeId)
          for (const entry of entries) {
            const pseudo=node.pseudoElements.find(p=>p.pseudoType===entry.pseudo)
            const layer=layers.get(entry.id)
            if (!pseudo || !layer) continue
            const rect=await box(pseudo.backendNodeId)
            if (!(rect.width>0 && rect.height>0)) continue
            const x=rect.x-host.x, y=rect.y-host.y
            const crop=result.crops?.find(c=>c.id===entry.id)
            if (crop) {
              crop.x+=x-layer.x
              crop.y+=y-layer.y
              crop.width=rect.width
              crop.height=rect.height
              if (crop.x<0 || crop.y<0 || crop.width*crop.height>2200000 ||
                  crop.x+crop.width>result.doc.viewportWidth+0.5 || crop.y+crop.height>result.doc.viewportHeight+0.5)
                result.crops=result.crops?.filter(c=>c!==crop)
            }
            const text=layer.children[0]
            if (text?.type==='TEXT') {
              text.width=Math.max(1,text.width+rect.width-layer.width)
              text.y+=(rect.height-layer.height)/2
            }
            Object.assign(layer,{x,y,width:rect.width,height:rect.height})
          }
        } catch { /* Detached or unsupported pseudo: keep the CSS estimate. */ }
      }
    }
    await Promise.all(Array.from({length:Math.min(queue.length,6)},next))
  } catch { /* DevTools geometry is optional. */ }
  finally { await send('DOM.disable').catch(()=>{}) }
}

// DevTools exposes the face used for actual glyphs, including fallback scripts.
// A failed probe leaves the computed CSS stack intact.
async function resolveFonts(target:Target, result:Extract<Result,{doc:unknown}>) {
  const samples=result.fontSamples
  delete result.fontSamples
  if (!samples?.length) return
  const send=(method:string,params?:object)=>chrome.debugger.sendCommand(target,method,params)
  try {
    await send('DOM.enable')
    await send('CSS.enable')
    const {root}=await send('DOM.getDocument',{depth:0}) as {root:{nodeId:number}}
    for (const {index,selector} of samples) {
      const entry=result.doc.fonts[index]
      if (!entry) continue
      try {
        const {nodeId}=await send('DOM.querySelector',{nodeId:root.nodeId,selector}) as {nodeId:number}
        if (!nodeId) continue
        const {fonts}=await send('CSS.getPlatformFontsForNode',{nodeId}) as {
          fonts:{familyName:string,glyphCount:number}[]
        }
        const used=fonts.filter(f=>f.glyphCount>0 && f.familyName && !/emoji/i.test(f.familyName))
          .sort((a,b)=>b.glyphCount-a.glyphCount)[0]
        if (!used || used.familyName===entry.family) continue
        if (entry.sourceFamily) {
          // A platform name can resolve a webfont alias, but cannot override the CSS family.
          entry.platformFamily=used.familyName
          continue
        }
        entry.fallbacks=[...new Set([entry.family,...(entry.fallbacks || [])])].filter(name=>name!==used.familyName)
        entry.family=used.familyName
      } catch { /* The element can disappear during capture. */ }
    }
    function sync(node:typeof result.doc.root) {
      const style=node.textStyle
      if (style && style.fontIndex!==undefined) style.fontFamily=result.doc.fonts[style.fontIndex].family
      node.children.forEach(sync)
    }
    sync(result.doc.root)
  } catch { /* Platform font inspection is optional. */ }
  finally {
    await send('CSS.disable').catch(()=>{})
    await send('DOM.disable').catch(()=>{})
  }
}

type Crop={x:number,y:number,width:number,height:number}

// Ignore rounded corners, browser size labels and fixed widgets near the edges.
export function hasFrameContent(rgba:Uint8ClampedArray) {
  // Trim rare highlights/shadows from corner widgets in the cropped sample.
  const histogram=new Uint32Array(256)
  for (let i=0;i<rgba.length;i+=4) {
    histogram[Math.round((rgba[i]*3+rgba[i+1]*6+rgba[i+2])/10)]++
  }
  const trim=Math.floor(rgba.length/4*0.03)
  let min=0,max=255
  for (let n=0;min<255 && (n+=histogram[min])<=trim;min++) {}
  for (let n=0;max>0 && (n+=histogram[max])<=trim;max--) {}
  return max-min>=12
}

async function frameShot(target:Target, bounds:Crop, selector:string|undefined, full:boolean,
                         remaining:number, stopped:()=>boolean) {
  const wait=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms))
  for (const delay of [350,800,1500,2400]) {
    if (stopped()) break
    const [measurement]=await chrome.scripting.executeScript({target,args:[bounds,selector || '',full],func:(area:Crop,path:string,scroll:boolean)=>{
      const frame=path?document.querySelector(path):null
      if (path && !(frame instanceof HTMLIFrameElement)) return null
      if (scroll) {
        if (frame) frame.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'})
        else window.scrollTo({top:Math.max(0,area.y-(innerHeight-area.height)/2),behavior:'instant'})
      }
      const rect=frame?.getBoundingClientRect()
      const left=rect?.left ?? area.x-scrollX,top=rect?.top ?? area.y-scrollY
      return {x:left,y:top,width:rect?.width ?? area.width,height:rect?.height ?? area.height,
        vw:innerWidth,vh:innerHeight,sx:scrollX,sy:scrollY}
    }})
    const rect=measurement.result
    if (!rect) return
    await wait(delay)
    if (stopped()) break
    const x=full?rect.x:bounds.x-rect.sx,y=full?rect.y:bounds.y-rect.sy
    const w=full?rect.width:bounds.width,h=full?rect.height:bounds.height
    if (w<2 || h<2) continue
    const viewport=x>=-0.5 && y>=-0.5 && x+w<=rect.vw+0.5 && y+h<=rect.vh+0.5
    const scale=Math.min(1,Math.sqrt(2200000/(w*h)),4096/Math.max(w,h))
    // A clipped beyond-viewport screenshot can trigger a Chromium resize and
    // cause a lazy iframe to repaint blank. Prefer the actual composited viewport.
    const options=viewport?{captureBeyondViewport:false}:
      {captureBeyondViewport:true,clip:{x:x+rect.sx,y:y+rect.sy,width:w,height:h,scale}}
    const {data}=await chrome.debugger.sendCommand(target,'Page.captureScreenshot',
      {format:'png',fromSurface:true,...options}) as {data:string}
    if (!data) continue
    const bitmap=await createImageBitmap(await (await fetch('data:image/png;base64,'+data)).blob())
    try {
      const sx=viewport?bitmap.width/rect.vw:1,sy=viewport?bitmap.height/rect.vh:1
      const region=viewport?[Math.max(0,x*sx),Math.max(0,y*sy),w*sx,h*sy]:[0,0,bitmap.width,bitmap.height]
      const ratio=Math.min(1,Math.sqrt(2200000/(region[2]*region[3])),4096/Math.max(region[2],region[3]))
      const canvas=new OffscreenCanvas(Math.max(1,Math.round(region[2]*ratio)),Math.max(1,Math.round(region[3]*ratio)))
      const ctx=canvas.getContext('2d')!
      ctx.drawImage(bitmap,region[0],region[1],region[2],region[3],0,0,canvas.width,canvas.height)
      const sample=new OffscreenCanvas(64,36).getContext('2d')!
      sample.drawImage(canvas,canvas.width*0.20,canvas.height*0.20,canvas.width*0.60,canvas.height*0.60,0,0,64,36)
      if (!hasFrameContent(sample.getImageData(0,0,64,36).data)) continue
      for (const type of ['image/png','image/jpeg']) {
        const blob=await canvas.convertToBlob({type,quality:0.9})
        if (blob.size>remaining) continue
        const url=await new Promise<string>((resolve,reject)=>{
          const reader=new FileReader()
          reader.onload=()=>resolve(String(reader.result))
          reader.onerror=()=>reject(reader.error)
          reader.readAsDataURL(blob)
        })
        return {url,bytes:blob.size}
      }
      return
    } finally {bitmap.close()}
  }
}

chrome.runtime.onConnect.addListener(port=>{
  let stopped = false
  let started = false
  port.onDisconnect.addListener(()=>{ stopped = true })
  port.onMessage.addListener(async({tabId,widths,full,mobileHeight=812,pixels=false,iframes=pixels,background=false}:Request)=>{
    if (started) return
    started = true
    const target = {tabId}
    const snapshots=pixels || iframes
    const current = widths.length===1 && widths[0]===0 && (snapshots || background)
    let temporary:number|undefined
    let attached = false
    let touch = false
    let failure = ''
    let position: number[] | undefined
    let originalZoom: number | undefined
    let originalSettings: ZoomSettings | undefined
    try {
      if (!Number.isInteger(mobileHeight) || mobileHeight<320 || mobileHeight>2000) throw Error('Высота от 320 до 2000 px')
      if (!widths.length || widths.length>2 || (!current && widths.some(w=>w!==1920 && w!==370))) throw Error('Неверные размеры')
      if (background) {
        if (!full) throw Error('Фоновый режим доступен только для всей страницы.')
        const url=(await chrome.tabs.get(tabId)).url
        if (!url || !/^https?:/.test(url)) throw Error('Не удалось получить адрес вкладки.')
        port.postMessage({progress:'Открываю фоновую вкладку…'})
        temporary=(await chrome.tabs.create({url,active:false})).id
        if (temporary===undefined || temporary===tabId) {
          temporary=undefined
          throw Error('Не удалось создать временную вкладку.')
        }
        target.tabId=tabId=temporary
        const until=Date.now()+30000
        while (!stopped) {
          const tab=await chrome.tabs.get(tabId)
          if (tab.status==='complete' && tab.url && tab.url!=='about:blank') {
            if (new URL(tab.url).origin!==new URL(url).origin) throw Error('Фоновая вкладка перенаправлена на другой сайт.')
            break
          }
          if (Date.now()>=until) throw Error('Фоновая вкладка не загрузилась за 30 секунд.')
          await new Promise(resolve=>setTimeout(resolve,200))
        }
        if (stopped) return
      }
      position = (await chrome.scripting.executeScript({target,func:()=>[scrollX,scrollY],args:[]}))[0].result
      await chrome.debugger.attach(target,'1.3')
      attached = true
      if (background) {
        await chrome.debugger.sendCommand(target,'Emulation.setFocusEmulationEnabled',{enabled:true})
        port.postMessage({progress:'Прокручиваю фоновую вкладку…'})
      }
      // Device metrics are in DIPs; browser zoom changes the resulting CSS viewport.
      // Isolate this tab first so other tabs on the same origin keep their zoom.
      const zoom = current ? 1 : await chrome.tabs.getZoom(tabId)
      if (Math.abs(zoom-1)>0.0001) {
        const {mode,scope} = await chrome.tabs.getZoomSettings(tabId)
        if (mode==='automatic') {
          if (scope==='per-origin') {
            await chrome.tabs.setZoomSettings(tabId,{mode,scope:'per-tab'})
            originalSettings = {mode,scope}
          }
          originalZoom = zoom
          await chrome.tabs.setZoom(tabId,1)
        }
      }
      for (const width of widths) {
        if (stopped) break
        const height = current ? 0 : width===370 ? mobileHeight : 1080
        if (!current) {
          port.postMessage({progress:`Захватываю ${width} × ${height} px…`})
          const mobile = width===370
          const metrics = {width,height,screenWidth:width,screenHeight:height,mobile,deviceScaleFactor:mobile?2:1}
          if (mobile || touch) {
            await chrome.debugger.sendCommand(target,'Emulation.setTouchEmulationEnabled', {enabled:mobile})
            touch = mobile
          }
          await chrome.debugger.sendCommand(target,'Emulation.setDeviceMetricsOverride',metrics)
          await new Promise(resolve=>setTimeout(resolve,350))
          if (mobile) {
            // A missing viewport meta tag can produce a 980px layout on a phone.
            const [probe] = await chrome.scripting.executeScript({target,func:()=>document.documentElement.clientWidth,args:[]})
            if (probe.result && Math.abs(probe.result-width)>1) {
              port.postMessage({progress:'Сайт использует широкую мобильную вёрстку. Устанавливаю ширину 370 px…'})
              await chrome.debugger.sendCommand(target,'Emulation.setDeviceMetricsOverride',{...metrics,mobile:false})
            }
          }
        }
        if (stopped) break
        if (full && snapshots) await chrome.scripting.executeScript({target,func:()=>window.scrollTo({top:0,left:0,behavior:'instant'}),args:[]})
        const [{result}] = await chrome.scripting.executeScript({target,func:capture,args:[full,width,pixels,iframes]})
        if (!result || 'error' in result) throw Error(result?.error || 'Нет данных страницы')
        await measureGenerated(target,result)
        if (snapshots && result.crops?.length) {
          const nodes=new Map<string,typeof result.doc.root>()
          const visit=(node:typeof result.doc.root)=>{nodes.set(node.id,node);node.children.forEach(visit)}
          visit(result.doc.root)
          for (const {id,...bounds} of result.crops) {
            if (stopped) break
            const node=nodes.get(id)
            if (!node) continue
            try {
              const iframe=node.meta?.tagName==='iframe'
              if (iframe ? !iframes : !pixels) continue
              // A long page may already contain 16 MiB of ordinary assets.
              const remaining=(iframe?18:16)*1024*1024-result.doc.stats.assetBytes
              if (remaining<=0) continue
              let url:string,bytes:number
              if (iframe) {
                port.postMessage({progress:'Ожидаю содержимое iframe…'})
                const shot=await frameShot(target,bounds,result.framePaths?.[id],full,remaining,()=>stopped)
                if (!shot) continue
                url=shot.url
                bytes=shot.bytes
              } else {
                const {data}=await chrome.debugger.sendCommand(target,'Page.captureScreenshot',{
                  format:'png',clip:{...bounds,scale:1},captureBeyondViewport:full
                }) as {data:string}
                bytes=Math.floor(data.length*0.75)
                if (!data || bytes>remaining) continue
                url='data:image/png;base64,'+data
              }
              if (iframe) result.iframeShots=(result.iframeShots || 0)+1
              node.type='IMAGE'
              delete node.svg
              node.imageRef='crop-'+id
              result.doc.assets[node.imageRef]=url
              result.doc.stats.assetBytes+=bytes
              result.doc.stats.imageCount++
              if (!iframe) result.rasterized=(result.rasterized || 0)+1
              result.skipped--
            } catch { /* Leave unavailable content in the skipped count. */ }
          }
        }
        await resolveFonts(target,result)
        delete result.framePaths
        delete result.crops
        if (!stopped) port.postMessage({result})
      }
    } catch (e) {
      failure = String(e)
    } finally {
      if (attached) {
        if (touch) await chrome.debugger.sendCommand(target,'Emulation.setTouchEmulationEnabled',{enabled:false}).catch(()=>{})
        if (!current) try {
          await chrome.debugger.sendCommand(target,'Emulation.clearDeviceMetricsOverride')
        } catch { failure ||= 'Не удалось сбросить ширину вкладки.' }
        try { await chrome.debugger.detach(target) } catch { /* User detached manually. */ }
        if (originalZoom!==undefined) {
          try {
            // Navigation resets per-tab settings. Never change the new origin's zoom.
            const settings = await chrome.tabs.getZoomSettings(tabId)
            if (settings.mode==='automatic' && settings.scope==='per-tab') {
              try {
                await chrome.tabs.setZoom(tabId,originalZoom)
              } finally {
                if (originalSettings) await chrome.tabs.setZoomSettings(tabId,originalSettings)
              }
            }
          } catch {
            failure += ` Не удалось вернуть масштаб вкладки ${Math.round(originalZoom*100)}%.`
          }
        }
        if (position) {
          const [x,y] = position
          await chrome.scripting.executeScript({target,func:(left:number,top:number)=>window.scrollTo({left,top,behavior:'instant'}),args:[x,y]}).catch(()=>{})
        }
      }
      if (temporary!==undefined) {
        try { await chrome.tabs.remove(temporary) }
        catch { failure ||= 'Не удалось закрыть временную вкладку.' }
      }
      if (!stopped) port.postMessage(failure ? {error:failure} : {done:true})
    }
  })
})
