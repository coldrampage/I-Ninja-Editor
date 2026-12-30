// Background scanner for the mission, enemy and replay-objective randomizers.
// Only compressed LCS WAD slices and the small project-mod snapshot are sent to
// this worker. The main UI keeps ownership of the original VOL ArrayBuffers.
import { readWad, instances, analyseStrats } from './vol-core.js?v=step283-d3d-stage-alpha-preview';
import { EC } from './editor-core.js?v=step283-d3d-stage-alpha-preview';
import { scanMissionRandomizer, scanEnemyRandomizer } from './mission-randomizer.js?v=step271-enemy-model-copy-cache-fix';
import { scanReplayObjectiveRandomizer } from './replay-objective-randomizer.js?v=step264-kappa-destination-aware-safety';

function makeWorkerContext(input, report) {
  const files = (input.files || []).map(file => ({
    name: String(file.name || ''),
    vol: file.vol == null ? null : String(file.vol),
    off: 0,
    size: Number(file.size) || (file.buffer ? file.buffer.byteLength : 0),
    buf: file.buffer || null,
    projectBuildOutput: false,
    projectPreviewTarget: false
  }));
  const filesByName = new Map();
  for (const file of files) {
    const key = file.name.toLowerCase();
    if (!filesByName.has(key)) filesByName.set(key, file);
  }
  const wadCache = new Map();
  const getWad = name => {
    const key = String(name || '').toLowerCase();
    if (wadCache.has(key)) return wadCache.get(key);
    const file = filesByName.get(key);
    if (!file || !file.buf) return null;
    const [A, B] = readWad(file.buf, file);
    const value = { A, B };
    wadCache.set(key, value);
    return value;
  };
  const Viewer = { files, SCR: null, scr: () => null };
  return { Viewer, EC, getWad, project: input.project || { wads: {} }, instanceReader: instances, scriptAnalyser: analyseStrats, report };
}

function replayScanForTransfer(scan) {
  // EC.SrcCtx and the full parsed level Map are only needed while scanning.
  // Strip those parser internals before returning the plan input to the UI.
  // The randomizer's planner needs only these concise fields from each object.
  const roots = scan.roots.map(root => ({
    ...root,
    coins: root.coins ? {
      ...root.coins,
      candidates: root.coins.candidates.map(item => ({
        ...item,
        meta: {
          previousDesiredClass: item.meta?.previousDesiredClass || null,
          mod: item.meta?.mod ? {
            classAlias: item.meta.mod.classAlias ?? null,
            regs: { ...(item.meta.mod.regs || {}) },
            texts: { ...(item.meta.mod.texts || {}) },
            replayObjective: item.meta.mod.replayObjective || null
          } : null
        }
      }))
    } : null
  }));
  const senseiTargets = scan.senseiTargets.map(target => ({
    ...target,
    senseiMod: target.senseiMod ? {
      classAlias: target.senseiMod.classAlias ?? null,
      regs: { ...(target.senseiMod.regs || {}) },
      texts: { ...(target.senseiMod.texts || {}) },
      replayObjective: target.senseiMod.replayObjective || null
    } : null
  }));
  const levels = new Map([...scan.levels].map(([id, level]) => [id, { id, wad: level.wad, volume: level.volume }]));
  return {
    roots,
    senseiTargets,
    classSources: scan.classSources,
    levels,
    errors: scan.errors,
    warnings: scan.warnings,
    excluded: scan.excluded,
    duplicateIds: scan.duplicateIds,
    excludedSpecialLevels: scan.excludedSpecialLevels,
    ready: scan.ready
  };
}

export function runRandomizerWorkerTask(input, report = () => {}) {
  const context = makeWorkerContext(input, report);
  const common = {
    Viewer: context.Viewer,
    EC: context.EC,
    getWad: context.getWad,
    project: context.project,
    instanceReader: context.instanceReader,
    onProgress: report
  };
  switch (input.task) {
    case 'mission-scan':
      return scanMissionRandomizer({ ...common, scriptAnalyser: context.scriptAnalyser });
    case 'enemy-scan':
      return scanEnemyRandomizer({ ...common, donorRoster: Array.isArray(input.donorRoster) ? input.donorRoster : undefined });
    case 'objective-scan': {
      const result = scanReplayObjectiveRandomizer({ ...common, missionRecords: input.missionRecords || [] });
      return replayScanForTransfer(result);
    }
    default:
      throw new Error('unknown randomizer worker task: ' + String(input.task || ''));
  }
}

if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
  self.onmessage = event => {
    const message = event.data || {};
    if (message.type !== 'run') return;
    try {
      self.postMessage({ type: 'progress', progress: { stage: 'Starting background scan', current: 0, total: 1, label: message.task } });
      const result = runRandomizerWorkerTask(message, progress => {
        self.postMessage({ type: 'progress', progress });
      });
      self.postMessage({ type: 'complete', result });
    } catch (error) {
      self.postMessage({ type: 'error', message: error && error.message ? error.message : String(error), stack: error && error.stack ? String(error.stack) : '' });
    }
  };
}
