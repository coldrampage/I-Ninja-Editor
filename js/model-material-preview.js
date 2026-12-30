// Pure helpers for the Models panel's object-material previews. Model parts can
// point directly at a texture, a kind-6 animated wrapper, or a kind-7 layered
// wrapper. Keep the wrapper structure intact so the preview can animate every
// frame and render every material layer instead of silently using only layer 0.
import { previewFrameIndex, previewUvOffset, previewUvRotation } from './material-preview.js?v=step233-uv-rotation-direction';

export function resolveModelMaterialPasses(materialOffset, materialResources = [], fallbackTextureOffset = 0) {
  const byOffset = materialResources instanceof Map
    ? materialResources
    : new Map((materialResources || []).map(resource => [resource.offset, resource]));
  const passes = [];
  const flatten = (offset, layer = null, seen = new Set()) => {
    if (!Number.isInteger(offset) || offset <= 0 || seen.has(offset)) return;
    const resource = byOffset.get(offset);
    if (resource?.valid && resource.type === 'animated') {
      const frameOffsets = (resource.frameOffsets || []).filter(Number.isInteger);
      if (frameOffsets.length) passes.push({ type: 'animated', resourceOffset: offset, frameOffsets, layer });
      return;
    }
    if (resource?.valid && resource.type === 'layered') {
      const next = new Set(seen);
      next.add(offset);
      for (const child of resource.layers || []) flatten(child.textureOffset, child, next);
      return;
    }
    passes.push({ type: 'texture', resourceOffset: 0, frameOffsets: [offset], layer });
  };
  flatten(materialOffset);
  if (!passes.length && Number.isInteger(fallbackTextureOffset) && fallbackTextureOffset > 0)
    flatten(fallbackTextureOffset);
  return passes;
}

export function modelMaterialPassIsDynamic(pass) {
  if (!pass) return false;
  if ((pass.frameOffsets || []).length > 1) return true;
  const layer = pass.layer;
  return !!layer && !!(
    (layer.uMode === 0 && layer.uVelocity) ||
    ((layer.uMode === 1 || layer.uMode === 2) && layer.uVelocity && layer.uFrequency) ||
    (layer.vMode === 0 && layer.vVelocity) ||
    ((layer.vMode === 1 || layer.vMode === 2) && layer.vVelocity && layer.vFrequency) ||
    layer.rotationVelocity
  );
}

// Identify a static soft-alpha secondary layer that overlays an opaque screen
// base in the LCS effect-render path. This is a per-layer preview inference,
// not a texture-offset/model-name exception and not a whole-part blend. The
// caller proves that every base animation frame is opaque before enabling it.
export function modelMaterialLcsSoftAlphaOverlayHint(modelPart, layer, image, baseLayerOpaque = false) {
  const material = modelPart?.material;
  const flags = Number(modelPart?.partFlags) >>> 0;
  if (!modelPart || !layer || layer.index !== 1 || !baseLayerOpaque ||
      material?.type !== 'layered' || !Array.isArray(material.layers) || material.layers.length !== 2 ||
      Number(modelPart.partRenderCode) !== 0x13 || (flags & 0x20) ||
      !image?.alpha || !image?.soft || modelMaterialPassIsDynamic({ layer, frameOffsets: [] })) return null;
  return {
    operation: 'additive',
    status: 'structural-soft-alpha-screen-overlay',
    source: 'native-lcs-layer-structure',
    evidence: 'static soft-alpha secondary layer over an opaque base in a two-layer kind-7 material using effect render code 0x13; additive applies to the secondary layer only'
  };
}

export function modelMaterialPassState(pass, elapsedMs, ticksPerSecond = 60) {
  const frames = pass?.frameOffsets || [];
  const frameIndex = previewFrameIndex(frames.length, elapsedMs, ticksPerSecond);
  const layer = pass?.layer || null;
  return {
    frameIndex,
    textureOffset: frames[frameIndex] || 0,
    uvOffset: layer ? previewUvOffset(layer, elapsedMs) : [0, 0],
    rotation: layer ? previewUvRotation(layer, elapsedMs) : 0
  };
}

