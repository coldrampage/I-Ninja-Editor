// Read-only character rig, skin and bind-pose analysis.
// This deliberately does not patch global player resources or write game data.
import { fixups, analyseStrats, alphaProps } from './vol-core.js?v=step283-d3d-stage-alpha-preview';
import { NINJA_PLAYER_RIG_TEMPLATE } from './player-rig-template.js?v=step216-bundle-textures-1024';

const TWIKKI = Object.freeze({ skeleton: 0x1ad4e0, modelEx: 0x262c90, modelDescriptor: 0x203d40, jointTable: 0x203da0, skin: 0x203da0 });
const NINJA = Object.freeze({ skeleton: 0x1ffb80, modelDescriptor: 0x4a2bd0, skin: 0x4a2c30 });
const h = n => '0x' + (n >>> 0).toString(16);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

function readRig(A, B, off) {
  const d = new DataView(A.buffer, A.byteOffset, A.byteLength), imp = fixups(B);
  const U = o => d.getUint32(o, true), S = o => d.getInt32(o, true), F = o => d.getFloat32(o, true);
  const ptr = o => imp.rel.has(o) ? U(o) : null;
  const str = (o, n=64) => { let s=''; for(let i=0;i<n && o+i<A.length && A[o+i];i++) s += String.fromCharCode(A[o+i]); return s; };
  if (off < 0 || off + 0x34 > A.length) throw new Error('skeleton header is outside the LCS data');
  const count = U(off), hp = ptr(off+4), root = S(off+0xc), bp = ptr(off+0x1c), rp = ptr(off+0x18), ibp = ptr(off+0x30);
  if (!Number.isInteger(count) || count < 1 || count > 128 || bp === null || rp === null || ibp === null) throw new Error('invalid skeleton header at '+h(off));
  if (bp + count*0xb0 > A.length || rp + count*64 > A.length || ibp + count*64 > A.length) throw new Error('skeleton records extend beyond the LCS data');
  const bones = [];
  for (let i=0;i<count;i++) {
    const o=bp+i*0xb0;
    bones.push({ i, name:str(o,24), parent:S(o+0x18), child:S(o+0x1c), sibling:S(o+0x20) });
  }
  for (const b of bones) if (b.parent < 0 || b.parent >= count) throw new Error('invalid parent index for bone '+b.i);
  const anims=[];
  if (hp !== null) {
    const animCount=U(hp), list=ptr(hp+4);
    if (animCount > 512 || (animCount && list === null)) throw new Error('invalid animation table on skeleton '+h(off));
    for (let i=0;i<animCount;i++) {
      let a=ptr(list+i*4), guard=0;
      while (a !== null && guard++ < 64) {
        const namePtr=ptr(a+4);
        anims.push({ off:a, name:namePtr===null?String(anims.length):str(namePtr,64), channels:U(a+0x18), keys:U(a+0x20), duration:F(a+0x34)>0?1/F(a+0x34):null, rootChannel:S(a+0x4c), events:U(a+0x50) });
        a=ptr(a+0x14);
      }
    }
  }
  return { off, count, root, hp, bp, rp, ibp, bones, anims };
}

const boneMap = [
  [0,0,'scene root'], [1,41,'BIP/root'], [2,2,'pelvis'], [3,6,'spine'], [4,7,'spine1'],
  [5,13,'left upper arm'], [6,14,'left forearm'], [7,15,'left hand'],
  [11,28,'right upper arm'], [12,29,'right forearm'], [13,30,'right hand'],
  [17,43,'head'],
  [20,4,'left thigh'], [21,12,'left calf'], [22,27,'left foot'], [23,26,'left toe'],
  [24,3,'right thigh'], [25,9,'right calf'], [26,11,'right foot'], [27,10,'right toe'],
  [28,45,'movement dummy'], [29,1,'character root dummy']
];
const nameHints = [
  [5,13,'upper-arm parent differs: Twikki attaches directly to Spine1; Ninja uses a clavicle'],
  [11,28,'upper-arm parent differs: Twikki attaches directly to Spine1; Ninja uses a clavicle'],
  [17,43,'head parent differs: Twikki has no separate neck bone']
];

const ROOT = [[1,0,0,0],[0,0,1,0],[0,1,0,0],[0,0,0,1]];
const IDENTITY = [[1,0,0,0],[0,1,0,0],[0,0,1,0],[0,0,0,1]];
function matrixAt(A, off) {
  const d=new DataView(A.buffer,A.byteOffset,A.byteLength);
  return Array.from({length:4},(_,r)=>Array.from({length:4},(_,c)=>d.getFloat32(off+(r*4+c)*4,true)));
}
function mul4(a,b) {
  return Array.from({length:4},(_,r)=>Array.from({length:4},(_,c)=>a[r][0]*b[0][c]+a[r][1]*b[1][c]+a[r][2]*b[2][c]+a[r][3]*b[3][c]));
}
function inv4(m) {
  const a=m.map((r,i)=>[...r,...Array.from({length:4},(_,j)=>i===j?1:0)]);
  for(let c=0;c<4;c++){
    let p=c; for(let r=c+1;r<4;r++) if(Math.abs(a[r][c])>Math.abs(a[p][c]))p=r;
    [a[c],a[p]]=[a[p],a[c]]; const z=a[c][c]; if(Math.abs(z)<1e-10)throw new Error('singular bind transform');
    for(let j=0;j<8;j++)a[c][j]/=z;
    for(let r=0;r<4;r++)if(r!==c){const q=a[r][c];for(let j=0;j<8;j++)a[r][j]-=q*a[c][j];}
  }
  return a.map(r=>r.slice(4));
}
function matrixError(a,b) {
  let e=0; for(let r=0;r<4;r++)for(let c=0;c<4;c++)e=Math.max(e,Math.abs(a[r][c]-b[r][c])); return e;
}
function analyseBind(A, rig) {
  const rest=Array.from({length:rig.count},(_,i)=>matrixAt(A,rig.rp+i*64));
  const ibm=Array.from({length:rig.count},(_,i)=>matrixAt(A,rig.ibp+i*64));
  const world=new Array(rig.count), visiting=new Set();
  const get=i=>{
    if(world[i])return world[i];
    if(i===0)return world[i]=ROOT;
    if(visiting.has(i))throw new Error('skeleton parent cycle at bone '+i);
    visiting.add(i); const p=rig.bones[i].parent; world[i]=mul4(rest[i],get(p)); visiting.delete(i); return world[i];
  };
  for(let i=0;i<rig.count;i++)get(i);
  let maxIdentityError=0, sumIdentityError=0;
  for(let i=0;i<rig.count;i++){const e=matrixError(mul4(ibm[i],world[i]),IDENTITY);maxIdentityError=Math.max(maxIdentityError,e);sumIdentityError+=e;}
  return {world,rest,ibm,maxIdentityError,averageIdentityError:sumIdentityError/rig.count};
}
function vecKey(values) { return values.map(v=>Math.round(v*1e6)).join(','); }
function readSkin(A,B,off,rig,modelGroup) {
  const imp=fixups(B), d=new DataView(A.buffer,A.byteOffset,A.byteLength), U=o=>d.getUint32(o,true), U16=o=>d.getUint16(o,true), F=o=>d.getFloat32(o,true);
  const vtable=U(off), paletteCount=U(off+4), palettePtr=imp.rel.has(off+8)?U(off+8):null, dataPtr=imp.rel.has(off+12)?U(off+12):null, recordCount=U(off+16), stride=0x30;
  if(vtable!==0x54bb10)throw new Error('unexpected PC skin vtable at '+h(off));
  if(!paletteCount||paletteCount>64||palettePtr===null||dataPtr===null||palettePtr+paletteCount*2>A.length||dataPtr+recordCount*stride>A.length)throw new Error('invalid skin header or payload at '+h(off));
  if(!recordCount||recordCount>10000)throw new Error('unreasonable skin record count at '+h(off));
  const palette=Array.from({length:paletteCount},(_,i)=>U16(palettePtr+i*2));
  if(palette.some(i=>i>=rig.count))throw new Error('skin palette refers outside the '+rig.count+'-bone skeleton');
  let invalidSlots=0,badWeights=0,badSums=0,activeTotal=0,zeroInfluence=0;
  const activeDistribution=[0,0,0], byKey=new Map(), recordKeys=new Set();
  const records=[];
  for(let i=0;i<recordCount;i++){
    const o=dataPtr+i*stride, values=Array.from({length:6},(_,j)=>F(o+j*4));
    if(values.some(v=>!Number.isFinite(v)))throw new Error('non-finite skin position/normal at record '+i);
    const weights=[F(o+24),F(o+28),F(o+32)], slots=[U(o+36),U(o+40),U(o+44)];
    if(weights.some(v=>!Number.isFinite(v)||v < -0.00001))badWeights++;
    const active=[];
    for(let k=0;k<3;k++)if(weights[k]>1e-5){activeTotal++;if(slots[k]>=paletteCount){invalidSlots++;continue;}active.push({bone:palette[slots[k]],weight:weights[k],slot:slots[k]});}
    if(active.length===0)zeroInfluence++;else activeDistribution[Math.min(2,active.length-1)]++;
    const sum=weights.reduce((a,b)=>a+b,0);if(!Number.isFinite(sum)||Math.abs(sum-1)>0.001)badSums++;
    const key=vecKey(values), signature=active.map(x=>x.bone+':'+x.weight.toFixed(6)).sort().join('|');
    recordKeys.add(key); if(!byKey.has(key))byKey.set(key,new Set());byKey.get(key).add(signature);
    records.push({key,active,weights,slots});
  }
  const conflicts=[...byKey.values()].filter(s=>s.size>1).length;
  let vertexCount=0,matchedVertices=0,ambiguousVertices=0;
  const parts=[];
  for(let pi=0;pi<(modelGroup?.parts||[]).length;pi++){
    const part=modelGroup.parts[pi], mesh=part.m;
    if(!mesh||mesh+0x20>A.length)continue;
    const nv=U(mesh+12), vstride=U(mesh+8), vp=U(mesh+16);
    if(!nv||vstride<24||vp+nv*vstride>A.length)continue;
    let hits=0, ambiguous=0;
    for(let j=0;j<nv;j++){
      const o=vp+j*vstride, key=vecKey(Array.from({length:6},(_,k)=>F(o+k*4))), sigs=byKey.get(key);
      vertexCount++;
      if(sigs){hits++;matchedVertices++;if(sigs.size>1){ambiguous++;ambiguousVertices++;}}
    }
    parts.push({index:pi,vertices:nv,matched:hits,unmatched:nv-hits});
  }
  return {off,vtable,paletteCount,palettePtr,dataPtr,recordCount,stride,palette,activeTotal,activeDistribution,zeroInfluence,invalidSlots,badWeights,badSums,uniquePositionNormalKeys:recordKeys.size,duplicateRecords:recordCount-recordKeys.size,influenceConflicts:conflicts,vertexCount,matchedVertices,unmatchedVertices:vertexCount-matchedVertices,ambiguousVertices,parts,records};
}


function validateAnimationSet(A,B,rig,label) {
  const imp=fixups(B), d=new DataView(A.buffer,A.byteOffset,A.byteLength), U=o=>d.getUint32(o,true), S=o=>d.getInt32(o,true), F=o=>d.getFloat32(o,true), I16=o=>d.getInt16(o,true);
  const ptr=o=>imp.rel.has(o)?U(o):null;
  const issues=[]; let totalKeys=0, minKeys=Infinity, maxKeys=0, minChannels=Infinity, maxChannels=0, minQuat=Infinity, maxQuat=0;
  for(const meta of rig.anims) {
    const a=meta.off, channels=U(a+0x18), mapP=ptr(a+0x1c), keys=U(a+0x20), timesP=ptr(a+0x24), rotT=ptr(a+0x2c), transT=ptr(a+0x30), rate=F(a+0x34), rootChannel=S(a+0x4c), events=U(a+0x50), eventP=ptr(a+0x54), props=U(a+0x58), propP=ptr(a+0x5c);
    const fail=msg=>issues.push(`${label} clip ${meta.name} ${h(a)}: ${msg}`);
    if(!channels||channels>rig.count||!keys||keys>5000||mapP===null||timesP===null||rotT===null||transT===null){fail('invalid animation header or required pointer');continue;}
    if(mapP+channels*4>A.length||timesP+keys*4>A.length||rotT+keys*4>A.length||transT+keys*4>A.length){fail('animation array extends beyond the LCS section');continue;}
    const map=Array.from({length:channels},(_,i)=>S(mapP+i*4)), bones=map.map(x=>x>=0?x:~x), positive=map.filter(x=>x>=0).length;
    if(bones.some(x=>x<0||x>=rig.count))fail('channel-to-bone map refers outside the skeleton');
    if(rootChannel < -1 || rootChannel >= channels)fail('root-motion channel index is outside the channel map');
    const times=Array.from({length:keys},(_,i)=>F(timesP+i*4));
    if(times.some(x=>!Number.isFinite(x)||x< -1e-5||x>1.00001))fail('non-finite or out-of-range normalized key time');
    for(let i=1;i<times.length;i++)if(!(times[i]>times[i-1])){fail('key times are not strictly increasing');break;}
    if(Math.abs(times[0])>1e-4||Math.abs(times[keys-1]-1)>1e-4)fail('key times do not span 0..1');
    if(!Number.isFinite(rate)||rate<=0)fail('invalid animation rate');
    let missingRot=0,missingTrans=0,badQuaternion=0,badTranslation=0;
    for(let k=0;k<keys;k++) {
      const rp=ptr(rotT+k*4), tp=ptr(transT+k*4), rotBytes=channels*8, transBytes=(k===0?channels:positive)*12;
      if(rp===null||rp+rotBytes>A.length)missingRot++;
      else for(let ch=0;ch<channels;ch++) {
        const o=rp+ch*8, bone=bones[ch], q=[I16(o)/32767,I16(o+2)/32767,I16(o+4)/32767,I16(o+6)/1024], norm=Math.hypot(...q);
        if(!q.every(Number.isFinite)||(bone!==0&&(!Number.isFinite(norm)||norm<0.98||norm>1.02)))badQuaternion++;
        if(bone!==0){minQuat=Math.min(minQuat,norm);maxQuat=Math.max(maxQuat,norm);}
      }
      if(tp===null||tp+transBytes>A.length)missingTrans++;
      else for(let j=0;j<transBytes/4;j++)if(!Number.isFinite(F(tp+j*4)))badTranslation++;
    }
    if(missingRot)fail(`${missingRot} rotation-key blocks are missing or out of bounds`);
    if(missingTrans)fail(`${missingTrans} translation-key blocks are missing or out of bounds`);
    if(badQuaternion)fail(`${badQuaternion} invalid quaternion channel values`);
    if(badTranslation)fail(`${badTranslation} non-finite translation values`);
    if(events&&(eventP===null||eventP+events*0x18>A.length))fail('event records are out of bounds');
    if(props&&(propP===null||propP+props*0x10>A.length))fail('property records are out of bounds');
    totalKeys+=keys; minKeys=Math.min(minKeys,keys); maxKeys=Math.max(maxKeys,keys); minChannels=Math.min(minChannels,channels); maxChannels=Math.max(maxChannels,channels);
  }
  return {label,clipCount:rig.anims.length,totalKeys,minKeys:Number.isFinite(minKeys)?minKeys:0,maxKeys,minChannels:Number.isFinite(minChannels)?minChannels:0,maxChannels,minQuaternionNorm:Number.isFinite(minQuat)?minQuat:null,maxQuaternionNorm:Number.isFinite(maxQuat)?maxQuat:null,issues};
}

