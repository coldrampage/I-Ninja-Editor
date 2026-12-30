// Per-use native LCM material-state overrides.
// LCM draw parts are import 0x20 records. Their material pointer at +0x10 may
// reference a kind-6/7 wrapper shared by many parts; never edit that wrapper
// for a per-use override. The render-state array at +0x20/+0x24 belongs to
// the draw-part use and is patched in place only when its pointer is unique.
import { fixups, parseMaterialResources } from './vol-core.js?v=step283-d3d-stage-alpha-preview';

const BLENDS = new Set(['inherit', 'normal', 'additive', 'subtractive', 'opaque']);
const RENDER_STATE = Object.freeze({
  ZWRITEENABLE: 0x0e,
  SRCBLEND: 0x13,
  DESTBLEND: 0x14,
  BLENDOP: 0xab,
  TEXTUREFACTOR: 0x3c
});
const BLEND_VALUES = Object.freeze({
  normal:     { src: 5, dst: 6, op: 1, zwrite: 0 },
  additive:   { src: 5, dst: 2, op: 1, zwrite: 0 },
  subtractive:{ src: 5, dst: 2, op: 2, zwrite: 0 },
  opaque:     { src: 2, dst: 1, op: 1, zwrite: 1 }
});

function reader(A) {
  const d = new DataView(A.buffer, A.byteOffset, A.byteLength);
  return {
    d,
    u: o => Number.isInteger(o) && o >= 0 && o + 4 <= A.length ? d.getUint32(o, true) : 0,
    w: (o, v) => d.setUint32(o, v >>> 0, true)
  };
}
function resourceLayers(resources) {
  const byOffset = new Map(resources.map(r => [r.offset, r]));
  const resolve = (offset, seen = new Set(), layerPath = []) => {
    if (!offset || seen.has(offset)) return [];
    const r = byOffset.get(offset);
    if (!r || !r.valid) return [{ textureOffset: offset, layerPath, materialOffset: offset }];
    const next = new Set(seen); next.add(offset);
    if (r.type === 'layered') {
      return r.layers.flatMap(layer => resolve(layer.textureOffset, next, [...layerPath, {
        materialOffset: r.offset, layerIndex: layer.index, layerOffset: layer.offset
      }]));
    }
    if (r.type === 'animated') {
      return r.frameOffsets.flatMap((frame, frameIndex) => resolve(frame, next, [...layerPath, {
        materialOffset: r.offset, frameIndex
      }]));
    }
    return [];
  };
  return resolve;
}
function inspectPart(A, B, part, resources, drawPartSet, useCounts = null) {
  const { u } = reader(A), imp = fixups(B);
  if (!drawPartSet.has(part) || part < 0 || part + 0x48 > A.length) return null;
  const materialOffset = u(part + 0x10);
  const stateOffset = u(part + 0x20), stateCount = u(part + 0x24);
  const stageOffset = u(part + 0x28), stageCount = u(part + 0x2c);
  const samplerOffset = u(part + 0x30), samplerCount = u(part + 0x34);
  const tailOffset = u(part + 0x38), tailCount = u(part + 0x3c);
  const validPointer = (slot, ptr, count, stride = 4) =>
    imp.rel.has(slot) && ptr > 0 && count >= 0 && count <= 65536 &&
    ptr + count * stride <= A.length;
  const stateValid = validPointer(part + 0x20, stateOffset, stateCount);
  const stageValid = stageCount === 0 || validPointer(part + 0x28, stageOffset, stageCount, 0x28);
  const samplerValid = samplerCount === 0 || validPointer(part + 0x30, samplerOffset, samplerCount, 4);
  const stateWords = stateValid ? Array.from({length: stateCount}, (_, i) => u(stateOffset + i * 4)) : [];
  const pairs = new Map();
  for (let i = 0; i + 1 < stateWords.length; i += 2) {
    const id = stateWords[i];
    if (!id) continue;
    if (!pairs.has(id)) pairs.set(id, []);
    pairs.get(id).push({ index: i + 1, value: stateWords[i + 1] });
  }
  const one = id => pairs.get(id)?.length === 1 ? pairs.get(id)[0] : null;
  const required = [RENDER_STATE.SRCBLEND, RENDER_STATE.DESTBLEND, RENDER_STATE.BLENDOP, RENDER_STATE.ZWRITEENABLE];
  const blendSupported = stateValid && required.every(id => one(id));
  const tfactor = one(RENDER_STATE.TEXTUREFACTOR);
  const texFactorSupported = !!(stateValid && tfactor);
  const src = one(RENDER_STATE.SRCBLEND)?.value;
  const dst = one(RENDER_STATE.DESTBLEND)?.value;
  const op = one(RENDER_STATE.BLENDOP)?.value;
  const zw = one(RENDER_STATE.ZWRITEENABLE)?.value;
  let blendOperation = 'custom';
  for (const [name, values] of Object.entries(BLEND_VALUES)) {
    if (src === values.src && dst === values.dst && op === values.op && zw === values.zwrite) {
      blendOperation = name; break;
    }
  }
  const relSafe = [part + 0x20, part + 0x28, part + 0x30, part + 0x38]
    .every(slot => u(slot) === 0 || imp.rel.has(slot));
  return {
    part, materialOffset, stateOffset, stateCount, stageOffset, stageCount,
    samplerOffset, samplerCount, tailOffset, tailCount,
    stateValid, stageValid, samplerValid, relSafe, stateWords, pairs,
    blendSupported: blendSupported && relSafe,
    blendOperation,
    texFactorSupported: texFactorSupported && relSafe,
    textureFactor: tfactor ? tfactor.value : null,
    queueLink: u(part + 0x44),
    renderFlags: u(part + 0x40),
    stateArrayShared: useCounts ? (useCounts.get(stateOffset) || 0) > 1 : false
  };
}
function inspectWad(A, B) {
  const imp = fixups(B), resources = parseMaterialResources(A, B);
  const drawParts = [...(imp[0x80000020] || [])].sort((a, b) => a - b);
  const drawPartSet = new Set(drawParts), useCounts = new Map(), parts = [];
  const d = new DataView(A.buffer, A.byteOffset, A.byteLength), u = o =>
    Number.isInteger(o) && o >= 0 && o + 4 <= A.length ? d.getUint32(o, true) : 0;
  for (const p of drawParts) {
    if (p + 0x48 > A.length) continue;
    const state = u(p + 0x20);
    if (state) useCounts.set(state, (useCounts.get(state) || 0) + 1);
  }
  for (const p of drawParts) {
    const item = inspectPart(A, B, p, resources, drawPartSet, useCounts);
    if (item) parts.push(item);
  }
  return { imp, resources, drawParts, parts, resolve: resourceLayers(resources), u };
}

