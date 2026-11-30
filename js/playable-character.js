// Playable-character replacement and head-visibility integration.
// All edits are applied to the in-memory LCS build, never to loaded source archives.
import { fixups, siWad, SiAn, siClass } from './vol-core.js?v=step216-bundle-textures-1024';
import * as MainRig from './character-rig-test.js?v=step223-native-npc-eyeball-retarget';
import * as Eyeball10Rig from './character-rig-test-eyeball-10.mjs?v=step216-bundle-textures-1024';
import * as Eyeball70Rig from './character-rig-test-eyeball-70.mjs?v=step216-bundle-textures-1024';
import {parseIninjaCharacterBundle, bytesToBase64} from './playable-character-asset.js?v=step216-bundle-textures-1024';
import {base64ToBytes} from './custom-models.js?v=step216-bundle-textures-1024';
import {NINJA_PLAYER_RIG_TEMPLATE} from './player-rig-template.js?v=step190-deformation-sidecar-sync';

export const DEFAULT_PLAYABLE_CHARACTER = Object.freeze({
  enabled: false,
  profile: 'twikki',
  replaceMain: true,
  replaceEyeball: true,
  hideHead: true,
  // Full-body replacement has now passed the native retail WAD integration
  // tests. Default it on for custom .inichar characters; the explicit marker
  // preserves a deliberate user opt-out while migrating legacy false defaults.
  customFillAllSkinSlots: true,
  customFillAllSkinSlotsExplicit: false
});

const MAIN = Object.freeze({
  wad: '9-95.LCS',
  volume: '09.vol',
  rig: MainRig,
  modelRoot: 0x262e70,
  skeletonRoot: 0x1ffb80,
  modelOperand: 0x4bb28c,
  skeletonOperands: [0x4bb2ac, 0x4c3124],
  expectedBones: 46
});
const EYEBALL = Object.freeze({
  '10-99.LCS': Object.freeze({wad:'10-99.LCS',volume:'10.vol',rig:Eyeball10Rig,modelRoot:0x262e70,skeletonRoot:0x139440,modelOperand:0x1953fc,skeletonOperands:[0x19540c],expectedBones:44}),
  '70-99.LCS': Object.freeze({wad:'70-99.LCS',volume:'70.vol',rig:Eyeball70Rig,modelRoot:0x262e70,skeletonRoot:0xe6620,modelOperand:0x141f4c,skeletonOperands:[0x141f5c],expectedBones:44})
});
// The custom .inichar writer reuses the exact native ModelEx/Skin graph in each
// player class. The two eyeball classes have 44-bone skeletons whose bones 0–43
// are identical to the corresponding prefix of the 46-bone authoring template.
// Their 33-entry per-vertex palette and four A6 + 34 rigid-part layout match the
// main Ninja; only the native roots and original Skin-record count differ.
const CUSTOM_TARGETS = Object.freeze({
  [MAIN.wad]: Object.freeze({...MAIN,kind:'custom-main-player',modelEx:0x4b3d30,descriptor:0x4a2bd0,skin:0x4a2c30,skinRecordCount:1281,beltTint:true}),
  '10-99.LCS': Object.freeze({...EYEBALL['10-99.LCS'],kind:'custom-eyeball-player',modelEx:0x1923c0,descriptor:0x180a40,skin:0x180aa0,skinRecordCount:1280,beltTint:false}),
  '70-99.LCS': Object.freeze({...EYEBALL['70-99.LCS'],kind:'custom-eyeball-player',modelEx:0x13f550,descriptor:0x12dc20,skin:0x12dc80,skinRecordCount:1280,beltTint:false})
});
// The retail 9-95.LCS Ninja Skin object uses this 33-bone palette. These are
// the deform joints present in the game's per-vertex Skin table; the remaining
// skeleton entries are roots, rigid-part joints, weapon/helper, neck/head or
// movement-control bones and should not be emitted as per-vertex Skin influences.
const NINJA_SKIN_BONE_INDICES = Object.freeze([
  2,3,4,5,6,7,8,10,11,15,16,17,18,19,20,21,22,23,24,25,26,27,30,31,32,33,34,35,36,37,38,39,40
]);
const NINJA_SKIN_BONE_SET = new Set(NINJA_SKIN_BONE_INDICES);
const NINJA_SKIN_FALLBACK_BONE = 2; // I_NINJA Pelvis: body-root fallback for root/control-only influences.
function resolveNinjaSkinBone(sourceBone) {
  if (NINJA_SKIN_BONE_SET.has(sourceBone)) return sourceBone;
  let parent = NINJA_PLAYER_RIG_TEMPLATE.bones[sourceBone]?.parent;
  const seen = new Set([sourceBone]);
  while (Number.isInteger(parent) && parent >= 0 && parent < 46 && !seen.has(parent)) {
    if (NINJA_SKIN_BONE_SET.has(parent)) return parent;
    seen.add(parent);
    parent = NINJA_PLAYER_RIG_TEMPLATE.bones[parent]?.parent;
  }
  return NINJA_SKIN_FALLBACK_BONE;
}
const MAX_NATIVE_SKIN_RECORDS = 100000;


// Additional retail humanoids which can be retargeted onto the existing 46-bone
// Ninja player rig. Offsets are the verified ModelEx/descriptor/Skin/skeleton
// objects inside their original level LCS; source volumes must be loaded at build.
// Accessory exclusions are source render-part offsets, not global UI part numbers.
const NATIVE_NPC_PROFILES = Object.freeze({
  sensei:Object.freeze({id:'sensei',label:'Sensei',volume:'10.vol',wad:'10-00.LCS',modelEx:0x33dff0,descriptor:0x2e3bd0,skin:0x2e3c30,skeleton:0x2a3770,expectedBones:30,expectedParts:24,roots:{rig:1,actor:28,movement:29},boneAliases:{12:15},excludePartOffsets:[0x3ef5a0],accessoryNote:'Cane render part removed (source part #155, 106 vertices).'}),
  rax:Object.freeze({id:'rax',label:'Rax / Ranx',volume:'10.vol',wad:'10-05.LCS',modelEx:0x1878b0,descriptor:0x185930,skin:0x185990,skeleton:0x13bd00,expectedBones:23,expectedParts:16,roots:{rig:1,actor:21,movement:22},boneAliases:{8:30}}),
  ranxblocker:Object.freeze({id:'ranxblocker',label:'RanxBlocker',volume:'10.vol',wad:'10-05.LCS',modelEx:0x187b90,descriptor:0x17a6e0,skin:0x17a740,skeleton:0x13bd00,expectedBones:23,expectedParts:19,roots:{rig:1,actor:21,movement:22},boneAliases:{8:30}}),
  rocketrax:Object.freeze({id:'rocketrax',label:'Rax Rocket (Rocket_Ranx / Rocket_Rax)',volume:'20.vol',wad:'20-21.LCS',modelEx:0x295ca0,descriptor:0x27dac0,skin:0x27db20,skeleton:0x1f7b60,expectedBones:20,expectedParts:12,roots:{rig:17,actor:1,movement:19},boneAliases:{18:28}}),
  'rax-captain':Object.freeze({id:'rax-captain',label:'Rax Captain (Captain_Game)',volume:'20.vol',wad:'20-22.LCS',modelEx:0x1b8f40,descriptor:0x1b63b0,skin:0x1b6410,skeleton:0x1803d0,expectedBones:37,expectedParts:30,roots:{rig:1,actor:35,movement:36},boneAliases:{22:30}}),
  'guardian-yang':Object.freeze({id:'guardian-yang',label:'Guardian Yang (Arrelo)',volume:'10.vol',wad:'10-00.LCS',modelEx:0x33e1e0,descriptor:0x2e1640,skin:0x2e16a0,skeleton:0x2586a0,expectedBones:26,expectedParts:23,roots:{rig:1,actor:24,movement:25},boneAliases:{23:6}}),
  'guardian-aria':Object.freeze({id:'guardian-aria',label:'Guardian Aria',volume:'20.vol',wad:'20-00.LCS',modelEx:0x29caf0,descriptor:0x23e010,skin:0x23e070,skeleton:0x1fc5c0,expectedBones:26,expectedParts:28,roots:{rig:1,actor:24,movement:25}}),
  'mine-layer':Object.freeze({id:'mine-layer',label:'MineLayer Rax (Patrol)',volume:'30.vol',wad:'30-21.LCS',modelEx:0x2f47b0,descriptor:0x2dba50,skin:0x2dbab0,skeleton:0x23b360,expectedBones:22,expectedParts:17,roots:{rig:20,actor:1,movement:21}}),
  'guardian-zarola':Object.freeze({id:'guardian-zarola',label:'Guardian Zarola (bow retained; test in 30-00)',volume:'40.vol',wad:'40-00.LCS',modelEx:0x2c26d0,descriptor:0x263e10,skin:0x263e70,skeleton:0x213e10,expectedBones:31,expectedParts:24,roots:{rig:1,actor:29,movement:30},accessoryNote:'Bow deliberately retained for the requested initial test.'}),
  'elite-assassin':Object.freeze({id:'elite-assassin',label:'Elite Ninja Assassin (original proportions; knee issue remains)',volume:'50.vol',wad:'50-12.LCS',modelEx:0x4cd8b0,descriptor:0x4ca830,skin:0x4ca890,skeleton:0x3cf0f0,expectedBones:26,expectedParts:20,roots:{rig:1,actor:24,movement:25},accessoryNote:'Uses the original Step 220 retarget without geometry baking or shared Ninja rest-pose normalisation. The known knee behaviour during jumping/swimming remains an open issue.'})
});

function removeNativeRenderParts(A,B,descriptor,sourceParts,modelMap,excludeOffsets,rootDetails,wadName){
  if(!excludeOffsets?.length)return [];
  const fix=fixups(B),knownDestParts=new Set(sourceParts.map(part=>modelMap.get(part.p)).filter(Number.isInteger));
  const rootOffsets=[...new Set((rootDetails||[]).map(row=>row.offset).filter(Number.isInteger))];
  if(!rootOffsets.length)throw `${wadName}: selected source model has no verified render-chain roots`;
  const chains=[];
  for(const rootOffset of rootOffsets){
    const field=descriptor+rootOffset;
    if(!fix.rel.has(field))throw `${wadName}: render-chain root ${hex(field)} is not relocated`;
    let p=u32(A,field),guard=0;const chain=[];
    while(p){
      if(++guard>4096||chain.includes(p))throw `${wadName}: cyclic/oversized native render-part chain at ${hex(p)}`;
      if(!knownDestParts.has(p))break;
      chain.push(p);
      // Some retail render groups terminate with a non-relocated sentinel in
      // the link field. Treat that as end-of-chain, matching the native parser.
      if(!fix.rel.has(p+0x44))break;
      const next=u32(A,p+0x44);if(next&&!knownDestParts.has(next))break;p=next;
    }
    chains.push({rootOffset,field,parts:chain});
  }
  const removed=[];
  for(const target of excludeOffsets){
    const sourcePart=sourceParts.find(part=>part.p===target);
    if(!sourcePart)throw `${wadName}: requested accessory part ${hex(target)} is not in the selected ModelEx render group`;
    const targetDest=modelMap.get(target);
    if(!Number.isInteger(targetDest))throw `${wadName}: excluded part ${hex(target)} was not copied`;
    const hits=chains.flatMap(chain=>chain.parts.map((p,i)=>({chain,i,p}))).filter(x=>x.p===targetDest);
    if(hits.length!==1)throw `${wadName}: requested accessory ${hex(target)} appears in ${hits.length} render chains; expected exactly one`;
    const {chain,i}=hits[0],hasNext=fix.rel.has(targetDest+0x44),mappedNext=hasNext?u32(A,targetDest+0x44):0;
    if(mappedNext&&!knownDestParts.has(mappedNext))throw `${wadName}: next pointer ${hex(mappedNext)} after excluded part ${hex(target)} is outside the copied ModelEx group`;
    if(i>0){
      const destPrevious=chain.parts[i-1];
      if(!fix.rel.has(destPrevious+0x44))throw `${wadName}: predecessor link for excluded part ${hex(target)} is not relocated`;
      w32(A,destPrevious+0x44,mappedNext);
    }else{
      w32(A,descriptor+chain.rootOffset,mappedNext);
    }
    removed.push({sourceOffset:hex(target),copiedOffset:hex(targetDest),sourcePartIndex:sourcePart.index,rootOffset:hex(chain.rootOffset),sourceChainIndex:i,next:mappedNext?hex(mappedNext):null});
    chain.parts.splice(i,1);
  }
  return removed;
}

