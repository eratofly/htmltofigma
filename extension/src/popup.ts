import type { Port, Reply } from './worker.js'
import { capture } from './capture.js'

declare const chrome: {
  runtime:{connect():Port}
  tabs: { query(options: {active: true, currentWindow: true}): Promise<{id?: number}[]> }
  scripting: {
    executeScript(options: {target: {tabId: number}, func: typeof capture, args: [boolean]}):
      Promise<{result?: Awaited<ReturnType<typeof capture>>}[]>
  }
}

const start = document.querySelector<HTMLButtonElement>('#capture')!
const sizes = document.querySelector<HTMLSelectElement>('#sizes')!
const mode = document.querySelector<HTMLSelectElement>('#mode')!
const output = document.querySelector('section')!
const status = document.querySelector('#status')!
const height = document.querySelector<HTMLInputElement>('#height')!
const pixels = document.querySelector<HTMLInputElement>('#pixels')!
let json = ''
let summary = ''

sizes.onchange = mode.onchange = height.onchange = pixels.onchange = () => {
  document.querySelector<HTMLElement>('#mobile')!.hidden = !sizes.value.includes('370')
  document.querySelector<HTMLElement>('#fallback')!.hidden = !sizes.value
  output.hidden = true
  status.textContent = ''
  json = ''
}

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
    port.postMessage({tabId,widths,full,mobileHeight:widths.includes(370)?height.valueAsNumber:812,pixels:pixels.checked})
  })
}

start.onclick = async () => {
  if (sizes.value.includes('370') && !height.reportValidity()) return
  output.hidden = true
  start.disabled = sizes.disabled = mode.disabled = pixels.disabled = height.disabled = true
  json = ''
  status.textContent = mode.value === 'full' ? 'Загружаю изображения и прокручиваю страницу. Оставьте окно открытым…' : 'Дожидаюсь загрузки изображений…'
  try {
    const [tab] = await chrome.tabs.query({active:true, currentWindow:true})
    if (tab?.id == null) throw Error('Нет активной вкладки')
    const full = mode.value==='full'
    const results = sizes.value ? await responsive(tab.id,sizes.value.split(',').map(Number),full) :
      (await chrome.scripting.executeScript({target:{tabId:tab.id},func:capture,args:[full]})).map(row=>row.result)
    const descriptions:string[] = []
    const documents = results.map(result=>{
      if (!result || 'error' in result) throw Error(result?.error || 'Нет данных страницы')
      const {doc,skipped,limited} = result
      descriptions.push(`${doc.viewportWidth} × ${doc.viewportHeight} px · Слоёв: ${doc.stats.nodeCount} · Изображений: ${doc.stats.imageCount}` +
        (result.rasterized ? ` · PNG: ${result.rasterized}` : '') + (limited?' · Прокрутка неполная':'') + (skipped?` · Пропущено изображений: ${skipped}`:''))
      return doc
    })
    json = JSON.stringify(documents.length===1 ? documents[0] : {version:'1.1',documents})
    summary = descriptions.join('\n')
    status.textContent = summary
    output.hidden = false
  } catch (e) {
    status.textContent = 'Захват не удался. Откройте обычную веб-страницу.\n' + String(e)
  } finally {
    start.disabled = sizes.disabled = mode.disabled = pixels.disabled = height.disabled = false
  }
}

document.querySelector<HTMLButtonElement>('#copy')!.onclick = async () => {
  try {
    await navigator.clipboard.writeText(json)
    status.textContent = summary + '\nJSON скопирован'
  } catch {
    status.textContent = 'Буфер недоступен. Скачайте файл и скопируйте его содержимое.'
  }
}

document.querySelector<HTMLButtonElement>('#save')!.onclick = () => {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([json], {type:'application/json'}))
  link.download = 'htmltofigma.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 5000)
}
