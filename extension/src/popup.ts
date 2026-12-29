import { capture } from './capture.js'

declare const chrome: {
  tabs: { query(options: {active: true, currentWindow: true}): Promise<{id?: number}[]> }
  scripting: {
    executeScript(options: {target: {tabId: number}, func: typeof capture, args: [boolean]}):
      Promise<{result?: Awaited<ReturnType<typeof capture>>}[]>
  }
}

const start = document.querySelector<HTMLButtonElement>('#capture')!
const mode = document.querySelector('select')!
const output = document.querySelector('section')!
const status = document.querySelector('#status')!
let json = ''
let summary = ''

mode.onchange = () => {
  output.hidden = true
  status.textContent = ''
  json = ''
}

start.onclick = async () => {
  output.hidden = true
  start.disabled = mode.disabled = true
  json = ''
  status.textContent = mode.value === 'full' ? 'Прокручиваю страницу для загрузки блоков. Оставьте окно открытым…' : 'Собираю слои и изображения…'
  try {
    const [tab] = await chrome.tabs.query({active:true, currentWindow:true})
    if (tab?.id == null) throw Error('Нет активной вкладки')
    const [{result}] = await chrome.scripting.executeScript({
      target: {tabId:tab.id}, func:capture, args:[mode.value === 'full']
    })
    if (!result) throw Error('Попробуйте захватить видимую область.')
    if ('error' in result) throw Error(result.error)
    const {doc, skipped} = result
    json = JSON.stringify(doc)
    summary = `${doc.viewportWidth} × ${doc.viewportHeight} px · Слоёв: ${doc.stats.nodeCount} · Текстов: ${doc.stats.textCount} · Изображений: ${doc.stats.imageCount}`
    if (result.limited) summary += '\nПрокрутка остановилась до конца страницы. Часть блоков могла не загрузиться.'
    if (skipped) summary += `\nНедоступных изображений: ${skipped}`
    status.textContent = summary
    output.hidden = false
  } catch (e) {
    status.textContent = 'Захват не удался. Откройте обычную веб-страницу.\n' + String(e)
  } finally {
    start.disabled = mode.disabled = false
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
