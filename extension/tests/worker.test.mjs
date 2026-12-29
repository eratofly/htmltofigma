import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
const source = readFileSync(new URL('../dist/worker.js',import.meta.url),'utf8').replace(/^import .*$/m,'')
async function run(fail=false,layout=370,options={}){
  const events=[],messages=[]
  let connect,send
  const chrome={
    runtime:{onConnect:{addListener(cb){connect=cb}}},
    debugger:{
      async attach(){events.push('attach')},
      async detach(){events.push('detach')},
      async sendCommand(_,cmd,o){
        if (cmd==='Page.captureScreenshot') {events.push(o.clip);return {data:'AAAA'}}
        if (options.mobileHeight && o?.width===370) events.push(o.height)
        events.push(o?.width ? [o.width,o.mobile,o.deviceScaleFactor] : o?.enabled??cmd)}
    },
    scripting:{async executeScript({args}){
      if (!args.length) return [{result:events.length?layout:[10,120]}]
      if (typeof args[0]==='number') {events.push(args);return [{}]}
      if (options.pixels) return [{result:{doc:{root:{id:'1',children:[]},assets:{},stats:{assetBytes:0,imageCount:0}},
        skipped:1,crops:[{id:'1',x:10,y:15,width:32,height:32}]}}]
      if (fail && args[1]===370) throw Error('failed')
      return [{result:{doc:{viewportWidth:args[1]}}}]
    }}
  }
  runInNewContext(source,{chrome,capture(){},setTimeout:cb=>cb()})
  connect({postMessage:m=>messages.push(m),onDisconnect:{addListener(){}},onMessage:{addListener(cb){send=cb}}})
  await send({tabId:1,widths:[1920,370],full:true,...options})
  return {events:JSON.parse(JSON.stringify(events)),messages}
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