function retargetNativeNpcCharacter({A,B,sourceA,sourceB,EC,profile,target=MAIN,wadName=target.wad}){
  const rig=MainRig;
  const targetProfile={...profile,expectedTargetBones:target.expectedBones,movementTarget:target.expectedBones>45?45:41};
  const report=rig.analyseNativeCharacterRig({ninjaA:A,ninjaB:B,ninjaSkeleton:target.skeletonRoot,sourceA,sourceB,modelEx:profile.modelEx,descriptor:profile.descriptor,skin:profile.skin,skeleton:profile.skeleton,label:profile.label,EC});
  if(report.ninja.bones!==target.expectedBones)throw `${wadName}: expected ${target.expectedBones}-bone Ninja target rig, found ${report.ninja.bones}`;
  if(report.twikki.bones!==profile.expectedBones)throw `${profile.wad}: expected ${profile.expectedBones} source bones, found ${report.twikki.bones}`;
  if(report.model.renderParts.length!==profile.expectedParts)throw `${profile.wad}: expected ${profile.expectedParts} source render parts, found ${report.model.renderParts.length}`;
  const plan=rig.buildNativeCharacterCompactPlayerRigPlan(report,targetProfile);
  if(!plan.allSourceBonesMapped||!plan.allPaletteEntriesMapped||!plan.allPartJointsMapped||plan.cycleCount)throw `${profile.label}: incomplete native-to-Ninja rig map`;
  const sourceS=EC.SrcCtx(sourceA,sourceB),targetS=EC.SrcCtx(A,B),builder=EC.Builder(A,B);
  const targetClass=name=>targetS.w.classes.find(c=>c.name===name)?.off??null;
  const tr=EC.resResolver(sourceS,targetS),modelMap=EC.copyGraph(sourceS,builder,[profile.modelEx],{res:tr.hook,cls:targetClass},{addRes:true});
  const nr=EC.resResolver(targetS,targetS),skeletonMap=EC.copyGraph(targetS,builder,[target.skeletonRoot],{res:nr.hook,cls:targetClass},{addRes:true});
  const built=builder.finish();A=built.A;B=built.B;
  const modelEx=modelMap.get(profile.modelEx),descriptor=modelMap.get(profile.descriptor),skin=modelMap.get(profile.skin),skeleton=skeletonMap.get(target.skeletonRoot);
  if([modelEx,descriptor,skin,skeleton].some(x=>!Number.isInteger(x)))throw `${profile.label}: copied ModelEx or Ninja skeleton graph is incomplete`;
  const palettePtr=u32(A,skin+8),paletteCount=u32(A,skin+4);
  if(!palettePtr||paletteCount!==report.jointPalette.count)throw `${profile.label}: copied Skin palette header is invalid`;
  const sourceToNinja=plan.sourceToNinja;
  for(let i=0;i<paletteCount;i++){
    const from=u16(A,palettePtr+i*2),to=sourceToNinja[from];
    if(!Number.isInteger(to)||to<0||to>=target.expectedBones)throw `${profile.label}: invalid palette map for source bone ${from}`;
    w16(A,palettePtr+i*2,to);
  }
  const remappedParts=[];
  for(const part of report.model.renderParts){
    const dest=modelMap.get(part.p);if(!Number.isInteger(dest))throw `${profile.label}: render part ${part.index} did not copy`;
    const from=u16(sourceA,part.p+0x3c),to=from===0xffff?0xffff:sourceToNinja[from];
    if(from!==0xffff&&(!Number.isInteger(to)||to<0||to>=target.expectedBones))throw `${profile.label}: invalid part joint ${from} in part ${part.index}`;
    w16(A,dest+0x3c,to);remappedParts.push({part:part.index,sourceOffset:hex(part.p),from,to});
  }
  const removed=removeNativeRenderParts(A,B,descriptor,report.model.renderParts,modelMap,profile.excludePartOffsets,report.model.rootDetails,profile.wad);
  const restPtr=u32(A,skeleton+0x18),ibmPtr=u32(A,skeleton+0x30);
  if(!restPtr||!ibmPtr)throw `${profile.label}: copied Ninja skeleton lacks rest/inverse-bind arrays`;
  for(let i=0;i<target.expectedBones;i++)for(let r=0;r<4;r++)for(let c=0;c<4;c++){const k=r*4+c;wf32(A,restPtr+i*64+k*4,plan.local[i][r][c]);wf32(A,ibmPtr+i*64+k*4,plan.ibm[i][r][c]);}
  const imp=fixups(B);
  if(!imp.rel.has(target.modelOperand))throw `${wadName}: player model operand ${hex(target.modelOperand)} is not relocated`;
  for(const off of target.skeletonOperands)if(!imp.rel.has(off))throw `${wadName}: player skeleton operand ${hex(off)} is not relocated`;
  w32(A,target.modelOperand,modelEx);for(const off of target.skeletonOperands)w32(A,off,skeleton);
  const outImp=fixups(B),outModels=EC.parseModels(A,B),group=(outModels.modelGroups||[]).find(g=>g.descriptor===descriptor);
  const expectedParts=profile.expectedParts-removed.length;
  if(!group||group.parts.length!==expectedParts)throw `${wadName}: ${profile.label} model readback has ${group?.parts?.length??0} parts; expected ${expectedParts} after accessory removal`;
  if(u32(A,modelEx)!==descriptor||u32(A,modelEx+4)!==skin)throw `${profile.label}: copied ModelEx points to the wrong descriptor or Skin`;
  if(u32(A,skeleton)!==target.expectedBones)throw `${profile.label}: output skeleton bone count mismatch`;
  if(!outImp.rel.has(target.modelOperand)||target.skeletonOperands.some(off=>!outImp.rel.has(off)))throw `${profile.label}: player operand relocation flags were lost`;
  if(u32(A,target.modelOperand)!==modelEx||target.skeletonOperands.some(off=>u32(A,off)!==skeleton))throw `${profile.label}: player ModelEx/skeleton operand readback failed`;
  const finalPalette=Array.from({length:paletteCount},(_,i)=>u16(A,u32(A,skin+8)+i*2));
  if(finalPalette.some(x=>x>=target.expectedBones))throw `${profile.label}: output Skin palette contains an out-of-range Ninja joint`;
  for(const row of remappedParts){const source=report.model.renderParts[row.part],dest=modelMap.get(source.p);if(u16(A,dest+0x3c)!==row.to)throw `${profile.label}: part joint readback failed for source part ${row.part}`;}
  for(const row of removed){const dest=Number.parseInt(row.copiedOffset,16);if(group.parts.some(x=>x.p===dest))throw `${profile.label}: excluded accessory ${row.sourceOffset} remained in parsed render chain`;}
  let restError=0,ibmError=0;
  for(let i=0;i<target.expectedBones;i++)for(let r=0;r<4;r++)for(let c=0;c<4;c++){const k=r*4+c;restError=Math.max(restError,Math.abs(f32(A,restPtr+i*64+k*4)-plan.local[i][r][c]));ibmError=Math.max(ibmError,Math.abs(f32(A,ibmPtr+i*64+k*4)-plan.ibm[i][r][c]));}
  if(restError>5e-7||ibmError>5e-7)throw `${profile.label}: skeleton matrix readback mismatch (rest ${restError}, inverse bind ${ibmError})`;
  return {A,B,report:{kind:target.wad===MAIN.wad?'native-base-game-player':'native-base-game-eyeball-player',profile:profile.id,label:profile.label,targetWad:target.wad,targetVolume:target.volume,sourceVolume:profile.volume,sourceWad:profile.wad,modelEx,descriptor,skin,skeleton,bones:target.expectedBones,sourceBones:profile.expectedBones,animations:report.ninja.animations,sourceParts:profile.expectedParts,modelParts:group.parts.length,sourceVertices:report.source.vertices,sourceTriangles:report.source.triangles,paletteEntries:paletteCount,remappedParts:remappedParts.length,excludedAccessories:removed,accessoryNote:profile.accessoryNote||null,boneMappings:plan.mappingRows,boneAliases:plan.aliases,uniqueTargetBones:plan.uniqueTargetCount,restMatrixReadbackError:restError,inverseBindReadbackError:ibmError,bindPose:report.bindPose.maxPositionResidual,maxBindIdentityError:plan.maxBindIdentityError,maxMappedWorldError:plan.maxMappedWorldError,copyStats:{model:modelMap.stats,skeleton:skeletonMap.stats},constraints:plan.constraints}};
}

// Retail Ninja's global Skin record array is not laid out in render-chain order.
// Match each of its four A6 parts to the exact contiguous position/normal record
// span in the original Skin array. This lets a diagnostic build replace one or
// more native slots while retaining the untouched slots' Skin bytes and the
// original record-segment ordering. Fail closed if the retail layout changes.
function locateNativeSkinRecordSegments(A, skin, skinParts, wadName) {
  const recordPtr=u32(A,skin+12),recordCount=u32(A,skin+16);
  if(!recordPtr||!recordCount||recordPtr+recordCount*0x30>A.length)throw `${wadName}: original Ninja Skin record table is outside the WAD`;
  const segments=[];
  for(let partIndex=0;partIndex<skinParts.length;partIndex++){
    const part=skinParts[partIndex],mesh=u32(A,part+0x0c),vertexCount=u32(A,mesh+12),vertexPtr=u32(A,mesh+16),stride=u32(A,mesh+8);
    if(!mesh||!vertexPtr||stride!==0x20||!vertexCount||vertexPtr+vertexCount*stride>A.length||vertexCount>recordCount)throw `${wadName}: original Ninja skinned part ${partIndex} has an invalid vertex buffer`;
    const candidates=[];
    for(let start=0;start<=recordCount-vertexCount;start++){
      let matches=true;
      for(let k=0;k<6;k++)if(u32(A,vertexPtr+k*4)!==u32(A,recordPtr+start*0x30+k*4)){matches=false;break;}
      if(!matches)continue;
      for(let vertex=1;vertex<vertexCount&&matches;vertex++){
        const vo=vertexPtr+vertex*stride,ro=recordPtr+(start+vertex)*0x30;
        for(let k=0;k<6;k++)if(u32(A,vo+k*4)!==u32(A,ro+k*4)){matches=false;break;}
      }
      if(matches)candidates.push(start);
    }
    if(candidates.length!==1)throw `${wadName}: Ninja skinned part ${partIndex} matches ${candidates.length} contiguous Skin record spans; expected exactly one`;
    segments.push({partIndex,start:candidates[0],count:vertexCount,part,mesh,vertexPtr});
  }
  const ordered=[...segments].sort((a,b)=>a.start-b.start);let cursor=0;
  for(const segment of ordered){if(segment.start!==cursor)throw `${wadName}: Ninja Skin record segments have a gap/overlap at record ${cursor} (next part ${segment.partIndex} starts ${segment.start})`;cursor+=segment.count;}
  if(cursor!==recordCount)throw `${wadName}: Ninja Skin segments cover ${cursor} records but the native table contains ${recordCount}`;
  return {recordPtr,recordCount,byPart:segments,ordered};
}

const u32=(A,o)=>new DataView(A.buffer,A.byteOffset,A.byteLength).getUint32(o,true);
const w32=(A,o,v)=>new DataView(A.buffer,A.byteOffset,A.byteLength).setUint32(o,v>>>0,true);
const u16=(A,o)=>new DataView(A.buffer,A.byteOffset,A.byteLength).getUint16(o,true);
const w16=(A,o,v)=>new DataView(A.buffer,A.byteOffset,A.byteLength).setUint16(o,v,true);
const f32=(A,o)=>new DataView(A.buffer,A.byteOffset,A.byteLength).getFloat32(o,true);
const wf32=(A,o,v)=>new DataView(A.buffer,A.byteOffset,A.byteLength).setFloat32(o,v,true);
const hex=n=>'0x'+(n>>>0).toString(16);
const lower=s=>String(s||'').toLowerCase();

// Retail Ninja's ModelEx contains fixed-width native material-name records.
// The player script checks only these two names when applying the saved belt
// colour. The same model also has a verified, non-tinted stock name: "blue".
// Replace every copy in the Ninja ModelEx name records for custom characters,
// without touching 9-95.LCS script constants or any stock-character build.
const NINJA_BELT_TINT_NAME_PATCHES = Object.freeze([
  {offset:0x4b1dc0,from:'sash knot white'}, {offset:0x4b1de0,from:'sash white'},
  {offset:0x4b3230,from:'sash knot white'}, {offset:0x4b3270,from:'sash white'},
  {offset:0x4b3320,from:'sash white'}, {offset:0x4b3360,from:'sash knot white'},
  {offset:0x4b3410,from:'sash knot white'}, {offset:0x4b3430,from:'sash white'},
  {offset:0x4b3520,from:'sash white'}, {offset:0x4b3540,from:'sash knot white'},
  {offset:0x4b35f0,from:'sash knot white'}, {offset:0x4b3610,from:'sash white'},
  {offset:0x4b36e0,from:'sash white'}, {offset:0x4b3720,from:'sash knot white'},
  {offset:0x4b37f0,from:'sash white'}, {offset:0x4b3810,from:'sash knot white'}
]);
const NINJA_SAFE_UNTINTED_MATERIAL_NAME = 'blue';
function readFixedAsciiName(A,offset,capacity=0x20){
  if(!Number.isInteger(offset)||offset<0||offset+capacity>A.length)throw `native material name field ${hex(offset)} is outside the WAD`;
  let end=offset;while(end<offset+capacity&&A[end]!==0)end++;
  if(end===offset+capacity)throw `native material name at ${hex(offset)} is not null-terminated inside its ${capacity}-byte field`;
  let out='';for(let i=offset;i<end;i++)out+=String.fromCharCode(A[i]);
  return out;
}
function disableNinjaBeltTintForCustomCharacter(A,modelEx,wadName){
  if(modelEx!==0x4b3d30)throw `${wadName}: belt-colour suppression expected the retail Ninja ModelEx root at 0x4b3d30`;
  const safeNameOffset=0x4b1da0,safeName=readFixedAsciiName(A,safeNameOffset);
  if(safeName!==NINJA_SAFE_UNTINTED_MATERIAL_NAME)throw `${wadName}: retail Ninja no longer contains the verified safe material name "${NINJA_SAFE_UNTINTED_MATERIAL_NAME}" at ${hex(safeNameOffset)}`;
  const replacementBytes=Uint8Array.from(NINJA_SAFE_UNTINTED_MATERIAL_NAME,character=>character.charCodeAt(0));
  const replaced=[];
  for(const entry of NINJA_BELT_TINT_NAME_PATCHES){
    const current=readFixedAsciiName(A,entry.offset);
    if(current!==entry.from)throw `${wadName}: expected native Ninja material name "${entry.from}" at ${hex(entry.offset)}, found "${current}"; refusing to patch an unrecognised retail model`;
    A.fill(0,entry.offset,entry.offset+0x20);
    A.set(replacementBytes,entry.offset);
    const readback=readFixedAsciiName(A,entry.offset);
    if(readback!==NINJA_SAFE_UNTINTED_MATERIAL_NAME)throw `${wadName}: native material-name replacement failed readback at ${hex(entry.offset)}`;
    replaced.push({offset:hex(entry.offset),from:entry.from,to:NINJA_SAFE_UNTINTED_MATERIAL_NAME});
  }
  const remaining=NINJA_BELT_TINT_NAME_PATCHES.filter(entry=>readFixedAsciiName(A,entry.offset)===entry.from);
  if(remaining.length)throw `${wadName}: ${remaining.length} belt-colour material name(s) remain in the Ninja ModelEx`;
  return {enabled:true,method:'replace-retail-Ninja-ModelEx-material-names',replacementName:NINJA_SAFE_UNTINTED_MATERIAL_NAME,replacedCount:replaced.length,replaced,scriptConstantsPreserved:true};
}

