import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'

const code = readFileSync(new URL('../dist/code.js',import.meta.url),'utf8')
function plugin(){
  const messages = [], closed = [], texts = [], vectors = []
  let id = 0
  const frame = () => ({
    type:'FRAME', id:String(++id),children:[], resize(w,h){this.width=w; this.height=h},
    setPluginData(k,v){this[k]=v},getPluginData(k){return this[k]},
    insertChild(i,n){this.children.splice(i,0,n);n.parent=this},
    remove(){this.parent.children.splice(this.parent.children.indexOf(this),1);this.removed=true},
    appendChild(n){this.children.push(n); n.parent=this}
  })
  const figma = {
    ui:{postMessage(msg){messages.push(msg)}}, showUI(){}, notify(){},
    closePlugin(msg){closed.push(msg)}, currentPage:frame(), viewport:{scrollAndZoomIntoView(){}},
    createFrame:frame,createPaintStyle:()=>({}),createTextStyle:()=>({}),
    createText(){
      const text = {type:'TEXT',width:41.5,resize(w,h){this.width=w;this.height=h}}
      texts.push(text)
      return text
    },
    createNodeFromSvg(svg){vectors.push(svg);return frame()},
    async listAvailableFontsAsync(){
      return ['Regular','SemiBold'].map(style=>({fontName:{family:'Brand',style}}))
    },
    async loadFontAsync(){}
  }
  runInNewContext(code,{figma,__html__:'',URL,console})
  return {messages,closed,texts,vectors,page:figma.currentPage,
    targets:()=>figma.ui.onmessage({type:'GET_TARGETS'}),
    render:(doc,replaceId)=>figma.ui.onmessage({replaceId,type:'RENDER_JSON',doc:JSON.stringify(doc)})}
}

test('invalid input keeps the UI open',async()=>{
  const api=plugin()
  await api.render({})
  assert.equal(api.closed.length,0)
  assert.equal(api.messages.at(-1).type,'ERROR')
})

test('renders SVG and resolves fonts by weight before closing once',async()=>{
  const api=plugin()
  const root={name:'Page',type:'FRAME',visible:true,layoutMode:'NONE',cornerRadius:[0,0,0,0],
    fills:[],effects:[],strokes:[],width:100,height:100,x:0,y:0,opacity:1,children:[]}
  const fonts=[{family:'Brand',weight:600,style:'Semi Bold'},{family:'Missing',weight:400,style:'Regular',fallbacks:['Brand']}]
  const children=fonts.map(f=>({...root,type:'TEXT',characters:'abc',textStyle:{fontFamily:f.family,fontWeight:f.weight}}))
  children.push({...root,type:'VECTOR',svg:'<svg/>'})
  await api.render({version:'1.0',viewportWidth:100,viewportHeight:100,root:{...root,children},fonts})
  assert.equal(api.closed.length,1,JSON.stringify(api.messages))
  assert.match(api.closed[0],/Missing Regular → Brand Regular/)
  assert.equal(api.texts[0].fontName.style,'SemiBold')
  assert.equal(api.texts[1].fontName.family,'Brand')
  assert.deepEqual(api.vectors,['<svg/>'])
})

const sample = {version:'1.0',url:'https://demo.test',viewportWidth:100,viewportHeight:100,
  root:{name:'Page',type:'FRAME',visible:true,layoutMode:'NONE',cornerRadius:[0,0,0,0],
    fills:[],effects:[],strokes:[],width:100,height:100,x:0,y:0,opacity:1,children:[]}}

test('add places to the right and replace affects only the specified import',async()=>{
  const api=plugin()
  await api.render(sample)
  await api.render(sample)
  const [first,second]=api.page.children
  assert.equal(first.x,0)
  assert.equal(second.x,220)
  await api.targets()
  assert.equal(api.messages.at(-1).items.length,2)
  await api.render(sample,first.id)
  assert.equal(first.removed,true)
  assert.equal(api.page.children.length,2)
  assert.equal(api.page.children[0].x,0)
  assert.equal(api.page.children[1],second)
})

test('failed replacement and stale target leave old import intact',async()=>{
  const api=plugin()
  await api.render(sample)
  const [old]=api.page.children
  await api.render({...sample,root:{...sample.root,children:null}},old.id)
  await api.render(sample,'missing')
  assert.deepEqual(api.page.children,[old])
  assert.equal(api.closed.length,1)
})

test('short weather labels fit even when fallback font is wider',async()=>{
  const api=plugin()
  const children=['94%','749','08:59'].map(characters=>({...sample.root,type:'TEXT',characters,
    width:35,height:20,measuredLines:true,textStyle:{fontSize:16,lineHeight:{unit:'PIXELS',value:20}}}))
  await api.render({...sample,root:{...sample.root,children}})
  assert.deepEqual(api.texts.map(t=>t.width),[42,42,42])
})
