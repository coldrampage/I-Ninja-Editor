// Import and validate Blender-exported rigged playable-character bundles (.inichar).
// This stage is intentionally preflight/storage only. Native player-resource serialization
// is a separate milestone and is not enabled by this module.
import {NINJA_PLAYER_RIG_TEMPLATE} from './player-rig-template.js?v=step190-deformation-sidecar-sync';
import {NINJA_PLAYER_RIG_TEMPLATE_V1_LEGACY} from './player-rig-template-v1-legacy.js?v=step190-deformation-sidecar-sync';

const CHARACTER_RIG_TEMPLATES = new Map([
  [NINJA_PLAYER_RIG_TEMPLATE.templateId, NINJA_PLAYER_RIG_TEMPLATE],
  [NINJA_PLAYER_RIG_TEMPLATE_V1_LEGACY.templateId, NINJA_PLAYER_RIG_TEMPLATE_V1_LEGACY],
]);

const MAX_BUNDLE_BYTES = 96 * 1024 * 1024;
const MAX_ENTRY_BYTES = 72 * 1024 * 1024;
const MAX_ENTRIES = 1024;
const MAX_MESHES = 256;
const MAX_MATERIALS = 128;
// Must match Blender .inichar export and the editor .inimodel/.inilevel import cap.
const MAX_TEXTURE_DIMENSION = 1024;
const te = new TextDecoder('utf-8', {fatal: true});

function asBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new TypeError('character bundle must be an ArrayBuffer or Uint8Array');
}
function safeName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 240 &&
    !name.startsWith('/') && !name.includes('\\') && name.split('/').every(x => x && x !== '.' && x !== '..');
}
function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}
function unzipStored(input) {
  const bytes = asBytes(input);
  if (bytes.length < 22 || bytes.length > MAX_BUNDLE_BYTES) throw new Error('invalid .inichar size');
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = new Map();
  let p = 0, count = 0, total = 0;
  while (p + 4 <= bytes.length) {
    const sig = d.getUint32(p, true);
    if (sig === 0x02014b50 || sig === 0x06054b50) break;
    if (sig !== 0x04034b50) throw new Error('invalid .inichar ZIP local header at 0x' + p.toString(16));
    if (p + 30 > bytes.length) throw new Error('truncated .inichar ZIP header');
    const flags = d.getUint16(p + 6, true), method = d.getUint16(p + 8, true);
    const crc = d.getUint32(p + 14, true), compressed = d.getUint32(p + 18, true), size = d.getUint32(p + 22, true);
    const nameLen = d.getUint16(p + 26, true), extraLen = d.getUint16(p + 28, true);
    if (flags & 0x0008) throw new Error('.inichar must not use data descriptors');
    if (method !== 0 || compressed !== size) throw new Error('.inichar entries must use ZIP_STORED (uncompressed)');
    if (size > MAX_ENTRY_BYTES) throw new Error('.inichar entry exceeds the size limit');
    const start = p + 30 + nameLen + extraLen, end = start + size;
    if (end > bytes.length) throw new Error('truncated .inichar entry');
    const name = te.decode(bytes.subarray(p + 30, p + 30 + nameLen));
    if (!safeName(name) || entries.has(name)) throw new Error('unsafe or duplicate .inichar entry name');
    const data = bytes.slice(start, end);
    if (crc32(data) !== crc) throw new Error('.inichar CRC mismatch for ' + name);
    entries.set(name, data);
    total += size;
    if (total > MAX_BUNDLE_BYTES) throw new Error('.inichar expands beyond the size limit');
    if (++count > MAX_ENTRIES) throw new Error('too many entries in .inichar');
    p = end;
  }
  if (!entries.has('manifest.json')) throw new Error('.inichar is missing manifest.json');
  if (!entries.has('geometry.bin')) throw new Error('.inichar is missing geometry.bin');
  return entries;
}
function validateTga(bytes, name) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 18) throw new Error('texture ' + name + ' is not a TGA');
  const w = bytes[12] | bytes[13] << 8, h = bytes[14] | bytes[15] << 8;
  if (w < 4 || h < 4 || w > MAX_TEXTURE_DIMENSION || h > MAX_TEXTURE_DIMENSION || (w & (w - 1)) || (h & (h - 1))) throw new Error('texture ' + name + ' must be 4–' + MAX_TEXTURE_DIMENSION + ' pixels and power-of-two');
  if (bytes[2] !== 2 || bytes[16] !== 32) throw new Error('texture ' + name + ' must be 32-bit truecolour TGA');
  if (18 + (bytes[0] || 0) + w * h * 4 > bytes.length) throw new Error('texture ' + name + ' is truncated');
  return {width: w, height: h};
}
function compareMatrix(matrix, expected, label) {
  if (!Array.isArray(matrix) || matrix.length !== 4 || matrix.some(r => !Array.isArray(r) || r.length !== 4)) throw new Error(label + ' must be a 4x4 rest matrix');
  let max = 0;
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) {
    const v = Number(matrix[r][c]);
    if (!Number.isFinite(v)) throw new Error(label + ' contains a non-finite matrix value');
    max = Math.max(max, Math.abs(v - expected[r][c]));
  }
  if (max > 1e-5) throw new Error(label + ' does not match the retail Ninja template rest transform (max error ' + max.toExponential(2) + ')');
  return max;
}

