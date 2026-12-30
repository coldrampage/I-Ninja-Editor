
const u32=(d,o)=>d.getUint32(o,true);
function parseVol(buf){const d=new DataView(buf),u8=new Uint8Array(buf);if(u32(d,0)!==0x544c4f56)throw'not a VOLT archive';
 const n=u32(d,8),base=16+12*n,files=[];
 for(let i=0;i<n;i++){const p=base+u32(d,16+12*i+8);let e=p+16,s='';while(u8[e])s+=String.fromCharCode(u8[e++]);
  files.push({name:s,off:u32(d,p)+u32(d,p+4)*4294967296,size:u32(d,p+8)+u32(d,p+12)*4294967296})}return files}
function inflate(src,comp,dec){const out=new Uint8Array(dec);let o=0,i=0;
 while(i<comp&&o<dec){const c=src[i++];
  if(c&0x80){const b2=src[i++],n=(b2&15)+2,dist=(((c<<4)|(b2>>4))^0xfff)+2;for(let k=0;k<n&&o<dec;k++,o++)out[o]=out[o-dist]}
  else if(c&0x40){const n=Math.min((c&63)+2,dec-o),v=src[i++];out.fill(v,o,o+n);o+=n}
  else{const n=Math.min((c&63)+1,dec-o);out.set(src.subarray(i,i+n),o);o+=n;i+=(c&63)+1}}return out}
function wadName(buf,f){const u8=new Uint8Array(buf,f.off,Math.min(f.size,0x50));let s='';for(let i=0x10;i<0x50&&u8[i];i++)s+=String.fromCharCode(u8[i]);return s}
function readWad(buf,f){const d=new DataView(buf,f.off,f.size),u8=new Uint8Array(buf,f.off,f.size);
 if(u32(d,0)!==0x42474942)throw'not a BIGB wad';let pos=u32(d,4)+16;const b=[];
 for(let k=0;k<2;k++){const dec=u32(d,0x80+4*k),comp=u32(d,0x88+4*k);if(!comp){b.push(new Uint8Array(0));continue}
  const raw=u8.subarray(pos,pos+comp);pos+=comp;b.push(comp==dec?raw:inflate(raw,comp,dec))}if(f&&f.name)for(const x of b)x.wadName=f.name;return b}
const cstr=(b,d,a)=>{if(a>0&&a<b.length){let e=a;while(e<b.length&&b[e])e++;const s=b.subarray(a,e);if(s.length&&s.length<64&&s.every(c=>c>=32&&c<127))return String.fromCharCode(...s)}};
const r2=x=>Math.round(x*100)/100;
// ---- strat wad (.LCS): same container as the PS2 strat wad (docs/strats.md of i-ninja-macos). Header = target of fixup 0x8000010E:
// +14 class table (0x2c each: +4 name, +18 u16 nInit), +20 nClasses, +28 instance table (0x3c each), +30 u16 nInstances.
// Instance: +00 quat xyzw, +10 pos, +1c euler (4096=360deg), +28 class, +2c initial register values (nInit words; a word whose
// location is in the relocation set is a pointer, e.g. a string), +30 path node (list: +0 prev, +4 next, +8 pos, 0x40 each), +34 shape record.
function shapeAt(A,d,c){const n=A.length;if(!(c>0&&c+32<=n))return null;const v=[0,1,2,3,4,5].map(i=>d.getFloat32(c+8+4*i,true));
 if(!(v.every(x=>isFinite(x)&&Math.abs(x)<5000)&&[0,1,2].every(i=>v[i]<v[i+3])))return null;
 const ty=u32(d,c)&0xffff,cnt=u32(d,c)>>>16,ptr=u32(d,c+4);let poly=null;
 // volume types (engine FUN_0012d238, never rotated): 0 box XZ-only, 1 box, 2 infinite cylinder, 3 cylinder, 4 sphere (radius = box width/2, centred on the box), 5 polygon XZ-only, 6 polygon+Y
 if((ty==5||ty==6)&&cnt>=3&&cnt<=64&&ptr>0&&ptr+12*cnt<=n){const pv=[];for(let i=0;i<cnt*3;i++)pv.push(r2(d.getFloat32(ptr+4*i,true)));if(pv.every(x=>isFinite(x)&&Math.abs(x)<5000))poly=pv}
 return{box:v.map(r2),poly,ty}}
function instances(A,B){const imp=fixups(B),h=(imp[0x8000010e]||[])[0];if(h==null||!A.length)return[];
 const d=new DataView(A.buffer,A.byteOffset,A.length),n=A.length,rd=o=>(o>=0&&o+4<=n)?u32(d,o):0,fl=o=>d.getFloat32(o,true),rel=imp.rel;
 const ins=rd(h+0x28),nin=d.getUint16(h+0x30,true),ents=[];
 for(let i=0;i<nin;i++){const o=ins+i*0x3c;if(o+0x3c>n)break;
  const cp=rd(o+0x28),name=(cp&&cstr(A,null,rd(cp+4)))||'?',ninit=cp>0&&cp+0x1c<=n?d.getUint16(cp+0x18,true):0,ip=rd(o+0x2c);
  const params=[];if(ip>0&&ip+4*ninit<=n){const paramLimit=name==='EnemyGenerator'?Math.min(ninit,27):Math.min(ninit,12);for(let k=0;k<paramLimit;k++){const v=rd(ip+4*k),isp=rel.has(ip+4*k);params.push({v,s:isp?(cstr(A,null,v)||null):null})}}
  // load targets: string params like "20-23", or the int area code of *NextArea (2024 = 20-24)
  const to=[];for(const p of params)if(p.s&&/^\d+-\d+$/.test(p.s))to.push(p.s);
  if(/NextArea/.test(name)&&params[0]&&!params[0].s&&params[0].v>=1000&&params[0].v<3000)to.push(Math.floor(params[0].v/100)+'-'+String(params[0].v%100).padStart(2,'0'));
  // path (waypoint list)
  let path=null,pn=rd(o+0x30);if(pn>0&&pn+0x40<=n){const seen=new Set();for(let g=0;g<64&&rd(pn)>0&&rd(pn)+0x40<=n&&!seen.has(pn);g++){seen.add(pn);pn=rd(pn)}
   const nodes=[],s2=new Set();while(pn>0&&pn+0x40<=n&&!s2.has(pn)&&nodes.length<64){s2.add(pn);const p=[fl(pn+8),fl(pn+12),fl(pn+16)].map(r2);if(!p.every(x=>isFinite(x)&&Math.abs(x)<5000))break;nodes.push(p);pn=rd(pn+4)}
   if(nodes.length)path=nodes}
  let sh=shapeAt(A,d,rd(o+0x34)),box=sh?sh.box:null,poly=sh?sh.poly:null,shape=sh?sh.ty:null,pathbox=false,xzOnly=sh?(sh.ty==0||sh.ty==2||sh.ty==5):false;
  // *NextArea has no shape: its trigger is the box spanned by its first two path nodes; init reg1==0 -> Path_StratInNodeRect (XZ only), else Path_StratInNodeBox (3D)
  if(!box&&/NextArea/.test(name)&&path&&path.length>=2){const a=path[0],b=path[1];box=[0,1,2].map(k=>Math.min(a[k],b[k])).concat([0,1,2].map(k=>Math.max(a[k],b[k])));pathbox=true;shape='path';xzOnly=!(params[1]&&params[1].v)}
  ents.push({i,n:name,p:[0x10,0x14,0x18].map(q=>r2(fl(o+q))),r:r2(fl(o+0x20)),b:box,poly,shape,pathbox,xzOnly,path,params,to:to.length?to.join(', '):null,q:[0,4,8,12].map(q=>fl(o+q))})}
 return ents}

// ---- map wad (.LCM) block A/B: fixups, render parts, embedded TGA textures, collision mesh
// B = fixup stream: x<0x80000000 relocation (1 word), x>=0x80000000 {import/opcode, offset into A}
function fixups(B){const d=new DataView(B.buffer,B.byteOffset,B.length),m={},rel=new Set();
 for(let i=0;i+4<=B.length;){const x=u32(d,i);i+=4;if(x>=0x80000000){if(i+4>B.length)break;(m[x]=m[x]||[]).push(u32(d,i));i+=4}else rel.add(x)}
 m.rel=rel;return m}
// Texture object: +0x20 holds a complete TGA (type 1 8-bit paletted with a 24/32-bit palette, or type 2 truecolour)
const TEXOV=new Map();// wad name -> Map(texture offset -> decoded image): editor-side preview of project texture edits
function setTexOverride(w,off,img){let m=TEXOV.get(w);if(!m)TEXOV.set(w,m=new Map());if(img)m.set(off,img);else m.delete(off)}
function clearTexOverrides(w){TEXOV.delete(w)}
// Editor-only display mode per texture (how the viewer draws it): 'opaque' | 'blend' | 'additive' | 'cutout' | 'keyblack'. Not written to the game files.
const TEXMODE=new Map();
function setTexMode(w,off,mode){let m=TEXMODE.get(w);if(!m)TEXMODE.set(w,m=new Map());if(mode&&mode!=='auto')m.set(off,mode);else m.delete(off)}
function clearTexModes(w){TEXMODE.delete(w)}
function parseTga(A,t){const img=parseTgaBase(A,t);const mode=img&&A.wadName&&TEXMODE.has(A.wadName)&&TEXMODE.get(A.wadName).get(t);if(!mode)return img;
 const r={...img,mode};if(mode==='keyblack'){const o=new Uint8Array(img.rgba);for(let i=0;i<o.length;i+=4)o[i+3]=Math.max(o[i],o[i+1],o[i+2])<24?0:255;r.rgba=o;r.alpha=true;r.soft=false}return r}
// Parse the source texture without project preview overrides or the editor-only display selector.
// Used to determine the default alpha behaviour that a replacement should inherit.
function parseTgaOriginal(A,t){return parseTgaBase(A,t,true)}
function parseTgaBase(A,t,ignoreOverride=false){const ov=!ignoreOverride&&A.wadName&&TEXOV.get(A.wadName);if(ov&&ov.has(t))return ov.get(t);// pixel data is reached through the texture's own data pointer (+0x10); in original levels it equals t+0x20, but copied textures keep their data elsewhere
 const dp=t+16+4<=A.length?(A[t+16]|A[t+17]<<8|A[t+18]<<16|A[t+19]<<24)>>>0:0,o=(dp>=0x400&&dp+18<=A.length)?dp:t+0x20;if(o+18>A.length)return null;
 const idl=A[o],cmt=A[o+1],typ=A[o+2],first=A[o+3]|A[o+4]<<8,clen=A[o+5]|A[o+6]<<8,cb=A[o+7],
  w=A[o+12]|A[o+13]<<8,h=A[o+14]|A[o+15]<<8,bpp=A[o+16],desc=A[o+17];
 if(!w||!h||w>4096||h>4096)return null;let p=o+18+idl,pal=null;
 if(cmt){const pb=cb>>3,n=clen*pb;if(p+n>A.length)return null;pal=new Uint8Array((first+clen)*4);
  for(let i=3;i<pal.length;i+=4)pal[i]=255;
  for(let i=0;i<clen;i++){const s=p+i*pb,q=(first+i)*4;pal[q]=A[s+2];pal[q+1]=A[s+1];pal[q+2]=A[s];if(pb==4)pal[q+3]=A[s+3]}p+=n}
 const out=new Uint8Array(w*h*4);let mn=255,mx=0;
 if(typ==1){if(bpp!=8||!pal||p+w*h>A.length)return null;
  for(let y=0;y<h;y++){const oy=(desc&0x20)?y:h-1-y;for(let x=0;x<w;x++){const ix=A[p+y*w+x]*4,q=(oy*w+x)*4;
   if(ix<pal.length){out[q]=pal[ix];out[q+1]=pal[ix+1];out[q+2]=pal[ix+2];out[q+3]=pal[ix+3]}else out[q+3]=255;
   const a=out[q+3];if(a<mn)mn=a;if(a>mx)mx=a}}}
 else if(typ==2){const px=bpp>>3;if(px<3||px>4||p+w*h*px>A.length)return null;
  for(let y=0;y<h;y++){const oy=(desc&0x20)?y:h-1-y;for(let x=0;x<w;x++){const s=p+(y*w+x)*px,q=(oy*w+x)*4;
   out[q]=A[s+2];out[q+1]=A[s+1];out[q+2]=A[s];out[q+3]=px==4?A[s+3]:255;const a=out[q+3];if(a<mn)mn=a;if(a>mx)mx=a}}}
 else return null;
 if(mx==0){for(let i=3;i<out.length;i+=4)out[i]=255;mn=255}
 // Alpha kind is inferred from the texture's own pixel alpha. Broad smooth gradients are blended; mostly binary silhouettes with a thin anti-aliased edge remain cutouts. The part/material data has no stored cutout-vs-blend setting that has been found.
 let soft=false;if(mn<255){
  let np=0;const levels=new Uint8Array(256),mid=new Uint8Array(w*h);
  for(let i=0,p=3;i<mid.length;i++,p+=4){const a=out[p];if(a!==0&&a!==255){np++;mid[i]=1;levels[a]=1}}
  let nLevels=0;for(let a=1;a<255;a++)nLevels+=levels[a];
  const ratio=np/(w*h);
  /* Keep mostly binary masks with a thin anti-aliased edge on alpha-test, but
     recognise real smooth gradients whose intermediate pixels occupy broad
     neighbourhoods (computer-screen shine is sparse by count but spatially dense). */
  if(ratio>=0.25)soft=true;
  else if(ratio>=0.05&&nLevels>=8){let denseMid=0;
   for(let y=0;y<h;y++)for(let x=0;x<w;x++){const i=y*w+x;if(!mid[i])continue;let neighbours=0;
    for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){if(!dx&&!dy)continue;const nx=x+dx,ny=y+dy;if(nx>=0&&nx<w&&ny>=0&&ny<h&&mid[ny*w+nx])neighbours++}
    if(neighbours>=6)denseMid++}
   soft=denseMid/np>=0.5
  }
 }
 return{w,h,rgba:out,alpha:mn<255,soft}}
// three.js material settings for a decoded texture's alpha (see parseTga)
function inferTextureAlphaMode(img){return !img||!img.alpha?'OPAQUE':img.soft?'BLEND':'MASK'}
function alphaProps(img){const OP={transparent:false,depthWrite:true,alphaTest:0,blending:1},CUT={transparent:false,depthWrite:true,alphaTest:0.5,blending:1},TR={transparent:true,depthWrite:false,alphaTest:0.01,blending:1};
 if(!img)return OP;let props;
 // The old Display as selector is an explicit editor-only override and remains
 // higher priority than the replacement-specific choice.
 switch(img.mode){case'opaque':props=OP;break;case'blend':props=TR;break;case'cutout':case'keyblack':props=CUT;break;case'additive':props={transparent:true,depthWrite:false,alphaTest:0,blending:2};break;default:{
  switch(img.replacementAlphaMode){case'OPAQUE':props=OP;break;case'MASK':props=CUT;break;case'BLEND':props={transparent:true,depthWrite:false,alphaTest:0,blending:1};break;default:props=!img.alpha?OP:img.soft?TR:CUT}
 }}
 const opacity=Number.isFinite(+img.replacementOpacity)?Math.max(0,Math.min(1,+img.replacementOpacity)):1;
 if(opacity<0.999)props={...props,transparent:true,depthWrite:false};
 return props}