function deriveCorrections(nBind,tBind,nRig,tRig,mappings) {
  const rows=[];let maxResidual=0;
  for(const m of mappings){
    const correction=mul4(tBind.world[m.from],inv4(nBind.world[m.to]));
    const reconstructed=mul4(correction,nBind.world[m.to]);
    const residual=matrixError(reconstructed,tBind.world[m.from]);maxResidual=Math.max(maxResidual,residual);
    const t=correction[3].slice(0,3);
    rows.push({from:m.from,to:m.to,fromName:m.fromName,toName:m.toName,parentMatch:m.parentMatch,correction,residual,translation:t,translationLength:Math.hypot(...t)});
  }
  return {rows,maxResidual};
}


function normalizeQuat(q) {
  const n=Math.hypot(...q);
  if(!Number.isFinite(n)||n<1e-8) throw new Error('animation quaternion has zero or invalid length');
  return q.map(x=>x/n);
}
function quatSlerp(a,b,t) {
  let qa=normalizeQuat(a), qb=normalizeQuat(b), dot=qa.reduce((s,x,i)=>s+x*qb[i],0);
  if(dot<0){qb=qb.map(x=>-x);dot=-dot;}
  if(dot>0.9995) return normalizeQuat(qa.map((x,i)=>x+(qb[i]-x)*t));
  const theta=Math.acos(Math.max(-1,Math.min(1,dot))), sin=Math.sin(theta);
  const wa=Math.sin((1-t)*theta)/sin, wb=Math.sin(t*theta)/sin;
  return normalizeQuat(qa.map((x,i)=>x*wa+qb[i]*wb));
}
function quatToRow3(q) {
  const [x,y,z,w]=normalizeQuat(q), xx=x*x, yy=y*y, zz=z*z, xy=x*y, xz=x*z, yz=y*z, xw=x*w, yw=y*w, zw=z*w;
  // Transpose of the conventional column-vector quaternion matrix for this editor's row-vector convention.
  return [
    [1-2*(yy+zz),2*(xy+zw),2*(xz-yw)],
    [2*(xy-zw),1-2*(xx+zz),2*(yz+xw)],
    [2*(xz+yw),2*(yz-xw),1-2*(xx+yy)]
  ];
}
function mul3(a,b) { return Array.from({length:3},(_,r)=>Array.from({length:3},(_,c)=>a[r][0]*b[0][c]+a[r][1]*b[1][c]+a[r][2]*b[2][c])); }
function localFromRotationAndTranslation(rotation, translation) {
  return [[rotation[0][0],rotation[0][1],rotation[0][2],0],[rotation[1][0],rotation[1][1],rotation[1][2],0],[rotation[2][0],rotation[2][1],rotation[2][2],0],[translation[0],translation[1],translation[2],1]];
}
function decodeAnimationFrames(A,B,rig,meta) {
  const imp=fixups(B),d=new DataView(A.buffer,A.byteOffset,A.byteLength),U=o=>d.getUint32(o,true),S=o=>d.getInt32(o,true),F=o=>d.getFloat32(o,true),I16=o=>d.getInt16(o,true);
  const ptr=o=>imp.rel.has(o)?U(o):null, a=meta.off;
  const channels=U(a+0x18), mapP=ptr(a+0x1c), keyCount=U(a+0x20), timeP=ptr(a+0x24), rotT=ptr(a+0x2c), transT=ptr(a+0x30);
  if(!channels||channels>rig.count||!keyCount||keyCount>5000||mapP===null||timeP===null||rotT===null||transT===null) throw new Error('clip '+meta.name+' has an invalid channel or key pointer');
  const map=Array.from({length:channels},(_,i)=>S(mapP+i*4)), boneForChannel=map.map(v=>v>=0?v:~v), positive=map.filter(v=>v>=0).length;
  if(boneForChannel.some(i=>i<0||i>=rig.count)) throw new Error('clip '+meta.name+' has a channel outside the Ninja skeleton');
  if(new Set(boneForChannel).size!==boneForChannel.length) throw new Error('clip '+meta.name+' maps more than one channel to the same Ninja bone');
  const times=Array.from({length:keyCount},(_,i)=>F(timeP+i*4));
  const rotations=[], translations=[];
  for(let k=0;k<keyCount;k++) {
    const rp=ptr(rotT+k*4),tp=ptr(transT+k*4);
    if(rp===null||rp+channels*8>A.length) throw new Error('clip '+meta.name+' rotation key '+k+' is outside the LCS');
    if(tp===null||tp+(k===0?channels:positive)*12>A.length) throw new Error('clip '+meta.name+' translation key '+k+' is outside the LCS');
    const qs=Array.from({length:channels},(_,ch)=>{
      const o=rp+ch*8,bone=boneForChannel[ch];
      return bone===0?[0,0,0,1]:normalizeQuat([I16(o)/32767,I16(o+2)/32767,I16(o+4)/32767,I16(o+6)/1024]);
    });
    rotations.push(qs);
    const values=k===0?Array.from({length:channels},()=>[0,0,0]):translations[k-1].map(v=>v.slice());
    if(k===0){for(let ch=0;ch<channels;ch++){const o=tp+ch*12;values[ch]=[F(o),F(o+4),F(o+8)];}}
    else {let compact=0;for(let ch=0;ch<channels;ch++)if(map[ch]>=0){const o=tp+compact*12;values[ch]=[F(o),F(o+4),F(o+8)];compact++;}}
    if(values.some(v=>v.some(x=>!Number.isFinite(x)))) throw new Error('clip '+meta.name+' has a non-finite translation in key '+k);
    translations.push(values);
  }
  return {channels,keyCount,map,boneForChannel,times,rotations,translations,duration:meta.duration,rootChannel:S(a+0x4c)};
}
function sampleDecodedFrames(data,t) {
  const x=Math.max(0,Math.min(1,t));let hi=data.times.findIndex(v=>v>=x);
  if(hi<0)hi=data.keyCount-1;
  const lo=Math.max(0,hi-1),span=data.times[hi]-data.times[lo],alpha=hi===lo||span<=1e-9?0:(x-data.times[lo])/span;
  const rotations=data.rotations[lo].map((q,i)=>quatSlerp(q,data.rotations[hi][i],alpha));
  const translations=data.translations[lo].map((v,i)=>v.map((x,j)=>x+(data.translations[hi][i][j]-x)*alpha));
  return {time:x,lo,hi,alpha,rotations,translations};
}

/**
 * Samples a Ninja animation and reconstructs a provisional Twikki pose.
 * `absolute-local` treats stored quaternions as local pose rotations; `bind-relative`
 * treats them as local offsets composed with Twikki's bind-local rotation. The PC
 * block layout is decoded, but these two semantic interpretations remain subject
 * to visual/runtime validation. Translation blocks are treated as bind-local offsets.
 */
/**
 * Read-only preparation for previewing a custom Ninja-rigged .inichar directly
 * against Ninja's own LCS animation channels. This path deliberately does not
 * load or retarget Twikki.
 */
export function prepareNinjaAnimationSource({ninjaA,ninjaB}) {
  const rig=readRig(ninjaA,ninjaB,NINJA.skeleton),bind=analyseBind(ninjaA,rig);
  if(rig.count!==46) throw new Error('Ninja animation source does not contain the expected 46-bone skeleton');
  if(!rig.anims.length) throw new Error('Ninja skeleton contains no animation clips');
  return {rig,bind,clips:rig.anims.map(a=>({id:String(a.name),keys:a.keys,channels:a.channels,duration:a.duration,rootChannel:a.rootChannel}))};
}

/**
 * Sample a raw Ninja LCS clip into 46 local/world matrices. The editor's
 * animation decoder is intentionally explicit about the two quaternion
 * interpretations: PC LCS storage is decoded, but the game's exact controller
 * blend semantics are not emulated here.
 */
export function sampleNinjaAnimationPose({ninjaA,ninjaB,source,clipId=61,time=0.5,rotationMode='absolute-local'}) {
  const prepared=source||prepareNinjaAnimationSource({ninjaA,ninjaB});
  if(!prepared?.rig||!prepared?.bind) throw new Error('prepare the Ninja animation source before sampling');
  const rig=prepared.rig,bind=prepared.bind;
  const meta=rig.anims.find(x=>String(x.name)===String(clipId));
  if(!meta) throw new Error('Ninja animation clip '+clipId+' was not found');
  if(!['absolute-local','bind-relative'].includes(rotationMode)) throw new Error('unknown rotation interpretation '+rotationMode);
  const decoded=decodeAnimationFrames(ninjaA,ninjaB,rig,meta),sample=sampleDecodedFrames(decoded,time);
  const local=bind.rest.map(m=>m.map(r=>r.slice()));
  for(let ch=0;ch<decoded.channels;ch++) {
    const bone=decoded.boneForChannel[ch],rest=bind.rest[bone];
    if(bone===0) continue;
    const animated=quatToRow3(sample.rotations[ch]);
    const restRot=rest.slice(0,3).map(r=>r.slice());
    const rotation=rotationMode==='absolute-local'?animated:mul3(animated,restRot);
    const delta=sample.translations[ch];
    const translation=[rest[3][0]+delta[0],rest[3][1]+delta[1],rest[3][2]+delta[2]];
    local[bone]=localFromRotationAndTranslation(rotation,translation);
  }
  const world=new Array(rig.count),visiting=new Set();
  const get=i=>{
    if(world[i])return world[i];
    if(i===0)return world[i]=ROOT;
    if(visiting.has(i))throw new Error('Ninja skeleton parent cycle at bone '+i);
    visiting.add(i);world[i]=mul4(local[i],get(rig.bones[i].parent));visiting.delete(i);return world[i];
  };
  for(let i=0;i<rig.count;i++)get(i);
  let maxLocalReconstructionError=0,nonFinite=0,maxAbsCoordinate=0;
  for(let i=0;i<rig.count;i++) {
    const reconstructed=mul4(local[i],i===0?IDENTITY:world[rig.bones[i].parent]);
    maxLocalReconstructionError=Math.max(maxLocalReconstructionError,matrixError(reconstructed,world[i]));
    for(const row of world[i])for(const value of row){if(!Number.isFinite(value))nonFinite++;maxAbsCoordinate=Math.max(maxAbsCoordinate,Math.abs(value));}
  }
  const rootBone=decoded.rootChannel>=0?decoded.boneForChannel[decoded.rootChannel]:null;
  return {clip:{id:String(meta.name),keys:meta.keys,channels:meta.channels,duration:meta.duration,rootChannel:meta.rootChannel,rootBone,rootTranslationOffset:rootBone===null?null:sample.translations[decoded.rootChannel].slice()},sample:{time:sample.time,keyBefore:sample.lo,keyAfter:sample.hi,interpolation:sample.alpha},rotationMode,sourceBones:rig.bones,sourceLocal:local,sourceWorld:world,metrics:{maxLocalReconstructionError,nonFinite,maxAbsCoordinate}};
}

/**
 * Convert an imported .inichar to the exact three-slot influence layout used by
 * the native custom-player writer, including the legacy v1 orientation fix and
 * unsupported-joint fallback. This is shared by the CPU preview and tested
 * against the current writer's palette policy.
 */