// Apply an explicit per-draw-part preview blend without pretending that LCS
// material resources serialize the object's live drawable blend flags.
// `fallback` is the existing texture-alpha/queue-derived Three.js state used
// by Auto. Additive/subtractive match the PC renderer's SRCALPHA / ONE factors.
export function modelMaterialPreviewBlendProperties(THREE, operation = 'auto', fallback = {}) {
  const base = { ...(fallback || {}) };
  if (operation === 'auto' || !operation) return base;
  if (operation === 'opaque') {
    return {
      ...base,
      transparent: false,
      depthWrite: true,
      blending: THREE.NoBlending
    };
  }
  if (operation === 'normal') {
    return {
      ...base,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending
    };
  }
  if (operation === 'additive' || operation === 'subtractive') {
    const equation = operation === 'additive' ? THREE.AddEquation : THREE.ReverseSubtractEquation;
    return {
      ...base,
      transparent: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendSrc: THREE.SrcAlphaFactor,
      blendDst: THREE.OneFactor,
      blendEquation: equation,
      blendSrcAlpha: THREE.SrcAlphaFactor,
      blendDstAlpha: THREE.OneFactor,
      blendEquationAlpha: equation
    };
  }
  return base;
}


// Translate the native Direct3D 9 render-state values stored on an LCM draw
// part into Three.js r128 custom blending. Return null when the native state
// is incomplete or uses a factor Three.js cannot represent faithfully; callers
// then retain the existing texture-alpha/queue-based preview behaviour.
const D3D_BLEND_FACTORS = Object.freeze({
  1: 'ZeroFactor', 2: 'OneFactor', 3: 'SrcColorFactor',
  4: 'OneMinusSrcColorFactor', 5: 'SrcAlphaFactor',
  6: 'OneMinusSrcAlphaFactor', 7: 'DstAlphaFactor',
  8: 'OneMinusDstAlphaFactor', 9: 'DstColorFactor',
  10: 'OneMinusDstColorFactor', 11: 'SrcAlphaSaturateFactor'
});
const D3D_BLEND_EQUATIONS = Object.freeze({
  1: 'AddEquation', 2: 'SubtractEquation', 3: 'ReverseSubtractEquation',
  4: 'MinEquation', 5: 'MaxEquation'
});
// Only a complete SRCBLEND/DESTBLEND/BLENDOP tuple is a native framebuffer
// blend. ALPHABLENDENABLE alone is preserved as an opaque/no-blend state, but
// does not suppress the viewer's existing texture-stage approximation.
export function modelMaterialHasNativeFramebufferBlend(nativeState) {
  return !!(nativeState && Number.isInteger(nativeState.src) && Number.isInteger(nativeState.dst) && Number.isInteger(nativeState.op));
}

export function modelMaterialNativeBlendProperties(THREE, nativeState) {
  if (!nativeState) return null;
  const depthWrite = nativeState.zwrite == null ? undefined : nativeState.zwrite !== 0;
  // ALPHABLENDENABLE is an independent render state. It can be present even
  // when SRCBLEND/DESTBLEND/BLENDOP are omitted from the part's state array.
  if (nativeState.alphaBlendEnable === 0) return {
    transparent: false,
    blending: THREE.NoBlending,
    ...(depthWrite === undefined ? {} : { depthWrite })
  };
  if (!Number.isInteger(nativeState.src) || !Number.isInteger(nativeState.dst) || !Number.isInteger(nativeState.op)) return null;
  const srcName = D3D_BLEND_FACTORS[nativeState.src], dstName = D3D_BLEND_FACTORS[nativeState.dst];
  const equationName = D3D_BLEND_EQUATIONS[nativeState.op];
  const src = srcName && THREE[srcName], dst = dstName && THREE[dstName], equation = equationName && THREE[equationName];
  if (src == null || dst == null || equation == null || THREE.CustomBlending == null) return null;
  // ONE/ZERO with ADD is the native opaque identity operation, not a
  // transparent pass. Keep the z-write bit exactly as stored on the part.
  if (nativeState.src === 2 && nativeState.dst === 1 && nativeState.op === 1) return {
    transparent: false,
    blending: THREE.NoBlending,
    ...(depthWrite === undefined ? {} : { depthWrite })
  };
  return {
    transparent: true,
    blending: THREE.CustomBlending,
    blendSrc: src,
    blendDst: dst,
    blendEquation: equation,
    blendSrcAlpha: src,
    blendDstAlpha: dst,
    blendEquationAlpha: equation,
    ...(depthWrite === undefined ? {} : { depthWrite })
  };
}


