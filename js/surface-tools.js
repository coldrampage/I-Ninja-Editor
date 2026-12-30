// Per-use native LCS surface opacity overrides. A model-part owns packed
// AARRGGBB colour at +0x14. Its model descriptor has opaque/translucent lists
// at +0/+4, linked through part +0x44. Step 275 reads and preserves those
// lists; only the packed part alpha is edited. Object blend flags are untouched.
import { fixups, parseMaterialResources } from './vol-core.js?v=step283-d3d-stage-alpha-preview';

export const LCS_PREVIEW_BLEND_OPTIONS = ['auto', 'normal', 'additive', 'subtractive', 'opaque'];

// LCS object-model records do not carry the D3D SRCBLEND/DESTBLEND pairs
// present in LCM. The live STRAT drawable owns those flags, so script setters
// are retained as diagnostics only and are never promoted to a material mode.
// Auto inference below is based on the individual draw-part, its native queue,
// kind-7 layer animation and per-part render code.
const hasLayerMotion = layer => !!layer && (
  Math.abs(Number(layer.uVelocity) || 0) > 1e-6 ||
  Math.abs(Number(layer.vVelocity) || 0) > 1e-6 ||
  Math.abs(Number(layer.rotationVelocity) || 0) > 1e-6
);
const isEffectRenderCode = code => code === 0x0d || code === 0x13;
const isDarkLayerTint = layer => {
  const rgb = Array.isArray(layer?.color) ? layer.color.slice(0, 3).map(Number) : [];
  return rgb.length === 3 && rgb.every(Number.isFinite) && Math.max(...rgb) <= 0.20;
};

export function lcsPreviewBlendHint(wadName, modelPart) {
  if (!modelPart) return null;
  const base = String(wadName || '').split(/[\\/]/).pop().toUpperCase();
  // Existing user-tested designation: SavePointTop's Ring use is additive.
  if (base === '10-00.LCS' && modelPart.poff === 0x3f9cd0 &&
      modelPart.materialOffset === 0x252170 &&
      Array.isArray(modelPart.modelClasses) && modelPart.modelClasses.includes('SavePointTop')) {
    return {operation:'additive',status:'user-designated',source:'user-groundtruth',
      evidence:'user-designated additive preview for the SavePointTop Ring material; not stored in the LCS'};
  }

  // This is the one runtime-derived additive case independently traced to the
  // retail renderer update routine. Do not generalise other script setters.
  const scriptHint = modelPart.modelScriptBlendHint || null;
  if (scriptHint?.status === 'runtime-derived' && scriptHint.operation === 'additive' &&
      scriptHint.evidence?.includes('0x410880')) {
    return {operation:'additive',status:'runtime-derived',source:'verified-renderer-update',evidence:scriptHint.evidence};
  }

  const groupHint = modelPart.modelGroupEffectPreviewHint;
  if (groupHint?.operation === 'additive') return groupHint;

  const material = modelPart.material;
  const layers = material?.type === 'layered' && Array.isArray(material.layers) ? material.layers : [];
  const movingLayers = layers.filter(hasLayerMotion);
  const movingSecondary = movingLayers.filter(layer => layer.index > 0);
  const queue = modelPart.modelRenderQueue;
  const renderCode = Number(modelPart.partRenderCode);
  const flags = Number(modelPart.partFlags) >>> 0;
  const alphaTestFlags = !!(flags & 0xc00);

  // Whole-part additive effect: a translucent native draw-part with the known
  // effect render code and a genuinely animated secondary kind-7 layer. Do not
  // apply this when the part explicitly uses the alpha-test path; those cases
  // are handled as per-layer overlays below.
  const singleLayerMovingEffect = layers.length === 1 && movingLayers.length === 1 && movingLayers[0].index === 0 && !(flags & 0x20);
  if (queue === 'translucent' && isEffectRenderCode(renderCode) &&
      (movingSecondary.length || singleLayerMovingEffect) && !alphaTestFlags) {
    const evidence = movingSecondary.length
      ? 'translucent draw part + effect render code + animated secondary kind-7 layer'
      : 'translucent draw part + effect render code + single animated kind-7 layer without the texture-factor/lighting part flag';
    return {operation:'additive',status:'structural-effect-part',source:'native-lcs-part-structure',evidence:evidence+'; additive is inferred for this draw-part use'};
  }

  // A small set of layered LCS effects blend only their moving overlay layer,
  // leaving the base image intact: effect-code overlays, alpha-tested animated
  // overlays, or dark-tinted moving overlays such as the sap-machine texture.
  const layerOperations = {};
  for (const layer of movingSecondary) {
    if ((isEffectRenderCode(renderCode) && (queue === 'opaque' || alphaTestFlags)) || isDarkLayerTint(layer)) {
      layerOperations[layer.index] = {
        operation:'additive',status:'structural-effect-layer',source:'native-lcs-material-layer',
        evidence:'moving secondary kind-7 layer with effect render-code/alpha-test or dark overlay tint; additive applies to this layer only'
      };
    }
  }
  if (Object.keys(layerOperations).length) {
    return {operation:null,layerOperations,status:'structural-effect-layer',source:'native-lcs-material-layer',
      evidence:'additive blend inferred for the identified animated secondary layer(s); base layer keeps its own alpha behaviour'};
  }

  // Script flags (including unconditional entry-time Strat_SetFlag400000,
  // Strat_SetFlag100000 and Strat_SetFlag1000000 calls) describe the live
  // STRAT drawable, not an individual material/pass. Even a literal entry
  // setter is only the initial object state; the renderer consumes the
  // drawable flag word and other native/event code may change it later. Never
  // flatten that object-level state onto every part that shares the model.
  if (scriptHint && (scriptHint.status === 'runtime-dependent' || scriptHint.operation)) {
    const detail = scriptHint.status === 'runtime-dependent'
      ? scriptHint.evidence
      : 'the entry script sets object-level drawable flag(s) for ' + (scriptHint.classes || []).join(', ') +
        '; those flags are consumed at runtime and do not define a fixed per-material blend for every part';
    return {operation:null,status:'runtime-dependent',source:scriptHint.source||'script',
      evidence:'object-level drawable blend flag detected, but it is not a per-part material state. ' + detail};
  }
  return null;
}