// Parse the resource wrappers without flattening them to their first texture.
// Unknown layer words are retained verbatim so later editor work can round-trip them safely.
function parseMaterialResources(A,B){
 const imp=fixups(B),d=new DataView(A.buffer,A.byteOffset,A.length),tex=new Set(imp[0x80000001]||[]),rd=o=>(o>=0&&o+4<=A.length)?u32(d,o):0,fl=o=>(o>=0&&o+4<=A.length)?d.getFloat32(o,true):NaN,out=[];
 const addError=(r,e)=>{r.valid=false;r.error=e;return r};
 for(const off of imp[0x80000006]||[]){
  const r={offset:off,kind:6,type:'animated',headerWords:[],animationDataOffset:0,frameCount:0,frameArrayOffset:0,frameOffsets:[],valid:false};
  if(off<0||off+0x14>A.length){out.push(addError(r,'animation wrapper header is outside the wad'));continue}
  for(let i=0;i<5;i++)r.headerWords.push(rd(off+4*i));
  r.animationDataOffset=rd(off+0x10);
  if(!r.animationDataOffset||r.animationDataOffset+8>A.length){out.push(addError(r,'animation data pointer is invalid'));continue}
  r.frameCount=rd(r.animationDataOffset);r.frameArrayOffset=rd(r.animationDataOffset+4);
  if(!r.frameCount||r.frameCount>4096){out.push(addError(r,'frame count is outside the supported inspection range'));continue}
  if(!r.frameArrayOffset||r.frameArrayOffset+r.frameCount*4>A.length){out.push(addError(r,'frame pointer array is outside the wad'));continue}
  for(let i=0;i<r.frameCount;i++)r.frameOffsets.push(rd(r.frameArrayOffset+4*i));
  r.frameTextureCount=r.frameOffsets.filter(x=>tex.has(x)).length;r.valid=true;out.push(r)
 }
 for(const off of imp[0x80000007]||[]){
  const r={offset:off,kind:7,type:'layered',headerWords:[],targetWidth:0,targetHeight:0,layerCount:0,layerRecordsOffset:0,layers:[],valid:false};
  if(off<0||off+0x14>A.length){out.push(addError(r,'layered-material header is outside the wad'));continue}
  for(let i=0;i<5;i++)r.headerWords.push(rd(off+4*i));
  r.targetWidth=rd(off+4);r.targetHeight=rd(off+8);r.layerCount=rd(off+0x0c);r.layerRecordsOffset=rd(off+0x10);
  if(r.layerCount>1024){out.push(addError(r,'layer count is outside the supported inspection range'));continue}
  if(r.layerCount&&(!r.layerRecordsOffset||r.layerRecordsOffset+r.layerCount*0x40>A.length)){out.push(addError(r,'layer record array is outside the wad'));continue}
  for(let i=0;i<r.layerCount;i++){
   const o=r.layerRecordsOffset+i*0x40,rawWords=Array.from({length:16},(_,k)=>rd(o+k*4));
   r.layers.push({index:i,offset:o,textureOffset:rawWords[0],textureValid:tex.has(rawWords[0]),uVelocity:fl(o+4),vVelocity:fl(o+8),rotationRaw:rawWords[3],rotationVelocity:fl(o+0x0c),color:[fl(o+0x10),fl(o+0x14),fl(o+0x18),fl(o+0x1c)],modeRaw:rawWords[8],uMode:rawWords[8]&0xff,vMode:(rawWords[8]>>>8)&0xff,uFrequency:fl(o+0x24),vFrequency:fl(o+0x28),value24Raw:rawWords[9],value28Raw:rawWords[10],uOffset:fl(o+0x2c),vOffset:fl(o+0x30),rotationOffset:fl(o+0x34),rawWords});
  }
  r.valid=true;out.push(r)
 }
 return out.sort((a,b)=>a.offset-b.offset)
}
// Render geometry: import 0x23 = D3D vertex buffer {+0C nVerts, +10 P verts (24 B: xyz, BGRA, uv), +14 nIdx, +18 P u16 indices}.
// Import 0x20 = draw part; tail at (end-44): {cx,cy,cz,0,startVertex,startIndex}, preceded by {1,5(strip),nVerts,primCount,P}.
// A part draws primCount+2 indices as a D3D triangle strip. +0x10 = texture (import 1, or anim 6 / layered 7 wrapping one).
function parseLcm(A,B){const imp=fixups(B),vbl=imp[0x80000023];if(!vbl||!vbl.length)return null;
 const d=new DataView(A.buffer,A.byteOffset,A.length),rd=o=>(o>=0&&o+4<=A.length)?u32(d,o):0,fl=o=>d.getFloat32(o,true);
 // a level can have several vertex buffers (a buffer is capped at 0xFFFF verts for u16 indices); each part names its own at +0x0C
 const VB=new Map();
 for(const vb of vbl){const nv=u32(d,vb+12),vo=u32(d,vb+16),ni=u32(d,vb+20),io=u32(d,vb+24);
  if(vo+nv*24>A.length||io+ni*2>A.length)continue;
  const pos=new Float32Array(nv*3),col=new Uint8Array(nv*3),col4=new Uint8Array(nv*4),al=new Uint8Array(nv),uv=new Float32Array(nv*2),I=new Uint16Array(ni);
  for(let i=0;i<nv;i++){const o=vo+24*i;pos[3*i]=fl(o);pos[3*i+1]=fl(o+4);pos[3*i+2]=fl(o+8);
   col[3*i]=A[o+14];col[3*i+1]=A[o+13];col[3*i+2]=A[o+12];al[i]=A[o+15];col4[4*i]=A[o+14];col4[4*i+1]=A[o+13];col4[4*i+2]=A[o+12];col4[4*i+3]=A[o+15];uv[2*i]=fl(o+16);uv[2*i+1]=fl(o+20)}
  for(let i=0;i<ni;i++)I[i]=d.getUint16(io+2*i,true);
  VB.set(vb,{nv,ni,pos,col,col4,al,uv,I,groups:new Map(),tris:0})}
 if(!VB.size)return null;
 const tex=new Set(imp[0x80000001]||[]),materialResources=parseMaterialResources(A,B),materialByOffset=new Map(materialResources.map(x=>[x.offset,x]));
 const res=(t,k=0)=>{if(tex.has(t))return t;if(k>4)return 0;const r=materialByOffset.get(t);if(!r||!r.valid)return 0;
  if(r.type==='layered')return r.layers.length?res(r.layers[0].textureOffset,k+1):0;
  if(r.type==='animated')return r.frameOffsets.length?res(r.frameOffsets[0],k+1):0;return 0};
 const tailAt=(o,V)=>{if(o<0||o+24>A.length)return null;const a=rd(o+16),b=rd(o+20),nI=rd(o-8);
  if(rd(o-20)!==1||rd(o-16)!==5||rd(o+12)!==0||!nI||a>=V.nv||b+nI+2>V.ni||V.I[b]!==a)return null;
  if(![fl(o),fl(o+4),fl(o+8)].every(x=>isFinite(x)&&Math.abs(x)<1e5))return null;return{a,b,nI}};
 const readNativeStatePairs=p=>{
  // LCM +0x1C is a PAIR count; +0x20 points to that many {state,value}
  // DWORD pairs (8 bytes each). The texture-stage count is a separate field
  // at +0x24 and must never be used to size this array.
  const stateCount=rd(p+0x1c),stateOffset=rd(p+0x20);
  if(!stateCount)return [];
  if(!stateOffset||!imp.rel.has(p+0x20)||stateCount>4096||stateOffset+stateCount*8>A.length)return null;
  const rows=[];
  for(let i=0;i<stateCount;i++)rows.push([rd(stateOffset+i*8),rd(stateOffset+i*8+4)]);
  return rows;
 };
 const readNativeTriples=(p,countAt,pointerAt)=>{
  const count=rd(p+countAt),offset=rd(p+pointerAt);
  if(!count)return [];
  if(!offset||!imp.rel.has(p+pointerAt)||count>4096||offset+count*12>A.length)return null;
  const rows=[];
  for(let i=0;i<count;i++){const at=offset+i*12;rows.push([rd(at),rd(at+4),rd(at+8)])}
  return rows;
 };
 const readNativeBlendState=renderStates=>{
  if(!Array.isArray(renderStates))return null;
  const values=new Map();
  for(const [id,value] of renderStates){if(!values.has(id))values.set(id,[]);values.get(id).push(value)}
  const one=id=>values.get(id)?.length===1?values.get(id)[0]:null;
  const src=one(0x13),dst=one(0x14),op=one(0xab),zwrite=one(0x0e),alphaBlendEnable=one(0x1b);
  // ALPHABLENDENABLE=0 is complete evidence even when the blend factors and
  // operation are omitted because the device's factors are irrelevant.
  if(alphaBlendEnable===0)return{src,dst,op,zwrite,alphaBlendEnable};
  if(src==null||dst==null||op==null)return null;
  return{src,dst,op,zwrite,alphaBlendEnable};
 };
 const ps=(imp[0x80000020]||[]).slice().sort((x,y)=>x-y);let tris=0,missed=0;
 ps.forEach((p,k)=>{const end=k+1<ps.length?ps[k+1]:p+0x400,V=VB.get(rd(p+12));if(!V){missed++;return}
  let t=tailAt(end-44,V);for(let o=p+0x40;!t&&o<Math.min(end-20,p+0x200);o+=4)t=tailAt(o,V);
  if(!t){missed++;return}
  V.cov=(V.cov||0)+t.nI+2;
  const materialOffset=rd(p+16),tk=res(materialOffset),renderStates=readNativeStatePairs(p),nativeTextureStageStates=readNativeTriples(p,0x24,0x28),nativeSamplerStates=readNativeTriples(p,0x2c,0x30),nativeBlendState=readNativeBlendState(renderStates);
  // These are three independent native arrays: render-state pairs, texture-
  // stage-state triples and sampler-state triples. Preserve all of them in the
  // preview grouping key so parts sharing a material cannot lose their state.
  const stateKey=JSON.stringify([renderStates,nativeTextureStageStates,nativeSamplerStates]);
  const key=(materialOffset||0)+'|'+stateKey;let g=V.groups.get(key);
  if(!g){g={tex:tk,materialOffset,material:materialByOffset.get(materialOffset)||null,nativeBlendState,nativeRenderStates:renderStates,nativeTextureStageStates,nativeSamplerStates,partOffsets:[],idx:[]};V.groups.set(key,g)}
  if(!g.partOffsets.includes(p))g.partOffsets.push(p);
  const I=V.I,ix=g.idx;
  for(let j=0;j<t.nI;j++){const i0=I[t.b+j],i1=I[t.b+j+1],i2=I[t.b+j+2];if(i0==i1||i1==i2||i0==i2)continue;
   if(j&1)ix.push(i1,i0,i2);else ix.push(i0,i1,i2);tris++}});
 // Some draw parts omit individual texture-stage or sampler triples because
 // the layered material's state is established by another use. Resolve each
 // (stage,sampler, state-id) independently, and inherit only unanimous values
 // from draw parts sharing the exact same material resource. A conflict or an
 // invalid local pointer/count remains unresolved; never pick the first value.
 const allGroups=[...VB.values()].flatMap(V=>[...V.groups.values()]);
 const resolveEffectiveTriples=(nativeKey,effectiveKey,sourceKey)=>{
  const byMaterial=new Map();
  for(const g of allGroups){
   if(!g.materialOffset||!Array.isArray(g[nativeKey]))continue;
   for(const [slot,state,value] of g[nativeKey]){
    let byState=byMaterial.get(g.materialOffset);if(!byState)byMaterial.set(g.materialOffset,byState=new Map());
    const key=slot+':'+state;let values=byState.get(key);if(!values)byState.set(key,values=new Set());values.add(value);
   }
  }
  for(const g of allGroups){
   const local=Array.isArray(g[nativeKey])?g[nativeKey]:[],localValues=new Map(),effective=new Map();
   for(const [slot,state,value] of local){const key=slot+':'+state;let values=localValues.get(key);if(!values)localValues.set(key,values=new Set());values.add(value)}
   for(const [key,values] of localValues)if(values.size===1)effective.set(key,values.values().next().value);
   const consensus=Array.isArray(g[nativeKey])?byMaterial.get(g.materialOffset):null;let inherited=0;
   if(consensus)for(const [key,values] of consensus)if(!localValues.has(key)&&values.size===1){effective.set(key,values.values().next().value);inherited++}
   g[effectiveKey]=[...effective].map(([key,value])=>{const [slot,state]=key.split(':').map(Number);return[slot,state,value]});
   g[sourceKey]=!Array.isArray(g[nativeKey])?'invalid':localValues.size?'draw-part':inherited?'material-consensus':'native-default';
  }
 };
 resolveEffectiveTriples('nativeTextureStageStates','effectiveTextureStageStates','textureStageStateSource');
 resolveEffectiveTriples('nativeSamplerStates','effectiveSamplerStates','samplerStateSource');
 const bufs=[],texs={};
 for(const V of VB.values()){const gl=[];
  for(const g of V.groups.values()){const tk=g.tex;gl.push({tex:tk,materialOffset:g.materialOffset,material:g.material,nativeBlendState:g.nativeBlendState,nativeRenderStates:g.nativeRenderStates,nativeTextureStageStates:g.nativeTextureStageStates,nativeSamplerStates:g.nativeSamplerStates,effectiveTextureStageStates:g.effectiveTextureStageStates,textureStageStateSource:g.textureStageStateSource,effectiveSamplerStates:g.effectiveSamplerStates,samplerStateSource:g.samplerStateSource,partOffsets:g.partOffsets,idx:V.nv<65536?Uint16Array.from(g.idx):Uint32Array.from(g.idx)});if(tk)getTexture(tk)}
  bufs.push({nv:V.nv,pos:V.pos,col:V.col,col4:V.col4,al:V.al,uv:V.uv,groups:gl})}
 let cov=0,tot=0;for(const V of VB.values()){cov+=V.cov||0;tot+=V.ni}
 // Decode texture objects lazily so animation frames and secondary material layers can be
 // requested by the renderer without eagerly decoding every frame in a level.
 function getTexture(off){if(!off||!tex.has(off))return null;if(!Object.prototype.hasOwnProperty.call(texs,off))texs[off]=parseTga(A,off);return texs[off]||null}
 return{bufs,texs,getTexture,textureOffsets:[...tex],materialResources,tris,parts:ps.length,missed,cov,tot}}
// Collision mesh at A+0: {+20 P verts, +24 nVerts}; 16-byte verts xyz + flags (0x80 valid, 0x40 closes triangle (i-2,i-1,i), 0x100 swaps order, >>16 = material)
function parseColl(A){if(A.length<0x30)return null;const d=new DataView(A.buffer,A.byteOffset,A.length),vo=u32(d,0x20),n=u32(d,0x24);
 if(!n||vo<0x30||vo+n*16>A.length)return null;const pos=[],mat=[];let f1=0,f2=0;
 for(let i=0;i<n;i++){const o=vo+16*i,f=u32(d,o+12);
  if(!(f&0x80)){f1=f2=0;continue}
  if((f&0x40)&&(f1&0x80)&&(f2&0x80)){const v=k=>[d.getFloat32(vo+16*k,true),d.getFloat32(vo+16*k+4,true),d.getFloat32(vo+16*k+8,true)];
   const t=f&0x100?[i-1,i-2,i]:[i-2,i-1,i];let ok=true;const vs=t.map(v);
   for(const q of vs)if(!q.every(x=>isFinite(x)&&Math.abs(x)<1e5))ok=false;
   if(ok){for(const q of vs)pos.push(q[0],q[1],q[2]);mat.push(f>>>16)}}
  f2=f1;f1=f}
 return{pos:Float32Array.from(pos),mat:Uint16Array.from(mat),n}}
function mergeBB(l,c){const b=[1e30,1e30,1e30,-1e30,-1e30,-1e30];let any=false;for(const q of l.concat([c]))if(q){any=true;for(let k=0;k<3;k++){b[k]=Math.min(b[k],q[k]);b[k+3]=Math.max(b[k+3],q[k+3])}}return any?b:null}
function bbox(pos){if(!pos||!pos.length)return null;const b=[1e30,1e30,1e30,-1e30,-1e30,-1e30];
 for(let i=0;i<pos.length;i+=3)for(let k=0;k<3;k++){const v=pos[i+k];if(v<b[k])b[k]=v;if(v>b[k+3])b[k+3]=v}return b}

// ---- Xbox (Family Guy) paths: unchanged
function xboxVerts(u8,limit=60000){const d=new DataView(u8.buffer,u8.byteOffset,u8.length),B=u32(d,4)+16,n=Math.floor((u8.length-B-24)/4),ch=new Uint16Array(n),seen=new Set(),pts=[];
 const rd=o=>[d.getFloat32(o,true),d.getFloat32(o+4,true),d.getFloat32(o+8,true)];
 const ok=o=>{const[x,y,z]=rd(o),s=d.getFloat32(o+16,true),t=d.getFloat32(o+20,true);return isFinite(x)&&isFinite(y)&&isFinite(z)&&Math.abs(x)<3000&&Math.abs(y)<3000&&Math.abs(z)<3000&&(x||y||z)&&(d.getUint32(o+12,true)>>>24)==255&&Math.abs(s)<256&&Math.abs(t)<256};
 const add=o=>{const q=rd(o).map(v=>Math.round(v*10)/10),k=q.join();if(!seen.has(k)){seen.add(k);pts.push(q)}};
 for(let i=0;i<n;i++){const o=B+i*4;if(ok(o)){ch[i]=(i>=6?ch[i-6]:0)+1;if(ch[i]==64)for(let k=63;k>=0;k--)add(o-24*k);else if(ch[i]>64)add(o)}}
 const step=Math.max(1,Math.floor(pts.length/limit)),out=[];for(let i=0;i<pts.length;i+=step)out.push(...pts[i]);return Float32Array.from(out)}
