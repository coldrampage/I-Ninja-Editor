// Project lifecycle: project JSON loading/saving and patched VOL/AVL generation.
// All mutable editor state and format-specific helpers are supplied by the coordinator.
import { applyTextureOps } from './texture-tools.js?v=step273-lcm-texture-build';
import { applySurfaceOps } from './surface-tools.js?v=step283-d3d-stage-alpha-preview';
import { applyLcmMaterialOps } from './lcm-material-tools.js?v=step276-lcm-material-transparency';
import { siWad, instances as parseLcsInstances, parseLcm, wadName } from './vol-core.js?v=step283-d3d-stage-alpha-preview';
import { collisionWadSnapshot } from './collision-diagnostics.js?v=step216-bundle-textures-1024';
import { planTints, applyTintData } from './class-tint.js';
import {parseIninjaLevelBundle, base64ToBytes} from './custom-models.js?v=step216-bundle-textures-1024';
import {makeInilevelStratAsset} from './inilevel-strat-adapter.js?v=step216-bundle-textures-1024';
import {appendInilevelRender, makeEmptyStandaloneLcm, inspectSpatialCellRoot, findLevelDrawQueues} from './native-level-writer.js?v=step216-bundle-textures-1024';
import { preferredCleanDonorLcm } from './sky-environment-policy.js?v=step178-paired-sky-donor';
import { createPatchPackage, readPatchPackage, validatePatchProjectArchiveCoverage, sha256Hex, PATCH_FILE_EXTENSION, MAX_PATCH_FILE_BYTES } from './patch-format.js?v=step240-distributable-patch-import';

// Keep class-import operations that are consumed by an existing-instance class
// replacement as well as imports consumed by newly-added prefab instances.
// Enemy randomization and the Duplicate/replace-class workflows use mods[].classAlias
// and do not create an adds[] entry, so filtering only by adds silently dropped the
// imported class before Build and left the instance pointing at a missing class.
export function retainRequiredClassImports(classOperations, adds, mods) {
  const modRecords = Object.values(mods || {});
  const usedAliases = new Set(modRecords
    .map(mod => mod && mod.classAlias)
    .filter(value => typeof value === 'string' && value.length));
  const cloneIds = new Set(modRecords
    .map(mod => mod && mod.classClone && mod.classClone.id)
    .filter(value => value != null)
    .map(String));
  const addRecords = Array.isArray(adds) ? adds : [];
  return (Array.isArray(classOperations) ? classOperations : []).filter(operation => {
    if (operation && operation.cloneId && cloneIds.has(String(operation.cloneId))) return true;
    if (!operation || !operation.from || !operation.from.w) return false;
    const usedByAddedInstance = addRecords.some(add => add && add.from && add.from.w === operation.from.w
      && (!add.className || !operation.from.name || add.className === operation.from.name));
    if (usedByAddedInstance) return true;
    const operationAliases = [operation.from.name, ...(Array.isArray(operation.variants)
      ? operation.variants.map(variant => variant && variant.alias) : [])];
    return operationAliases.some(alias => typeof alias === 'string' && usedAliases.has(alias));
  });
}

function inilevelBounds(data) {
  const bounds = [[Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]];
  let count = 0;
  const visit = positions => {
    if (!positions || typeof positions.length !== 'number' || positions.length % 3) return;
    for (let i = 0; i < positions.length; i += 3) {
      const x = Number(positions[i]), y = Number(positions[i + 1]), z = Number(positions[i + 2]);
      if (![x, y, z].every(Number.isFinite)) throw new Error('bundle contains a non-finite position');
      bounds[0][0] = Math.min(bounds[0][0], x); bounds[0][1] = Math.min(bounds[0][1], y); bounds[0][2] = Math.min(bounds[0][2], z);
      bounds[1][0] = Math.max(bounds[1][0], x); bounds[1][1] = Math.max(bounds[1][1], y); bounds[1][2] = Math.max(bounds[1][2], z);
      count++;
    }
  };
  for (const mesh of data.meshes || []) visit(mesh.positions);
  if (data.collision) visit(data.collision.positions);
  if (!count) throw new Error('bundle has no positions to place');
  return {bounds, centre: bounds[0].map((v, k) => (v + bounds[1][k]) * 0.5), count};
}
function translateInilevel(data, delta) {
  const translate = source => {
    if (!source) return source;
    const out = new Float32Array(source);
    for (let i = 0; i < out.length; i += 3) {
      out[i] += delta[0]; out[i + 1] += delta[1]; out[i + 2] += delta[2];
    }
    return out;
  };
  return {
    ...data,
    meshes: (data.meshes || []).map(mesh => ({...mesh, positions: translate(mesh.positions)})),
    collision: data.collision ? {...data.collision, positions: translate(data.collision.positions)} : data.collision
  };
}
function isStandaloneProjectLcsTarget(wadName, levelModels) {
  const key = String(wadName || '').toLowerCase();
  if (!key) return false;
  return (Array.isArray(levelModels) ? levelModels : []).some(record => {
    const id = String(record && record.standaloneId || '').trim();
    return /^\d{2}-\d{2}$/.test(id) && (id + '.LCS').toLowerCase() === key;
  });
}
function placementNearNinjaStart(data, lcsA, lcsB, wadName) {
  const start = parseLcsInstances(lcsA, lcsB).find(entity => entity.n === 'NinjaStartPoint');
  if (!start || !Array.isArray(start.p) || !start.p.every(Number.isFinite)) {
    throw wadName + ': cannot place static level geometry near spawn because the paired LCS has no readable NinjaStartPoint; choose Preserve bundle world coordinates instead';
  }
  const q = Array.isArray(start.q) && start.q.length === 4 ? start.q : [0, 0, 0, 1];
  const qn = Math.hypot(...q) || 1, [qx, qy, qz, qw] = q.map(v => v / qn);
  const forward = [-2 * (qx * qz + qw * qy), 2 * (qw * qx - qy * qz), -1 + 2 * (qx * qx + qy * qy)];
  const fn = Math.hypot(...forward) || 1;
  // Put the centre of the complete render+collision bundle eight units in
  // front of the spawn and two units above it. The quaternion supplies the
  // local -Z forward direction, so 10-00's rotated spawn is handled correctly.
  const target = [start.p[0] + forward[0] / fn * 8, start.p[1] + 2 + forward[1] / fn * 8, start.p[2] + forward[2] / fn * 8];
  const {centre, bounds} = inilevelBounds(data);
  const delta = target.map((v, k) => v - centre[k]);
  return {data: translateInilevel(data, delta), start, bounds, originalCentre: centre, targetCentre: target, delta};
}

export const CURRENT_PROJECT_VERSION = 2;

// Project JSON migrations are deliberately explicit and forward-only. Version 1
// projects are still accepted; legacy source references gain dependency records
// without fabricated fingerprints, so they remain loadable but are clearly
// marked as unverifiable until the matching source archive is loaded and saved.
export function migrateProjectData(input, playableCharacterProfiles = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || input.app !== 'ininja-editor') {
    throw new Error('not an I-Ninja Editor project');
  }
  const project = input;
  let version = Number.isInteger(Number(project.v)) ? Number(project.v) : 1;
  if (version < 1) version = 1;
  if (version > CURRENT_PROJECT_VERSION) throw new Error('project version ' + version + ' is newer than this editor supports (maximum ' + CURRENT_PROJECT_VERSION + ')');
  while (version < CURRENT_PROJECT_VERSION) {
    if (version === 1) {
      project.dependencies = project.dependencies && typeof project.dependencies === 'object' ? project.dependencies : {};
      project.dependencies.sources = project.dependencies.sources && typeof project.dependencies.sources === 'object' ? project.dependencies.sources : {};
      project.dependencies.targets = project.dependencies.targets && typeof project.dependencies.targets === 'object' ? project.dependencies.targets : {};
      project.dependencies.volumes = project.dependencies.volumes && typeof project.dependencies.volumes === 'object' ? project.dependencies.volumes : {};
      version = 2;
      project.v = version;
    } else {
      throw new Error('no migration path exists from project version ' + version);
    }
  }

  project.vols = project.vols && typeof project.vols === 'object' ? project.vols : {};
  project.models = project.models && typeof project.models === 'object' ? project.models : {};
  project.scripts = project.scripts && typeof project.scripts === 'object' ? project.scripts : {};
  project.prefabs = Array.isArray(project.prefabs) ? project.prefabs : [];
  project.levelModels = Array.isArray(project.levelModels) ? project.levelModels : [];
  project.wads = project.wads && typeof project.wads === 'object' ? project.wads : {};
  project.textures = project.textures && typeof project.textures === 'object' ? project.textures : {};
  project.surfaces = project.surfaces && typeof project.surfaces === 'object' ? project.surfaces : {};
  project.lcmMaterials = project.lcmMaterials && typeof project.lcmMaterials === 'object' ? project.lcmMaterials : {};
  project.tints = project.tints && typeof project.tints === 'object' ? project.tints : {};
  project.audioAssets = project.audioAssets && typeof project.audioAssets === 'object' ? project.audioAssets : {};
  project.display = project.display && typeof project.display === 'object' ? project.display : {};
  project.customModels = project.customModels && typeof project.customModels === 'object' ? project.customModels : {};
  project.dependencies = project.dependencies && typeof project.dependencies === 'object' ? project.dependencies : {};
  project.dependencies.sources = project.dependencies.sources && typeof project.dependencies.sources === 'object' ? project.dependencies.sources : {};
  project.dependencies.targets = project.dependencies.targets && typeof project.dependencies.targets === 'object' ? project.dependencies.targets : {};
  project.dependencies.volumes = project.dependencies.volumes && typeof project.dependencies.volumes === 'object' ? project.dependencies.volumes : {};

  const inferVolumeName = wadName => {
    const prefix = (String(wadName || '').match(/^(\d+)-/) || [])[1];
    if (!prefix) return null;
    const candidates = [`${prefix}.vol`, `${prefix.padStart(2, '0')}.vol`];
    for (const candidate of candidates) {
      const match = Object.keys(project.vols).find(name => String(name).toLowerCase() === candidate.toLowerCase());
      if (match) return match;
    }
    return candidates[1];
  };
  const legacyVolumeBytes = volumeName => {
    if (!volumeName) return null;
    const entry = Object.entries(project.vols).find(([name]) => String(name).toLowerCase() === String(volumeName).toLowerCase());
    const value = entry && Number(entry[1]);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  };
  const sourceRecord = (wadName, className, use = 'cross-level-copy') => {
    if (!wadName || typeof wadName !== 'string') return null;
    const sources = project.dependencies.sources, prior = sources[wadName] && typeof sources[wadName] === 'object' ? sources[wadName] : {};
    const classes = new Set([...(Array.isArray(prior.classes) ? prior.classes : []), ...(className ? [String(className)] : [])]);
    const vol = prior.vol || project.wads[wadName]?.vol || project.scripts[wadName]?.vol || inferVolumeName(wadName);
    const legacyWad = project.wads[wadName] || project.scripts[wadName] || {};
    const lcsFingerprint = prior.lcsFingerprint || legacyWad.fp || null;
    const bytes = prior.legacyVolumeBytes || legacyVolumeBytes(vol);
    const uses = new Set([...(Array.isArray(prior.uses) ? prior.uses : []), use]);
    sources[wadName] = {
      ...prior, wad: wadName, vol,
      lcsFingerprint,
      legacyVolumeBytes: bytes || null,
      classes: [...classes].sort(), uses: [...uses].sort(),
      requiredForBuild: prior.requiredForBuild === true || use !== 'model-overlay',
      avlRequired: prior.avlRequired === true ? true : (prior.avlRequired === false ? false : null),
      legacy: prior.legacy === true || !lcsFingerprint || !prior.volumeFingerprint
    };
    return sources[wadName];
  };
  const targetRecord = (wadName, use) => {
    if (!wadName || typeof wadName !== 'string' || isStandaloneProjectLcsTarget(wadName, project.levelModels)) return null;
    const targets = project.dependencies.targets, prior = targets[wadName] && typeof targets[wadName] === 'object' ? targets[wadName] : {};
    const uses = new Set([...(Array.isArray(prior.uses) ? prior.uses : []), use]);
    const vol = prior.vol || project.wads[wadName]?.vol || project.scripts[wadName]?.vol || inferVolumeName(wadName);
    const legacyWad = project.wads[wadName] || project.scripts[wadName] || project.textures[wadName] || project.surfaces[wadName] || project.lcmMaterials[wadName] || project.tints[wadName] || {};
    const fingerprint = prior.fingerprint || legacyWad.fp || null;
    const bytes = prior.legacyVolumeBytes || legacyVolumeBytes(vol);
    targets[wadName] = {
      ...prior, wad: wadName, vol, fingerprint, legacyVolumeBytes: bytes || null,
      uses: [...uses].sort(),
      requiredForBuild: prior.requiredForBuild === true || !['model-overlay-target','custom-model-library-target'].includes(use),
      avlRequired: prior.avlRequired === true,
      legacy: prior.legacy === true || !fingerprint || !prior.volumeFingerprint
    };
    return targets[wadName];
  };

  for (const scriptName of Object.keys(project.scripts)) {
    const script = project.scripts[scriptName] && typeof project.scripts[scriptName] === 'object' ? project.scripts[scriptName] : {};
    script.blocks = script.blocks && typeof script.blocks === 'object' ? script.blocks : {};
    script.sounds = script.sounds && typeof script.sounds === 'object' ? script.sounds : {};
    project.scripts[scriptName] = script;
    if (Object.keys(script.blocks).length || Object.keys(script.sounds).length) {
      const target = targetRecord(scriptName, 'script-edits');
      if (target && Object.keys(script.sounds).length) target.avlRequired = true;
    }
  }
  for (const [w, record0] of Object.entries(project.surfaces)) {
    const record = record0 && typeof record0 === 'object' ? record0 : {};
    record.ops = Array.isArray(record.ops) ? record.ops.filter(op => op && Number.isInteger(Number(op.part)) && Number.isInteger(Number(op.owner)) && Number.isInteger(Number(op.textureOffset))) : [];
    for (const op of record.ops) if (op.previewBlend != null && !['auto', 'normal', 'additive', 'subtractive', 'opaque'].includes(String(op.previewBlend))) delete op.previewBlend;
    if (record.ops.length) targetRecord(w, 'surface-overrides');
    project.surfaces[w] = record;
  }
  for (const [w, record0] of Object.entries(project.lcmMaterials)) {
    const record = record0 && typeof record0 === 'object' ? record0 : {};
    record.ops = Array.isArray(record.ops) ? record.ops.filter(op => op && Number.isInteger(Number(op.part)) && Number.isInteger(Number(op.materialOffset)) && Number.isInteger(Number(op.textureOffset)) && ['inherit','normal','additive','subtractive','opaque'].includes(String(op.blendOperation || 'inherit')) && (op.opacity == null || (Number.isFinite(Number(op.opacity)) && Number(op.opacity) >= 0 && Number(op.opacity) <= 1))) : [];
    if (record.ops.length) targetRecord(w, 'lcm-material-overrides');
    project.lcmMaterials[w] = record;
  }
  for (const w of Object.keys(project.wads)) {
    const record = project.wads[w] && typeof project.wads[w] === 'object' ? project.wads[w] : {};
    record.mods = record.mods && typeof record.mods === 'object' ? record.mods : {};
    record.adds = Array.isArray(record.adds) ? record.adds : [];
    record.del = Array.isArray(record.del) ? record.del : [];
    record.classes = Array.isArray(record.classes) ? record.classes : [];
    record.music = record.music && typeof record.music === 'object' ? record.music : {};
    record.sounds = record.sounds && typeof record.sounds === 'object' ? record.sounds : {};
    for (const add of record.adds) {
      if (!add || !add.from || typeof add.from.w !== 'string') continue;
      add.sourceDependency = add.sourceDependency || add.from.w;
      // A same-WAD placement is not an external source dependency; the target
      // archive already contains the source entity and its script resources.
      if (add.from.w.toLowerCase() !== w.toLowerCase()) sourceRecord(add.from.w, add.className || null);
    }
    for (const operation of record.classes) {
      if (!operation || !operation.from || typeof operation.from.w !== 'string') continue;
      operation.sourceDependency = operation.sourceDependency || operation.from.w;
      const sameWad = operation.from.w.toLowerCase() === w.toLowerCase();
      const dependency = sameWad ? null : sourceRecord(operation.from.w, operation.from.name || null);
      const target = targetRecord(w, 'level-edits');
      // Version-1 cross-level imports did not say whether the source class used
      // audio. Until analysed, retain the paired destination AVL conservatively.
      if (!sameWad && target && (!dependency || dependency.avlRequired !== false)) target.avlRequired = true;
    }
    targetRecord(w, 'level-edits');
    project.wads[w] = record;
  }
  for (const [targetWad, overlay] of Object.entries(project.models)) {
    targetRecord(targetWad, 'model-overlay-target');
    if (overlay && typeof overlay === 'object') for (const [key, entry] of Object.entries(overlay)) {
      if (!entry || typeof entry !== 'object' || key === 'fingerprint') continue;
      const values = [entry, ...(Array.isArray(entry.more) ? entry.more : [])];
      for (const value of values) if (value && typeof value.w === 'string') sourceRecord(value.w, null, 'model-overlay');
    }
  }
  for (const [targetWad, record] of Object.entries(project.customModels)) {
    const custom = record && typeof record === 'object' ? record : {};
    custom.assets = Array.isArray(custom.assets) ? custom.assets : [];
    custom.instances = Array.isArray(custom.instances) ? custom.instances : [];
    targetRecord(targetWad, custom.instances.length ? 'custom-model-target' : 'custom-model-library-target');
    project.customModels[targetWad] = custom;
  }
  for (const record of project.levelModels) if (record && typeof record === 'object') {
    const targetLcm = String(record.targetLcm || '').trim();
    if (targetLcm) {
      targetRecord(targetLcm, 'level-model-target');
      const needsLcs = record.buildMode !== 'native-static' || record.placementMode !== 'world';
      if (needsLcs) targetRecord(targetLcm.replace(/\.LCM$/i, '.LCS'), 'level-model-paired-lcs');
    }
    const cleanDonorLcm = String(record.cleanDonorLcm || '').trim();
    if (cleanDonorLcm) {
      targetRecord(cleanDonorLcm, 'level-model-clean-donor');
      targetRecord(cleanDonorLcm.replace(/\.LCM$/i, '.LCS'), 'level-model-clean-donor-paired-lcs');
    }
    if (String(record.standaloneId || '').trim()) {
      const volume = record.targetVol || (String(record.standaloneId).slice(0, 2) + '.vol');
      const prior = project.dependencies.volumes[volume] || {};
      project.dependencies.volumes[volume] = { ...prior, volume, legacyVolumeBytes: prior.legacyVolumeBytes || legacyVolumeBytes(volume), uses: [...new Set([...(prior.uses || []), 'standalone-level-model'])].sort(), requiredForBuild: true, legacy: prior.legacy === true || !prior.fingerprint };
    }
  }
  const pcConfig = project.playerCharacter || {};
  if (pcConfig.enabled) {
    if (pcConfig.profile === 'twikki' && (pcConfig.replaceMain || pcConfig.replaceEyeball)) targetRecord('30-00.LCS', 'playable-character-template');
    const nativeProfile = playableCharacterProfiles[pcConfig.profile];
    if (nativeProfile && nativeProfile.wad) {
      const source = sourceRecord(nativeProfile.wad, null, 'playable-character-source');
      if (source) source.avlRequired = false;
    }
    if (pcConfig.replaceMain) targetRecord('9-95.LCS', 'playable-character-target');
    if (pcConfig.replaceEyeball) {
      targetRecord('10-99.LCS', 'playable-character-target');
      targetRecord('70-99.LCS', 'playable-character-target');
    }
  }
  for (const w of Object.keys(project.textures)) {
    const record = project.textures[w] && typeof project.textures[w] === 'object' ? project.textures[w] : {};
    record.ops = Array.isArray(record.ops) ? record.ops : [];
    project.textures[w] = record;
    if (record.ops.length) targetRecord(w, 'texture-replacements');
  }
  for (const w of Object.keys(project.tints)) {
    const record = project.tints[w] && typeof project.tints[w] === 'object' ? project.tints[w] : {};
    record.inst = record.inst && typeof record.inst === 'object' ? record.inst : {};
    project.tints[w] = record;
    if (Object.keys(record.inst).length) targetRecord(w, 'colour-tints');
  }

  // A dependency record is useful only while some persisted project feature
  // actually refers to it. Drop stale preview probes and old dry-run residue
  // during migration, not only on the next Save/Build action.
  const liveSources = new Set(), liveTargets = new Set(), liveVolumes = new Set();
  for (const [targetWad, record] of Object.entries(project.wads)) {
    const mods = Object.values(record.mods || {}).some(m => m && (
      (Array.isArray(m.d) && m.d.some(Number)) || m.dy || m.dp || m.dr || Object.keys(m.regs || {}).length ||
      (m.lk && m.lk.length) || Object.keys(m.texts || {}).length || Object.keys(m.sounds || {}).length ||
      !!m.trigger || !!m.path || !!m.classAlias || !!m.classClone || !!m.replayObjective
    ));
    const active = mods || record.adds.length || record.del.length || record.classes.length || Object.keys(record.music).length || Object.keys(record.sounds).length;
    if (active && !isStandaloneProjectLcsTarget(targetWad, project.levelModels)) liveTargets.add(targetWad);
    for (const add of record.adds) if (add && add.from && add.from.w && add.from.w.toLowerCase() !== targetWad.toLowerCase()) liveSources.add(add.from.w);
    for (const operation of record.classes) if (operation && operation.from && operation.from.w && operation.from.w.toLowerCase() !== targetWad.toLowerCase()) liveSources.add(operation.from.w);
  }
  for (const [targetWad, overlay] of Object.entries(project.models)) {
    liveTargets.add(targetWad);
    for (const [key, entry] of Object.entries(overlay || {})) if (entry && typeof entry === 'object' && key !== 'fingerprint') {
      for (const model of [entry, ...(Array.isArray(entry.more) ? entry.more : [])]) if (model && model.w) liveSources.add(model.w);
    }
  }
  for (const [targetWad, record] of Object.entries(project.customModels)) if ((record.assets || []).length || (record.instances || []).length) liveTargets.add(targetWad);
  for (const [targetWad, record] of Object.entries(project.scripts)) if (Object.keys(record.blocks || {}).length || Object.keys(record.sounds || {}).length) liveTargets.add(targetWad);
  for (const [targetWad, record] of Object.entries(project.textures)) if (record.ops.length) liveTargets.add(targetWad);
  for (const [targetWad, record] of Object.entries(project.surfaces)) if ((record.ops || []).length) liveTargets.add(targetWad);
  for (const [targetWad, record] of Object.entries(project.lcmMaterials)) if ((record.ops || []).length) liveTargets.add(targetWad);
  for (const [targetWad, record] of Object.entries(project.tints)) if (Object.keys(record.inst).length) liveTargets.add(targetWad);
  for (const record of project.levelModels) if (record && typeof record === 'object') {
    const targetLcm = String(record.targetLcm || '').trim();
    if (targetLcm) {
      liveTargets.add(targetLcm);
      if (record.buildMode !== 'native-static' || record.placementMode !== 'world') liveTargets.add(targetLcm.replace(/\.LCM$/i, '.LCS'));
    }
    const cleanDonorLcm = String(record.cleanDonorLcm || '').trim();
    if (cleanDonorLcm) {
      liveTargets.add(cleanDonorLcm);
      liveTargets.add(cleanDonorLcm.replace(/\.LCM$/i, '.LCS'));
    }
    if (String(record.standaloneId || '').trim()) liveVolumes.add(record.targetVol || (String(record.standaloneId).slice(0, 2) + '.vol'));
  }
  if (pcConfig.enabled) {
    pcConfig.discoveredWads = Array.isArray(pcConfig.discoveredWads) ? [...new Set(pcConfig.discoveredWads.filter(w => typeof w === 'string' && w.trim()))] : [];
    for (const wadName of pcConfig.discoveredWads) { targetRecord(wadName, 'playable-character-discovered-target'); liveTargets.add(wadName); }
    if (pcConfig.profile === 'twikki' && (pcConfig.replaceMain || pcConfig.replaceEyeball)) liveTargets.add('30-00.LCS');
    const nativeProfile = playableCharacterProfiles[pcConfig.profile];
    if (nativeProfile && nativeProfile.wad) liveSources.add(nativeProfile.wad);
    if (pcConfig.replaceMain) liveTargets.add('9-95.LCS');
    if (pcConfig.replaceEyeball) { liveTargets.add('10-99.LCS'); liveTargets.add('70-99.LCS'); }
    // The head-visibility patch scans 20.vol for LCS helper classes. Keep that
    // clean base archive as an explicit dependency so export/import/build all
    // scan the same complete set rather than quietly producing partial mods.
    if (pcConfig.hideHead !== false) {
      const volume = '20.vol', prior = project.dependencies.volumes[volume] || {};
      liveVolumes.add(volume);
      project.dependencies.volumes[volume] = {
        ...prior, volume,
        uses: [...new Set([...(prior.uses || []), 'playable-character-head-scan'])].sort(),
        requiredForBuild: true,
        legacy: prior.legacy === true || !prior.fingerprint
      };
    }
  }
  project.dependencies.sources = Object.fromEntries(Object.entries(project.dependencies.sources).filter(([wad]) => liveSources.has(wad)));
  project.dependencies.targets = Object.fromEntries(Object.entries(project.dependencies.targets).filter(([wad]) => liveTargets.has(wad)));
  project.dependencies.volumes = Object.fromEntries(Object.entries(project.dependencies.volumes).filter(([volume]) => liveVolumes.has(volume)));

  project.playerCharacter = { ...{enabled:false,profile:'twikki',replaceMain:true,replaceEyeball:true,hideHead:true,customFillAllSkinSlots:true,customFillAllSkinSlotsExplicit:false}, ...(project.playerCharacter && typeof project.playerCharacter === 'object' ? project.playerCharacter : {}) };
  if (project.playerCharacter.customFillAllSkinSlotsExplicit !== true) project.playerCharacter.customFillAllSkinSlots = true;
  project.playerCharacter.discoveredWads = project.playerCharacter.enabled && Array.isArray(project.playerCharacter.discoveredWads)
    ? [...new Set(project.playerCharacter.discoveredWads.filter(w => typeof w === 'string' && w.trim()))]
    : [];
  project.v = CURRENT_PROJECT_VERSION;
  return project;
}

