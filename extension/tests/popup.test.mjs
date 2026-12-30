import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {JSDOM} from 'jsdom'

test('clipboard feedback follows the write result and resets on changed options',async()=>{
  const {window}=new JSDOM(readFileSync(new URL('../dist/popup.html',import.meta.url),'utf8'))
  const prev=Object.getOwnPropertyDescriptor(globalThis,'navigator')
  const q=selector=>window.document.querySelector(selector)
  globalThis.document=window.document
  globalThis.chrome={tabs:{query:async()=>[{id:1}]},scripting:{executeScript:async()=>[{result:{doc:{viewportWidth:1920,viewportHeight:1080,stats:{nodeCount:1,imageCount:0}}}}]}}
  let finish
  const clipboard={writeText:s=>new Promise(resolve=>{assert.equal(JSON.parse(s).viewportWidth,1920);finish=resolve})}
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{clipboard}})
  try {
    await import('../dist/popup.js')
    q('#iframes').checked=false
    await q('#capture').onclick()
    const copy=q('#copy')
    const write=copy.onclick()
    assert.equal(copy.classList.contains('copied'),false)
    finish()
    await write
    assert.match(copy.textContent,/скопирован/)
    assert.equal(copy.classList.contains('copied'),true)
    clipboard.writeText=async()=>{throw Error('denied')}
    await copy.onclick()
    assert.equal(copy.classList.contains('copied'),false)
    assert.match(q('#status').textContent,/Буфер недоступен/)
    q('#mode').value='viewport'
    q('#mode').onchange()
    assert.ok(q('#background-row').hidden)
    assert.ok(q('section').hidden)
  } finally {
    if(prev)Object.defineProperty(globalThis,'navigator',prev)
    else delete globalThis.navigator
    delete globalThis.document
    delete globalThis.chrome
    window.close()
  }
})