function xboxInstances(u8){const d=new DataView(u8.buffer,u8.byteOffset,u8.length),B=u32(d,4)+16,T=u32(d,0x84)+u32(d,0x194),end=Math.min(u8.length,B+T),S=60,data=u8.subarray(B),at=new Map();
 for(let o=B;o+S<=end;o+=4){const f1=d.getFloat32(o+4,true),f2=d.getFloat32(o+8,true),f3=d.getFloat32(o+12,true),f4=d.getFloat32(o+16,true);
  if(Math.abs(f1*f1+f2*f2+f3*f3+f4*f4-1)>1e-3)continue;
  const x=d.getFloat32(o+20,true),y=d.getFloat32(o+24,true),z=d.getFloat32(o+28,true);if(![x,y,z].every(v=>isFinite(v)&&Math.abs(v)<3000))continue;
  const a=u32(d,o+44);if(!(a>0&&a<T))continue;const n=cstr(data,null,u32(d,B+a+4));if(n)at.set(o,n)}
 const ents=[];let run=[];const flush=()=>{if(run.length>=3)for(const o of run){const c=u32(d,o+56);let box=null;
   if(c>0&&c+32<=T){const v=[0,1,2,3,4,5].map(i=>d.getFloat32(B+c+8+4*i,true));if(v.every(q=>isFinite(q)&&Math.abs(q)<5000)&&[0,1,2].every(i=>v[i]<v[i+3]))box=v.map(r2)}
   ents.push({i:ents.length,n:at.get(o),p:[20,24,28].map(q=>r2(d.getFloat32(o+q,true))),r:r2(d.getFloat32(o+36,true)),b:box})}run=[]};
 for(const o of[...at.keys()]){if(run.length&&o-run[run.length-1]!==S)flush();run.push(o)}flush();return ents}