export function prepareCustomNinjaSkinMesh(character) {
  if(!character?.meshes?.length||!character?.manifest?.rig?.bones?.length) throw new Error('parsed .inichar bundle with a 46-bone rig is required');
  const palette=[2,3,4,5,6,7,8,10,11,15,16,17,18,19,20,21,22,23,24,25,26,27,30,31,32,33,34,35,36,37,38,39,40];
  const paletteSet=new Set(palette),bones=character.manifest.rig.bones;
  const fallback=2,remapCounts=new Map();
  const resolve=source=>{
    if(paletteSet.has(source))return source;
    let parent=bones[source]?.parent;const seen=new Set([source]);
    while(Number.isInteger(parent)&&parent>=0&&parent<46&&!seen.has(parent)){
      if(paletteSet.has(parent))return parent;seen.add(parent);parent=bones[parent]?.parent;
    }
    return fallback;
  };
  const parts=[];let vertexCount=0,triangleCount=0,activeInfluenceCount=0,remappedInfluences=0;
  for(let pi=0;pi<character.meshes.length;pi++){
    const mesh=character.meshes[pi],vc=mesh.vertexCount;
    if(mesh.positions.length!==vc*3||mesh.normals.length!==vc*3||mesh.jointIndices.length!==vc*4||mesh.jointWeights.length!==vc*4) throw new Error('mesh '+pi+' has inconsistent vertex/skin arrays');
    const positions=new Float32Array(mesh.positions),normals=new Float32Array(mesh.normals),jointIndices=new Uint16Array(vc*3),jointWeights=new Float32Array(vc*3);
    if(character.legacyOrientationCorrection){
      for(let v=0;v<vc;v++){
        const o=v*3,py=positions[o+1],ny=normals[o+1];positions[o+1]=positions[o+2];positions[o+2]=-py;normals[o+1]=normals[o+2];normals[o+2]=-ny;
      }
    }
    for(let v=0;v<vc;v++){
      const merged=new Map();
      for(let k=0;k<4;k++){
        const source=mesh.jointIndices[v*4+k],weight=mesh.jointWeights[v*4+k];
        if(!(weight>1e-6))continue;
        const bone=resolve(source);if(bone!==source)remappedInfluences++;
        merged.set(bone,(merged.get(bone)||0)+weight);activeInfluenceCount++;
        if(bone!==source){const key=bones[source]?.name||('bone '+source);remapCounts.set(key,(remapCounts.get(key)||0)+1);}
      }
      const list=[...merged.entries()].map(([bone,weight])=>({bone,weight})).sort((a,b)=>b.weight-a.weight||a.bone-b.bone).slice(0,3);
      const sum=list.reduce((n,x)=>n+x.weight,0);if(!sum)throw new Error('mesh '+pi+' vertex '+v+' has no usable Ninja Skin weights');
      list.forEach((x,k)=>{jointIndices[v*3+k]=x.bone;jointWeights[v*3+k]=x.weight/sum;});
    }
    parts.push({partIndex:pi,vertexCount:vc,positions,normals,uvs:new Float32Array(mesh.uvs),indices:new Uint16Array(mesh.indices),jointIndices,jointWeights,material:mesh.material,name:mesh.name});
    vertexCount+=vc;triangleCount+=mesh.indexCount/3;
  }
  return {parts,vertexCount,triangleCount,palette,remappedInfluences,activeInfluenceCount,remapCounts:[...remapCounts.entries()].sort((a,b)=>b[1]-a[1]).map(([bone,count])=>({bone,count})),legacyOrientationCorrection:!!character.legacyOrientationCorrection};
}

export function sampleTwikkiRetargetPose({ninjaA,ninjaB,twikkiA,twikkiB,report,clipId=0,time=0.5,rotationMode='absolute-local'}) {
  if(!report?.bind?.corrections?.rows) throw new Error('run the Twikki skin/bind analysis before sampling poses');
  const ninja=readRig(ninjaA,ninjaB,NINJA.skeleton),twikki=readRig(twikkiA,twikkiB,TWIKKI.skeleton);
  const meta=ninja.anims.find(x=>String(x.name)===String(clipId));
  if(!meta) throw new Error('Ninja animation clip '+clipId+' was not found by its script-facing clip ID');
  if(!['absolute-local','bind-relative'].includes(rotationMode)) throw new Error('unknown rotation interpretation '+rotationMode);
  const decoded=decodeAnimationFrames(ninjaA,ninjaB,ninja,meta),sample=sampleDecodedFrames(decoded,time);
  const nBind=report.bind.ninja,tBind=report.bind.twikki;
  const sourceLocal=nBind.rest.map(m=>m.map(r=>r.slice()));
  for(let ch=0;ch<decoded.channels;ch++) {
    const bone=decoded.boneForChannel[ch],rest=nBind.rest[bone];
    if(bone===0) continue; // Root channel uses a special coordinate quaternion in the retail stream.
    const animated=quatToRow3(sample.rotations[ch]);
    const restRot=rest.slice(0,3).map(r=>r.slice(0,3));
    const rotation=rotationMode==='absolute-local'?animated:mul3(animated,restRot);
    const delta=sample.translations[ch];
    const translation=[rest[3][0]+delta[0],rest[3][1]+delta[1],rest[3][2]+delta[2]];
    sourceLocal[bone]=localFromRotationAndTranslation(rotation,translation);
  }
  const sourceWorld=new Array(ninja.count),visitingN=new Set();
  const getN=i=>{
    if(sourceWorld[i])return sourceWorld[i];
    if(i===0)return sourceWorld[i]=ROOT;
    if(visitingN.has(i))throw new Error('Ninja skeleton parent cycle at bone '+i);
    visitingN.add(i);sourceWorld[i]=mul4(sourceLocal[i],getN(ninja.bones[i].parent));visitingN.delete(i);return sourceWorld[i];
  };
  for(let i=0;i<ninja.count;i++)getN(i);
  const correctionByTwikki=new Map(report.bind.corrections.rows.map(row=>[row.from,row]));
  const targetWorld=new Array(twikki.count),visitingT=new Set();
  const getT=i=>{
    if(targetWorld[i])return targetWorld[i];
    if(visitingT.has(i))throw new Error('Twikki skeleton parent cycle at bone '+i);
    visitingT.add(i);
    const m=correctionByTwikki.get(i);
    if(m) targetWorld[i]=mul4(m.correction,sourceWorld[m.to]);
    else if(i===0) targetWorld[i]=ROOT;
    else targetWorld[i]=mul4(tBind.rest[i],getT(twikki.bones[i].parent));
    visitingT.delete(i);return targetWorld[i];
  };
  for(let i=0;i<twikki.count;i++)getT(i);
  const targetLocal=targetWorld.map((world,i)=>i===0?world:mul4(world,inv4(targetWorld[twikki.bones[i].parent])));
  let maxLocalReconstructionError=0,nonFinite=0,maxAbsCoordinate=0;
  for(let i=0;i<twikki.count;i++){
    const reconstructed=mul4(targetLocal[i],i===0?IDENTITY:targetWorld[twikki.bones[i].parent]);
    maxLocalReconstructionError=Math.max(maxLocalReconstructionError,matrixError(reconstructed,targetWorld[i]));
    for(const row of targetWorld[i])for(const value of row){if(!Number.isFinite(value))nonFinite++;maxAbsCoordinate=Math.max(maxAbsCoordinate,Math.abs(value));}
  }
  const rootBone=decoded.rootChannel>=0?decoded.boneForChannel[decoded.rootChannel]:null;
  return {clip:{id:String(meta.name),keys:meta.keys,channels:meta.channels,duration:meta.duration,rootChannel:meta.rootChannel,rootBone,rootTranslationOffset:rootBone===null?null:sample.translations[decoded.rootChannel].slice()},sample:{time:sample.time,keyBefore:sample.lo,keyAfter:sample.hi,interpolation:sample.alpha},rotationMode,sourceBones:ninja.bones,targetBones:twikki.bones,sourceWorld,targetWorld,targetLocal,metrics:{maxLocalReconstructionError,nonFinite,maxAbsCoordinate,mappedBones:correctionByTwikki.size,unmappedBones:twikki.count-correctionByTwikki.size}};
}


/**
 * Read-only inspection of the Ninja controller's Blend2 locomotion path and
 * its MovementDummy root channels. The values are extracted from the PC LCS
 * animation blocks and the Ninja entry script; this does not emulate engine
 * state or apply root motion to the preview.
 */
export function inspectTwikkiMovementController({ninjaA,ninjaB}) {
  const rig=readRig(ninjaA,ninjaB,NINJA.skeleton);
  const clipIds=[57,56,58,60,61,113];
  const rootTracks=[];
  for(const clipId of clipIds){
    const meta=rig.anims.find(x=>String(x.name)===String(clipId));
    if(!meta) continue;
    const decoded=decodeAnimationFrames(ninjaA,ninjaB,rig,meta);
    const rootChannel=decoded.rootChannel;
    const rootBone=rootChannel>=0?decoded.boneForChannel[rootChannel]:null;
    const translationEncoded=rootChannel>=0 && decoded.map[rootChannel]>=0;
    const raw=decoded.translations.map((v,i)=>({time:decoded.times[i],p:v[rootChannel]?.slice()||[0,0,0]}));
    const start=raw[0]?.p||[0,0,0],end=raw.at(-1)?.p||[0,0,0];
    const delta=end.map((x,i)=>x-start[i]);
    const min=[0,1,2].map(axis=>Math.min(...raw.map(x=>x.p[axis])));
    const max=[0,1,2].map(axis=>Math.max(...raw.map(x=>x.p[axis])));
    let pathLength=0;
    for(let i=1;i<raw.length;i++)pathLength+=Math.hypot(...raw[i].p.map((x,j)=>x-raw[i-1].p[j]));
    const q0=decoded.rotations[0]?.[rootChannel],q1=decoded.rotations.at(-1)?.[rootChannel];
    const dot=q0&&q1?Math.abs(q0.reduce((sum,x,i)=>sum+x*q1[i],0)):1;
    const rotationDeltaRadians=2*Math.acos(Math.max(-1,Math.min(1,dot)));
    const maxRotationExcursionRadians=Math.max(0,...decoded.rotations.map(row=>{
      const q=row[rootChannel];if(!q||!q0)return 0;
      const d=Math.abs(q.reduce((sum,x,i)=>sum+x*q0[i],0));
      return 2*Math.acos(Math.max(-1,Math.min(1,d)));
    }));
    const points=Array.from({length:17},(_,i)=>{
      const sample=sampleDecodedFrames(decoded,i/16),p=sample.translations[rootChannel]||[0,0,0];
      return {time:i/16,p:p.map((x,j)=>x-start[j])};
    });
    rootTracks.push({
      id:String(meta.name),keys:meta.keys,duration:meta.duration,channelCount:decoded.channels,
      rootChannel,rootBone,rootBoneName:rootBone===null?'unknown':rig.bones[rootBone]?.name||'unknown',
      channelMapValue:decoded.map[rootChannel],translationEncoded,
      start,end,delta,min,max,pathLength,rotationDeltaRadians,maxRotationExcursionRadians,
      points
    });
  }
  const cls={}; analyseStrats(ninjaA,ninjaB,cls);
  const ninjaClass=Object.values(cls).find(x=>x.name==='Ninja');
  const attachCalls=(ninjaClass?.parameters||[]).filter(x=>x.native==='Strat_SetAttachModel'&&x.scope==='entry').map(x=>({
    callOffset:x.call,argKind:x.args?.[0]?.valueKind??null,value:x.args?.[0]?.value??null,sourceOffset:x.args?.[0]?.source?.off??null,relocated:!!x.args?.[0]?.source?.relocated
  }));
  const blend2={
    playBlend2Clip:61,componentClipIds:[57,60],
    initA:[{clip:57,value:1},{clip:60,value:1}],
    node20:{clip:61,inputRegister:79,threshold:0.115,formula:[
      {when:'r79 > 0.115',value:'r79 / 0.115'},
      {when:'r79 <= 0.115 and global[32] < 0.332',value:'max(0.2, global[32] * 3.013)'},
      {when:'r79 <= 0.115 and global[32] >= 0.332',value:'1.0'}
    ]},
    specialMask:0x20000000,headingThreshold:1024,angleFullTurn:4096,smoothing:0.25,
    headingBranch:{
      condition:'abs(Math_AngleDiff(RotY, r90)) > 1024',
      wide:{sourceClip:57,targetA:'8 - Math_Sin(Math_AngleDiff(RotY, r90))',targetB:'Math_Sin(r95)',destinationB:61},
      narrow:{sourceClip:60,targetA:'8 - Math_Sin(Math_AngleDiff(RotY, r90))',targetB:'Math_Sin(r95)',destinationB:61},
      unresolvedRegisters:['r90 (second heading supplied to Math_AngleDiff)','r95 (input supplied to Math_Sin for B blend)']
    },
    specialBranch:{when:'(controllerFlags & 0x20000000) != 0',setB:[{clip:60,value:0},{clip:57,value:0},{clip:61,value:1}]},
    setACallOffsets:[0x4bc28c,0x4bc2a0,0x4bc2d0],
    node20CallOffsets:[0x4bc2f4,0x4bc334,0x4bc34c],
    notes:[
      'Anim_PlayBlend2(61) is called in the movement branch.',
      'Blend A is initialised to 1 for clip IDs 57 and 60.',
      'The branch chooses clip 57 or 60 as the current blend source based on the 1024-angle threshold.',
      'Blend updates use a 0.25 interpolation factor per controller evaluation.',
      'The target inputs held in registers r90 and r95 are not resolved here; the inspector must not invent them.',
      'The 0x20000000 flag branch sets B(60)=0, B(57)=0 and B(61)=1.'
    ]
  };
  return {rootBone:45,rootBoneName:rig.bones[45]?.name||'unknown',tracks:rootTracks,blend2,ninjaHeadSpawn:!!ninjaClass?.spawns?.includes('NinjaHead'),headSpawnSubroutine:ninjaClass?.subs?.find(x=>String(x.t?.[2]||'').includes('NinjaHead'))?.id||null,attachCalls};
}