export function listLcmMaterialUses(A, B, textureOffset) {
  if (!Number.isInteger(Number(textureOffset)) || Number(textureOffset) <= 0) return [];
  const target = Number(textureOffset), parsed = inspectWad(A, B), out = [];
  for (const part of parsed.parts) {
    const paths = parsed.resolve(part.materialOffset);
    for (const path of paths) {
      if (path.textureOffset !== target) continue;
      const layer = path.layerPath[path.layerPath.length - 1] || null;
      const labels = path.layerPath.filter(x => x.layerIndex != null).map(x => 'layer ' + (x.layerIndex + 1));
      const sharedState = part.stateArrayShared;
      out.push({
        part: part.part, materialOffset: part.materialOffset, textureOffset: target,
        layerPath: path.layerPath, layerLabel: labels.join(' → ') || 'direct texture',
        queueLink: part.queueLink, renderFlags: part.renderFlags,
        blendOperation: part.blendOperation,
        supportsBlend: part.blendSupported && !sharedState,
        supportsOpacity: part.texFactorSupported && !sharedState,
        textureFactor: part.textureFactor,
        stateOffset: part.stateOffset,
        sharedState,
        stageOffset: part.stageOffset,
        stageCount: part.stageCount,
        stageDataValid: part.stageValid,
        samplerDataValid: part.samplerValid,
        nativeBlendValues: {
          src: part.pairs.get(RENDER_STATE.SRCBLEND)?.[0]?.value ?? null,
          dst: part.pairs.get(RENDER_STATE.DESTBLEND)?.[0]?.value ?? null,
          op: part.pairs.get(RENDER_STATE.BLENDOP)?.[0]?.value ?? null,
          zwrite: part.pairs.get(RENDER_STATE.ZWRITEENABLE)?.[0]?.value ?? null
        },
        alphaFactorSource: part.texFactorSupported
          ? 'static render-state TFACTOR'
          : (part.stageCount > 0 ? 'not exposed as a per-part TFACTOR state; may be supplied by runtime draw context' : 'no per-part TFACTOR state')
      });
    }
  }
  return out.sort((a, b) => a.part - b.part);
}