export function parseIninjaCharacterBundle(input) {
  const entries = unzipStored(input);
  let manifest;
  try { manifest = JSON.parse(te.decode(entries.get('manifest.json'))); }
  catch (e) { throw new Error('invalid .inichar manifest: ' + e.message); }
  if (!manifest || manifest.format !== 'ininja-rigged-character' || manifest.version !== 1) throw new Error('unsupported .inichar format (expected ininja-rigged-character v1)');
  if (manifest.coordinateSystem !== 'i-ninja-y-up' || manifest.units !== 'game-units' || Math.abs(Number(manifest.gameUnitScale) - 1) > 1e-6) throw new Error('character must use I-Ninja Y-up game units at scale 1.0; re-export with the supplied rig template');
  if (manifest.vertexLayout !== 'position3-normal3-uv2-boneIndices4-u16-weights4-f32' || Number(manifest.vertexStride) !== 56 || manifest.indexFormat !== 'uint16-triangles') throw new Error('unsupported .inichar vertex layout');
  const rig = manifest.rig;
  const rigTemplate = rig && CHARACTER_RIG_TEMPLATES.get(String(rig.templateId));
  if (!rigTemplate || rig.templateHash !== rigTemplate.templateHash || Number(rig.boneCount) !== 46 || Number(rig.skinInfluenceLimit) !== 3 || rig.matrixConvention !== 'row-vector; template bind matrices in armature space' || !Array.isArray(rig.bones) || rig.bones.length !== 46) {
    throw new Error('character was not exported against a supported retail Ninja 46-bone rig template (v1 legacy or v2 upright)');
  }
  const legacyOrientationCorrection = rigTemplate === NINJA_PLAYER_RIG_TEMPLATE_V1_LEGACY;
  let maxRestMatrixError = 0;
  for (let i = 0; i < 46; i++) {
    const b = rig.bones[i], expected = rigTemplate.bones[i];
    if (!b || Number(b.index) !== i || b.name !== expected.name || b.blenderName !== expected.blenderName || Number(b.parent) !== expected.parent) throw new Error('bone ' + i + ' does not match the retail Ninja rig template (' + expected.name + ')');
    maxRestMatrixError = Math.max(maxRestMatrixError, compareMatrix(b.restMatrix, expected.restMatrix, 'bone ' + i + ' (' + expected.name + ')'));
  }
  const materials = manifest.materials;
  if (!Array.isArray(materials) || !materials.length || materials.length > MAX_MATERIALS) throw new Error('manifest must contain 1–' + MAX_MATERIALS + ' materials');
  const materialRecords = materials.map((m, i) => {
    if (!m || typeof m.name !== 'string' || !m.name) throw new Error('material ' + i + ' has no name');
    const baseColor = Array.isArray(m.baseColor) && m.baseColor.length === 4 ? m.baseColor.map(Number) : [1, 1, 1, 1];
    if (baseColor.some(x => !Number.isFinite(x) || x < 0 || x > 1)) throw new Error('material ' + i + ' has invalid baseColor');
    const texture = m.texture == null ? null : String(m.texture);
    if (texture !== null) {
      if (!safeName(texture) || !entries.has(texture)) throw new Error('material ' + i + ' references missing/unsafe texture');
      validateTga(entries.get(texture), texture);
    }
    return {name: m.name, baseColor, texture, alphaMode: ['OPAQUE', 'MASK', 'BLEND'].includes(m.alphaMode) ? m.alphaMode : 'OPAQUE', blendMode: ['normal', 'additive', 'subtractive'].includes(m.blendMode) ? m.blendMode : 'normal', alphaCutoff: Number.isFinite(+m.alphaCutoff) ? Math.max(0, Math.min(1, +m.alphaCutoff)) : 0.5, doubleSided: !!m.doubleSided};
  });
  const meshList = manifest.meshes;
  if (!Array.isArray(meshList) || !meshList.length || meshList.length > MAX_MESHES) throw new Error('manifest must contain 1–' + MAX_MESHES + ' skinned mesh parts');
  const geometry = entries.get(manifest.geometryFile || 'geometry.bin');
  if (!geometry) throw new Error('character geometry buffer is missing');
  const gd = new DataView(geometry.buffer, geometry.byteOffset, geometry.byteLength);
  const meshes = [];
  let totalVertices = 0, totalTriangles = 0, maxInfluences = 0;
  for (let i = 0; i < meshList.length; i++) {
    const m = meshList[i];
    if (!m || typeof m.name !== 'string') throw new Error('mesh ' + i + ' has no name');
    const vo = Number(m.vertexOffset), vc = Number(m.vertexCount), io = Number(m.indexOffset), ic = Number(m.indexCount), mi = Number(m.material);
    if (![vo, vc, io, ic, mi].every(Number.isSafeInteger) || vo < 0 || vc < 3 || vc > 65535 || io < 0 || ic < 3 || ic % 3 || mi < 0 || mi >= materialRecords.length) throw new Error('mesh ' + i + ' has invalid buffer ranges or material index');
    if ((vo & 3) || (io & 1) || vo + vc * 56 > geometry.length || io + ic * 2 > geometry.length) throw new Error('mesh ' + i + ' buffer range exceeds geometry.bin');
    const positions = new Float32Array(vc * 3), normals = new Float32Array(vc * 3), uvs = new Float32Array(vc * 2), jointIndices = new Uint16Array(vc * 4), jointWeights = new Float32Array(vc * 4);
    for (let v = 0; v < vc; v++) {
      const p = vo + v * 56;
      for (let k = 0; k < 8; k++) {
        const x = gd.getFloat32(p + k * 4, true);
        if (!Number.isFinite(x)) throw new Error('mesh ' + i + ' vertex ' + v + ' contains non-finite geometry');
        if (k < 3) positions[v * 3 + k] = x;
        else if (k < 6) normals[v * 3 + k - 3] = x;
        else uvs[v * 2 + k - 6] = x;
      }
      let active = 0, sum = 0;
      for (let k = 0; k < 4; k++) {
        const bone = gd.getUint16(p + 32 + k * 2, true), weight = gd.getFloat32(p + 40 + k * 4, true);
        if (!Number.isFinite(weight) || weight < -1e-6) throw new Error('mesh ' + i + ' vertex ' + v + ' has invalid skin weight');
        if (weight > 1e-6) {
          if (bone >= 46) throw new Error('mesh ' + i + ' vertex ' + v + ' references bone ' + bone + ' outside the 46-bone rig');
          active++; sum += weight;
        }
        jointIndices[v * 4 + k] = bone;
        jointWeights[v * 4 + k] = weight;
      }
      if (active < 1 || active > 3 || Math.abs(sum - 1) > 0.001) throw new Error('mesh ' + i + ' vertex ' + v + ' must have 1–3 influences whose weights sum to 1 (got ' + active + ', ' + sum.toFixed(5) + ')');
      maxInfluences = Math.max(maxInfluences, active);
    }
    const indices = new Uint16Array(ic);
    for (let k = 0; k < ic; k++) {
      const index = gd.getUint16(io + k * 2, true);
      if (index >= vc) throw new Error('mesh ' + i + ' contains an out-of-range triangle index');
      indices[k] = index;
    }
    totalVertices += vc; totalTriangles += ic / 3;
    meshes.push({name: m.name, material: mi, vertexCount: vc, indexCount: ic, positions, normals, uvs, jointIndices, jointWeights, indices});
  }
  const textures = new Map();
  for (const m of materialRecords) if (m.texture && !textures.has(m.texture)) textures.set(m.texture, entries.get(m.texture));
  return {
    manifest: {...manifest, name: String(manifest.name || 'Imported rigged character')},
    rigTemplate, legacyOrientationCorrection, meshes, materials: materialRecords, textures,
    summary: {boneCount: 46, meshParts: meshes.length, vertices: totalVertices, triangles: totalTriangles, materials: materialRecords.length, textures: textures.size, maxInfluences, maxRestMatrixError, templateId: rig.templateId, templateHash: rig.templateHash, legacyOrientationCorrection}
  };
}

export function bytesToBase64(input) {
  const bytes = asBytes(input);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + chunk)));
  return btoa(binary);
}