/**
 * Build a virtual hybrid skeleton plan: retain the complete Ninja skeleton
 * (including every original bone index) and append Twikki-only finger/eyebrow
 * joints. This is a validated in-memory plan only; it does not write an LCS.
 */
export function buildTwikkiHybridRigPlan(report) {
  if(!report?.bind?.ninja?.world||!report?.bind?.twikki?.rest||!report?.skeletons?.ninja?.bones||!report?.skeletons?.twikki?.bones)
    throw new Error('run the Twikki rig and bind analysis before building the hybrid plan');
  const ninjaBones=report.skeletons.ninja.bones,twikkiBones=report.skeletons.twikki.bones;
  const twikkiToNinja=new Map(report.mappings.map(m=>[m.from,m.to]));
  const extraTwikki=[...report.unmappedFingers.map(b=>b.i),...report.eyebrows.map(b=>b.i)];
  const hybridIndexByTwikki=new Map();
  for(const [twikki,ninja] of twikkiToNinja)hybridIndexByTwikki.set(twikki,ninja);
  let next=ninjaBones.length;
  for(const twikki of extraTwikki)hybridIndexByTwikki.set(twikki,next++);
  if(hybridIndexByTwikki.size!==twikkiBones.length)throw new Error('hybrid plan does not account for every Twikki bone');
  if(new Set([...hybridIndexByTwikki.values()]).size!==twikkiBones.length)throw new Error('hybrid bone index collision detected');
  const bones=ninjaBones.map(b=>({index:b.i,name:b.name,parent:b.parent,source:'Ninja'}));
  for(const twikkiIndex of extraTwikki){
    const source=twikkiBones[twikkiIndex],parent=hybridIndexByTwikki.get(source.parent);
    if(parent===undefined)throw new Error('unmapped parent for Twikki extra bone '+twikkiIndex);
    bones.push({index:hybridIndexByTwikki.get(twikkiIndex),name:source.name+' [Twikki '+twikkiIndex+']',parent,source:'Twikki extra',twikkiIndex});
  }
  const world=report.bind.ninja.world.map(m=>m.map(r=>r.slice()));
  for(const twikkiIndex of extraTwikki){
    const source=twikkiBones[twikkiIndex],hybridIndex=hybridIndexByTwikki.get(twikkiIndex),parentHybrid=hybridIndexByTwikki.get(source.parent);
    world[hybridIndex]=mul4(report.bind.twikki.rest[twikkiIndex],world[parentHybrid]);
  }
  const ibm=world.map(inv4);let maxBindIdentityError=0;
  for(let i=0;i<world.length;i++)maxBindIdentityError=Math.max(maxBindIdentityError,matrixError(mul4(ibm[i],world[i]),IDENTITY));
  const parentErrors=[];
  for(const b of bones){if(b.index>=ninjaBones.length&&(b.parent<0||b.parent>=bones.length))parentErrors.push('invalid extra parent '+b.index);}
  if(parentErrors.length)throw new Error(parentErrors.join('; '));
  const palette=report.jointPalette.indices.map(twikkiIndex=>{
    const hybridIndex=hybridIndexByTwikki.get(twikkiIndex);
    if(hybridIndex===undefined)throw new Error('joint palette refers to unmapped Twikki bone '+twikkiIndex);
    return {twikkiIndex,hybridIndex,source:hybridIndex<ninjaBones.length?'existing Ninja bone':'appended Twikki bone'};
  });
  const partJoints=(report.meshSkinning?.parts||[]).map(part=>({partIndex:part.partIndex,twikkiBone:part.partBone,hybridBone:part.partBone===0xffff?0xffff:hybridIndexByTwikki.get(part.partBone)}));
  if(partJoints.some(x=>x.twikkiBone!==0xffff&&x.hybridBone===undefined))throw new Error('one or more model-part joints could not be remapped');
  const mappedRows=report.mappings.map(m=>({twikki:m.from,twikkiName:m.fromName,ninja:m.to,ninjaName:m.toName,parentMatch:m.parentMatch}));
  const extras=extraTwikki.map(i=>({twikki:i,name:twikkiBones[i].name,hybrid:hybridIndexByTwikki.get(i),parentTwikki:twikkiBones[i].parent,parentHybrid:hybridIndexByTwikki.get(twikkiBones[i].parent),fallback:i<=10||i>=14&&i<=16?'follows mapped hand with original local bind transform':'follows mapped head with original local bind transform'}));
  const protectedNinjaBones=[15,30,27,11,43,44,45].map(i=>({index:i,name:ninjaBones[i].name,preserved:true}));
  const cycles=[];for(const b of bones){let p=b.parent,seen=new Set([b.index]);while(p!==b.index&&p!==0){if(seen.has(p)){cycles.push(b.index);break;}seen.add(p);p=bones[p]?.parent??-1;if(p<0)break;}}
  if(cycles.length)throw new Error('hybrid skeleton parent cycle at '+cycles.join(','));
  return {baseNinjaBones:ninjaBones.length,appendedTwikkiBones:extraTwikki.length,totalBones:bones.length,bones,mappedRows,extras,palette,partJoints,protectedNinjaBones,hybridIndexByTwikki:Object.fromEntries(hybridIndexByTwikki),world,ibm,maxBindIdentityError,cycleCount:cycles.length,allTwikkiBonesMapped:hybridIndexByTwikki.size===twikkiBones.length,allPartJointsMapped:partJoints.every(x=>x.twikkiBone===0xffff||Number.isInteger(x.hybridBone))};
}

/**
 * Build a compact 46-bone player layout. The original Ninja bone names and
 * indices remain intact for script-driven attachments. Twikki's six finger
 * joints are assigned to the nearest unused same-hand Ninja finger-root by
 * bind-world position (provisional geometric mapping, not semantic naming).
 * Twikki eyebrow joints follow the Ninja head bone as rigid head attachments.
 * This is an in-memory compatibility plan; it does not serialize an LCS.
 */
export function buildTwikkiCompactPlayerRigPlan(report) {
  if(!report?.bind?.ninja?.world||!report?.bind?.ninja?.rest||!report?.bind?.twikki?.world||!report?.skeletons?.ninja?.bones||!report?.skeletons?.twikki?.bones||!report?.jointPalette?.indices||!report?.meshSkinning?.parts)
    throw new Error('run the Twikki model, skin, bind and mesh analysis before building the compact player plan');
  const ninjaBones=report.skeletons.ninja.bones,twikkiBones=report.skeletons.twikki.bones;
  if(ninjaBones.length!==46)throw new Error('compact player layout expects the inspected 46-bone Ninja rig, found '+ninjaBones.length);
  const map=new Map(report.mappings.map(m=>[m.from,m.to]));
  const fingerSpecs=[
    {twikki:8,side:'left',hand:15,candidates:[16,17,18,20,23]},
    {twikki:9,side:'left',hand:15,candidates:[16,17,18,20,23]},
    {twikki:10,side:'left',hand:15,candidates:[16,17,18,20,23]},
    {twikki:14,side:'right',hand:30,candidates:[31,32,33,35,38]},
    {twikki:15,side:'right',hand:30,candidates:[31,32,33,35,38]},
    {twikki:16,side:'right',hand:30,candidates:[31,32,33,35,38]}
  ];
  const used={left:new Set(),right:new Set()},fingerMappings=[];
  for(const spec of fingerSpecs){
    const p=report.bind.twikki.world[spec.twikki][3],parentMapped=map.get(twikkiBones[spec.twikki].parent);
    if(parentMapped!==spec.hand)throw new Error('Twikki finger '+spec.twikki+' is not parented to its expected Ninja hand');
    const candidates=spec.candidates.filter(i=>!used[spec.side].has(i)&&ninjaBones[i]?.parent===spec.hand);
    if(!candidates.length)throw new Error('no unused '+spec.side+' Ninja finger-root candidate remains for Twikki finger '+spec.twikki);
    const ranked=candidates.map(to=>{
      const q=report.bind.ninja.world[to][3];
      return {to,distance:Math.hypot(p[0]-q[0],p[1]-q[1],p[2]-q[2])};
    }).sort((a,b)=>a.distance-b.distance);
    const best=ranked[0];used[spec.side].add(best.to);map.set(spec.twikki,best.to);
    fingerMappings.push({twikki:spec.twikki,name:twikkiBones[spec.twikki].name,ninja:best.to,ninjaName:ninjaBones[best.to].name,side:spec.side,restWorldDistance:best.distance,method:'nearest unused same-hand finger-root in bind pose',confidence:'provisional geometric'});
  }
  const aliases=[18,19].map(twikki=>({twikki,name:twikkiBones[twikki].name,ninja:43,ninjaName:ninjaBones[43].name,method:'rigid head-follow alias',reason:'eyebrow joint has no independently animated Ninja counterpart'}));
  map.set(18,43);map.set(19,43);
  if(map.size!==twikkiBones.length)throw new Error('not every Twikki bone has a compact-player mapping');
  const primaryByNinja=new Map();
  for(const [twikki,ninja] of map){
    if(twikki===18||twikki===19)continue;
    if(primaryByNinja.has(ninja))throw new Error('compact player primary bone collision at Ninja bone '+ninja);
    primaryByNinja.set(ninja,twikki);
  }
  const world=new Array(ninjaBones.length),visiting=new Set();
  const getWorld=i=>{
    if(world[i])return world[i];
    if(visiting.has(i))throw new Error('compact player hierarchy cycle at Ninja bone '+i);
    visiting.add(i);
    const sourceTwikki=primaryByNinja.get(i);
    if(sourceTwikki!==undefined)world[i]=report.bind.twikki.world[sourceTwikki].map(row=>row.slice());
    else if(i===0)world[i]=ROOT.map(row=>row.slice());
    else world[i]=mul4(report.bind.ninja.rest[i],getWorld(ninjaBones[i].parent));
    visiting.delete(i);return world[i];
  };
  for(let i=0;i<ninjaBones.length;i++)getWorld(i);
  const local=world.map((m,i)=>i===0?m.map(row=>row.slice()):mul4(m,inv4(world[ninjaBones[i].parent])));
  const ibm=world.map(inv4);let maxBindIdentityError=0,maxMappedWorldError=0,maxLocalReconstructionError=0;
  for(let i=0;i<world.length;i++){
    maxBindIdentityError=Math.max(maxBindIdentityError,matrixError(mul4(ibm[i],world[i]),IDENTITY));
    const rebuilt=mul4(local[i],i===0?IDENTITY:world[ninjaBones[i].parent]);
    maxLocalReconstructionError=Math.max(maxLocalReconstructionError,matrixError(rebuilt,world[i]));
  }
  for(const [twikki,ninja] of map){if(twikki===18||twikki===19)continue;maxMappedWorldError=Math.max(maxMappedWorldError,matrixError(world[ninja],report.bind.twikki.world[twikki]));}
  const palette=report.jointPalette.indices.map(twikki=>({twikki,ninja:map.get(twikki),twikkiName:twikkiBones[twikki].name,ninjaName:ninjaBones[map.get(twikki)]?.name}));
  if(palette.some(x=>!Number.isInteger(x.ninja)||x.ninja<0||x.ninja>=ninjaBones.length))throw new Error('a Twikki joint-palette entry could not be mapped into the original Ninja skeleton');
  const partJoints=report.meshSkinning.parts.map(part=>({partIndex:part.partIndex,twikkiBone:part.partBone,ninjaBone:part.partBone===0xffff?0xffff:map.get(part.partBone)}));
  if(partJoints.some(x=>x.twikkiBone!==0xffff&&!Number.isInteger(x.ninjaBone)))throw new Error('a model-part joint could not be mapped into the compact player skeleton');
  const cycles=[];
  for(const b of ninjaBones){let parent=b.parent,seen=new Set([b.i]),guard=0;while(parent!==b.i&&parent!==0&&guard++<ninjaBones.length){if(seen.has(parent)){cycles.push(b.i);break;}seen.add(parent);parent=ninjaBones[parent]?.parent??-1;if(parent<0)break;}}
  if(cycles.length)throw new Error('compact player skeleton contains parent cycles: '+cycles.join(','));
  const mappingRows=[...report.mappings.map(x=>({twikki:x.from,twikkiName:x.fromName,ninja:x.to,ninjaName:x.toName,method:'named body/limb mapping',quality:x.parentMatch?'matching parent':'bind-corrected parent adjustment'})),...fingerMappings.map(x=>({...x,quality:'provisional geometric'})),...aliases.map(x=>({...x,quality:'head-follow alias'}))].sort((a,b)=>a.twikki-b.twikki);
  return {
    baseBones:ninjaBones.length,totalBones:ninjaBones.length,appendedBones:0,twikkiBoneCount:twikkiBones.length,uniqueTargetCount:primaryByNinja.size,
    bones:ninjaBones.map(b=>({i:b.i,index:b.i,name:b.name,parent:b.parent,source:primaryByNinja.has(b.i)?'Twikki retarget':'preserved Ninja attachment/controller bone',twikkiSource:primaryByNinja.get(b.i)??null})),
    twikkiToNinja:Object.fromEntries(map),primaryByNinja:Object.fromEntries(primaryByNinja),mappingRows,fingerMappings,aliases,
    palette,partJoints,world,local,ibm,maxBindIdentityError,maxMappedWorldError,maxLocalReconstructionError,
    cycleCount:cycles.length,allTwikkiBonesMapped:map.size===twikkiBones.length,allPaletteEntriesMapped:palette.length===report.jointPalette.indices.length,
    allPartJointsMapped:partJoints.every(x=>x.twikkiBone===0xffff||Number.isInteger(x.ninjaBone)),
    preservedNinjaBoneCount:ninjaBones.length-primaryByNinja.size,
    constraints:['Finger assignments are nearest-position, same-hand geometric matches; semantic finger labels are unverified.','Eyebrow parts follow the head and do not retain independent brow animation.','This is an in-memory rig and pose plan; the game LCS skeleton/model/skin/script have not been written.']
  };
}