// A Blender export may contain one mesh object while Ninja's player renderer
// expects four separate A6 skinned render parts. In full-replacement mode,
// partition the source triangle lists into four independent render meshes.
// Every source triangle is assigned exactly once; vertices shared across a
// partition boundary are duplicated locally with their normals, UVs and Skin
// influences intact. This lets one material/mesh replace all four native body
// slots without leaving Ninja's original arms/legs visible.
function splitCustomMeshesAcrossNativeSkinSlots(sourceMeshes, slotCount=4) {
  if(!Array.isArray(sourceMeshes)||!sourceMeshes.length||sourceMeshes.length>slotCount)throw `full-body replacement needs 1–${slotCount} source mesh parts`;
  if(sourceMeshes.length===slotCount)return {meshes:sourceMeshes,partitions:sourceMeshes.map((m,i)=>({sourceMesh:i,sourceName:m.name,slotParts:1,triangleRanges:[[0,m.indexCount/3]]}))};
  const allocations=sourceMeshes.map(()=>1),triangleCounts=sourceMeshes.map((m,i)=>{
    if(!Number.isInteger(m.indexCount)||m.indexCount<3||m.indexCount%3||!m.indices||m.indices.length!==m.indexCount)throw `source mesh ${i} has no complete triangle list for four-slot partitioning`;
    return m.indexCount/3;
  });
  while(allocations.reduce((a,b)=>a+b,0)<slotCount){
    let best=-1,bestScore=-Infinity;
    for(let i=0;i<sourceMeshes.length;i++){
      if(allocations[i]>=triangleCounts[i])continue; // each generated part needs at least one triangle
      const score=triangleCounts[i]/allocations[i];
      if(score>bestScore){best=i;bestScore=score;}
    }
    if(best<0)throw `cannot split ${triangleCounts.reduce((a,b)=>a+b,0)} source triangles into ${slotCount} non-empty Ninja skinned parts`;
    allocations[best]++;
  }
  const output=[],partitions=[];
  for(let sourceIndex=0;sourceIndex<sourceMeshes.length;sourceIndex++){
    const mesh=sourceMeshes[sourceIndex],count=allocations[sourceIndex],triangles=triangleCounts[sourceIndex],ranges=[];
    for(let partIndex=0;partIndex<count;partIndex++){
      const start=Math.floor(triangles*partIndex/count),end=Math.floor(triangles*(partIndex+1)/count);
      if(end<=start)throw `source mesh "${mesh.name}" produced an empty part during four-slot partitioning`;
      ranges.push([start,end]);
      const sourceToLocal=new Map(),localToSource=[],localIndices=[];
      for(let tri=start;tri<end;tri++)for(let corner=0;corner<3;corner++){
        const sourceVertex=Number(mesh.indices[tri*3+corner]);
        if(!Number.isInteger(sourceVertex)||sourceVertex<0||sourceVertex>=mesh.vertexCount)throw `source mesh "${mesh.name}" triangle ${tri} references invalid vertex ${sourceVertex}`;
        let local=sourceToLocal.get(sourceVertex);
        if(local===undefined){local=localToSource.length;sourceToLocal.set(sourceVertex,local);localToSource.push(sourceVertex);}
        localIndices.push(local);
      }
      if(localToSource.length<3||localToSource.length>65535)throw `source mesh "${mesh.name}" partition ${partIndex+1} has an invalid local vertex count (${localToSource.length})`;
      const copyAttribute=(source,components)=>{
        if(!source||source.length!==mesh.vertexCount*components)throw `source mesh "${mesh.name}" has an invalid ${components}-component vertex attribute`;
        const result=new source.constructor(localToSource.length*components);
        for(let local=0;local<localToSource.length;local++){
          const src=localToSource[local]*components;
          for(let c=0;c<components;c++)result[local*components+c]=source[src+c];
        }
        return result;
      };
      output.push({
        name:`${mesh.name} [native slot ${output.length+1}]`,material:mesh.material,
        vertexCount:localToSource.length,indexCount:localIndices.length,
        positions:copyAttribute(mesh.positions,3),normals:copyAttribute(mesh.normals,3),uvs:copyAttribute(mesh.uvs,2),
        jointIndices:copyAttribute(mesh.jointIndices,4),jointWeights:copyAttribute(mesh.jointWeights,4),
        indices:Uint16Array.from(localIndices),sourceMeshIndex:sourceIndex,sourceTriangleRange:[start,end]
      });
    }
    partitions.push({sourceMesh:sourceIndex,sourceName:mesh.name,slotParts:count,triangleRanges:ranges});
  }
  if(output.length!==slotCount)throw `four-slot partitioning produced ${output.length} parts, expected ${slotCount}`;
  return {meshes:output,partitions};
}

function asConfig(value={}) {
  const source=value&&typeof value==='object'?value:{};
  const config={...DEFAULT_PLAYABLE_CHARACTER,...source};
  // Before Step 202, false was the implicit default, not necessarily an
  // intentional user choice. Only retain false when the opt-out marker was
  // written by the checkbox handler in Step 202 or newer.
  if(config.customFillAllSkinSlotsExplicit!==true)config.customFillAllSkinSlots=true;
  // Malakai is temporarily unavailable because the in-game retarget did not
  // improve its proportions. Migrate saved selections to the safe default.
  if(config.profile==='malakai')config.profile='twikki';
  // Native base-game presets are complete character selections: they apply
  // to both eyeball-rider classes as well as the main player. Keep the shared
  // target checkbox checked and locked for these profiles.
  if(NATIVE_NPC_PROFILES[config.profile])config.replaceEyeball=true;
  return config;
}
function classOwnedEvents(w,az,c,index) {
  const sorted=w.classes.map((cl,i)=>({entry:cl.entry,i})).sort((a,b)=>a.entry-b.entry);
  const pos=sorted.findIndex(x=>x.i===index), lowerEntry=pos>0?sorted[pos-1].entry:0, owned=[];
  c.events.forEach(([key,off],i)=>{if(off&&lowerEntry<off&&off<c.entry&&az.ins.has(off))owned.push([i,key,off]);});
  return owned;
}
function classInfo(w,az,c) { return siClass(az,c,classOwnedEvents(w,az,c,w.classes.indexOf(c))); }
function findClass(w,name) { return w?.classes?.find(c=>c.name===name)||null; }

function findRigScaleHelper(az,c,wadName,kind) {
  const helper=[...az.subname.entries()].find(([,name])=>name==='sub_1')?.[0];
  if(!Number.isInteger(helper))throw `${wadName}: ${c.name} has no sub_1 scale helper`;
  const [offs]=az.reach([helper]);
  const fmovs=offs.map(off=>az.ins.get(off)).filter(x=>x?.mn==='fmov'&&x.form==='rf8');
  const values=fmovs.map(x=>x.c).sort((a,b)=>a-b);
  const valid=values.length===2&&((values[0]===8&&values[1]===16)||(values[0]===0&&values[1]===0));
  if(!valid)throw `${wadName}: unsupported ${kind} scale helper in ${c.name} at ${hex(helper)} (RF8 immediates: ${values.join(', ')||'none'})`;
  return {helper,fmovs};
}
function zeroRigScaleHelper(A,az,c,wadName,kind) {
  const {helper,fmovs}=findRigScaleHelper(az,c,wadName,kind), changes=[];
  const dv=new DataView(A.buffer,A.byteOffset,A.byteLength);
  for(const ins of fmovs) {
    const raw=dv.getUint32(ins.off,true);
    if((raw&0xff)!==ins.c)throw `${wadName}: unexpected RF8 immediate encoding at ${hex(ins.off)}`;
    if(ins.c!==0){A[ins.off]=0;changes.push({offset:ins.off,from:ins.c,to:0});}
  }
  return {className:c.name,entry:c.entry,helper,changes};
}
// The 20-series NinjaHead copy reapplies its scale three times: twice during
// entry (before and after its bone attachment) and once from event 1. Keep all
// three native Strat_SetScale3 calls and the child lifecycle, but make each
// call's existing XYZ arguments literal 0. This complements the shared helper
// constants above: the second entry-time setter does not call that helper
// again, so relying on its return register is not sufficient for these WADs.
function zeroNinjaHeadScale3Calls(A,w,az,c,wadName) {
  const ci=classInfo(w,az,c),calls=ci.parameters.filter(x=>x.native==='Strat_SetScale3');
  if(calls.length!==3)throw `${wadName}: expected three Strat_SetScale3 calls in ${c.name}; found ${calls.length}`;
  const changes=[],dv=new DataView(A.buffer,A.byteOffset,A.byteLength);
  for(const scaleCall of calls){
    const callIns=az.ins.get(scaleCall.call),native=callIns&&az.native(callIns);
    if(callIns?.mn!=='native'||native?.[0]!=='Strat_SetScale3')throw `${wadName}: ${c.name} scale call at ${hex(scaleCall.call)} is not the expected native Strat_SetScale3`;
    const componentIns=[scaleCall.call-12,scaleCall.call-8,scaleCall.call-4].map(off=>az.ins.get(off));
    if(componentIns.some(x=>x?.mn!=='fmul'||x.form!=='rrr')||componentIns[1].a!==componentIns[0].a+1||componentIns[2].a!==componentIns[1].a+1||callIns.b!==componentIns[0].a){
      throw `${wadName}: ${c.name} Strat_SetScale3 at ${hex(scaleCall.call)} no longer has the verified three-component scale argument sequence`;
    }
    for(const ins of componentIns){
      const raw=dv.getUint32(ins.off,true),op=(raw>>>24)&0xff,dest=(raw>>>16)&0xff;
      if(op!==13||dest!==ins.a||((raw>>>8)&0xff)!==ins.b||(raw&0xff)!==ins.c)throw `${wadName}: unexpected fmul encoding before ${c.name} Strat_SetScale3 at ${hex(ins.off)}`;
      // Instruction words are stored little-endian as [immediate, b, a, op].
      // Re-encode the same-width fmul as fmov rN, 0.0; no calls or branches move.
      A[ins.off]=0;
      A[ins.off+1]=0;
      A[ins.off+3]=57;
      changes.push({offset:ins.off,register:ins.a,from:'fmul',to:'fmov 0.0',scope:scaleCall.scope,scaleCall:scaleCall.call});
    }
  }
  return {className:c.name,entry:c.entry,scaleCalls:calls.map(x=>({scope:x.scope,call:x.call})),zeroedComponents:changes.length,changes};
}
function patchSummaryScreenHead(A,w,az,c,wadName) {
  const ci=classInfo(w,az,c), scaleCalls=ci.parameters.filter(x=>x.native==='Strat_SetScale');
  if(scaleCalls.length!==1)throw `${wadName}: expected one Strat_SetScale in ${c.name}; found ${scaleCalls.length}`;
  const [entryOffsets]=az.reach([c.entry]);
  const helpers=entryOffsets.map(off=>az.ins.get(off)).filter(x=>x?.mn==='call').flatMap(x=>x.targets||[]).filter(off=>az.subname.get(off)==='sub_1');
  if(helpers.length!==1)throw `${wadName}: expected one entry call to sub_1 in ${c.name}; found ${helpers.length}`;
  const [offs]=az.reach([helpers[0]]), fmovs=offs.map(off=>az.ins.get(off)).filter(x=>x?.mn==='fmov'&&x.form==='rf8');
  const values=fmovs.map(x=>x.c).sort((a,b)=>a-b);
  if(!(values.length===2&&((values[0]===8&&values[1]===16)||(values[0]===0&&values[1]===0))))throw `${wadName}: unsupported ${c.name} scale helper immediates ${values.join(', ')}`;
  const dv=new DataView(A.buffer,A.byteOffset,A.byteLength),changes=[];
  for(const ins of fmovs){const raw=dv.getUint32(ins.off,true);if(((raw>>>24)&0xff)!==57||((raw>>>16)&0xff)!==ins.a||(raw&0xff)!==ins.c)throw `${wadName}: unexpected summary-head fmov encoding at ${hex(ins.off)}`;if(ins.c!==0){A[ins.off]=0;changes.push({offset:ins.off,from:ins.c,to:0});}}
  return {className:c.name,entry:c.entry,helper:helpers[0],scaleCall:scaleCalls[0].call,changes};
}
function patchBoxingSpawn(A,w,az,parent,child,wadName) {
  const pi=classInfo(w,az,parent), spawns=pi.parameters.filter(x=>x.native==='Strat_Spawn'&&x.scope==='entry'&&x.args?.[0]?.value===child.name);
  if(spawns.length!==1)throw `${wadName}: expected one ${child.name} spawn in ${parent.name}; found ${spawns.length}`;
  const spawn=spawns[0], imm=az.ins.get(spawn.call-8);
  if(imm?.mn!=='mov'||imm.form!=='ri32'||imm.a!==5||!imm.ext||imm.ext[0]!==0x42b40000&&imm.ext[0]!==0)throw `${wadName}: unsupported ${child.name} spawn scale initializer (${JSON.stringify(imm)})`;
  const hi=classInfo(w,az,child),first=az.ins.get(child.entry),second=az.ins.get(child.entry+8);
  if(first?.mn!=='native'||az.native(first)[0]!=='Strat_SetLit')throw `${wadName}: ${child.name} no longer starts with Strat_SetLit`;
  if(second?.mn!=='native'||az.native(second)[0]!=='Strat_SetScale')throw `${wadName}: ${child.name} no longer calls Strat_SetScale after lighting setup`;
  const scaleCall=hi.parameters.find(x=>x.native==='Strat_SetScale'&&x.call===child.entry+8);
  if(!scaleCall)throw `${wadName}: ${child.name} scale call could not be verified`;
  if(imm.ext[0]!==0){new DataView(A.buffer,A.byteOffset,A.byteLength).setUint32(imm.off+4,0,true);return {parent:parent.name,child:child.name,spawnCall:spawn.call,scaleImmediate:imm.off+4,from:90,to:0,lightingPreserved:true};}
  return {parent:parent.name,child:child.name,spawnCall:spawn.call,scaleImmediate:imm.off+4,from:0,to:0,lightingPreserved:true,alreadyPatched:true};
}

