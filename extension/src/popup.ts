import type { Port, Reply } from './worker.js'
import { capture } from './capture.js'

declare const chrome: {
  runtime:{connect():Port}
  tabs: { query(options: {active: true, currentWindow: true}): Promise<{id?: number,url?:string}[]> }
  permissions:{request(options:{origins:string[]}):Promise<boolean>}
  scripting: {
    executeScript(options: {target: {tabId: number}, func: typeof capture, args: [boolean]}):
      Promise<{result?: Awaited<ReturnType<typeof capture>>}[]>
  }
}

const copy = document.querySelector<HTMLButtonElement>('#copy')!
const background = document.querySelector<HTMLInputElement>('#background')!
function resetCopy() {
  copy.textContent='Скопировать JSON'
  copy.classList.remove('copied')
}
const start = document.querySelector<HTMLButtonElement>('#capture')!
const sizes = document.querySelector<HTMLSelectElement>('#sizes')!
const mode = document.querySelector<HTMLSelectElement>('#mode')!
const output = document.querySelector('section')!
const status = document.querySelector('#status')!
const height = document.querySelector<HTMLInputElement>('#height')!
const iframes = document.querySelector<HTMLInputElement>('#iframes')!
const pixels = document.querySelector<HTMLInputElement>('#pixels')!
let json = ''
let summary = ''

background.onchange = sizes.onchange = mode.onchange = height.onchange = iframes.onchange = pixels.onchange = () => {
  resetCopy()
  document.querySelector<HTMLElement>('#background-row')!.hidden=mode.value!=='full'
  document.querySelector<HTMLElement>('#mobile')!.hidden = !sizes.value.includes('370')
  if (!pixels.dataset.changed) pixels.checked = !!sizes.value
  output.hidden = true
  status.textContent = ''
  json = ''
}

pixels.addEventListener('input',()=>{pixels.dataset.changed='true'})

type Result = Awaited<ReturnType<typeof capture>>
function responsive(tabId:number,widths:number[],full:boolean):Promise<Result[]> {
  return new Promise((resolve,reject)=>{
    const port = chrome.runtime.connect()
    const rows:Result[] = []
    port.onDisconnect.addListener(()=>reject(Error('Связь с расширением потеряна')))
    port.onMessage.addListener((reply:Reply)=>{
      if ('progress' in reply) status.textContent = reply.progress
      else if ('result' in reply) rows.push(reply.result)
      else {
        if ('error' in reply) reject(Error(reply.error))
        else if (rows.length!==widths.length) reject(Error('Получены не все экраны'))
        else resolve(rows)
        port.disconnect()
      }
    })
    port.postMessage({tabId,widths,full,mobileHeight:widths.includes(370)?height.valueAsNumber:812,pixels:pixels.checked,iframes:iframes.checked,background:full && background.checked})
  })
}

start.onclick = async () => {
  if (sizes.value.includes('370') && !height.reportValidity()) return
  resetCopy()
  output.hidden = true
  start.disabled = background.disabled = sizes.disabled = mode.disabled = iframes.disabled = pixels.disabled = height.disabled = true
  json = ''
  status.textContent = mode.value === 'full' ? 'Загружаю изображения и прокручиваю страницу. Оставьте окно открытым…' : 'Дожидаюсь загрузки изображений…'
  try {
    const [tab] = await chrome.tabs.query({active:true, currentWindow:true})
    if (tab?.id == null) throw Error('Нет активной вкладки')
    const full = mode.value==='full'
    const hidden=full && background.checked
    if (hidden) {
      const url=new URL(tab.url || 'about:blank')
      if (!['https:','http:'].includes(url.protocol)) throw Error('Фоновый режим доступен для сайтов HTTP и HTTPS.')
      const granted=await chrome.permissions.request({origins:[url.protocol+'//'+url.hostname+'/*']})
      if (!granted) throw Error('Для фоновой вкладки нужен доступ к этому сайту. Можно отключить фоновый режим.')
    }
    const results = hidden || sizes.value || pixels.checked || iframes.checked ? await responsive(tab.id,sizes.value?sizes.value.split(',').map(Number):[0],full) :
      (await chrome.scripting.executeScript({target:{tabId:tab.id},func:capture,args:[full]})).map(row=>row.result)
    const descriptions:string[] = []
    const documents = results.map(result=>{
      if (!result || 'error' in result) throw Error(result?.error || 'Нет данных страницы')
      const {doc,skipped,limited} = result
      descriptions.push(`${doc.viewportWidth} × ${doc.viewportHeight} px · Слоёв: ${doc.stats.nodeCount} · Изображений: ${doc.stats.imageCount}` +
        (result.iframeCount ? ` · Снимки iframe: ${result.iframeShots || 0}/${result.iframeCount}` : '') + (result.rasterized ? ` · PNG: ${result.rasterized}` : '') + (limited?' · Прокрутка неполная':'') + (skipped?` · Пропущено изображений: ${skipped}`:''))
      return doc
    })
    json = JSON.stringify(documents.length===1 ? documents[0] : {version:'1.1',documents})
    summary = descriptions.join('\n')
    status.textContent = summary
    output.hidden = false
  } catch (e) {
    status.textContent = 'Захват не удался. '+String(e instanceof Error?e.message:e)
  } finally {
    start.disabled = background.disabled = sizes.disabled = mode.disabled = iframes.disabled = pixels.disabled = height.disabled = false
  }
}

copy.onclick = async () => {
  const payload=json
  if (!payload) return
  resetCopy()
  copy.disabled=true
  try {
    await navigator.clipboard.writeText(payload)
    if (payload!==json) return
    copy.textContent='✓ JSON скопирован'
    copy.classList.add('copied')
    status.textContent=summary
  } catch {
    if (payload===json) status.textContent = 'Буфер недоступен. Скачайте файл и откройте его в плагине Figma.'
  } finally { copy.disabled=false }
}

document.querySelector<HTMLButtonElement>('#save')!.onclick = () => {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([json], {type:'application/json'}))
  link.download = 'htmltofigma.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 5000)
}