/**
 * Compile one retargeted Twikki pose into the compact original 46-bone Ninja
 * hierarchy. Mapped body joints use the Twikki retargeted world matrices;
 * every otherwise-unused Ninja bone keeps its sampled Ninja local transform
 * relative to the compact parent, preserving attachment/controller indices.
 */
export function compileTwikkiCompactPlayerPose({report,plan,retargetPose}) {
  if(!plan?.world||!plan?.primaryByNinja||!retargetPose?.sourceWorld||!retargetPose?.targetWorld)throw new Error('compact player plan and a sampled retarget pose are required');
  const bones=plan.bones,primary=new Map(Object.entries(plan.primaryByNinja).map(([i,t])=>[Number(i),Number(t)]));
  const world=new Array(bones.length),visiting=new Set();
  const getWorld=i=>{
    if(world[i])return world[i];
    if(visiting.has(i))throw new Error('compact animated hierarchy cycle at bone '+i);
    visiting.add(i);
    const twikki=primary.get(i);
    if(twikki!==undefined)world[i]=retargetPose.targetWorld[twikki].map(row=>row.slice());
    else if(i===0)world[i]=ROOT.map(row=>row.slice());
    else {
      const parent=bones[i].parent;
      const sourceLocal=mul4(retargetPose.sourceWorld[i],inv4(retargetPose.sourceWorld[parent]));
      world[i]=mul4(sourceLocal,getWorld(parent));
    }
    visiting.delete(i);return world[i];
  };
  for(let i=0;i<bones.length;i++)getWorld(i);
  const local=world.map((m,i)=>i===0?m.map(row=>row.slice()):mul4(m,inv4(world[bones[i].parent])));
  let maxLocalReconstructionError=0,maxMappedWorldError=0,nonFinite=0;
  for(let i=0;i<world.length;i++){
    maxLocalReconstructionError=Math.max(maxLocalReconstructionError,matrixError(mul4(local[i],i===0?IDENTITY:world[bones[i].parent]),world[i]));
    for(const row of world[i])for(const x of row)if(!Number.isFinite(x))nonFinite++;
  }
  for(const [target,twikki] of primary)maxMappedWorldError=Math.max(maxMappedWorldError,matrixError(world[target],retargetPose.targetWorld[twikki]));
  return {clip:retargetPose.clip,sample:retargetPose.sample,bones,world46:world,local46:local,sourceWorld:retargetPose.sourceWorld,twikkiWorld:retargetPose.targetWorld,metrics:{maxLocalReconstructionError,maxMappedWorldError,nonFinite,preservedNinjaBones:plan.preservedNinjaBoneCount,retargetedTwikkiBones:primary.size}};
}

/** Remap every active Twikki vertex influence into the compact Ninja index space. */
export function remapTwikkiMeshToCompactPlayer(prepared,plan) {
  if(!prepared?.parts?.length||!plan?.twikkiToNinja)throw new Error('prepared Twikki mesh and compact player plan are required');
  const parts=prepared.parts.map(part=>{
    const joints=part.jointIndices.slice();
    for(let i=0;i<joints.length;i++)if(part.jointWeights[i]>0){const mapped=plan.twikkiToNinja[joints[i]];if(!Number.isInteger(mapped))throw new Error('mesh influence for Twikki bone '+joints[i]+' has no compact player target');joints[i]=mapped;}
    const partBone=part.partBone===0xffff?0xffff:plan.twikkiToNinja[part.partBone];
    if(part.partBone!==0xffff&&!Number.isInteger(partBone))throw new Error('model part '+part.partIndex+' has no compact joint target');
    return {...part,jointIndices:joints,partBone};
  });
  return {...prepared,parts};
}

/** Audit the actual Ninja child scripts that attach equipment/effects to bones. */
export function inspectTwikkiPlayerAttachments({ninjaA,ninjaB}) {
  const rig=readRig(ninjaA,ninjaB,NINJA.skeleton),classes={};analyseStrats(ninjaA,ninjaB,classes);
  const ninja=Object.values(classes).find(c=>c.name==='Ninja');
  if(!ninja)throw new Error('Ninja player class was not found in 9-95.LCS');
  const spawned=new Set(ninja.spawns||[]),rows=[];
  const normalize=s=>String(s||'').toLowerCase().replace(/[^a-z0-9]/g,'');
  for(const cls of Object.values(classes)){
    if(!spawned.has(cls.name)&&cls.name!=='Ninja')continue;
    for(const call of cls.parameters||[])if(call.native==='Strat_AttachToBone'){
      const arg=call.args?.[1],value=arg?.value??null;
      let resolution='numeric/index argument';
      if(arg?.valueKind==='s'){
        const exact=rig.bones.find(b=>normalize(b.name)===normalize(value));
        const prefix=exact?null:rig.bones.find(b=>normalize(b.name).startsWith(normalize(value))||normalize(value).startsWith(normalize(b.name)));
        resolution=exact?'exact bone-name match':prefix?'prefix/truncation-like name match':'external or unresolved name';
      }
      rows.push({className:cls.name,scope:call.scope,callOffset:call.call,argumentKind:arg?.valueKind??'unknown',argument:value,resolution,sourceOffset:arg?.source?.off??null});
    }
  }
  const headSpawn=(ninja.parameters||[]).find(p=>p.native==='Strat_Spawn'&&p.scope==='sub_3'&&p.args?.[0]?.value==='NinjaHead');
  const headClass=Object.values(classes).find(c=>c.name==='NinjaHead');
  const modelCalls=(ninja.parameters||[]).filter(p=>p.native==='Strat_SetAttachModel'&&p.scope==='entry').map(p=>({callOffset:p.call,argumentKind:p.args?.[0]?.valueKind??'unknown',value:p.args?.[0]?.value??null,sourceOffset:p.args?.[0]?.source?.off??null,relocated:!!p.args?.[0]?.source?.relocated}));
  return {
    spawnedChildClasses:[...spawned].sort(),boneAttachCallCount:rows.length,rows,
    head:{spawnCallOffset:headSpawn?.call??null,classReferenceOffset:headSpawn?.args?.[0]?.source?.off??null,subroutine:headSpawn?.scope??null,spawned:!!headSpawn,attachCalls:(headClass?.parameters||[]).filter(p=>p.native==='Strat_AttachToBone').map(p=>({scope:p.scope,callOffset:p.call,bone:p.args?.[1]?.value??null}))},
    modelAttachCalls:modelCalls,modelAttachNonNull:modelCalls.filter(x=>x.argumentKind==='p').length,modelAttachClear:modelCalls.filter(x=>x.argumentKind!=='p'||x.value===0).length,
    policy:{keepNinjaBoneNamesAndIndices:true,suppressNinjaHeadOnlyInDisposableTwikkiVariant:true,originalScriptPatchApplied:false}
  };
}

export function analyseTwikkiCharacter({ ninjaA, ninjaB, twikkiA, twikkiB, EC }) {
  const ninja=readRig(ninjaA,ninjaB,NINJA.skeleton), twikki=readRig(twikkiA,twikkiB,TWIKKI.skeleton);
  const nd=EC.parseModels(ninjaA,ninjaB), td=EC.parseModels(twikkiA,twikkiB);
  const model=(td.modelGroups||[]).find(g=>g.descriptor===TWIKKI.modelDescriptor && String(g.name).toLowerCase()==='twikki');
  const ninjaModel=(nd.modelGroups||[]).find(g=>g.descriptor===NINJA.modelDescriptor && String(g.name).toLowerCase()==='ninja');
  if (!model) throw new Error('could not resolve Twikki model descriptor '+h(TWIKKI.modelDescriptor));
  if (!ninjaModel) throw new Error('could not resolve Ninja model descriptor '+h(NINJA.modelDescriptor));
  const imp=fixups(twikkiB), d=new DataView(twikkiA.buffer,twikkiA.byteOffset,twikkiA.byteLength), U=o=>d.getUint32(o,true), U16=o=>d.getUint16(o,true);
  const modelExValid=imp.rel.has(TWIKKI.modelEx) && U(TWIKKI.modelEx)!==0;
  const paletteCount=U(TWIKKI.jointTable+4), palettePtr=imp.rel.has(TWIKKI.jointTable+8)?U(TWIKKI.jointTable+8):null;
  if (!modelExValid) throw new Error('Twikki modelEx table reference is not relocated at '+h(TWIKKI.modelEx));
  if (paletteCount<1 || paletteCount>64 || palettePtr===null || palettePtr+paletteCount*2>twikkiA.length) throw new Error('Twikki joint-index table is invalid');
  const palette=Array.from({length:paletteCount},(_,i)=>U16(palettePtr+i*2));
  if (palette.some(i=>i>=twikki.bones.length)) throw new Error('Twikki joint-index table refers to a bone outside its skeleton');

  const ninjaClasses={}, twikkiClasses={};
  analyseStrats(ninjaA,ninjaB,ninjaClasses); analyseStrats(twikkiA,twikkiB,twikkiClasses);
  const ninjaClass=Object.values(ninjaClasses).find(c=>c.name==='Ninja');
  const twikkiEntry=Object.values(twikkiClasses).find(c=>c.name==='Guardian_Twikki');
  const guardian=Object.values(twikkiClasses).find(c=>c.name==='Guardian');
  const ninjaHeadSpawn=!!ninjaClass?.spawns?.includes('NinjaHead');
  const guardianUsesModelArg0=!!guardian?.parameters?.some(p=>p.native==='Strat_SetModelEx' && p.scope==='entry' && p.args?.[0]?.valueKind==='y' && p.args?.[0]?.value===0);
  const guardianUsesSkeletonArg1=!!guardian?.parameters?.some(p=>p.native==='Strat_SetSkeleton' && p.scope==='entry' && p.args?.[0]?.valueKind==='y' && p.args?.[0]?.value===1);
  const twikkiSpawnsGuardian=!!twikkiEntry?.spawns?.includes('Guardian');

  const nBy=new Map(ninja.bones.map(b=>[b.i,b])), tBy=new Map(twikki.bones.map(b=>[b.i,b]));
  const map=new Map(boneMap.map(([a,b])=>[a,b]));
  const mappings=boneMap.map(([from,to,label])=>{
    const a=tBy.get(from), z=nBy.get(to), mappedParent=map.get(a.parent);
    const parentMatch=mappedParent===z.parent;
    const hint=nameHints.find(x=>x[0]===from)?.[2]||null;
    return {from,to,label,fromName:a.name,toName:z.name,parentMatch,hint};
  });
  const paletteRows=palette.map(i=>{
    const m=mappings.find(x=>x.from===i), b=tBy.get(i);
    return {index:i,name:b.name,mapped:!!m,target:m?.to??null,quality:!m?'unmapped':m.parentMatch?'direct':'parent-adjustment'};
  });
  const unmappedFingers=[8,9,10,14,15,16].map(i=>tBy.get(i));
  const eyebrows=[18,19].map(i=>tBy.get(i));
  const attachmentNames=['Bip01 L Hand','Bip01 R Hand','Bip01 L Foot','Bip01 R Foot'];
  const twikkiNames=new Set(twikki.bones.map(b=>b.name.toLowerCase()));
  const guardianAttachmentMismatch=attachmentNames.filter(n=>!twikkiNames.has(n.toLowerCase()));

  const twikkiSkin=readSkin(twikkiA,twikkiB,TWIKKI.skin,twikki,model);
  const ninjaSkin=readSkin(ninjaA,ninjaB,NINJA.skin,ninja,ninjaModel);
  const twikkiBind=analyseBind(twikkiA,twikki), ninjaBind=analyseBind(ninjaA,ninja);
  const animationValidation={ninja:validateAnimationSet(ninjaA,ninjaB,ninja,'Ninja'),twikki:validateAnimationSet(twikkiA,twikkiB,twikki,'Twikki')};
  const corrections=deriveCorrections(ninjaBind,twikkiBind,ninja,twikki,mappings);
  const ninjaAttachModelCalls=(ninjaClass?.parameters||[]).filter(p=>p.native==='Strat_SetAttachModel'&&p.scope==='entry').map(p=>({call:p.call,argKind:p.args?.[0]?.valueKind??null,value:p.args?.[0]?.value??null,sourceOffset:p.args?.[0]?.source?.off??null,relocated:!!p.args?.[0]?.source?.relocated}));
  const attachment={
    ninjaAttachModelCalls,
    ninjaHeadSpawnSubroutine:ninjaClass?.subs?.find(x=>String(x.t?.[2]||'').includes('NinjaHead'))?.id||null,
    guardianSpawn:twikkiSpawnsGuardian,
    guardianAttachModelOffset:0x262e80,
    guardianAttachModelDescriptor:0x208980,
    guardianAttachModelName:'Sphere_In',
    guardianModelExOffset:0x262e70,
    guardianModelDescriptor:TWIKKI.modelDescriptor,
    guardianSkinOffset:TWIKKI.skin,
    guardianSkeletonOffset:TWIKKI.skeleton,
    guardianUsesModelArg0,guardianUsesSkeletonArg1
  };
  const renderParts=model.parts.map((part,index)=>{
    const mesh=td.find(m=>m.off===part.m&&m.poff===part.p);
    if(!mesh)throw new Error('Twikki render mesh '+index+' could not be paired with part '+h(part.p));
    return {...part,index,mesh};
  });
  return {
    source:{ninja:'09.vol / 9-95.LCS',twikki:'30.vol / 30-00.LCS'},
    ninja:{off:ninja.off,bones:ninja.count,animations:ninja.anims.length,root:ninja.root,clips:ninja.anims},
    twikki:{off:twikki.off,bones:twikki.count,animations:twikki.anims.length,root:twikki.root,clips:twikki.anims},
    skeletons:{ninja:{bones:ninja.bones},twikki:{bones:twikki.bones}},
    model:{descriptor:TWIKKI.modelDescriptor,modelEx:TWIKKI.modelEx,parts:model.parts.length,name:model.name,kind:model.kind,source:model.source,vertexCount:twikkiSkin.vertexCount,renderParts},
    jointPalette:{count:paletteCount,offset:palettePtr,indices:palette,rows:paletteRows},
    mappings,unmappedFingers,eyebrows,
    skin:{twikki:twikkiSkin,ninja:ninjaSkin},
    animationValidation,
    bind:{twikki:twikkiBind,ninja:ninjaBind,corrections},
    attachment,
    controller:{ninjaHeadSpawn,twikkiEntrySpawnsGuardian:twikkiSpawnsGuardian,guardianUsesModelArg0,guardianUsesSkeletonArg1,guardianAttachmentMismatch},
    verdict:{directSkeletonCompatible:false,retargetCandidate:true,exactParentMappings:mappings.filter(x=>x.parentMatch).length,parentAdjustments:mappings.filter(x=>!x.parentMatch).length,unmappedPaletteBones:paletteRows.filter(x=>!x.mapped).length},
  };
}