// ---- strat script analysis (port of ininja_scriptinfo.py): disassembles the compiled ASL of an .LCS wad, folds constants and
// builds per-class role tags / pseudo-code and per-instance register notes. Native names = PS2 catalog names carried over by index.
const SI_OPS={"0":["add","rrr",1],"40":["add","rri8",1],"80":["add","rri32",2],"1":["sub","rrr",1],"41":["sub","rri8",1],"81":["sub","rri32",2],"2":["mul","rrr",1],"42":["mul","rri8",1],"82":["mul","rri32",2],"3":["div","rrr",1],"43":["div","rri8",1],"83":["div","rri32",2],"4":["rsub","rrr",1],"44":["rsub","rri8",1],"84":["rsub","rri32",2],"5":["rdiv","rrr",1],"45":["rdiv","rri8",1],"85":["rdiv","rri32",2],"6":["and","rrr",1],"46":["and","rri8",1],"86":["and","rri32",2],"7":["or","rrr",1],"47":["or","rri8",1],"87":["or","rri32",2],"8":["xor","rrr",1],"48":["xor","rri8",1],"88":["xor","rri32",2],"9":["lor","rrr",1],"49":["lor","rri8",1],"89":["lor","rri32",2],"10":["mov","rr",1],"50":["mov","ri8",1],"90":["mov","ri32",2],"11":["fadd","rrr",1],"51":["fadd","rri8",1],"91":["fadd","rri32",2],"12":["fsub","rrr",1],"52":["fsub","rri8",1],"92":["fsub","rri32",2],"13":["fmul","rrr",1],"53":["fmul","rri8",1],"93":["fmul","rri32",2],"14":["fdiv","rrr",1],"54":["fdiv","rri8",1],"94":["fdiv","rri32",2],"15":["frsub","rrr",1],"55":["frsub","rri8",1],"95":["frsub","rri32",2],"16":["frdiv","rrr",1],"56":["frdiv","rri8",1],"96":["frdiv","rri32",2],"18":["shl","rrr",1],"58":["shl","rri8",1],"19":["shr","rrr",1],"59":["shr","rri8",1],"99":["rshl","rri8",1],"20":["shr2","rrr",1],"60":["shr2","rri8",1],"100":["rshr","rri8",1],"32":["land","rrr",1],"72":["land","rri8",1],"112":["land","rri32",2],"35":["mod","rrr",1],"75":["mod","rri8",1],"115":["mod","rri32",2],"36":["rmod","rrr",1],"76":["rmod","rri8",1],"116":["rmod","rri32",2],"37":["fcall2","rrr",1],"77":["fcall2","rri8",1],"117":["fcall2","rri32",2],"38":["rfcall2","rrr",1],"78":["rfcall2","rri8",1],"118":["rfcall2","rri32",2],"57":["fmov","rf8",1],"17":["setidx","idx",1],"39":["settgt","idx",1],"21":["aload","rrr",1],"61":["aload","rri8",1],"101":["aload","rri32",2],"22":["astore","as_rr",1],"23":["astore","as_ri8",1],"24":["astore","as_rf8",1],"25":["astore","as_ri32",2],"62":["astore","as_i8r",1],"63":["astore","as_i8i8",1],"64":["astore","as_i8f8",1],"65":["astore","as_i8i32",2],"102":["astore","as_i32r",2],"103":["astore","as_i32i8",2],"104":["astore","as_i32f8",2],"105":["astore","as_i32i32",3],"26":["getvar","gv_r",1],"66":["getvar","gv_i12",1],"106":["getvar","gv_i32",2],"27":["setvar","sv_r_r",1],"28":["setvar","sv_r_i8",1],"29":["setvar","sv_r_f8",1],"30":["setvar","sv_r_i32",2],"67":["setvar","sv_i12_r",1],"68":["setvar","sv_i12_i8",1],"69":["setvar","sv_i12_f8",1],"70":["setvar","sv_i12_i32",2],"107":["setvar","sv_i32_r",2],"108":["setvar","sv_i32_i8",2],"109":["setvar","sv_i32_f8",2],"110":["setvar","sv_i32_i32",3],"33":["lea","gv_r",1],"73":["lea","gv_i12",1],"113":["lea","gv_i32",2],"34":["alloca","al_r",1],"74":["alloca","al_i8",1],"114":["alloca","al_i32",2],"31":["wait","w_r",1],"71":["wait","w_i8",1],"111":["wait","w_i32",2],"120":["jmp","j16",1],"121":["jnz","j16",1],"122":["jz","j16",1],"123":["copy","copy",1],"124":["li2","li2",3],"125":["li3","li3",4],"126":["call","call",2],"128":["native","nat_b",2],"129":["native","nat_a",2],"147":["native_y","nat_b",2],"148":["native_y","nat_a",2],"131":["switch_sparse","sws",0],"132":["switch","swd",0],"133":["clr","clr1",1],"134":["clr","clr2",1],"135":["clr","clr3",1],"136":["ret","none",1],"137":["die","none",1],"144":["endevent","none",1],"139":["inc","r",1],"140":["dec","r",1],"141":["finc","r",1],"142":["fdec","r",1],"143":["lnot","rc",1],"145":["itof","rc",1],"146":["ftoi","rc",1],"255":["halt","none",1],"138":["nop","none",1],"150":["seq","rrr",1],"156":["seq","rri8",1],"162":["seq","rri32",2],"168":["fseq","rrr",1],"174":["fseq","rrf8",1],"180":["fseq","rri32f",2],"200":["beq","br_rr",2],"208":["beq","br_ri8",2],"216":["beq","br_ri32",3],"224":["fbeq","br_rr",2],"232":["fbeq","br_rf8",2],"240":["fbeq","br_ri32f",3],"151":["sne","rrr",1],"157":["sne","rri8",1],"163":["sne","rri32",2],"169":["fsne","rrr",1],"175":["fsne","rrf8",1],"181":["fsne","rri32f",2],"201":["bne","br_rr",2],"209":["bne","br_ri8",2],"217":["bne","br_ri32",3],"225":["fbne","br_rr",2],"233":["fbne","br_rf8",2],"241":["fbne","br_ri32f",3],"152":["sge","rrr",1],"158":["sge","rri8",1],"164":["sge","rri32",2],"170":["fsge","rrr",1],"176":["fsge","rrf8",1],"182":["fsge","rri32f",2],"202":["bge","br_rr",2],"210":["bge","br_ri8",2],"218":["bge","br_ri32",3],"226":["fbge","br_rr",2],"234":["fbge","br_rf8",2],"242":["fbge","br_ri32f",3],"153":["sle","rrr",1],"159":["sle","rri8",1],"165":["sle","rri32",2],"171":["fsle","rrr",1],"177":["fsle","rrf8",1],"183":["fsle","rri32f",2],"203":["ble","br_rr",2],"211":["ble","br_ri8",2],"219":["ble","br_ri32",3],"227":["fble","br_rr",2],"235":["fble","br_rf8",2],"243":["fble","br_ri32f",3],"154":["sgt","rrr",1],"160":["sgt","rri8",1],"166":["sgt","rri32",2],"172":["fsgt","rrr",1],"178":["fsgt","rrf8",1],"184":["fsgt","rri32f",2],"204":["bgt","br_rr",2],"212":["bgt","br_ri8",2],"220":["bgt","br_ri32",3],"228":["fbgt","br_rr",2],"236":["fbgt","br_rf8",2],"244":["fbgt","br_ri32f",3],"155":["slt","rrr",1],"161":["slt","rri8",1],"167":["slt","rri32",2],"173":["fslt","rrr",1],"179":["fslt","rrf8",1],"185":["fslt","rri32f",2],"205":["blt","br_rr",2],"213":["blt","br_ri8",2],"221":["blt","br_ri32",3],"229":["fblt","br_rr",2],"237":["fblt","br_rf8",2],"245":["fblt","br_ri32f",3],"206":["bnor","br_rr",2],"207":["bnand","br_rr",2],"214":["bnor","br_ri8",2],"215":["bnand","br_ri8",2],"230":["fbnor","br_rr",2],"231":["fbnand","br_rr",2],"238":["fbnor","br_rf8",2],"239":["fbnand","br_rf8",2],"246":["fbnor","br_ri32f",3],"247":["fbnand","br_ri32f",3]},SI_CAT={"1:265":["Strat_HandleToPtr","h → p"],"0:23":["Strat_EnableEvent","i"],"0:2":["Strat_Spawn","i,v..."],"0:236":["Strat_SendEvent","h,i"],"1:13":["Rand_Float","f → f"],"0:8":["Debug_PrintStr","s"],"0:93":["Anim_Play","i"],"0:41":["Strat_SetModel","p"],"0:128":["Strat_Die","- (bloqueante)"],"0:281":["Sound_Play","p"],"0:4":["Debug_PrintBegin","-"],"0:6":["Debug_PrintEnd","-"],"1:15":["Rand_FloatSigned","f → f"],"0:141":["Strat_ProbeGround","-"],"1:19":["Math_FMax","f,f → f"],"0:164":["Strat_RestoreTransform","-"],"0:42":["Strat_SetScale","f"],"1:5":["Math_Sin","a → f"],"1:17":["Math_FAbs","f → f"],"0:163":["Strat_SaveTransform","-"],"0:279":["Strat_SendEventArg","h,i,i"],"1:1":["Math_IntToFloat","i → f"],"0:27":["Strat_SetFlag400000","b"],"1:6":["Math_Cos","a → f"],"1:54":["Math_Lerp","f,f,f → f"],"1:2":["Math_FloatToInt","f → i"],"0:118":["Strat_Set2ac","f"],"1:51":["Color_PackRGB","i,i,i → i"],"1:14":["Rand_Int","i → i"],"1:124":["Strat_AngleToStrat","h → a"],"1:62":["Save_GetVar","i → i"],"1:78":["Camera_Create","→ e"],"0:69":["Strat_RotYSub","a"],"0:28":["Strat_SetFlag100000","b"],"0:97":["Anim_PlayLoop","i"],"0:211":["Camera_Set68","i"],"0:198":["Camera_Set40","f"],"0:50":["Strat_MoveLocalZ","f"],"0:197":["Camera_SetColor","i,i,i,i"],"1:58":["Math_FApproach","f,f,f → f"],"0:262":["Strat_AttachToBone","h,i"],"1:21":["Math_FMin","f,f → f"],"0:183":["Camera_Release","-"],"1:86":["Anim_IsPlaying","i → b"],"1:53":["Math_AngleDiff","a,a → a"],"0:113":["Anim_SetNode20","i,f"],"0:186":["Camera_SetMode","i"],"0:59":["Strat_MoveLocalY","f"],"0:46":["Strat_SetAttachModel","p"],"0:215":["Camera_BlendTo","e"],"0:200":["Camera_Set48","f"],"0:176":["Save_SetVar","i,i"],"1:63":["Save_GetMyFlag","→ b"],"0:86":["Path_Next","-"],"0:193":["Camera_SetOffset","v3"],"1:217":["Volume_ContainsStrat","h → b"],"0:321":["Wad_Stop","i"],"0:92":["Strat_SetSkeleton","p"],"0:119":["Strat_SetVec2b0","v3"],"0:199":["Camera_Move40","f"],"1:43":["Strat_DistSq2DTo","h → f"],"0:284":["Sound_SetRange","f,f"],"0:177":["Save_SetMyFlag","b"],"0:60":["Strat_AddY","f"],"0:10":["Debug_PrintInt","i"],"0:383":["Sound_Control","p,i,..."],"0:91":["Strat_SetModelEx","p"],"0:74":["Strat_TurnToPlayerY","a"],"1:184":["Game_GetSetting","i → i"],"0:44":["Strat_SetScaleY","f"],"0:70":["Strat_RotYAdd","a"],"0:79":["Strat_TurnToPoint","v3,a"],"1:134":["Rand_Bool","→ b"],"0:282":["Sound_PlayVol","p,f"],"0:195":["Camera_SetFade","i,i,i,i"],"0:47":["Strat_MoveLocalZNeg","f"],"0:142":["Strat_CollideMove","-"],"0:265":["Strat_SetModelCollide","p"],"1:56":["Math_FClamp","f,f,f → f"],"0:43":["Strat_SetScaleX","f"],"0:213":["Camera_OrFlags","i"],"0:424":["Strat_SetRenderFlag1000","-"],"0:45":["Strat_SetScaleZ","f"],"0:30":["Strat_ClearFlagsOf","h"],"0:168":["Collision_Init","p"],"1:266":["Effect_HandleToPtr","e → p"],"1:57":["Math_FInRange","f,f,f → b"],"0:320":["Wad_Start","i"],"1:41":["Strat_Dist2DTo","h → f"],"1:55":["Math_AngleLerp","a,a,f → a"],"0:408":["Text_Show","p"],"0:187":["Camera_SetModeEx","i,i,f"],"0:67":["Strat_RotZSub","a"],"0:232":["Effect_SetAlpha","e,f"],"0:5":["Debug_PrintBegin2","-"],"0:7":["Debug_PrintEnd2","-"],"0:66":["Strat_RotXAdd","a"],"1:113":["Sound_IsPlaying","p → b"],"1:243":["Model_HasMaterial","s → b"],"1:183":["String_Equal","s,s → b"],"0:82":["Path_Last","-"],"0:377":["Save_AddVar","i,i"],"0:283":["Sound_Stop","p"],"0:80":["Strat_TurnToPointY","v3,a"],"0:388":["Model_SetMaterialColor","s,i"],"0:161":["Screen_Fade","i"],"1:45":["Math_VecLen3","v3 → f"],"1:12":["Screen_IsFading","→ b"],"0:166":["Collision_SetSphere","v3"],"0:327":["Strat_SendEventArg2","h,i,i,i"],"1:39":["Strat_DistSq2DToPoint","f,f → f"],"0:32":["Strat_SetUseQuat","b"],"0:490":["Strat_SetAttachScale","f"],"0:181":["Strat_ClearColor","-"],"1:40":["Strat_Dist3DTo","h → f"],"0:231":["Effect_SetSize","e,f,f"],"0:61":["Strat_AddY","f"],"1:158":["Path_StratInNodeRect","h → b"],"0:504":["Strat_Show","-"],"0:230":["Effect_SetParams","e,f,f"],"0:189":["Camera_SetTarget","v3"],"0:322":["Wad_Remove","i"],"1:131":["Strat_IsClass","h,s → b"],"0:170":["Strat_TurnToStratY","h,a"],"0:280":["Strat_BroadcastMask","i,i,i"],"1:118":["Strat_FindByName","s → h"],"0:56":["Strat_MoveLocalX","f"],"1:166":["Strat_GetWadId","→ i"],"0:143":["Pad_SetRumble","i,i"],"0:191":["Camera_MoveTarget","v3"],"0:217":["Camera_BlendToPoint","e,v3"],"1:218":["Volume_ContainsPoint","v3 → b"],"0:90":["Path_TurnToNodeY","a"],"0:273":["Hud_SetPos","f,f"],"0:184":["Camera_CopyFrom","e"],"0:111":["Anim_Stop","i"],"1:64":["Save_GetMyVar","→ i"],"0:307":["Camera_Set60","f"],"1:61":["Save_GetFlag","i → b"],"0:51":["Strat_MoveForwardXZ","f"],"1:52":["Math_AngleDiff","a,a → a"],"1:247":["Text_GetWidth","p → f"],"0:9":["Debug_PrintFloat","f"],"0:115":["AnimBlend_SetA","i,f"],"0:497":["Save_StoreSlot","i"],"1:50":["Math_Atan2","f,f → a"],"0:162":["Strat_SetFlag80000","b"],"1:42":["Strat_DistSq3DTo","h → f"],"0:182":["Strat_SetColor","i,i,i"],"1:72":["Path_Dist2DToNode","→ f"],"0:277":["Hud_SetScale","f"],"1:35":["Strat_Dist3DToPoint","v3 → f"],"0:316":["Wad_Stream","i,s"],"0:470":["Text_Append","p"],"0:314":["Strat_QuatToEuler","-"],"1:185":["Save_GetPtr20","→ p"],"0:256":["Effect_Destroy","e"],"0:29":["Strat_SetFlag1000000","b"],"1:104":["Effect_CreateSprite","p,f,f → e"],"1:101":["Collision_RayTest","v3,v3 → i"],"0:53":["Strat_MoveLocalXNeg","f"],"0:512":["Sound_PlayIfNear","p,f"],"1:128":["Strat_AngleToPoint","v3 → a"],"0:474":["Strat_SetScale3","v3"],"0:239":["Nop_141f68","-"],"0:518":["Sound_SetVolume","p,f"],"1:84":["Strat_HasEventHandler","h,i → b"],"0:65":["Strat_RotXSub","a"],"0:498":["Save_LoadSlot","i"],"0:259":["Effect_Destroy2","e"],"0:16":["Debug_PrintStrat","h"],"0:160":["Screen_Fade2","i"],"0:87":["Path_Prev","-"],"0:112":["Anim_StopAll","-"],"0:235":["Effect_Destroy3","e"],"0:376":["Strat_SetAlpha","f"],"0:201":["Camera_Set8c","i"],"0:258":["Effect_SetHeadPos","e,v3"],"1:85":["Anim_GetFrame","i → f"],"0:503":["Strat_Hide","-"],"1:36":["Strat_Dist2DToPoint","f,f → f"],"0:175":["Save_SetFlag","i,b"],"0:62":["Strat_MoveLocalYNeg","f"],"0:148":["Strat_CopyTransformFromParent","-"],"0:444":["Text_Clear","-"],"0:150":["Strat_CopyTransformFromCamera","-"],"0:447":["Effect_Set34","e,i"],"1:109":["Effect_CreateTrail","v3,i → e"],"0:178":["Save_SetMyVar","i"],"0:207":["Camera_SetPos","v3"],"0:209":["Camera_MovePos","v3"],"0:147":["Strat_GetBonePos","i"],"1:224":["Volume_DistToStrat","h,f → f"],"0:423":["Volume_ClampPos","-"],"0:278":["Hud_SetColor","i,i,i"],"0:196":["Camera_SetFade2","i,i,i,i"],"0:410":["Text_SetSize","f,f"],"0:443":["Text_Close","-"],"0:233":["Effect_SetColor","e,i,i,i"],"0:185":["Effect_Destroy4","e"],"0:298":["Fog_Enable","b"],"1:132":["Math_FApproach","f,f,f → f"],"1:190":["Effect_CreateEmitter","p,i,f,i → e"],"1:7":["Math_SinI","i → f"],"0:149":["Strat_CopyTransformFromPlayer","-"],"0:252":["Effect_SetVecA","e,v3"],"0:253":["Effect_SetVecB","e,v3"],"1:215":["Strat_GetWadCtx","→ i"],"1:133":["Math_AngleApproach","a,a,a → a"],"1:192":["Math_Normalize3","v3 → v3"],"0:224":["Camera_BlendToPoint0","v3"],"0:409":["Text_SetPos","f,f"],"1:322":["Mem_Deref","p → i"],"0:58":["Strat_StrafeRightXZ","f"],"1:299":["Wad_IsIdle","→ b"],"0:285":["Strat_BroadcastName","s,i"],"0:220":["Camera_BlendToPoint","e,v3"],"0:180":["StratMgr_Relink","-"],"1:22":["Math_IMin","i,i → i"],"0:425":["Effect_Set1f8","e,i"],"0:513":["Sound_SetParam","p,f"],"1:46":["Math_VecLen2","f,f → f"],"1:146":["Viewport_GetFov","→ a"],"0:222":["Camera_BlendToDefault","-"],"0:581":["Effect_Op870","e"],"0:442":["Text_Open","i"],"0:315":["Strat_EulerToQuat","-"],"0:300":["Fog_SetFlag2","b"],"1:102":["Effect_CreateSprite0","p → e"],"0:1":["Strat_Spawn0","i,v..."],"0:237":["Strat_BroadcastMask0","i,i"],"1:238":["Save_GetName28","→ s"],"1:165":["Wad_Find","s → i"],"0:394":["Hud_DrawText","p"],"0:472":["Effect_SetTexture","e,i"],"1:29":["Math_Dist2D","f,f,f,f → f"],"0:55":["Strat_StrafeLeftXZ","f"],"0:57":["Strat_StrafeRightXZ","f"],"0:151":["Path_SnapToNode","-"],"0:17":["Debug_PrintHex","i"],"0:289":["Game_SetSetting","i,i"],"0:386":["Debug_ListMaterials","-"],"0:68":["Strat_RotZAdd","a"],"0:85":["Path_FindNearestNode","-"],"0:169":["Collision_Init2","p"],"1:116":["Strat_FindNearestByNameR","s,f → h"],"1:117":["Strat_FindNearestNextR","h,s,f → h"],"1:249":["Screen_IsFadedOut","→ b"],"0:144":["Pad_SetRumbleTime","i"],"0:445":["Effect_SetVecC0","e,v3,i"],"1:125":["Strat_PitchToStrat","h → a"],"1:20":["Math_IMax","i,i → i"],"0:325":["Strat_CopyAppearanceFrom","h"],"0:471":["Render_Set370","i"],"1:114":["Strat_FindNearestByName","s → h"],"1:74":["Path_AngleToNode","→ a"],"0:391":["Hud_DrawText","p"],"0:219":["Camera_Op488","e,v3"],"0:397":["Save_Op288","i"],"1:115":["Strat_FindNearestNext","h,s → h"],"1:167":["Math_IClamp","i,i,i → i"],"1:120":["Strat_FindByNameInRadius","s,f → h"],"0:156":["Strat_?WaitPlayer","-"],"0:312":["Hud_SetAlpha","f"],"0:98":["Anim_PlayBlend2","i"],"0:318":["Wad_StreamStrats","i,i"],"0:179":["StratMgr_Op138","-"],"0:52":["Strat_MoveForwardXZ","f"],"0:121":["Save_Backup","-"],"1:250":["Effect_CreateSpriteOn","p,f,f,e → e"],"0:292":["Viewport_SetFov","a"],"0:398":["Save_Op2d8","i"],"0:138":["Game_SetPlayer","-"],"1:26":["Math_ISign","i → i"],"1:171":["Strat_GetAlpha","→ f"],"0:438":["Text_Op_ab80","-"],"0:362":["Effect_SetRangeC0","e,f,f,f"],"0:493":["Render_SetMode1140","i"],"1:110":["Collision_RayTest","v3,v3 → i"],"1:168":["Effect_CreateFromPtr","p → e"],"0:49":["Strat_MoveBackXZ","f"],"0:466":["Save_Op2a8","i"],"1:233":["Volume_ClosestPoint","→ v3"],"0:81":["Path_Advance","i"],"0:370":["Nop_141f70","-"],"1:25":["Math_FSign","f → f"],"0:99":["Anim_PlayBlend3","i"],"0:297":["Collision_SetRadius","f"],"1:271":["Text_IsDone","→ b"],"0:385":["Model_SetMaterialAlpha","s,i,f"],"0:94":["Anim_PlayBlend2Once","i"],"0:64":["Strat_SubY","f"],"0:257":["Effect_SetHeadPos","e,v3"],"0:263":["Strat_SetShadowModel","p,b"],"1:28":["Math_Dist3D","v3,v3 → f"],"1:65":["Math_Sqrt","f → f"],"1:89":["AnimBlend_GetA","i → f"],"1:223":["Collision_RayFromSelf","v3 → i"],"1:318":["Text_GetY","→ f"],"1:320":["Text_GetSizeY","→ f"],"1:4":["Math_IBool","i → b"],"1:23":["Math_FClampAbs","f,f → f"],"0:429":["Effect_SetTarget","e,i,b"],"1:214":["Text_Get90","→ i"],"0:153":["Strat_CopyTransformFrom","h"],"0:521":["Save_ProtectMyVar","-"],"1:130":["Strat_PitchToPoint","v3 → a"],"0:418":["Effect_SetVecD","e,v3"],"0:419":["Effect_SetVecE","e,v3"],"0:448":["Effect_SetVecC1","e,v3,i"],"0:274":["Hud_DrawTextLeft","p"],"1:73":["Path_DistToNodeAlt","→ f"],"1:164":["Hud_TextWidth","p → f"],"0:84":["Path_First","-"],"0:426":["Effect_Op5d0","e,i"],"1:227":["Text_IsIdle","→ b"],"0:157":["Strat_?WaitPlayer2","-"],"0:347":["Effect_SetE4E8","e,i"],"0:48":["Strat_MoveBackXZ","f"],"0:234":["Effect_SetUV","e,f,f,f,f"],"0:345":["Effect_SetVec20","e,v3"],"0:350":["Effect_SetVecF0","e,v3"],"0:483":["Text_SetMode","i"],"0:477":["Wad_Op_dc80","i"],"1:119":["Strat_FindNextByName","h,s → h"],"0:78":["Strat_TurnToPointX","v3,a"],"0:89":["Path_TurnToNode","a"],"0:509":["Render_Op2c8","i,i"],"1:317":["Text_GetX","→ f"],"1:319":["Text_GetSize","→ f"],"1:321":["Text_GetMode","→ i"],"0:63":["Strat_SubY","f"],"0:400":["Save_Reset","-"],"0:522":["Save_ProtectMyFlag","-"],"1:136":["Viewport_Get104","→ i"],"1:161":["Path_PlayerInNodeRect","→ b"],"1:242":["Save_GenerateFlag","→ i"],"0:117":["Anim_SetFrame","i,f"],"0:165":["Effect_SetRotation","e,a"],"0:216":["Camera_Op488","e,v3"],"0:337":["Effect_SetPos4","e,v3"],"0:382":["Effect_Set68","e,i"],"0:407":["Strat_SetLit","-"],"1:194":["Math_NormalizeXZ","v3 → v3"],"0:11":["Debug_PrintBool","b"],"0:122":["Save_RestoreBackup","-"],"0:346":["Effect_ToggleFlags","e,i"],"0:476":["Wad_Op_daf0","i"],"0:12":["Debug_PrintVec","v3"],"0:238":["Nop_141f60","-"],"0:413":["Text_Set5c","i"],"1:121":["Strat_FindNextByNameInRadius","h,s,f → h"],"0:171":["Strat_TurnYTo","a,a"],"0:331":["Effect_StepN","e,i"],"1:186":["Save_GetName30","→ s"],"0:354":["Effect_SetVec80","e,v3"],"1:149":["Path_StratInNodeBox","h → b"],"0:76":["Strat_TurnToPoint","v3,a"],"1:153":["Path_StratNodeSide","h → i"],"1:70":["Path_Dist3DToNode","f"],"1:108":["Effect_CreateTrail","v3,i → e"],"0:172":["Camera_Op298","-"],"0:348":["Effect_SetE8","e,i"],"0:358":["Effect_SetRot110","e,a,a,a"],"0:360":["Effect_SetRot11c","e,a,a,a"],"1:244":["Wad_IsLoaded","i → b"],"0:154":["Strat_?WaitCamera","-"],"0:494":["Render_SetMode1140b","i"],"1:71":["Path_DistSq3DToNode","f"],"1:264":["Render_Get1158","→ i"],"0:356":["Effect_SetVec90","e,v3"],"0:505":["Effect_Destroy5","e"],"0:508":["Effect_Op650","e"],"1:182":["Math_IInRange","i,i,i → b"],"1:263":["Effect_Create3b00","i,i → e"],"0:159":["StratMgr_Op078","h"],"0:380":["Effect_Set164","e,i"],"0:39":["Strat_QuatRotateAxis","v3,a"],"0:317":["Hud_DrawString","s"],"1:230":["Volume_SegmentTest","v3 → b"],"0:340":["Effect_Set44","e,i"],"0:341":["Effect_Set48","e,i"],"0:116":["AnimBlend_SetB","i,f"],"1:38":["Strat_DistSq3DToPoint","v3 → f"],"1:267":["Anim_IsFinished","i → b"],"0:270":["Bone_Rotate","i,a"],"0:299":["Fog_SetColor","i"],"0:302":["Fog_SetRange","f,f,f"],"0:365":["Effect_SetColorA0","e,i,i,i,i"],"0:3":["Strat_Spawn3","i,v..."],"0:229":["Effect_Op6c8","e,i"],"1:135":["Math_FBool","f → b"],"0:275":["Hud_DrawInt","i"],"0:491":["Render_Op690","-"],"0:492":["Render_Op6e0","-"],"0:588":["Audio_SetBusParam","i,i,f"],"1:252":["Memcard_GetStatus","→ i"],"0:330":["Effect_Step","e"],"0:583":["Nop_15a9c0","-"],"0:190":["Camera_SetTarget","v3"],"1:16":["Rand_IntExcept","i,i → i"],"0:109":["Anim_Stop2","i"],"0:110":["Anim_StopAll2","-"],"0:114":["Anim_SetNode18","i,f"],"0:366":["Effect_SetColorB0","e,i,i,i,i"],"0:367":["Effect_Link","e,e,i,i"],"0:401":["Save_Reset2","-"],"1:144":["Strat_FindByNameInRadiusAlive","s,f → h"],"0:338":["Effect_SetVec4c","e,v3"],"1:169":["Effect_Get18","e → i"],"0:152":["Strat_SnapToBonePos","-"],"0:158":["StratMgr_Op0d8","h"],"0:364":["Effect_SetRangeD0","e,f,f,f"],"0:373":["Effect_Set154ms","e,i"],"0:127":["Strat_SetFlags11","-"],"0:192":["Camera_MoveTarget","v3"],"1:225":["Volume_DistToPoint","v3,f → f"],"1:253":["Memcard_GetValue","→ i"],"1:254":["Render_Get114c","→ i"],"0:218":["Camera_BlendFull","e,v3,v3"],"0:392":["Hud_DrawIntCentered","i"],"0:495":["Render_Op9c8","-"],"0:565":["Render_Op7b8","-"],"0:575":["Text_SetColor2","i,i"],"1:8":["Math_CosI","i → f"],"1:212":["Viewport_Project","v3 → v3"],"0:155":["Strat_?WaitCamera2","-"],"0:420":["Hud_DrawTextRight","p"],"1:193":["Math_Normalize2To3","f,f → v3"],"0:73":["Strat_TurnToPlayer","a"],"0:399":["Save_Op2d8b","i,i"],"1:90":["AnimBlend_GetB","i → f"],"1:152":["Strat_CanSee","h → i"],"1:216":["Hud_StringWidth","s → f"],"1:221":["Effect_CreateTrailEx","v3,i,i → e"],"1:33":["Math_AngleBetween2D","f,f,f,f → a"],"1:87":["Anim_GetLength","i → f"],"0:95":["Anim_PlayBlend3Once","i"],"0:137":["Game_SetCameraStrat","-"],"1:9":["Math_Acos","f → a"],"1:222":["Collision_RayFromSelf","v3 → i"],"0:135":["Strat_OrFlags","i"],"0:286":["Strat_BroadcastNameArg","s,i,i"],"0:478":["Light_Set","i,i,i,i,v3"],"0:439":["Text_SetAlpha","f"],"1:34":["Strat_Dist3DToPoint","v3 → f"],"1:140":["Strat_FindNearestByNameRAlive","s,f → h"],"1:160":["Path_Op130","i,i → i"],"0:301":["Fog_SetParams","f,f"],"0:303":["Render_SetVec","v3"],"0:326":["Wad_StreamNumbered","i,i"],"0:352":["Effect_Unk14b3e0","?,?,?,?"],"0:415":["Text_Unk144de0","-"],"1:10":["Native_Unk14bfc8","? → ?"],"1:37":["Strat_DistSq3DToPoint","v3 → f"],"1:145":["Strat_FindNextByNameInRadiusAlive","h,s,f → h"],"0:323":["Camera_Unk142c70","?"],"0:336":["Effect_SetPos4","e,v3"],"0:519":["Save_Unk13dc18","?"],"1:241":["Native_Unk13d780","?"],"0:77":["Strat_TurnToPointY","v3,a"],"0:223":["Camera_Unk14de20","?,?,?"],"0:421":["Hud_Unk1437d8","?"],"1:141":["Strat_Unk1414a8","?,?,? → ?"],"0:167":["Collision_SetSphere","v3"],"0:173":["Path_Unk13f788","-"],"0:269":["Anim_Unk149178","?,?"],"0:203":["Camera_Unk14e2e8","?"],"0:204":["Camera_Unk14e328","?"],"1:105":["Effect_Unk14a5b8","? → ?"],"1:196":["Native_Unk14cd38","?,?,? → ?"],"0:136":["Math_Unk140270","?"],"0:353":["Effect_SetVec80","e,v3"],"0:484":["Native_Unk14bbc0","-"],"0:563":["Render_Unk1478e0","-"],"1:91":["Native_Unk149428","?,?,? → ?"],"1:159":["Path_Unk13f490","?,? → ?"],"1:245":["Effect_Unk14a120","?,?,?,? → ?"],"0:38":["Strat_QuatRotateAxis","v3,a"],"0:202":["Camera_Unk14e4d8","?"],"0:369":["Effect_Unk14b898","?,?,?,?"],"0:488":["Native_Unk1452c0","-"],"0:489":["Native_Unk1452a8","-"],"0:589":["Native_Unk14bb08","?,?"],"1:18":["Math_Unk14c1a8","? → ?"],"1:127":["Strat_AngleToPoint","v3 → a"],"1:129":["Strat_PitchToPoint","v3 → a"],"1:180":["Math_Unk14d220","?,?,?,?,?,?,? → ?"],"1:248":["Native_Unk14bb28","?"],"0:75":["Strat_TurnToPointX","v3,a"],"0:106":["Native_Unk147d60","-"],"0:107":["Native_Unk147d88","-"],"0:120":["Strat_SetVec2b0","v3"],"0:205":["Camera_Unk14e368","?"],"0:206":["Camera_Unk14e3a8","?"],"0:225":["Camera_Unk14de78","?,?,?,?,?,?"],"0:240":["Effect_Unk1494c8","?,?,?,?"],"0:264":["Native_Unk143050","?"],"0:287":["Native_Unk143c48","-"],"0:355":["Effect_SetVec90","e,v3"],"0:379":["Effect_Unk14b0b8","?,?,?"],"0:389":["Native_Unk146fe0","?,?"],"0:417":["Strat_Unk1452d0","?"],"0:482":["Native_Unk1444f8","?"],"1:81":["Math_Unk141928","?,? → ?"],"1:138":["Native_Unk1413c0","? → ?"],"1:139":["Strat_Unk141400","?,? → ?"],"1:142":["Native_Unk141510","? → ?"],"1:234":["Volume_Unk13fc88","?,?,? → ?"],"1:306":["Native_Unk145960","?"],"1:316":["Effect_Unk14a1f8","?,?,?,? → ?"],"0:19":["Native_Unk13d178","?"],"0:126":["Native_Unk13dee0","-"],"0:174":["Native_Unk13d3f0","-"],"0:221":["Camera_BlendFull","e,v3,v3"],"0:228":["Camera_Unk14de78","?,?,?,?,?,?"],"0:242":["Effect_Unk149530","?,?,?,?"],"0:250":["Effect_SetVecA","e,v3"],"0:251":["Effect_SetVecB","e,v3"],"0:291":["Native_Unk144418","?,?"],"0:308":["Native_Unk144550","?"],"0:324":["Native_Unk13d338","?"],"0:334":["Effect_Unk14aba0","?,?,?,?,?,?,?"],"0:404":["Native_Unk140310","?,?,?,?"],"0:520":["Save_Unk13dc50","?"],"0:540":["Text_Unk145780","-"],"0:541":["Text_Unk1457b0","-"],"1:49":["Math_Unk14ce50","?,? → ?"],"1:88":["Anim_Unk148308","? → ?"],"0:40":["Native_Unk142548","-"],"0:100":["Native_Unk147c70","-"],"0:227":["Camera_BlendToPoint0","v3"],"0:243":["Effect_Unk149530","?,?,?,?"],"0:246":["Effect_Unk149648","?,?,?,?"],"0:268":["Anim_Unk149110","?,?,?,?"],"0:271":["Anim_Unk1492a8","?,?"],"0:339":["Effect_Unk14ad28","?,?"],"0:375":["Effect_Unk14b058","?,?,?,?,?"],"0:451":["Text_Unk144ba8","?,?"],"0:452":["Text_Unk144ca0","?,?,?"],"0:453":["Text_Unk144be8","?,?"],"0:454":["Text_Unk144c18","?,?,?"],"0:456":["Effect_Unk14b1d8","?,?,?,?"],"0:481":["Native_Unk1444a0","?"],"0:485":["Native_Unk14bc28","-"],"0:486":["Native_Unk14bc60","-"],"0:514":["Sound_Unk14e8b0","?,?,?"],"0:523":["Native_Unk145678","?"],"1:106":["Effect_Unk14a610","? → ?"],"1:199":["Native_Unk14ce70","?,?,?,? → ?"],"1:201":["Native_Unk14cf68","?,?,? → ?"],"1:219":["Volume_ContainsPoint","v3 → b"],"1:220":["Effect_CreateTrailEx","v3,i,i → e"],"1:251":["Wad_Unk142f88","? → ?"],"0:36":["Native_Unk142270","?,?,?,?"],"0:88":["Path_Unk13eed0","?"],"0:212":["Camera_Unk14e418","?"],"0:241":["Effect_Unk1494c8","?,?,?,?"],"0:249":["Effect_Unk149478","?"],"0:266":["Native_Unk142868","?,?,?,?,?,?"],"0:349":["Effect_SetVecF0","e,v3"],"0:372":["Effect_Unk14af48","?,?"],"0:405":["Native_Unk140358","?,?"],"0:411":["Text_Unk1449d0","?,?"],"0:414":["Text_Unk144d20","?,?,?,?"],"0:416":["Native_Unk13f1b0","?,?"],"0:450":["Text_Unk144af8","?"],"0:458":["Effect_Unk14b2c8","?,?"],"0:479":["Text_Unk144b30","?"],"0:501":["Hud_Unk1435d0","?"],"0:590":["Text_Unk144d98","?,?,?,?"],"1:3":["Math_Unk14bd38","? → ?"],"1:11":["Native_Unk14c018","? → ?"],"1:31":["Math_Unk14c9b0","?,?,?,?,?,? → ?"],"1:75":["Path_Unk14c4a0","?"],"1:98":["Effect_Unk149830","?,? → ?"],"1:99":["Effect_Unk149878","?,? → ?"],"1:100":["Effect_Unk1498c0","?,? → ?"],"1:204":["Math_Unk14d5e0","?,?,?,?,?,?,? → ?"],"1:240":["Wad_Unk142fc0","? → ?"],"1:246":["Effect_Unk14a0a0","?,?,?,? → ?"],"0:0":["nat0_000","?"],"0:13":["nat0_013","?"],"0:14":["nat0_014","?"],"0:15":["nat0_015","?"],"0:18":["nat0_018","?"],"0:20":["nat0_020","?"],"0:21":["nat0_021","?"],"0:22":["nat0_022","?"],"0:24":["nat0_024","?"],"0:25":["nat0_025","?"],"0:26":["nat0_026","?"],"0:31":["nat0_031","?"],"0:33":["nat0_033","?"],"0:34":["nat0_034","?"],"0:35":["nat0_035","?"],"0:37":["Native_Unk142270","?,?,?,?"],"0:54":["Strat_StrafeLeftXZ","f"],"0:71":["nat0_071","?"],"0:72":["nat0_072","?"],"0:83":["nat0_083","?"],"0:96":["nat0_096","?"],"0:101":["nat0_101","?"],"0:102":["nat0_102","?"],"0:103":["nat0_103","?"],"0:104":["nat0_104","?"],"0:105":["nat0_105","?"],"0:108":["nat0_108","?"],"0:123":["nat0_123","?"],"0:124":["nat0_124","?"],"0:125":["nat0_125","?"],"0:129":["nat0_129","?"],"0:130":["nat0_130","?"],"0:131":["nat0_131","?"],"0:132":["nat0_132","?"],"0:133":["nat0_133","?"],"0:134":["nat0_134","?"],"0:139":["nat0_139","?"],"0:140":["nat0_140","?"],"0:145":["nat0_145","?"],"0:146":["nat0_146","?"],"0:188":["nat0_188","?"],"0:194":["Camera_SetOffset","v3"],"0:208":["Camera_SetPos","v3"],"0:210":["Camera_MovePos","v3"],"0:214":["nat0_214","?"],"0:226":["Camera_Unk14de20","?,?,?"],"0:244":["nat0_244","?"],"0:245":["Effect_Unk149648","?,?,?,?"],"0:247":["nat0_247","?"],"0:248":["nat0_248","?"],"0:254":["nat0_254","?"],"0:255":["nat0_255","?"],"0:260":["nat0_260","?"],"0:261":["nat0_261","?"],"0:267":["Native_Unk142868","?,?,?,?,?,?"],"0:272":["Anim_Unk149110","?,?,?,?"],"0:276":["nat0_276","?"],"0:288":["nat0_288","?"],"0:290":["nat0_290","?"],"0:293":["nat0_293","?"],"0:294":["nat0_294","?"],"0:295":["nat0_295","?"],"0:296":["nat0_296","?"],"0:304":["nat0_304","?"],"0:305":["nat0_305","?"],"0:306":["nat0_306","?"],"0:309":["nat0_309","?"],"0:310":["nat0_310","?"],"0:311":["Path_Unk13f788","-"],"0:313":["nat0_313","?"],"0:319":["nat0_319","?"],"0:328":["nat0_328","?"],"0:329":["nat0_329","?"],"0:332":["nat0_332","?"],"0:333":["nat0_333","?"],"0:335":["Effect_Unk14aba0","?,?,?,?,?,?,?"],"0:342":["nat0_342","?"],"0:343":["nat0_343","?"],"0:344":["Effect_SetVec20","e,v3"],"0:351":["Effect_Unk14b3e0","?,?,?,?"],"0:357":["Effect_SetRot110","e,a,a,a"],"0:359":["Effect_SetRot11c","e,a,a,a"],"0:361":["Effect_SetRangeC0","e,f,f,f"],"0:363":["Effect_SetRangeD0","e,f,f,f"],"0:368":["nat0_368","?"],"0:371":["Nop_141f70","-"],"0:374":["Effect_Unk14b058","?,?,?,?,?"],"0:378":["nat0_378","?"],"0:381":["nat0_381","?"],"0:384":["nat0_384","?"],"0:387":["nat0_387","?"],"0:390":["nat0_390","?"],"0:393":["nat0_393","?"],"0:395":["Hud_DrawIntCentered","i"],"0:396":["nat0_396","?"],"0:402":["nat0_402","?"],"0:403":["Native_Unk140310","?,?,?,?"],"0:406":["nat0_406","?"],"0:412":["nat0_412","?"],"0:422":["nat0_422","?"],"0:427":["nat0_427","?"],"0:428":["nat0_428","?"],"0:430":["nat0_430","?"],"0:431":["nat0_431","?"],"0:432":["nat0_432","?"],"0:433":["nat0_433","?"],"0:434":["nat0_434","?"],"0:435":["nat0_435","?"],"0:436":["nat0_436","?"],"0:437":["nat0_437","?"],"0:440":["nat0_440","?"],"0:441":["nat0_441","?"],"0:446":["Effect_SetVecC0","e,v3,i"],"0:449":["Effect_SetVecC1","e,v3,i"],"0:455":["nat0_455","?"],"0:457":["Effect_Unk14b1d8","?,?,?,?"],"0:459":["Effect_ToggleFlags","e,i"],"0:460":["nat0_460","?"],"0:461":["nat0_461","?"],"0:462":["nat0_462","?"],"0:463":["nat0_463","?"],"0:464":["nat0_464","?"],"0:465":["nat0_465","?"],"0:467":["nat0_467","?"],"0:468":["nat0_468","?"],"0:469":["nat0_469","?"],"0:473":["Strat_SetScale3","v3"],"0:475":["nat0_475","?"],"0:480":["nat0_480","?"],"0:487":["nat0_487","?"],"0:496":["nat0_496","?"],"0:499":["nat0_499","?"],"0:500":["Hud_Unk1435d0","?"],"0:502":["nat0_502","?"],"0:506":["Effect_SetVecD","e,v3"],"0:507":["Effect_SetVecE","e,v3"],"0:510":["nat0_510","?"],"0:511":["nat0_511","?"],"0:515":["nat0_515","?"],"0:516":["nat0_516","?"],"0:517":["nat0_517","?"],"0:524":["nat0_524","?"],"0:525":["nat0_525","?"],"0:526":["nat0_526","?"],"0:527":["nat0_527","?"],"0:528":["nat0_528","?"],"0:529":["nat0_529","?"],"0:530":["nat0_530","?"],"0:531":["nat0_531","?"],"0:532":["nat0_532","?"],"0:533":["nat0_533","?"],"0:534":["nat0_534","?"],"0:535":["nat0_535","?"],"0:536":["nat0_536","?"],"0:537":["nat0_537","?"],"0:538":["nat0_538","?"],"0:539":["nat0_539","?"],"0:542":["nat0_542","?"],"0:543":["nat0_543","?"],"0:544":["nat0_544","?"],"0:545":["nat0_545","?"],"0:546":["nat0_546","?"],"0:547":["nat0_547","?"],"0:548":["nat0_548","?"],"0:549":["nat0_549","?"],"0:550":["nat0_550","?"],"0:551":["nat0_551","?"],"0:552":["nat0_552","?"],"0:553":["nat0_553","?"],"0:554":["nat0_554","?"],"0:555":["nat0_555","?"],"0:556":["nat0_556","?"],"0:557":["nat0_557","?"],"0:558":["nat0_558","?"],"0:559":["nat0_559","?"],"0:560":["nat0_560","?"],"0:561":["nat0_561","?"],"0:562":["nat0_562","?"],"0:564":["nat0_564","?"],"0:566":["nat0_566","?"],"0:567":["nat0_567","?"],"0:568":["nat0_568","?"],"0:569":["nat0_569","?"],"0:570":["nat0_570","?"],"0:571":["nat0_571","?"],"0:572":["nat0_572","?"],"0:573":["nat0_573","?"],"0:574":["nat0_574","?"],"0:576":["nat0_576","?"],"0:577":["nat0_577","?"],"0:578":["nat0_578","?"],"0:579":["nat0_579","?"],"0:580":["nat0_580","?"],"0:582":["nat0_582","?"],"0:584":["nat0_584","?"],"0:585":["nat0_585","?"],"0:586":["nat0_586","?"],"0:587":["nat0_587","?"],"0:591":["nat0_591","?"],"0:592":["nat0_592","?"],"0:593":["nat0_593","?"],"1:0":["nat1_000","?"],"1:24":["nat1_024","?"],"1:27":["Math_Dist3D","v3,v3 → f"],"1:30":["Math_Unk14c9b0","?,?,?,?,?,? → ?"],"1:32":["nat1_032","?"],"1:44":["Math_VecLen3","v3 → f"],"1:47":["nat1_047","?"],"1:48":["nat1_048","?"],"1:59":["nat1_059","?"],"1:60":["Path_Unk13f490","?,? → ?"],"1:66":["Path_Op130","i,i → i"],"1:67":["Path_PlayerInNodeRect","→ b"],"1:68":["nat1_068","?"],"1:69":["nat1_069","?"],"1:76":["nat1_076","?"],"1:77":["nat1_077","?"],"1:79":["Math_Unk141928","?,? → ?"],"1:80":["Math_Unk141928","?,? → ?"],"1:82":["Math_Unk141928","?,? → ?"],"1:83":["Math_Unk141928","?,? → ?"],"1:92":["nat1_092","?"],"1:93":["nat1_093","?"],"1:94":["nat1_094","?"],"1:95":["nat1_095","?"],"1:96":["nat1_096","?"],"1:97":["nat1_097","?"],"1:103":["nat1_103","?"],"1:107":["nat1_107","?"],"1:111":["nat1_111","?"],"1:112":["nat1_112","?"],"1:122":["nat1_122","?"],"1:123":["nat1_123","?"],"1:126":["nat1_126","?"],"1:137":["nat1_137","?"],"1:143":["nat1_143","?"],"1:147":["nat1_147","?"],"1:148":["nat1_148","?"],"1:150":["nat1_150","?"],"1:151":["nat1_151","?"],"1:154":["nat1_154","?"],"1:155":["nat1_155","?"],"1:156":["nat1_156","?"],"1:157":["nat1_157","?"],"1:162":["nat1_162","?"],"1:163":["nat1_163","?"],"1:170":["nat1_170","?"],"1:172":["nat1_172","?"],"1:173":["nat1_173","?"],"1:174":["nat1_174","?"],"1:175":["nat1_175","?"],"1:176":["nat1_176","?"],"1:177":["nat1_177","?"],"1:178":["nat1_178","?"],"1:179":["nat1_179","?"],"1:181":["Math_Unk14d220","?,?,?,?,?,?,? → ?"],"1:187":["nat1_187","?"],"1:188":["nat1_188","?"],"1:189":["nat1_189","?"],"1:191":["Math_Normalize3","v3 → v3"],"1:195":["Native_Unk14cd38","?,?,? → ?"],"1:197":["nat1_197","?"],"1:198":["nat1_198","?"],"1:200":["Native_Unk14ce70","?,?,?,? → ?"],"1:202":["nat1_202","?"],"1:203":["nat1_203","?"],"1:205":["Math_Unk14d5e0","?,?,?,?,?,?,? → ?"],"1:206":["Math_Unk14d5e0","?,?,?,?,?,?,? → ?"],"1:207":["Math_Unk14d5e0","?,?,?,?,?,?,? → ?"],"1:208":["nat1_208","?"],"1:209":["nat1_209","?"],"1:210":["nat1_210","?"],"1:211":["nat1_211","?"],"1:213":["Viewport_Project","v3 → v3"],"1:226":["Volume_DistToPoint","v3,f → f"],"1:228":["nat1_228","?"],"1:229":["nat1_229","?"],"1:231":["Volume_SegmentTest","v3 → b"],"1:232":["nat1_232","?"],"1:235":["Volume_Unk13fc88","?,?,? → ?"],"1:236":["nat1_236","?"],"1:237":["nat1_237","?"],"1:239":["nat1_239","?"],"1:255":["nat1_255","?"],"1:256":["nat1_256","?"],"1:257":["nat1_257","?"],"1:258":["nat1_258","?"],"1:259":["nat1_259","?"],"1:260":["nat1_260","?"],"1:261":["nat1_261","?"],"1:262":["nat1_262","?"],"1:268":["nat1_268","?"],"1:269":["nat1_269","?"],"1:270":["nat1_270","?"],"1:272":["nat1_272","?"],"1:273":["nat1_273","?"],"1:274":["nat1_274","?"],"1:275":["nat1_275","?"],"1:276":["nat1_276","?"],"1:277":["nat1_277","?"],"1:278":["nat1_278","?"],"1:279":["nat1_279","?"],"1:280":["nat1_280","?"],"1:281":["nat1_281","?"],"1:282":["nat1_282","?"],"1:283":["nat1_283","?"],"1:284":["nat1_284","?"],"1:285":["nat1_285","?"],"1:286":["nat1_286","?"],"1:287":["nat1_287","?"],"1:288":["nat1_288","?"],"1:289":["nat1_289","?"],"1:290":["nat1_290","?"],"1:291":["nat1_291","?"],"1:292":["nat1_292","?"],"1:293":["nat1_293","?"],"1:294":["nat1_294","?"],"1:295":["nat1_295","?"],"1:296":["nat1_296","?"],"1:297":["nat1_297","?"],"1:298":["nat1_298","?"],"1:300":["nat1_300","?"],"1:301":["nat1_301","?"],"1:302":["nat1_302","?"],"1:303":["nat1_303","?"],"1:304":["nat1_304","?"],"1:305":["nat1_305","?"],"1:307":["nat1_307","?"],"1:308":["nat1_308","?"],"1:309":["nat1_309","?"],"1:310":["nat1_310","?"],"1:311":["nat1_311","?"],"1:312":["nat1_312","?"],"1:313":["nat1_313","?"],"1:314":["nat1_314","?"],"1:315":["nat1_315","?"],"1:323":["nat1_323","?"],"1:324":["nat1_324","?"]};
const SI_PROP={8:'Pos',9:'PosX',10:'PosY',11:'PosZ',12:'Rot',13:'RotX',14:'RotY',15:'RotZ',17:'RotYSigned',31:'Scale',36:'Flags',38:'CurAnim',44:'TypeMask',46:'Unk294',47:'Unk298',51:'DeltaTime',52:'PathNode',54:'NodeNext',55:'NodePrev',58:'NodePos',71:'GroundHeight',72:'OnGround',75:'GroundMaterial',90:'WallHit',133:'GameFlags',140:'Collider',141:'LastSpawned',142:'Parent',143:'Strat248',144:'Player',145:'Camera',146:'Self',147:'EventArg0',148:'EventSender',171:'EventArg1',173:'GameFlags',174:'CollisionMask'};
for(let k=0;k<8;k++)SI_PROP[k]='NodeParam'+k;
const siProp=i=>SI_PROP[i]!==undefined?SI_PROP[i]:'prop'+i;
const SI_ARGN={Model_SetMaterialAlpha:['material name','material layer','surface opacity'],Strat_SetAlpha:['object opacity'],Save_SetFlag:['flag','on'],Save_GetFlag:['flag'],Save_SetVar:['var','value'],Save_AddVar:['var','delta'],Save_GetVar:['var'],Strat_SendEvent:['target','msg'],Strat_SendEventArg:['target','msg','arg'],Strat_SendEventArg2:['target','msg','arg','arg2'],Strat_Spawn:['class'],Strat_BroadcastMask:['mask','msg','arg'],Strat_BroadcastMask0:['mask','msg'],Strat_BroadcastName:['class','msg'],Wad_Stream:['wad','name'],Wad_Start:['wad'],Wad_Stop:['wad'],Wad_Remove:['wad'],Wad_StreamStrats:['wad','n'],Wad_StreamNumbered:['area','n'],Sound_Play:['sound'],Sound_PlayVol:['sound','vol'],Sound_Stop:['sound'],Text_Show:['text'],Volume_ContainsStrat:['strat'],Strat_IsClass:['strat','class'],Strat_FindByName:['class'],Strat_EnableEvent:['slot'],Camera_SetMode:['mode'],Camera_BlendTo:['camera'],Camera_SetFade:['r','g','b','a'],Anim_Play:['anim'],Anim_Loop:['anim'],Strat_SetScale:['scale']};
const swa=(n,a)=>a.some(p=>n.startsWith(p));
const SI_SKIP=['Debug_','Math_','Rand_','Nop','Mem_','Color_','String_'];
const SI_L0=['Wad_','Strat_Spawn','Strat_SendEvent','Strat_Broadcast','Strat_Die','Save_Set','Save_Add','Save_StoreSlot','Save_LoadSlot','Save_Backup','Save_Restore','Save_Reset','Camera_BlendTo','Camera_SetMode','Camera_Create','Camera_Release','Text_Show','Text_Open','Text_Close','Sound_Play','Sound_Stop','Effect_Create','Game_','Strat_Enable','Strat_Find','Anim_Play','Anim_Loop','Strat_Teleport','Strat_Clear','Strat_Set','Screen_','Fog_','Pad_','Memcard_','Render_','StratMgr_'];
const SI_L1=['Save_Get','Save_Generate','Volume_','Path_StratIn','Path_PlayerIn','Strat_IsClass','Strat_HandleToPtr','Strat_Dist','Wad_Is','Anim_Is','Text_Is','Collision_','Path_Dist','Strat_HasEventHandler'];
const SI_L2=['Strat_SetFlag','Strat_Set2ac','Strat_SetScale','Strat_SetModel','Strat_SetColor','Strat_SetAlpha','Strat_Set'];
function siLevel(n){if(swa(n,SI_SKIP))return null;if(swa(n,SI_L2)&&!swa(n,['Strat_SetPos','Strat_Teleport']))return 2;if(swa(n,SI_L0))return 0;if(swa(n,SI_L1))return 1;return 2}
function siParseArgs(s){s=(s||'').replace(/\(.*?\)/g,'').trim();let l=s,r='';const k=s.indexOf('\u2192');if(k>=0){l=s.slice(0,k);r=s.slice(k+1)}
 const toks=x=>x.split(',').map(t=>t.trim()).filter(t=>t&&t!=='-'),ins=toks(l),outs=toks(r),cnt=t=>t==='v3'?3:1;
 return[ins,outs,ins.reduce((a,t)=>a+cnt(t),0),outs.reduce((a,t)=>a+cnt(t),0)]}
