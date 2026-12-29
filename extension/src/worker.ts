import { capture } from './capture.js'

type Target = {tabId:number}
type Request = {tabId:number,widths:number[],full:boolean,mobileHeight?:number,pixels?:boolean}
type Result = Awaited<ReturnType<typeof capture>>
export type Reply = {progress:string} | {result:Result} | {error:string} | {done:true}
export interface Port {
  postMessage(message:Request|Reply):void
  disconnect():void
  onMessage:{addListener(cb:(msg:any)=>void):void}
  onDisconnect:{addListener(cb:()=>void):void}
}

declare const chrome: {
  runtime:{onConnect:{addListener(cb:(port:Port)=>void):void}}
  debugger:{
    attach(t:Target,v:string):Promise<void>
    detach(t:Target):Promise<void>
    sendCommand(t:Target,m:string,params?:object):Promise<unknown>
  }
  scripting:{executeScript<T extends (...args:any[])=>any>(o:{target:Target,func:T,args:Parameters<T>}):Promise<{result?:Awaited<ReturnType<T>>}[]>}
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

chrome.runtime.onConnect.addListener(port=>{
  let stopped = false
  let started = false
  port.onDisconnect.addListener(()=>{ stopped = true })
  port.onMessage.addListener(async({tabId,widths,full,mobileHeight=812,pixels=false}:Request)=>{
    if (started) return
    started = true
    const target = {tabId}
    let attached = false
    let touch = false
    let failure = ''
    let position: number[] | undefined
    try {
      if (!Number.isInteger(mobileHeight) || mobileHeight<320 || mobileHeight>2000) throw Error('Высота от 320 до 2000 px')
      if (!widths.length || widths.length>2 || widths.some(w=>w!==1920 && w!==370)) throw Error('Неверные размеры')
      position = (await chrome.scripting.executeScript({target,func:()=>[scrollX,scrollY],args:[]}))[0].result
      await chrome.debugger.attach(target,'1.3')
      attached = true
      for (const width of widths) {
        if (stopped) break
        const height = width===370 ? mobileHeight : 1080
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
        if (stopped) break
        if (full && pixels) await chrome.scripting.executeScript({target,func:()=>window.scrollTo({top:0,left:0,behavior:'instant'}),args:[]})
        const [{result}] = await chrome.scripting.executeScript({target,func:capture,args:[full,width,pixels]})
        if (!result || 'error' in result) throw Error(result?.error || 'Нет данных страницы')
        if (pixels && result.crops?.length) {
          const nodes=new Map<string,typeof result.doc.root>()
          const visit=(node:typeof result.doc.root)=>{nodes.set(node.id,node);node.children.forEach(visit)}
          visit(result.doc.root)
          for (const {id,...bounds} of result.crops) {
            if (stopped) break
            const node=nodes.get(id)
            if (!node) continue
            try {
              const {data}=await chrome.debugger.sendCommand(target,'Page.captureScreenshot',{
                format:'png',clip:{...bounds,scale:1},captureBeyondViewport:false
              }) as {data:string}
              if (!data || result.doc.stats.assetBytes+data.length*0.75>16*1024*1024) continue
              node.type='IMAGE'
              delete node.svg
              node.imageRef='crop-'+id
              result.doc.assets[node.imageRef]='data:image/png;base64,'+data
              result.doc.stats.assetBytes+=Math.floor(data.length*0.75)
              result.doc.stats.imageCount++
              result.rasterized=(result.rasterized || 0)+1
              result.skipped--
            } catch { /* Leave unavailable content in the skipped count. */ }
          }
        }
        await resolveFonts(target,result)
        delete result.crops
        if (!stopped) port.postMessage({result})
      }
    } catch (e) {
      failure = String(e)
    } finally {
      if (attached) {
        if (touch) await chrome.debugger.sendCommand(target,'Emulation.setTouchEmulationEnabled',{enabled:false}).catch(()=>{})
        try {
          await chrome.debugger.sendCommand(target,'Emulation.clearDeviceMetricsOverride')
        } catch { failure ||= 'Не удалось сбросить ширину вкладки.' }
        try { await chrome.debugger.detach(target) } catch { /* User detached manually. */ }
        if (position) {
          const [x,y] = position
          await chrome.scripting.executeScript({target,func:(left:number,top:number)=>window.scrollTo({left,top,behavior:'instant'}),args:[x,y]}).catch(()=>{})
        }
      }
      if (!stopped) port.postMessage(failure ? {error:failure} : {done:true})
    }
  })
})
