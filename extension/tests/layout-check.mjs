import {readFileSync,writeFileSync} from 'node:fs'
const script = readFileSync('dist/capture.js','utf8').replace('export async function','async function')
const fixture = `<!doctype html><meta charset="utf-8"><style>
body{margin:0} header{display:flex;padding:16px;gap:12px;align-items:center}
svg{width:24px;height:24px;padding:8px}
.badge{width:44px;height:44px;background: center / 20px 20px no-repeat url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='20' height='20'%3E%3Crect width='20' height='20' fill='blue'/%3E%3C/svg%3E")}
@media(max-width:400px){header{padding:10px;gap:6px}svg{padding:6px}}
</style><header><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="12"/></svg><div class="badge"></div></header>
<script>${script}
(async()=>{
const {doc,error}=await capture(false,innerWidth)
if(error)throw Error(error)
const header=doc.root.children[0].children[0], [icon,badge]=header.children, art=icon.children[0]
const img=new Image()
img.src=doc.assets[badge.fills.find(f=>f.type==='IMAGE').imageRef]
await img.decode()
const c=document.createElement('canvas'),ctx=c.getContext('2d')
ctx.drawImage(img,0,0,44,44)
const pixel=x=>ctx.getImageData(x,22,1,1).data[3]
const actual=[header.padding.left,header.itemSpacing,art.x,art.width,badge.x,pixel(11),pixel(12),pixel(31),pixel(32)]
const expected=innerWidth===370?[10,6,6,24,52,0,255,255,0]:[16,12,8,24,68,0,255,255,0]
document.body.append((String(actual)===String(expected)?'PASS ':'FAIL ')+innerWidth+' px · '+actual)
})().catch(err=>document.body.append(String(err)))
</script>`
writeFileSync('dist/layout-check.html',`<!doctype html><meta charset="utf-8"><title>Import geometry</title>`+
[370,1920].map(width=>`<iframe width="${width}" height="160" srcdoc="${fixture.replaceAll('&','&amp;').replaceAll('"','&quot;')}"></iframe>`).join(''))