function retargetTwikki({A,B,twikkiA,twikkiB,EC,config}) {
  const {wadName,rig,modelRoot,skeletonRoot,modelOperand,skeletonOperands,expectedBones}=config;
  const report=rig.analyseTwikkiCharacter({ninjaA:A,ninjaB:B,twikkiA,twikkiB,EC});
  report.meshSkinning=rig.prepareTwikkiDeformableMesh({twikkiA,report});
  const bindCheck=rig.validateTwikkiMeshBindPose?.(report.meshSkinning,report);
  if(bindCheck&&(bindCheck.maxPositionResidual>1e-5||bindCheck.maxNormalResidual>1e-5||bindCheck.metrics?.nonFinite))throw `${wadName}: Twikki model no longer reconstructs its bind pose`;
  const plan=rig.buildTwikkiCompactPlayerRigPlan(report);
  if(!plan.allTwikkiBonesMapped||!plan.allPaletteEntriesMapped||!plan.allPartJointsMapped||plan.cycleCount)throw `${wadName}: incomplete Twikki-to-Ninja rig map`;
  if(report.ninja.bones!==expectedBones)throw `${wadName}: expected ${expectedBones}-bone target rig, found ${report.ninja.bones}`;
  if(report.model.renderParts.length!==38)throw `${wadName}: expected 38 Twikki render parts, found ${report.model.renderParts.length}`;

  const targetS=EC.SrcCtx(A,B),twikkiS=EC.SrcCtx(twikkiA,twikkiB),builder=EC.Builder(A,B);
  const targetClass=name=>targetS.w.classes.find(c=>c.name===name)?.off??null;
  const tr=EC.resResolver(twikkiS,targetS);
  const modelMap=EC.copyGraph(twikkiS,builder,[modelRoot],{res:tr.hook,cls:targetClass},{addRes:true});
  const nr=EC.resResolver(targetS,targetS);
  const skeletonMap=EC.copyGraph(targetS,builder,[skeletonRoot],{res:nr.hook,cls:targetClass},{addRes:true});
  const built=builder.finish();A=built.A;B=built.B;
  const modelEx=modelMap.get(modelRoot),descriptor=modelMap.get(0x203d40),skin=modelMap.get(0x203da0),skeleton=skeletonMap.get(skeletonRoot);
  if([modelEx,descriptor,skin,skeleton].some(x=>!Number.isInteger(x)))throw `${wadName}: copied Twikki model or target skeleton graph is incomplete`;

  const palettePtr=u32(A,skin+8),paletteCount=u32(A,skin+4);
  if(!palettePtr||paletteCount!==report.jointPalette.count)throw `${wadName}: copied Twikki skin palette header is invalid`;
  for(let i=0;i<paletteCount;i++){
    const from=u16(A,palettePtr+i*2),to=plan.twikkiToNinja[from];
    if(!Number.isInteger(to)||to<0||to>=expectedBones)throw `${wadName}: invalid skin palette map for Twikki bone ${from}`;
    w16(A,palettePtr+i*2,to);
  }
  const remappedParts=[];
  for(const part of report.model.renderParts){
    const dest=modelMap.get(part.p);if(!Number.isInteger(dest))throw `${wadName}: Twikki model part ${part.index} did not copy`;
    const from=u16(twikkiA,part.p+0x3c),to=from===0xffff?0xffff:plan.twikkiToNinja[from];
    if(from!==0xffff&&(!Number.isInteger(to)||to<0||to>=expectedBones))throw `${wadName}: invalid part joint ${from} in part ${part.index}`;
    w16(A,dest+0x3c,to);remappedParts.push({part:part.index,from,to});
  }
  const restPtr=u32(A,skeleton+0x18),ibmPtr=u32(A,skeleton+0x30);
  if(!restPtr||!ibmPtr)throw `${wadName}: copied target skeleton lacks rest/inverse-bind arrays`;
  for(let i=0;i<expectedBones;i++)for(let r=0;r<4;r++)for(let c=0;c<4;c++){
    const k=r*4+c;wf32(A,restPtr+i*64+k*4,plan.local[i][r][c]);wf32(A,ibmPtr+i*64+k*4,plan.ibm[i][r][c]);
  }
  const imp=fixups(B);
  if(!imp.rel.has(modelOperand))throw `${wadName}: model operand ${hex(modelOperand)} is not relocated`;
  for(const off of skeletonOperands)if(!imp.rel.has(off))throw `${wadName}: skeleton operand ${hex(off)} is not relocated`;
  // Main Ninja has two skeleton assignments. The Eyeball_Ninja class has one.
  w32(A,modelOperand,modelEx);for(const off of skeletonOperands)w32(A,off,skeleton);

  const outImp=fixups(B),outModels=EC.parseModels(A,B),group=(outModels.modelGroups||[]).find(g=>g.descriptor===descriptor&&String(g.name).toLowerCase()==='twikki');
  if(!group||group.parts.length!==38)throw `${wadName}: Twikki model did not read back with all 38 parts`;
  if(u32(A,modelEx)!==descriptor||u32(A,modelEx+4)!==skin)throw `${wadName}: copied ModelEx points to the wrong descriptor or skin`;
  if(u32(A,skeleton)!==expectedBones)throw `${wadName}: output skeleton bone count mismatch`;
  if(!outImp.rel.has(modelOperand)||skeletonOperands.some(off=>!outImp.rel.has(off)))throw `${wadName}: model/skeleton relocation flags were lost`;
  if(u32(A,modelOperand)!==modelEx||skeletonOperands.some(off=>u32(A,off)!==skeleton))throw `${wadName}: player resource operands failed readback`;
  const finalPalette=Array.from({length:paletteCount},(_,i)=>u16(A,u32(A,skin+8)+i*2));
  if(finalPalette.some(x=>x>=expectedBones))throw `${wadName}: output palette contains an out-of-range bone`;
  for(const part of remappedParts){const source=report.model.renderParts[part.part],dest=modelMap.get(source.p);if(u16(A,dest+0x3c)!==part.to)throw `${wadName}: model-part joint readback failed for part ${part.part}`;}
  let restError=0,ibmError=0;
  for(let i=0;i<expectedBones;i++)for(let r=0;r<4;r++)for(let c=0;c<4;c++){
    const k=r*4+c;restError=Math.max(restError,Math.abs(f32(A,restPtr+i*64+k*4)-plan.local[i][r][c]));ibmError=Math.max(ibmError,Math.abs(f32(A,ibmPtr+i*64+k*4)-plan.ibm[i][r][c]));
  }
  if(restError>2e-7||ibmError>2e-7)throw `${wadName}: skeleton matrix readback mismatch (rest ${restError}, inverse-bind ${ibmError})`;
  return {A,B,report:{kind:wadName===MAIN.wad?'main-player':'eyeball-player',modelEx,descriptor,skin,skeleton,bones:expectedBones,animations:report.ninja.animations,modelParts:group.parts.length,paletteEntries:paletteCount,remappedParts:remappedParts.length,restMatrixReadbackError:restError,inverseBindReadbackError:ibmError,bindPose:bindCheck?.maxPositionResidual??null,copyStats:{model:modelMap.stats,skeleton:skeletonMap.stats}}};
}