function fmt(n, digits=6) { return Number(n).toFixed(digits); }


/**
 * Build a complete per-vertex Twikki skin assignment. The skin object directly
 * covers 630 rendered vertex instances; the remaining 1,695 are consistently
 * assigned by the model-part joint field at +0x3c. Every skin match agrees with
 * that part joint, and the three 0xffff sentinel parts are fully skin-covered.
 */
export function prepareTwikkiDeformableMesh({twikkiA,report}) {
  if(!report?.skin?.twikki?.records?.length || !report?.bind?.twikki?.ibm?.length) throw new Error('run the Twikki skin/bind analysis before preparing the mesh');
  const d=new DataView(twikkiA.buffer,twikkiA.byteOffset,twikkiA.byteLength),U16=o=>d.getUint16(o,true);
  const skinByKey=new Map(),recordKeys=new Set(),usedKeys=new Set();
  for(const rec of report.skin.twikki.records){
    if(!Array.isArray(rec.active)||!rec.active.length) throw new Error('skin record '+rec.key+' has no active bone influence');
    const signature=rec.active.map(x=>x.bone+':'+x.weight.toFixed(6)).sort().join('|');
    const previous=skinByKey.get(rec.key);
    if(previous && previous.signature!==signature) throw new Error('conflicting skin records for vertex key '+rec.key);
    if(!previous) skinByKey.set(rec.key,{signature,active:rec.active.map(x=>({bone:x.bone,weight:x.weight}))});
    recordKeys.add(rec.key);
  }
  const out=[];let vertexCount=0,skinMatched=0,rigidAttached=0,triangleCount=0,unresolved=0,boneMismatches=0,missingTexture=0;
  for(let partIndex=0;partIndex<report.model.renderParts.length;partIndex++){
    const entry=report.model.renderParts[partIndex],M=entry.mesh,p=entry.p;
    if(!M||!M.pos||!M.nrm||!M.uv||!M.idx) throw new Error('Twikki model part '+partIndex+' has incomplete position/normal/UV/index data');
    const nv=M.pos.length/3;
    if(!Number.isInteger(nv)||!nv||M.nrm.length!==nv*3||M.uv.length!==nv*2) throw new Error('Twikki model part '+partIndex+' has inconsistent vertex arrays');
    if(M.idx.length%3) throw new Error('Twikki model part '+partIndex+' index count is not a triangle list');
    let maxIndex=0;for(const ix of M.idx){if(ix>=nv)throw new Error('Twikki model part '+partIndex+' index '+ix+' exceeds '+nv+' vertices');if(ix>maxIndex)maxIndex=ix;}
    const partBone=U16(p+0x3c),validPartBone=partBone!==0xffff&&partBone<report.twikki.bones;
    const jointIndices=new Uint16Array(nv*3),jointWeights=new Float32Array(nv*3),sources=new Uint8Array(nv);
    let partSkin=0,partRigid=0;
    for(let v=0;v<nv;v++){
      const k=vecKey([M.pos[3*v],M.pos[3*v+1],M.pos[3*v+2],M.nrm[3*v],M.nrm[3*v+1],M.nrm[3*v+2]]);
      const rec=skinByKey.get(k);
      let influences;
      if(rec){
        influences=rec.active;
        usedKeys.add(k);partSkin++;skinMatched++;
        if(validPartBone && influences.some(x=>x.bone!==partBone)){boneMismatches++;throw new Error(`part ${partIndex} vertex ${v}: skin palette bone disagrees with part joint ${partBone}`);}
        sources[v]=1;
      }else if(validPartBone){
        influences=[{bone:partBone,weight:1}];partRigid++;rigidAttached++;sources[v]=2;
      }else{
        unresolved++;throw new Error(`part ${partIndex} vertex ${v} has no skin record and no valid part-joint fallback`);
      }
      if(influences.length>3) throw new Error('vertex has more than three active skin influences');
      const sum=influences.reduce((a,x)=>a+x.weight,0);
      if(Math.abs(sum-1)>0.001) throw new Error(`part ${partIndex} vertex ${v} skin weights sum to ${sum}`);
      for(let j=0;j<influences.length;j++){
        const x=influences[j];if(!Number.isInteger(x.bone)||x.bone<0||x.bone>=report.twikki.bones||!Number.isFinite(x.weight)||x.weight<0)throw new Error('invalid joint influence on part '+partIndex+' vertex '+v);
        jointIndices[v*3+j]=x.bone;jointWeights[v*3+j]=x.weight;
      }
    }
    if(!M.idx.length) throw new Error('Twikki model part '+partIndex+' has no triangles');
    if(!M.tex?.rgba||!M.tex.w||!M.tex.h) missingTexture++;
    vertexCount+=nv;triangleCount+=M.idx.length/3;
    out.push({partIndex,partOffset:p,mesh:M,vertexCount:nv,partBone,skinMatched:partSkin,rigidAttached:partRigid,jointIndices,jointWeights,sources,indices:M.idx,positions:M.pos,normals:M.nrm,uvs:M.uv});
  }
  const unusedSkinKeys=[...recordKeys].filter(k=>!usedKeys.has(k));
  if(unusedSkinKeys.length) throw new Error(unusedSkinKeys.length+' unique skin position/normal keys did not match any Twikki model vertex');
  if(vertexCount!==report.skin.twikki.vertexCount) throw new Error('model vertex total changed: '+vertexCount+' vs expected '+report.skin.twikki.vertexCount);
  if(skinMatched!==report.skin.twikki.matchedVertices) throw new Error('skin-matched vertex count changed: '+skinMatched+' vs expected '+report.skin.twikki.matchedVertices);
  if(boneMismatches||unresolved) throw new Error('Twikki mesh has unresolved joint ownership');
  return {parts:out,vertexCount,triangleCount,skinMatched,rigidAttached,unresolved,boneMismatches,missingTexture,skinRecordCount:report.skin.twikki.recordCount,uniqueSkinKeys:recordKeys.size,unusedSkinKeys:unusedSkinKeys.length};
}

function transformPointRow(p,m){return [p[0]*m[0][0]+p[1]*m[1][0]+p[2]*m[2][0]+m[3][0],p[0]*m[0][1]+p[1]*m[1][1]+p[2]*m[2][1]+m[3][1],p[0]*m[0][2]+p[1]*m[1][2]+p[2]*m[2][2]+m[3][2]];}
function invert3(m){
  const a=m[0][0],b=m[0][1],c=m[0][2],d=m[1][0],e=m[1][1],f=m[1][2],g=m[2][0],h=m[2][1],i=m[2][2];
  const A=e*i-f*h,B=c*h-b*i,C=b*f-c*e,D=f*g-d*i,E=a*i-c*g,F=c*d-a*f,G=d*h-e*g,H=b*g-a*h,I=a*e-b*d,det=a*A+b*D+c*G;
  if(!Number.isFinite(det)||Math.abs(det)<1e-10) throw new Error('singular skinning normal matrix');
  const q=1/det;return [[A*q,B*q,C*q],[D*q,E*q,F*q],[G*q,H*q,I*q]];
}
function normalMatrixRow(m){return invert3(m.slice(0,3).map(r=>r.slice(0,3)));}
function transformNormalRow(n,inv){
  const x=n[0]*inv[0][0]+n[1]*inv[0][1]+n[2]*inv[0][2],y=n[0]*inv[1][0]+n[1]*inv[1][1]+n[2]*inv[1][2],z=n[0]*inv[2][0]+n[1]*inv[2][1]+n[2]*inv[2][2],len=Math.hypot(x,y,z)||1;
  return [x/len,y/len,z/len];
}

/** CPU linear-blend skinning in the same row-vector convention as the bind data. */
export function deformTwikkiMeshParts(prepared,bindInverse,targetWorld){
  if(!prepared?.parts?.length||!Array.isArray(bindInverse)||!Array.isArray(targetWorld))throw new Error('prepared Twikki mesh, inverse-bind matrices and target pose are required');
  const maxBone=Math.max(...prepared.parts.flatMap(p=>Array.from(p.jointIndices).filter((v,i)=>p.jointWeights[i]>0)));
  if(maxBone>=bindInverse.length||maxBone>=targetWorld.length)throw new Error('mesh references a bone outside the supplied pose');
  const skinMatrices=bindInverse.map((ibm,i)=>mul4(ibm,targetWorld[i])),normalMatrices=skinMatrices.map(normalMatrixRow);
  const output=[];let maxAbsPosition=0,maxAbsNormal=0,maxDisplacement=0,nonFinite=0;
  for(const part of prepared.parts){
    const pos=new Float32Array(part.positions.length),nrm=new Float32Array(part.normals.length),nv=part.vertexCount;
    for(let v=0;v<nv;v++){
      const sourcePos=[part.positions[3*v],part.positions[3*v+1],part.positions[3*v+2]],sourceNrm=[part.normals[3*v],part.normals[3*v+1],part.normals[3*v+2]];
      let px=0,py=0,pz=0,nx=0,ny=0,nz=0,sum=0;
      for(let j=0;j<3;j++){
        const w=part.jointWeights[v*3+j];if(w<=0)continue;
        const bone=part.jointIndices[v*3+j],tp=transformPointRow(sourcePos,skinMatrices[bone]),tn=transformNormalRow(sourceNrm,normalMatrices[bone]);
        px+=tp[0]*w;py+=tp[1]*w;pz+=tp[2]*w;nx+=tn[0]*w;ny+=tn[1]*w;nz+=tn[2]*w;sum+=w;
      }
      if(sum<=0)throw new Error('vertex '+v+' has no active skin weights');
      const nl=Math.hypot(nx,ny,nz)||1;nx/=nl;ny/=nl;nz/=nl;
      const o=v*3;pos[o]=px/sum;pos[o+1]=py/sum;pos[o+2]=pz/sum;nrm[o]=nx;nrm[o+1]=ny;nrm[o+2]=nz;
      const displacement=Math.hypot(pos[o]-sourcePos[0],pos[o+1]-sourcePos[1],pos[o+2]-sourcePos[2]);maxDisplacement=Math.max(maxDisplacement,displacement);
      for(const value of [pos[o],pos[o+1],pos[o+2],nrm[o],nrm[o+1],nrm[o+2]]){if(!Number.isFinite(value))nonFinite++;maxAbsPosition=Math.max(maxAbsPosition,Math.abs(value));}
      maxAbsNormal=Math.max(maxAbsNormal,Math.abs(nx),Math.abs(ny),Math.abs(nz));
    }
    output.push({partIndex:part.partIndex,positions:pos,normals:nrm});
  }
  return {parts:output,metrics:{maxAbsPosition,maxAbsNormal,maxDisplacement,nonFinite,vertexCount:prepared.vertexCount,triangleCount:prepared.triangleCount,skinMatched:prepared.skinMatched,rigidAttached:prepared.rigidAttached}};
}

// Generic alias used by custom Ninja character previews; the original exported
// name is retained for the existing Twikki analysis/tests.
export const deformSkinnedMeshParts = deformTwikkiMeshParts;

export function validateTwikkiMeshBindPose(prepared,report){
  const result=deformTwikkiMeshParts(prepared,report.bind.twikki.ibm,report.bind.twikki.world);
  let maxPositionResidual=0,maxNormalResidual=0;
  for(let i=0;i<prepared.parts.length;i++){
    const src=prepared.parts[i],dst=result.parts[i];
    for(let j=0;j<src.positions.length;j++)maxPositionResidual=Math.max(maxPositionResidual,Math.abs(src.positions[j]-dst.positions[j]));
    for(let j=0;j<src.normals.length;j++)maxNormalResidual=Math.max(maxNormalResidual,Math.abs(src.normals[j]-dst.normals[j]));
  }
  return {maxPositionResidual,maxNormalResidual,metrics:result.metrics};
}


/**
 * Analyse a native retail humanoid ModelEx/Skin/skeleton triplet as a possible
 * source for the main Ninja player. The report intentionally uses the legacy
 * Twikki-compatible internal shape so the proven vertex/normal/Skin matcher and
 * bind-pose validator can be reused without changing the Twikki path.
 */
