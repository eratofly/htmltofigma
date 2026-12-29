import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'

const code = readFileSync(new URL('../dist/code.js',import.meta.url),'utf8')
function plugin(){
  const messages = [], closed = [], texts = [], vectors = []
  let id = 0
  const paints=[],types=[],effects=[]
  const styled = {async setFillStyleIdAsync(id){this.fillStyleId=id},
    async setEffectStyleIdAsync(id){this.effectStyleId=id},async setTextStyleIdAsync(id){this.textStyleId=id}}
  function style(list){const item={id:String(++id),remove(){list.splice(list.indexOf(item),1)}};list.push(item);return item}
  const frame = () => ({
    ...styled,type:'FRAME', id:String(++id),children:[], resize(w,h){this.width=w; this.height=h},
    setPluginData(k,v){this[k]=v},getPluginData(k){return this[k]},
    insertChild(i,n){this.children.splice(i,0,n);n.parent=this},
    remove(){this.parent.children.splice(this.parent.children.indexOf(this),1);this.removed=true},
    appendChild(n){
      this.children.push(n); n.parent=this
      if(this.layoutMode==='HORIZONTAL') {
        Object.defineProperty(n,'x',{configurable:true,get(){
          return this.parent.layoutMode==='HORIZONTAL' ? this.parent.paddingLeft+
            this.parent.children.slice(0,this.parent.children.indexOf(this)).reduce((x,c)=>x+c.width+this.parent.itemSpacing,0) : this._x
        },set(v){this._x=v}})
      }
    }
  })
  const figma = {
    ui:{postMessage(msg){messages.push(msg)}}, showUI(){}, notify(){},
    closePlugin(msg){closed.push(msg)}, currentPage:frame(), viewport:{scrollAndZoomIntoView(){}},
    createFrame:frame,createRectangle:frame,createPaintStyle:()=>style(paints),createTextStyle:()=>style(types),
    createEffectStyle:()=>style(effects),getLocalPaintStylesAsync:async()=>paints.slice(),
    getLocalTextStylesAsync:async()=>types.slice(),getLocalEffectStylesAsync:async()=>effects.slice(),
    createText(){
      const text = {...styled,height:20,letterSpacing:{value:0,unit:'PIXELS'},type:'TEXT',width:41.5,resize(w,h){this.width=w;this.height=h}}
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
  return {paints,types,effects,messages,closed,texts,vectors,page:figma.currentPage,
    targets:()=>figma.ui.onmessage({type:'GET_TARGETS'}),
    render:(doc,replaceId,opts={})=>figma.ui.onmessage({...opts,replaceId,type:'RENDER_JSON',doc:JSON.stringify(doc)})}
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

test('two breakpoints, shared styles, layer cleanup and repeat import',async()=>{
  const api=plugin()
  const fills=[{type:'SOLID',color:{r:1,g:0,b:0,a:1}}]
  const text={...sample.root,type:'TEXT',characters:'Buy',textStyle:{fontFamily:'Inter',fontSize:16,lineHeight:{unit:'AUTO'}}}
  const button={...sample.root,meta:{tagName:'button'},x:5,y:2,fills,children:[text],effects:[{type:'LAYER_BLUR',radius:2}]}
  const wrapper={...sample.root,meta:{tagName:'div'},rotation:0,padding:{},x:8,y:20,children:[button]}
  const batch={documents:[1920,370].map(viewportWidth=>({...sample,viewportWidth,root:{...sample.root,children:[wrapper]}}))}
  await api.render(batch,null,{clean:true,system:true})
  assert.equal(api.closed.length,1,JSON.stringify(api.messages))
  const [desktop,mobile,board]=api.page.children
  assert.equal(desktop.width,1920)
  assert.equal(mobile.width,370)
  assert.equal(mobile.x,2040)
  assert.match(board.name,/Design System/)
  const layer=desktop.children[0].children[0]
  assert.deepEqual([layer.name,layer.x,layer.y],['Button / Buy',13,22])
  assert.equal(layer.fillStyleId,api.paints[0].id)
  assert.equal(layer.children[0].textStyleId,api.types[0].id)
  await api.render(batch,null,{clean:true,system:true})
  assert.equal(api.closed.length,2)
  assert.deepEqual([api.paints.length,api.types.length,api.effects.length],[1,1,1])
})

test('failed second screen rolls back the batch before replacing',async()=>{
  const api=plugin()
  await api.render(sample)
  const [old]=api.page.children
  await api.render({documents:[sample,{...sample,root:{...sample.root,children:null}}]},old.id)
  assert.deepEqual(api.page.children,[old])
  assert.equal(api.closed.length,1)
})

test('fallback font width cannot shift the next icon in an Auto Layout row',async()=>{
  const api=plugin()
  const label={...sample.root,type:'TEXT',characters:'94%',measuredLines:true,width:34,height:20,x:8,y:10,
    textStyle:{fontSize:16,lineHeight:{unit:'PIXELS',value:20}}}
  const icon={...sample.root,type:'VECTOR',svg:'<svg/>',x:50,y:8,width:24,height:24}
  const row={...sample.root,layoutMode:'HORIZONTAL',itemSpacing:8,padding:{left:8,right:8,top:8,bottom:8},children:[label,icon]}
  await api.render({...sample,root:row})
  const frame=api.page.children[0].children[0]
  assert.equal(frame.primaryAxisSizingMode,'FIXED')
  assert.equal(frame.layoutMode,'NONE')
  assert.equal(frame.children[1].x,50)
  assert.equal(frame.children[1].y,8)
})