// Custom .inichar assets are authored against the retail 46-bone Ninja rig.
// Unlike the Twikki retarget path, this diagnostic writer keeps Ninja's complete
// native ModelEx and all four original A6 slots. It replaces the leading slots
// with custom meshes while retaining unused native skinned slots and records.
function buildCustomNinjaVariant({A,B,EC,config,wadName=MAIN.wad}) {
  const target=CUSTOM_TARGETS[wadName];
  if(!target)throw `${wadName}: custom .inichar replacement is not supported for this LCS target`;
  const asset=config.customRiggedCharacter;
  if(!asset||typeof asset.bundle!=='string')throw `${wadName}: import a validated .inichar character before building the custom profile`;
  let character;
  try{character=parseIninjaCharacterBundle(base64ToBytes(asset.bundle));}
  catch(e){throw `${wadName}: could not decode the saved .inichar asset: ${e?.message||e}`;}
  const {materials}=character;
  const sourceMeshes=character.meshes;
  let meshes=sourceMeshes;
  // v1 was exported with a sideways Blender armature (height along Blender Y).
  // Rotate its already game-mapped positions/normals into the corrected v2
  // Ninja authoring basis: (x,y,z) -> (x,z,-y). New v2 bundles are canonical.
  if(character.legacyOrientationCorrection){
    for(const mesh of sourceMeshes){
      for(let i=0;i<mesh.positions.length;i+=3){const x=mesh.positions[i],y=mesh.positions[i+1],z=mesh.positions[i+2];mesh.positions[i]=x;mesh.positions[i+1]=z;mesh.positions[i+2]=-y;}
      for(let i=0;i<mesh.normals.length;i+=3){const x=mesh.normals[i],y=mesh.normals[i+1],z=mesh.normals[i+2];mesh.normals[i]=x;mesh.normals[i+1]=z;mesh.normals[i+2]=-y;}
    }
  }
  const NINJA_NATIVE_SKIN_PART_LIMIT=4;
  let slotPartitions=sourceMeshes.map((m,i)=>({sourceMesh:i,sourceName:m.name,slotParts:1,triangleRanges:[[0,m.indexCount/3]]}));
  if(config.customFillAllSkinSlots){
    if(sourceMeshes.length>NINJA_NATIVE_SKIN_PART_LIMIT)throw `${wadName}: full-body mode can combine at most ${NINJA_NATIVE_SKIN_PART_LIMIT} source mesh/material parts into Ninja's four skinned slots`;
    const split=splitCustomMeshesAcrossNativeSkinSlots(sourceMeshes,NINJA_NATIVE_SKIN_PART_LIMIT);
    meshes=split.meshes;slotPartitions=split.partitions;
  }
  if(!meshes.length||meshes.length>NINJA_NATIVE_SKIN_PART_LIMIT)throw `${wadName}: the original Ninja ModelEx has ${NINJA_NATIVE_SKIN_PART_LIMIT} native per-vertex-skinned render-part slots; this custom character has ${meshes.length}. Merge meshes/material sections or reduce to four parts for now`;
  for(let i=0;i<materials.length;i++){
    const m=materials[i];
    if(m.alphaMode!=='OPAQUE')throw `${wadName}: material "${m.name}" uses ${m.alphaMode}; the custom player writer currently supports OPAQUE materials only`;
  }

  // The player code points to Ninja's native ModelEx object, not to a loose
  // render scaffold. Preserve that root and every secondary Ninja model link:
  // attachments, head/eye components, and other player-owned submodels are
  // part of the runtime object graph and must not be replaced with Twikki's.
  const modelEx=u32(A,target.modelOperand);
  if(modelEx!==target.modelEx)throw `${wadName}: expected the original Ninja ModelEx root at ${hex(target.modelEx)}, found ${hex(modelEx)}`;
  const descriptor=u32(A,modelEx),skin=u32(A,modelEx+4);
  if(descriptor!==target.descriptor||skin!==target.skin)throw `${wadName}: original Ninja ModelEx descriptor/Skin pointers do not match the validated retail template`;
  const originalModelRootBytes=A.slice(modelEx,modelEx+0x100);
  const originalDescriptorRoot=u32(A,descriptor),originalTranslucentRoot=u32(A,descriptor+4);
  if(!originalDescriptorRoot||originalTranslucentRoot!==0)throw `${wadName}: original Ninja descriptor does not have the expected opaque-only main render root`;
  const descriptorSkinPartCount=u32(A,descriptor+8);
  if(descriptorSkinPartCount!==NINJA_NATIVE_SKIN_PART_LIMIT)throw `${wadName}: original Ninja descriptor declares ${descriptorSkinPartCount} skinned parts; expected ${NINJA_NATIVE_SKIN_PART_LIMIT}`;

  // Walk Ninja's actual descriptor-owned render chain. The first four entries
  // are A6/0x20 per-vertex-skinned parts; the following 34 are rigid 0x26 parts
  // attached to individual joints. The descriptor +8 field is the skinned-part
  // count (not the total linked-list length). This diagnostic deliberately keeps
  // Ninja's native value of four even when only one or more leading slots are
  // replaced, because the shortened one-slot chain previously rendered but did
  // not deform in-game.
  const originalImp=fixups(B),allParts=[],seenParts=new Set();
  let part=originalDescriptorRoot;
  while(part){
    if(!Number.isInteger(part)||part<0||part+0x48>A.length)throw `${wadName}: original Ninja render chain contains an invalid part pointer`;
    if(seenParts.has(part))throw `${wadName}: original Ninja render chain contains a cycle`;
    seenParts.add(part);allParts.push(part);
    const link=part+0x44;
    if(!originalImp.rel.has(link)){
      if(u32(A,link)!==0)throw `${wadName}: original Ninja render chain has an unrelocated nonzero tail link`;
      break;
    }
    part=u32(A,link);
  }
  const originalSkinParts=allParts.filter(p=>u32(A,u32(A,p+0x0c)+4)===0xa6&&u16(A,p+0x3c)===0xffff);
  if(originalSkinParts.length!==descriptorSkinPartCount)throw `${wadName}: Ninja descriptor declares ${descriptorSkinPartCount} skinned parts but the linked chain contains ${originalSkinParts.length}`;
  if(originalSkinParts.some((p,i)=>allParts[i]!==p))throw `${wadName}: Ninja's skinned render parts are no longer a contiguous chain prefix`;
  const originalRigidParts=allParts.slice(descriptorSkinPartCount);
  if(originalRigidParts.some(p=>u32(A,u32(A,p+0x0c)+4)!==0x26||u16(A,p+0x3c)===0xffff))throw `${wadName}: original Ninja rigid attachment tail no longer matches its 0x26 single-joint layout`;
  const targetParts=originalSkinParts.slice(0,meshes.length);
  const nativeSkinSegments=locateNativeSkinRecordSegments(A,skin,originalSkinParts,wadName);

  // Preserve both Ninja skeleton assignments and all original rest/inverse-bind
  // matrices. The custom path must never run Twikki's 30->46 retarget operation.
  const skeletonAssignments=target.skeletonOperands.map(off=>u32(A,off));
  if(skeletonAssignments.some(x=>x!==target.skeletonRoot))throw `${wadName}: original Ninja skeleton assignments no longer match the expected ${target.expectedBones}-bone template`;
  const skeletonRoot=skeletonAssignments[0],restPtr=u32(A,skeletonRoot+0x18),ibmPtr=u32(A,skeletonRoot+0x30);
  if(u32(A,skeletonRoot)!==target.expectedBones)throw `${wadName}: target skeleton has ${u32(A,skeletonRoot)} bones; expected ${target.expectedBones}`;
  if(!restPtr||!ibmPtr||skeletonRoot+0x34>A.length||restPtr+target.expectedBones*64>A.length||ibmPtr+target.expectedBones*64>A.length)throw `${wadName}: original Ninja skeleton bind arrays are unavailable`;
  const restBytes=A.slice(restPtr,restPtr+target.expectedBones*64),ibmBytes=A.slice(ibmPtr,ibmPtr+target.expectedBones*64);
  // Check the native target's bone identities and hierarchy against the custom
  // bundle's validated retail template. Eyeball targets must match the first
  // 44 bones exactly; the last two Blender template helpers are not in their rig.
  const skeletonImp=fixups(B),boneRecordsOff=skeletonImp.rel.has(skeletonRoot+0x1c)?u32(A,skeletonRoot+0x1c):0;
  if(!boneRecordsOff||boneRecordsOff+target.expectedBones*0xb0>A.length)throw `${wadName}: target skeleton bone-record table is unavailable`;
  const nativeDv=new DataView(A.buffer,A.byteOffset,A.byteLength);
  for(let i=0;i<target.expectedBones;i++){
    let end=boneRecordsOff+i*0xb0;while(end<boneRecordsOff+(i+1)*0xb0&&A[end]!==0)end++;
    if(end===boneRecordsOff+(i+1)*0xb0)throw `${wadName}: native bone ${i} name is not null-terminated`;
    const nativeName=String.fromCharCode(...A.subarray(boneRecordsOff+i*0xb0,end));
    const nativeParent=nativeDv.getInt32(boneRecordsOff+i*0xb0+0x18,true),expectedBone=character.rigTemplate.bones[i];
    if(nativeName!==expectedBone.name||nativeParent!==expectedBone.parent)throw `${wadName}: native skeleton bone ${i} (${nativeName}, parent ${nativeParent}) does not match .inichar template bone ${expectedBone.name}, parent ${expectedBone.parent}`;
  }
  if(target.expectedBones===44){
    if(character.rigTemplate.bones.length!==46)throw `${wadName}: 44-bone eyeball target requires the supported 46-bone Ninja authoring template`;
    for(let i=0;i<44;i++){const a=character.rigTemplate.bones[i],b=NINJA_PLAYER_RIG_TEMPLATE.bones[i];if(a.name!==b.name||a.parent!==b.parent)throw `${wadName}: .inichar bone ${i} is not compatible with the native 44-bone eyeball-rider prefix`;}
  }
  const targetS=EC.SrcCtx(A,B),builder=EC.Builder(A,B);

  // The Skin palette is not compacted. Retain Ninja's complete, exact 33-entry
  // native palette and write each vertex's influences as slots into that list.
  if(u32(A,skin)!==0x54bb10||u32(A,skin+4)!==NINJA_SKIN_BONE_INDICES.length)throw `${wadName}: original Ninja Skin vtable or 33-entry palette header is invalid`;
  const paletteOff=u32(A,skin+8),originalRecordsOff=u32(A,skin+12),originalRecordCount=u32(A,skin+16);
  if(!paletteOff||!originalRecordsOff||originalRecordCount!==target.skinRecordCount)throw `${wadName}: original Ninja Skin palette/record resources are incomplete (found ${originalRecordCount}, expected ${target.skinRecordCount})`;
  const originalPalette=Array.from({length:NINJA_SKIN_BONE_INDICES.length},(_,i)=>u16(A,paletteOff+i*2));
  if(originalPalette.some((bone,i)=>bone!==NINJA_SKIN_BONE_INDICES[i]))throw `${wadName}: retail Ninja Skin palette differs from the validated 33-bone map`;
  const paletteSlotByBone=new Map(NINJA_SKIN_BONE_INDICES.map((bone,slot)=>[bone,slot]));

  // Find a native Ninja type-1 32-bit TGA texture resource template, preserving
  // the target game's own resource vtable and loader fields (not Twikki's).
  let textureTemplate=null;
  for(const src of originalImp[0x80000001]||[]){
    if(src<0||src+0x20>A.length||!originalImp.rel.has(src+0x10))continue;
    const rels=[...originalImp.rel].filter(o=>o>=src&&o<src+0x20).map(o=>o-src);
    if(rels.length!==1||rels[0]!==0x10)continue;
    const tga=u32(A,src+0x10),w=u32(A,src+4),h=u32(A,src+8);
    if(!tga||tga+18>A.length||A[tga+2]!==2||A[tga+16]!==32)continue;
    const tw=u16(A,tga+12),th=u16(A,tga+14);
    if(!tw||!th||tw!==w||th!==h||tga+18+tw*th*4>A.length)continue;
    textureTemplate={src};break;
  }
  if(!textureTemplate)throw `${wadName}: no validated native Ninja type-1 texture resource header was found`;

  const doubleSidedTriangles=(indices,label)=>{
    if(!indices||indices.length<3||indices.length%3)throw `${label}: custom mesh index buffer must contain complete triangles`;
    const out=new Uint16Array(indices.length*2);let at=0;
    for(let i=0;i<indices.length;i+=3){const a=indices[i],b=indices[i+1],c=indices[i+2];out[at++]=a;out[at++]=b;out[at++]=c;out[at++]=a;out[at++]=c;out[at++]=b;}
    return out;
  };
  const makeStrip=indices=>{
    if(!indices||indices.length<3||indices.length%3)throw `${wadName}: custom mesh index buffer must contain complete triangles`;
    const out=[indices[0],indices[1],indices[2]];
    for(let t=3;t<indices.length;t+=3){const a=indices[t],b=indices[t+1],c=indices[t+2],last=out[out.length-1],odd=((out.length+2)&1)!==0;out.push(last,odd?b:a,odd?b:a,odd?a:b,c);}
    if(out.length>65535)throw `${wadName}: a custom mesh exceeds the 65,535-index native strip limit after material-sidedness expansion`;
    return Uint16Array.from(out);
  };
  const srgbToLinear=x=>{x=Math.max(0,Math.min(1,x));return x<=0.04045?x/12.92:Math.pow((x+0.055)/1.055,2.4);};
  const linearToSrgb=x=>{x=Math.max(0,Math.min(1,x));return x<=0.0031308?12.92*x:1.055*Math.pow(x,1/2.4)-0.055;};
  const bakedTextures=new Map();
  const bakeTexture=(material,index)=>{
    if(bakedTextures.has(index))return bakedTextures.get(index);
    let bytes;
    if(material.texture){const source=character.textures.get(material.texture);if(!source)throw `${wadName}: custom material "${material.name}" refers to missing texture ${material.texture}`;bytes=source.slice();if(bytes[2]!==2||bytes[16]!==32)throw `${wadName}: custom material "${material.name}" needs a 32-bit truecolour TGA texture`;}
    else{bytes=new Uint8Array(18+4*4*4);bytes[2]=2;bytes[12]=4;bytes[14]=4;bytes[16]=32;for(let p=18;p<bytes.length;p+=4)bytes.set([255,255,255,255],p);}
    const idEnd=18+bytes[0],tw=u16(bytes,12),th=u16(bytes,14),factor=material.baseColor||[1,1,1,1];
    if(!tw||!th||bytes.length<idEnd+tw*th*4)throw `${wadName}: custom material "${material.name}" contains a truncated TGA texture`;
    for(let p=idEnd;p<idEnd+tw*th*4;p+=4){bytes[p]=Math.round(linearToSrgb(srgbToLinear(bytes[p]/255)*factor[2])*255);bytes[p+1]=Math.round(linearToSrgb(srgbToLinear(bytes[p+1]/255)*factor[1])*255);bytes[p+2]=Math.round(linearToSrgb(srgbToLinear(bytes[p+2]/255)*factor[0])*255);bytes[p+3]=Math.round(bytes[p+3]*factor[3]);}
    const result=bytes.subarray(0,idEnd+tw*th*4).slice();bakedTextures.set(index,result);return result;
  };

  const sourceVertexCount=sourceMeshes.reduce((sum,mesh)=>sum+mesh.vertexCount,0);
  const totalRenderVertices=meshes.reduce((sum,mesh)=>sum+mesh.vertexCount,0);
  if(totalRenderVertices>MAX_NATIVE_SKIN_RECORDS)throw `${wadName}: the custom character has ${totalRenderVertices.toLocaleString()} skinned vertices; the current safe native Skin allocation limit is ${MAX_NATIVE_SKIN_RECORDS.toLocaleString()}`;
  const records=[],recordsByMesh=[],boneRemapCounts=new Map();
  for(let mi=0;mi<meshes.length;mi++){
    const mesh=meshes[mi];
    if(!Number.isInteger(mesh.material)||mesh.material<0||mesh.material>=materials.length)throw `${wadName}: mesh "${mesh.name}" has an invalid material index`;
    const meshRecords=[];
    for(let v=0;v<mesh.vertexCount;v++){
      const pos=Array.from(mesh.positions.subarray(v*3,v*3+3)),normal=Array.from(mesh.normals.subarray(v*3,v*3+3)),influences=[];
      for(let k=0;k<4;k++){
        const weight=Number(mesh.jointWeights[v*4+k]),sourceBone=Number(mesh.jointIndices[v*4+k]);
        if(weight>1e-6){
          if(!Number.isInteger(sourceBone)||sourceBone<0||sourceBone>=target.expectedBones)throw `${wadName}: mesh "${mesh.name}" vertex ${v} references invalid ${target.expectedBones}-bone Ninja target bone ${sourceBone}`;
          const bone=resolveNinjaSkinBone(sourceBone);
          if(bone!==sourceBone){const key=`${sourceBone}:${bone}`;boneRemapCounts.set(key,(boneRemapCounts.get(key)||0)+1);}
          const old=influences.find(x=>x.bone===bone);if(old)old.weight+=weight;else influences.push({bone,weight});
        }
      }
      // Retail Ninja records keep active weights in descending order. Preserve
      // that native convention rather than ordering by bone ID; the engine may
      // consume the packed influences in their stored order. Ties are stable by
      // native palette slot for deterministic output.
      influences.sort((a,b)=>b.weight-a.weight||paletteSlotByBone.get(a.bone)-paletteSlotByBone.get(b.bone));
      const sum=influences.reduce((n,x)=>n+x.weight,0);
      if(influences.length<1||influences.length>3||!Number.isFinite(sum)||Math.abs(sum-1)>0.001)throw `${wadName}: mesh "${mesh.name}" vertex ${v} does not have 1–3 valid weights summing to 1 after Ninja deform-bone mapping`;
      for(const influence of influences){if(!paletteSlotByBone.has(influence.bone))throw `${wadName}: mapped bone ${influence.bone} is absent from Ninja's native Skin palette`;influence.weight/=sum;}
      const record={pos,normal,influences};records.push(record);meshRecords.push(record);
    }
    recordsByMesh.push(meshRecords);
  }
  if(records.length!==totalRenderVertices)throw `${wadName}: native Skin record count ${records.length} does not match the ${totalRenderVertices} custom render vertices`;

  // Keep the original native Skin segment order. Retail 9-95.LCS stores the
  // four slot ranges at record offsets [38, 358, 0, 8] for render parts [0,1,2,3]
  // (the sorted segment order is parts [2,3,0,1]). Replace only segments for
  // custom slots; copy all unused native segments byte-for-byte.
  const outputSkinSegments=nativeSkinSegments.ordered.map(segment=>({
    ...segment,replaced:segment.partIndex<meshes.length,
    outputCount:segment.partIndex<meshes.length?recordsByMesh[segment.partIndex].length:segment.count
  }));
  const outputSkinRecordCount=outputSkinSegments.reduce((sum,segment)=>sum+segment.outputCount,0);
  if(outputSkinRecordCount>MAX_NATIVE_SKIN_RECORDS)throw `${wadName}: the combined custom/native Skin table has ${outputSkinRecordCount.toLocaleString()} records; the current safe native Skin allocation limit is ${MAX_NATIVE_SKIN_RECORDS.toLocaleString()}`;
  const recordOff=builder.alloc(outputSkinRecordCount*0x30,16);let outputCursor=0;
  for(const segment of outputSkinSegments){
    segment.outputStart=outputCursor;
    if(segment.replaced){
      const partRecords=recordsByMesh[segment.partIndex];
      for(let i=0;i<partRecords.length;i++){
        const rec=partRecords[i],off=recordOff+(outputCursor+i)*0x30;
        for(let k=0;k<3;k++)wf32(builder.A,off+k*4,rec.pos[k]);
        for(let k=0;k<3;k++)wf32(builder.A,off+12+k*4,rec.normal[k]);
        for(let k=0;k<3;k++){const influence=rec.influences[k];wf32(builder.A,off+24+k*4,influence?.weight||0);w32(builder.A,off+36+k*4,influence?paletteSlotByBone.get(influence.bone):0);}
      }
    }else{
      const sourceStart=nativeSkinSegments.recordPtr+segment.start*0x30,byteLength=segment.count*0x30;
      builder.A.set(A.subarray(sourceStart,sourceStart+byteLength),recordOff+outputCursor*0x30);
    }
    outputCursor+=segment.outputCount;
  }
  if(outputCursor!==outputSkinRecordCount)throw `${wadName}: combined Skin segment assembly ended at ${outputCursor}, expected ${outputSkinRecordCount}`;
  w32(builder.A,skin+12,recordOff);w32(builder.A,skin+16,outputSkinRecordCount);builder.addRel(skin+12);

  const textureOffsets=new Map(),addedTextures=[];
  for(let mi=0;mi<materials.length;mi++){
    const used=meshes.some(m=>m.material===mi);if(!used)continue;
    const tga=bakeTexture(materials[mi],mi),tw=u16(tga,12),th=u16(tga,14);
    const texOff=builder.alloc(0x20,16),tgaOff=builder.alloc(tga.length,16);
    builder.A.set(A.subarray(textureTemplate.src,textureTemplate.src+0x20),texOff);builder.A.set(tga,tgaOff);
    w32(builder.A,texOff+4,tw);w32(builder.A,texOff+8,th);w32(builder.A,texOff+0x10,tgaOff);w32(builder.A,texOff+0x14,tga.length);w32(builder.A,texOff+0x18,1);
    const rels=[];builder.addRelTo(rels,texOff+0x10);builder.addSpec(1,texOff,rels);
    textureOffsets.set(mi,texOff);addedTextures.push({material:materials[mi].name,offset:texOff,width:tw,height:th,bytes:tga.length});
  }

  for(let mi=0;mi<meshes.length;mi++){
    const mesh=meshes[mi],part=targetParts[mi],meshOff=u32(A,part+0x0c),meta=u32(A,part+0x38),sidecar=u32(A,part+0x30),texture=textureOffsets.get(mesh.material);
    if(!meshOff||!meta||!sidecar||!texture)throw `${wadName}: custom mesh ${mi} lacks an original Ninja skinned mesh, range/sidecar records or material texture`;
    const nativeVertexCount=u32(A,meshOff+12),nativeIndexCount=u32(A,meshOff+20);
    if(u32(A,meta+0x0c)!==descriptor)throw `${wadName}: Ninja skinned part ${mi} has an unexpected native descriptor link`;
    // The per-part +0x30 sidecar duplicates the active vertex and strip ranges.
    // Retail A6 parts keep these in sync with Mesh (+0x0c/+0x14) and the main
    // metadata (+0x04/+0x08). Keeping all three copies in sync avoids a stale
    // native per-part range when the custom mesh replaces a retail slot.
    if(u32(A,sidecar+0x28)!==nativeVertexCount||u32(A,sidecar+0x2c)!==nativeIndexCount-2||u32(A,sidecar+0x30)!==descriptor)throw `${wadName}: Ninja skinned part ${mi} has an unrecognised native deformation sidecar layout`;
    const material=materials[mesh.material],drawIndices=material.doubleSided?doubleSidedTriangles(mesh.indices,`${wadName} / ${mesh.name}`):mesh.indices;
    const strip=makeStrip(drawIndices),vertexCount=mesh.vertexCount,indexCount=strip.length;
    if(!vertexCount||vertexCount>65535||indexCount<3)throw `${wadName}: custom mesh "${mesh.name}" has invalid vertex or index counts`;
    const vertexOff=builder.alloc(vertexCount*0x20,16),indexOff=builder.alloc(indexCount*2,2),vd=new DataView(builder.A.buffer);
    for(let v=0;v<vertexCount;v++){const p=vertexOff+v*0x20;vd.setFloat32(p,mesh.positions[v*3],true);vd.setFloat32(p+4,mesh.positions[v*3+1],true);vd.setFloat32(p+8,mesh.positions[v*3+2],true);vd.setFloat32(p+12,mesh.normals[v*3],true);vd.setFloat32(p+16,mesh.normals[v*3+1],true);vd.setFloat32(p+20,mesh.normals[v*3+2],true);vd.setFloat32(p+24,mesh.uvs[v*2],true);vd.setFloat32(p+28,mesh.uvs[v*2+1],true);}
    for(let i=0;i<indexCount;i++)vd.setUint16(indexOff+i*2,strip[i],true);
    // Keep the native Ninja part object/flags/joint sentinel. Replace its
    // texture and mesh payload; preserve unrelated metadata and cross-part refs.
    w32(builder.A,part+0x10,texture);
    w32(builder.A,meta,5);w32(builder.A,meta+4,vertexCount);w32(builder.A,meta+8,indexCount-2);
    // Preserve the metadata's cross-part resource references byte-for-byte.
    // The per-part sidecar independently duplicates vertex and strip ranges;
    // keep those counts synchronised with the rewritten Mesh and main metadata.
    w32(builder.A,sidecar+0x28,vertexCount);w32(builder.A,sidecar+0x2c,indexCount-2);
    w32(builder.A,meshOff+4,0xa6);w32(builder.A,meshOff+8,0x20);w32(builder.A,meshOff+12,vertexCount);w32(builder.A,meshOff+16,vertexOff);w32(builder.A,meshOff+20,indexCount);w32(builder.A,meshOff+24,indexOff);
    builder.addRel(meshOff+16);builder.addRel(meshOff+24);
  }

  // Ninja's original 34-part rigid tail is not part of the four A6 Skin slots.
  // It contains the visible arms, forearms, hands/fingers, thighs, calves,
  // feet and toes, each attached to one specific skeleton joint. Filling all
  // four A6 slots alone therefore leaves the original limbs visible. In full
  // body mode, retain every rigid part object, resource pointer, vertex buffer,
  // joint binding, count and descriptor link, but collapse each existing
  // triangle strip to a repeated valid vertex index. All submitted triangles
  // become degenerate (zero area) and cannot render; the native chain remains
  // intact, so this avoids deleting parts or changing the player's ModelEx.
  const suppressedRigidParts=[];
  if(config.customFillAllSkinSlots){
    const touchedIndexBuffers=new Set();
    for(let rigidIndex=0;rigidIndex<originalRigidParts.length;rigidIndex++){
      const rigidPart=originalRigidParts[rigidIndex],rigidMesh=u32(A,rigidPart+0x0c);
      const vertexCount=u32(A,rigidMesh+12),vertexPtr=u32(A,rigidMesh+16),indexCount=u32(A,rigidMesh+20),indexPtr=u32(A,rigidMesh+24),joint=u16(A,rigidPart+0x3c);
      if(!rigidMesh||u32(A,rigidMesh+4)!==0x26||!vertexCount||!vertexPtr||vertexPtr+vertexCount*0x20>A.length||indexCount<3||!indexPtr||indexPtr+indexCount*2>A.length||joint===0xffff)throw `${wadName}: rigid Ninja body part ${rigidIndex} has an invalid native mesh/vertex/index/joint layout`;
      if(touchedIndexBuffers.has(indexPtr))throw `${wadName}: rigid Ninja body part ${rigidIndex} unexpectedly shares an index buffer with another rigid part`;
      touchedIndexBuffers.add(indexPtr);
      const safeIndex=u16(A,indexPtr);
      if(safeIndex>=vertexCount)throw `${wadName}: rigid Ninja body part ${rigidIndex} begins with an out-of-range index ${safeIndex}`;
      for(let j=0;j<indexCount;j++){
        const oldIndex=u16(A,indexPtr+j*2);
        if(oldIndex>=vertexCount)throw `${wadName}: rigid Ninja body part ${rigidIndex} index ${j} references vertex ${oldIndex} outside ${vertexCount}`;
        w16(builder.A,indexPtr+j*2,safeIndex);
      }
      suppressedRigidParts.push({partIndex:rigidIndex,part:rigidPart,mesh:rigidMesh,joint,vertexCount,indexCount,indexPtr,degenerateIndex:safeIndex});
    }
  }

  // Both modes retain Ninja's complete 38-part chain and its native descriptor
  // count. Diagnostic mode changes only the requested A6 slot payloads. Full
  // body mode additionally suppresses the 34 rigid single-joint limb meshes;
  // their objects and joint bindings remain available to the player runtime.
  const built=builder.finish();A=built.A;B=built.B;
  // Custom characters must not inherit the stock player's belt-upgrade tint.
  // Keep the player script intact and use only a native name already present in
  // the same Ninja ModelEx; every expected source field is checked before write.
  const beltColourSuppression=target.beltTint?disableNinjaBeltTintForCustomCharacter(A,modelEx,wadName):null;

  // Verify the original player ModelEx and its secondary refs are byte-exact.
  const outImp=fixups(B),parsed=EC.parseModels(A,B),renderParts=[],seenRenderParts=new Set();
  if(u32(A,target.modelOperand)!==modelEx||u32(A,modelEx)!==descriptor||u32(A,modelEx+4)!==skin)throw `${wadName}: custom build changed the original Ninja player ModelEx/descriptor/Skin pointers`;
  if(!originalModelRootBytes.every((v,i)=>A[modelEx+i]===v))throw `${wadName}: custom build changed a Ninja ModelEx secondary model/attachment reference`;
  if(!outImp.rel.has(descriptor)||u32(A,descriptor)!==originalDescriptorRoot)throw `${wadName}: original Ninja opaque render root was lost`;
  if(u32(A,descriptor+4)!==0||outImp.rel.has(descriptor+4))throw `${wadName}: original Ninja translucent root is no longer null`;
  if(u32(A,descriptor+8)!==NINJA_NATIVE_SKIN_PART_LIMIT)throw `${wadName}: diagnostic build changed Ninja's native four-skinned-part descriptor count`;
  let renderPart=u32(A,descriptor);
  while(renderPart){
    if(!Number.isInteger(renderPart)||renderPart<0||renderPart+0x48>A.length)throw `${wadName}: custom Ninja render chain contains an invalid pointer`;
    if(seenRenderParts.has(renderPart))throw `${wadName}: custom Ninja render chain contains a cycle`;
    const ordinal=renderParts.length,meshOff=u32(A,renderPart+0x0c),format=meshOff?u32(A,meshOff+4):0,joint=u16(A,renderPart+0x3c);
    if(ordinal<NINJA_NATIVE_SKIN_PART_LIMIT){
      if(format!==0xa6||joint!==0xffff)throw `${wadName}: native skinned slot ${ordinal} no longer has its A6/FFFF per-vertex layout`;
    }else if(format!==0x26||joint===0xffff){
      throw `${wadName}: retained Ninja rigid attachment ${ordinal-NINJA_NATIVE_SKIN_PART_LIMIT} no longer has its native 0x26 single-joint layout`;
    }
    seenRenderParts.add(renderPart);renderParts.push(renderPart);
    const link=renderPart+0x44;
    if(!outImp.rel.has(link)){if(u32(A,link)!==0)throw `${wadName}: custom Ninja render-chain tail contains an unrelocated nonzero link`;break;}
    renderPart=u32(A,link);
  }
  if(renderParts.length!==allParts.length||targetParts.some((p,i)=>renderParts[i]!==p)||originalSkinParts.slice(meshes.length).some((p,i)=>renderParts[meshes.length+i]!==p)||originalRigidParts.some((p,i)=>renderParts[NINJA_NATIVE_SKIN_PART_LIMIT+i]!==p))throw `${wadName}: diagnostic chain does not retain all four original Ninja skinned slots followed by the untouched rigid tail`;
  if(originalSkinParts.some((p,i)=>u32(A,u32(A,p+0x0c)+4)!==0xa6||u16(A,p+0x3c)!==0xffff))throw `${wadName}: one of Ninja's four A6 slots was removed from the diagnostic chain`;
  if(renderParts.slice(NINJA_NATIVE_SKIN_PART_LIMIT).some(p=>u32(A,u32(A,p+0x0c)+4)!==0x26||u16(A,p+0x3c)===0xffff))throw `${wadName}: original rigid attachment chain was changed into a skinned part`;
  if(config.customFillAllSkinSlots){
    if(suppressedRigidParts.length!==originalRigidParts.length)throw `${wadName}: full-body mode suppressed ${suppressedRigidParts.length}/${originalRigidParts.length} rigid Ninja body parts`;
    for(const row of suppressedRigidParts){
      const mesh=u32(A,row.part+0x0c),indexCount=u32(A,mesh+20),indexPtr=u32(A,mesh+24);
      if(mesh!==row.mesh||indexCount!==row.indexCount||indexPtr!==row.indexPtr||u16(A,row.part+0x3c)!==row.joint)throw `${wadName}: suppressed rigid part ${row.partIndex} changed its native mesh or joint binding`;
      for(let j=0;j<indexCount;j++)if(u16(A,indexPtr+j*2)!==row.degenerateIndex)throw `${wadName}: rigid part ${row.partIndex} index strip was not fully suppressed`;
    }
  }else if(suppressedRigidParts.length)throw `${wadName}: diagnostic mode unexpectedly suppressed native rigid Ninja body parts`;

  if(u32(A,skin)!==0x54bb10||u32(A,skin+4)!==NINJA_SKIN_BONE_INDICES.length||u32(A,skin+8)!==paletteOff||u32(A,skin+16)!==outputSkinRecordCount||!outImp.rel.has(skin+12))throw `${wadName}: custom/native Skin header failed readback`;
  const readPalette=u32(A,skin+8),readRecords=u32(A,skin+12);
  const finalPalette=Array.from({length:NINJA_SKIN_BONE_INDICES.length},(_,i)=>u16(A,readPalette+i*2));
  if(finalPalette.some((bone,i)=>bone!==NINJA_SKIN_BONE_INDICES[i]))throw `${wadName}: custom Skin did not preserve the complete native Ninja 33-bone palette`;
  if(!readRecords||u32(A,skin+16)!==outputSkinRecordCount)throw `${wadName}: combined Skin record count does not match the retained native plus custom A6 parts`;
  for(const segment of outputSkinSegments){
    const outputStart=readRecords+segment.outputStart*0x30;
    if(segment.replaced){
      const partRecords=recordsByMesh[segment.partIndex];
      for(let i=0;i<partRecords.length;i++){
        const off=outputStart+i*0x30,rec=partRecords[i],weights=[f32(A,off+24),f32(A,off+28),f32(A,off+32)],slots=[u32(A,off+36),u32(A,off+40),u32(A,off+44)];
        for(let k=0;k<3;k++)if(f32(A,off+k*4)!==rec.pos[k]||f32(A,off+12+k*4)!==rec.normal[k])throw `${wadName}: custom part ${segment.partIndex} Skin record ${i} lost its position/normal`;
        if(weights.filter(x=>x>1e-6).length<1||weights.some(x=>!Number.isFinite(x)||x<0)||Math.abs(weights.reduce((a,b)=>a+b,0)-1)>1e-5||weights.some((x,k)=>k>0&&weights[k-1]+1e-7<x)||slots.some((x,k)=>weights[k]>1e-6&&(x>=finalPalette.length||finalPalette[x]!==rec.influences[k].bone)))throw `${wadName}: custom part ${segment.partIndex} Skin record ${i} failed palette/influence/descending-weight readback`;
      }
    }else{
      const sourceStart=nativeSkinSegments.recordPtr+segment.start*0x30,byteLength=segment.count*0x30;
      if(!A.subarray(sourceStart,sourceStart+byteLength).every((v,i)=>A[outputStart+i]===v))throw `${wadName}: retained native Skin records for original part ${segment.partIndex} changed during diagnostic build`;
    }
  }
  const targetSkel=target.skeletonOperands.map(off=>u32(A,off));
  if(targetSkel.some((v,i)=>v!==skeletonAssignments[i])||target.skeletonOperands.some(off=>!outImp.rel.has(off)))throw `${wadName}: custom build changed an original Ninja skeleton assignment`;
  if(!restBytes.every((v,i)=>A[restPtr+i]===v)||!ibmBytes.every((v,i)=>A[ibmPtr+i]===v))throw `${wadName}: custom build changed the original Ninja skeleton rest or inverse-bind matrices`;
  const customRenderParts=renderParts.slice(0,meshes.length),renderPartSet=new Set(customRenderParts),readMeshes=parsed.filter(m=>renderPartSet.has(m.poff));
  if(readMeshes.length!==meshes.length||readMeshes.some(m=>!m.tex||!m.idx?.length))throw `${wadName}: one or more custom Ninja mesh textures or triangle strips failed model readback`;
  for(let i=0;i<customRenderParts.length;i++){
    const p=customRenderParts[i],m=u32(A,p+0x0c),meta=u32(A,p+0x38),sidecar=u32(A,p+0x30),tex=u32(A,p+0x10),mesh=meshes[i];
    if(u16(A,p+0x3c)!==0xffff)throw `${wadName}: custom Ninja render part ${hex(p)} is not per-vertex skinned`;
    if(!m||u32(A,m+4)!==0xa6||u32(A,m+8)!==0x20)throw `${wadName}: custom Ninja render part ${hex(p)} does not use the native 0xA6/0x20 per-vertex Skin layout`;
    if(u32(A,m+12)!==mesh.vertexCount||u32(A,meta+4)!==mesh.vertexCount||u32(A,sidecar+0x28)!==mesh.vertexCount||u32(A,m+20)-2!==u32(A,meta+8)||u32(A,m+20)-2!==u32(A,sidecar+0x2c))throw `${wadName}: custom Ninja render part ${i} has mismatched primary/sidecar vertex or strip ranges`;
    if(u32(A,meta+0x0c)!==descriptor||u32(A,sidecar+0x30)!==descriptor)throw `${wadName}: custom Ninja render part ${i} lost its native descriptor sidecar link`;
  }
  const sourceTriangles=meshes.reduce((n,m)=>n+m.indexCount/3,0),renderTriangles=meshes.reduce((n,m)=>n+(m.indexCount/3)*(materials[m.material]?.doubleSided?2:1),0);
  const boneRemaps=[...boneRemapCounts].map(([key,influences])=>{const [from,to]=key.split(':').map(Number);return {from,to,fromName:NINJA_PLAYER_RIG_TEMPLATE.bones[from]?.name||String(from),toName:NINJA_PLAYER_RIG_TEMPLATE.bones[to]?.name||String(to),influences};}).sort((a,b)=>a.from-b.from||a.to-b.to);
  const segmentReport=outputSkinSegments.map(segment=>({partIndex:segment.partIndex,originalRecordStart:segment.start,outputRecordStart:segment.outputStart,recordCount:segment.outputCount,replacedByCustom:segment.replaced}));
  const retainedNativeSkinRecords=outputSkinSegments.filter(segment=>!segment.replaced).reduce((sum,segment)=>sum+segment.count,0);
  return {A,B,report:{kind:target.kind,targetBones:target.expectedBones,nativeSkinRecordsBefore:target.skinRecordCount,eyeballPrefixBonesVerified:target.expectedBones===44,diagnosticMode:config.customFillAllSkinSlots?'replace-all-four-native-skin-slots-and-suppress-rigid-body':'retain-native-four-skin-slots',slotFillMode:config.customFillAllSkinSlots?'full-body-four-slot-replacement':'partial-diagnostic',sourceMeshParts:sourceMeshes.length,sourceVertices:sourceVertexCount,partitionedRenderVertices:totalRenderVertices,partitionBoundaryVertexCopies:Math.max(0,totalRenderVertices-sourceVertexCount),slotPartitions,modelEx,descriptor,skin,skeleton:skeletonRoot,meshParts:meshes.length,vertices:totalRenderVertices,triangles:sourceTriangles,renderTriangles,doubleSidedMeshes:meshes.filter(m=>materials[m.material]?.doubleSided).length,textures:addedTextures.length,skinPaletteEntries:NINJA_SKIN_BONE_INDICES.length,skinPaletteBones:[...NINJA_SKIN_BONE_INDICES],skinRecords:outputSkinRecordCount,customSkinRecords:records.length,retainedNativeSkinRecords,skinRecordSegments:segmentReport,skinWeightsSortedDescending:true,boneRemaps,skeletonAssignmentsPreserved:true,restMatricesPreserved:true,inverseBindMatricesPreserved:true,originalNinjaModelExPreserved:true,descriptorSkinnedPartCount:NINJA_NATIVE_SKIN_PART_LIMIT,nativeSkinnedPartCapacity:NINJA_NATIVE_SKIN_PART_LIMIT,retainedNativeSkinnedParts:NINJA_NATIVE_SKIN_PART_LIMIT-meshes.length,sourceRigTemplate:character.manifest.rig.templateId,legacyOrientationCorrected:!!character.legacyOrientationCorrection,beltColourSuppression,beltColouringDisabled:!!target.beltTint,retainedRigidAttachmentParts:originalRigidParts.length,suppressedRigidAttachmentParts:suppressedRigidParts.length,rigidAttachmentSuppression:config.customFillAllSkinSlots?'degenerate-index-strips':'none',suppressedRigidJointBindings:suppressedRigidParts.map(row=>({partIndex:row.partIndex,joint:row.joint,vertexCount:row.vertexCount,indexCount:row.indexCount})),textureResources:addedTextures}};
}
function processHeadClasses(A,B,wadName,{hideHead}) {
  if(!hideHead)return {A,B,changes:[],warnings:[]};
  const w=siWad(A,B);if(!w)return {A,B,changes:[],warnings:[wadName+': could not parse STRAT classes for head scan']};
  const az=new SiAn(w),changes=[],warnings=[];
  for(let i=0;i<w.classes.length;i++){
    const c=w.classes[i];
    try {
      if(c.name==='NinjaHead'){
        classInfo(w,az,c);
        changes.push({kind:'head-scale-helper',...zeroRigScaleHelper(A,az,c,wadName,'NinjaHead')});
        // 20.vol was not part of the original Twikki head-suppression scan.
        // Its level-local NinjaHead child reapplies scale after attachment and
        // during event 1, so explicitly set every existing XYZ scale call to 0.
        if(/^20-/i.test(wadName))changes.push({kind:'head-scale3-setter-zero',...zeroNinjaHeadScale3Calls(A,w,az,c,wadName)});
      }
      else if(c.name==='SummaryScreen_NinjaHead')changes.push({kind:'summary-head-scale-helper',...patchSummaryScreenHead(A,w,az,c,wadName)});
    } catch(e) { warnings.push(String(e?.message||e)); }
  }
  // Boxing is unusual: keep its lighting call and full head-child lifecycle,
  // setting only the parent's spawn register from 90.0 to 0.0.
  const parents=w.classes.filter(c=>c.name==='RoboPunchout_HUD_Ninja');
  const children=w.classes.filter(c=>c.name==='RoboPunchout_HUD_NinjaHead');
  if(parents.length||children.length){
    if(parents.length!==1||children.length!==1)warnings.push(`${wadName}: expected one RoboPunchout parent and child class; found ${parents.length}/${children.length}`);
    else try{changes.push({kind:'boxing-head-spawn-scale',...patchBoxingSpawn(A,w,az,parents[0],children[0],wadName)});}catch(e){warnings.push(String(e?.message||e));}
  }
  return {A,B,changes,warnings};
}