const clamp01 = value => Math.max(0, Math.min(1, Number(value)));

function queueForPart(A, B, owner, part, wadName = 'LCS') {
  const imp = fixups(B), d = new DataView(A.buffer, A.byteOffset, A.byteLength);
  const U = o => o >= 0 && o + 4 <= A.length ? d.getUint32(o, true) : 0;
  const rows = [];
  for (const slotOffset of [0, 4]) {
    const slot = owner + slotOffset;
    if (slot + 4 > A.length) throw wadName + ': descriptor @0x' + owner.toString(16) + ' has an out-of-range draw-list head';
    const relocated = imp.rel.has(slot);
    if (!relocated && U(slot) === 0) continue; // A null empty-list head need not have a relocation.
    if (!relocated) throw wadName + ': descriptor @0x' + owner.toString(16) + ' has a non-zero draw-list head without relocation';
    let current = U(slot), previous = null;
    if (!current) throw wadName + ': descriptor @0x' + owner.toString(16) + ' has a relocated null draw-list head';
    const seen = new Set();
    while (current) {
      if (seen.has(current)) throw wadName + ': model descriptor @0x' + owner.toString(16) + ' contains a cyclic part list';
      seen.add(current);
      if (current + 0x48 > A.length) throw wadName + ': part list contains an invalid +0x44 link';
      const link = current + 0x44, next = U(link);
      // A null tail link is commonly omitted from the relocation stream. It
      // becomes a relocated pointer only when a list move gives it a target.
      if (next && !imp.rel.has(link)) throw wadName + ': non-null part-list link is not relocated';
      if (current === part) rows.push({slotOffset, slot, previous, next});
      previous = current;
      current = next;
    }
  }
  if (rows.length !== 1) throw wadName + ': part @0x' + part.toString(16) + ' must belong to exactly one owner draw list; found ' + rows.length;
  return rows[0];
}