export function installProjectManager({
  Viewer, EC, IA,
  getProject, setProject,
  isVol, getWad, volOf, getVolName, loadedVols,
  buildScriptWadsFp, sndPlan, avlLoad, avlOk, vbase, getAvl,
  sourceClass, unzero, playableCharacter = null, playableCharacterProfiles = {}, onProjectLoaded = () => {}, ensureProjectDependencies = async () => {}, ensurePatchBaseArchives = async () => ({volumes:0,avls:0})
}) {
  const $ = id => Viewer.$(id);
  function applyClassCloneParameterEdits(A, B, cloneMods, cloneBlockMaps, wadName, scriptBlocks) {
    const cloneEntries = [...(cloneMods || [])].filter(([, mod]) => mod && mod.classClone && mod.classClone.id);
    if (!cloneEntries.length) return [];
    if (!IA || typeof IA.wadCtx !== 'function') throw wadName + ': script-class clone processing is unavailable in this editor build';
    const ctx = IA.wadCtx(A, B), edits = scriptBlocks || new Map(), soundRecords = [];
    for (const [, mod] of cloneEntries) {
      const clone = mod && mod.classClone;
      if (!clone || !clone.id) continue;
      const blockMap = cloneBlockMaps && cloneBlockMaps[String(clone.id)];
      if (!blockMap || !Object.keys(blockMap).length) throw wadName + ': unique class ' + (clone.alias || clone.id) + ' was not copied into the build';
      const grouped = new Map(), paramOverrides = clone.paramOverrides || {};
      for (const [key, token] of Object.entries(paramOverrides)) {
        // Step 230 accidentally stored null for every untouched parameter
        // (the short-circuit result of `inherited && ...`). Older project JSON
        // can still contain those entries. They are not edits: discard them so
        // the copied bytecode remains byte-for-byte intact instead of asking
        // the assembler to emit an impossible `mov rN, null` instruction.
        if (token == null || String(token).trim().toLowerCase() === 'null') {
          delete paramOverrides[key];
          continue;
        }
        const m = /^(\d+):(\d+)$/.exec(key);
        if (!m) throw wadName + ': malformed parameter override key ' + key + ' in ' + clone.alias;
        const sourceBlock = Number(m[1]), index = Number(m[2]), targetBlock = Number(blockMap[String(sourceBlock)]);
        if (!Number.isInteger(targetBlock) || targetBlock < 1) throw wadName + ': source code block 0x' + sourceBlock.toString(16) + ' was not mapped for ' + clone.alias;
        let group = grouped.get(targetBlock);
        if (!group) {
          const block = ctx.blocks.find(x => x[0] === targetBlock);
          if (!block) throw wadName + ': cloned code block 0x' + targetBlock.toString(16) + ' is missing';
          const decoded = IA.decodeBlock(A, targetBlock, block[1], ctx.rel);
          if (decoded.errs.length) throw wadName + ': cloned code block 0x' + targetBlock.toString(16) + ': ' + decoded.errs[0];
          const text = IA.fmtBlock(A, targetBlock, block[1], ctx.rel, null, IA.extTargets(ctx));
          const parsed = IA.parseBlockText(text), items = parsed.items.filter(x => x.ln), lines = text.split(/\r?\n/);
          if (items.length !== decoded.ins.length) throw wadName + ': cloned instruction count does not match its formatted block';
          group = { block, decoded, items, lines, changed: false };
          grouped.set(targetBlock, group);
        }
        const line = group.items[index], instruction = group.decoded.ins[index];
        if (!line || !instruction || !line.ln || !['mov','fmov'].includes(line.ln.mn) || line.ln.ops.length !== 2) throw wadName + ': cloned parameter instruction ' + index + ' in ' + clone.alias + ' is no longer a direct literal load';
        line.ln.ops[1] = String(token);
        const raw = group.lines[line.li] || '', commentAt = raw.indexOf(';'), comment = commentAt >= 0 ? raw.slice(commentAt) : '', indent = (/^\s*/.exec(raw) || [''])[0];
        const notes = Object.entries(line.ln.notes || {}).map(([k, v]) => '{' + k + '=' + v + '}').join('');
        group.lines[line.li] = indent + line.ln.mn.padEnd(13) + ' ' + line.ln.ops.join(', ') + notes + (comment ? ' ' + comment : '');
        group.changed = true;
      }
      for (const [targetBlock, group] of grouped) {
        if (!group.changed) continue;
        const text = group.lines.join('\n'), assembled = IA.assembleBlock(text, targetBlock);
        if (assembled.insnOffs.length !== group.decoded.ins.length) throw wadName + ': unique class edit changed the instruction count in block 0x' + targetBlock.toString(16);
        edits.set(targetBlock, text);
      }
      for (const [key, sound] of Object.entries(clone.soundOverrides || {})) {
        if (!sound || !sound.customId) continue;
        const m = /^(\d+):(\d+)$/.exec(key);
        if (!m) throw wadName + ': malformed sound override key ' + key + ' in ' + clone.alias;
        const sourceBlock = Number(m[1]), index = Number(m[2]), targetBlock = Number(blockMap[String(sourceBlock)]), block = ctx.blocks.find(x => x[0] === targetBlock);
        if (!Number.isInteger(targetBlock) || !block) throw wadName + ': cloned sound block for ' + clone.alias + ' is missing';
        const decoded = IA.decodeBlock(A, targetBlock, block[1], ctx.rel), instruction = decoded.ins[index];
        if (!instruction) throw wadName + ': cloned sound instruction ' + index + ' for ' + clone.alias + ' is missing';
        soundRecords.push({ sourceOff: instruction.off, customId: String(sound.customId), kind: sound.kind || '' });
      }
    }
    return soundRecords;
  }

  function linkScriptSoundImports(A, B, records, handles, wadName, scriptBlocks) {
    // Imported sounds are ordinary project script edits, so merge their direct
    // handle operands into the same block-text map as Script-tab edits and tint
    // prologues. Relink exactly once after all three sources have been combined.
    const byBlock = new Map(), c = IA.wadCtx(A, B), edits = scriptBlocks || new Map();
    for (const record of records) {
      const sourceOff = Number(record.sourceOff), customId = String(record.customId || ''), handleOff = handles && handles[customId];
      if (!Number.isInteger(sourceOff) || sourceOff < 0) throw wadName + ': script sound import has an invalid source instruction address';
      if (!Number.isInteger(handleOff) || handleOff < 1) throw wadName + ': custom sound ' + customId + ' did not receive a registered sound handle';
      const found = IA.blockOf(c, sourceOff);
      if (!found) throw wadName + ': script sound instruction @' + sourceOff.toString(16) + ' is no longer inside a code block; restore the original block structure before building';
      const [p, n] = found;
      let group = byBlock.get(p);
      if (!group) {
        const decoded = IA.decodeBlock(A, p, n, c.rel);
        if (decoded.errs.length) throw wadName + ': cannot decode script block @' + p.toString(16) + ': ' + decoded.errs[0];
        const index = decoded.ins.findIndex(ins => ins.off === sourceOff);
        if (index < 0) throw wadName + ': script sound instruction @' + sourceOff.toString(16) + ' is missing from its block';
        const text = edits.has(p) ? edits.get(p) : IA.fmtBlock(A, p, n, c.rel, null, IA.extTargets(c));
        const parsed = IA.parseBlockText(text), assembled = IA.assembleBlock(text), items = parsed.items.filter(item => item.ln), lines = text.split(/\r?\n/);
        if (!items[index] || assembled.insnOffs[index] !== sourceOff) throw wadName + ': script sound block @' + p.toString(16) + ' has structural edits that moved the selected instruction; remove the imported sound or restore the original instruction order';
        group = { p, n, decoded, assembled, items, lines, changes: new Map() };
        byBlock.set(p, group);
      }
      const index = group.decoded.ins.findIndex(ins => ins.off === sourceOff), line = group.items[index];
      if (!line || !line.ln || line.ln.mn !== 'mov' || line.ln.ops.length !== 2) throw wadName + ': script sound source @' + sourceOff.toString(16) + ' is no longer a direct pointer load';
      group.changes.set(index, { line, handleOff, customId });
    }
    for (const [p, group] of byBlock) {
      for (const [index, change] of group.changes) {
        const ln = change.line.ln;
        ln.ops[1] = '&A[0x' + Number(change.handleOff).toString(16) + ']';
        const raw = group.lines[change.line.li] || '', commentAt = raw.indexOf(';'), comment = commentAt >= 0 ? raw.slice(commentAt) : '', indent = (/^\s*/.exec(raw) || [''])[0];
        const notes = Object.entries(ln.notes || {}).map(([k, v]) => '{' + k + '=' + v + '}').join('');
        group.lines[change.line.li] = indent + ln.mn.padEnd(13) + ' ' + ln.ops.join(', ') + notes + (comment ? ' ' + comment : '');
      }
      const text = group.lines.join('\n'), assembled = IA.assembleBlock(text);
      if (assembled.insnOffs.length !== group.decoded.ins.length) throw wadName + ': linking imported script sound changed the instruction count';
      edits.set(p, text);
    }
    return edits;
  }

  // Build snapshots stay in memory for this editor session so the user can
  // compare None and Box outputs without uploading or installing Node.js.
  const collisionDiagnosticBuilds = new Map();

  function normalizeProject(j) {
    return migrateProjectData(j, playableCharacterProfiles);
  }

  // Open a project from the editor's project picker.
  $('ed_pf').onchange = async e => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const j = JSON.parse(await f.text());
      if (j.app !== 'ininja-editor') throw 'not an editor project';
      setProject(normalizeProject(j));
      onProjectLoaded();
      Viewer.refresh();
      $('ed_sum').textContent = projectLoadSummary(f.name);
    } catch (x) {
      $('ed_sum').textContent = 'open failed: ' + x;
    }
    e.target.value = '';
  };

  // Apply a distributed recipe only after the container, project digest and
  // every required clean base VOL/AVL have been verified. Existing Build then
  // creates new local .patched.vol/.patched.avl outputs exactly as for a
  // project opened from JSON; retail source files are never edited in place.
  const patchFileInput = $('ed_patch_pf');
  if (patchFileInput) patchFileInput.onchange = async e => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      if (Number(file.size) > MAX_PATCH_FILE_BYTES) throw 'patch file exceeds the 512 MiB import limit';
      const bytes = await file.arrayBuffer();
      const bundle = await readPatchPackage(bytes);
      const candidate = normalizeProject(bundle.project);
      // Migration can restore dependency records for older schema snapshots;
      // rerun coverage against the normalized recipe so it cannot gain an
      // unverified target/source volume during migration.
      validatePatchProjectArchiveCoverage(candidate, bundle.baseArchives, bundle.requirements);
      // This callback verifies the full SHA-256 identities before registering
      // any additional source archives in Viewer/AVL state.
      const archiveSummary = await ensurePatchBaseArchives(bundle.baseArchives, bundle.requirements);
      const previousProject = getProject();
      setProject(candidate);
      try {
        await ensureProjectDependencies(candidate);
        await verifyProjectDependencies();
      } catch (error) {
        setProject(previousProject);
        onProjectLoaded();
        if (Viewer.D.length) Viewer.refresh();
        throw error;
      }
      onProjectLoaded();
      if (Viewer.D.length) Viewer.refresh();
      const baseCount = bundle.baseArchives.length;
      const volCount = bundle.baseArchives.filter(record => record.type === 'volume').length;
      const avlCount = bundle.baseArchives.filter(record => record.type === 'audio-volume').length;
      $('ed_sum').textContent = 'mod patch applied: ' + bundle.manifest.name + '; verified ' + baseCount + ' clean base archive(s) (' + volCount + ' VOL, ' + avlCount + ' AVL); loaded ' + (archiveSummary && archiveSummary.loadedVolumes || 0) + ' previously missing VOL(s). The mod recipe is active in the editor. Click “build patched .vol” to create local output archives; original game files remain untouched.';
      $('st').textContent = 'mod patch applied: ' + bundle.manifest.name;
    } catch (error) {
      $('ed_sum').textContent = 'mod patch could not be applied: ' + (error && error.message ? error.message : error);
      console.error('I-Ninja mod patch import failed', error);
    }
    e.target.value = '';
  };

  // Also recognise editor project JSON when loaded through the viewer's normal file picker.
  const originalLoadJson = Viewer.loadJson;
  Viewer.loadJson = async f => {
    let j;
    try { j = JSON.parse(await f.text()); } catch (e) {}
    if (j && j.app === 'ininja-editor') {
      setProject(normalizeProject(j));
      onProjectLoaded();
      if (Viewer.D.length) Viewer.refresh();
      $('st').textContent = projectLoadSummary(f.name);
      $('ed_sum').textContent = projectLoadSummary(f.name);
      return;
    }
    return originalLoadJson(f);
  };

  const dl = (parts, name, type) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(parts, {type}));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  };

  function exportCollisionDiagnostics() {
    const targets=[...collisionDiagnosticBuilds.values()];
    if(!targets.length){$('ed_sum').textContent='No build diagnostics yet. Build a custom model with None or Box collision first.';return;}
    const report={tool:'I-Ninja Editor built-in collision diagnostics',version:1,createdUtc:new Date().toISOString(),
      instructions:'Build the same target LCS once with None collision and once with Box collision in this editor session, then export this report. It contains parsed metadata and instruction/resource summaries, not game-file contents.',targets};
    const stamp=new Date().toISOString().replace(/[:.]/g,'-');
    dl([JSON.stringify(report,null,2)],'ininja-collision-diagnostics-'+stamp+'.json','application/json');
    $('ed_sum').textContent='Downloaded collision diagnostics for '+targets.map(x=>x.wadName).join(', ')+'. Open the JSON file in a text editor and paste its contents here (or just the target/build sections if very long).';
  }
  function recordCollisionDiagnostics(wadName,volumeName,baseA,baseB,beforeA,beforeB,afterA,afterB,finalA,finalB,customRecord) {
    const record=customRecord||{assets:[],instances:[]};
    const modes=(record.instances||[]).map((inst,i)=>{
      const a=(record.assets||[]).find(x=>x.id===inst.assetId)||{};
      return {index:i,name:inst.name||a.name||'Custom model',asset:a.name||null,collision:String(inst.collisionType??a.collisionType??a.requestedCollisionType??'none').toLowerCase(),upwardTag:inst.collisionTopTag??a.collisionUpwardTagMode??a.collisionTopTag??'inherit',sideTag:inst.collisionSideTag??a.collisionSideTag??'slidey'};
    });
    const build={volumeName,wadName,createdUtc:new Date().toISOString(),modes,
      original:collisionWadSnapshot(EC,baseA,baseB,wadName,null,'original loaded WAD'),
      beforeCustomModels:collisionWadSnapshot(EC,beforeA,beforeB,wadName,null,'after other edits, before custom models'),
      afterCustomModels:collisionWadSnapshot(EC,afterA,afterB,wadName,record,'after custom-model writer',beforeB),
      finalAfterResourceDirectoryRepair:collisionWadSnapshot(EC,finalA,finalB,wadName,record,'final built LCS',beforeB)};
    const slot=collisionDiagnosticBuilds.get(wadName)||{wadName,builds:[]};
    slot.builds.push(build);if(slot.builds.length>6)slot.builds.splice(0,slot.builds.length-6);
    collisionDiagnosticBuilds.set(wadName,slot);
    const button=$('ed_collision_diag');if(button){button.disabled=false;button.title='Download '+[...collisionDiagnosticBuilds.values()].reduce((n,x)=>n+x.builds.length,0)+' recorded LCS build snapshot(s)';}
  }

  const collisionDiagButton=$('ed_collision_diag');
  if(collisionDiagButton){collisionDiagButton.onclick=exportCollisionDiagnostics;collisionDiagButton.disabled=true;}

  function clean() {
    const PRJ = getProject(), out = {};
    for (const w in PRJ.wads || {}) {
      const P = PRJ.wads[w] || {}, mods = {};
      for (const k in P.mods || {}) if (unzero(P.mods[k])) mods[k] = P.mods[k];
      const adds = Array.isArray(P.adds) ? P.adds : [];
      const del = [...new Set(P.del || [])].sort((a,b) => a-b);
      const music = Object.fromEntries(Object.entries(P.music || {}).filter(([,id]) => !!id));
      const sounds = Object.fromEntries(Object.entries(P.sounds || {}).filter(([,id]) => !!id));
      const cloneIds = new Set(Object.values(mods).map(m => m && m.classClone && String(m.classClone.id)).filter(Boolean));
      // Never resolve a copied object's class through the live source file here:
      // the source level is commonly closed when a project is re-saved. New
      // records carry className/sourceDependency; legacy records conservatively
      // retain every import operation from a source WAD still referenced by an add.
      const classes = retainRequiredClassImports(P.classes || [], adds, mods);
      if (Object.keys(mods).length || adds.length || del.length || classes.length || Object.keys(music).length || Object.keys(sounds).length) {
        out[w] = {vol: volOf(w) || P.vol, mods, adds, del, classes, music, sounds, fp: P.fp};
      }
    }
    return out;
  }

  // Wads belonging to other volumes keep their stored fingerprint; only loaded wads are checked.
  function withFp() {
    const PRJ = getProject(), c = clean();
    for (const w in c) {
      const g = getWad(w);
      if (!g) continue;
      const old = PRJ.wads[w].fp, fp = {A: EC.fnv(g.A), B: EC.fnv(g.B)};
      if (old && (old.A !== fp.A || old.B !== fp.B)) throw w + ' does not match the base this project was made for';
      c[w].fp = fp;
      c[w].vol = volOf(w) || getVolName();
      PRJ.wads[w].fp = fp;
      PRJ.wads[w].vol = volOf(w) || getVolName();
    }
    return c;
  }

  // Custom textures: {wad:{vol,fp,ops}}. Offsets refer to the base wad, so the fingerprint is checked when a loaded wad is built.
  function texturesFp() {
    const PRJ = getProject(), out = {};
    for (const w in PRJ.textures || {}) {
      const T = PRJ.textures[w];
      if (!T.ops || !T.ops.length) continue;
      const g = getWad(w);
      if (g) {
        const fp = {A: EC.fnv(g.A), B: EC.fnv(g.B)};
        if (T.fp && (T.fp.A !== fp.A || T.fp.B !== fp.B)) throw w + ' textures were made for a different base wad';
        T.fp = fp; T.vol = volOf(w) || T.vol || getVolName();
      }
      out[w] = {vol: T.vol, fp: T.fp, ops: T.ops};
    }
    return out;
  }

  // Per-use LCS model-part surface edits: offsets are tied to the base wad fingerprint.
  function surfacesFp() {
    const PRJ=getProject(),out={};
    for(const w in PRJ.surfaces||{}){
      const T=PRJ.surfaces[w];if(!T||!Array.isArray(T.ops)||!T.ops.length)continue;
      const g=getWad(w);if(g){const fp={A:EC.fnv(g.A),B:EC.fnv(g.B)};if(T.fp&&(T.fp.A!==fp.A||T.fp.B!==fp.B))throw w+' surface overrides were made for a different base wad';T.fp=fp;T.vol=volOf(w)||T.vol||getVolName();}
      out[w]={vol:T.vol,fp:T.fp,ops:T.ops};
    }
    return out;
  }

  // Per-draw-part LCM render-state operations; the state table belongs to the use, not the shared kind-7 material.
  function lcmMaterialsFp() {
    const PRJ=getProject(),out={};
    for(const w in PRJ.lcmMaterials||{}){
      const T=PRJ.lcmMaterials[w];if(!T||!Array.isArray(T.ops)||!T.ops.length)continue;
      const g=getWad(w);if(g){const fp={A:EC.fnv(g.A),B:EC.fnv(g.B)};if(T.fp&&(T.fp.A!==fp.A||T.fp.B!==fp.B))throw w+' LCM material overrides were made for a different base wad';T.fp=fp;T.vol=volOf(w)||T.vol||getVolName();}
      out[w]={vol:T.vol,fp:T.fp,ops:T.ops};
    }
    return out;
  }

  // Colour tints: {wad:{vol,fp,inst:{index:[r,g,b]}}}; instance indices refer to the base wad, so the fingerprint is checked.
  function tintsFp() {
    const PRJ = getProject(), out = {};
    for (const w in PRJ.tints || {}) {
      const T = PRJ.tints[w];
      if (!T.inst || !Object.keys(T.inst).length) continue;
      const g = getWad(w);
      if (g) {
        const fp = {A: EC.fnv(g.A), B: EC.fnv(g.B)};
        if (T.fp && (T.fp.A !== fp.A || T.fp.B !== fp.B)) throw w + ' colour tints were made for a different base wad';
        T.fp = fp; T.vol = volOf(w) || T.vol || getVolName();
      }
      out[w] = {vol: T.vol, fp: T.fp, inst: T.inst};
    }
    return out;
  }

  const volumeFingerprintCache = new Map();
  function loadedVolumeFingerprint(wadName) {
    const file = (Viewer.files || []).find(f => String(f.name).toLowerCase() === String(wadName).toLowerCase());
    if (!file || !file.buf || !file.vol || typeof EC.fnv !== 'function') return null;
    const key = String(file.vol).toLowerCase(), cached = volumeFingerprintCache.get(key);
    if (cached && cached.buf === file.buf) return cached.value;
    const value = { bytes: file.buf.byteLength, hash: EC.fnv(new Uint8Array(file.buf)) };
    volumeFingerprintCache.set(key, { buf: file.buf, value });
    return value;
  }
  function currentWadFingerprint(wadName) {
    const g = getWad(wadName);
    if (!g || !g.A || !g.B || typeof EC.fnv !== 'function') return null;
    return { A: EC.fnv(g.A), B: EC.fnv(g.B) };
  }
  function ensureDependencyTables() {
    const project = getProject();
    project.dependencies = project.dependencies && typeof project.dependencies === 'object' ? project.dependencies : {};
    project.dependencies.sources = project.dependencies.sources && typeof project.dependencies.sources === 'object' ? project.dependencies.sources : {};
    project.dependencies.targets = project.dependencies.targets && typeof project.dependencies.targets === 'object' ? project.dependencies.targets : {};
    project.dependencies.volumes = project.dependencies.volumes && typeof project.dependencies.volumes === 'object' ? project.dependencies.volumes : {};
    return project.dependencies;
  }
  function mergeUse(record, use) {
    record.uses = [...new Set([...(Array.isArray(record.uses) ? record.uses : []), use].filter(Boolean))].sort();
  }
  function captureSourceFingerprint(wadName, classNames = [], use = 'cross-level-copy') {
    const deps = ensureDependencyTables(), key = String(wadName || ''), prior = deps.sources[key] || {};
    const file = (Viewer.files || []).find(f => String(f.name).toLowerCase() === key.toLowerCase());
    const actualVolume = file && file.vol || null, expectedVolume = prior.vol || null;
    if (actualVolume && expectedVolume && String(actualVolume).toLowerCase() !== String(expectedVolume).toLowerCase()) {
      throw 'source ' + key + ' was loaded from ' + actualVolume + ', but this project expects ' + expectedVolume;
    }
    const fingerprint = currentWadFingerprint(key), volumeFingerprint = loadedVolumeFingerprint(key);
    const project = getProject(), legacySource = project.wads && project.wads[key] || project.scripts && project.scripts[key] || {};
    const expectedLcsFingerprint = prior.lcsFingerprint || legacySource.fp || null;
    const expectedVolumeBytes = prior.legacyVolumeBytes || (() => { const entry = Object.entries(project.vols || {}).find(([name]) => String(name).toLowerCase() === String(expectedVolume || actualVolume || '').toLowerCase()); const n = entry && Number(entry[1]); return Number.isSafeInteger(n) && n > 0 ? n : null; })();
    if (expectedLcsFingerprint && fingerprint && (expectedLcsFingerprint.A !== fingerprint.A || expectedLcsFingerprint.B !== fingerprint.B)) {
      throw 'source level ' + key + ' does not match the copy saved in this project';
    }
    if (prior.volumeFingerprint && volumeFingerprint && (prior.volumeFingerprint.bytes !== volumeFingerprint.bytes || prior.volumeFingerprint.hash !== volumeFingerprint.hash)) {
      throw 'source volume ' + (actualVolume || expectedVolume || key) + ' does not match the copy saved in this project';
    }
    if (!prior.volumeFingerprint && expectedVolumeBytes && volumeFingerprint && expectedVolumeBytes !== volumeFingerprint.bytes) {
      throw 'source volume ' + (actualVolume || expectedVolume || key) + ' has a different size from the volume recorded in this legacy project';
    }
    const prefix = (key.match(/^(\d+)-/) || [])[1];
    const classes = new Set([...(prior.classes || []), ...classNames.filter(Boolean).map(String)]);
    let avlRequired = prior.avlRequired;
    if (avlRequired == null && fingerprint && classes.size && typeof EC.classReports === 'function') {
      try {
        const sourceWad = getWad(key), reports = sourceWad && EC.classReports(sourceWad.A, sourceWad.B);
        if (reports) {
          let fullyResolved = true, requiresAudio = false;
          const pending = [...classes], seen = new Set();
          while (pending.length) {
            const className = pending.shift();
            if (!className || seen.has(className)) continue;
            seen.add(className);
            const report = reports[className];
            if (!report) { fullyResolved = false; continue; }
            if (Number(report.kinds && report.kinds.sound) > 0) requiresAudio = true;
            for (const dependency of report.classes || []) if (!seen.has(dependency)) pending.push(dependency);
          }
          if (fullyResolved) avlRequired = requiresAudio;
        }
      } catch (e) { /* leave unknown; legacy build preflight stays conservative */ }
    }
    const record = {
      ...prior, wad: key, vol: actualVolume || expectedVolume || (prefix ? prefix + '.vol' : null),
      lcsFingerprint: expectedLcsFingerprint || fingerprint || null,
      volumeFingerprint: prior.volumeFingerprint || volumeFingerprint || null,
      legacyVolumeBytes: expectedVolumeBytes || null,
      classes: [...classes].sort(), avlRequired: avlRequired == null ? null : !!avlRequired,
      requiredForBuild: prior.requiredForBuild === true || use !== 'model-overlay',
      legacy: prior.legacy === true || !(expectedLcsFingerprint || fingerprint) || !(prior.volumeFingerprint || volumeFingerprint),
    };
    mergeUse(record, use);
    deps.sources[key] = record;
    return record;
  }
  function captureTargetFingerprint(wadName, use = 'project-target') {
    const project = getProject(), key = String(wadName || '');
    if (isStandaloneProjectLcsTarget(key, project.levelModels)) return null;
    const deps = ensureDependencyTables(), prior = deps.targets[key] || {};
    const file = (Viewer.files || []).find(f => String(f.name).toLowerCase() === key.toLowerCase());
    const actualVolume = file && file.vol || null, expectedVolume = prior.vol || null;
    if (actualVolume && expectedVolume && String(actualVolume).toLowerCase() !== String(expectedVolume).toLowerCase()) {
      throw 'destination ' + key + ' was loaded from ' + actualVolume + ', but this project expects ' + expectedVolume;
    }
    const fingerprint = currentWadFingerprint(key), volumeFingerprint = loadedVolumeFingerprint(key);
    const legacyTarget = project.wads && project.wads[key] || project.scripts && project.scripts[key] || project.textures && project.textures[key] || project.surfaces && project.surfaces[key] || project.tints && project.tints[key] || {};
    const expectedFingerprint = prior.fingerprint || legacyTarget.fp || null;
    const expectedVolumeBytes = prior.legacyVolumeBytes || (() => { const entry = Object.entries(project.vols || {}).find(([name]) => String(name).toLowerCase() === String(expectedVolume || actualVolume || '').toLowerCase()); const n = entry && Number(entry[1]); return Number.isSafeInteger(n) && n > 0 ? n : null; })();
    if (expectedFingerprint && fingerprint && (expectedFingerprint.A !== fingerprint.A || expectedFingerprint.B !== fingerprint.B)) {
      throw 'destination level ' + key + ' does not match the base data recorded in this project';
    }
    if (prior.volumeFingerprint && volumeFingerprint && (prior.volumeFingerprint.bytes !== volumeFingerprint.bytes || prior.volumeFingerprint.hash !== volumeFingerprint.hash)) {
      throw 'destination volume ' + (actualVolume || expectedVolume || key) + ' does not match the base data recorded in this project';
    }
    if (!prior.volumeFingerprint && expectedVolumeBytes && volumeFingerprint && expectedVolumeBytes !== volumeFingerprint.bytes) {
      throw 'destination volume ' + (actualVolume || expectedVolume || key) + ' has a different size from the volume recorded in this legacy project';
    }
    const prefix = (key.match(/^(\d+)-/) || [])[1];
    const record = {
      ...prior, wad: key, vol: actualVolume || expectedVolume || (prefix ? prefix + '.vol' : null),
      fingerprint: expectedFingerprint || fingerprint || null,
      volumeFingerprint: prior.volumeFingerprint || volumeFingerprint || null,
      legacyVolumeBytes: expectedVolumeBytes || null,
      requiredForBuild: prior.requiredForBuild === true || !['model-overlay-target','custom-model-library-target'].includes(use),
      avlRequired: prior.avlRequired === true,
      legacy: prior.legacy === true || !(expectedFingerprint || fingerprint) || !(prior.volumeFingerprint || volumeFingerprint)
    };
    mergeUse(record, use);
    deps.targets[key] = record;
    return record;
  }
  function captureProjectFingerprints(cleanWads = clean(), scriptWads = buildScriptWadsFp(), textureWads = texturesFp(), tintWads = tintsFp(), surfaceWads = surfacesFp(), lcmMaterialWads = lcmMaterialsFp()) {
    const PRJ = getProject(), deps = ensureDependencyTables();
    const sourceRefs = new Map(), targetRefs = new Map(), targetAvl = new Set(), liveVolumes = new Set();
    const addSource = (wadName, use, className = null) => {
      if (!wadName) return;
      const key = String(wadName), prior = sourceRefs.get(key) || { uses: new Set(), classes: new Set() };
      prior.uses.add(use); if (className) prior.classes.add(String(className));
      sourceRefs.set(key, prior);
    };
    const addTarget = (wadName, use, needsAvl = false) => {
      if (!wadName || isStandaloneProjectLcsTarget(wadName, PRJ.levelModels)) return;
      const key = String(wadName), uses = targetRefs.get(key) || new Set();
      uses.add(use); targetRefs.set(key, uses);
      if (needsAvl) targetAvl.add(key);
    };

    for (const [targetWad, record] of Object.entries(cleanWads || {})) {
      addTarget(targetWad, 'level-edits', Object.keys(record.music || {}).length > 0 || Object.keys(record.sounds || {}).length > 0);
      captureTargetFingerprint(targetWad, 'level-edits');
      for (const add of record.adds || []) if (add && add.from && add.from.w && String(add.from.w).toLowerCase() !== String(targetWad).toLowerCase()) {
        const source = captureSourceFingerprint(add.from.w, add.className ? [add.className] : [], 'cross-level-copy');
        addSource(add.from.w, 'cross-level-copy', add.className || null);
        if (source.avlRequired !== false) targetAvl.add(targetWad);
      }
      for (const operation of record.classes || []) if (operation && operation.from && operation.from.w && String(operation.from.w).toLowerCase() !== String(targetWad).toLowerCase()) {
        const source = captureSourceFingerprint(operation.from.w, operation.from.name ? [operation.from.name] : [], 'class-import');
        addSource(operation.from.w, 'class-import', operation.from.name || null);
        if (source.avlRequired !== false) targetAvl.add(targetWad);
      }
    }
    for (const [targetWad, overlay] of Object.entries(PRJ.models || {})) {
      addTarget(targetWad, 'model-overlay-target');
      captureTargetFingerprint(targetWad, 'model-overlay-target');
      for (const [key, entry] of Object.entries(overlay || {})) {
        if (!entry || typeof entry !== 'object' || key === 'fingerprint') continue;
        for (const model of [entry, ...(Array.isArray(entry.more) ? entry.more : [])]) if (model && model.w) {
          addSource(model.w, 'model-overlay');
          captureSourceFingerprint(model.w, [], 'model-overlay');
        }
      }
    }
    for (const [targetWad, record] of Object.entries(PRJ.customModels || {})) {
      const hasInstances = !!(record && Array.isArray(record.instances) && record.instances.length);
      const use = hasInstances ? 'custom-model-target' : 'custom-model-library-target';
      addTarget(targetWad, use);
      captureTargetFingerprint(targetWad, use);
    }
    for (const [targetWad, record] of Object.entries(scriptWads || {})) {
      const needsAvl = Object.keys(record.sounds || {}).length > 0;
      addTarget(targetWad, 'script-edits', needsAvl);
      captureTargetFingerprint(targetWad, 'script-edits');
    }
    for (const targetWad of Object.keys(textureWads || {})) {
      addTarget(targetWad, 'texture-replacements');
      captureTargetFingerprint(targetWad, 'texture-replacements');
    }
    for (const targetWad of Object.keys(tintWads || {})) {
      addTarget(targetWad, 'colour-tints');
      captureTargetFingerprint(targetWad, 'colour-tints');
    }
    for (const targetWad of Object.keys(surfaceWads || {})) {
      addTarget(targetWad, 'surface-overrides');
      captureTargetFingerprint(targetWad, 'surface-overrides');
    }
    for (const targetWad of Object.keys(lcmMaterialWads || {})) {
      addTarget(targetWad, 'lcm-material-overrides');
      captureTargetFingerprint(targetWad, 'lcm-material-overrides');
    }
    for (const record of PRJ.levelModels || []) if (record) {
      if (record.targetLcm) {
        addTarget(record.targetLcm, 'level-model-target');
        captureTargetFingerprint(record.targetLcm, 'level-model-target');
        if (record.buildMode !== 'native-static' || record.placementMode !== 'world') {
          const paired = String(record.targetLcm).replace(/\.LCM$/i, '.LCS');
          addTarget(paired, 'level-model-paired-lcs');
          captureTargetFingerprint(paired, 'level-model-paired-lcs');
        }
      }
      const cleanDonorLcm = String(record.cleanDonorLcm || '').trim();
      if (cleanDonorLcm) {
        const cleanDonorLcs = cleanDonorLcm.replace(/\.LCM$/i, '.LCS');
        addTarget(cleanDonorLcm, 'level-model-clean-donor');
        captureTargetFingerprint(cleanDonorLcm, 'level-model-clean-donor');
        addTarget(cleanDonorLcs, 'level-model-clean-donor-paired-lcs');
        captureTargetFingerprint(cleanDonorLcs, 'level-model-clean-donor-paired-lcs');
      }
    }
    const pcConfig = PRJ.playerCharacter || {};
    if (pcConfig.enabled) {
      const pcTargets = [];
      if (pcConfig.profile === 'twikki' && (pcConfig.replaceMain || pcConfig.replaceEyeball)) pcTargets.push('30-00.LCS');
      if (pcConfig.replaceMain) pcTargets.push('9-95.LCS');
      if (pcConfig.replaceEyeball) pcTargets.push('10-99.LCS', '70-99.LCS');
      for (const wadName of Array.isArray(pcConfig.discoveredWads) ? pcConfig.discoveredWads : []) pcTargets.push(wadName);
      for (const wadName of pcTargets) { addTarget(wadName, pcConfig.discoveredWads?.includes(wadName) ? 'playable-character-discovered-target' : 'playable-character'); captureTargetFingerprint(wadName, pcConfig.discoveredWads?.includes(wadName) ? 'playable-character-discovered-target' : 'playable-character'); }
      const nativeProfile = playableCharacterProfiles[pcConfig.profile];
      if (nativeProfile && nativeProfile.wad) {
        const source = captureSourceFingerprint(nativeProfile.wad, [], 'playable-character-source');
        source.avlRequired = false;
        addSource(nativeProfile.wad, 'playable-character-source');
      }
      if (pcConfig.hideHead !== false) {
        const volume = '20.vol', prior = deps.volumes[volume] || {};
        liveVolumes.add(volume);
        const file = (Viewer.files || []).find(f => f.vol && String(f.vol).toLowerCase() === volume.toLowerCase());
        const fp = file ? loadedVolumeFingerprint(file.name) : null;
        if (prior.fingerprint && fp && (prior.fingerprint.bytes !== fp.bytes || prior.fingerprint.hash !== fp.hash)) {
          throw 'playable-character head scan base 20.vol does not match the archive recorded for this project';
        }
        if (!prior.fingerprint && prior.legacyVolumeBytes && fp && prior.legacyVolumeBytes !== fp.bytes) {
          throw 'playable-character head scan base 20.vol has a different size from the archive recorded for this project';
        }
        deps.volumes[volume] = {
          ...prior, volume, fingerprint: prior.fingerprint || fp || null,
          legacyVolumeBytes: prior.legacyVolumeBytes || null,
          requiredForBuild: true,
          uses: [...new Set([...(prior.uses || []), 'playable-character-head-scan'])].sort(),
          legacy: prior.legacy === true || !(prior.fingerprint || fp)
        };
      }
    }

    // Reconcile from the current saved operations rather than carrying forward
    // stale uses from old dry-runs or removed copies. Fingerprints survive even
    // when a source/destination archive is currently closed.
    const nextSources = {};
    for (const [wadName, ref] of sourceRefs) {
      const prior = deps.sources[wadName] || {};
      nextSources[wadName] = {
        ...prior,
        wad: wadName,
        uses: [...ref.uses].sort(),
        classes: [...ref.classes].sort(),
        requiredForBuild: [...ref.uses].some(use => use !== 'model-overlay')
      };
    }
    const nextTargets = {};
    for (const [wadName, uses] of targetRefs) {
      const prior = deps.targets[wadName] || {};
      nextTargets[wadName] = {
        ...prior,
        wad: wadName,
        uses: [...uses].sort(),
        requiredForBuild: [...uses].some(use => !['model-overlay-target','custom-model-library-target'].includes(use)),
        avlRequired: targetAvl.has(wadName)
      };
    }
    deps.sources = nextSources;
    deps.targets = nextTargets;

    for (const record of PRJ.levelModels || []) if (String(record && record.standaloneId || '').trim()) {
      const volume = record.targetVol || (String(record.standaloneId).slice(0, 2) + '.vol');
      liveVolumes.add(volume);
      const prior = deps.volumes[volume] || {};
      const file = (Viewer.files || []).find(f => f.vol && String(f.vol).toLowerCase() === String(volume).toLowerCase());
      const fp = file ? loadedVolumeFingerprint(file.name) : null;
      if (prior.fingerprint && fp && (prior.fingerprint.bytes !== fp.bytes || prior.fingerprint.hash !== fp.hash)) throw 'destination volume ' + volume + ' does not match the base data recorded for the standalone level-model build';
      if (!prior.fingerprint && prior.legacyVolumeBytes && fp && prior.legacyVolumeBytes !== fp.bytes) throw 'destination volume ' + volume + ' has a different size from the volume recorded in this legacy project';
      deps.volumes[volume] = { ...prior, volume, fingerprint: prior.fingerprint || fp || null, legacyVolumeBytes: prior.legacyVolumeBytes || null, requiredForBuild: true, uses: ['standalone-level-model'], legacy: prior.legacy === true || !(prior.fingerprint || fp) };
    }
    deps.volumes = Object.fromEntries(Object.entries(deps.volumes || {}).filter(([volume]) => liveVolumes.has(volume)));
    return deps;
  }
  async function archiveFingerprint(record) {
    if (!record) return null;
    const bytes = record.buf || (record.file && typeof record.file.arrayBuffer === 'function' ? await record.file.arrayBuffer() : null);
    if (!bytes || typeof EC.fnv !== 'function') return null;
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    return { bytes: u8.byteLength, hash: EC.fnv(u8) };
  }
  async function captureAvlFingerprints() {
    const deps = ensureDependencyTables();
    for (const [kind, table] of [['sources', deps.sources], ['targets', deps.targets]]) for (const record of Object.values(table || {})) {
      const avlRequired = kind === 'sources' ? record && record.avlRequired !== false : record && record.avlRequired === true;
      if (!record || !avlRequired || !record.vol || !getAvl) continue;
      const archive = getAvl(record.vol), actual = await archiveFingerprint(archive);
      if (!actual) continue;
      if (record.avlFingerprint && (record.avlFingerprint.bytes !== actual.bytes || record.avlFingerprint.hash !== actual.hash)) {
        throw 'paired ' + String(record.vol).replace(/\.vol$/i, '.avl') + ' does not match the audio data recorded in this project';
      }
      record.avlFingerprint = record.avlFingerprint || actual;
    }
  }
  function projectLoadSummary(filename) {
    const records = Array.isArray(getProject().levelModels) ? getProject().levelModels : [];
    const standalone = records.filter(record => record && typeof record.bundle === 'string' && record.bundle && record.buildMode === 'native-static' && /^\d{2}-\d{2}$/.test(String(record.standaloneId || '').trim()));
    const preview = standalone.length
      ? standalone.length + ' standalone project preview' + (standalone.length === 1 ? '' : 's') + ' registered in the level list (not built yet); '
      : 'existing game-level edits apply when their levels are loaded or reloaded; ';
    return 'project loaded: ' + filename + '; ' + preview + projectDependencyStatusSummary();
  }
  function projectDependencyStatusSummary(project = getProject()) {
    const deps = project && project.dependencies || {}, sources = Object.entries(deps.sources || {}).filter(([, record]) => record && record.requiredForBuild !== false), targets = Object.entries(deps.targets || {}).filter(([, record]) => record && record.requiredForBuild !== false), volumes = Object.entries(deps.volumes || {}).filter(([, record]) => record && record.requiredForBuild !== false);
    if (!sources.length && !targets.length && !volumes.length) return 'no external archive dependencies recorded';
    const missingSources = sources.filter(([wad]) => !getWad(wad)).map(([wad]) => wad);
    const missingTargets = targets.filter(([wad]) => !getWad(wad)).map(([wad]) => wad);
    const missingVolumes = volumes.filter(([volume]) => !loadedVols().some(name => String(vbase(name)).toLowerCase() === String(vbase(volume)).toLowerCase())).map(([volume]) => volume);
    const missingAvls = [...sources.filter(([, record]) => record.avlRequired !== false), ...targets.filter(([, record]) => record.avlRequired === true)].filter(([, record]) => !record.vol || !getAvl || !getAvl(record.vol)).map(([, record]) => String(record.vol || 'paired AVL'));
    const parts = [sources.length + ' source', targets.length + ' destination', volumes.length + ' required-volume'];
    const missing = [];
    if (missingSources.length) missing.push('source LCS not loaded: ' + missingSources.join(', '));
    if (missingTargets.length) missing.push('destination WAD not loaded: ' + missingTargets.join(', '));
    if (missingVolumes.length) missing.push('destination VOL not loaded: ' + missingVolumes.join(', '));
    if (missingAvls.length) missing.push('paired AVL not loaded: ' + [...new Set(missingAvls)].map(name => String(name).replace(/\.vol$/i, '.avl')).join(', '));
    return 'dependencies: ' + parts.join(' / ') + (missing.length ? '; missing ' + missing.join('; ') : '; all required archives currently loaded') + '. Build checks recorded fingerprints before patching';
  }

  async function verifyProjectDependencies(requiredTargets = []) {
    const deps = ensureDependencyTables();
    for (const [wadName, record] of Object.entries(deps.sources || {})) {
      if (!record || record.requiredForBuild === false) continue;
      const g = getWad(wadName);
      if (!g) throw 'missing source dependency ' + wadName + ' (from ' + (record.vol || 'its original volume') + '); use “set source folder” or load that source VOL before building';
      const file = (Viewer.files || []).find(f => String(f.name).toLowerCase() === wadName.toLowerCase());
      if (record.vol && file && file.vol && String(record.vol).toLowerCase() !== String(file.vol).toLowerCase()) throw 'source dependency ' + wadName + ' came from ' + file.vol + ', but the project expects ' + record.vol;
      const fingerprint = currentWadFingerprint(wadName);
      if (record.lcsFingerprint && fingerprint && (record.lcsFingerprint.A !== fingerprint.A || record.lcsFingerprint.B !== fingerprint.B)) throw 'source dependency ' + wadName + ' has changed since it was copied into this project';
      const volumeFingerprint = loadedVolumeFingerprint(wadName);
      if (record.volumeFingerprint && volumeFingerprint && (record.volumeFingerprint.bytes !== volumeFingerprint.bytes || record.volumeFingerprint.hash !== volumeFingerprint.hash)) throw 'source volume ' + (file && file.vol || record.vol || wadName) + ' has changed since it was copied into this project';
      if (!record.volumeFingerprint && record.legacyVolumeBytes && volumeFingerprint && record.legacyVolumeBytes !== volumeFingerprint.bytes) throw 'source volume ' + (file && file.vol || record.vol || wadName) + ' has a different size from the volume recorded in this legacy project';
      if (record.avlRequired !== false) {
        const archive = getAvl && getAvl(record.vol);
        if (!archive) throw 'missing paired audio archive ' + String(record.vol || wadName).replace(/\.vol$/i, '.avl') + ' required by imported scripts from ' + wadName;
        if (record.avlFingerprint) {
          const actual = await archiveFingerprint(archive);
          if (!actual || actual.bytes !== record.avlFingerprint.bytes || actual.hash !== record.avlFingerprint.hash) throw 'paired audio archive for ' + wadName + ' does not match the project dependency fingerprint';
        }
      }
    }
    for (const [volume, record] of Object.entries(deps.volumes || {})) {
      if (!record || record.requiredForBuild === false) continue;
      const files = (Viewer.files || []).filter(f => f.vol && String(f.vol).toLowerCase() === String(volume).toLowerCase());
      if (!files.length) throw 'missing required base volume ' + volume + ' (' + ((record.uses || []).join(', ') || 'project dependency') + '); load the clean archive or use “set source folder”';
      const actual = loadedVolumeFingerprint(files[0].name);
      if (record.fingerprint && actual && (record.fingerprint.bytes !== actual.bytes || record.fingerprint.hash !== actual.hash)) throw 'destination volume ' + volume + ' has changed since this project was saved';
      if (!record.fingerprint && record.legacyVolumeBytes && actual && record.legacyVolumeBytes !== actual.bytes) throw 'destination volume ' + volume + ' has a different size from the volume recorded in this legacy project';
    }
    const targetNames = new Set([...(requiredTargets || []), ...Object.entries(deps.targets || {}).filter(([, record]) => record && record.requiredForBuild !== false).map(([wadName]) => wadName)]);
    for (const wadName of targetNames) {
      if (!getWad(wadName)) throw 'missing destination dependency ' + wadName + ' (load the matching base VOL before building)';
      const record = deps.targets[wadName];
      if (!record) continue;
      const fingerprint = currentWadFingerprint(wadName);
      if (record.fingerprint && fingerprint && (record.fingerprint.A !== fingerprint.A || record.fingerprint.B !== fingerprint.B)) throw 'destination ' + wadName + ' has changed since this project was saved; reload the matching base volume or start a new project';
      const volumeFingerprint = loadedVolumeFingerprint(wadName);
      if (record.volumeFingerprint && volumeFingerprint && (record.volumeFingerprint.bytes !== volumeFingerprint.bytes || record.volumeFingerprint.hash !== volumeFingerprint.hash)) throw 'destination volume ' + (record.vol || wadName) + ' has changed since this project was saved';
      if (!record.volumeFingerprint && record.legacyVolumeBytes && volumeFingerprint && record.legacyVolumeBytes !== volumeFingerprint.bytes) throw 'destination volume ' + (record.vol || wadName) + ' has a different size from the volume recorded in this legacy project';
      if (record.avlRequired) {
        const archive = getAvl && getAvl(record.vol);
        if (!archive) throw 'missing paired audio archive ' + String(record.vol || wadName).replace(/\.vol$/i, '.avl') + ' required by destination ' + wadName;
        if (record.avlFingerprint) {
          const actual = await archiveFingerprint(archive);
          if (!actual || actual.bytes !== record.avlFingerprint.bytes || actual.hash !== record.avlFingerprint.hash) throw 'paired audio archive for destination ' + wadName + ' does not match the project dependency fingerprint';
        }
      }
    }
  }

  const pending = c => [...new Set(Object.keys(c).filter(w => !getWad(w)).map(w => c[w].vol || w.split('-')[0] + '.vol'))];

  async function captureProjectSnapshot() {
    const PRJ = getProject();
    const wads = withFp(), scr = buildScriptWadsFp(), tx = texturesFp(), tn = tintsFp(), sv = surfacesFp(), lm = lcmMaterialsFp();
    const dependencies = captureProjectFingerprints(wads, scr, tx, tn, sv, lm);
    await captureAvlFingerprints();
    const vv = {...PRJ.vols};
    for (const f of Viewer.files) if (f.vol) vv[f.vol] = f.buf.byteLength;
    PRJ.vols = vv; PRJ.v = CURRENT_PROJECT_VERSION;
    return {
      app: 'ininja-editor', v: CURRENT_PROJECT_VERSION, vols: PRJ.vols, dependencies,
      models: PRJ.models || {}, customModels: PRJ.customModels || {}, levelModels:PRJ.levelModels || [],
      prefabs: PRJ.prefabs || [], audioAssets: PRJ.audioAssets || {}, wads, scripts: scr,
      textures: tx, surfaces: sv, lcmMaterials: lm, tints: tn, display: PRJ.display || {},
      playerCharacter:PRJ.playerCharacter || {enabled:false,profile:'twikki',replaceMain:true,replaceEyeball:true,hideHead:true,customFillAllSkinSlots:true,customFillAllSkinSlotsExplicit:false}
    };
  }

  $('ed_save').onclick = async () => {
    try {
      const PRJ = getProject();
      if (!isVol() && !(PRJ.levelModels || []).length) throw 'load a .vol or import a .inilevel first';
      const snapshot = await captureProjectSnapshot();
      dl([JSON.stringify(snapshot, null, 1)], 'ininja-project.json', 'application/json');
      const wads = snapshot.wads, scr = snapshot.scripts, dependencies = snapshot.dependencies;
      $('ed_sum').textContent = 'project saved: ' + Object.keys(wads).length + ' level(s) with instance edits, ' + Object.keys(scr).length + ' with code edits, ' + (PRJ.prefabs || []).length + ' prefab favourite(s), ' + Object.values(PRJ.customModels || {}).reduce((n,c)=>n+(c.assets||[]).length,0) + ' imported custom model asset(s), ' + (PRJ.levelModels || []).length + ' imported level-model bundle(s), ' + Object.values(wads).reduce((n, record) => n + Object.keys(record.sounds || {}).length, 0) + ' direct sound replacement(s), ' + Object.values(dependencies.sources || {}).filter(d => d.requiredForBuild !== false).length + ' source dependency fingerprint(s) recorded';
    } catch (x) {
      $('ed_sum').textContent = 'save failed: ' + x;
    }
  };

  function patchDependencySummary(snapshot) {
    const deps = snapshot.dependencies || {}, wads = [], volumes = new Set(), avls = new Map();
    const inferVolume = name => {
      const prefix = (String(name || '').match(/^(\d+)-/) || [])[1];
      return prefix ? prefix.padStart(2, '0') + '.vol' : null;
    };
    const addRecords = (role, table) => {
      for (const [name, record] of Object.entries(table || {})) {
        if (!record || record.requiredForBuild === false) continue;
        const volume = record.vol || inferVolume(name);
        if (volume) volumes.add(volume);
        const fingerprint = role === 'source' ? (record.lcsFingerprint || null) : (record.fingerprint || null);
        wads.push({name, role, volume, fingerprint, uses: record.uses || [], classes: record.classes || [], avlRequired: record.avlRequired == null ? null : !!record.avlRequired});
        const needsAvl = role === 'source' ? record.avlRequired !== false : record.avlRequired === true;
        if (needsAvl && volume) {
          const avlName = String(volume).replace(/\.vol$/i, '.avl');
          if (!avls.has(avlName.toLowerCase())) avls.set(avlName.toLowerCase(), {name: avlName, volume, requiredByWads: []});
          avls.get(avlName.toLowerCase()).requiredByWads.push(name);
        }
      }
    };
    addRecords('source', deps.sources);
    addRecords('target', deps.targets);
    for (const [volume, record] of Object.entries(deps.volumes || {})) if (record && record.requiredForBuild !== false) volumes.add(volume);
    const archives = [];
    const requiredByVolume = new Map();
    for (const record of wads) if (record.volume) {
      const key = record.volume.toLowerCase();
      if (!requiredByVolume.has(key)) requiredByVolume.set(key, {name: record.volume, requiredByWads: []});
      requiredByVolume.get(key).requiredByWads.push(record.name);
    }
    for (const volume of [...volumes].sort()) {
      const key = String(volume).toLowerCase();
      if (!requiredByVolume.has(key)) requiredByVolume.set(key, {name: volume, requiredByWads: []});
    }
    return {
      wads,
      volumes: [...volumes].sort(),
      volumeArchives: [...requiredByVolume.values()],
      avlArchives: [...avls.values()]
    };
  }

  function loadedBaseVolume(volume) {
    const file = (Viewer.files || []).find(item => item && !item.projectBuildOutput && item.vol && String(item.vol).toLowerCase() === String(volume).toLowerCase() && item.buf);
    if (!file) throw 'required clean base archive ' + volume + ' is not loaded';
    const bytes = file.buf instanceof Uint8Array ? file.buf : new Uint8Array(file.buf);
    if (bytes.byteLength < 16 || new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true) !== 0x544c4f56) {
      throw 'could not identify the original VOL bytes for ' + volume + '; reload that clean source archive before exporting';
    }
    return bytes;
  }

  const exportPatchButton = $('ed_export_patch');
  if (exportPatchButton) exportPatchButton.onclick = async () => {
    try {
      const PRJ = getProject();
      if (!isVol() && !(PRJ.levelModels || []).length) throw 'load a .vol or import a .inilevel first';
      // First reconcile operations so the existing dependency loader knows
      // every source and destination archive the project will need.
      await captureProjectSnapshot();
      await ensureProjectDependencies(getProject());
      // Discovery must happen after the required 20.vol head-scan archive has
      // been loaded. Persist every discovered helper WAD so the patch manifest
      // verifies and includes all character targets on the recipient machine.
      const pcConfig = PRJ.playerCharacter || {};
      if (pcConfig.enabled && playableCharacter && typeof playableCharacter.discoverTargets === 'function') {
        const discovery = playableCharacter.discoverTargets(pcConfig);
        PRJ.playerCharacter = { ...pcConfig, discoveredWads: [...new Set((discovery.wads || []).filter(w => typeof w === 'string' && w.trim()))] };
        if (discovery.missingVolumes && discovery.missingVolumes.length) throw 'playable-character patch is missing required scan archive(s): ' + discovery.missingVolumes.join(', ') + '; load the clean archive or use “set source folder” before exporting';
      }
      const snapshot = await captureProjectSnapshot();
      await verifyProjectDependencies();
      const requirements = patchDependencySummary(snapshot), baseArchives = [];
      for (const item of requirements.volumeArchives) {
        const bytes = loadedBaseVolume(item.name);
        baseArchives.push({
          name: item.name, type: 'volume', sizeBytes: bytes.byteLength,
          sha256: await sha256Hex(bytes), requiredByWads: item.requiredByWads
        });
      }
      for (const item of requirements.avlArchives) {
        const archive = await avlLoad(item.volume);
        const raw = archive && archive.buf;
        if (!raw) throw 'required paired audio archive ' + item.name + ' could not be read';
        const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
        baseArchives.push({
          name: item.name, type: 'audio-volume', pairedWith: item.volume,
          sizeBytes: bytes.byteLength, sha256: await sha256Hex(bytes), requiredByWads: item.requiredByWads
        });
      }
      const bundle = await createPatchPackage({
        project: snapshot, baseArchives,
        requirements: {wads: requirements.wads, volumes: requirements.volumes},
        appVersion: '1.1.9', name: String(PRJ.name || 'I-Ninja mod')
      });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      dl([bundle.bytes], 'ininja-mod-' + stamp + PATCH_FILE_EXTENSION, 'application/zip');
      const volumeCount = baseArchives.filter(item => item.type === 'volume').length;
      const avlCount = baseArchives.filter(item => item.type === 'audio-volume').length;
      $('ed_sum').textContent = 'mod patch exported: ' + bundle.bytes.byteLength.toLocaleString() + ' bytes; ' + requirements.wads.length + ' WAD dependency record(s), ' + volumeCount + ' clean base VOL(s), ' + avlCount + ' paired AVL(s). The package contains the editable project recipe and embedded mod assets, not patched retail archives.';
    } catch (x) {
      $('ed_sum').textContent = 'patch export failed: ' + x;
    }
  };

  $('ed_patch').onclick = async () => {
    try {
      if (!isVol()) throw 'load the original .vol first';
      const wads = withFp(), sc = buildScriptWadsFp(), tx = texturesFp(), tn = tintsFp(), sv = surfacesFp(), lm = lcmMaterialsFp();
      captureProjectFingerprints(wads, sc, tx, tn, sv, lm);
      await ensureProjectDependencies(getProject());
      // Loading dependencies may have brought additional target/source WADs and
      // their paired archives into memory. Capture their identities before any
      // binary patching begins, so an unverified legacy row becomes verifiable.
      captureProjectFingerprints(wads, sc, tx, tn, sv, lm);
      await captureAvlFingerprints();
      const customModelRecords = getProject().customModels || {};
      const customAssets = Object.values(customModelRecords).reduce((n,c)=>n+(c.assets||[]).length,0), customInstances = Object.values(customModelRecords).reduce((n,c)=>n+(c.instances||[]).length,0);
      const customModelWads = Object.keys(customModelRecords).filter(w => (customModelRecords[w].instances || []).length);
      const levelModelRecords = (getProject().levelModels || []).filter(r => r && typeof r.bundle === 'string' && (r.targetLcm || String(r.standaloneId || '').trim()));
      for (const r of levelModelRecords) if (r.targetLcm && !/\.LCM$/i.test(r.targetLcm)) throw 'invalid level-model destination: ' + r.targetLcm + ' (choose an LCM chunk)';
      // STRAT objects remain available as a workaround; native-static now
      // writes LCM draw parts and registers their bounds in the target spatial cells.
      const nativeLevelModelRecords = levelModelRecords.filter(r => r.buildMode === 'native-static');
      const objectLevelModelRecords = levelModelRecords.filter(r => r.buildMode !== 'native-static');
      const pairedLcs = r => String(r.targetLcm).replace(/\.LCM$/i, '.LCS');
      const standaloneCandidates = levelModelRecords.filter(r => String(r.standaloneId || '').trim());
      if (standaloneCandidates.some(r => r.buildMode !== 'native-static')) throw 'a separate streamed chunk can only be built with Static LCM geometry';
      const standaloneIds = new Set();
      for (const record of standaloneCandidates) {
        const id = String(record.standaloneId).trim();
        if (!/^\d{2}-\d{2}$/.test(id)) throw 'invalid separate chunk ID "' + id + '" (use a two-digit area ID such as 10-98)';
        if (standaloneIds.has(id.toLowerCase())) throw 'only one .inilevel bundle may target separate chunk ' + id + ' in this prototype';
        standaloneIds.add(id.toLowerCase());
        const selectedTarget = String(record.targetLcm || '').trim();
        const volume = selectedTarget
          ? (volOf(selectedTarget) || record.targetVol || '')
          : (record.targetVol || loadedVols().find(v => String(vbase(v)).toLowerCase() === id.slice(0, 2).toLowerCase()) || (id.slice(0, 2) + '.vol'));
        if (!volume || String(vbase(volume)).toLowerCase() !== id.slice(0, 2).toLowerCase()) throw id + ' must use the same two-digit prefix as its destination VOL (' + (volume || 'unknown volume') + '); choose a matching destination volume or update the chunk ID';
        if (!loadedVols().some(v => String(vbase(v)).toLowerCase() === String(vbase(volume)).toLowerCase())) throw 'load the source ' + vbase(volume) + '.vol before building standalone chunk ' + id;
        if (selectedTarget) {
          if (!getWad(selectedTarget)) throw 'load the template LCM ' + selectedTarget + ' from its source VOL first';
          const sourceLcs = pairedLcs(record);
          if (!getWad(sourceLcs)) throw 'load the paired template LCS ' + sourceLcs + ' from the same source VOL first';
        }
        const cleanDonorName = String(record.cleanDonorLcm || '').trim();
        if (cleanDonorName) {
          const donorFile = (Viewer.files || []).find(f => f && f.name.toLowerCase() === cleanDonorName.toLowerCase() && String(f.vol || '').toLowerCase() === String(volume).toLowerCase());
          if (!donorFile) throw 'clean donor ' + cleanDonorName + ' must be loaded from the same destination VOL (' + volume + '); it is used only for scaffolding, not cloned as scenery';
          const donorLcs = cleanDonorName.replace(/\.LCM$/i, '.LCS');
          if (!getWad(donorLcs)) throw 'load the paired clean-donor LCS ' + donorLcs + ' from ' + volume;
        }
        const existingNames = (Viewer.files || []).filter(f => f && !f.projectBuildOutput && !f.projectPreviewTarget).map(f => String(f.name).toLowerCase());
        for (const ext of ['.LCS', '.LCM']) if (existingNames.includes((id + ext).toLowerCase())) throw 'cannot create ' + id + ': ' + id + ext + ' already exists in ' + volume;
      }
      const standaloneRecords = standaloneCandidates;
      const regularNativeLevelModelRecords = nativeLevelModelRecords.filter(r => !String(r.standaloneId || '').trim());
      const levelModelWads = [...new Set(objectLevelModelRecords.map(pairedLcs))];
      const nativeLevelModelWads = [...new Set(regularNativeLevelModelRecords.map(r => String(r.targetLcm)))];
      const requiredTargetFingerprints = [...new Set([...Object.keys(wads), ...Object.keys(sc), ...Object.keys(tx), ...Object.keys(tn), ...Object.keys(sv), ...Object.keys(lm), ...customModelWads, ...levelModelWads, ...nativeLevelModelWads])];
      const missingLevelLcs = levelModelWads.filter(w => !getWad(w));
      if (missingLevelLcs.length) throw 'load the paired LCS file(s) for the selected object-mode level chunk(s): ' + missingLevelLcs.join(', ');
      const nativeStartLcsWads = [...new Set(regularNativeLevelModelRecords.filter(r => r.placementMode !== 'world').map(pairedLcs))];
      const missingNativeStartLcs = nativeStartLcsWads.filter(w => !getWad(w));
      if (missingNativeStartLcs.length) throw 'load the paired LCS file(s) to place native static geometry near NinjaStartPoint: ' + missingNativeStartLcs.join(', ') + ' (or select Preserve bundle world coordinates)';
      const missingNativeLcms = nativeLevelModelWads.filter(w => !getWad(w));
      if (missingNativeLcms.length) throw 'load the source VOL containing these native LCM target(s): ' + missingNativeLcms.join(', ');
      const pcConfig = {...{enabled:false,profile:'twikki',replaceMain:true,replaceEyeball:true,hideHead:true,customFillAllSkinSlots:true,customFillAllSkinSlotsExplicit:false}, ...(getProject().playerCharacter || {})};
      if (pcConfig.customFillAllSkinSlotsExplicit !== true) pcConfig.customFillAllSkinSlots = true;
      if (pcConfig.enabled && pcConfig.profile === 'custom') {
        if (!pcConfig.replaceMain && !pcConfig.replaceEyeball) throw 'Select the main Ninja body, the eyeball-riding variants, or both for the custom .inichar replacement.';
        if (!pcConfig.customRiggedCharacter || !pcConfig.customRiggedCharacter.bundle) throw 'Custom character profile is selected but no validated .inichar asset is stored in this project.';
      }
      let pcDiscovery = {wads:[],found:new Map(),scanWarnings:[],volumes:loadedVols(),missingVolumes:[]};
      if (pcConfig.enabled) {
        if (!playableCharacter || typeof playableCharacter.discoverTargets !== 'function' || typeof playableCharacter.patchWad !== 'function') throw 'playable-character build support is not installed in this editor build';
        if (pcConfig.profile === 'twikki' && (pcConfig.replaceMain || pcConfig.replaceEyeball) && !getWad('30-00.LCS')) throw 'load 30.vol (or extract 30.vol from 30.zip) containing 30-00.LCS for the Twikki retarget profile';
        if (pcConfig.replaceMain && !getWad('9-95.LCS')) throw 'load 09.vol containing 9-95.LCS before building the main playable-character replacement';
        if (pcConfig.replaceEyeball) {
          const missingEyeball = ['10-99.LCS','70-99.LCS'].filter(w => !getWad(w));
          if (missingEyeball.length) throw 'load the volumes containing both eyeball character variants (' + missingEyeball.join(', ') + '), or turn off the eyeball-variant option';
        }
        pcDiscovery = playableCharacter.discoverTargets(pcConfig);
        pcConfig.discoveredWads = [...new Set((pcDiscovery.wads || []).filter(w => typeof w === 'string' && w.trim()))];
        getProject().playerCharacter = { ...(getProject().playerCharacter || {}), discoveredWads: pcConfig.discoveredWads };
      } else if (getProject().playerCharacter) {
        getProject().playerCharacter.discoveredWads = [];
      }
      // Capture the actual dynamic character scan targets (including optional
      // head-visibility patch WADs) before fingerprint validation and patching.
      captureProjectFingerprints(wads, sc, tx, tn, sv, lm);
      const allRequiredTargets = [...new Set([...requiredTargetFingerprints, ...(pcConfig.enabled ? pcConfig.discoveredWads || [] : []), ...levelModelRecords.flatMap(record => {
        const donor = String(record && record.cleanDonorLcm || '').trim();
        return donor ? [donor, donor.replace(/\.LCM$/i, '.LCS')] : [];
      })])];
      await verifyProjectDependencies(allRequiredTargets);
      const standaloneTargetWads = new Set(standaloneRecords.map(record => String(record.standaloneId || '').trim().toLowerCase() + '.lcs'));
      const names = [...new Set([...Object.keys(wads), ...Object.keys(sc), ...Object.keys(tx), ...Object.keys(tn), ...Object.keys(sv), ...Object.keys(lm), ...customModelWads, ...levelModelWads, ...nativeLevelModelWads, ...(pcConfig.enabled ? pcDiscovery.wads : [])])].filter(w => getWad(w) && !standaloneTargetWads.has(String(w).toLowerCase()));
      const pend = [...new Set([...pending(wads), ...Object.keys(sc).filter(w => !getWad(w)).map(w => sc[w].vol || w.split('-')[0] + '.vol'), ...customModelWads.filter(w => !getWad(w)).map(w => w.split('-')[0] + '.vol'), ...levelModelWads.filter(w => !getWad(w)).map(w => volOf(w) || w.split('-')[0] + '.vol'), ...nativeLevelModelWads.filter(w => !getWad(w)).map(w => volOf(w) || w.split('-')[0] + '.vol')])];
      if (!names.length && !standaloneRecords.length) {
        const importedLevelBundles = (getProject().levelModels || []).filter(r => r && typeof r.bundle === 'string').length;
        throw 'the project has no loaded game-data edits for ' + loadedVols().join(', ') + (importedLevelBundles ? '. It contains ' + importedLevelBundles + ' .inilevel bundle(s); select either the confirmed STRAT-object route or native static-LCM route in the Level Models panel and load the required source files.' : '') + (customAssets || customInstances ? ' It also contains ' + customAssets + ' imported custom model asset(s) and ' + customInstances + ' placed custom model instance(s).' : '') + (pend.length ? ' (it has edits for ' + pend.join(', ') + ': load that volume and build again)' : '');
      }
      const byVol = {}, standaloneByVol = {};
      for (const w of names) (byVol[volOf(w)] = byVol[volOf(w)] || []).push(w);
      for (const record of standaloneRecords) {
        const id = String(record.standaloneId || '').trim();
        const desired = record.targetLcm ? (volOf(record.targetLcm) || record.targetVol) : (record.targetVol || (id.slice(0, 2) + '.vol'));
        const volume = loadedVols().find(v => String(vbase(v)).toLowerCase() === String(vbase(desired)).toLowerCase()) || desired;
        (standaloneByVol[volume] = standaloneByVol[volume] || []).push(record);
      }
      const buildVolumes = [...new Set([...Object.keys(byVol), ...Object.keys(standaloneByVol)])];
      const srcWad = n => getWad(n), healed = [], outs = [], texRep = [], tintRep = [], surfaceRep = [], lcmMaterialRep = [], customModelReports = [], nativeLevelReports = [], standaloneReports = [], playableCharacterReports = [], playableCharacterWarnings = [...(pcDiscovery.scanWarnings || [])];
      let i = 0;
      for (const V of buildVolumes) {
        const rep = {}, additions = {}, avlAdditions = {}, plans = {};
        for (const w of (byVol[V] || [])) {
          $('ed_sum').textContent = 'patching ' + w + ' (' + ++i + '/' + names.length + ')...';
          await new Promise(r => setTimeout(r));
          const f = Viewer.files.find(x => x.name === w);
          const hdr = new Uint8Array(f.buf, f.off, new DataView(f.buf, f.off).getUint32(4, true) + 16).slice();
          const g = getWad(w);
          const baseA=g.A,baseB=g.B;
          let A = g.A, B = g.B, tplan = null;
          // Legacy direct-LCM writer retained for compatibility with old projects.
          // New builds schedule .inilevel objects against the paired .LCS instead.
          if (/\.LCM$/i.test(w)) {
            if(sv[w])throw w+': LCS surface-opacity operations cannot target an LCM; use the per-part LCM material controls instead';
            const assigned = regularNativeLevelModelRecords.filter(r => r.targetLcm.toLowerCase() === w.toLowerCase());
            // Existing LCMs may be texture-replacement targets in their own
            // right. Only require a native-static .inilevel bundle when this
            // LCM was queued for a native geometry append; texture-only edits
            // must not be routed through that unrelated level-model guard.
            if (!assigned.length && !tx[w] && !lm[w]) throw w + ': an LCM was queued without a native-static .inilevel bundle, texture replacement or material-state override';
            let currentA = A, currentB = B;
            const bundleReports = [];
            for (const record of assigned) {
              let data;
              try { data = parseIninjaLevelBundle(base64ToBytes(record.bundle)); }
              catch (e) { throw w + ': could not reopen ' + (record.sourceName || record.name || 'the stored .inilevel') + ': ' + (e && e.message || e); }
              let placementDescription = 'preserve bundle world coordinates';
              if (record.placementMode !== 'world') {
                const lcs = getWad(pairedLcs(record));
                const placed = placementNearNinjaStart(data, lcs.A, lcs.B, w);
                data = placed.data;
                placementDescription = 'bundle centre translated to NinjaStartPoint +8 local-forward/+2Y; delta [' + placed.delta.map(v => Number(v.toFixed(3))).join(', ') + ']';
              }
              const writerOptions = {forceSingleSided: !!record.nativeSingleSided, untextured: !!record.nativeUntextured, useTemplateTexture: !!record.nativeTemplateTexture, clearTemplateFlag200: !!record.nativeClearTemplateFlag200, clearTemplateFlag20: !!record.nativeClearTemplateFlag20, referenceStaticTemplate: !!record.nativeReferenceStaticTemplate};
              const built = appendInilevelRender(currentA, currentB, w, data, EC, writerOptions);
              currentA = built.A; currentB = built.B;
              const partBoundsSummary = (built.reports || []).map(r => (r.name || 'part') + ' radius ' + Number(r.templateBoundRadius).toFixed(3) + '→' + Number(r.boundRadius).toFixed(3)).join(', ');
              const visibility = built.visibilityRegistration || {};
              const visibilitySummary = (visibility.addedDescriptors || 0) + ' visibility descriptor(s) assigned to spatial cells ' + (visibility.assignments || []).map(a => (a.name || 'part') + ': [' + (a.cells || []).join(', ') + ']').join('; ') + '; ' + (visibility.orphanDescriptors ?? 'unknown') + ' orphan descriptor(s)';
              bundleReports.push((record.name || data.manifest.name || record.sourceName || 'level bundle') + ' (' + placementDescription + (writerOptions.forceSingleSided ? '; single-sided diagnostic' : '') + (writerOptions.untextured ? '; vertex-colour-only diagnostic' : '') + (writerOptions.useTemplateTexture ? '; retail-template-texture control' : '') + (writerOptions.clearTemplateFlag200 ? '; cleared template part flag 0x200 only' : '') + (writerOptions.clearTemplateFlag20 ? '; cleared template part flag 0x20 only' : '') + (writerOptions.referenceStaticTemplate ? '; plain Heart Room Wall static-template diagnostic' : '') + (built.added.singleLayerMaterialStage1Reset ? '; stage 1 COLOROP disabled for single-layer custom textures' : '') + '): ' + built.added.parts + ' native render part(s), ' + built.added.triangles + ' native render triangles (' + built.added.sourceTriangles + ' source' + (built.added.doubleSidedParts ? ', ' + built.added.doubleSidedParts + ' two-sided part(s) expanded for back-face visibility' : '') + '), ' + built.added.textures + ' texture(s), ' + built.resourceDirectory.tex + ' texture and ' + built.resourceDirectory.mesh + ' vertex-buffer directory entries; ' + visibilitySummary + '; ' + built.added.collisionPreserved + ' existing collision triangles/tags/auxiliary flags retained, ' + built.added.collisionSourceTriangles + ' imported source collision faces placed into ' + built.added.collisionTriangles + ' final KD query regions (' + built.added.collisionDuplicatePlacements + ' additional whole-face copies) in a ' + (built.readback.collisionKdNodes || 'existing') + '-node KD tree; linked into opaque draw queue; per-part bounds: ' + partBoundsSummary + (built.placementWarning ? '. PLACEMENT WARNING: ' + built.placementWarning : '') + (built.collisionStructureWarning ? '. COLLISION WARNING: ' + built.collisionStructureWarning : ''));
            }
            if (tx[w]) {
              const textureResult = applyTextureOps(currentA, currentB, tx[w].ops);
              currentA = textureResult.A; currentB = textureResult.B;
              texRep.push(w + ': ' + textureResult.report.join('; '));
            }
            if (lm[w]) {
              const materialResult = applyLcmMaterialOps(currentA, currentB, lm[w].ops, w);
              currentA = materialResult.A; currentB = materialResult.B;
              lcmMaterialRep.push(w + ': ' + materialResult.report.join('; '));
            }
            rep[w] = EC.packWad(hdr, currentA, currentB);
            if (bundleReports.length) nativeLevelReports.push(w + ': ' + bundleReports.join(' | '));
            continue;
          }
          // Keep the untouched level's import set so resource-directory repair
          // appends only assets this build introduces. Some original PC levels
          // intentionally omit alternate model resources from the D3D directory.
          const baseResourceFixups = B;
          const bl = new Map(sc[w] ? Object.entries(sc[w].blocks).map(([k,v]) => [+k,v]) : []);
          if (tn[w]) tplan = planTints(A, B, tn[w].inst, bl); // adds the tint prologue to the code block texts
          const sp = sndPlan(w);
          const scriptSoundRecords = Object.entries(sc[w] && sc[w].sounds || {}).map(([sourceOff, edit]) => ({ sourceOff: Number(sourceOff), customId: String(edit && edit.customId || ''), kind: edit && edit.kind || '' })).filter(edit => edit.customId);
          const cloneMods = Object.entries(wads[w] && wads[w].mods || {}).filter(([, edit]) => edit && edit.classClone);
          const cloneSoundAllocations = cloneMods.flatMap(([, edit]) => Object.values(edit.classClone.soundOverrides || {}).filter(sound => sound && sound.customId).map(sound => ({ sourceOff: 0, customId: String(sound.customId), kind: sound.kind || '' })));
          const allocationSoundRecords = [...scriptSoundRecords, ...cloneSoundAllocations];
          const needsLcsPatch = !!wads[w] || allocationSoundRecords.length > 0;
          const patchOps = needsLcsPatch ? { ...(wads[w] || {}), scriptSounds: allocationSoundRecords } : null;
          // Allocate imported sound banks/handles in the LCS graph first, then
          // resolve the cloned class code blocks, merge their parameter edits
          // and custom sound links with ordinary script edits, and relink once.
          let r0 = needsLcsPatch ? EC.patchLcs(A, B, patchOps, w, srcWad, {snd:sp, audioAssets:getProject().audioAssets || {}, musicAssets:wads[w] && wads[w].music || {}, soundAssets:wads[w] && wads[w].sounds || {}}) : {A,B};
          const cloneSoundRecords = applyClassCloneParameterEdits(r0.A, r0.B, cloneMods, r0.classCloneMaps || {}, w, bl);
          const linkedSoundRecords = [...scriptSoundRecords, ...cloneSoundRecords];
          if (linkedSoundRecords.length) linkScriptSoundImports(r0.A, r0.B, linkedSoundRecords, r0.scriptSoundHandles, w, bl);
          if (bl.size) {
            const x = IA.relink(r0.A, r0.B, bl);
            const v = IA.verify(IA.wadCtx(r0.A, r0.B), x.A, x.B, x.info.relocs, new Set(bl.keys()));
            if (v.bad.length) throw w + ': code edit verification failed: ' + v.bad.slice(0,3).join('; ');
            r0 = { A: x.A, B: x.B };
          }
          if (tplan) { const t = applyTintData(r0.A, r0.B, tplan); r0 = { A: t.A, B: t.B }; tintRep.push(w + ': ' + t.report); }
          const customRec = customModelRecords[w];
          const beforeCustomA=r0.A,beforeCustomB=r0.B;
          let buildCustomRec = customRec ? {assets:[...(customRec.assets||[])],instances:[...(customRec.instances||[])]} : {assets:[],instances:[]};
          const assignedLevelModels = objectLevelModelRecords.filter(record => pairedLcs(record).toLowerCase() === w.toLowerCase());
          const levelObjectDetails = [];
          for (let li=0;li<assignedLevelModels.length;li++) {
            const record=assignedLevelModels[li];
            let data;
            try { data=parseIninjaLevelBundle(base64ToBytes(record.bundle)); }
            catch(e) { throw w+': could not reopen '+(record.sourceName||record.name||'the stored .inilevel')+': '+(e&&e.message||e); }
            const adapted=makeInilevelStratAsset(data,record);
            const placementMode=record.placementMode==='world'?'world':'start';
            let position;
            if (placementMode==='world') position=adapted.anchor.slice();
            else {
              const start=parseLcsInstances(A,B).find(entity=>entity.n==='NinjaStartPoint');
              if(!start||!Array.isArray(start.p)||!start.p.every(Number.isFinite)) throw w+': cannot place '+(record.name||'the level model')+' near spawn because this LCS has no readable NinjaStartPoint; choose Preserve bundle world coordinates instead';
              // Place the model a few units along the spawn's local -Z axis.
              // Retail STRAT movement uses local-Z-negative movement; use the
              // actual NinjaStartPoint quaternion rather than assuming world +Z
              // is in front of the player (10-00 has a different heading).
              const q=Array.isArray(start.q)&&start.q.length===4?start.q:[0,0,0,1];
              const qn=Math.hypot(...q)||1, [qx,qy,qz,qw]=q.map(v=>v/qn);
              const forward=[-2*(qx*qz+qw*qy),2*(qw*qx-qy*qz),-1+2*(qx*qx+qy*qy)];
              const fn=Math.hypot(...forward)||1;
              position=[start.p[0]+forward[0]/fn*4,start.p[1]+2+forward[1]/fn*4,start.p[2]+forward[2]/fn*4];
            }
            buildCustomRec.assets.push(adapted.asset);
            buildCustomRec.instances.push({id:'inilevel_instance_'+String(record.id||li),assetId:adapted.asset.id,name:record.name||data.manifest.name||'Imported level model',position,rotation:[0,0,0],scale:[1,1,1],collisionType:adapted.asset.collisionType});
            levelObjectDetails.push((record.name||data.manifest.name||record.sourceName||'level model')+' → '+placementMode+' placement at ['+position.map(v=>Number(v.toFixed(2))).join(', ')+'], '+adapted.vertexCount+' vertices, '+Math.floor(adapted.indexCount/3)+' render triangles'+(adapted.twoSided?' (two-sided)':'')+', '+adapted.collisionTriangles+' private CollMesh collision triangles');
          }
          let afterCustomA=r0.A,afterCustomB=r0.B,hasCustomBuild=false;
          if (buildCustomRec.instances && buildCustomRec.instances.length) {
            // Both ordinary .inimodel placements and .inilevel geometry use the
            // same complete native LCS STRAT render graph. Level collision is
            // emitted as the object's private CollMesh, not merged into LCM KD.
            const cm = EC.patchCustomModels(r0.A, r0.B, w, buildCustomRec, null, []);
            r0 = {A:cm.A, B:cm.B};afterCustomA=cm.A;afterCustomB=cm.B;hasCustomBuild=true;
            if (customRec && customRec.instances && customRec.instances.length) customModelReports.push(w + ': ' + customRec.instances.length + ' regular custom model placement(s)');
            if (assignedLevelModels.length) nativeLevelReports.push(w+': '+levelObjectDetails.join(' | ')+'; registered as native STRAT object(s), not static LCM draw parts');
            customModelReports.push(w + ': ' + cm.added.models + ' native model(s), ' + cm.added.instances + ' STRAT instance(s), ' + cm.added.textures + ' texture(s)' + (cm.templateSource ? ' using STRAT template from ' + cm.templateSource : '') + (cm.templateName ? ', render template ' + cm.templateName : '') + (cm.added.collisions ? ', ' + cm.added.collisions + ' private CollMesh collision(s)' + (cm.collisionTemplateSource ? ' using CollMesh from ' + cm.collisionTemplateSource : '') : ''));
          }
          if (tx[w]) { const t = applyTextureOps(r0.A, r0.B, tx[w].ops); r0 = {A:t.A, B:t.B}; texRep.push(w + ': ' + t.report.join('; ')); }
          if (pcConfig.enabled && pcDiscovery.found.has(w)) {
            const pcResult = playableCharacter.patchWad({wadName:w,A:r0.A,B:r0.B,config:pcConfig});
            r0 = {A:pcResult.A,B:pcResult.B};
            if (pcResult.actions?.length) playableCharacterReports.push(w + ': ' + pcResult.actions.map(a => a.kind ? a.kind + (a.className ? ' (' + a.className + ')' : '') : a.kind === 'main-player' || a.kind === 'eyeball-player' ? a.kind : JSON.stringify(a)).join(', '));
            if (pcResult.warnings?.length) playableCharacterWarnings.push(...pcResult.warnings);
          }
          const r = EC.healResDir(r0.A, r0.B, baseResourceFixups);
          if(hasCustomBuild)recordCollisionDiagnostics(w,V,baseA,baseB,beforeCustomA,beforeCustomB,afterCustomA,afterCustomB,r.A,r.B,buildCustomRec);
          if (r.added.tex || r.added.mesh || (r.removed && (r.removed.tex || r.removed.mesh || r.removed.invalidVertexResources))) healed.push(w + ' (+' + r.added.tex + ' tex, +' + r.added.mesh + ' mesh' + (r.removed && (r.removed.tex || r.removed.mesh || r.removed.invalidVertexResources) ? ', removed ' + r.removed.tex + ' stale tex, ' + r.removed.mesh + ' stale mesh and ' + r.removed.invalidVertexResources + ' malformed vertex resource(s)' : '') + ')');
          let finalA=r.A,finalB=r.B;
          if(sv[w]){if(!/\.LCS$/i.test(w))throw w+': per-surface overrides are currently supported only for direct LCS model-part uses';const sr=applySurfaceOps(finalA,finalB,sv[w].ops,w);finalA=sr.A;finalB=sr.B;surfaceRep.push(w+': '+sr.report.join('; '));}
          if (sp && sp.adds.length) {
            const dh = new DataView(hdr.buffer, hdr.byteOffset);
            dh.setUint32(0x78, sp.h78, true); dh.setUint32(0x7c, sp.h7c, true);
            plans[w] = sp;
          }
          rep[w] = EC.packWad(hdr, finalA, finalB);
        }
        // Standalone chunks have two modes:
        // - selected template: clone that retail LCS/LCM/PCA pair as-is;
        // - blank template: select a compatible donor automatically, copy its
        //   LCS/PCA loader scaffolding, but clear its static LCM render/collision
        //   before appending the imported custom level.
        for (const record of (standaloneByVol[V] || [])) {
          const id = String(record.standaloneId).trim(), newLcmName = id + '.LCM', newLcsName = id + '.LCS';
          const selectedTemplate = String(record.targetLcm || '').trim();
          const avl = await avlLoad(V);
          if (!avl || !Array.isArray(avl.list)) throw 'load the paired ' + vbase(V) + '.avl before building standalone chunk ' + id;
          const newPcaName = id + '.PCA';
          if (avl.list.some(x => x.name.toLowerCase() === newPcaName.toLowerCase())) throw 'cannot create ' + newPcaName + ': that audio entry already exists in ' + avl.name;
          const resolvePair = name => {
            const lcmName = String(name), lcsName = lcmName.replace(/\.LCM$/i, '.LCS');
            const lcm = getWad(lcmName), lcs = getWad(lcsName);
            const lcmFile = (Viewer.files || []).find(f => f && f.name.toLowerCase() === lcmName.toLowerCase() && String(f.vol || '').toLowerCase() === String(V).toLowerCase());
            const lcsFile = (Viewer.files || []).find(f => f && f.name.toLowerCase() === lcsName.toLowerCase() && String(f.vol || '').toLowerCase() === String(V).toLowerCase());
            return lcm && lcs && lcmFile && lcsFile ? {lcmName, lcsName, lcm, lcs, lcmFile, lcsFile} : null;
          };
          let donor = null, emptySeed = null;
          const requestedCleanDonor = String(record.cleanDonorLcm || '').trim();
          if (selectedTemplate) {
            donor = resolvePair(selectedTemplate);
            if (!donor) throw id + ': could not resolve the selected template LCS/LCM pair inside ' + V;
          } else {
            const autoExcludedDonorNames = String(V).toLowerCase() === '40.vol' ? new Set(['40-66.lcm', '40-78.lcm']) : new Set();
            const candidateFiles = requestedCleanDonor
              ? (Viewer.files || []).filter(f => f && f.name.toLowerCase() === requestedCleanDonor.toLowerCase() && String(f.vol || '').toLowerCase() === String(V).toLowerCase())
              : (Viewer.files || []).filter(f => f && /\.LCM$/i.test(f.name || '') && String(f.vol || '').toLowerCase() === String(V).toLowerCase() && !autoExcludedDonorNames.has(f.name.toLowerCase()));
            const candidates = candidateFiles
              .map(f => resolvePair(f.name))
              .filter(Boolean)
              .map(pair => {
                let parsed = null; try { parsed = parseLcm(pair.lcm.A, pair.lcm.B); } catch (_) {}
                const title = String(wadName(pair.lcmFile.buf, pair.lcmFile) || '').replace(/\0/g, '').trim();
                let entities = [], entityError = '';
                try { entities = parseLcsInstances(pair.lcs.A, pair.lcs.B); } catch (error) { entityError = error && error.message || String(error); }
                const bossClasses = [...new Set(entities.filter(entity => entity && /boss/i.test(entity.n || '')).map(entity => entity.n))];
                const specialTitle = /\b(boss|hub)\b/i.test(title);
                const risk = (specialTitle ? 1000 : 0) + bossClasses.length * 100 + (entityError ? 10000 : 0);
                const rootInfo = inspectSpatialCellRoot(pair.lcm.A, pair.lcm.B, pair.lcmName);
                let drawQueueInfo = null, drawQueueError = '';
                try { drawQueueInfo = findLevelDrawQueues(pair.lcm.A, pair.lcm.B, pair.lcmName); } catch (error) { drawQueueError = error && error.message || String(error); }
                return {...pair, parsed, donorTitle:title, donorEntities:entities, donorRisk:risk, donorSpecialReasons:[...(specialTitle?['special title']:[]), ...(bossClasses.length?['boss classes: '+bossClasses.join(', ')]:[]), ...(entityError?['unreadable LCS: '+entityError]:[])], rootInfo, drawQueueInfo, drawQueueError};
              })
              .filter(pair => pair.parsed && pair.parsed.parts > 0)
              // Retain deterministic volume-specific base/donor preferences.
              // The selected donor's own paired LCS is also the only optional sky source.
              .sort((a, b) => {
                const preferred = preferredCleanDonorLcm(V) || '';
                const ap = a.lcmName.toLowerCase() === preferred.toLowerCase() ? 0 : 1;
                const bp = b.lcmName.toLowerCase() === preferred.toLowerCase() ? 0 : 1;
                return ap - bp || a.donorRisk - b.donorRisk || a.parsed.parts - b.parsed.parts || a.lcmName.localeCompare(b.lcmName);
              });
            const failures = [];
            if (requestedCleanDonor && !candidates.length) throw id + ': selected clean donor ' + requestedCleanDonor + ' is not a readable LCS/LCM pair inside ' + V;
            const viable = candidates.filter(candidate => candidate.rootInfo && candidate.rootInfo.ok && candidate.drawQueueInfo && !candidate.donorSpecialReasons.some(reason => reason.startsWith('unreadable LCS:')));
            const safeViable = viable.filter(candidate => candidate.donorRisk === 0);
            const preferredDonorName = preferredCleanDonorLcm(V) || '';
            const requirePreferredDonor = !!preferredDonorName;
            const preferredDonor = preferredDonorName ? viable.find(candidate => candidate.lcmName.toLowerCase() === preferredDonorName.toLowerCase()) : null;
            // Preferred candidates may outrank the generic hub/boss risk heuristic
            // only when their LCM/LCS pair is structurally compatible and their
            // paired PCA entry is available in the loaded AVL.
            const orderedCandidates = requestedCleanDonor
              ? viable
              : [...(preferredDonor ? [preferredDonor] : []), ...safeViable.filter(candidate => candidate !== preferredDonor)];
            if (!requestedCleanDonor && !orderedCandidates.length && viable.length) failures.push('all spatially compatible donors appear to be unverified boss/hub streams; choose a Clean donor LCM explicitly to override the safety filter');
            for (const candidate of orderedCandidates) {
              const sourceId = candidate.lcsName.replace(/\.LCS$/i, ''), sourcePcaName = sourceId + '.PCA';
              const pcaEntry = avl.list.find(x => x.name.toLowerCase() === sourcePcaName.toLowerCase());
              if (!pcaEntry) {
                failures.push(candidate.lcmName + ': no paired ' + sourcePcaName + ' in ' + avl.name);
                if (!requestedCleanDonor && requirePreferredDonor && candidate === preferredDonor) throw id + ': the configured preferred base/donor ' + candidate.lcmName + ' requires its paired ' + sourcePcaName + ' in ' + avl.name + '; refusing to fall back to a different base/donor because the preferred donor has not been validated with this archive. Load its matching retail AVL or explicitly select another donor.';
                continue;
              }
              if (record.placementMode !== 'world') {
                const start = candidate.donorEntities.find(entity => entity && entity.n === 'NinjaStartPoint');
                if (!start || !Array.isArray(start.p) || !start.p.every(Number.isFinite)) { failures.push(candidate.lcmName + ': no readable NinjaStartPoint for spawn-relative placement'); continue; }
              }
              try {
                emptySeed = makeEmptyStandaloneLcm(candidate.lcm.A, candidate.lcm.B, candidate.lcmName, EC);
                donor = candidate;
                break;
              } catch (error) {
                failures.push(candidate.lcmName + ': ' + (error && error.message || error));
                if (!requestedCleanDonor && requirePreferredDonor && candidate === preferredDonor) throw id + ': the configured preferred base/donor ' + candidate.lcmName + ' could not be converted; refusing to fall back to a different base/donor because the preferred donor has not been validated with this archive: ' + (error && error.message || error);
              }
            }
            if (!donor) {
              const rejected = candidates.filter(candidate => !candidate.rootInfo?.ok || !candidate.drawQueueInfo || candidate.donorSpecialReasons.some(reason => reason.startsWith('unreadable LCS:'))).map(candidate => candidate.lcmName + ': ' + (!candidate.rootInfo?.ok ? (candidate.rootInfo?.reason || 'unsupported spatial root') : candidate.drawQueueError || candidate.donorSpecialReasons.join(', ') || 'unreadable donor')).slice(0, 8);
              throw id + ': no compatible automatic donor pair was found in ' + V + (requestedCleanDonor ? ' for selected clean donor ' + requestedCleanDonor : '') + (failures.length || rejected.length ? '. Tried: ' + [...failures, ...rejected].slice(0, 8).join(' | ') : '. Load a normal retail LCS/LCM pair with a matching PCA into the editor first.');
            }
          }
          const sourceId = donor.lcsName.replace(/\.LCS$/i, ''), sourcePcaName = sourceId + '.PCA';
          const pcaEntry = avl.list.find(x => x.name.toLowerCase() === sourcePcaName.toLowerCase());
          if (!pcaEntry) throw 'no ' + sourcePcaName + ' in the paired ' + vbase(V) + '.avl; a complete standalone chunk needs its cloned .PCA audio entry too';
          if (!Number.isInteger(pcaEntry.off) || !Number.isInteger(pcaEntry.size) || pcaEntry.off < 0 || pcaEntry.size <= 0 || pcaEntry.off + pcaEntry.size > avl.buf.byteLength) throw sourcePcaName + ' has an invalid archive range';
          let data;
          try { data = parseIninjaLevelBundle(base64ToBytes(record.bundle)); }
          catch (e) { throw id + ': could not reopen ' + (record.sourceName || record.name || 'the stored .inilevel') + ': ' + (e && e.message || e); }
          let placementDescription = 'preserve bundle world coordinates';
          if (record.placementMode !== 'world') {
            const placed = placementNearNinjaStart(data, donor.lcs.A, donor.lcs.B, donor.lcsName);
            data = placed.data;
            placementDescription = 'bundle centre translated to donor NinjaStartPoint +8 local-forward/+2Y; delta [' + placed.delta.map(v => Number(v.toFixed(3))).join(', ') + ']';
          }
          const writerOptions = {forceSingleSided: !!record.nativeSingleSided, untextured: !!record.nativeUntextured, useTemplateTexture: !!record.nativeTemplateTexture, clearTemplateFlag200: !!record.nativeClearTemplateFlag200, clearTemplateFlag20: !!record.nativeClearTemplateFlag20, referenceStaticTemplate: !!record.nativeReferenceStaticTemplate};
          const seedA = emptySeed ? emptySeed.A : donor.lcm.A, seedB = emptySeed ? emptySeed.B : donor.lcm.B;
          const built = appendInilevelRender(seedA, seedB, donor.lcmName, data, EC, writerOptions);
          const lcmHeaderSize = new DataView(donor.lcmFile.buf, donor.lcmFile.off, donor.lcmFile.size).getUint32(4, true) + 16;
          const lcmHeader = new Uint8Array(donor.lcmFile.buf, donor.lcmFile.off, lcmHeaderSize).slice();
          additions[newLcmName] = EC.packWad(lcmHeader, built.A, built.B);
          let removedDonorInstances = 0, retainedStartPointCount = 0, copiedHubSkyNames = [], copiedHubSkyOverrides = [], hubSkyLcsName = '', hubSkySkipReason = '';
          const donorEntities = parseLcsInstances(donor.lcs.A, donor.lcs.B);
          const startEntities = donorEntities.filter(entity => entity && entity.n === 'NinjaStartPoint');
          retainedStartPointCount = startEntities.length;
          const removeInstances = selectedTemplate ? [] : donorEntities
            .filter(entity => !entity || entity.n !== 'NinjaStartPoint')
            .map(entity => entity && entity.i)
            .filter(Number.isInteger);
          removedDonorInstances = removeInstances.length;
          const cleanOps = selectedTemplate ? {} : {del: removeInstances};
          const hubSkySourceWads = new Map();
          if (!selectedTemplate && record.copyHubSkyEnvironment) {
            // Step 178: the clean base/donor is also the sky donor. This
            // deliberately prevents cross-level sky/model/texture imports,
            // which were unreliable even when descriptor pointers relocated.
            const skyEntity = donorEntities.find(entity => entity && /^CustomSkydome$/i.test(entity.n || '')) || donorEntities.find(entity => entity && /^SkydomeBlank$/i.test(entity.n || ''));
            if (!skyEntity) {
              // A donor with no sky is still a valid clean base. The checkbox
              // means include the paired sky if present, not fail the build.
              hubSkySkipReason = 'paired ' + donor.lcsName + ' contains no CustomSkydome or SkydomeBlank; no sky was included';
            } else {
              hubSkyLcsName = donor.lcsName;
              hubSkySourceWads.set(donor.lcsName.toLowerCase(), donor.lcs);
              const environmentEntries = [{entity: skyEntity, source: {name: donor.lcsName, wad: donor.lcs}}];
              const environmentEntities = environmentEntries.map(row => row.entity);
              const donorReports = EC.classReports(donor.lcs.A, donor.lcs.B);
              const classNames = [...new Set(environmentEntities.map(entity => entity.n))];
              cleanOps.classes = [];
              for (const className of classNames) {
                const sourceEntry = environmentEntries.find(row => row.entity.n === className);
                const sourceName = sourceEntry.source.name;
                const sourceReport = EC.classReports(sourceEntry.source.wad.A, sourceEntry.source.wad.B)[className];
                if (!sourceReport || String(sourceReport.fingerprint || '').startsWith('analysis-error:')) throw id + ': could not verify the ' + className + ' class in ' + sourceName + '; sky environment copy was stopped rather than risking a mismatched script.';
                const donorReport = donorReports[className];
                if (!donorReport) {
                  cleanOps.classes.push({from: {w: sourceName, name: className}, variants: []});
                } else if (donorReport.fingerprint !== sourceReport.fingerprint) {
                  // Preserve the donor's existing class and import this source
                  // implementation under a private alias. The copied instance
                  // is rebound to that alias by patchLcs, including its own
                  // class/script/resource closure.
                  const suffix = sourceName.replace(/\.LCS$/i, '').replace(/[^A-Za-z0-9]/g, '_');
                  const alias = className + '__SkySrc_' + suffix;
                  cleanOps.classes.push({from: {w: sourceName, name: className}, variants: [{name: className, alias}]});
                }
              }
              cleanOps.adds = environmentEntries.map((row, index) => {
                const {entity, source} = row;
                if (!Array.isArray(entity.p) || !entity.p.every(Number.isFinite)) throw id + ': ' + source.name + ' contains a ' + entity.n + ' instance without a readable position.';
                // Step 152's in-game-confirmed 20-00 correction established
                // that a copied CustomSkydome with R1=1 must be normalised to
                // R1=0 for clean standalone chunks. Apply the same narrow rule
                // to any volume: preserve the source model, all descriptor-
                // linked roots/resources and every other register; change only
                // the new copied instance. Retail source WADs are never edited.
                const shadowFlag = entity.n === 'CustomSkydome' && entity.params?.[1]?.v === 1 ? {1: 0} : null;
                if (shadowFlag) copiedHubSkyOverrides.push(entity.n + ' R1 1 -> 0 (shadow model disabled)');
                return {id: 'sky-env-' + index, from: {w: source.name, i: entity.i}, p: entity.p, dy: 0, ...(shadowFlag ? {regs: shadowFlag} : {})};
              });
              copiedHubSkyNames = environmentEntities.map(entity => entity.n);
            }
          }

          // The preview LCS is backed by a clean donor only as an editable
          // scaffold. All user operations are stored under the future chunk
          // name and are merged into the new standalone LCS here; they are
          // never queued as a replacement for a retail WAD entry.
          const projectOps = wads[newLcsName] || {};
          const projectAdds = Array.isArray(projectOps.adds) ? projectOps.adds : [];
          const projectDeletes = Array.isArray(projectOps.del) ? projectOps.del : [];
          const projectClasses = Array.isArray(projectOps.classes) ? projectOps.classes : [];
          const combinedAdds = [...(cleanOps.adds || []), ...projectAdds];
          const combinedDeletes = [...new Set([...(cleanOps.del || []), ...projectDeletes])];
          const combinedClasses = [...(cleanOps.classes || []), ...projectClasses];
          const standaloneOps = {
            ...projectOps,
            mods: projectOps.mods || {},
            del: combinedDeletes,
            adds: combinedAdds,
            classes: combinedClasses
          };
          const standaloneScript = sc[newLcsName];
          const standaloneScriptSoundRecords = Object.entries(standaloneScript && standaloneScript.sounds || {})
            .map(([sourceOff, edit]) => ({sourceOff:Number(sourceOff),customId:String(edit && edit.customId || ''),kind:edit && edit.kind || ''}))
            .filter(edit => edit.customId);
          const standaloneCloneMods = Object.entries(standaloneOps.mods || {}).filter(([, edit]) => edit && edit.classClone);
          const standaloneCloneSoundAllocations = standaloneCloneMods.flatMap(([, edit]) => Object.values(edit.classClone.soundOverrides || {})
            .filter(sound => sound && sound.customId).map(sound => ({sourceOff:0,customId:String(sound.customId),kind:sound.kind || ''})));
          const standaloneSoundRecords = [...standaloneScriptSoundRecords, ...standaloneCloneSoundAllocations];
          standaloneOps.scriptSounds = standaloneSoundRecords;
          const hasUserOps = Object.keys(standaloneOps.mods).length || projectAdds.length || projectDeletes.length
            || projectClasses.length || Object.keys(projectOps.music || {}).length || Object.keys(projectOps.sounds || {}).length
            || standaloneSoundRecords.length || (standaloneScript && Object.keys(standaloneScript.blocks || {}).length)
            || (tx[newLcsName] && tx[newLcsName].ops && tx[newLcsName].ops.length)
            || (tn[newLcsName] && tn[newLcsName].inst && Object.keys(tn[newLcsName].inst).length)
            || (customModelRecords[newLcsName] && ((customModelRecords[newLcsName].assets || []).length || (customModelRecords[newLcsName].instances || []).length));

          if (selectedTemplate && !hasUserOps) {
            // Preserve the original template LCS byte-for-byte when the user
            // has not edited the virtual target.
            additions[newLcsName] = new Uint8Array(donor.lcsFile.buf, donor.lcsFile.off, donor.lcsFile.size).slice();
          } else {
            const resolver = name => {
              const key = String(name).toLowerCase();
              if (hubSkySourceWads.has(key)) return hubSkySourceWads.get(key);
              if (key === String(newLcsName).toLowerCase() || key === String(donor.lcsName).toLowerCase()) return donor.lcs;
              return srcWad(name);
            };
            const standaloneSoundPlan = sndPlan(newLcsName);
            const scriptBlocks = new Map(standaloneScript ? Object.entries(standaloneScript.blocks || {}).map(([key,value]) => [+key,value]) : []);
            const tintPlan = tn[newLcsName] ? planTints(donor.lcs.A, donor.lcs.B, tn[newLcsName].inst, scriptBlocks) : null;
            let patched = EC.patchLcs(
              donor.lcs.A,
              donor.lcs.B,
              standaloneOps,
              newLcsName,
              resolver,
              {snd:standaloneSoundPlan,audioAssets:getProject().audioAssets||{},musicAssets:projectOps.music||{},soundAssets:projectOps.sounds||{}}
            );
            const cloneSoundRecords = applyClassCloneParameterEdits(patched.A, patched.B, standaloneCloneMods, patched.classCloneMaps || {}, newLcsName, scriptBlocks);
            const linkedSoundRecords = [...standaloneScriptSoundRecords, ...cloneSoundRecords];
            if (linkedSoundRecords.length) linkScriptSoundImports(patched.A, patched.B, linkedSoundRecords, patched.scriptSoundHandles, newLcsName, scriptBlocks);
            if (scriptBlocks.size) {
              const relinked = IA.relink(patched.A, patched.B, scriptBlocks);
              const verification = IA.verify(IA.wadCtx(patched.A, patched.B), relinked.A, relinked.B, relinked.info.relocs, new Set(scriptBlocks.keys()));
              if (verification.bad.length) throw id + ': standalone script edit verification failed: ' + verification.bad.slice(0,3).join('; ');
              patched = {A:relinked.A,B:relinked.B};
            }
            if (tintPlan) {
              const tintResult = applyTintData(patched.A, patched.B, tintPlan);
              patched = {A:tintResult.A,B:tintResult.B};
              tintRep.push(newLcsName + ': ' + tintResult.report);
            }
            if (tx[newLcsName] && tx[newLcsName].ops && tx[newLcsName].ops.length) {
              const textureResult = applyTextureOps(patched.A, patched.B, tx[newLcsName].ops);
              patched = {A:textureResult.A,B:textureResult.B};
              texRep.push(newLcsName + ': ' + textureResult.report.join('; '));
            }
            const customRec = customModelRecords[newLcsName];
            if (customRec && ((customRec.assets || []).length || (customRec.instances || []).length)) {
              const customResult = EC.patchCustomModels(patched.A, patched.B, newLcsName, customRec, null, []);
              patched = {A:customResult.A,B:customResult.B};
              customModelReports.push(newLcsName + ': ' + customResult.added.models + ' custom model(s), ' + customResult.added.instances + ' STRAT instance(s)' + (customResult.added.collisions ? ', ' + customResult.added.collisions + ' private CollMesh collision(s)' : ''));
            }
            const expectedEntityCount = donorEntities.filter(entity => entity && !combinedDeletes.includes(entity.i)).length + combinedAdds.length;
            const readbackEntities = parseLcsInstances(patched.A, patched.B);
            if (readbackEntities.length !== expectedEntityCount) {
              throw id + ': standalone LCS verification failed; expected ' + expectedEntityCount + ' entities after donor cleanup and project edits, read back ' + readbackEntities.length;
            }
            if (standaloneSoundPlan && standaloneSoundPlan.adds && standaloneSoundPlan.adds.length) plans[newLcsName] = standaloneSoundPlan;
            const lcsHeaderSize = new DataView(donor.lcsFile.buf, donor.lcsFile.off, donor.lcsFile.size).getUint32(4, true) + 16;
            if (!Number.isInteger(lcsHeaderSize) || lcsHeaderSize < 16 || lcsHeaderSize > donor.lcsFile.size) throw id + ': donor LCS header is invalid';
            const lcsHeader = new Uint8Array(donor.lcsFile.buf, donor.lcsFile.off, lcsHeaderSize).slice();
            if (standaloneSoundPlan && standaloneSoundPlan.adds && standaloneSoundPlan.adds.length) {
              const headerView = new DataView(lcsHeader.buffer, lcsHeader.byteOffset, lcsHeader.byteLength);
              headerView.setUint32(0x78, standaloneSoundPlan.h78, true);
              headerView.setUint32(0x7c, standaloneSoundPlan.h7c, true);
            }
            const healedStandalone = EC.healResDir(patched.A, patched.B, donor.lcs.B);
            additions[newLcsName] = EC.packWad(lcsHeader, healedStandalone.A, healedStandalone.B);
          }
          avlAdditions[newPcaName] = new Uint8Array(avl.buf, pcaEntry.off, pcaEntry.size).slice();
          if (selectedTemplate) {
            standaloneReports.push(id + ': cloned ' + donor.lcsName + '/' + donor.lcmName + ' as ' + newLcsName + '/' + newLcmName + ' plus ' + newPcaName + '; appended ' + built.added.parts + ' render part(s), ' + built.added.triangles + ' render triangle(s), ' + built.added.collisionSourceTriangles + ' source collision face(s) routed into ' + built.added.collisionTriangles + ' final KD region placement(s); ' + placementDescription + '. Template STRATs, scenery and existing collision are copied as-is.');
          } else {
            const preferredForVolume = String(preferredCleanDonorLcm(V) || '').toLowerCase();
            const donorSelectionLabel = requestedCleanDonor ? 'selected clean donor ' : donor.lcmName.toLowerCase() === preferredForVolume ? 'automatic preferred donor ' : 'automatic safe donor ';
            standaloneReports.push(id + ': created clean custom-only LCM from ' + donorSelectionLabel + donor.lcmName + (donor.donorTitle ? ' [' + donor.donorTitle + ']' : '') + ' (donor used only for loader/render scaffolding; neutralised ' + emptySeed.report.neutralisedParts + ' draw parts and cleared ' + emptySeed.report.originalCollisionTriangles + ' donor collision triangles); rebuilt ' + newLcsName + ' from donor ' + donor.lcsName + ' with ' + retainedStartPointCount + ' NinjaStartPoint instance(s) retained (' + removedDonorInstances + ' other donor STRAT instances removed; zero spawn points is allowed and one can be copied in manually; donor class definitions/scripts/resources retained as loader scaffolding)' + (copiedHubSkyNames.length ? '; copied hub sky environment [' + copiedHubSkyNames.join(', ') + '] from ' + hubSkyLcsName + (copiedHubSkyOverrides.length ? '; applied sky setup override(s) [' + copiedHubSkyOverrides.join(', ') + ']' : '') : (hubSkySkipReason ? '; skybox not included (' + hubSkySkipReason + ')' : '')) + '; cloned paired ' + sourcePcaName + ' as ' + newPcaName + '; appended ' + built.added.parts + ' custom render part(s), ' + built.added.triangles + ' render triangle(s), ' + built.added.collisionSourceTriangles + ' source collision face(s) routed into ' + built.added.collisionTriangles + ' final KD region placement(s); ' + placementDescription + '.');
          }
        }
        // Rebuild copied sound PCA blocks, then lay this volume's AVL out again.
        let ap = null, avlOut = '';
        if (Object.keys(plans).length || Object.keys(avlAdditions).length) {
          const pn = n => n.replace(/\.LCS$/i, '.PCA');
          const pcaNames = new Set(Object.keys(plans));
          for (const w in plans) for (const a of plans[w].adds) if (a.w) pcaNames.add(a.w);
          // Copy only the PCA entries needed for this build. Full .avl buffers
          // can then be evicted as we move between source volumes.
          const pcaData = new Map();
          for (const n of pcaNames) {
            const volume = volOf(n);
            const a = await avlLoad(volume), entry = a.list && a.list.find(x => x.name.toLowerCase() === pn(n).toLowerCase());
            if (!entry) throw 'no ' + pn(n) + ' in ' + (a ? a.name : vbase(volume) + '.avl');
            if (!Number.isInteger(entry.off) || !Number.isInteger(entry.size) || entry.off < 0 || entry.size <= 0 || entry.off + entry.size > a.buf.byteLength) throw pn(n) + ' has an invalid archive range';
            const vf0 = Viewer.files.find(x => x.name.toLowerCase() === n.toLowerCase());
            if (!vf0) throw 'level ' + n + ' is not loaded';
            pcaData.set(n, {pca:new Uint8Array(a.buf, entry.off, entry.size).slice(), h78:new DataView(vf0.buf, vf0.off).getUint32(0x78, true)});
          }
          const pcaOf = n => { const data = pcaData.get(n); if (!data) throw 'no cached PCA data for ' + n; return data; };
          const rep2 = {};
          for (const w in plans) rep2[pn(w)] = EC.buildPca(pcaOf(w).pca, plans[w], sw => pcaOf(sw));
          // Reload the target .avl if the LRU evicted it while collecting source PCAs.
          const A = await avlLoad(V);
          ap = Object.keys(avlAdditions).length ? EC.rebuildVolWithAdditions(A.buf, rep2, avlAdditions) : EC.rebuildVol(A.buf, rep2);
          avlOut = A.name.replace(/\.avl$/i, '') + '.patched.avl';
        }
        const vf = Viewer.files.find(x => x.vol === V && !x.projectBuildOutput);
        if(!vf)throw 'could not find the original loaded '+V+' archive for a clean project build';
        const volumeParts = Object.keys(additions).length ? EC.rebuildVolWithAdditions(vf.buf, rep, additions) : EC.rebuildVol(vf.buf, rep);
        const builtWads=Object.fromEntries(Object.entries(additions).filter(([name])=>/\.(?:LCS|LCM)$/i.test(name)));
        outs.push({V, parts:volumeParts, out:V.replace(/\.vol$/i, '') + '.patched.vol', ap, avlOut, A:ap && getAvl(V).name, n:byVol[V] || [], builtWads});
      }
      // Publish derived chunk WADs into the editor's live level list only after
      // every volume has built successfully. The original source VOL/WAD bytes
      // remain untouched and are always used as the base for subsequent builds.
      const registeredChunks=[];
      for(const o of outs)if(Object.keys(o.builtWads||{}).length&&typeof Viewer.registerBuiltWads==='function'){
        const result=Viewer.registerBuiltWads(o.V,o.builtWads);
        registeredChunks.push(...(result.added||[]));
        if(result.conflicts?.length)throw 'built chunk name conflicts with an original loaded WAD in '+o.V+': '+result.conflicts.join(', ');
      }
      // Space downloads so browsers do not drop multiple file downloads.
      let k = 0;
      for (const o of outs) {
        setTimeout(() => dl(o.parts, o.out, 'application/octet-stream'), 600*k++);
        if (o.ap) setTimeout(() => dl(o.ap, o.avlOut, 'application/octet-stream'), 600*k++);
      }
      $('ed_sum').textContent = 'built ' + outs.map(o => o.out + (o.ap ? ' + ' + o.avlOut : '')).join(', ') + ' (' + [...names, ...standaloneRecords.flatMap(r => [String(r.standaloneId).trim() + '.LCS', String(r.standaloneId).trim() + '.LCM'])].join(', ') + '). Back up your originals, then replace each with its patched file (rename it to the original name).' +
        (outs.some(o => o.ap) ? ' Sounds were copied, so a patched .avl was built for ' + outs.filter(o => o.ap).map(o => o.V).join(', ') + ': install it together with its .vol.' : '') +
        (healed.length ? ' Added missing entries to the level resource directory: ' + healed.join(', ') + '.' : '') +
        (texRep.length ? ' Textures: ' + texRep.join(' | ') + '.' : '') +
        (surfaceRep.length ? ' Surface overrides: ' + surfaceRep.join(' | ') + '.' : '') +
        (lcmMaterialRep.length ? ' LCM material overrides: ' + lcmMaterialRep.join(' | ') + '.' : '') +
        (tintRep.length ? ' Colour tints: ' + tintRep.join(' | ') + '.' : '') +
        (customModelReports.length ? ' Custom models: ' + customModelReports.join(' | ') + '.' : '') +
        (nativeLevelReports.length ? ' Native level build: ' + nativeLevelReports.join(' | ') + '.' : '') +
        (playableCharacterReports.length ? ' Playable character: ' + playableCharacterReports.join(' | ') + '.' : '') +
        (pcConfig.enabled && pcConfig.hideHead ? ' Head visibility: scanned ' + (pcDiscovery.volumes || []).join(', ') + ' for supported head-script copies.' : '') +
        (pcConfig.enabled && pcDiscovery.missingVolumes?.length ? ' Coverage note: ' + pcDiscovery.missingVolumes.join(', ') + ' was not loaded, so its LCS files were not scanned for head copies.' : '') +
        (playableCharacterWarnings.length ? ' Playable-character warnings: ' + playableCharacterWarnings.slice(0,12).join(' | ') + (playableCharacterWarnings.length>12?' | …':'') + '.' : '') +
        (standaloneReports.length ? ' Separate streamed chunk prototype: ' + standaloneReports.join(' | ') + ' The original template pair remains unchanged. A StreamNextArea/transition reference to the new ID is still a separate step; this build does not create a portal, world-map entry or prove in-game streaming.' : '') +
        (registeredChunks.length ? ' Added built streamed chunk WAD(s) to the editor level list immediately: ' + registeredChunks.join(', ') + '. The original loaded game files remain the clean build base.' : '') +
        (customAssets && !customInstances ? ' The project also contains ' + customAssets + ' imported custom model asset(s); place an instance in the Models panel to include one in the game build.' : '') +
        (pend.length ? ' Still to build: ' + pend.join(', ') + ' (load it, open the same project, build).' : '');
    } catch (x) {
      $('ed_sum').textContent = 'patch failed: ' + x;
      console.error(x);
    }
  };

  // Staged texture-only diagnostics. Stage 1A imports kind-1 texture
  // resources without runtime registration. Stage 1B additionally appends
  // the new texture to the level resource directory (including its fixups).
  // Both paths deliberately ignore unrelated project edits and never write an AVL.
  const buildTextureDiagnostic = async (registerRuntimeDirectory, stageButton) => {
    const stageName = registerRuntimeDirectory ? 'Stage 1B' : 'Stage 1A';
    const outputSuffix = registerRuntimeDirectory
      ? '.stage1b-texture-registered.vol'
      : '.stage1a-texture-import-only.vol';
    try {
      if (!isVol()) throw 'load the original .vol first';
      const records = getProject().customModels || {};
      const targets = Object.keys(records).filter(w => Array.isArray(records[w] && records[w].assets) && records[w].assets.length);
      const loaded = targets.filter(w => getWad(w));
      const pendingTargets = targets.filter(w => !getWad(w));
      if (!loaded.length) throw targets.length
        ? 'load the target level(s) for the imported custom model assets: ' + pendingTargets.join(', ')
        : 'import a .inimodel asset in the Models panel first';
      const byVol = {};
      for (const w of loaded) {
        const V = volOf(w) || ((w.match(/^(\d+)-/) || [])[1] + '.vol');
        (byVol[V] = byVol[V] || []).push(w);
      }
      const outs = [], reports = [];
      let index = 0;
      for (const V of Object.keys(byVol)) {
        const replacements = {};
        for (const w of byVol[V]) {
          if (stageButton) stageButton.disabled = true;
          $('ed_sum').textContent = stageName + ': importing textures from ' + w + ' (' + (++index) + '/' + loaded.length + ')...';
          await new Promise(r => setTimeout(r));
          const g = getWad(w), f = Viewer.files.find(x => x.name === w);
          if (!g || !f) throw 'target level ' + w + ' is not loaded';
          const headerSize = new DataView(f.buf, f.off).getUint32(4, true) + 16;
          const header = new Uint8Array(f.buf, f.off, headerSize).slice();
          const imported = EC.patchCustomTextures(g.A, g.B, w, records[w]);
          if (imported.added.textures < 1) throw w + ': no supported embedded textures were found in the imported .inimodel assets';
          const final = registerRuntimeDirectory
            ? EC.healResDir(imported.A, imported.B, g.B)
            : imported;
          replacements[w] = EC.packWad(header, final.A, final.B);
          reports.push(w + ': ' + imported.added.textures + ' texture resource(s), ' + imported.added.bytes + ' TGA bytes' +
            (registerRuntimeDirectory
              ? '; runtime directory +' + final.added.tex + ' texture(s), +' + final.added.mesh + ' mesh(es), relocation fixups retained'
              : '; runtime directory unchanged') +
            '; no mesh/model/STRAT data');
        }
        const volumeFile = Viewer.files.find(x => x.vol === V);
        if (!volumeFile) throw 'source volume ' + V + ' is not loaded';
        outs.push({V, parts: EC.rebuildVol(volumeFile.buf, replacements), name: V.replace(/\.vol$/i, outputSuffix)});
      }
      let n = 0;
      for (const out of outs) setTimeout(() => dl(out.parts, out.name, 'application/octet-stream'), 600 * n++);
      $('ed_sum').textContent = 'built ' + outs.map(x => x.name).join(', ') + '. ' + stageName +
        (registerRuntimeDirectory
          ? ' contains imported custom TGA texture resources and registers them in the native runtime texture directory, with the new directory-entry relocations preserved.'
          : ' contains imported custom TGA texture resources only; existing runtime resource directories were not modified.') +
        ' No mesh, model descriptor, render part, STRAT class/instance, collision or AVL data was added; unrelated project edits were not included.' +
        (reports.length ? ' Imported: ' + reports.join(' | ') + '.' : '') +
        (pendingTargets.length ? ' Still to build: ' + pendingTargets.join(', ') + ' (load those levels and run the same stage again).' : '');
    } catch (x) {
      $('ed_sum').textContent = stageName + ' build failed: ' + (x && x.message || x);
      console.error(x);
    } finally {
      if (stageButton) stageButton.disabled = false;
    }
  };

  const stage1Button = $('ed_patch_textures');
  if (stage1Button) stage1Button.onclick = () => buildTextureDiagnostic(false, stage1Button);
  const stage1bButton = $('ed_patch_textures_registered');
  if (stage1bButton) stage1bButton.onclick = () => buildTextureDiagnostic(true, stage1bButton);

  // Stage 2 adds one custom mesh + complete native render graph, registers
  // texture/mesh resources and redirects SavePointTop's existing visual model
  // table. It deliberately creates no STRAT class or instance and never
  // touches collision references or the paired AVL.
  const buildStage2VisualDiagnostic = async stageButton => {
    const stageName = 'Stage 2';
    try {
      if (!isVol()) throw 'load the genuine original 10.vol first';
      const wadName = '10-00.LCS', record = (getProject().customModels || {})[wadName];
      if (!record || !Array.isArray(record.assets) || !record.assets.length)
        throw 'import the Suzanne .inimodel asset for 10-00.LCS in the Models panel first';
      if (record.assets.length !== 1) throw 'Stage 2 currently supports exactly one imported custom-model asset';
      if (stageButton) stageButton.disabled = true;
      $('ed_sum').textContent = stageName + ': building the custom render graph and redirecting SavePointTop...';
      await new Promise(r => setTimeout(r));
      const g = getWad(wadName), f = Viewer.files.find(x => x.name === wadName);
      if (!g || !f) throw 'load 10-00.LCS from the original 10.vol first';
      const headerSize = new DataView(f.buf, f.off).getUint32(4, true) + 16;
      const header = new Uint8Array(f.buf, f.off, headerSize).slice();
      const graph = EC.patchCustomModelVisual(g.A, g.B, wadName, record);
      const registered = EC.healResDir(graph.A, graph.B, g.B);
      if (registered.added.tex !== 1 || registered.added.mesh !== 1)
        throw wadName + ': Stage 2 expected to register exactly one texture and one mesh; got ' + JSON.stringify(registered.added);
      const replacement = EC.packWad(header, registered.A, registered.B);
      const V = volOf(wadName) || '10.vol';
      const volumeFile = Viewer.files.find(x => x.vol === V);
      if (!volumeFile) throw 'source volume ' + V + ' is not loaded';
      const outName = V.replace(/\.vol$/i, '.stage2-savepointtop.vol');
      const outParts = EC.rebuildVol(volumeFile.buf, {[wadName]: replacement});
      dl(outParts, outName, 'application/octet-stream');
      $('ed_sum').textContent = outName + ' built from the loaded volume. Stage 2 added one custom texture, mesh and complete native render graph, then redirected only SavePointTop\'s existing ordinary Strat_SetModel reference to INI_SUZANNE. Added to the runtime directory: ' + registered.added.tex + ' texture and ' + registered.added.mesh + ' mesh. STRAT class count, instance count, collision references and the original AVL were left unchanged. Replace 10.vol with this file (renamed to 10.vol) for the in-game test; keep the original 10.avl.';
    } catch (x) {
      $('ed_sum').textContent = stageName + ' build failed: ' + (x && x.message || x);
      console.error(x);
    } finally {
      if (stageButton) stageButton.disabled = false;
    }
  };
  const stage2Button = $('ed_patch_model_stage2');
  if (stage2Button) stage2Button.onclick = () => buildStage2VisualDiagnostic(stage2Button);


  // Stage 3 adds a second, independent STRAT class/instance while retaining
  // Stage 2's proven Suzanne render graph on SavePointTop. The source class is
  // deliberately simple: RoboPunchout_Boat has a single entry-code block, no
  // static variables, no init registers, no active event handlers, no path,
  // and no trigger shape. Its existing script bytes are copied unchanged
  // (apart from pointer relocation) so Stage 4 can replace only this private
  // class's entry program.
  const buildStage3StratClone = async stageButton => {
    const stageName = 'Stage 3';
    try {
      if (!isVol()) throw 'load the genuine original 10.vol first';
      const wadName = '10-00.LCS', sourceWadName = '10-40.LCS';
      const record = (getProject().customModels || {})[wadName];
      if (!record || !Array.isArray(record.assets) || record.assets.length !== 1)
        throw 'import exactly one .inimodel asset for 10-00.LCS first';
      if (stageButton) stageButton.disabled = true;
      $('ed_sum').textContent = stageName + ': building Stage 2 model graph and cloning an existing STRAT class/instance...';
      await new Promise(r => setTimeout(r));

      const target = getWad(wadName), targetFile = Viewer.files.find(x => x.name === wadName);
      const source = getWad(sourceWadName), sourceFile = Viewer.files.find(x => x.name === sourceWadName);
      if (!target || !targetFile) throw 'load 10-00.LCS from the genuine original 10.vol first';
      if (!source || !sourceFile) throw 'load 10-40.LCS from the same original 10.vol; Stage 3 uses RoboPunchout_Boat as its unchanged script template';
      const V = volOf(wadName) || '10.vol';
      if (volOf(sourceWadName) !== V) throw '10-40.LCS must come from the same source volume as 10-00.LCS';

      const sourceClassName = 'RoboPunchout_Boat', classAlias = 'INIStage3_RoboBoat';
      const sourceParsed = siWad(source.A, source.B), targetParsed = siWad(target.A, target.B);
      if (!sourceParsed || !targetParsed) throw 'could not parse the source or target PC STRAT level';
      const sourceClassIndex = sourceParsed.classes.findIndex(c => c.name === sourceClassName);
      if (sourceClassIndex < 0) throw sourceWadName + ' does not contain ' + sourceClassName;
      const sourceClass = sourceParsed.classes[sourceClassIndex];
      if (sourceClass.ninit !== 0) throw sourceClassName + ' unexpectedly has static variables; refusing this Stage 3 template';
      const sourceInstanceIndex = sourceParsed.instances.findIndex(x => x.cls === sourceClassIndex);
      if (sourceInstanceIndex < 0) throw 'no source instance of ' + sourceClassName + ' exists in ' + sourceWadName;
      const sourceInstance = sourceParsed.instances[sourceInstanceIndex];
      const sourceDv = new DataView(source.A.buffer, source.A.byteOffset, source.A.byteLength);
      const readSourceU = o => sourceDv.getUint32(o, true);
      const activeEvents = sourceClass.events.filter(([, handler]) => handler !== 0);
      if (activeEvents.length) throw sourceClassName + ' now has active event handlers; Stage 3 needs an event-free source template';
      if (readSourceU(sourceInstance.off + 0x2c) === 0 || readSourceU(sourceInstance.off + 0x30) !== 0 || readSourceU(sourceInstance.off + 0x34) !== 0)
        throw 'the source instance no longer has the expected zero-register, no-path, no-trigger layout';

      // Use the first placed custom-model position when supplied. Otherwise
      // spawn 15 world units to the right of NinjaStartPoint so the test prop
      // is near the level's normal start location and easy to find.
      const placed = (record.instances || []).find(x => x && Array.isArray(x.position) && x.position.length === 3 && x.position.every(Number.isFinite));
      let position, rotation;
      if (placed) {
        position = placed.position.slice();
        rotation = Array.isArray(placed.rotation) && placed.rotation.length === 3 ? placed.rotation : [0, 0, 0];
      } else {
        const startClass = targetParsed.classes.findIndex(c => c.name === 'NinjaStartPoint');
        const startIndex = targetParsed.instances.findIndex(x => x.cls === startClass);
        if (startClass < 0 || startIndex < 0) throw 'no custom placement was supplied and NinjaStartPoint could not be found for the Stage 3 fallback position';
        const start = targetParsed.instances[startIndex];
        const targetDv = new DataView(target.A.buffer, target.A.byteOffset, target.A.byteLength);
        position = [0, 1, 2].map(k => targetDv.getFloat32(start.off + 0x10 + 4 * k, true));
        position[0] += 15;
        rotation = [0, 0, 0];
      }

      const graph = EC.patchCustomModelVisual(target.A, target.B, wadName, record);
      const ops = {
        classes: [{
          from: {w: sourceWadName, name: sourceClassName},
          variants: [{name: sourceClassName, alias: classAlias}]
        }],
        adds: [{
          id: 'stage3-custom-model-strat',
          from: {w: sourceWadName, i: sourceInstanceIndex},
          p: position,
          dy: Math.round((rotation[1] || 0) / 360 * 4096)
        }]
      };
      const copied = EC.patchLcs(graph.A, graph.B, ops, wadName, n => {
        if (n === sourceWadName) return source;
        return getWad(n);
      }, {});
      const registered = EC.healResDir(copied.A, copied.B, target.B);
      const finalWad = siWad(registered.A, registered.B);
      const finalClassIndex = finalWad.classes.findIndex(c => c.name === classAlias);
      if (finalClassIndex < 0) throw 'Stage 3 private class was not present after the clone';
      const finalInstanceIndex = finalWad.instances.findIndex(x => x.cls === finalClassIndex);
      if (finalInstanceIndex < 0) throw 'Stage 3 class instance was not present after the clone';

      const headerSize = new DataView(targetFile.buf, targetFile.off).getUint32(4, true) + 16;
      const header = new Uint8Array(targetFile.buf, targetFile.off, headerSize).slice();
      const replacement = EC.packWad(header, registered.A, registered.B);
      const volumeFile = Viewer.files.find(x => x.vol === V);
      if (!volumeFile) throw 'source volume ' + V + ' is not loaded';
      const outName = V.replace(/\.vol$/i, '.stage3-strat-copy.vol');
      const outParts = EC.rebuildVol(volumeFile.buf, {[wadName]: replacement});
      dl(outParts, outName, 'application/octet-stream');
      $('ed_sum').textContent = outName + ' built from the original volume. Stage 2 Suzanne remains on SavePointTop. Stage 3 copied ' + sourceWadName + '::' + sourceClassName + ' into private class ' + classAlias + ' and appended one new instance (#' + finalInstanceIndex + ') at [' + position.map(x => x.toFixed(2)).join(', ') + ']. The original entry script is retained; its non-pointer instruction words are unchanged. The copied class has no active event handlers, static variables, init registers, path or trigger. Runtime directories registered +' + registered.added.tex + ' texture(s) and +' + registered.added.mesh + ' mesh(es) for the copied model graph. Keep the original 10.avl unchanged.';
    } catch (x) {
      $('ed_sum').textContent = stageName + ' build failed: ' + (x && x.message || x);
      console.error(x);
    } finally {
      if (stageButton) stageButton.disabled = false;
    }
  };
  const stage3Button = $('ed_patch_model_stage3');
  if (stage3Button) stage3Button.onclick = () => buildStage3StratClone(stage3Button);

  // Stage 4 repeats the proven Stage 3 class/instance clone, but then changes
  // only the new private class: it redirects its model table to the Stage 2
  // INI_SUZANNE descriptor and installs the persistent WAIT/JMP idle loop.
  // The original source class and SavePointTop remain
  // untouched; the copied boat's remaining code becomes unreachable.
  const buildStage4StaticModel = async stageButton => {
    const stageName = 'Stage 4B';
    try {
      if (!isVol()) throw 'load the genuine original 10.vol first';
      const wadName = '10-00.LCS', sourceWadName = '10-40.LCS';
      const record = (getProject().customModels || {})[wadName];
      if (!record || !Array.isArray(record.assets) || record.assets.length !== 1)
        throw 'import exactly one .inimodel asset for 10-00.LCS first';
      if (stageButton) stageButton.disabled = true;
      $('ed_sum').textContent = stageName + ': building Suzanne and a private static-model STRAT script...';
      await new Promise(r => setTimeout(r));

      const target = getWad(wadName), targetFile = Viewer.files.find(x => x.name === wadName);
      const source = getWad(sourceWadName), sourceFile = Viewer.files.find(x => x.name === sourceWadName);
      if (!target || !targetFile) throw 'load 10-00.LCS from the genuine original 10.vol first';
      if (!source || !sourceFile) throw 'load 10-40.LCS from the same original 10.vol; Stage 4 uses RoboPunchout_Boat as its compatible STRAT layout';
      const V = volOf(wadName) || '10.vol';
      if (volOf(sourceWadName) !== V) throw '10-40.LCS must come from the same source volume as 10-00.LCS';

      const sourceClassName = 'RoboPunchout_Boat', classAlias = 'INIStage4_Suzanne';
      const sourceParsed = siWad(source.A, source.B), targetParsed = siWad(target.A, target.B);
      if (!sourceParsed || !targetParsed) throw 'could not parse the source or target PC STRAT level';
      const sourceClassIndex = sourceParsed.classes.findIndex(c => c.name === sourceClassName);
      if (sourceClassIndex < 0) throw sourceWadName + ' does not contain ' + sourceClassName;
      const sourceClass = sourceParsed.classes[sourceClassIndex];
      if (sourceClass.ninit !== 0) throw sourceClassName + ' unexpectedly has static variables; refusing this Stage 4 template';
      const sourceInstanceIndex = sourceParsed.instances.findIndex(x => x.cls === sourceClassIndex);
      if (sourceInstanceIndex < 0) throw 'no source instance of ' + sourceClassName + ' exists in ' + sourceWadName;
      const sourceInstance = sourceParsed.instances[sourceInstanceIndex];
      const sourceDv = new DataView(source.A.buffer, source.A.byteOffset, source.A.byteLength);
      const readSourceU = o => sourceDv.getUint32(o, true);
      if (sourceClass.events.some(([, handler]) => handler !== 0)) throw sourceClassName + ' now has active event handlers; refusing the static-model conversion';
      if (readSourceU(sourceInstance.off + 0x2c) === 0 || readSourceU(sourceInstance.off + 0x30) !== 0 || readSourceU(sourceInstance.off + 0x34) !== 0)
        throw 'the source instance no longer has the expected zero-register, no-path, no-trigger layout';

      const placed = (record.instances || []).find(x => x && Array.isArray(x.position) && x.position.length === 3 && x.position.every(Number.isFinite));
      let position, rotation;
      if (placed) {
        position = placed.position.slice();
        rotation = Array.isArray(placed.rotation) && placed.rotation.length === 3 ? placed.rotation : [0, 0, 0];
      } else {
        const startClass = targetParsed.classes.findIndex(c => c.name === 'NinjaStartPoint');
        const startIndex = targetParsed.instances.findIndex(x => x.cls === startClass);
        if (startClass < 0 || startIndex < 0) throw 'no custom placement was supplied and NinjaStartPoint could not be found for the Stage 4 fallback position';
        const start = targetParsed.instances[startIndex];
        const targetDv = new DataView(target.A.buffer, target.A.byteOffset, target.A.byteLength);
        position = [0, 1, 2].map(k => targetDv.getFloat32(start.off + 0x10 + 4 * k, true));
        position[0] += 15;
        rotation = [0, 0, 0];
      }

      const graph = EC.patchCustomModelVisual(target.A, target.B, wadName, record);
      const ops = {
        classes: [{
          from: {w: sourceWadName, name: sourceClassName},
          variants: [{name: sourceClassName, alias: classAlias}]
        }],
        adds: [{
          id: 'stage4-static-suzanne-instance',
          from: {w: sourceWadName, i: sourceInstanceIndex},
          p: position,
          dy: Math.round((rotation[1] || 0) / 360 * 4096)
        }]
      };
      const copied = EC.patchLcs(graph.A, graph.B, ops, wadName, n => {
        if (n === sourceWadName) return source;
        return getWad(n);
      }, {});
      const scripted = EC.patchCustomModelStaticScript(copied.A, copied.B, wadName, classAlias, graph.newDescriptor, 'INI_SUZANNE');
      if (scripted.reachable.length !== 4) throw 'Stage 4B script did not reduce to the expected four model-setup/idle-loop instructions';
      const registered = EC.healResDir(scripted.A, scripted.B, target.B);
      const finalWad = siWad(registered.A, registered.B);
      const finalClassIndex = finalWad.classes.findIndex(c => c.name === classAlias);
      if (finalClassIndex < 0) throw 'Stage 4 private static-model class was not present after the script rewrite';
      const finalInstanceIndex = finalWad.instances.findIndex(x => x.cls === finalClassIndex);
      if (finalInstanceIndex < 0) throw 'Stage 4 custom static-model instance was not present';

      const headerSize = new DataView(targetFile.buf, targetFile.off).getUint32(4, true) + 16;
      const header = new Uint8Array(targetFile.buf, targetFile.off, headerSize).slice();
      const replacement = EC.packWad(header, registered.A, registered.B);
      const volumeFile = Viewer.files.find(x => x.vol === V);
      if (!volumeFile) throw 'source volume ' + V + ' is not loaded';
      const outName = V.replace(/\.vol$/i, '.stage4b-static-suzanne-idle.vol');
      const outParts = EC.rebuildVol(volumeFile.buf, {[wadName]: replacement});
      dl(outParts, outName, 'application/octet-stream');
      $('ed_sum').textContent = outName + ' built from the original volume. Stage 4 created private class ' + classAlias + ' and one new instance (#' + finalInstanceIndex + ') at [' + position.map(x => x.toFixed(2)).join(', ') + ']. Its script is now MOV model-table, Strat_SetModel, WAIT(0), JMP-to-WAIT; the private model table points to INI_SUZANNE. Stage 2 SavePointTop and the original RoboPunchout_Boat class/instance remain unchanged. Runtime directories registered +' + registered.added.tex + ' texture(s) and +' + registered.added.mesh + ' mesh(es). Keep the original 10.avl unchanged.';
    } catch (x) {
      $('ed_sum').textContent = stageName + ' build failed: ' + (x && x.message || x);
      console.error(x);
    } finally {
      if (stageButton) stageButton.disabled = false;
    }
  };
  const stage4Button = $('ed_patch_model_stage4');
  if (stage4Button) stage4Button.onclick = () => buildStage4StaticModel(stage4Button);

  return { clean, withFp };
}