export function discoverPlayableCharacterTargets({Viewer,getWad,config:rawConfig}) {
  const config=asConfig(rawConfig), files=(Viewer.files||[]).filter(f=>f?.vol&&/\.LCS$/i.test(f.name||''));
  const found=new Map(), scanWarnings=[];
  if(!config.enabled)return {wads:[],found,scanWarnings,volumes:[...new Set(files.map(f=>f.vol))],missingVolumes:[]};
  if(config.replaceMain&&getWad(MAIN.wad))found.set(MAIN.wad,new Set(['main-player-body']));
  if(config.replaceEyeball)for(const name of Object.keys(EYEBALL))if((config.profile==='twikki'||config.profile==='custom'||NATIVE_NPC_PROFILES[config.profile])&&getWad(name))found.set(name,new Set([...(found.get(name)||[]),'eyeball-player-body']));
  if(config.hideHead){
    for(const f of files){
      if(found.has(f.name))continue;
      let w;try{const g=getWad(f.name);w=g&&siWad(g.A,g.B);}catch(e){scanWarnings.push(f.name+': '+(e?.message||e));continue;}
      if(!w)continue;
      const names=new Set(w.classes.map(c=>c.name));
      const reasons=[];
      if(names.has('NinjaHead'))reasons.push('NinjaHead scale helper');
      if(names.has('SummaryScreen_NinjaHead'))reasons.push('mission summary head');
      if(names.has('RoboPunchout_HUD_Ninja')&&names.has('RoboPunchout_HUD_NinjaHead'))reasons.push('robot-boxing HUD head');
      if(reasons.length)found.set(f.name,new Set(reasons));
    }
  }
  const volumes=[...new Set(files.map(f=>String(f.vol)))];
  const missingVolumes=['20.vol'].filter(v=>!volumes.some(x=>x.toLowerCase()===v));
  return {wads:[...found.keys()],found,scanWarnings,volumes,missingVolumes};
}