// Fixed-function D3D9 texture-stage state IDs used by the retail archives.
const D3D_TSS = Object.freeze({ COLOROP: 1, COLORARG1: 2, COLORARG2: 3, ALPHAOP: 4, ALPHAARG1: 5, ALPHAARG2: 6 });
const D3D_TA = Object.freeze({ DIFFUSE: 0, CURRENT: 1, TEXTURE: 2, TFACTOR: 3 });

// Return a state value only when all explicit entries for this (stage,state)
// pair agree. A conflict is intentionally unresolved.
export function modelMaterialTextureStageState(textureStageStates, stageIndex, stateType) {
  if (!Array.isArray(textureStageStates) || !Number.isInteger(stageIndex) || !Number.isInteger(stateType)) return null;
  const values = textureStageStates.filter(entry => Array.isArray(entry) && entry[0] === stageIndex && entry[1] === stateType).map(entry => entry[2]);
  return values.length && values.every(value => value === values[0]) ? values[0] : null;
}

// Backwards-compatible shorthand for D3DTSS_COLOROP.
export function modelMaterialTextureStageColorOp(textureStageStates, stageIndex) {
  return modelMaterialTextureStageState(textureStageStates, stageIndex, D3D_TSS.COLOROP);
}

const simpleArgument = value => Number.isInteger(value) && (value & ~0x3f) === 0 ? (value & 0x0f) : null;

// Return a plan for one stage. Argument values keep D3D's COMPLEMENT and
// ALPHAREPLICATE modifier bits so the shader path can reproduce them rather
// than silently dropping their meaning.
export function modelMaterialTextureStagePlan(textureStageStates, stageIndex) {
  const colorOp = modelMaterialTextureStageState(textureStageStates, stageIndex, D3D_TSS.COLOROP);
  if (colorOp == null) return { kind: 'fallback', colorOp: null };
  if (colorOp === 1) return { kind: 'disabled', colorOp };
  const arg1 = modelMaterialTextureStageState(textureStageStates, stageIndex, D3D_TSS.COLORARG1);
  const arg2 = modelMaterialTextureStageState(textureStageStates, stageIndex, D3D_TSS.COLORARG2);
  const a1 = simpleArgument(arg1), a2 = simpleArgument(arg2);
  const alphaOp = modelMaterialTextureStageState(textureStageStates, stageIndex, D3D_TSS.ALPHAOP);
  const alphaArg1 = modelMaterialTextureStageState(textureStageStates, stageIndex, D3D_TSS.ALPHAARG1);
  const alphaArg2 = modelMaterialTextureStageState(textureStageStates, stageIndex, D3D_TSS.ALPHAARG2);
  const alphaOperation = ({1:'disabled',2:'select-arg1',3:'select-arg2',4:'modulate'})[alphaOp] || null;
  // Preserve alpha-stage semantics separately from COLOROP. The viewport
  // currently uses texture alpha for the pass-level blend; ALPHAOP may also
  // depend on runtime TFACTOR/CURRENT and therefore needs a shader pipeline
  // before it can be reproduced exactly.
  const alphaPlan = alphaOp == null ? null : { operation: alphaOperation, alphaOp, arg1: alphaArg1, arg2: alphaArg2 };
  const alpha = { alphaOp, alphaArg1, alphaArg2, alphaPlan };
  if (colorOp === 2 || colorOp === 3) { // SELECTARG1 / SELECTARG2
    const raw = colorOp === 2 ? arg1 : arg2, selected = colorOp === 2 ? a1 : a2;
    if (selected == null) return { kind: 'fallback', colorOp, ...alpha };
    if (selected === D3D_TA.CURRENT && raw === selected) return { kind: 'passthrough', colorOp, selected, ...alpha };
    if (selected === D3D_TA.TEXTURE && raw === selected) return { kind: 'replace', colorOp, selected, ...alpha };
    if (selected === D3D_TA.DIFFUSE || selected === D3D_TA.TFACTOR) return { kind: 'fallback', colorOp, selected, ...alpha };
    return { kind: 'fallback', colorOp, ...alpha };
  }
  // ADD is commutative and the retail data sometimes stores COLOROP plus
  // only one of its CURRENT/TEXTURE arguments. Preserve the explicit ADD
  // operation in that case; the preview's per-layer additive pass combines
  // the current framebuffer with the layer. Do not apply this relaxation to
  // SUBTRACT or BLENDTEXTUREALPHA, where operand order changes the result.
  if (colorOp === 7) {
    const supportedPresent = [a1, a2].filter(value => value != null).every(value => value === D3D_TA.CURRENT || value === D3D_TA.TEXTURE);
    const noUnsupportedRaw = [arg1, arg2].filter(value => value != null).every(value => value === D3D_TA.CURRENT || value === D3D_TA.TEXTURE);
    if (supportedPresent && noUnsupportedRaw && (a1 != null || a2 != null))
      return { kind: 'combine', operation: 'add', colorOp, arg1: a1, arg2: a2, argumentConfidence: a1 != null && a2 != null ? 'explicit' : 'partial', ...alpha };
  }
  if (a1 == null || a2 == null || arg1 !== a1 || arg2 !== a2 || !((a1===1&&a2===2)||(a1===2&&a2===1))) return { kind: 'fallback', colorOp, ...alpha };
  if ([4, 10, 13].includes(colorOp)) return { kind: 'combine', operation: ({4:'modulate',10:'subtract',13:'blend-texture-alpha'})[colorOp], colorOp, arg1, arg2, argumentConfidence:'explicit', ...alpha };
  return { kind: 'fallback', colorOp, ...alpha };
}