function resolveMaterialTextureUses(A, B, materialOffset, resourceRows = null) {
  const resources = resourceRows || parseMaterialResources(A, B);
  const byOffset = new Map(resources.map(row => [row.offset, row]));
  const textureSet = new Set(fixups(B)[0x80000001] || []), out = [];
  const visit = (offset, path = [], seen = new Set()) => {
    if (!Number.isInteger(offset) || offset <= 0 || seen.has(offset)) return;
    if (textureSet.has(offset)) {
      out.push({ textureOffset: offset, layerPath: path });
      return;
    }
    const resource = byOffset.get(offset);
    if (!resource?.valid) return;
    const next = new Set(seen); next.add(offset);
    if (resource.type === 'layered') {
      for (const layer of resource.layers || []) visit(layer.textureOffset, [...path, {
        materialOffset: resource.offset, layerIndex: layer.index, layerOffset: layer.offset
      }], next);
    } else if (resource.type === 'animated') {
      for (const [frameIndex, frameOffset] of (resource.frameOffsets || []).entries()) visit(frameOffset, [...path, {
        materialOffset: resource.offset, frameIndex
      }], next);
    }
  };
  visit(materialOffset);
  return out;
}

export function applySurfaceOps(A0, B, ops, wadName = 'LCS') {
  if (!Array.isArray(ops) || !ops.length) return {A: A0, B, report: []};
  // Step 275 deliberately edits only the part's packed colour alpha. Native
  // opaque/translucent list membership is preserved byte-for-byte. Step 274
  // attempted to relink +0x44 chains, but in-game testing showed that forcing
  // the opaque queue can crash the retail renderer. The queue is a draw-order
  // input, not a substitute for the part's opacity value.
  const A = new Uint8Array(A0), d = new DataView(A.buffer, A.byteOffset, A.byteLength), imp = fixups(B), resources = parseMaterialResources(A, B);
  const U = o => d.getUint32(o, true), W = (o, v) => d.setUint32(o, v >>> 0, true);
  const parts = new Set([...(imp[0x80000021] || []), ...(imp[0x80000022] || [])]);
  const changed = new Set(), report = [];
  for (const op of ops) {
    const part = Number(op && op.part), owner = Number(op && op.owner), texture = Number(op && op.textureOffset);
    if (!Number.isInteger(part) || !parts.has(part) || part + 0x48 > A.length) throw wadName + ': surface override points to an unknown native model part';
    if (!Number.isInteger(owner) || owner < 0 || owner + 8 > A.length) throw wadName + ': surface override has an invalid model descriptor';
    if (!Number.isInteger(texture) || texture <= 0 ||
        !resolveMaterialTextureUses(A, B, U(part + 0x10), resources).some(use => use.textureOffset === texture)) {
      throw wadName + ': surface override part @0x' + part.toString(16) + ' no longer resolves its recorded texture/material layer';
    }
    if (changed.has(part)) throw wadName + ': duplicate surface override for part @0x' + part.toString(16);
    changed.add(part);
    const sideSlot = part + 0x38;
    if (!imp.rel.has(sideSlot)) throw wadName + ': model part @0x' + part.toString(16) + ' has no relocated owner sidecar';
    const side = U(sideSlot), ownerSlot = side + 0x0c;
    if (side <= 0 || side + 0x10 > A.length || !imp.rel.has(ownerSlot) || U(ownerSlot) !== owner) throw wadName + ': model part @0x' + part.toString(16) + ' no longer belongs to descriptor @0x' + owner.toString(16);
    // One native head can be absent when that draw list is empty. Require a
    // relocation only for non-zero head pointers; queueForPart verifies that
    // the selected part is still reachable from exactly one populated list.
    for (const slot of [owner, owner + 4]) {
      const head = U(slot);
      if (head && !imp.rel.has(slot)) throw wadName + ': descriptor @0x' + owner.toString(16) + ' has a non-zero draw-list head without relocation';
      if (!head && imp.rel.has(slot)) throw wadName + ': descriptor @0x' + owner.toString(16) + ' has a relocated null draw-list head';
    }

    // Keep a verified read of the native queue for diagnostics, but never
    // rewrite either the owner head or a part's +0x44 next pointer.
    const current = queueForPart(A, B, owner, part, wadName);
    const opacity = op.opacity == null ? ((U(part + 0x14) >>> 24) / 255) : clamp01(op.opacity);
    if (!Number.isFinite(opacity)) throw wadName + ': invalid surface opacity for part @0x' + part.toString(16);
    const alpha = Math.max(0, Math.min(255, Math.round(opacity * 255)));
    const colour = U(part + 0x14);
    W(part + 0x14, ((colour & 0x00ffffff) | (alpha << 24)) >>> 0);

    // renderMode is intentionally ignored for compatibility with Step 274
    // projects. Keeping the original queue is the safe, proven behaviour.
    const legacyMode = ['opaque', 'translucent'].includes(op.renderMode);
    const previewBlend = ['normal', 'additive', 'subtractive', 'opaque'].includes(op.previewBlend) ? op.previewBlend : null;
    report.push('part @0x' + part.toString(16) + ' / texture @0x' + texture.toString(16) + ': opacity ' + alpha + '/255, native ' + (current.slotOffset === 0 ? 'opaque' : 'translucent') + ' draw list retained' + (legacyMode ? ' (draw-list override ignored)' : '') + (previewBlend ? ', editor 3D preview blend ' + previewBlend + ' (not written to LCS)' : ''));
  }
  return {A, B, report};
}