export function patchPlayableCharacterWad({wadName,A,B,getWad,EC,config:rawConfig}) {
  const config=asConfig(rawConfig), actions=[];
  if(!config.enabled)return {A,B,actions,warnings:[]};
  if(config.profile!=='twikki'&&config.profile!=='custom'&&!NATIVE_NPC_PROFILES[config.profile])throw `unsupported playable-character profile: ${config.profile}`;
  const nativeProfile=NATIVE_NPC_PROFILES[config.profile];
  if(nativeProfile){
    const target=config.replaceMain&&wadName===MAIN.wad?MAIN:(config.replaceEyeball?EYEBALL[wadName]:null);
    if(target){
      const source=getWad(nativeProfile.wad);
      if(!source?.A||!source?.B)throw `load ${nativeProfile.volume} (${nativeProfile.wad}) to use the ${nativeProfile.label} playable-character profile`;
      const retargeted=retargetNativeNpcCharacter({A,B,sourceA:source.A,sourceB:source.B,EC,profile:nativeProfile,target,wadName});
      A=retargeted.A;B=retargeted.B;actions.push(retargeted.report);
    }
  }else if(config.profile==='custom'){
    const target=CUSTOM_TARGETS[wadName];
    const selected=(config.replaceMain&&wadName===MAIN.wad)||(config.replaceEyeball&&!!EYEBALL[wadName]);
    if(selected){
      const custom=buildCustomNinjaVariant({A,B,EC,config,wadName,target});
      A=custom.A;B=custom.B;actions.push(custom.report);
    }
  }else if((config.replaceMain&&wadName===MAIN.wad)||(config.replaceEyeball&&EYEBALL[wadName])){
    const twikki=getWad('30-00.LCS');
    if(!twikki)throw 'load 30.vol (30-00.LCS) to use the tested Twikki playable-character profile';
    const target=wadName===MAIN.wad?MAIN:EYEBALL[wadName];
    const retargeted=retargetTwikki({A,B,twikkiA:twikki.A,twikkiB:twikki.B,EC,config:{...target,wadName}});
    A=retargeted.A;B=retargeted.B;actions.push(retargeted.report);
  }
  if(config.hideHead){
    const heads=processHeadClasses(A,B,wadName,{hideHead:true});
    A=heads.A;B=heads.B;actions.push(...heads.changes);return {A,B,actions,warnings:heads.warnings};
  }
  return {A,B,actions,warnings:[]};
}