export function applyLcmMaterialOps(A0, B, ops, wadName = 'LCM') {
  if (!Array.isArray(ops) || !ops.length) return { A: A0, B, report: [] };
  const A = new Uint8Array(A0), d = new DataView(A.buffer, A.byteOffset, A.byteLength);
  const u = o => d.getUint32(o, true), w = (o, v) => d.setUint32(o, v >>> 0, true);
  const parsed = inspectWad(A, B), useCounts = new Map(), changed = new Set(), report = [];
  for (const part of parsed.parts) {
    const ptr = u(part.part + 0x20);
    if (ptr) useCounts.set(ptr, (useCounts.get(ptr) || 0) + 1);
  }
  for (const op of ops) {
    const part = Number(op && op.part), textureOffset = Number(op && op.textureOffset);
    const materialOffset = Number(op && op.materialOffset), operation = String(op && op.blendOperation || 'inherit');
    const item = parsed.parts.find(p => p.part === part);
    if (!item) throw wadName + ': LCM material override points to an unknown draw part';
    if (changed.has(part)) throw wadName + ': duplicate material override for part @0x' + part.toString(16);
    changed.add(part);
    if (item.materialOffset !== materialOffset) throw wadName + ': draw part @0x' + part.toString(16) + ' no longer uses material @0x' + materialOffset.toString(16);
    if (!parsed.resolve(materialOffset).some(path => path.textureOffset === textureOffset)) {
      throw wadName + ': draw part @0x' + part.toString(16) + ' no longer resolves texture @0x' + textureOffset.toString(16);
    }
    if (!BLENDS.has(operation)) throw wadName + ': unsupported LCM blend operation "' + operation + '"';
    if (operation !== 'inherit') {
      if (!item.blendSupported) throw wadName + ': draw part @0x' + part.toString(16) + ' has no safe, unique render-state entries for blend editing';
      if ((useCounts.get(item.stateOffset) || 0) > 1) throw wadName + ': draw part @0x' + part.toString(16) + ' shares its render-state array; per-use editing is unsafe';
      const values = BLEND_VALUES[operation], ids = [
        [RENDER_STATE.SRCBLEND, values.src],
        [RENDER_STATE.DESTBLEND, values.dst],
        [RENDER_STATE.BLENDOP, values.op],
        [RENDER_STATE.ZWRITEENABLE, values.zwrite]
      ];
      for (const [id, value] of ids) {
        const row = item.pairs.get(id);
        if (!row || row.length !== 1) throw wadName + ': render state 0x' + id.toString(16) + ' is missing or duplicated on part @0x' + part.toString(16);
        w(item.stateOffset + row[0].index * 4, value);
      }
    }
    if (op.opacity != null) {
      const opacity = Number(op.opacity);
      if (!Number.isFinite(opacity) || opacity < 0 || opacity > 1) throw wadName + ': invalid LCM surface opacity for part @0x' + part.toString(16);
      if (!item.texFactorSupported || (useCounts.get(item.stateOffset) || 0) > 1) {
        throw wadName + ': draw part @0x' + part.toString(16) + ' has no unique static TFACTOR render-state entry; runtime-controlled alpha cannot be overridden here';
      }
      const row = item.pairs.get(RENDER_STATE.TEXTUREFACTOR)[0];
      const valueOffset = item.stateOffset + row.index * 4, color = u(valueOffset);
      w(valueOffset, ((Math.round(opacity * 255) << 24) | (color & 0x00ffffff)) >>> 0);
    }
    const label = 'part @0x' + part.toString(16) + ' / material @0x' + materialOffset.toString(16) +
      ' / texture @0x' + textureOffset.toString(16);
    report.push(label + ': blend ' + operation + (op.opacity == null ? '' : ' · TFACTOR alpha ' + Math.round(Number(op.opacity) * 255) + '/255') +
      '; shared material and native draw-queue links retained');
  }
  return { A, B, report };
}

export const LCM_BLEND_OPTIONS = ['inherit', 'normal', 'additive', 'subtractive', 'opaque'];