export function listSurfaceUses(A, B, textureOffset, EC, wadName = '') {
  if (!EC || typeof EC.parseModels !== 'function') throw new Error('model parser is required to inspect surface uses');
  const models = EC.parseModels(A, B), resources = parseMaterialResources(A, B), d = new DataView(A.buffer, A.byteOffset, A.byteLength);
  const U = o => o >= 0 && o + 4 <= A.length ? d.getUint32(o, true) : 0;
  return models.filter(M => M.poff > 0 && M.modelOwner > 0 &&
    resolveMaterialTextureUses(A, B, M.materialOffset || M.texOffset, resources).some(use => use.textureOffset === textureOffset)).map(M => {
    const group = (models.modelGroups || []).find(g => g.descriptor === M.modelOwner && g.parts?.some(p => p.p === M.poff));
    let queue = 'unresolved';
    try { queue = queueForPart(A, B, M.modelOwner, M.poff).slotOffset === 0 ? 'opaque' : 'translucent'; } catch {}
    const colour = U(M.poff + 0x14);
    const layerUse = resolveMaterialTextureUses(A, B, M.materialOffset || M.texOffset, resources).find(use => use.textureOffset === textureOffset);
    const layerPath = layerUse?.layerPath || [];
    const layerIndexes = layerPath.filter(item => item.layerIndex != null).map(item => item.layerIndex + 1);
    const hint = lcsPreviewBlendHint(wadName, M);
    const previewBlendLayerHint = layerPath.map(item => item.layerIndex == null ? null : hint?.layerOperations?.[item.layerIndex])
      .filter(Boolean).map(item => item.operation).filter(Boolean).join(' / ') || null;
    return {
      part: M.poff, owner: M.modelOwner, textureOffset, opacity: (colour >>> 24) / 255,
      queue, name: M.name || '', modelName: group?.displayName || group?.name || M.modelName || 'Unlabelled model',
      classes: group?.classes || M.modelClasses || [], partIndex: M.modelPartIndex || null,
      materialOffset: M.materialOffset || M.texOffset || 0, layerPath,
      layerLabel: layerIndexes.length ? layerIndexes.map(index => 'layer ' + index).join(' → ') : 'direct texture',
      previewBlendHint: hint?.operation || null, previewBlendLayerHint, previewBlendLayers: hint?.layerOperations || null, previewBlendStatus: hint?.status || 'unknown',
      previewBlendSource: hint?.source || null,
      blendEvidence: hint?.evidence || 'No fixed per-part LCS blend state is stored; object drawable flags are selected at runtime.',
      validOwner: queue !== 'unresolved'
    };
  });
}
