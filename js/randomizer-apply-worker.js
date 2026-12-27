// Isolated Apply transaction for the mission, enemy and replay-objective
// randomizers. The worker receives copies of the relevant VOL archives and a
// snapshot of the target project records. The live project is only committed
// by the main thread after this worker reports a complete result.
import { readWad, instances, fixups, siWad } from './vol-core.js?v=step260-ranxblocker-model-r3';
import { EC } from './editor-core.js?v=step260-ranxblocker-model-r3';
import { installPrefabManager } from './prefabs.js?v=step263-dragonwolf-private-variant-safety';
import { applyEnemyShuffleAsync } from './mission-randomizer.js?v=step263-dragonwolf-private-variant-safety';
import { applyReplayObjectivePlanAsync } from './replay-objective-randomizer.js?v=step263-dragonwolf-private-variant-safety';

const vbase = value => String(value || '').replace(/\.(?:vol|avl)$/i, '').toLowerCase();
const clone = value => value == null ? value : structuredClone(value);

function makeApplyContext(input) {
  const files = (input.files || []).map(item => ({
    name: String(item.name || ''), vol: item.vol || null,
    off: Number(item.off) || 0, size: Number(item.size) || (item.buffer?.byteLength || 0),
    buf: item.buffer || null,
    volumeFingerprint: item.volumeFingerprint || null,
    projectBuildOutput: false, projectPreviewTarget: false
  }));
  const filesByName = new Map(files.map(file => [file.name.toLowerCase(), file]));
  const wadCache = new Map();
  const getWad = name => {
    const key = String(name || '').toLowerCase();
    if (wadCache.has(key)) return wadCache.get(key);
    const file = filesByName.get(key);
    if (!file || !file.buf) return null;
    const [A, B] = readWad(file.buf, file);
    const value = { A, B, cls: new Set((siWad(A, B)?.classes || []).map(item => item.name)) };
    wadCache.set(key, value);
    return value;
  };
  const project = input.project && typeof input.project === 'object' ? input.project : { wads: {} };
  project.wads = project.wads || {};
  const elements = new Map();
  const fakeElement = () => ({
    style: {}, options: [], selectedOptions: [], parentNode: { after() {} },
    addEventListener() {}, insertAdjacentHTML() {}, append() {}, click() {}
  });
  const Viewer = {
    files, D: [],
    $: id => {
      if (!elements.has(id)) elements.set(id, fakeElement());
      return elements.get(id);
    }
  };
  const volumeFor = wad => filesByName.get(String(wad || '').toLowerCase())?.vol || null;
  const loadedAvls = new Set((input.avlVolumes || []).map(vbase));
  const avlOk = volume => !!volume && loadedAvls.has(vbase(volume));
  const WS = wad => {
    const value = project.wads[wad] || (project.wads[wad] = {
      vol: volumeFor(wad), mods: {}, adds: [], del: [], classes: []
    });
    value.mods = value.mods || {};
    value.adds = value.adds || [];
    value.del = value.del || [];
    value.classes = value.classes || [];
    return value;
  };
  const sndPlan = wad => {
    if (!avlOk(volumeFor(wad))) return undefined;
    const file = filesByName.get(String(wad || '').toLowerCase());
    if (!file) return undefined;
    const header = new DataView(file.buf, file.off);
    const plan = EC.SoundPlan(header.getUint32(0x78, true), header.getUint32(0x7c, true));
    const add = plan.add;
    plan.add = resource => {
      const sourceVolume = volumeFor(resource.w);
      if (!avlOk(sourceVolume)) throw 'its sounds come from ' + resource.w + ' and need ' + vbase(sourceVolume) + '.avl loaded';
      return add(resource);
    };
    return plan;
  };
  const prefabManager = installPrefabManager({
    Viewer, EC, getProject: () => project, wadOf: () => null, getWad,
    readWad, instances, fixups, siWad,
    volOf: volumeFor, avlOk, vbase, WS, r3: value => value,
    sndPlan, summary: () => {}, getGround: () => null,
    getEntityRecord: () => null, updateEntity: () => {}
  });
  return { project, files, getWad, ensureClass: prefabManager.ensureClass,
    invalidateClassChecks: prefabManager.invalidateChecks };
}

function targetWadsFor(input) {
  if (input.task === 'enemy-apply') {
    return [...new Set((input.assignments || []).map(item => item?.source?.wad).filter(Boolean))];
  }
  const plan = input.plan || {};
  const writes = [
    ...(plan.coinChanges || []), ...(plan.huntChanges || []),
    ...(plan.scalarChanges || []), ...(plan.missionTypeChanges || [])
  ];
  return [...new Set(writes.map(item => item?.wad).filter(Boolean))];
}

export async function runRandomizerApplyWorkerTask(input, report = () => {}) {
  const context = makeApplyContext(input);
  const targetWads = targetWadsFor(input);
  let batch;
  const runtime = { onProgress: report, shouldCancel: () => false };
  if (input.task === 'enemy-apply') {
    batch = await applyEnemyShuffleAsync(context.project, input.assignments || [], {
      getWad: context.getWad, EC, ensureClass: context.ensureClass,
      invalidateClassChecks: context.invalidateClassChecks
    }, runtime);
  } else if (input.task === 'objective-apply') {
    batch = await applyReplayObjectivePlanAsync(context.project, input.plan, {
      getWad: context.getWad, EC, ensureClass: context.ensureClass,
      invalidateClassChecks: context.invalidateClassChecks,
      classSources: input.classSources || input.plan?.classSources
    }, runtime);
  } else {
    throw new Error('unknown randomizer Apply task: ' + String(input.task || ''));
  }
  const wads = {};
  for (const wad of targetWads) wads[wad] = context.project.wads?.[wad] == null ? null : clone(context.project.wads[wad]);
  return {
    summary: input.task === 'enemy-apply' ? { applied: batch.applied, levels: batch.levels } : {
      appliedCoins: batch.appliedCoins, appliedHuntTargets: batch.appliedHuntTargets,
      appliedTimeOrScoreTargets: batch.appliedTimeOrScoreTargets,
      appliedMissionTypeSlots: batch.appliedMissionTypeSlots, levels: batch.levels
    },
    wads, dependencies: clone(context.project.dependencies || null)
  };
}

if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
  self.onmessage = async event => {
    const input = event.data || {};
    if (input.type !== 'apply') return;
    try {
      self.postMessage({ type: 'progress', progress: {
        stage: 'Preparing isolated Apply transaction', current: 0, total: 1,
        label: input.task === 'enemy-apply' ? 'Enemy replacements' : 'Replay objectives'
      } });
      const result = await runRandomizerApplyWorkerTask(input, progress => {
        self.postMessage({ type: 'progress', progress });
      });
      self.postMessage({ type: 'complete', result });
    } catch (error) {
      self.postMessage({ type: 'error', message: error?.message || String(error), stack: error?.stack || '' });
    }
  };
}