// ---- values: null | ['i',n] | ['f',x] | ['s',str] | ['c',cls] | ['p',off] | ['y',k] init reg | ['x',text]
const siFB=(()=>{const d=new DataView(new ArrayBuffer(4));return v=>{d.setUint32(0,v>>>0,true);return d.getFloat32(0,true)}})();
function siFnum(x){if(x!==x)return'nan';if(!isFinite(x))return x>0?'inf':'-inf';let s=x.toFixed(3);if(s.includes('.'))s=s.replace(/0+$/,'').replace(/\.$/,'');return(s==='-0'||s==='')?'0':s}
const siMod=(a,m)=>((a%m)+m)%m;
function vs(v,typ){if(v==null)return'?';const k=v[0],x=v[1];
 if(k==='y')return'@'+x;if(k==='s')return'"'+x+'"';if(k==='c')return x;if(k==='p')return x<0x10000?'A+0x'+x.toString(16):'<data>';if(k==='x')return x;
 if(k==='f')return typ!=='a'?siFnum(x)+'f':siFnum(x/4096*360)+'\u00b0';
 if(k==='i'){if(typ==='f'&&(x>>>0)>=0x10000){const f=siFB(x);if(f===f&&Math.abs(f)>1e-5&&Math.abs(f)<1e8)return siFnum(f)+'f'}
  if(typ==='a')return siFnum((siMod(x+2048,4096)-2048)/4096*360)+'\u00b0';if(typ==='b')return x?'true':'false';
  if(x>0xFFFF0000)return String(x-4294967296);if(Math.abs(x)<0x1000000)return String(x);return'0x'+(x>>>0).toString(16)}
 return'?'}