export function analyseNativeCharacterRig({ninjaA,ninjaB,ninjaSkeleton=NINJA.skeleton,sourceA,sourceB,modelEx,descriptor,skin,skeleton,label='native character',EC}) {
  if(!EC?.parseModels) throw new Error('editor model parser is unavailable');
  const nd=new DataView(ninjaA.buffer,ninjaA.byteOffset,ninjaA.byteLength),sd=new DataView(sourceA.buffer,sourceA.byteOffset,sourceA.byteLength);
  const nU=o=>nd.getUint32(o,true),sU=o=>sd.getUint32(o,true);
  const sourceFix=fixups(sourceB),targetFix=fixups(ninjaB);
  if(!Number.isInteger(modelEx)||modelEx<0||modelEx+8>sourceA.length||!sourceFix.rel.has(modelEx)||!sourceFix.rel.has(modelEx+4))
    throw new Error(label+': ModelEx pointer is not a valid relocated native object');
  if(sU(modelEx)!==descriptor||sU(modelEx+4)!==skin)
    throw new Error(label+': ModelEx does not point to the expected descriptor/Skin pair');
  if(!Number.isInteger(descriptor)||descriptor<0||descriptor+8>sourceA.length||!Number.isInteger(skin)||skin<0||skin+0x20>sourceA.length)
    throw new Error(label+': model descriptor or Skin header is outside the source LCS');
  if(!sourceFix.rel.has(skeleton+0x1c)||!sourceFix.rel.has(skeleton+0x18)||!sourceFix.rel.has(skeleton+0x30))
    throw new Error(label+': source skeleton arrays are not fully relocated');
  const ninja=readRig(ninjaA,ninjaB,ninjaSkeleton),source=readRig(sourceA,sourceB,skeleton);
  const models=EC.parseModels(sourceA,sourceB),group=(models.modelGroups||[]).find(g=>g.descriptor===descriptor);
  if(!group||!Array.isArray(group.parts)||!group.parts.length)throw new Error(label+': could not resolve the native render-part group at '+h(descriptor));
  const skinData=readSkin(sourceA,sourceB,skin,source,group);
  if(skinData.invalidSlots||skinData.badWeights||skinData.badSums||skinData.zeroInfluence)
    throw new Error(label+': source Skin data has invalid slots, weights or unweighted records');
  if(skinData.unusedSkinKeys!==undefined&&skinData.unusedSkinKeys)throw new Error(label+': source Skin table contains unmatched vertices');
  const renderParts=group.parts.map((part,index)=>{
    const mesh=models.find(m=>m.off===part.m&&m.poff===part.p);
    if(!mesh)throw new Error(label+': render part '+index+' could not be paired with its parsed mesh');
    const partBone=sd.getUint16(part.p+0x3c,true);
    if(partBone!==0xffff&&partBone>=source.count)throw new Error(label+': part '+index+' refers to source bone '+partBone+' outside its skeleton');
    if(!mesh.pos?.length||!mesh.nrm?.length||!mesh.uv?.length||!mesh.idx?.length)
      throw new Error(label+': render part '+index+' has incomplete geometry');
    return {...part,index,partBone,mesh};
  });
  const ninjaBind=analyseBind(ninjaA,ninja),sourceBind=analyseBind(sourceA,source);
  if(!Number.isFinite(sourceBind.maxIdentityError)||sourceBind.maxIdentityError>1e-3)
    throw new Error(label+': source rest/inverse-bind data does not reconstruct its bind pose (error '+sourceBind.maxIdentityError+')');
  const report={
    source:{label,modelEx,descriptor,skin,skeleton},
    ninja:{off:ninja.off,bones:ninja.count,animations:ninja.anims.length,root:ninja.root,clips:ninja.anims},
    twikki:{off:source.off,bones:source.count,animations:source.anims.length,root:source.root,clips:source.anims},
    skeletons:{ninja:{bones:ninja.bones},twikki:{bones:source.bones}},
    model:{descriptor,modelEx,parts:renderParts.length,name:group.name,kind:group.kind,source:group.source,rootDetails:group.rootDetails||[],vertexCount:skinData.vertexCount,renderParts},
    jointPalette:{count:skinData.paletteCount,offset:skinData.palettePtr,indices:skinData.palette},
    skin:{twikki:skinData},
    bind:{ninja:ninjaBind,twikki:sourceBind}
  };
  report.meshSkinning=prepareTwikkiDeformableMesh({twikkiA:sourceA,report});
  report.bindPose=validateTwikkiMeshBindPose(report.meshSkinning,report);
  if(report.bindPose.maxPositionResidual>1e-5||report.bindPose.maxNormalResidual>1e-5||report.bindPose.metrics?.nonFinite)
    throw new Error(label+': native mesh does not reconstruct its source bind pose');
  report.source.vertices=report.meshSkinning.vertexCount;
  report.source.triangles=report.meshSkinning.triangleCount;
  report.source.parts=renderParts.length;
  report.source.paletteEntries=skinData.paletteCount;
  report.source.skinRecords=skinData.recordCount;
  return report;
}

const NINJA_FINGER_ROOTS=Object.freeze({15:[23,20,18,17,16],30:[38,35,33,32,31]});
const NINJA_FINGER_CHILD=Object.freeze({23:25,20:24,18:22,17:21,16:19,38:40,35:39,33:37,32:36,31:34});
function nativeBoneSide(name){
  const n=String(name||'').toLowerCase();
  if(/(?:^|\s)l\s+(?:upper|uppe|upp|up|clavicle|clav|fore|for|hand|han|finger|fing|thigh|thig|calf|cal|foot|foo|toe)/.test(n))return 'left';
  if(/(?:^|\s)r\s+(?:upper|uppe|upp|up|clavicle|clav|fore|for|hand|han|finger|fing|thigh|thig|calf|cal|foot|foo|toe)/.test(n))return 'right';
  return null;
}
function nativeBoneRole(name,bone,parentMapped){
  const n=String(name||'').toLowerCase(),side=nativeBoneSide(n);
  if(n.includes('pelvi'))return 2;
  if(/spine\s*1/.test(n))return 7;
  if(n.includes('spine'))return parentMapped===6?7:6;
  if(n.includes('neck'))return 42;
  if(n.includes('head'))return 43;
  if(side==='left'){
    if(n.includes('clavicle'))return 5;
    if(n.includes('upper')||n.includes('uppe')||n.includes('upp')||n.includes('upperar'))return 13;
    if(n.includes('fore'))return 14;
    if(n.includes('hand')||n.includes('han'))return 15;
    if(n.includes('thigh')||n.includes('thig'))return 4;
    if(n.includes('calf')||/\bcal\b/.test(n))return 12;
    if(n.includes('foot')||n.includes('foo'))return 27;
    if(n.includes('toe'))return 26;
  }
  if(side==='right'){
    if(n.includes('clavicle'))return 8;
    if(n.includes('upper')||n.includes('uppe')||n.includes('upp')||n.includes('upperar'))return 28;
    if(n.includes('fore'))return 29;
    if(n.includes('hand')||n.includes('han'))return 30;
    if(n.includes('thigh')||n.includes('thig'))return 3;
    if(n.includes('calf')||/\bcal\b/.test(n))return 9;
    if(n.includes('foot')||n.includes('foo'))return 11;
    if(n.includes('toe'))return 10;
  }
  return null;
}
function nativeFingerNumber(name){
  const m=String(name||'').toLowerCase().match(/(?:finger|fing)\s*([0-4])(\d*)/);
  return m?{digit:Number(m[1]),segment:m[2].length?1:0}:null;
}
function nativeFingerTarget(hand,digit,segment=0){
  const roots=hand===15?[23,20,18,17,16]:[38,35,33,32,31];
  const root=roots[digit];return root===undefined?null:(segment?NINJA_FINGER_CHILD[root]??root:root);
}

/**
 * Retarget a supported NPC rig onto Ninja's original 46-bone hierarchy.
 * Main limbs are mapped semantically; labelled fingers use their digit names,
 * unlabelled fingers use parent-hand/bind-position matching, and accessories
 * inherit the nearest mapped parent unless a profile supplies an explicit alias.
 */
