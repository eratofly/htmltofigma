import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'

const code = readFileSync(new URL('../dist/code.js',import.meta.url),'utf8')
function plugin(faces, unavailable=false){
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
      return faces || ['Regular','SemiBold'].map(style=>({fontName:{family:'Brand',style}}))
    },
    async loadFontAsync(font){ if(unavailable && font.family==='Onest') throw Error('missing') }
  }
  runInNewContext(code,{figma,__html__:'',URL,console,setTimeout})
  return {send:figma.ui.onmessage,paints,types,effects,messages,closed,texts,vectors,page:figma.currentPage,
    check:async(doc,choices={})=>{
      await figma.ui.onmessage({type:'CHECK_FONTS',request:42,doc:JSON.stringify(doc),choices})
      return messages.at(-1)
    },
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
  await api.render({version:'1.0',viewportWidth:100,viewportHeight:100,root:{...root,children},fonts},null,{allowFallback:true})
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
  await api.render(batch,null,{clean:true,system:true,linkText:true})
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

test('choose the closest weight, static family aliases and slant independently',async()=>{
  const api=plugin(['Thin','Regular','Demi Bold','Medium Italic','Black'].map(style=>({fontName:{family:'Brand Sans',style}})))
  const fonts=[
    {family:'BrandSans',weight:565,style:'Semi Bold'},
    {family:'Brand Sans',weight:400,style:'Italic'},
    {family:'Brand Sans',weight:800,style:'Extra Bold'},
  ]
  const children=fonts.map((f,fontIndex)=>({...sample.root,type:'TEXT',characters:'Пример',textStyle:{
    fontFamily:f.family,fontIndex,fontWeight:f.weight,fontStyle:fontIndex===1?'ITALIC':'NORMAL',fontSize:16}}))
  await api.render({...sample,fonts,root:{...sample.root,children}})
  assert.deepEqual(api.texts.map(t=>t.fontName.style),['Demi Bold','Medium Italic','Black'])
})

test('fallback stacks for two runs with the same CSS family stay separate',async()=>{
  const api=plugin(['Latin','Cyrillic'].map(family=>({fontName:{family,style:'Regular'}})))
  const fonts=['Latin','Cyrillic'].map(f=>({family:'Alias',weight:400,style:'Regular',fallbacks:[f]}))
  const children=fonts.map((f,fontIndex)=>({...sample.root,type:'TEXT',characters:fontIndex?'Текст':'Text',
    textStyle:{fontFamily:'Alias',fontIndex,fontWeight:400,fontSize:16}}))
  await api.render({...sample,fonts,root:{...sample.root,children}},null,{allowFallback:true})
  assert.deepEqual(api.texts.map(t=>t.fontName.family),['Latin','Cyrillic'])
})

test('unlinked typography preview matches editable text, including line height and spacing',async()=>{
  const api=plugin()
  const textStyle={fontFamily:'Brand',fontWeight:600,fontSize:22,lineHeight:{unit:'PIXELS',value:30.8},letterSpacing:-0.4}
  const text={...sample.root,type:'TEXT',characters:'Пример',textStyle}
  await api.render({...sample,fonts:[{family:'Brand',style:'Semi Bold',weight:600}],root:{...sample.root,children:[text]}},null,{system:true})
  const [page,board]=api.page.children
  const original=page.children[0].children[0]
  const preview=board.children.find(n=>n.characters?.includes('Aa Бб'))
  for (const n of [original,preview]){
    assert.equal(n.textStyleId,undefined)
    assert.equal(n.fontName.family,'Brand')
    assert.equal(n.fontName.style,'SemiBold')
    assert.equal(n.fontSize,22)
    assert.equal(n.lineHeight.value,30.8)
    assert.equal(n.letterSpacing.value,-0.4)
  }
  assert.equal(api.types.length,1)
  assert.match(preview.characters,/Brand SemiBold · 22\/30.8/)
})

const ispringFaces=['Roboto','Onest','Euclid Circular B'].flatMap(family=>['Regular','Medium','SemiBold','Bold'].map(style=>({fontName:{family,style}})))
function ispringSample(){
  const fonts=['Onest Medium','Euclid Circular B SemiBold','Roboto','Onest Regular'].map(family=>({family,weight:400,style:'Regular',fallbacks:['Roboto']}))
  const children=fonts.map((f,i)=>({...sample.root,type:'TEXT',characters:'Текст',textStyle:{
    fontFamily:f.family,fontWeight:400,fontIndex:i===2?i:undefined,fontSize:22,lineHeight:{unit:'PIXELS',value:30.8}
  }}))
  return {...sample,fonts,root:{...sample.root,children}}
}
test('iSpring keeps each CSS family and recovers legacy weights',async()=>{
  const api=plugin(ispringFaces)
  await api.render({...ispringSample(),url:'https://www.ispring.ru'},null,{system:true})
  const layers=api.page.children[0].children[0].children
  assert.deepEqual(layers.map(n=>n.fontName.family),['Onest','Euclid Circular B','Roboto','Onest'])
  assert.deepEqual(layers.map(n=>n.fontName.style),['Medium','SemiBold','Regular','Regular'])
  assert.deepEqual(api.types.map(s=>s.fontName.family),['Onest','Euclid Circular B','Roboto','Onest'])
})
test('unavailable family leaves the old layout intact until substitution is enabled',async()=>{
  const api=plugin(ispringFaces,true)
  await api.render(sample)
  const [old]=api.page.children
  await api.render(ispringSample(),old.id)
  assert.deepEqual(api.page.children,[old])
  assert.match(api.messages.at(-1).message,/Onest/)
  await api.render(ispringSample(),old.id,{allowFallback:true})
  assert.deepEqual(api.page.children[0].children[0].children.map(n=>n.fontName.family),
    ['Roboto','Euclid Circular B','Roboto','Roboto'])
})
test('use the recorded CSS face when an earlier browser capture reported Roboto',async()=>{
  const api=plugin(ispringFaces)
  const fonts=['Onest Medium','Euclid Circular B SemiBold'].map(sourceFamily=>({
    sourceFamily,family:'Roboto',style:'Regular',weight:400
  }))
  const children=fonts.map((f,fontIndex)=>({...sample.root,type:'TEXT',characters:'Пример',textStyle:{
    fontFamily:f.family,fontIndex,fontWeight:400,fontSize:16}}))
  await api.render({...sample,fonts,root:{...sample.root,children}})
  assert.deepEqual(api.texts.map(t=>t.fontName.family+' '+t.fontName.style),['Onest Medium','Euclid Circular B SemiBold'])
})

test('font preflight checks both screens before touching the canvas and respects explicit substitutions',async()=>{
  const api=plugin(ispringFaces.filter(f=>f.fontName.family!=='Euclid Circular B'))
  const sample=ispringSample()
  const batch={documents: [sample,sample]}
  const check=await api.check(batch)
  assert.equal(check.type,'FONT_CHECK')
  assert.equal(check.request,42)
  assert.equal(check.rows.length,4)
  assert.deepEqual([...check.blocked],['Euclid Circular B'])
  assert.ok(check.rows.some(r=>r.family==='Onest' && r.status==='available' && r.weight===500))
  const missing=check.rows.find(r=>r.status==='missing')
  const choices={[missing.id]:'Onest'}
  const ready=await api.check(batch,choices)
  assert.equal(ready.blocked.length,0)
  assert.equal(ready.rows.find(r=>r.id===missing.id).selected.style,'SemiBold')
  assert.equal(api.page.children.length,0)
  assert.equal(api.texts.length,0)
  assert.equal(api.types.length,0)
  assert.equal(api.closed.length,0)
  await api.render(batch,null,{choices})
  assert.equal(api.page.children.length,2)
  assert.deepEqual(api.texts.slice(0,4).map(n=>n.fontName.family),['Onest','Onest','Roboto','Onest'])
})

test('preflight retry recognizes newly available fonts and ignores prior replacements',async()=>{
  const list=ispringFaces.filter(f=>f.fontName.family!=='Euclid Circular B')
  const api=plugin(list)
  const check=await api.check(ispringSample())
  const id=check.rows.find(r=>r.status==='missing').id
  assert.ok((await api.check(ispringSample(),{[id]:'Nonexistent'})).blocked.length)
  list.push({fontName:{family:'Euclid Circular B',style:'SemiBold'}})
  const result=await api.check(ispringSample(),{[id]:'Onest'})
  assert.equal(result.rows.find(r=>r.id===id).selected.family,'Euclid Circular B')
  assert.equal(result.blocked.length,0)
})

test('chunked two-screen import reuses the checked document and yields progress',async()=>{
  const api=plugin()
  const stops=[0,1].map(position=>({position,color:{r:1,g:position,b:0,a:1}}))
  const root={...sample.root,fills:[{type:'GRADIENT_LINEAR',angle:90,stops}],
    children:Array(151).fill(sample.root)}
  const data=JSON.stringify({documents:[{...sample,root},sample]})
  const inputId=9
  for(let offset=0;offset<data.length;offset+=4096)
    await api.send({type:'JSON_PART',inputId,offset,chunk:data.slice(offset,offset+4096)})
  await api.send({type:'CHECK_FONTS',inputId,length:data.length})
  assert.deepEqual([...api.messages.at(-1).blocked],[])
  await api.send({type:'CHECK_FONTS',inputId})
  assert.equal(api.messages.at(-1).error,undefined)
  await api.send({type:'RENDER_JSON',inputId:8})
  assert.equal(api.page.children.length,0)
  await api.send({type:'RENDER_JSON',inputId})
  assert.equal(api.page.children.length,2)
  assert.equal(api.page.children[0].children[0].fills[0].type,'GRADIENT_LINEAR')
  assert.ok(api.messages.some(m=>m.message?.includes('150')))
})

test('radial and linear backgrounds import as separate editable paints',async()=>{
  const api=plugin()
  const stops=[0,1].map(position=>({position,color:{r:1,g:0,b:0,a:1-position}}))
  const fills=[{type:'GRADIENT_RADIAL',cx:0.25,cy:0.5,rx:0.25,ry:0.5,stops},
    {type:'GRADIENT_LINEAR',angle:90,stops}]
  await api.render({...sample,root:{...sample.root,fills}})
  const [radial,linear]=api.page.children[0].children[0].fills
  assert.equal(radial.type,'GRADIENT_RADIAL')
  assert.deepEqual(JSON.parse(JSON.stringify(radial.gradientTransform)),[[2,0,0],[0,1,0]])
  assert.equal(linear.type,'GRADIENT_LINEAR')
  assert.equal(linear.gradientStops[1].color.a,0)
})

test('gradients go to the design system and are available for the PNG mode',async()=>{
  const api=plugin()
  const stops=[0,1].map(position=>({position,color:{r:1,g:0,b:0,a:1-position}}))
  const fills=[{type:'GRADIENT_LINEAR',angle:100,stops}]
  const doc={...sample,root:{...sample.root,id:'54',fills}}
  const preflight=await api.check(doc)
  assert.equal(preflight.gradients[0].key,'0/54/0')
  await api.render(doc,undefined,{system:true})
  assert.equal(api.paints.filter(p=>p.name.includes('/Gradients/')).length,1)
  assert.ok(api.texts.some(t=>t.characters==='Gradients · 1'))
})

test('a gradient keeps normal layer blur after cleanup and style extraction',async()=>{
  const api=plugin()
  const stops=[0,1].map(position=>({position,color:{r:1,g:0,b:0,a:1-position}}))
  const gradient={...sample.root,name:'Gradient ::before',fills:[{type:'GRADIENT_LINEAR',angle:268.53,stops}],effects:[{type:'LAYER_BLUR',radius:48}]}
  await api.render({...sample,root:{...sample.root,children:[gradient]}},undefined,{system:true,clean:true})
  const layer=api.page.children[0].children[0].children[0]
  assert.equal(layer.effects[0].type,'LAYER_BLUR')
  assert.equal(layer.effects[0].blurType,'NORMAL')
  assert.equal(layer.effects[0].radius,48)
  assert.equal(layer.fills[0].type,'GRADIENT_LINEAR')
})