const SI_SYM={add:'+',sub:'-',mul:'*',div:'/',fadd:'+',fsub:'-',fmul:'*',fdiv:'/',and:'&',or:'|',xor:'^',shl:'<<',shr:'>>',land:'&&',lor:'||',mod:'%'};
const SI_RMAP={rsub:'sub',rdiv:'div',rmod:'mod',frsub:'fsub',frdiv:'fdiv'};
function siFold(op,a,b){
 if(op[0]==='f'&&op!=='fcall2'){const asf=v=>v&&v[0]==='i'&&(v[1]>>>0)>=0x10000?['f',siFB(v[1])]:v;a=asf(a);b=asf(b)}
 const num=v=>v&&(v[0]==='i'||v[0]==='f')?v[1]:null;let x=num(a),y=num(b);
 if(SI_RMAP[op]){[a,b]=[b,a];[x,y]=[y,x];op=SI_RMAP[op]}
 if(x!==null&&y!==null){let r=null;
  switch(op){case'add':case'fadd':r=x+y;break;case'sub':case'fsub':r=x-y;break;case'mul':case'fmul':r=x*y;break;case'div':r=y?Math.trunc(x/y):null;break;case'fdiv':r=y?x/y:null;break}
  if(r!==null){const isF=op[0]==='f'||(op!=='div'&&((a&&a[0]==='f')||(b&&b[0]==='f')));return isF?['f',r]:['i',Math.trunc(r)]}}
 if(SI_SYM[op]&&(a!=null||b!=null))return['x','('+vs(a)+' '+SI_SYM[op]+' '+vs(b)+')'];return null}
const SI_CMP={eq:'==',ne:'!=',ge:'>=',le:'<=',gt:'>',lt:'<'},SI_NEG={eq:'ne',ne:'eq',ge:'lt',lt:'ge',le:'gt',gt:'le'};
const SI_WRITERS=new Set(['mov','fmov','getvar','lea','aload','alloca','inc','dec','finc','fdec','lnot','itof','ftoi','rshl','rshr','add','sub','mul','div','and','or','xor','lor','land','shl','shr','shr2','mod','fadd','fsub','fmul','fdiv','rsub','rdiv','rmod','frsub','frdiv','fcall2','rfcall2']);
const SI_CMPRE=/^f?s(eq|ne|ge|le|gt|lt)$/;

// ---- strat wad structure (docs/strats.md): header = target of fixup 0x8000010E
function siCstr(A,o){if(!(o>0&&o<A.length))return null;let e=o;while(e<A.length&&A[e])e++;if(e>=A.length)return null;let s='';for(let i=o;i<e;i++)s+=String.fromCharCode(A[i]);return s}
const siPrint=s=>{if(s==null||!s.length)return null;for(let i=0;i<s.length;i++){const c=s.charCodeAt(i);if(c<32||c>=127)return null}return s};
function siWad(A,B){const imp=fixups(B),h=(imp[0x8000010e]||[])[0];if(h==null||!A.length)return null;
 const d=new DataView(A.buffer,A.byteOffset,A.length),U=o=>d.getUint32(o,true),S=o=>d.getInt32(o,true),H=o=>d.getUint16(o,true);
 const w={A,d,U,S,H,rel:imp.rel,classes:[],instances:[],links:[],blocks:[]};
 const code=U(h+0x10),ncode=U(h+0x1c),cl=U(h+0x14),ncl=U(h+0x20),ins=U(h+0x28),lnk=U(h+0x2c),nins=H(h+0x30),nlnk=H(h+0x32);
 for(let i=0;i<ncl;i++){const o=cl+i*0x2c,ev0=U(o+0x24),ev1=U(o+0x28),events=[];for(let p=ev0;p<ev1&&p+8<=A.length;p+=8)events.push([U(p),U(p+4)]);
  w.classes.push({off:o,name:siCstr(A,U(o+4))||'?',entry:U(o+8),ninit:H(o+0x18),pool:U(o+0x20),events_start:ev0,events})}
 const by=new Map(w.classes.map((c,i)=>[c.off,i]));
 for(let i=0;i<nins;i++){const o=ins+i*0x3c;w.instances.push({off:o,cls:by.has(U(o+0x28))?by.get(U(o+0x28)):-1,init:U(o+0x2c)})}
 for(let i=0;i<nlnk;i++)w.links.push([H(lnk+4*i),H(lnk+4*i+2)]);
 for(let p=code,end=code+4*ncode;p<end;){const n=U(p+4);if(!n)break;w.blocks.push([p,n]);p+=4*n}
 return w}