export function buildNativeCharacterCompactPlayerRigPlan(report,profile={}) {
  if(!report?.bind?.ninja?.world||!report?.bind?.ninja?.rest||!report?.bind?.twikki?.world||!report?.skeletons?.ninja?.bones||!report?.skeletons?.twikki?.bones||!report?.jointPalette?.indices||!report?.meshSkinning?.parts)
    throw new Error('run native character ModelEx/Skin/bind analysis before building the Ninja retarget plan');
  const ninjaBones=report.skeletons.ninja.bones,sourceBones=report.skeletons.twikki.bones;
  if(ninjaBones.length!==44&&ninjaBones.length!==46)throw new Error('native player retarget expects the inspected 44- or 46-bone Ninja skeleton');
  const roots=profile.roots||{},rootBone=roots.rig,actorBone=roots.actor,movementBone=roots.movement;
  for(const [key,i] of [['rig',rootBone],['actor',actorBone],['movement',movementBone]])if(!Number.isInteger(i)||i<0||i>=sourceBones.length)throw new Error(profile.label+': profile has an invalid '+key+' root index');
  const map=new Map(),primaryByNinja=new Map(),aliases=[],mappingRows=[],fingerRootsUsed={left:new Set(),right:new Set()};
  const assign=(from,to,method,{primary=true,reason=''}={})=>{
    if(!Number.isInteger(from)||from<0||from>=sourceBones.length||!Number.isInteger(to)||to<0||to>=ninjaBones.length)throw new Error(profile.label+': invalid bone mapping '+from+' → '+to);
    if(map.has(from)){if(map.get(from)!==to)throw new Error(profile.label+': source bone '+from+' maps to two Ninja bones');return;}
    map.set(from,to);
    if(primary){if(primaryByNinja.has(to))throw new Error(profile.label+': primary bone collision at Ninja '+to+' ('+sourceBones[primaryByNinja.get(to)].name+' / '+sourceBones[from].name+')');primaryByNinja.set(to,from);}
    else aliases.push({source:from,name:sourceBones[from].name,ninja:to,ninjaName:ninjaBones[to].name,method,reason});
    mappingRows.push({source:from,sourceName:sourceBones[from].name,ninja:to,ninjaName:ninjaBones[to].name,method,primary,reason});
  };
  const movementTarget=Number.isInteger(profile.movementTarget)?profile.movementTarget:(ninjaBones.length>45?45:41);
  assign(0,0,'scene root');assign(rootBone,41,'source rig root');assign(actorBone,1,'actor/model root');
  // The two eyeball-rider skeletons are the exact 44-bone prefix of the main
  // player hierarchy. They do not contain the trailing MovementDummy (45), so
  // alias the source NPC movement helper to the existing rig root (41).
  assign(movementBone,movementTarget,'movement dummy',{primary:movementTarget!==41,reason:movementTarget===41?'44-bone target has no separate MovementDummy':''});
  // Resolve named non-finger body joints, with parent-aware handling for rigs
  // whose two spine bones have identical truncated 24-byte names (Guardian Aria).
  for(const b of sourceBones){
    if(map.has(b.i)||b.i===rootBone||b.i===actorBone||b.i===movementBone)continue;
    const parentMapped=map.get(b.parent),target=nativeBoneRole(b.name,b,parentMapped);
    if(target===null)continue;
    const name=String(b.name||'').toLowerCase();
    if(name.includes('jaw')||name.includes('hair')||name==='hat'||name.includes('headnub')||name.includes('nub'))continue;
    if(name.includes('spine')&&target===6&&parentMapped===6)continue;
    assign(b.i,target,'semantic body-bone name');
  }
  const fingerBones=sourceBones.filter(b=>/fing/i.test(b.name||'')).sort((a,b)=>a.i-b.i);
  for(const b of fingerBones){
    if(map.has(b.i))continue;
    let hand=map.get(b.parent),side=nativeBoneSide(b.name);
    if(hand!==15&&hand!==30){
      let p=b.parent,guard=0;while(Number.isInteger(p)&&p>=0&&p<sourceBones.length&&guard++<sourceBones.length){const t=map.get(p);if(t===15||t===30){hand=t;break;}p=sourceBones[p]?.parent;}
    }
    if(hand!==15&&hand!==30){if(side)hand=side==='left'?15:30;else continue;}
    side=hand===15?'left':'right';
    const digit=String(b.name||'').toLowerCase().includes('nub')?null:nativeFingerNumber(b.name);
    let target=null,method='nearest unlabelled same-hand finger root';
    if(map.has(b.parent)){
      const parentTarget=map.get(b.parent);
      if(Object.hasOwn(NINJA_FINGER_CHILD,parentTarget)){target=NINJA_FINGER_CHILD[parentTarget];method='child of mapped finger root';}
      else if(Object.values(NINJA_FINGER_CHILD).includes(parentTarget)){target=parentTarget;method='additional distal finger segment alias';}
    }
    if(target===null&&digit&&digit.digit<5){target=nativeFingerTarget(hand,digit.digit,digit.segment);method=digit.segment?'named finger segment':'named finger digit';}
    if(target===null){
      const rootsForHand=NINJA_FINGER_ROOTS[hand],sourcePos=report.bind.twikki.world[b.i][3].slice(0,3),parentPos=report.bind.twikki.world[b.parent][3].slice(0,3);
      const sv=sourcePos.map((v,i)=>v-parentPos[i]),sl=Math.hypot(...sv)||1;
      const candidates=rootsForHand.filter(x=>!fingerRootsUsed[side].has(x)).map(to=>{
        const q=report.bind.ninja.world[to][3],hp=report.bind.ninja.world[hand][3],tv=[q[0]-hp[0],q[1]-hp[1],q[2]-hp[2]],tl=Math.hypot(...tv)||1;
        const dot=Math.max(-1,Math.min(1,(sv[0]*tv[0]+sv[1]*tv[1]+sv[2]*tv[2])/(sl*tl)));
        return {to,error:1-dot};
      }).sort((a,b)=>a.error-b.error||a.to-b.to);
      target=candidates[0]?.to??rootsForHand.find(x=>!fingerRootsUsed[side].has(x))??null;
    }
    if(target===null)continue;
    const isRoot=NINJA_FINGER_ROOTS[hand].includes(target);
    if(isRoot)fingerRootsUsed[side].add(target);
    const duplicate=primaryByNinja.has(target);
    assign(b.i,target,method,{primary:!duplicate,reason:duplicate?'additional source segment shares the nearest available Ninja finger joint':''});
  }
  // Explicit profile aliases override generic ancestor matching for tools and
  // model-specific helper bones. Aliases change joint indices but not the
  // target Ninja rest pose; multiple accessories may share one body joint.
  for(const [key,to] of Object.entries(profile.boneAliases||{})){
    const from=Number(key);if(!Number.isInteger(from)||from<0||from>=sourceBones.length)throw new Error(profile.label+': alias source bone '+key+' is out of range');
    if(map.has(from)){map.set(from,to);const row=mappingRows.find(x=>x.source===from);if(row){row.ninja=to;row.ninjaName=ninjaBones[to].name;row.method='profile-specific accessory alias';row.primary=false;}aliases.push({source:from,name:sourceBones[from].name,ninja:to,ninjaName:ninjaBones[to].name,method:'profile-specific accessory alias'});if(primaryByNinja.get(to)===from)primaryByNinja.delete(to);}
    else assign(from,to,'profile-specific accessory alias',{primary:false});
  }
  // Every remaining helper follows its nearest mapped ancestor. This includes
  // hair, cape, sash, scarf, weapon-turn and finger nub bones.
  for(const b of sourceBones){
    if(map.has(b.i))continue;
    let p=b.parent,guard=0,to=null;
    while(Number.isInteger(p)&&p>=0&&p<sourceBones.length&&guard++<sourceBones.length){if(map.has(p)){to=map.get(p);break;}p=sourceBones[p]?.parent;}
    if(to===null){
      const name=String(b.name||'').toLowerCase();
      if(name.includes('hair')||name.includes('hat')||name.includes('jaw')||name.includes('headnub'))to=43;
      else to=1;
    }
    assign(b.i,to,'nearest mapped ancestor / rigid attachment alias',{primary:false,reason:'source helper has no independent Ninja animation counterpart'});
  }
  if(map.size!==sourceBones.length)throw new Error(profile.label+': only '+map.size+' of '+sourceBones.length+' source bones were mapped');
  const world=new Array(ninjaBones.length),visiting=new Set();
  const getWorld=i=>{
    if(world[i])return world[i];if(visiting.has(i))throw new Error('Ninja target hierarchy cycle at bone '+i);visiting.add(i);
    const source=primaryByNinja.get(i);
    if(source!==undefined)world[i]=report.bind.twikki.world[source].map(row=>row.slice());
    else if(i===0)world[i]=ROOT.map(row=>row.slice());
    else world[i]=mul4(report.bind.ninja.rest[i],getWorld(ninjaBones[i].parent));
    visiting.delete(i);return world[i];
  };
  for(let i=0;i<ninjaBones.length;i++)getWorld(i);
  const local=world.map((m,i)=>i===0?m.map(row=>row.slice()):mul4(m,inv4(world[ninjaBones[i].parent]))),ibm=world.map(inv4);
  let maxBindIdentityError=0,maxMappedWorldError=0,maxLocalReconstructionError=0;
  for(let i=0;i<world.length;i++){maxBindIdentityError=Math.max(maxBindIdentityError,matrixError(mul4(ibm[i],world[i]),IDENTITY));const rebuilt=mul4(local[i],i===0?IDENTITY:world[ninjaBones[i].parent]);maxLocalReconstructionError=Math.max(maxLocalReconstructionError,matrixError(rebuilt,world[i]));}
  for(const [to,from] of primaryByNinja)maxMappedWorldError=Math.max(maxMappedWorldError,matrixError(world[to],report.bind.twikki.world[from]));
  const palette=report.jointPalette.indices.map(source=>({source,ninja:map.get(source),sourceName:sourceBones[source].name,ninjaName:ninjaBones[map.get(source)]?.name}));
  if(palette.some(x=>!Number.isInteger(x.ninja)||x.ninja<0||x.ninja>=ninjaBones.length))throw new Error(profile.label+': a Skin palette entry could not be mapped into the Ninja skeleton');
  const partJoints=report.meshSkinning.parts.map(part=>({partIndex:part.partIndex,source:part.partBone,ninja:part.partBone===0xffff?0xffff:map.get(part.partBone)}));
  if(partJoints.some(x=>x.source!==0xffff&&!Number.isInteger(x.ninja)))throw new Error(profile.label+': a render-part joint could not be mapped');
  return {baseBones:ninjaBones.length,totalBones:ninjaBones.length,sourceBoneCount:sourceBones.length,uniqueTargetCount:primaryByNinja.size,
    bones:ninjaBones.map(b=>({i:b.i,index:b.i,name:b.name,parent:b.parent,source:primaryByNinja.has(b.i)?'native character retarget':'preserved Ninja attachment/controller bone',sourceBone:primaryByNinja.get(b.i)??null})),
    sourceToNinja:Object.fromEntries(map),primaryByNinja:Object.fromEntries(primaryByNinja),mappingRows,aliases,palette,partJoints,world,local,ibm,
    maxBindIdentityError,maxMappedWorldError,maxLocalReconstructionError,cycleCount:0,allSourceBonesMapped:map.size===sourceBones.length,
    allPaletteEntriesMapped:palette.length===report.jointPalette.indices.length,allPartJointsMapped:partJoints.every(x=>x.source===0xffff||Number.isInteger(x.ninja)),
    preservedNinjaBoneCount:ninjaBones.length-primaryByNinja.size,
    constraints:['Source limb bones are assigned by semantic name; name-truncated finger/helper bones use parent and bind-position heuristics.','Unmatched accessory/helper bones follow a mapped ancestor or an explicit profile alias.','This retargets geometry and bind matrices onto Ninja animation; source NPC animation clips are not copied.']};
}

function installTwikkiMeshRenderer(root,prepared,THREE){
  const canvas=root.querySelector('#twikki_mesh_canvas');
  if(!canvas||!THREE?.WebGLRenderer)throw new Error('Three.js WebGL renderer is not available; the skinning analysis is still available below');
  const renderer=new THREE.WebGLRenderer({canvas,antialias:true,alpha:false,preserveDrawingBuffer:false});
  renderer.setPixelRatio(Math.min(globalThis.devicePixelRatio||1,2));renderer.setSize(720,460,false);
  const scene=new THREE.Scene();scene.background=new THREE.Color(0x111a22);
  const camera=new THREE.PerspectiveCamera(35,720/460,0.01,1000);
  const rootGroup=new THREE.Group();rootGroup.scale.z=-1;scene.add(rootGroup);
  const textureCache=new Map(),materials=[],geometries=[];const meshes=[];
  const allMin=[Infinity,Infinity,Infinity],allMax=[-Infinity,-Infinity,-Infinity];
  for(const part of prepared.parts){
    const M=part.mesh,geometry=new THREE.BufferGeometry();
    geometry.setAttribute('position',new THREE.BufferAttribute(new Float32Array(part.positions),3));
    geometry.setAttribute('normal',new THREE.BufferAttribute(new Float32Array(part.normals),3));
    geometry.setAttribute('uv',new THREE.BufferAttribute(new Float32Array(part.uvs),2));
    geometry.setIndex(new THREE.BufferAttribute(new Uint16Array(part.indices),1));geometries.push(geometry);
    let map=null;
    if(M.tex?.rgba&&M.tex.w&&M.tex.h){
      const key=M.texOffset||M.tex;
      if(textureCache.has(key))map=textureCache.get(key);else{
        map=new THREE.DataTexture(M.tex.rgba,M.tex.w,M.tex.h,THREE.RGBAFormat);map.wrapS=map.wrapT=THREE.RepeatWrapping;map.magFilter=THREE.LinearFilter;map.minFilter=THREE.LinearMipmapLinearFilter;map.generateMipmaps=true;map.needsUpdate=true;textureCache.set(key,map);
      }
    }
    const material=new THREE.MeshBasicMaterial({map,color:map?0xffffff:0xb0b8d0,side:THREE.DoubleSide,...(alphaProps?alphaProps(M.tex):{})});materials.push(material);
    const mesh=new THREE.Mesh(geometry,material);mesh.frustumCulled=false;rootGroup.add(mesh);meshes.push(mesh);
    for(let v=0;v<part.vertexCount;v++)for(let k=0;k<3;k++){const x=part.positions[v*3+k];allMin[k]=Math.min(allMin[k],x);allMax[k]=Math.max(allMax[k],x);}
  }
  const center=allMin.map((v,i)=>(v+allMax[i])/2),size=Math.max(...allMax.map((v,i)=>v-allMin[i])),radius=Math.max(size*1.8,0.4);
  rootGroup.position.set(-center[0],-center[1],center[2]);
  let theta=0.65,phi=0.18,distance=radius*2.8;
  const setCamera=()=>{camera.position.set(distance*Math.sin(theta)*Math.cos(phi),distance*Math.sin(phi),distance*Math.cos(theta)*Math.cos(phi));camera.lookAt(0,0,0);};setCamera();
  renderer.render(scene,camera);
  const update=(deformed)=>{
    for(let i=0;i<meshes.length;i++){
      const g=meshes[i].geometry,pa=g.attributes.position,na=g.attributes.normal;pa.array.set(deformed.parts[i].positions);na.array.set(deformed.parts[i].normals);pa.needsUpdate=true;na.needsUpdate=true;g.computeBoundingSphere();
    }
    renderer.render(scene,camera);
  };
  let drag=null;
  canvas.addEventListener('pointerdown',e=>{drag={x:e.clientX,y:e.clientY};canvas.setPointerCapture?.(e.pointerId);});
  canvas.addEventListener('pointermove',e=>{if(!drag)return;theta-=(e.clientX-drag.x)*0.008;phi=Math.max(-1.25,Math.min(1.25,phi+(e.clientY-drag.y)*0.008));drag={x:e.clientX,y:e.clientY};setCamera();renderer.render(scene,camera);});
  const stop=()=>drag=null;canvas.addEventListener('pointerup',stop);canvas.addEventListener('pointercancel',stop);
  canvas.addEventListener('wheel',e=>{e.preventDefault();distance=Math.max(radius*1.1,Math.min(radius*8,distance*Math.exp(e.deltaY*0.001)));setCamera();renderer.render(scene,camera);},{passive:false});
  return {update,reset(){theta=.65;phi=.18;distance=radius*2.8;setCamera();renderer.render(scene,camera);},dispose(){renderer.dispose();renderer.forceContextLoss?.();for(const g of geometries)g.dispose();for(const m of materials)m.dispose();for(const t of textureCache.values())t.dispose();}};
}

function renderSkeletonSvg(bones,world,{title,axis='front',colour='#e3a64a',unmapped=[]}={}) {
  const W=360,H=300,margin=30,coord=axis==='side'?2:0;
  const points=bones.map((b,i)=>({i,x:world[i][3][coord],y:world[i][3][1]}));
  const xs=points.map(p=>p.x),ys=points.map(p=>p.y);
  const minX=Math.min(...xs),maxX=Math.max(...xs),minY=Math.min(...ys),maxY=Math.max(...ys);
  const sx=(W-margin*2)/Math.max(0.12,maxX-minX),sy=(H-margin*2)/Math.max(0.12,maxY-minY),scale=Math.min(sx,sy);
  const ox=W/2-(minX+maxX)*0.5*scale,oy=H-margin+minY*scale;
  const xy=p=>[ox+p.x*scale,oy-p.y*scale];
  const labels=new Set(axis==='front'?[2,3,5,7,11,13,17,20,22,24,26]:[2,5,7,11,13,17,20,22,24,26]);
  const lines=[];
  for(const b of bones){const p=b.parent;if(p===b.i||p<0||p>=bones.length)continue;const [x1,y1]=xy(points[b.i]),[x2,y2]=xy(points[p]);const c=unmapped.includes(b.i)?'#d9a36b':colour;lines.push(`<line x1="${x1.toFixed(2)}" y1="${y1.toFixed(2)}" x2="${x2.toFixed(2)}" y2="${y2.toFixed(2)}" stroke="${c}" stroke-width="2" stroke-linecap="round"/>`);}
  const joints=[];
  for(const b of bones){const [x,y]=xy(points[b.i]);const c=unmapped.includes(b.i)?'#e9b878':colour;joints.push(`<circle cx="${x.toFixed(2)}" cy="${y.toFixed(2)}" r="3.2" fill="${c}"/>`);if(labels.has(b.i))joints.push(`<text x="${(x+5).toFixed(2)}" y="${(y-4).toFixed(2)}" fill="#dce6ee" font-size="8">${b.i}</text>`);}
  return `<svg class="twikki-pose-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}"><rect x="0" y="0" width="${W}" height="${H}" rx="5" fill="#111a22"/><text x="10" y="16" fill="#d6e0e8" font-size="10">${esc(title)}</text><line x1="${W/2}" y1="26" x2="${W/2}" y2="${H-18}" stroke="#283642" stroke-width="1"/>${lines.join('')}${joints.join('')}</svg>`;
}