// Fallback approximation for recognised fixed-function texture-stage color
// operations when the draw part has no complete native framebuffer blend tuple.
// This uses separate Three.js passes, so it is not a full D3D9 CURRENT/TEXTURE
// cascade. When SRCBLEND/DESTBLEND/BLENDOP are present, the native framebuffer
// state takes precedence and this approximation is deliberately suppressed.
// Alpha-stage TFACTOR remains runtime-driven and is retained for diagnostics.
export function modelMaterialTextureStageBlendProperties(THREE, colorOpOrPlan, fallback = {}) {
  const plan = typeof colorOpOrPlan === 'number'
    ? (colorOpOrPlan === 7 ? { kind: 'combine', operation: 'add' } : null)
    : colorOpOrPlan;
  if (!plan || plan.kind !== 'combine' || THREE.CustomBlending == null) return null;
  let src, dst, equation;
  switch (plan.operation) {
    case 'add': src=THREE.OneFactor;dst=THREE.OneFactor;equation=THREE.AddEquation;break;
    case 'modulate': src=THREE.DstColorFactor;dst=THREE.ZeroFactor;equation=THREE.AddEquation;break;
    case 'subtract': src=THREE.OneFactor;dst=THREE.OneFactor;equation=plan.arg1===2?THREE.SubtractEquation:THREE.ReverseSubtractEquation;break;
    case 'blend-texture-alpha':
      src=plan.arg1===1?THREE.OneMinusSrcAlphaFactor:THREE.SrcAlphaFactor;
      dst=plan.arg1===1?THREE.SrcAlphaFactor:THREE.OneMinusSrcAlphaFactor;
      equation=THREE.AddEquation;break;
    default:return null;
  }
  if ([src,dst,equation].some(value=>value==null)) return null;
  return {
    ...(fallback || {}), transparent:true, depthWrite:false, blending:THREE.CustomBlending,
    blendSrc:src, blendDst:dst, blendEquation:equation,
    blendSrcAlpha:THREE.OneFactor, blendDstAlpha:THREE.ZeroFactor, blendEquationAlpha:THREE.AddEquation
  };
}

// D3DSAMP_ADDRESSU/V are the only sampler states currently present in the
// retail LCM scan. D3D values: WRAP=1, MIRROR=2, CLAMP=3. Border/MirrorOnce are
// not used by these files and deliberately fall back to the texture default.
export function modelMaterialSamplerWrapping(THREE, samplerStates, samplerIndex) {
  const read = state => {
    const values = Array.isArray(samplerStates)
      ? samplerStates.filter(entry => Array.isArray(entry) && entry[0] === samplerIndex && entry[1] === state).map(entry => entry[2])
      : [];
    return values.length && values.every(value => value === values[0]) ? values[0] : null;
  };
  const wrap = value => value === 1 ? THREE.RepeatWrapping : value === 2 ? THREE.MirroredRepeatWrapping : value === 3 ? THREE.ClampToEdgeWrapping : null;
  return { wrapS: wrap(read(1)), wrapT: wrap(read(2)) };
}