function siRelTarget(wo,v){v=v|0;return wo+4+Math.trunc(v/4)*4}
function siDecode(w,off){const A=w.A,d=w.d,wd=w.d.getUint32(off,true),op=wd>>>24;const t=SI_OPS[op];if(!t)return null;
 const i={off,op,a:(wd>>>16)&255,b:(wd>>>8)&255,c:wd&255,mn:t[0],form:t[1],size:t[2],targets:[],ext:null};let size=t[2];
 if(i.form==='sws')size=4+2*i.b;else if(i.form==='swd'){const lo=d.getInt32(off+4,true),hi=d.getInt32(off+8,true);size=(hi-lo>=0&&hi-lo<4096)?4+Math.max(0,hi-lo+1):4}
 i.size=size;if(off+4*size<=A.length){i.ext=[];for(let k=1;k<size;k++)i.ext.push(d.getUint32(off+4*k,true))}return i}
function siTargets(w,i){const f=i.form,x=i.ext||[],U=w.U,S=w.S,off=i.off;
 if(f==='j16')i.targets=[off+4+4*((((U(off)&0xffff)<<16)>>16))];
 else if(f.startsWith('br_'))i.targets=[siRelTarget(off+4*(i.size-1),x[i.size-2])];
 else if(f==='call')i.targets=[siRelTarget(off+4,x[0])];
 else if(f==='sws'){const t=[siRelTarget(off+12,x[2])];for(let k=0;k<i.b;k++){const p=off+16+8*k;t.push(siRelTarget(p+4,U(p+4)))}i.targets=t}
 else if(f==='swd'){const t=[siRelTarget(off+12,U(off+12))];for(let k=0;k<i.size-4;k++)t.push(siRelTarget(off+16+4*k,U(off+16+4*k)));i.targets=t}}
function siDisasm(w){const ins=new Map();
 for(const[p,n]of w.blocks){let q=p+8;const end=p+4*n-8;
  while(q<end){const i=siDecode(w,q);if(!i){q+=4;continue}if(q+4*i.size>end||i.ext===null)break;siTargets(w,i);ins.set(i.off,i);q+=4*i.size}}
 return ins}

function siRender(L,level){const n=L.length,keep=L.map(x=>x.k===null&&x.l<=level),heads={},closes={};
 L.forEach((x,i)=>{if(x.k==='h')heads[x.b]=i;else if(x.k==='c')closes[x.b]=i});
 const cl=b=>closes[b]!==undefined?closes[b]:n;
 for(const b of Object.keys(heads).map(Number).sort((p,q)=>(cl(p)-heads[p])-(cl(q)-heads[q]))){const h=heads[b],c=cl(b);
  let any=false;for(let i=h+1;i<c;i++)if(keep[i]){any=true;break}if(any){keep[h]=true;if(c<n)keep[c]=true}}
 const out=[];let depth=0;
 L.forEach((x,i)=>{if(!keep[i])return;if(x.k==='c')depth=Math.max(0,depth-1);let t=x.t;
  if(x.k==='h'&&x.pair!=null&&!keep[heads[x.pair]])t=x.alt;out.push('  '.repeat(depth)+t);if(x.k==='h')depth++});
 return out.join('\n')}

class SiAn{
 constructor(w){this.w=w;this.modelRefs=[];this.modelClass=null;this.ins=siDisasm(w);this.cls=new Map(w.classes.map(c=>[c.off,c.name]));this.nc=new Map();this.base=0;this.subname=new Map()}
 native(i){const x=i.ext[0],t=x>>>28,ix=(x>>>16)&0xfff,key=t+':'+ix;let r=this.nc.get(key);if(!r){const e=SI_CAT[key];let nm,ins,outs,nin,nout;
  if(e){nm=e[0];[ins,outs,nin,nout]=siParseArgs(e[1]);if(['?',''].includes(e[1].trim())){ins=['?'];outs=[];nin=1;nout=0}}
  else{nm='nat'+t+'_'+ix.toString(16).padStart(3,'0');ins=[];outs=[];nin=1;nout=0}
  r=[nm,ins,outs,nin,nout];this.nc.set(key,r)}return r}
 reach(starts){const seen=new Set(),calls=new Set(),todo=[...starts];
  while(todo.length){let o=todo.pop();
   while(this.ins.has(o)&&!seen.has(o)){const i=this.ins.get(o);seen.add(o);
    if(i.mn==='call'){for(const t of i.targets)if(this.ins.has(t))calls.add(t)}else for(const t of i.targets)if(this.ins.has(t))todo.push(t);
    if(['ret','die','endevent','halt','jmp','switch','switch_sparse'].includes(i.mn))break;o+=4*i.size}}
  return[[...seen].sort((a,b)=>a-b),calls]}
 written(offs){const W=new Set();
  for(const o of offs){const i=this.ins.get(o),mn=i.mn;
   if(SI_WRITERS.has(mn)||SI_CMPRE.test(mn))W.add(i.a);
   else if(mn==='clr'){[i.a,i.b,i.c].slice(0,+i.form[3]).forEach(r=>W.add(r))}
   else if(mn==='li2'||mn==='li3'){W.add(i.a);W.add(i.b);if(mn==='li3')W.add(i.c)}
   else if(mn==='copy'){for(let k=0;k<i.c;k++)W.add(i.a+k)}
   else if(mn==='native'||mn==='native_y'){const[nm,ins,outs,nin,nout]=this.native(i);if(nm.startsWith('Debug_')||nm.startsWith('Nop'))continue;
    const base=i.form==='nat_a'?i.a:i.b,n=Math.max(nout,(outs.length||(ins.length===1&&ins[0]==='?'))?1:0);for(let k=0;k<n;k++)W.add(base+k)}}
  return W}
 run(offs,ninit,W,scope='entry'){const w=this.w,A=w.A,U=w.U,self=this,offset=new Set(offs);
  const targets=new Set(),back=new Set();
  for(const o of offs){const i=this.ins.get(o);for(const t of i.targets)if(offset.has(t))targets.add(t);
   if((['jmp','jnz','jz'].includes(i.mn)||i.form.startsWith('br_'))&&i.targets.length&&i.targets[0]<=o&&offset.has(i.targets[0]))back.add(i.targets[0])}
  const seed={};for(let k=0;k<ninit;k++)if(!W.has(k))seed[k]=['y',k];let st=Object.assign({},seed);
  const L=[],stack=[];let nb=0;const facts={nat:{},spawn:[],spawnDetails:[],calls:[],tested:new Set(),sw:new Set()},uses={};let spawnOffset=[0,0,0],savedSpawnOffset=null;
  const emit=(l,t,b=null,k=null,alt=null,pair=null)=>L.push({l,t,b,k,alt,pair});
  const closeTo=off=>{while(stack.length&&stack[stack.length-1].kind==='if'&&stack[stack.length-1].end<=off){const b=stack.pop();emit(2,'}',b.id,'c')}};
  const ysyms=v=>{const r=[];if(v){if(v[0]==='y')r.push(v[1]);else if(v[0]==='x')for(const m of v[1].matchAll(/@(\d+)/g))r.push(+m[1])}return r};
  const useSyms=(v,nat,j,typ)=>{if(nat.startsWith('Debug_'))return;for(const k of ysyms(v))(uses[k]=uses[k]||[]).push([nat,j,typ])};
  const condSyms=(...vals)=>{for(const v of vals)for(const k of ysyms(v))facts.tested.add(k)};
  const R=n=>st[n]===undefined?null:st[n];
  const s8=c=>c&0x80?c-256:c;
  const getvar=i=>{const B=i.b>>4,imm=(U(i.off)&0xffff)&0xfff,f=i.form;let idx=null;
   if(f.includes('i12'))idx=imm;else if(f==='gv_r'){const v=R(i.b);idx=v&&v[0]==='i'?v[1]:null}else if(f.includes('i32'))idx=U(i.off+4);
   if(idx===null)return null;
   if(B===1)return['x',siProp(idx)];if(B===2)return['x','parent.'+siProp(idx)];if(B===5||B===15)return['x','obj.'+siProp(idx)];
   if(B===7)return['x','global['+idx+']'];if(B===6)return['x','static['+idx+']'];if(B===3||B===10)return['x','g'+B+'.prop'+idx];if(B===14)return['x','other.'+siProp(idx)];return null};
  const condText=(i,neg)=>{
   if(i.mn==='jz'||i.mn==='jnz'){const v=R(i.a);condSyms(v);const wt=(i.mn==='jnz')!==neg;return wt?vs(v):'!'+vs(v)}
   const f=i.form.slice(3),lhs=R(i.b);let rhs;
   if(f==='rr')rhs=R(i.c);else if(f==='ri8')rhs=['i',s8(i.c)];else if(f==='rf8')rhs=['f',i.c*0.125];else if(f==='ri32')rhs=['i',i.ext[0]];else rhs=['f',siFB(i.ext[0])];
   condSyms(lhs,rhs);let op=i.mn.replace(/^f/,'').slice(1);const ty=i.mn[0]==='f'?'f':null;
   if(op==='nor'||op==='nand'){const s=vs(lhs)+' '+(op==='nor'?'||':'&&')+' '+vs(rhs,ty);return neg?s:'!('+s+')'}
   if(neg)op=SI_NEG[op];return vs(lhs)+' '+SI_CMP[op]+' '+vs(rhs,ty)};
  for(let idx=0;idx<offs.length;idx++){const o=offs[idx];closeTo(o);const i=this.ins.get(o);
   if(back.has(o)){nb++;stack.push({kind:'loop',id:nb,head:o,end:null});emit(1,'loop {',nb,'h');st=Object.assign({},seed)}
   else if(targets.has(o))st=Object.assign({},seed);
   const mn=i.mn,f=i.form;
   if(mn==='mov'&&f==='rr')st[i.a]=R(i.c);
   else if(mn==='mov'&&f==='ri8')st[i.a]=['i',s8(i.c),{off:i.off,kind:'ri8',raw:i.c,relocated:false}];
   else if(mn==='mov'&&f==='ri32'){const v=i.ext[0];
    if(w.rel.has(i.off+4)){let s=siCstr(A,v);s=(s&&s.length>1&&siPrint(s))?s:null;if(s){let hasReloc=false;for(let p=v&~3;p<=v+s.length;p+=4)if(w.rel.has(p)){hasReloc=true;break}if(hasReloc)s=null}const src={off:i.off,kind:'ri32',raw:v,relocated:true};st[i.a]=this.cls.has(v)?['c',this.cls.get(v),src]:(s?['s',s,src]:['p',v,src])}
    else st[i.a]=['i',v,{off:i.off,kind:'ri32',raw:v,relocated:false}]}
   else if(mn==='fmov')st[i.a]=['f',i.c*0.125,{off:i.off,kind:'rf8',raw:i.c,relocated:false}];
   else if(mn==='li2'||mn==='li3'){const rr=[i.a,i.b,i.c];i.ext.forEach((v,k)=>{if(k<3)st[rr[k]]=['i',v]})}
   else if(mn==='clr'){[i.a,i.b,i.c].slice(0,+f[3]).forEach(g=>st[g]=['i',0])}
   else if(mn==='copy'){for(let k=0;k<i.c;k++)st[i.a+k]=R(i.b+k)}
   else if(['inc','dec','finc','fdec'].includes(mn)){const v=R(i.a);st[i.a]=v&&(v[0]==='i'||v[0]==='f')?[v[0],v[1]+((mn==='inc'||mn==='finc')?1:-1)]:null}
   else if(mn==='itof'||mn==='ftoi'||mn==='lnot'){const v=R(i.c);
    if(v&&(v[0]==='i'||v[0]==='f'))st[i.a]=mn==='itof'?['f',+v[1]]:mn==='ftoi'?['i',Math.trunc(v[1])]:['i',v[1]?0:1];
    else st[i.a]=v?['x',({itof:'float',ftoi:'int',lnot:'!'})[mn]+'('+vs(v)+')']:null}
   else if(mn==='getvar')st[i.a]=getvar(i);
   else if(mn==='lea'||mn==='aload'||mn==='alloca')st[i.a]=null;
   else if(['rrr','rri8','rrf8','rri32','rri32f'].includes(f)){let b,c;
    if(f==='rrr'){b=R(i.b);c=R(i.c)}else if(f==='rri8'){b=R(i.b);c=['i',s8(i.c)]}else if(f==='rrf8'){b=R(i.b);c=['f',i.c*0.125]}else if(f==='rri32'){b=R(i.b);c=['i',i.ext[0]]}else{b=R(i.b);c=['f',siFB(i.ext[0])]}
    if(mn==='rshl'||mn==='rshr')st[i.a]=null;
    else if((mn[0]==='s'&&SI_CMP[mn.slice(1)])||(mn.slice(0,2)==='fs'&&SI_CMP[mn.slice(2)]))st[i.a]=['x','('+vs(b)+' '+SI_CMP[mn.slice(-2)]+' '+vs(c)+')'];
    else st[i.a]=siFold(mn,b,c)}
   else if(mn==='native'||mn==='native_y'){const[nm,ins,outs,nin,nout]=this.native(i),base=f==='nat_a'?i.a:i.b;let lvl=siLevel(nm);
    const args=[];for(let j=0;j<nin;j++)args.push(R(base+j));if(['Strat_SetModel','Strat_SetModelEx','Strat_SetModelCollide','Strat_SetShadowModel','Strat_SetAttachModel'].includes(nm)){for(let ai=0;ai<args.length;ai++){const v=args[ai];if(v&&(v[0]==='p'||v[0]==='y'))this.modelRefs.push({cls:this.modelClass,native:nm,call:i.off,arg:ai,argRegister:base+ai,table:v[0]==='p'?v[1]:null,register:v[0]==='y'?v[1]:null,conditions:stack.filter(x=>x.kind==='if'&&x.condition).map(x=>x.condition)})}}const types=[];for(const t of ins){if(t==='v3')types.push('f','f','f');else types.push(t)}
    let txt;const single=ins.length===1&&ins[0]==='?';
    if(nm.startsWith('Strat_Spawn')){const cls=args.length?args[0]:null,init=[];for(let k=0;k<8;k++)init.push(R(base+2+k));while(init.length&&init[init.length-1]===null)init.pop();
     const childName=cls&&cls[0]==='c'?cls[1]:'?';txt=nm+' -> '+vs(cls)+(init.length?'  init('+init.map(v=>vs(v)).join(', ')+')':'');facts.spawn.push(childName);facts.spawnDetails.push({name:childName,offset:spawnOffset.slice(),call:i.off,init:init.map(v=>v?{kind:v[0],value:v[1]}:null),conditions:stack.filter(x=>x.kind==='if'&&x.condition).map(x=>x.condition)});init.forEach((v,k)=>useSyms(v,nm,2+k,null))}
    else{const shown=[],names=SI_ARGN[nm]||[];args.forEach((v,j)=>{const ty=j<types.length?types[j]:null;useSyms(v,nm,j,ty);if(v===null&&single)return;const s=vs(v,ty);shown.push(j<names.length&&args.length>1?names[j]+'='+s:s)});txt=nm+'('+shown.join(', ')+')'}
    // Keep provenance for literal arguments so the object inspector can edit
    // the exact instruction that produced a native-call parameter. Values
    // derived through arithmetic or supplied by initial registers remain
    // deliberately non-editable here.
    if(!nm.startsWith('Debug_')&&!nm.startsWith('Nop'))facts.calls.push({native:nm,call:i.off,scope,className:this.modelClass,controlFlow:stack.filter(s=>s.kind==='if'||s.kind==='loop').map(s=>s.kind==='if'?{kind:'if',condition:s.condition||s.cond||null}:{kind:'loop',head:s.head}),args:args.map((v,j)=>{const type=j<types.length?types[j]:null;let value=v?v[1]:null;if(v&&type==='f'&&v[0]==='i')value=siFB(v[1]);return{index:j,name:(SI_ARGN[nm]||[])[j]||('arg'+j),type,valueKind:v?v[0]:null,value,source:v&&v[2]?{...v[2]}:null}})});
    if(nm==='Strat_SaveTransform')savedSpawnOffset=spawnOffset.slice();
    else if(nm==='Strat_RestoreTransform'&&savedSpawnOffset)spawnOffset=savedSpawnOffset.slice();
    else {const mm=nm.match(/^Strat_MoveLocal([XYZ])(Neg)?$/);if(mm&&args.length){const axis='XYZ'.indexOf(mm[1]),v=args[0],ty=types[0],n=v&&(v[0]==='f'?Number(v[1]):v[0]==='i'&&ty==='f'?siFB(v[1]):v[0]==='i'?Number(v[1]):NaN);if(Number.isFinite(n))spawnOffset[axis]+=(mm[2]?-1:1)*n}}
    facts.nat[nm]=(facts.nat[nm]||0)+1;
    if(lvl!==null){if(outs.length&&nm!=='Camera_Create'&&!nm.startsWith('Strat_Find'))lvl=2;emit(lvl,txt+(mn==='native_y'?'   \u27c2 may yield':''))}
    const n=Math.max(nin,nout,outs.length?1:0);for(let j=0;j<n;j++)st[base+j]=null;
    if((outs.length&&nm!=='Camera_Create')||nm==='Camera_Create')st[base]=['x',txt]}
   else if(mn==='call'){emit(1,'call '+(this.subname.get(i.targets[0])||'sub')+'()');facts.nat.call=(facts.nat.call||0)+1;st=Object.assign({},seed)}
   else if(mn==='wait'){const n=f==='w_i8'?i.c:f==='w_i32'?(i.ext?i.ext[0]&0xffff:null):null;emit(2,'wait '+(n===null?'?':n)+' frame'+(n===1?'':'s'))}
   else if(mn==='setvar'){const sc=i.b>>4,imm=(U(i.off)&0xffff)&0xfff;let ix=f.includes('i12')?String(imm):(f.startsWith('sv_r')?vs(R(i.c)):'?');
    if(f.split('_')[1].includes('i32'))ix=String(U(i.off+4));
    const nmv=({1:'self',2:'parent',5:'obj',15:'obj',7:'global',6:'static'})[sc]||'scope'+sc.toString(16),ixi=/^-?\d+$/.test(ix)?+ix:null;
    const lhs=(sc===7||sc===6)?nmv+'['+ix+']':nmv+'.'+(ixi!==null&&SI_PROP[ixi]!==undefined?SI_PROP[ixi]:'prop'+ix),k=f.split('_')[2];let val;
    if(k==='r')val=vs(R(i.a));else if(k==='i8')val=String(s8(i.a));else if(k==='f8')val=siFnum(i.a*0.125)+'f';else val=i.ext&&i.ext.length?vs(['i',i.ext[i.ext.length-1]]):'?';
    emit(sc!==7?2:1,lhs+' = '+val)}
   else if(mn==='ret'||mn==='endevent'||mn==='die'||mn==='halt')emit(2,({ret:'return',endevent:'end of handler',die:'die',halt:'halt'})[mn]);
   else if(mn==='jmp'){const t=i.targets[0];
    if(t<=o){const lp=stack.filter(s=>s.kind==='loop'&&s.head===t);
     if(lp.length&&stack[stack.length-1]===lp[lp.length-1]){const b=stack.pop();emit(2,'}  // repeat',b.id,'c')}else emit(2,'goto L'+(t-this.base).toString(16)+' (back)')}
    else{const nxt=o+4*i.size,top=stack.length?stack[stack.length-1]:null;
     if(top&&top.kind==='if'&&top.end===nxt&&t>nxt&&!top.else){stack.pop();emit(2,'}',top.id,'c');nb++;stack.push({kind:'if',id:nb,end:t,cond:top.cond,condition:top.cond,else:true});emit(1,'else {',nb,'h','if ('+top.cond+') {',top.id);continue}
     emit(2,'goto L'+(t-this.base).toString(16))}}
   else if(i.targets.length&&(mn==='jz'||mn==='jnz'||f.startsWith('br_'))){const t=i.targets[0];
    if(t>o){const c=condText(i,true),taken=condText(i,false);nb++;stack.push({kind:'if',id:nb,end:t,cond:taken,condition:c});emit(1,'if ('+c+') {',nb,'h')}
    else{const c=condText(i,false),lp=stack.filter(s=>s.kind==='loop'&&s.head===t);
     if(lp.length&&stack[stack.length-1]===lp[lp.length-1]){const b=stack.pop();emit(2,'}  // repeat while ('+c+')',b.id,'c')}else emit(2,'if ('+c+') goto L'+(t-this.base).toString(16)+' (back)')}}
   else if(mn==='switch'||mn==='switch_sparse'){const sv=R(i.a);condSyms(sv);if(sv&&sv[0]==='y')facts.sw.add(sv[1]);
    emit(1,'switch ('+vs(R(i.a))+') -> '+i.targets.slice(0,6).map(t=>'L'+(t-this.base).toString(16)).join(', ')+(i.targets.length>6?' \u2026':''))}}
  closeTo(Infinity);while(stack.length){const b=stack.pop();emit(2,'}',b.id,'c')}
  return[L,facts,uses]}
}
const SI_TAGS=[['Area load',['Wad_Stream','Wad_Start','Wad_Stop','Wad_Remove','Wad_StreamStrats','Wad_StreamNumbered']],['Camera',['Camera_']],['Save/flags',['Save_']],['Spawner',['Strat_Spawn']],['Sends events',['Strat_SendEvent','Strat_Broadcast']],['Region test',['Volume_ContainsStrat','Path_StratIn','Path_PlayerIn','Volume_']],['Dialog/text',['Text_']],['Sound',['Sound_']],['HUD',['Hud_']],['Effects',['Effect_']],['Path follower',['Path_']],['Anim',['Anim_']],['Fog/render',['Fog_','Render_','Screen_']]];
function siEventDesc(key,pool){const t=key&0xffff,p=key>>>16;
 if(t===8)return'message #'+p;if(t===4)return'collision (touched by another strat)';if(t===2)return'every '+p+' frame'+(p===1?'':'s');if(t===0x20)return'once, after '+p+' frames';if(t===0x10)return'random timer';
 if(t===0x40)return'animation notify "'+(pool||'?')+'"';if(t===0x80)return'one-shot (DAT_001ebc44 gate)';if(t===0x200)return'ground/wall contact';return'event type 0x'+t.toString(16)+' param '+p}