export function installPlayableCharacterPanel({Viewer,getProject,setProject,loadedVols,getWad}) {
  let previewState=null;
  const button=Viewer.$('ed_pc'),host=Viewer.$('ed_pc_panel');
  if(!button||!host)return {syncFromProject(){},getConfig:()=>asConfig(getProject()?.playerCharacter)};
  const readConfig=()=>asConfig(getProject()?.playerCharacter);
  const writeConfig=patch=>{const PRJ=getProject();PRJ.playerCharacter={...asConfig(PRJ.playerCharacter),...patch};setProject(PRJ);renderStatus();renderCustomAssetStatus();};
  const status=()=>host.querySelector('#ed_pc_coverage');
  function renderStatus(){
    const el=status();if(!el)return;
    const vols=loadedVols();
    const have=n=>vols.some(v=>String(v).toLowerCase()===n.toLowerCase());
    const profile=readConfig().profile,npc=NATIVE_NPC_PROFILES[profile];
    const sourceText=npc?`${npc.volume} (${npc.wad}) ${have(npc.volume)?'is loaded.':'must be loaded before building this profile.'}`:profile==='custom'?'The custom .inichar profile uses Ninja’s original ModelEx; 30.vol is not required.':(have('30.vol')?'30-00.LCS is available as the proven Twikki ModelEx/render-part scaffold.':'Load 30.vol (extract 30.vol from the supplied 30.zip) for the Twikki retarget profile.');
    el.textContent='Loaded volumes: '+(vols.join(', ')||'none')+'. '+(have('20.vol')?'20.vol is loaded and its LCS scripts will be scanned for supported variants.':'20.vol is not loaded; its LCS scripts are outside the current scan.')+' '+sourceText;
  }
  function renderCustomAssetStatus(){
    const el=host.querySelector('#ed_pc_custom_status');if(!el)return;
    const asset=readConfig().customRiggedCharacter;
    if(!asset){el.textContent='No custom rigged character imported. The custom importer expects a .inichar exported from Blender using the supplied 46-bone Ninja template.';return;}
    const s=asset.summary||{};
    el.textContent='Validated: '+(asset.name||asset.sourceName||'Custom character')+'\n'+(s.boneCount||46)+' bones · '+(s.meshParts||0)+' mesh parts · '+(s.vertices||0).toLocaleString()+' vertices · '+(s.triangles||0).toLocaleString()+' triangles · '+(s.materials||0)+' materials · '+(s.textures||0)+' textures · max '+(s.maxInfluences||0)+' influences.\nRig template: '+(s.templateId||'unknown')+'. '+(s.legacyOrientationCorrection?'Legacy v1 sideways orientation is automatically corrected during build.':'Upright v2 orientation. ')+'Saved inside the project. Native main-player and eyeball-variant builds support up to 4 opaque skinned mesh parts, 3 influences per vertex, and single- or double-sided OPAQUE materials; MASK/BLEND remain unsupported.';
  }
  function stopCustomPreview(){
    if(!previewState)return;
    if(previewState.raf)cancelAnimationFrame(previewState.raf);
    previewState.playing=false;previewState=null;
    const play=host.querySelector('#ed_pc_preview_play');if(play)play.textContent='Play';
  }
  function openCustomPreview(){
    const preview=host.querySelector('#ed_pc_preview');if(!preview)return;
    stopCustomPreview();
    preview.style.display='block';
    const status=host.querySelector('#ed_pc_preview_status');
    const canvas=host.querySelector('#ed_pc_preview_canvas');
    const ctx=canvas?.getContext('2d');
    if(!ctx){if(status)status.textContent='A 2D canvas is not available in this browser.';return;}
    try{
      const asset=readConfig().customRiggedCharacter;
      if(!asset?.bundle)throw new Error('Import a .inichar character before opening the animation preview.');
      if(typeof getWad!=='function')throw new Error('The editor WAD reader is not available.');
      const wad=getWad('9-95.LCS');
      if(!wad?.A||!wad?.B)throw new Error('Load 09.vol (the retail Ninja game volume) before opening this preview.');
      const character=parseIninjaCharacterBundle(base64ToBytes(asset.bundle));
      const source=MainRig.prepareNinjaAnimationSource({ninjaA:wad.A,ninjaB:wad.B});
      const prepared=MainRig.prepareCustomNinjaSkinMesh(character);
      const bind=MainRig.deformSkinnedMeshParts(prepared,source.bind.ibm,source.bind.world);
      let bindError=0;
      for(let p=0;p<prepared.parts.length;p++)for(let i=0;i<prepared.parts[p].positions.length;i++)bindError=Math.max(bindError,Math.abs(prepared.parts[p].positions[i]-bind.parts[p].positions[i]));
      if(bind.metrics.nonFinite||bindError>1e-3)throw new Error('The imported character does not reconstruct the Ninja bind pose (maximum residual '+bindError.toFixed(5)+').');
      const clipSelect=host.querySelector('#ed_pc_preview_clip');
      if(clipSelect){clipSelect.innerHTML='';for(const clip of source.clips){const opt=document.createElement('option');opt.value=clip.id;opt.textContent='Clip '+clip.id+' · '+clip.keys+' keys · '+clip.channels+' channels';clipSelect.appendChild(opt);}clipSelect.value=source.clips.some(c=>c.id==='61')?'61':source.clips[0]?.id||'';}
      const rotations=host.querySelector('#ed_pc_preview_rotation');
      const rotationMode=rotations?.value||'absolute-local';
      const bounds={min:[Infinity,Infinity,Infinity],max:[-Infinity,-Infinity,-Infinity]};
      for(const part of prepared.parts)for(let i=0;i<part.positions.length;i+=3)for(let k=0;k<3;k++){bounds.min[k]=Math.min(bounds.min[k],part.positions[i+k]);bounds.max[k]=Math.max(bounds.max[k],part.positions[i+k]);}
      const center=bounds.min.map((v,k)=>(v+bounds.max[k])*0.5),extent=bounds.max.map((v,k)=>v-bounds.min[k]);
      const span=Math.max(...extent,0.1);
      const triangles=[];
      for(let pi=0;pi<prepared.parts.length;pi++){
        const part=prepared.parts[pi],palette=['#d8e0e8','#9ab2c9','#d2b68d','#b3a3ce','#9ec2b1'];
        for(let i=0;i<part.indices.length;i+=3)triangles.push({part:pi,a:part.indices[i],b:part.indices[i+1],c:part.indices[i+2],color:palette[pi%palette.length]});
      }
      const view={yaw:0.58,pitch:0.16,scale:Math.min(canvas.width,canvas.height)*0.72/span};
      const project=(p)=>{
        const x=p[0]-center[0],y=p[1]-center[1],z=p[2]-center[2],cy=Math.cos(view.yaw),sy=Math.sin(view.yaw),cp=Math.cos(view.pitch),sp=Math.sin(view.pitch);
        const vx=cy*x+sy*z,vz=-sy*x+cy*z,vy=cp*y-sp*vz,depth=sp*y+cp*vz;
        return [canvas.width*0.5+vx*view.scale,canvas.height*0.53-vy*view.scale,depth];
      };
      const getPosition=(array,index)=>[array[index*3],array[index*3+1],array[index*3+2]];
      const draw=(positions)=>{
        ctx.clearRect(0,0,canvas.width,canvas.height);ctx.fillStyle='#111923';ctx.fillRect(0,0,canvas.width,canvas.height);
        const queue=[];
        for(const tri of triangles){
          const pos=positions[tri.part].positions;
          const a=project(getPosition(pos,tri.a)),b=project(getPosition(pos,tri.b)),c=project(getPosition(pos,tri.c));
          const area=(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
          if(Math.abs(area)<0.1)continue;
          const light= Math.max(0.22,Math.min(1,0.52+Math.abs(area)/(view.scale*view.scale)*0.0008));
          queue.push({a,b,c,depth:(a[2]+b[2]+c[2])/3,color:tri.color,light});
        }
        queue.sort((a,b)=>b.depth-a.depth);
        for(const tri of queue){
          const hex='#'+[tri.color.slice(1,3),tri.color.slice(3,5),tri.color.slice(5,7)].map(v=>Math.round(parseInt(v,16)*tri.light).toString(16).padStart(2,'0')).join('');
          ctx.beginPath();ctx.moveTo(tri.a[0],tri.a[1]);ctx.lineTo(tri.b[0],tri.b[1]);ctx.lineTo(tri.c[0],tri.c[1]);ctx.closePath();ctx.fillStyle=hex;ctx.fill();ctx.strokeStyle='rgba(5,10,16,.22)';ctx.lineWidth=0.7;ctx.stroke();
        }
        ctx.fillStyle='#aab8c8';ctx.font='12px system-ui';ctx.fillText('CPU skinning preview · textures omitted',12,20);
      };
      const measure=(deformed)=>{
        let count=0,sumSq=0,max=0;
        for(let p=0;p<prepared.parts.length;p++)for(let i=0;i<prepared.parts[p].positions.length;i+=3){
          const dx=deformed.parts[p].positions[i]-prepared.parts[p].positions[i],dy=deformed.parts[p].positions[i+1]-prepared.parts[p].positions[i+1],dz=deformed.parts[p].positions[i+2]-prepared.parts[p].positions[i+2],d=Math.hypot(dx,dy,dz);sumSq+=d*d;max=Math.max(max,d);count++;
        }
        return {rms:Math.sqrt(sumSq/Math.max(1,count)),max};
      };
      const sample=()=>{
        const clipId=clipSelect?.value||'61',mode=rotations?.value||'absolute-local',t=Number(host.querySelector('#ed_pc_preview_time')?.value||0)/1000;
        const pose=MainRig.sampleNinjaAnimationPose({ninjaA:wad.A,ninjaB:wad.B,source,clipId,time:t,rotationMode:mode});
        const deformed=MainRig.deformSkinnedMeshParts(prepared,source.bind.ibm,pose.sourceWorld);draw(deformed.parts);
        const m=measure(deformed),clip=source.clips.find(c=>c.id===clipId);
        const remapSummary=prepared.remapCounts.length?prepared.remapCounts.map(x=>`${x.bone}: ${x.count}`).join(', '):'none';
        if(status)status.textContent=`${asset.name||'Custom character'} · ${prepared.vertexCount.toLocaleString()} vertices · ${prepared.triangleCount.toLocaleString()} triangles\nClip ${clipId} at ${(t*100).toFixed(1)}% · ${pose.clip.keys} keys / ${pose.clip.channels} channels · ${mode}\nCPU displacement from bind: RMS ${m.rms.toFixed(4)} game units, max ${m.max.toFixed(4)}.\nPalette remaps: ${prepared.remappedInfluences} influence(s) → native 33-bone palette (${remapSummary}).\nBind-pose residual: ${bindError.toExponential(2)}. This previews a raw Ninja clip; the game's Blend2/controller state is not emulated.`;
      };
      previewState={raf:0,playing:false,started:0,source,prepared,wad,draw,sample,measure};
      sample();
      const play=host.querySelector('#ed_pc_preview_play');if(play)play.onclick=()=>{
        if(!previewState)return;
        previewState.playing=!previewState.playing;
        if(!previewState.playing){if(previewState.raf)cancelAnimationFrame(previewState.raf);previewState.raf=0;play.textContent='Play';return;}
        play.textContent='Pause';const startValue=Number(host.querySelector('#ed_pc_preview_time')?.value||0),start=performance.now();
        const tick=now=>{
          if(!previewState?.playing)return;
          const slider=host.querySelector('#ed_pc_preview_time');if(!slider)return;
          const duration=2.5,progress=((startValue/1000)+(now-start)/(duration*1000))%1;slider.value=String(Math.round(progress*1000));sample();previewState.raf=requestAnimationFrame(tick);
        };
        previewState.raf=requestAnimationFrame(tick);
      };
      for(const id of ['ed_pc_preview_clip','ed_pc_preview_rotation','ed_pc_preview_time']){
        const el=host.querySelector('#'+id);if(el){const changed=()=>{if(previewState?.playing){previewState.playing=false;const p=host.querySelector('#ed_pc_preview_play');if(p)p.textContent='Play';if(previewState.raf)cancelAnimationFrame(previewState.raf);}if(previewState)sample();};el.oninput=changed;el.onchange=changed;}
      }
    }catch(err){if(status)status.textContent='Preview could not start: '+String(err?.message||err);}
  }

  function updateProfileControls(){
    const c=readConfig(),custom=c.profile==='custom',twikki=c.profile==='twikki',npc=NATIVE_NPC_PROFILES[c.profile];
    const profile=host.querySelector('#ed_pc_profile');if(profile)profile.value=c.profile;
    const main=host.querySelector('#ed_pc_main'),eyeball=host.querySelector('#ed_pc_eyeball');
    if(main){main.disabled=false;const label=host.querySelector('#ed_pc_main_label');if(label)label.textContent=custom?'Replace the main playable Ninja body with this .inichar':twikki?'Replace the main playable Ninja body with Twikki':`Replace the main playable Ninja body with ${npc?.label||'selected character'}`;}
    if(eyeball){eyeball.disabled=!!npc;if(npc)eyeball.checked=true;const label=host.querySelector('#ed_pc_eyeball_label');if(label)label.textContent=custom?'Replace both 44-bone eyeball-riding variants (10-99 and 70-99) with this .inichar':'Replace the eyeball-riding character variants (10-99 and 70-99)';}
    const intro=host.querySelector('#ed_pc_profile_help');
    if(intro){
      if(custom)intro.textContent="Custom .inichar keeps each target's original ModelEx and four native skinned slots. The 46-bone Blender rig is compatible with the 44-bone 10-99/70-99 variants because their first 44 bones match exactly; positive weights on the two extra helper bones are rejected for those variants.";
      else if(twikki)intro.textContent='Twikki is retargeted onto the target Ninja animation rig; the target level skeleton is updated to the retargeted Twikki bind pose.';
      else intro.textContent=`${npc?.label||'Native character'} is copied from ${npc?.volume} ${npc?.wad} and semantically retargeted onto the main 46-bone Ninja rig and both 44-bone eyeball-rider rigs. The two eyeball-rider variants are included automatically with this preset. Load the source volume plus 10.vol and 70.vol before building. This is an experimental animation retarget; source NPC animation clips are not copied. ${npc?.accessoryNote||''}`;
    }
    const customSection=host.querySelector('#ed_pc_custom_section');if(customSection)customSection.style.display=custom?'block':'none';
    const fillLabel=host.querySelector('#ed_pc_fill_all_slots_label'),fill=host.querySelector('#ed_pc_fill_all_slots');
    if(fill){fill.checked=!!c.customFillAllSkinSlots;fill.disabled=!custom;}
    if(fillLabel)fillLabel.style.opacity=custom?'1':'.45';
  }
  function syncFromProject(){
    const PRJ=getProject();
    if(PRJ?.playerCharacter?.profile==='malakai'){PRJ.playerCharacter={...PRJ.playerCharacter,profile:'twikki'};setProject(PRJ);}
    const c=readConfig();
    for(const [id,key] of [['ed_pc_enabled','enabled'],['ed_pc_main','replaceMain'],['ed_pc_eyeball','replaceEyeball'],['ed_pc_head','hideHead']]){const el=host.querySelector('#'+id);if(el)el.checked=!!c[key];}
    updateProfileControls();renderStatus();renderCustomAssetStatus();
  }
  button.onclick=()=>{
    const opening=host.style.display==='none'||!host.style.display;
    host.style.display=opening?'block':'none';
    if(!opening){stopCustomPreview();return;}
    host.innerHTML=`<div style="color:var(--text,#ddd);font:12px/1.5 system-ui,sans-serif">
      <b>Playable Character</b>
      <p style="color:#aab3bd;margin:4px 0 8px">Build-time character replacement using each target Ninja class’s own retail ModelEx and render parts.</p>
      <label style="display:block;margin:5px 0">Character profile <select id="ed_pc_profile" style="margin-left:6px"><optgroup label="Retargeted characters"><option value="twikki">Twikki (retargeted rig)</option><option value="sensei">Sensei</option><option value="rax">Rax / Ranx</option><option value="ranxblocker">RanxBlocker</option><option value="rocketrax">Rax Rocket (Rocket_Ranx / Rocket_Rax)</option><option value="rax-captain">Rax Captain (Captain_Game)</option><option value="guardian-yang">Guardian Yang (Arrelo)</option><option value="guardian-aria">Guardian Aria</option><option value="mine-layer">MineLayer Rax (Patrol)</option><option value="guardian-zarola">Guardian Zarola (bow retained; test in 30-00)</option><option value="elite-assassin">Elite Ninja Assassin (original proportions; knees still experimental)</option></optgroup><optgroup label="Custom"><option value="custom">Custom Blender .inichar (original Ninja rig)</option></optgroup></select></label>
      <div id="ed_pc_profile_help" style="color:#aab3bd;margin:4px 0 8px"></div>
      <label style="display:block;margin:5px 0"><input type="checkbox" id="ed_pc_enabled"> Enable playable-character patches</label>
      <label style="display:block;margin:5px 0 5px 18px"><input type="checkbox" id="ed_pc_main"> <span id="ed_pc_main_label">Replace the main playable Ninja body with Twikki</span></label>
      <label style="display:block;margin:5px 0 5px 18px"><input type="checkbox" id="ed_pc_eyeball"> <span id="ed_pc_eyeball_label">Replace the eyeball-riding character variants (10-99 and 70-99)</span></label>
      <label style="display:block;margin:5px 0 5px 18px"><input type="checkbox" id="ed_pc_head"> Hide separate Ninja head and headband, retaining the head object's lifecycle</label>
      <div id="ed_pc_coverage" style="color:#aab3bd;margin:8px 0;white-space:pre-wrap"></div>
      <div id="ed_pc_custom_section">
      <hr style="border:0;border-top:1px solid #59616b;margin:10px 0">
      <b>Custom rigged character</b>
      <p style="color:#aab3bd;margin:4px 0">Start with the original retail 46-bone player rig. It is compatible with the first 44 bones in both eyeball-riding variants. Rig your character to the template and export one .inichar bundle for the selected targets.</p>
      <div style="margin:6px 0"><a href="./blender_addon/templates/Ninja-Player-Rig-46.inirit" download style="color:#82baff">Download Ninja 46-bone Blender rig template (.inirit)</a></div>
      <label style="display:block;margin:6px 0">Import Blender rigged character (.inichar)<br><input type="file" id="ed_pc_custom_file" accept=".inichar,application/zip" style="max-width:100%"></label>
      <div id="ed_pc_custom_status" style="color:#aab3bd;margin:6px 0;white-space:pre-wrap">No custom rigged character imported.</div>
      <button id="ed_pc_custom_clear" type="button" style="margin:2px 0">Clear imported character</button>
      <label id="ed_pc_fill_all_slots_label" style="display:block;margin:7px 0 5px 0"><input type="checkbox" id="ed_pc_fill_all_slots"> Replace original Ninja body geometry (4 skinned slots + 34 rigid limb parts) — default</label>
      <button id="ed_pc_preview_open" type="button" style="margin:2px 0 2px 6px">Preview skinning with Ninja animations</button>
      <div id="ed_pc_preview" style="display:none;margin:8px 0;padding:7px;border:1px solid #3b4b5d;border-radius:4px;background:#0b1118">
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:6px">
          <label>Clip <select id="ed_pc_preview_clip" style="max-width:220px"><option value="61">Clip 61</option></select></label>
          <label>Rotation <select id="ed_pc_preview_rotation"><option value="absolute-local">Absolute local</option><option value="bind-relative">Bind relative</option></select></label>
          <button id="ed_pc_preview_play" type="button">Play</button>
        </div>
        <label style="display:block;margin:4px 0">Clip time <input id="ed_pc_preview_time" type="range" min="0" max="1000" value="250" style="width:100%"></label>
        <canvas id="ed_pc_preview_canvas" width="900" height="520" style="display:block;width:100%;height:auto;max-height:460px;background:#111923;border-radius:3px"></canvas>
        <div id="ed_pc_preview_status" style="white-space:pre-wrap;color:#aab8c8;margin-top:6px">Load 09.vol, import a .inichar, then open the preview.</div>
        <p style="color:#8494a8;margin:5px 0 0">Diagnostic only: this runs CPU linear-blend skinning against decoded Ninja clip channels. It does not emulate the game's animation controller or prove the native game Skin runtime is working. Textures are omitted.</p>
      </div>
      <p style="color:#aab3bd;margin:6px 0">Custom builds can replace the main 46-bone player, both 44-bone eyeball-riding variants together, or all three targets with the same .inichar. For the 44-bone variants, weighted vertices using bones 44 or 45 are rejected because those bones do not exist there. Full-body replacement is enabled by default: a single source mesh (or up to four source mesh/material parts) fills all four A6 slots and suppresses the 34 original single-joint limb/body meshes. Their native part objects, vertex buffers, counts and bone bindings remain in the chain, but their triangle strips are made degenerate so the original body is no longer drawn. Turn this off only for diagnostic comparison; that retains the original body pieces.</p>
      <div style="color:#aab3bd">The two vehicle-integrated appearances are intentionally excluded. Known separate-head script variants are discovered in every loaded .vol. The build report lists patched copies and any unsupported script layouts.</div>
      </div>
    </div>`;
    for(const [id,key] of [['ed_pc_enabled','enabled'],['ed_pc_main','replaceMain'],['ed_pc_eyeball','replaceEyeball'],['ed_pc_head','hideHead']])host.querySelector('#'+id).onchange=e=>writeConfig({[key]:e.target.checked});
    host.querySelector('#ed_pc_profile').onchange=e=>{
      const value=e.target.value,patch={profile:value,replaceMain:true};
      if(NATIVE_NPC_PROFILES[value])patch.replaceEyeball=true;
      writeConfig(patch);syncFromProject();
    };
    host.querySelector('#ed_pc_preview_open').onclick=()=>openCustomPreview();
    host.querySelector('#ed_pc_fill_all_slots').onchange=e=>writeConfig({customFillAllSkinSlots:e.target.checked,customFillAllSkinSlotsExplicit:true});
    const input=host.querySelector('#ed_pc_custom_file');
    input.onchange=async e=>{
      stopCustomPreview();
      const file=e.target.files&&e.target.files[0];if(!file)return;
      const el=host.querySelector('#ed_pc_custom_status');if(el)el.textContent='Validating '+file.name+'…';
      try{
        if(file.size>96*1024*1024)throw new Error('The .inichar file exceeds the 96 MB import limit.');
        const bytes=new Uint8Array(await file.arrayBuffer());
        const parsed=parseIninjaCharacterBundle(bytes);
        const PRJ=getProject();
        PRJ.playerCharacter={...asConfig(PRJ.playerCharacter),customRiggedCharacter:{name:parsed.manifest.name||file.name.replace(/\.inichar$/i,''),sourceName:file.name,byteLength:bytes.length,bundle:bytesToBase64(bytes),summary:parsed.summary,templateId:parsed.summary.templateId,templateHash:parsed.summary.templateHash}};
        setProject(PRJ);renderCustomAssetStatus();
      }catch(err){if(el)el.textContent='Import failed: '+String(err?.message||err);}
      finally{e.target.value='';}
    };
    host.querySelector('#ed_pc_custom_clear').onclick=()=>{
      stopCustomPreview();
      const PRJ=getProject();PRJ.playerCharacter={...asConfig(PRJ.playerCharacter)};delete PRJ.playerCharacter.customRiggedCharacter;setProject(PRJ);renderCustomAssetStatus();
    };
    syncFromProject();
  };
  return {syncFromProject,getConfig:readConfig};
}