function siEventName(w,c,key){const p=c.pool+(key>>>16);if(p<c.events_start){const nm=siCstr(w.A,p);if(nm&&[...nm].every(ch=>ch.charCodeAt(0)>32&&ch.charCodeAt(0)<127))return nm}return(key>>>0).toString(16).padStart(8,'0')}
function siClass(az,c,owned){const modelRefStart=az.modelRefs.length;az.modelClass=c.name;const w=az.w,roots=[['entry',c.entry,'entry']];
 for(const[idx,key,p]of owned)roots.push(['ev'+idx,p,siEventDesc(key,(key&0xffff)===0x40?siEventName(w,c,key):null)]);
 const code=[],sub=new Map();
 for(const[n,p,d]of roots){if(!az.ins.has(p))continue;const[offs,calls]=az.reach([p]);code.push({n,p,d,offs});for(const cc of calls)if(!sub.has(cc))sub.set(cc,null)}
 const pend=[...sub.keys()];
 while(pend.length){const s=pend.pop();if(sub.get(s)!==null)continue;const[offs,calls]=az.reach([s]);sub.set(s,offs);for(const cc of calls)if(!sub.has(cc)){sub.set(cc,null);pend.push(cc)}}
 const every=new Set();for(const h of code)h.offs.forEach(o=>every.add(o));for(const v of sub.values())if(v)v.forEach(o=>every.add(o));
 az.base=c.entry;az.subname=new Map([...sub.keys()].sort((a,b)=>a-b).map((s,n)=>[s,'sub_'+n]));
 // Keep entry-script register analysis independent from event handlers. A
 // register can be an initial pointer in the entry routine (for example r0
 // passed to Strat_SetModelCollide) even when a later message/collision event
 // reuses that same register as a scratch value. Mixing all roots here marks
 // the initial register as written before the entry routine can consume it.
 const entryOffsets=new Set(),entrySeen=new Set(),entryTodo=[c.entry];
 while(entryTodo.length){const p=entryTodo.pop();if(entrySeen.has(p))continue;entrySeen.add(p);const[offs,calls]=az.reach([p]);for(const o of offs)entryOffsets.add(o);for(const call of calls)if(!entrySeen.has(call))entryTodo.push(call)}
 const W=az.written([...every].sort((a,b)=>a-b)),entryW=az.written([...entryOffsets].sort((a,b)=>a-b)),ninit=c.ninit,fa={nat:{},spawn:[],calls:[],tested:new Set(),sw:new Set()},ua={};
 const absorb=(f,u)=>{for(const k in f.nat)fa.nat[k]=(fa.nat[k]||0)+f.nat[k];fa.spawn.push(...f.spawn);fa.calls.push(...(f.calls||[]));f.tested.forEach(x=>fa.tested.add(x));f.sw.forEach(x=>fa.sw.add(x));for(const k in u)(ua[k]=ua[k]||[]).push(...u[k])};
 const handlers=[],briefs=[];let entryInitialSpawns=[],entrySpawnDetails=[];
 for(const h of code){const[L,f,u]=az.run(h.offs,ninit,h.n==='entry'?entryW:W,h.n);absorb(f,u);if(h.n==='entry'){entryInitialSpawns=[...new Set(f.spawn.filter(x=>x&&x!=='?'))].slice(0,8);entrySpawnDetails=f.spawnDetails.slice(0,16)}handlers.push({id:h.n,on:h.d,t:[0,1,2].map(l=>siRender(L,l))});
  for(const x of L)if(x.l===0&&x.k===null&&!x.t.startsWith('Strat_Enable')&&!x.t.startsWith('Strat_Die'))briefs.push(x.t)}
 const subs=[];for(const[s,offs]of [...sub.entries()].sort((a,b)=>a[0]-b[0])){if(!offs||!offs.length)continue;const[L,f,u]=az.run(offs,ninit,entryOffsets.has(s)?entryW:W,az.subname.get(s)||'sub');absorb(f,u);subs.push({id:az.subname.get(s),on:'called subroutine',t:[0,1,2].map(l=>siRender(L,l))})}
 const nat=fa.nat,tags=SI_TAGS.filter(([t,pre])=>Object.keys(nat).some(n=>swa(n,pre))).map(x=>x[0]);
 if(roots.some(e=>e[2].startsWith('collision')))tags.push('Touch trigger');if(roots.some(e=>e[2].includes('message')))tags.push('Message handler');
 if(roots.some(e=>/^(every|once|random)/.test(e[2])))tags.push('Timer');if('Strat_Die' in nat)tags.push('Can remove itself');
 const br=[...new Set(briefs)];let brief=br.slice(0,4).join('; ')+(br.length>4?' \u2026':'');if(!brief)brief=tags.slice(0,4).join(', ').toLowerCase()||'no key actions found';
 const roles={};
 for(let rk=0;rk<ninit;rk++){const us=[],u=ua[rk]||[];
  for(const[nm,j,ty]of u){const names=SI_ARGN[nm]||[],lab=nm+'.'+(j<names.length?names[j]:'arg'+j);if(!us.includes(lab))us.push(lab)}
  if(fa.sw.has(rk)&&us.length)us.push('switch selector');let note;
  if(W.has(rk)&&!us.length)note='reassigned by the script';else if(us.length)note=us.slice(0,3).join(', ')+(us.length>3?' \u2026':'');
  else if(fa.sw.has(rk))note='selects behaviour (switch)';else if(fa.tested.has(rk))note='tested in conditions';else note='unused / consumed indirectly';
  const fl=u.filter(x=>x[2]).map(x=>x[2]);roles[rk]={note,ty:fl.length?fl[0]:null}}
 // Mark model setters reachable from the class entry separately from setters
 // that only occur in message/animation/timer handlers. These entry refs are
 // the best evidence for the object's initial map appearance.
 for(const ref of az.modelRefs.slice(modelRefStart)){ref.scope=entryOffsets.has(ref.call)?'entry':'handler';ref.classEntry=c.entry;ref.conditions=Array.isArray(ref.conditions)?ref.conditions:[]}
 return{name:c.name,entry:c.entry,tags,brief,handlers,subs,roles,parameters:fa.calls,spawns:[...new Set(fa.spawn.filter(x=>x!=='?'))].sort(),entryInitialSpawns,entrySpawnDetails}}
function siInstRegs(az,inst,ci){const w=az.w,A=w.A,c=w.classes[inst.cls],out=[];
 for(let k=0;k<Math.min(c.ninit,16);k++){const loc=inst.init+4*k,v=w.U(loc),isp=w.rel.has(loc);
  const s=isp&&v>0&&v<A.length?siPrint(siCstr(A,v)):null,ty=(ci.roles[k]||{}).ty;let txt;
  if(s!==null)txt='"'+s+'"';else if(isp&&az.cls.has(v))txt=az.cls.get(v);else if(isp)txt='A+0x'+v.toString(16);else txt=vs(['i',v],ty);out.push(txt)}
 return out}
const siHash=s=>{let h=2166136261;for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619)}return(h>>>0).toString(16).padStart(8,'0')};
// -> {inst:[{k,r,l}|null...]}; classes are added to `classes` keyed name@hash (identical class code in other levels shares an entry)
function analyseStrats(A,B,classes){const w=siWad(A,B);if(!w)return null;const az=new SiAn(w);
 const order=w.classes.map((c,i)=>i).sort((a,b)=>w.classes[a].entry-w.classes[b].entry),lo={};let prev=0;for(const k of order){lo[k]=[prev,w.classes[k].entry];prev=w.classes[k].entry}
 const keys=[];
 w.classes.forEach((c,k)=>{const[a0,b0]=lo[k],owned=[];c.events.forEach(([key,p],i)=>{if(p&&a0<p&&p<b0&&az.ins.has(p))owned.push([i,key,p])});
  let ci;try{ci=siClass(az,c,owned)}catch(e){console.error('script analysis failed for',c.name,e);ci={name:c.name,tags:[],brief:'(analysis failed: '+e+')',handlers:[],subs:[],roles:{},parameters:[],spawns:[]}}
  const key=c.name+'@'+siHash(JSON.stringify(ci));classes[key]=ci;keys.push(key)});
 const links={};for(const[ii,rg]of w.links)(links[ii]=links[ii]||[]).push(rg);
 const res=w.instances.map((inst,n)=>{if(inst.cls<0)return null;const key=keys[inst.cls],r=siInstRegs(az,inst,classes[key]),l=[];
  for(const rg of links[n]||[]){const tgt=w.U(inst.init+4*rg);if(tgt<w.instances.length)l.push([rg,tgt])}return{k:key,r,l}});res.keys=keys;res.modelRefs=az.modelRefs;return res}

function bigbInfo(u8){const d=new DataView(u8.buffer,u8.byteOffset,u8.length);if(u32(d,0)!==0x42474942)throw'not a BIGB wad';let s='';for(let i=0x11;i<0x50&&u8[i];i++)s+=String.fromCharCode(u8[i]);return{ver:u32(d,8),name:s}}


// Public API for the first ES-module migration step.
// Keep the original implementations unchanged; consumers are bridged by bootstrap.js
// until the remaining classic scripts are converted in later steps.
export {
  u32, parseVol, inflate, wadName, readWad, cstr, r2,
  shapeAt, instances, fixups, parseTga, parseTgaOriginal, inferTextureAlphaMode, alphaProps, parseMaterialResources, setTexMode, clearTexModes, setTexOverride, clearTexOverrides, parseLcm, parseColl,
  mergeBB, bbox, xboxVerts, xboxInstances,
  SI_OPS, SI_CAT, SI_PROP, siProp, SI_ARGN, swa,
  SI_SKIP, SI_L0, SI_L1, SI_L2, siLevel, siParseArgs,
  siFB, siFnum, siMod, vs, SI_SYM, SI_RMAP, siFold,
  SI_CMP, SI_NEG, SI_WRITERS, SI_CMPRE,
  siCstr, siPrint, siWad, siRelTarget, siDecode, siTargets,
  siDisasm, siRender, SiAn, SI_TAGS, siEventDesc, siEventName,
  siClass, siInstRegs, siHash, analyseStrats, bigbInfo
};
