// Replay-objective type, placement and target randomizer.
// Operates on each destination LCS plus its StreamNextArea / SetNextArea closure.
// Mission types are assigned without duplicates per level; authored target values are reused when available.
import { instances } from './vol-core.js?v=step283-d3d-stage-alpha-preview';
import { startRandomizerWorker } from './randomizer-worker-client.js?v=step261-forest-red-coin-barrel';
import { drainRandomizerApplySteps, runRandomizerApplySteps, createRandomizerApplyOverlay } from './randomizer-apply-runtime.js?v=step260-ranxblocker-model-r3';
import { startRandomizerApplyWorker } from './randomizer-apply-worker-client.js?v=step271-enemy-model-copy-cache-fix';

const LEVEL_WAD = /^(\d{2}-\d{2})\.LCS$/i;
const RED_COIN_OBJECTS = new Set([
  'Pickup_MissionGoal', 'Pickup',
  'BarrelOfPickups', 'BarrelOfPickups2', 'BarrelOfPickupsForest', 'BarrelOfPickupsMoon',
  'BarrelWithMissionGoalPickup', 'BarrelWithMissionGoalPickupForest', 'LogTurretTotemPole'
]);
const BARREL_OBJECTS = new Set(['BarrelOfPickups', 'BarrelOfPickups2', 'BarrelOfPickupsForest', 'BarrelOfPickupsMoon', 'BarrelWithMissionGoalPickup', 'BarrelWithMissionGoalPickupForest']);
const NORMAL_BARRELS = ['BarrelOfPickups', 'BarrelOfPickups2', 'BarrelOfPickupsForest', 'BarrelOfPickupsMoon'];
const MISSION_GOAL_BARREL = 'BarrelWithMissionGoalPickup';
const FOREST_MISSION_GOAL_BARREL = 'BarrelWithMissionGoalPickupForest';
const isMissionGoalBarrel = name => name === MISSION_GOAL_BARREL || name === FOREST_MISSION_GOAL_BARREL;
function missionGoalBarrelForRoot(root) {
  const rootId = typeof root === 'string' ? root : root?.target;
  return Number(String(rootId || '').slice(0, 2)) === 30 ? FOREST_MISSION_GOAL_BARREL : MISSION_GOAL_BARREL;
}
// Retail inspection of Buzz Off (30-21 to 30-25) confirms R2 is the
// Red Coin spawn flag: both [0,0,1] and [0,2,1] spawn a coin. R1 is a
// separate pole setting and must be preserved; R0 selects the pole model.
const TOTEM_RED_REGISTER = 2;
const STANDARD_TIME_BASELINES_SECONDS = Object.freeze({
  '20-10': 120, // Chase the Fuse — 2:00
  '20-21': 305, // Rocket Factory — 5:05
  '30-21': 395, // Buzz Off — 6:35
  '40-02': 600, // Crystal Cavern — 10:00
  '40-04': 182  // Sneak and Destroy — 3:02
});
// 20-21 is a multi-part stage whose SetNextArea chain is split across sibling LCS
// files. These are part of the same replay objective/pickup pool even though the
// opening 20-21 SetNextArea only points at 20-22.
const EXTRA_ROOT_STREAM_LEVELS = new Map([
  ['20-21', ['20-22', '20-23', '20-24', '20-25', '20-26', '20-27']]
]);
const HUNT_IGNORED_CLASSES = new Set([
  'FlockOfBirds', 'Bat', 'Mountain_Sneek_Turret_Wall', 'MountainLogTurret',
  'LogTurret', 'LogTurretWall', 'PretendBushRanx', 'MoonBaseGunTurret', 'MoonCrab'
]);
// Count actual placed combatants, not EnemyGenerator/helper/collision objects.
// Known combatant classes are included, plus script-confirmed kill-counter types
// such as SkittleRax, CopterRanx, BIGunTurret and EyeLaserBlaster. Controller
// objects (for example SkittleRax_Manager) are intentionally not counted.
// Ranx attached to EnemyGenerator in 10-01 are counted; platform-break Ranx are not.
const HUNT_ENEMY_CLASS = /^(?:Ranx|RanxBlocker|JumpOutRanx|JumpOutRanxBlocker|RanxInBarrel|PopOutRanx|Rocket_Rax|Kappa|GuardDog|DragonWolf|FightableFuseLightingRanx|StrikeForceBallRanx|RanxSaw|BushRanx|BushRanxBlocker|SneakSentinel|FakeSneakSentinel|EliteNinjaAssassin|BossSapSucker|MoonBaseGunTurretRax|BIGunTurret|CopterRanx|EyeLaserBlaster|ForestBoss|SpikeyBagaman|SkittleRax|KappaCaptain|RaxCaptain|RanxCaptain)$/i;

function clone(value) {
  if (value === undefined) return undefined;
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}
function modFor(project, wad, index) {
  return project?.wads?.[wad]?.mods?.[String(index)] || null;
}
function snapshotReplayMod(mod) {
  if (!mod) return null;
  return {
    classAlias: mod.classAlias ?? null,
    regs: clone(mod.regs || {}),
    texts: clone(mod.texts || {}),
    replayObjective: clone(mod.replayObjective || null)
  };
}
function stableSnapshot(value) {
  if (Array.isArray(value)) return value.map(stableSnapshot);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = stableSnapshot(value[key]);
    return out;
  }
  return value;
}
function sameSnapshot(a, b) {
  return JSON.stringify(stableSnapshot(a)) === JSON.stringify(stableSnapshot(b));
}
function ensureMod(project, wad, index) {
  project.wads = project.wads || {};
  const record = project.wads[wad] || (project.wads[wad] = { vol: null, mods: {}, adds: [], del: [], classes: [], music: {}, sounds: {} });
  record.mods = record.mods || {};
  return record.mods[String(index)] || (record.mods[String(index)] = { d: [0, 0, 0], dy: 0, dp: 0, dr: 0, regs: {}, texts: {}, sounds: {} });
}
function fnvSeed(text) {
  let value = 2166136261;
  for (const char of String(text || '')) { value ^= char.charCodeAt(0); value = Math.imul(value, 16777619); }
  return value >>> 0 || 0x9e3779b9;
}
function seededRandom(seed) {
  let value = fnvSeed(seed);
  return () => { value ^= value << 13; value ^= value >>> 17; value ^= value << 5; return (value >>> 0) / 4294967296; };
}
function shuffle(items, rng) {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}
function validRegister(value) { return Number.isInteger(value) && value >= 0 && value <= 0xffffffff; }
function readText(S, offset) {
  if (!Number.isInteger(offset) || offset < 1 || offset >= S.A.length) return null;
  let end = offset;
  while (end < S.A.length && end - offset <= 4096 && S.A[end] !== 0) end++;
  if (end >= S.A.length || end - offset > 4096) return null;
  try { return new TextDecoder('utf-8').decode(S.A.subarray(offset, end)); }
  catch (_) { return String.fromCharCode(...S.A.subarray(offset, end)); }
}
function formatMissionScore(value, languageIndex) {
  const n = Math.max(0, Math.floor(Number(value) || 0));
  const separator = languageIndex === 0 ? ',' : (languageIndex === 3 || languageIndex === 4 ? '.' : ' ');
  const formatted = String(n).replace(/\B(?=(\d{3})+(?!\d))/g, separator);
  return (languageIndex === 2 ? '' : ' ') + formatted;
}

function volumeNumber(file) {
  const match = /(?:^|[\\/])(\d+)\.vol$/i.exec(String(file?.vol || ''));
  return match ? Number(match[1]) : null;
}
function isStreamTargetEntity(entity) {
  const name = String(entity?.n || '');
  return /^StreamNextArea(?:_|$)/i.test(name) || /^SetNextArea$/i.test(name);
}
function entityStreamTargets(entity) {
  if (!isStreamTargetEntity(entity)) return [];
  // The LCS instance reader may report several streamed destinations as a
  // comma-separated `to` list. Treat every one as a separate graph edge.
  const direct = String(entity.to || '').split(/[,;|]/).map(value => value.trim().replace(/\.LCS$/i, '')).filter(Boolean);
  const targets = direct.filter(value => /^\d{2}-\d{2}$/.test(value));
  if (targets.length) return [...new Set(targets)];
  for (const param of entity.params || []) {
    const text = String(param?.s || '').trim().replace(/\.LCS$/i, '');
    if (/^\d{2}-\d{2}$/.test(text)) targets.push(text);
  }
  if (!targets.length && /NextArea/.test(String(entity.n || ''))) {
    const value = Number(entity.params?.[0]?.v);
    if (Number.isInteger(value) && value >= 1000 && value < 3000) {
      targets.push(Math.floor(value / 100) + '-' + String(value % 100).padStart(2, '0'));
    }
  }
  return [...new Set(targets)];
}
function streamTargets(level) {
  return (level.entities || []).filter(isStreamTargetEntity).flatMap(entity => {
    const targets = entityStreamTargets(entity);
    if (targets.length) return targets.map(target => ({ entity: entity.i, name: entity.n, target }));
    // Some SetNextArea instances configure a game-state transition rather than
    // a loadable LCS. Only unresolved StreamNextArea records are hard errors.
    return /^StreamNextArea(?:_|$)/i.test(String(entity.n || ''))
      ? [{ entity: entity.i, name: entity.n, target: null }] : [];
  });
}
function readRegs(level, entity) {
  const inst = level.S?.w?.instances?.[entity.i];
  const cls = inst && level.S.w.classes[inst.cls];
  if (!inst || !cls || !Number.isInteger(cls.ninit) || cls.ninit < 0 || !Number.isInteger(inst.init)
      || inst.init < 0 || inst.init + cls.ninit * 4 > level.S.A.length) return null;
  const regs = Array.from({ length: cls.ninit }, (_, index) => level.S.U(inst.init + index * 4) >>> 0);
  return { inst, cls, regs };
}
function hasOutgoingLinks(level, entityIndex) {
  if (level.outgoingLinkSources instanceof Set) return level.outgoingLinkSources.has(entityIndex);
  return (level.S?.w?.links || []).some(link => Array.isArray(link) && link[0] === entityIndex);
}
function makeLevelMap({ Viewer, EC, getWad, instanceReader = instances, onProgress = () => {} }) {
  const files = (Viewer.files || []).filter(file => LEVEL_WAD.test(String(file?.name || ''))
    && !file.projectBuildOutput && !file.projectPreviewTarget);
  const levels = new Map(), errors = [], duplicateIds = [];
  for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
    const file = files[fileIndex];
    onProgress({ stage: 'Reading objective level files', current: fileIndex + 1, total: files.length, label: file.name });
    const match = LEVEL_WAD.exec(String(file.name));
    const id = match?.[1];
    if (!id) continue;
    if (levels.has(id)) { duplicateIds.push(id); continue; }
    try {
      const wad = getWad(file.name);
      if (!wad?.A || !wad?.B) throw new Error('LCS WAD is not readable');
      const entities = instanceReader(wad.A, wad.B, file);
      const S = EC.SrcCtx(wad.A, wad.B, file);
      if (!S?.w) throw new Error('STRAT instance context is unavailable');
      const entityByIndex = new Map(entities.map(entity => [entity.i, entity]));
      const outgoingLinksByEntity = new Map(), outgoingLinkSources = new Set();
      for (const link of S.w.links || []) {
        if (!Array.isArray(link) || !Number.isInteger(link[0])) continue;
        outgoingLinkSources.add(link[0]);
        let list = outgoingLinksByEntity.get(link[0]);
        if (!list) outgoingLinksByEntity.set(link[0], list = []);
        list.push(link);
      }
      levels.set(id, { id, wad: file.name, volume: file.vol, A: wad.A, B: wad.B, S, entities, entityByIndex, outgoingLinksByEntity, outgoingLinkSources });
    } catch (error) { errors.push(id + ': ' + (error?.message || error)); }
  }
  return { files, levels, errors, duplicateIds };
}
function streamClosure(root, levels) {
  const seen = new Set(), queue = [root, ...(EXTRA_ROOT_STREAM_LEVELS.get(root) || [])], missing = [], invalid = [];
  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    const level = levels.get(id);
    if (!level) { missing.push(id); continue; }
    for (const edge of streamTargets(level)) {
      if (!edge.target) { invalid.push({ level: id, entity: edge.entity, name: edge.name }); continue; }
      if (!levels.has(edge.target)) missing.push(edge.target);
      else if (!seen.has(edge.target)) queue.push(edge.target);
    }
  }
  return { levels: [...seen].filter(id => levels.has(id)).sort(), missing: [...new Set(missing)].sort(), invalid };
}
function enemyGeneratorTargets(level) {
  const targets = new Set(), entities = level.entities || [];
  for (const generator of entities) {
    if (String(generator.n || '') !== 'EnemyGenerator') continue;
    const inst = level.S.w.instances[generator.i], cls = inst && level.S.w.classes[inst.cls];
    if (!inst || !cls || !Number.isInteger(cls.ninit)) continue;
    const generatorLinks = level.outgoingLinksByEntity instanceof Map
      ? (level.outgoingLinksByEntity.get(generator.i) || []) : (level.S.w.links || []);
    for (const link of generatorLinks) {
      if (!Array.isArray(link) || link[0] !== generator.i) continue;
      const register = Number(link[1]);
      if (!Number.isInteger(register) || register < 0 || register >= cls.ninit) continue;
      const slot = inst.init + register * 4;
      if (level.S.w.rel.has(slot)) continue;
      const target = level.S.U(slot) >>> 0;
      if (level.entityByIndex.has(target)) targets.add(target);
    }
  }
  return targets;
}
function baseCoinMetadata(level, entity, project) {
  const mod = snapshotReplayMod(modFor(project, level.wad, entity.i));
  const previous = mod?.replayObjective?.kind === 'coin' ? mod.replayObjective : null;
  const raw = readRegs(level, entity);
  if (!raw) return { error: 'initial registers are unreadable' };
  const originalClass = previous?.originalClass || String(entity.n || '');
  const originalRegs = Array.isArray(previous?.originalRegs) ? previous.originalRegs.slice() : raw.regs.slice();
  const originalModRegs = previous?.originalModRegs && typeof previous.originalModRegs === 'object'
    ? clone(previous.originalModRegs) : clone(mod?.regs || {});
  if (mod?.classAlias && !previous) return { error: 'instance already has a non-objective class replacement' };
  if (hasOutgoingLinks(level, entity.i)) return { error: 'instance owns linked child/register references and is not safe to class-swap' };
  for (let index = 0; index < originalRegs.length; index++) {
    if (level.S.w.rel.has(raw.inst.init + index * 4)) return { error: 'instance has a pointer-backed register and is not safe to class-swap' };
  }
  return {
    originalClass, originalRegs, originalModRegs,
    originalClassAlias: previous ? (previous.originalClassAlias ?? null) : (mod?.classAlias ?? null),
    previousDesiredClass: previous?.desiredClass || originalClass,
    mod, raw
  };
}
function totemState(regs) {
  if (!Array.isArray(regs) || regs.length <= TOTEM_RED_REGISTER) return null;
  const flag = Number(regs[TOTEM_RED_REGISTER]);
  if (flag === 1) return 'red';
  if (flag === 0) return 'normal';
  return null;
}
function totemRegsForRedFlag(item, red) {
  const regs = Array.isArray(item?.originalRegs) ? item.originalRegs.slice() : [];
  if (regs.length <= TOTEM_RED_REGISTER) return null;
  // Only R2 controls Red Coin spawning. Preserve R0's model choice, R1's
  // separate pole setting and any additional initial registers verbatim.
  regs[TOTEM_RED_REGISTER] = red ? 1 : 0;
  return regs;
}
function normalBarrelForRoot(root, candidates) {
  const rootVolume = Number(String(root).slice(0, 2));
  const preferred = rootVolume === 30 ? 'BarrelOfPickupsForest' : (rootVolume === 50 ? 'BarrelOfPickupsMoon' : 'BarrelOfPickups');
  const counts = new Map();
  for (const item of candidates) if (NORMAL_BARRELS.includes(item.originalClass)) counts.set(item.originalClass, (counts.get(item.originalClass) || 0) + 1);
  if (counts.has(preferred)) return preferred;
  const most = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  return most?.[0] || preferred;
}
function currentCoinClass(item) {
  return item.meta.previousDesiredClass || item.originalClass;
}
function effectiveCoinRegs(item) {
  const out = item.meta.originalRegs.slice();
  const current = item.meta.mod?.regs || {};
  for (let i = 0; i < out.length; i++) if (current[String(i)] !== undefined && validRegister(Number(current[String(i)]))) out[i] = Number(current[String(i)]) >>> 0;
  return out;
}
function collectCoinCandidates(root, levelIds, levels, project) {
  const candidates = [], excluded = [], unsafeExistingRed = [];
  let currentRed = 0, unknownTotems = 0;
  for (const id of levelIds) {
    const level = levels.get(id);
    for (const entity of level.entities) {
      if (!RED_COIN_OBJECTS.has(String(entity.n || ''))) continue;
      const meta = baseCoinMetadata(level, entity, project);
      if (meta.error) {
        const reason = id + ' #' + entity.i + ' ' + entity.n + ': ' + meta.error;
        excluded.push(reason);
        const likelyRed = entity.n === 'Pickup_MissionGoal' || isMissionGoalBarrel(entity.n)
          || (entity.n === 'LogTurretTotemPole' && totemState(readRegs(level, entity)?.regs) === 'red');
        if (likelyRed) unsafeExistingRed.push(reason);
        continue;
      }
      if (!RED_COIN_OBJECTS.has(meta.originalClass)) continue;
      const state = meta.originalClass === 'LogTurretTotemPole' ? totemState(meta.originalRegs) : null;
      if (meta.originalClass === 'LogTurretTotemPole' && !state) { unknownTotems++; continue; }
      const kind = meta.originalClass === 'Pickup' || meta.originalClass === 'Pickup_MissionGoal' ? 'pickup'
        : (BARREL_OBJECTS.has(meta.originalClass) ? 'barrel' : 'totem');
      const item = {
        key: level.wad + '#' + entity.i, root, level: id, wad: level.wad, volume: level.volume, index: entity.i,
        name: entity.n, originalClass: meta.originalClass, originalRegs: meta.originalRegs,
        originalModRegs: meta.originalModRegs, originalClassAlias: meta.originalClassAlias,
        previousDesiredClass: meta.previousDesiredClass, kind, totemState: state,
        ninit: meta.raw.cls.ninit, mandatoryRed: isMissionGoalBarrel(meta.originalClass), meta
      };
      const liveClass = currentCoinClass(item);
      const liveRegs = effectiveCoinRegs(item);
      if ((kind === 'pickup' && liveClass === 'Pickup_MissionGoal')
        || (kind === 'barrel' && isMissionGoalBarrel(liveClass))
        || (kind === 'totem' && totemState(liveRegs) === 'red')) currentRed++;
      candidates.push(item);
    }
  }
  const normalBarrel = normalBarrelForRoot(root, candidates);
  const mandatoryRed = candidates.filter(item => item.mandatoryRed);
  return { candidates, excluded, unsafeExistingRed, currentRed, unknownTotems, normalBarrel, mandatoryRed: mandatoryRed.length };
}
function collectHuntEnemies(root, levelIds, levels) {
  const enemies = [], counts = Object.create(null), excluded = [];
  for (const id of levelIds) {
    const level = levels.get(id), linkedRanx = id === '10-01' ? enemyGeneratorTargets(level) : null;
    for (const entity of level.entities) {
      const name = String(entity.n || '');
      if (HUNT_IGNORED_CLASSES.has(name)) {
        excluded.push({ level: id, index: entity.i, name, reason: 'class is an environmental, wildlife or turret prop and is not counted for Hunt objectives' });
        continue;
      }
      if (!HUNT_ENEMY_CLASS.test(name)) continue;
      if (id === '10-01' && name === 'Ranx' && !linkedRanx.has(entity.i)) {
        excluded.push({ level: id, index: entity.i, name, reason: '10-01 breakable-platform Ranx are not part of the EnemyGenerator-linked hunt list' });
        continue;
      }
      enemies.push({ level: id, wad: level.wad, index: entity.i, name });
      counts[name] = (counts[name] || 0) + 1;
    }
  }
  enemies.sort((a, b) => a.level.localeCompare(b.level, undefined, { numeric: true }) || a.index - b.index);
  return { enemies, counts, excluded };
}
function slotInfo(record, slot) {
  const typeReg = slot === 1 ? 3 : 6, valueReg = typeReg + 1;
  return { slot, typeReg, valueReg, type: Number(record.sensei.regs[typeReg]) >>> 0, value: Number(record.sensei.regs[valueReg]) >>> 0 };
}

export function scanReplayObjectiveRandomizer({ Viewer, EC, getWad, project = {}, missionRecords = [], instanceReader = instances, onProgress = () => {} } = {}) {
  const { levels, errors, duplicateIds } = makeLevelMap({ Viewer, EC, getWad, instanceReader, onProgress });
  const records = Array.isArray(missionRecords) ? missionRecords : [];
  const roots = new Map(), senseiTargets = [], excluded = [], warnings = [...errors];
  const classSources = new Map();
  for (const level of levels.values()) {
    for (const entity of level.entities) {
      if (!RED_COIN_OBJECTS.has(String(entity.n || '')) || classSources.has(String(entity.n))) continue;
      const data = readRegs(level, entity);
      if (data) classSources.set(String(entity.n), { wad: level.wad, volume: level.volume, name: String(entity.n), ninit: data.cls.ninit, templateRegs: data.regs.slice() });
    }
  }
  // Forest volumes define BarrelWithMissionGoalPickupForest in the LCS class
  // table even though no retail instance uses it. It has no init registers,
  // so a class-table donor is sufficient for the normal class-import path.
  for (const level of levels.values()) {
    for (const cls of level.S?.w?.classes || []) {
      const name = String(cls?.name || '');
      if (name !== FOREST_MISSION_GOAL_BARREL || classSources.has(name) || Number(cls.ninit) !== 0) continue;
      classSources.set(name, { wad: level.wad, volume: level.volume, name, ninit: 0, templateRegs: [] });
    }
  }
  for (const record of records) {
    const root = String(record?.door?.target || '');
    if (!/^\d{2}-\d{2}$/.test(root)) continue;
    if (root === '20-12') { excluded.push({ level: root, reason: '20-12 is a special high-score level and is completely excluded from replay-objective randomization' }); continue; }
    if (!roots.has(root)) {
      roots.set(root, { target: root, levels: [], missingStreams: [], invalidStreams: [], redCoin: false, hunt: null, coins: null });
    }
    const rootRecord = roots.get(root);
    rootRecord.records = rootRecord.records || [];
    rootRecord.records.push(record);
    const slots = [slotInfo(record, 1), slotInfo(record, 2)];
    for (const slot of slots) {
      if (slot.type === 1 || slot.type === 2 || slot.type === 3 || slot.type === 4) {
        senseiTargets.push({ root, wad: record.wad, index: record.sensei.index, sensei: record.sensei, senseiMod: snapshotReplayMod(modFor(project, record.wad, record.sensei.index)), r9: record.sensei.r9 || null, slot });
      }
      if (slot.type === 4) rootRecord.redCoin = true;
    }
  }
  let rootScanIndex = 0;
  for (const rootRecord of roots.values()) {
    onProgress({ stage: 'Checking streamed objective groups', current: ++rootScanIndex, total: roots.size, label: rootRecord.target });
    {
      const closure = streamClosure(rootRecord.target, levels);
      rootRecord.levels = closure.levels;
      rootRecord.missingStreams = closure.missing;
      rootRecord.invalidStreams = closure.invalid;
    }
    if (rootRecord.missingStreams.length) warnings.push(rootRecord.target + ': stream target(s) not loaded: ' + rootRecord.missingStreams.join(', '));
    if (rootRecord.invalidStreams.length) warnings.push(rootRecord.target + ': ' + rootRecord.invalidStreams.length + ' StreamNextArea / SetNextArea reference(s) could not be resolved to an NN-NN level ID');
    if (rootRecord.levels.length) {
      rootRecord.hunt = collectHuntEnemies(rootRecord.target, rootRecord.levels, levels);
      // Collect coin-capable positions for every replay destination. A level may
      // receive Red Coins after mission-type randomization even when retail did
      // not originally assign that objective there.
      rootRecord.coins = collectCoinCandidates(rootRecord.target, rootRecord.levels, levels, project);
      const donorMissing = [];
      const normalBarrel = rootRecord.coins.normalBarrel;
      for (const item of rootRecord.coins.candidates) {
        const possible = item.kind === 'pickup'
          ? (item.originalClass === 'Pickup_MissionGoal' ? ['Pickup'] : ['Pickup_MissionGoal'])
          : item.kind === 'barrel'
            ? (isMissionGoalBarrel(item.originalClass) ? [normalBarrel] : [missionGoalBarrelForRoot(rootRecord.target)]) : [];
        for (const desired of possible) if (desired && !classSources.has(desired)) donorMissing.push(desired);
      }
      rootRecord.coins.donorMissing = [...new Set(donorMissing)];
      if (donorMissing.length) warnings.push(rootRecord.target + ': missing potential coin class donor(s): ' + rootRecord.coins.donorMissing.join(', '));
      if (rootRecord.coins.unsafeExistingRed.length) warnings.push(rootRecord.target + ': red-coin object(s) are locked by existing edits or links; exact 11-coin validation is blocked');
      if (rootRecord.redCoin && rootRecord.coins.candidates.length < 11) warnings.push(rootRecord.target + ': only ' + rootRecord.coins.candidates.length + ' safe coin-capable object(s) are available; needs 11');
    }
  }
  for (const target of senseiTargets) {
    if (target.slot.type === 2 && target.slot.value > 0 && !(target.r9?.tableOff && target.r9?.textSlots?.length === 5)) {
      warnings.push(target.root + ': high-score value skipped because its five-language R9 label table is not safely writable');
    }
  }
  senseiTargets.sort((a, b) => a.wad.localeCompare(b.wad) || a.index - b.index || a.slot.slot - b.slot.slot);
  onProgress({ stage: 'Objective scan complete', current: 1, total: 1, label: roots.size + ' replay destinations' });
  return {
    roots: [...roots.values()].sort((a, b) => a.target.localeCompare(b.target, undefined, { numeric: true })),
    senseiTargets, classSources, levels, errors, warnings, excluded, duplicateIds,
    excludedSpecialLevels: ['20-12'],
    ready: errors.length === 0 && records.length > 0 && roots.size > 0 && ![...roots.values()].some(root => root.missingStreams.length || root.invalidStreams.length)
  };
}

function originalSenseiRegister(target, reg) {
  const mod = target.senseiMod;
  const marker = mod?.replayObjective?.kind === 'sensei' ? mod.replayObjective : null;
  const base = marker?.baseValues && marker.baseValues[String(reg)];
  const current = target.sensei?.regs?.[reg] ?? (reg === target.slot.valueReg ? target.slot.value : target.slot.type);
  return validRegister(Number(base)) ? Number(base) >>> 0 : (Number(current) >>> 0);
}
function originalSenseiValue(target, reg) { return originalSenseiRegister(target, reg); }
function randomizedObjectiveValue(baseValue, rng) {
  const factor = 0.9 + rng() * 0.2;
  const newValue = Math.max(1, Math.round(Number(baseValue) * factor));
  return { baseValue: Number(baseValue) >>> 0, newValue, variance: Math.round((newValue / Number(baseValue) - 1) * 1000) / 10 };
}
function uniqueRootSenseiSlots(scan, root) {
  const seen = new Set();
  return scan.senseiTargets.filter(target => target.root === root).filter(target => {
    const key = target.wad + '#' + target.sensei.index + ':' + target.slot.slot;
    if (seen.has(key)) return false; seen.add(key); return true;
  }).sort((a, b) => a.slot.slot - b.slot.slot);
}

function buildCoinChangesForRoot(root, coin, redActive, rng, classSources) {
  const changes = [], blocked = [];
  if (!coin) return { changes, blocked: ['no coin-capable object scan is available'], selected: [] };
  if (redActive && (coin.candidates.length < 11 || coin.unsafeExistingRed.length)) {
    return { changes, blocked: ['could not guarantee exactly 11 safe red-coin positions'], selected: [] };
  }
  const selected = new Set(redActive
    ? shuffle(coin.candidates, rng).slice(0, 11).map(item => item.key)
    : []);
  for (const item of coin.candidates) {
    const red = selected.has(item.key);
    let desiredClass = item.originalClass;
    let desiredRegs = null;
    if (item.kind === 'pickup') {
      desiredClass = red ? 'Pickup_MissionGoal'
        : (item.originalClass === 'Pickup_MissionGoal' ? 'Pickup' : item.originalClass);
    } else if (item.kind === 'barrel') {
      desiredClass = red ? missionGoalBarrelForRoot(root)
        : (isMissionGoalBarrel(item.originalClass) ? coin.normalBarrel : item.originalClass);
    } else if (item.kind === 'totem') {
      desiredRegs = totemRegsForRedFlag(item, red);
    }
    const donor = classSources instanceof Map ? classSources.get(desiredClass) : classSources?.[desiredClass];
    if (desiredClass !== item.originalClass && !donor?.wad) blocked.push('missing class donor for ' + desiredClass + ' (' + item.level + ' #' + item.index + ')');
    changes.push({ ...item, red, desiredClass, desiredRegs,
      targetTemplateRegs: desiredClass !== item.originalClass ? (donor?.templateRegs || []) : null,
      normalBarrelClass: coin.normalBarrel });
  }
  return { changes, blocked: [...new Set(blocked)], selected: [...selected] };
}

function missionTypeAssignmentForRoot(scan, root, rng) {
  const slots = uniqueRootSenseiSlots(scan, root.target);
  if (!slots.length) return { error: 'no uniquely paired Sensei objective slots were found' };
  const coin = root.coins;
  if (coin?.unsafeExistingRed?.length) {
    return { error: 'one or more existing mission-goal coin objects cannot be safely rewritten, so mission types are left unchanged' };
  }
  const coinReady = !!coin && coin.candidates.length >= 11 && !coin.donorMissing?.length;
  const huntCount = root.hunt?.enemies?.length || 0;
  const oldTime = slots.map(target => ({ target, type: originalSenseiRegister(target, target.slot.typeReg), value: originalSenseiRegister(target, target.slot.valueReg) }))
    .find(item => item.type === 1 && item.value > 0);
  const oldHunt = slots.map(target => ({ target, type: originalSenseiRegister(target, target.slot.typeReg), value: originalSenseiRegister(target, target.slot.valueReg) }))
    .find(item => item.type === 3 && item.value > 0);
  const oldScore = slots.map(target => ({ target, type: originalSenseiRegister(target, target.slot.typeReg), value: originalSenseiRegister(target, target.slot.valueReg) }))
    .find(item => item.type === 2 && item.value > 0 && targetHasWritableScoreTable(item.target));
  const timeBaseline = STANDARD_TIME_BASELINES_SECONDS[root.target] ?? oldTime?.value ?? null;
  const huntBaseline = oldHunt?.value ?? (huntCount > 3 ? huntCount - 3 : null);
  const eligibleTypes = [];
  if (Number.isInteger(timeBaseline) && timeBaseline > 0) eligibleTypes.push(1);
  if (Number.isInteger(huntBaseline) && huntBaseline > 0) eligibleTypes.push(3);
  if (coinReady) eligibleTypes.push(4);
  if (oldScore) eligibleTypes.push(2);
  if (eligibleTypes.length < slots.length) {
    return { error: 'only ' + eligibleTypes.length + ' safe mission type(s) are available for ' + slots.length + ' objective slots', eligibleTypes };
  }

  // Choose without replacement so the two replay objectives on a level can
  // never receive the same mission type (and therefore cannot spawn 22 coins).
  const chosenTypes = shuffle(eligibleTypes, rng).slice(0, slots.length);
  let targetTypePairs;
  if (chosenTypes.includes(2)) {
    // The high-score number and its five-language dialogue table belong to the
    // original score Sensei slot. Keep them paired instead of moving type 2 to
    // a different Sensei instance which may not own a writable R9 table.
    const scoreSlot = slots.find(target => oldScore
      && target.wad === oldScore.target.wad
      && target.sensei.index === oldScore.target.sensei.index
      && target.slot.slot === oldScore.target.slot.slot);
    if (!scoreSlot || !targetHasWritableScoreTable(scoreSlot)) {
      return { error: 'the existing high-score slot does not have a safe five-language label table', eligibleTypes };
    }
    const remainingSlots = shuffle(slots.filter(target => target !== scoreSlot), rng);
    const remainingTypes = shuffle(chosenTypes.filter(type => type !== 2), rng);
    targetTypePairs = [{ target: scoreSlot, newType: 2 }, ...remainingSlots.map((target, index) => ({ target, newType: remainingTypes[index] }))];
  } else {
    const targetSlots = shuffle(slots, rng);
    targetTypePairs = targetSlots.map((target, index) => ({ target, newType: chosenTypes[index] }));
  }
  const assignments = [];
  for (const { target, newType } of targetTypePairs) {
    const baseType = originalSenseiRegister(target, target.slot.typeReg);
    const baseSlotValue = originalSenseiRegister(target, target.slot.valueReg);
    let newValue = 0, baseValue = 0, variance = 0, textEdits = [];
    if (newType === 1) {
      const rolled = randomizedObjectiveValue(timeBaseline, rng);
      ({ baseValue, newValue, variance } = rolled);
    } else if (newType === 2) {
      baseValue = oldScore.value;
      const rolled = randomizedObjectiveValue(baseValue, rng);
      ({ baseValue, newValue, variance } = rolled);
      const r9 = target.r9;
      textEdits = r9.textSlots.map((slotOffset, language) => ({
        slot: slotOffset, owner: r9.tableOff, ownerKind: 'data', allowEmptyPointer: true,
        value: formatMissionScore(newValue, language)
      }));
    } else if (newType === 3) {
      baseValue = oldHunt ? oldHunt.value : huntBaseline;
      newValue = baseValue;
    } else if (newType === 4) {
      baseValue = 10; newValue = 10;
    }
    assignments.push({ root: root.target, wad: target.wad, index: target.sensei.index,
      slot: target.slot.slot, typeReg: target.slot.typeReg, valueReg: target.slot.valueReg,
      baseType, newType, baseSlotValue, baseValue, newValue, variance, textEdits,
      typeName: ({ 1: 'Beat the clock', 2: 'Beat the highscore', 3: 'Hunt the enemies', 4: 'Find the red coinage' })[newType],
      targetOrigin: newType === 1 ? (STANDARD_TIME_BASELINES_SECONDS[root.target] != null ? 'standard completion' : 'existing game value')
        : newType === 2 ? 'existing game value'
          : newType === 3 ? (oldHunt ? 'existing game value' : 'eligible enemy count minus 3') : '10 red coins / 11 placements' });
  }
  return { assignments, eligibleTypes, timeBaseline, oldTime, oldHunt, oldScore, huntCount, coinReady };
}

function targetHasWritableScoreTable(target) {
  return !!(target?.r9?.tableOff && Array.isArray(target.r9.textSlots) && target.r9.textSlots.length === 5);
}

export function createReplayObjectivePlan(scan, seed = '', { randomizeMissionTypes = false } = {}) {
  if (!scan || !Array.isArray(scan.roots) || !Array.isArray(scan.senseiTargets)) throw new Error('scan replay objectives before generating');
  if (!scan.ready) throw new Error('all destination streams must be loaded and readable before generating replay-objective changes');
  const rng = seededRandom(seed || 'i-ninja-replay-objectives-default');
  const coinChanges = [], huntChanges = [], scalarChanges = [], missionTypeChanges = [], rootSummaries = [], blocked = [];
  for (const root of scan.roots) {
    const summary = { target: root.target, streams: root.levels.length, redCoin: null, hunt: null, missionTypes: [] };
    if (root.target === '20-12') { summary.excluded = 'special high-score level'; rootSummaries.push(summary); continue; }

    if (randomizeMissionTypes) {
      const assignment = missionTypeAssignmentForRoot(scan, root, rng);
      if (assignment.error) {
        blocked.push(root.target + ': mission types were not randomized: ' + assignment.error);
        summary.missionTypes = { blocked: true, eligibleTypes: assignment.eligibleTypes || [] };
        rootSummaries.push(summary);
        continue;
      }
      missionTypeChanges.push(...assignment.assignments);
      summary.missionTypes = assignment.assignments.map(item => ({ slot: item.slot, type: item.newType, name: item.typeName, value: item.newValue, origin: item.targetOrigin }));

      const usesRedCoins = assignment.assignments.some(item => item.newType === 4);
      const coinPlan = buildCoinChangesForRoot(root, root.coins, usesRedCoins, rng, scan.classSources);
      if (coinPlan.blocked.length) {
        blocked.push(root.target + ': ' + coinPlan.blocked.join('; '));
        // Remove the invalid objective-type writes for this root. Do not leave a
        // Sensei asking for red coins unless all eleven placements can be built.
        for (const item of assignment.assignments) missionTypeChanges.splice(missionTypeChanges.indexOf(item), 1);
        summary.missionTypes = { blocked: true, reason: coinPlan.blocked.join('; ') };
        rootSummaries.push(summary);
        continue;
      }
      coinChanges.push(...coinPlan.changes);
      summary.redCoin = usesRedCoins
        ? { blocked: false, candidates: root.coins.candidates.length, before: root.coins.currentRed, after: 11, objectiveTarget: 10, selected: coinPlan.selected }
        : { blocked: false, candidates: root.coins?.candidates.length || 0, before: root.coins?.currentRed || 0, after: 0, objectiveTarget: null, selected: [] };

      const huntAssignment = assignment.assignments.find(item => item.newType === 3);
      if (huntAssignment) {
        summary.hunt = { oldTargets: assignment.oldHunt ? [assignment.oldHunt.value] : [],
          preserved: !!assignment.oldHunt, generated: !assignment.oldHunt,
          enemyCount: assignment.huntCount, goal: huntAssignment.newValue,
          safetyBuffer: assignment.oldHunt ? 0 : 3,
          counts: Object.fromEntries(Object.entries(root.hunt?.counts || {}).sort((a, b) => a[0].localeCompare(b[0]))) };
      } else {
        summary.hunt = root.hunt ? { preserved: false, enemyCount: assignment.huntCount, notAssigned: true,
          counts: Object.fromEntries(Object.entries(root.hunt.counts).sort((a, b) => a[0].localeCompare(b[0]))) } : null;
      }
      // Keep the successfully planned root in the preview/report. Previously
      // this branch continued without pushing it, so the UI showed
      // "32 objective slots assigned across 0 levels" and 0 Red Coin levels
      // even though missionTypeChanges and coinChanges were populated.
      rootSummaries.push(summary);
      continue;
    }

    // Compatibility mode: keep retail mission types as authored, and only
    // shuffle the object placements / scalar values for their existing types.
    if (root.redCoin) {
      const coin = root.coins;
      if (!coin || coin.candidates.length < 11 || coin.unsafeExistingRed.length || coin.donorMissing?.length) {
        blocked.push(root.target + ': could not guarantee exactly 11 red coins from safe objects');
        summary.redCoin = { blocked: true, candidates: coin?.candidates.length || 0, current: coin?.currentRed || 0, donorMissing: coin?.donorMissing || [] };
      } else {
        const mandatory = coin.candidates.filter(item => item.mandatoryRed);
        if (mandatory.length > 11) {
          blocked.push(root.target + ': ' + mandatory.length + ' existing mission-goal barrels are fixed as red coins, more than the 11-coin limit');
          summary.redCoin = { blocked: true, candidates: coin.candidates.length, current: coin.currentRed, mandatory: mandatory.length };
          rootSummaries.push(summary);
          continue;
        }
        const mandatoryKeys = new Set(mandatory.map(item => item.key));
        const optional = coin.candidates.filter(item => !mandatoryKeys.has(item.key));
        const selected = new Set([...mandatoryKeys, ...shuffle(optional, rng).slice(0, 11 - mandatory.length).map(item => item.key)]);
        for (const item of coin.candidates) {
          const red = selected.has(item.key);
          let desiredClass = item.originalClass, regs = null;
          if (item.kind === 'pickup') desiredClass = red ? 'Pickup_MissionGoal' : 'Pickup';
          else if (item.kind === 'barrel') desiredClass = red ? missionGoalBarrelForRoot(root.target) : item.originalClass;
          else if (item.kind === 'totem') regs = totemRegsForRedFlag(item, red);
          const donor = scan.classSources instanceof Map ? scan.classSources.get(desiredClass) : scan.classSources?.[desiredClass];
          coinChanges.push({ ...item, red, desiredClass, desiredRegs: regs,
            targetTemplateRegs: desiredClass !== item.originalClass ? (donor?.templateRegs || []) : null });
        }
        summary.redCoin = { blocked: false, candidates: coin.candidates.length, before: coin.currentRed, after: 11, objectiveTarget: 10, selected: [...selected] };
      }
    }
    if (root.hunt) {
      const slotTargets = scan.senseiTargets.filter(target => target.root === root.target && target.slot.type === 3);
      const counts = Object.fromEntries(Object.entries(root.hunt.counts).sort((a, b) => a[0].localeCompare(b[0])));
      summary.hunt = { oldTargets: slotTargets.map(target => target.slot.value), preserved: slotTargets.length > 0,
        enemyCount: root.hunt.enemies.length, counts };
    }
    rootSummaries.push(summary);
  }
  if (!randomizeMissionTypes) {
    for (const target of scan.senseiTargets) {
      if (target.root === '20-12') continue;
      const { type, value, valueReg } = target.slot;
      if ((type !== 1 && type !== 2) || value <= 0) continue;
      if (type === 2 && !targetHasWritableScoreTable(target)) {
        blocked.push(target.root + ': high-score value R' + valueReg + ' skipped because its R9 label table is not safely writable');
        continue;
      }
      const baseValue = originalSenseiValue(target, valueReg);
      if (!baseValue) continue;
      const rolled = randomizedObjectiveValue(baseValue, rng);
      const textEdits = type === 2 ? target.r9.textSlots.map((slotOffset, language) => ({
        slot: slotOffset, owner: target.r9.tableOff, ownerKind: 'data', allowEmptyPointer: true,
        value: formatMissionScore(rolled.newValue, language)
      })) : [];
      scalarChanges.push({ root: target.root, wad: target.wad, index: target.sensei.index, register: valueReg,
        type, slot: target.slot.slot, ...rolled, textEdits });
    }
  }
  const plannedSenseiKeys = new Set([...huntChanges, ...scalarChanges, ...missionTypeChanges].map(item => item.wad + '#' + item.index));
  const senseiChecksByKey = new Map();
  for (const target of scan.senseiTargets) {
    const key = target.wad + '#' + target.index;
    if (!plannedSenseiKeys.has(key) || senseiChecksByKey.has(key)) continue;
    const mod = target.senseiMod;
    senseiChecksByKey.set(key, {
      wad: target.wad, index: target.index, root: target.root,
      state: { regs: clone(mod?.regs || {}), texts: clone(mod?.texts || {}), replayObjective: clone(mod?.replayObjective || null) }
    });
  }
  const senseiChecks = [...senseiChecksByKey.values()];
  return { seed: String(seed || ''), randomizeMissionTypes, coinChanges, huntChanges, scalarChanges, missionTypeChanges, rootSummaries, blocked, senseiChecks,
    counts: { redCoins: coinChanges.filter(item => item.red).length, coinObjects: coinChanges.length,
      huntTargets: huntChanges.length, timedOrScoreTargets: scalarChanges.length,
      missionTypes: missionTypeChanges.length, coinEdits: coinChanges.filter(coinItemNeedsWrite).length } };
}

function restoreWads(project, snapshots) {
  project.wads = project.wads || {};
  for (const [wad, snapshot] of snapshots) {
    if (!snapshot.existed) delete project.wads[wad];
    else project.wads[wad] = clone(snapshot.value);
  }
}
function coinItemNeedsWrite(item) {
  const baselineRegs = item.originalRegs || [];
  const currentClass = item.meta?.previousDesiredClass || item.originalClass;
  const currentRegOverride = item.meta?.mod?.regs || {};
  const sameClass = item.desiredClass === currentClass;
  const sameTotem = !item.desiredRegs || item.desiredRegs.every((value, index) => Number(currentRegOverride[String(index)] ?? baselineRegs[index]) === value);
  return !sameClass || !sameTotem || !!(item.meta?.previousDesiredClass && item.meta.previousDesiredClass !== item.originalClass);
}

function registerOverridesForClassChange(item, desiredClass) {
  const originalOverrides = clone(item.originalModRegs || {});
  if (desiredClass === item.originalClass) return originalOverrides;
  // Class swaps can resize an instance init block in editor-core. Apply a
  // known donor template for the destination class so Pickup/barrel defaults
  // are valid when mission-goal variants are promoted or demoted.
  const template = Array.isArray(item.targetTemplateRegs) ? item.targetTemplateRegs : [];
  const result = {};
  for (let index = 0; index < template.length; index++) result[String(index)] = Number(template[index]) >>> 0;
  return result;
}

function* applyReplayObjectivePlanSteps(project, plan, { getWad, EC, ensureClass, invalidateClassChecks = () => {}, classSources } = {}) {
  if (!project || typeof project !== 'object') throw new Error('an open project is required');
  if (!plan || !Array.isArray(plan.coinChanges) || !Array.isArray(plan.huntChanges) || !Array.isArray(plan.scalarChanges)) throw new Error('a generated replay-objective plan is required');
  const coinChanges = plan.coinChanges;
  const missionTypeChanges = Array.isArray(plan.missionTypeChanges) ? plan.missionTypeChanges : [];
  const allWrites = [...coinChanges.map(item => ({ wad: item.wad, index: item.index })),
    ...plan.huntChanges.map(item => ({ wad: item.wad, index: item.index })),
    ...plan.scalarChanges.map(item => ({ wad: item.wad, index: item.index })),
    ...missionTypeChanges.map(item => ({ wad: item.wad, index: item.index }))];
  if (!allWrites.length) throw new Error('the generated plan contains no safe replay-objective changes');
  const targetWads = [...new Set(allWrites.map(item => item.wad))];
  const beforeWads = new Map();
  for (let index = 0; index < targetWads.length; index++) {
    const wad = targetWads[index];
    beforeWads.set(wad, {
      existed: !!(project.wads && Object.prototype.hasOwnProperty.call(project.wads, wad)),
      value: project.wads && project.wads[wad] ? clone(project.wads[wad]) : undefined
    });
    yield { stage: 'Snapshotting objective levels', current: index + 1, total: targetWads.length, label: wad };
  }
  const beforeDependencies = clone(project.dependencies || null);
  try {
    // Background scans run while the UI remains interactive. Reject a stale
    // plan before it can overwrite any project edits made after the scan.
    let checkedCoins = 0;
    for (const item of coinChanges) {
      if (coinItemNeedsWrite(item)) {
        const current = modFor(project, item.wad, item.index);
        const expected = item.meta?.mod || null;
        const coinState = mod => ({ classAlias: mod?.classAlias ?? null, regs: mod?.regs || {}, replayObjective: mod?.replayObjective || null });
        if (!sameSnapshot(coinState(current), coinState(expected))) {
          throw `${item.root} coin object #${item.index} changed after the scan; scan again before applying`;
        }
      }
      checkedCoins++;
      if (checkedCoins % 120 === 0 || checkedCoins === coinChanges.length) {
        yield { stage: 'Checking Pickup/barrel/Totem snapshots', current: checkedCoins, total: coinChanges.length, label: item.root };
      }
    }
    const senseiChecks = plan.senseiChecks || [];
    for (let index = 0; index < senseiChecks.length; index++) {
      const check = senseiChecks[index];
      const current = modFor(project, check.wad, check.index);
      const currentState = { regs: current?.regs || {}, texts: current?.texts || {}, replayObjective: current?.replayObjective || null };
      if (!sameSnapshot(currentState, check.state)) {
        throw `${check.root || check.wad} Sensei_MissionSelect #${check.index} changed after the scan; scan again before applying`;
      }
      if ((index + 1) % 60 === 0 || index + 1 === senseiChecks.length) {
        yield { stage: 'Checking Sensei objective snapshots', current: index + 1, total: senseiChecks.length, label: check.root || check.wad };
      }
    }
    if (coinChanges.length && typeof ensureClass !== 'function') throw new Error('class import service is not available');

    const importTasks = new Map();
    for (const item of coinChanges) {
      if (item.desiredClass === item.originalClass) continue;
      const targetKey = item.wad + '|' + item.desiredClass;
      if (!importTasks.has(targetKey)) importTasks.set(targetKey, item);
    }
    const aliasMap = new Map();
    let importedCount = 0;
    for (const [targetKey, item] of importTasks) {
      const sources = classSources || plan.classSources;
      const donor = sources instanceof Map ? sources.get(item.desiredClass) : sources?.[item.desiredClass];
      if (!donor?.wad) throw new Error(item.root + ': no loaded donor source for ' + item.desiredClass);
      const reason = ensureClass(item.wad, donor.wad, item.desiredClass);
      if (reason) throw new Error(item.wad + ': could not import ' + item.desiredClass + ' from ' + donor.wad + ': ' + reason);
      const operations = project.wads?.[item.wad]?.classes || [];
      const op = operations.find(value => value?.from?.w === donor.wad && value?.from?.name === item.desiredClass);
      const variant = op && (op.variants || []).find(value => value && value.name === item.desiredClass);
      aliasMap.set(targetKey, variant?.alias || item.desiredClass);
      importedCount++;
      yield { stage: 'Importing pickup/barrel classes', current: importedCount, total: importTasks.size, label: item.wad + ' · ' + item.desiredClass };
    }

    const changedEntities = new Map();
    const writeCoin = item => {
      const mod = ensureMod(project, item.wad, item.index);
      const prior = mod.replayObjective?.kind === 'coin' ? mod.replayObjective : null;
      const baselineClass = prior?.originalClass || item.originalClass;
      const baselineRegs = Array.isArray(prior?.originalRegs) ? prior.originalRegs.slice() : item.originalRegs.slice();
      const baselineModRegs = prior?.originalModRegs && typeof prior.originalModRegs === 'object'
        ? clone(prior.originalModRegs) : clone(item.originalModRegs || {});
      const baselineAlias = prior ? (prior.originalClassAlias ?? null) : (item.originalClassAlias ?? null);
      mod.replayObjective = {
        version: 1, kind: 'coin', originalClass: baselineClass, originalRegs: baselineRegs,
        originalModRegs: baselineModRegs, originalClassAlias: baselineAlias, desiredClass: item.desiredClass
      };
      if (item.desiredClass === baselineClass) {
        if (baselineAlias) mod.classAlias = baselineAlias;
        else delete mod.classAlias;
      } else {
        mod.classAlias = aliasMap.get(item.wad + '|' + item.desiredClass) || item.desiredClass;
      }
      const nextRegs = item.desiredRegs
        ? { ...baselineModRegs, '0': item.desiredRegs[0], '1': item.desiredRegs[1], '2': item.desiredRegs[2] }
        : registerOverridesForClassChange({ ...item, originalClass: baselineClass, originalModRegs: baselineModRegs }, item.desiredClass);
      mod.regs = nextRegs;
      if (!Object.keys(mod.regs).length) delete mod.regs;
      changedEntities.set(item.wad + '#' + item.index, { level: item.level, index: item.index, class: item.desiredClass, red: item.red });
    };
    let writtenCoins = 0;
    for (const item of coinChanges) {
      if (coinItemNeedsWrite(item)) writeCoin(item);
      writtenCoins++;
      if (writtenCoins % 100 === 0 || writtenCoins === coinChanges.length) {
        yield { stage: 'Applying pickup/barrel/Totem changes', current: writtenCoins, total: coinChanges.length, label: item.level + ' · #' + item.index };
      }
    }

    const writeSensei = item => {
      const mod = ensureMod(project, item.wad, item.index);
      const prior = mod.replayObjective?.kind === 'sensei' ? mod.replayObjective : null;
      const baseValues = prior?.baseValues ? clone(prior.baseValues) : {};
      if (baseValues[String(item.register)] === undefined) baseValues[String(item.register)] = item.baseValue ?? item.oldValue;
      mod.replayObjective = { version: 1, kind: 'sensei', baseValues };
      mod.regs = mod.regs || {};
      mod.regs[String(item.register)] = item.newValue >>> 0;
      for (const text of item.textEdits || []) {
        mod.texts = mod.texts || {};
        mod.texts[String(text.slot)] = { owner: text.owner, slot: text.slot, ownerKind: text.ownerKind || 'data', allowEmptyPointer: !!text.allowEmptyPointer, value: text.value };
      }
    };
    const senseiWrites = [...plan.huntChanges, ...plan.scalarChanges];
    let writtenSensei = 0;
    for (const item of senseiWrites) {
      writeSensei(item);
      writtenSensei++;
      if (writtenSensei % 60 === 0 || writtenSensei === senseiWrites.length) {
        yield { stage: 'Applying Hunt and time/high-score targets', current: writtenSensei, total: senseiWrites.length, label: item.root };
      }
    }
    const missionRegisterWrites = missionTypeChanges.length * 2;
    let writtenMissionRegisters = 0;
    for (const item of missionTypeChanges) {
      writeSensei({ wad: item.wad, index: item.index, register: item.typeReg, baseValue: item.baseType, newValue: item.newType, textEdits: [] });
      writtenMissionRegisters++;
      if (writtenMissionRegisters % 40 === 0) {
        yield { stage: 'Applying mission-type registers', current: writtenMissionRegisters, total: missionRegisterWrites, label: item.root };
      }
      writeSensei({ wad: item.wad, index: item.index, register: item.valueReg, baseValue: item.baseSlotValue, newValue: item.newValue, textEdits: item.textEdits || [] });
      writtenMissionRegisters++;
      if (writtenMissionRegisters % 40 === 0 || writtenMissionRegisters === missionRegisterWrites) {
        yield { stage: 'Applying mission-type registers', current: writtenMissionRegisters, total: missionRegisterWrites, label: item.root };
      }
    }

    const afterWads = new Map();
    const afterWadsJson = new Map();
    for (let index = 0; index < targetWads.length; index++) {
      const wad = targetWads[index];
      const value = clone(project.wads?.[wad] || null);
      afterWads.set(wad, value);
      afterWadsJson.set(wad, JSON.stringify(value));
      yield { stage: 'Finalising undo snapshots', current: index + 1, total: targetWads.length, label: wad };
    }
    const beforeDependenciesJson = JSON.stringify(beforeDependencies);
    const afterDependencies = clone(project.dependencies || null);
    const afterDependenciesJson = JSON.stringify(afterDependencies);
    let undone = false;
    invalidateClassChecks();
    return {
      appliedCoins: coinChanges.filter(item => changedEntities.has(item.wad + '#' + item.index)).length,
      appliedHuntTargets: plan.huntChanges.length,
      appliedTimeOrScoreTargets: plan.scalarChanges.length + missionTypeChanges.filter(item => item.newType === 1 || item.newType === 2).length,
      appliedMissionTypeSlots: missionTypeChanges.length,
      levels: targetWads.length,
      undo() {
        if (undone) return false;
        for (const wad of targetWads) {
          const exists = !!(project.wads && Object.prototype.hasOwnProperty.call(project.wads, wad));
          const current = exists ? JSON.stringify(project.wads[wad]) : JSON.stringify(null);
          if (current !== afterWadsJson.get(wad)) return false;
        }
        if (JSON.stringify(project.dependencies || null) !== afterDependenciesJson) return false;
        restoreWads(project, beforeWads);
        if (beforeDependencies === null) delete project.dependencies;
        else project.dependencies = clone(beforeDependencies);
        undone = true; invalidateClassChecks();
        return true;
      }
    };
  } catch (error) {
    restoreWads(project, beforeWads);
    if (beforeDependencies === null) delete project.dependencies;
    else project.dependencies = clone(beforeDependencies);
    invalidateClassChecks();
    throw error;
  }
}

export function applyReplayObjectivePlan(project, plan, options = {}) {
  return drainRandomizerApplySteps(applyReplayObjectivePlanSteps(project, plan, options));
}

export function applyReplayObjectivePlanAsync(project, plan, options = {}, runtime = {}) {
  return runRandomizerApplySteps(applyReplayObjectivePlanSteps(project, plan, options), runtime);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

export function installReplayObjectiveRandomizer({ Viewer, EC, getProject, getWad, getMissionScan, summary = () => {}, instanceReader = instances, ensureClass, invalidateClassChecks = () => {}, avlOk = () => false } = {}) {
  const root = Viewer?.$('rand');
  if (!root || typeof root.insertAdjacentHTML !== 'function') return { scan: () => null, generate: () => null, apply: () => null, undo: () => false };
  root.insertAdjacentHTML('beforeend', `
    <hr style="border:0;border-top:1px solid #344;margin:22px 0 16px">
    <h2 style="margin:0 0 6px">Replay objective randomizer</h2>
    <p style="color:#9aa;margin:4px 0 10px">Scans each replay destination and every <b>StreamNextArea</b>/<b>StreamNextArea_DontStart</b>/<b>SetNextArea</b> LCS it loads. The 20-21 group also includes 20-22 through 20-27. Mission-type randomization assigns two different objectives per level: Beat the Clock, Hunt the Enemies and Red Coins (High Score is only eligible where that level already has a valid score). Red Coins use exactly 11 placed spawners for a goal of 10; existing mission-goal pickups/barrels are demoted to normal pickup/barrel classes when Red Coins are not selected. Existing Hunt targets are retained; newly generated Hunt goals use the scanned enemy count minus 3. Time Attack uses existing targets or standard-completion baselines for Chase the Fuse (2:00), Rocket Factory (5:05), Buzz Off (6:35), Crystal Cavern (10:00) and Sneak and Destroy (3:02), then seeded ±10% variation. Wildlife/turret props and 10-01 platform-break Ranx are excluded. <b>20-12 is never modified.</b></p>
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:8px 0">
      <button id="ro_scan">Scan replay objectives</button>
      <label><input id="ro_randomize_types" type="checkbox" checked> Randomize mission types (no duplicate type per level)</label>
      <label>Seed <input id="ro_seed" type="text" maxlength="80" placeholder="optional seed" style="width:150px;background:#101419;color:#ddd;border:1px solid #444"></label>
      <button id="ro_generate" disabled>Generate objective changes</button>
      <button id="ro_apply" disabled>Apply assignments and coin changes</button>
      <button id="ro_undo" disabled>Undo last apply</button>
    </div>
    <div id="ro_progress" style="display:none;margin:6px 0;padding:7px;background:#111820;border:1px solid #344;border-radius:5px"><div style="display:flex;gap:8px;align-items:center"><progress id="ro_progress_bar" max="100" value="0" style="flex:1;height:12px"></progress><button id="ro_cancel_scan">Cancel scan</button></div><div id="ro_progress_label" style="color:#9ab;font-size:11px;margin-top:4px" aria-live="polite">Preparing scan</div></div>
    <div id="ro_status" style="white-space:pre-wrap;color:#fc6;margin:7px 0">Scan MissionSelectDoors above first. Load every volume containing the replay destinations and their streamed levels, then scan replay objectives.</div>
    <div id="ro_preview" style="overflow:auto"></div>
    <details id="ro_exclusions" style="margin-top:12px"><summary style="cursor:pointer;color:#9ab">Replay-objective exclusions and scan notes</summary><div id="ro_exclusion_list" style="white-space:pre-wrap;color:#9aa;margin-top:6px"></div></details>
    <div style="margin-top:12px;color:#899;font-size:11px;line-height:1.45">When mission-type randomization is enabled, the two objective slots on each level receive distinct eligible mission types. A Red Coin assignment promotes existing pickup/barrel instances using the copied mission-goal classes; a non-Red-Coin assignment restores mission-goal variants to their base pickup/barrel classes. Each Red Coin objective remains 10 with 11 spawn positions. Class imports, register writes and target text updates are applied transactionally and can be undone before saving. Uncheck the option to retain the retail mission types and only reroll existing objective values/placements.</div>
  `);

  let scanResult = null, plan = null, scanTask = null;
  const undoStack = [];
  const status = message => { const node = Viewer.$('ro_status'); if (node) node.textContent = message; };
  function renderExclusions() {
    const node = Viewer.$('ro_exclusion_list');
    if (!node) return;
    if (!scanResult) { node.textContent = ''; return; }
    const lines = [];
    for (const item of scanResult.excluded || []) lines.push((item.level ? item.level + ': ' : '') + item.reason);
    for (const warning of scanResult.warnings || []) lines.push('warning: ' + warning);
    for (const rootInfo of scanResult.roots || []) {
      for (const item of rootInfo.coins?.excluded || []) lines.push('coin object skipped: ' + item);
      for (const item of rootInfo.hunt?.excluded || []) lines.push('enemy skipped: ' + item.level + ' #' + item.index + ' ' + item.name + ' — ' + item.reason);
    }
    node.textContent = lines.length ? lines.join('\n') : 'No skipped objects or unresolved streams.';
  }
  function renderPreview() {
    const node = Viewer.$('ro_preview');
    if (!node) return;
    if (!plan) { node.innerHTML = ''; return; }
    const byRootTypes = new Map();
    for (const item of plan.missionTypeChanges || []) {
      if (!byRootTypes.has(item.root)) byRootTypes.set(item.root, []);
      byRootTypes.get(item.root).push(item);
    }
    const rows = (plan.rootSummaries || []).map(root => {
      const red = root.redCoin ? (root.redCoin.blocked ? 'BLOCKED: ' + root.redCoin.candidates + ' candidates'
        : root.redCoin.objectiveTarget === 10 ? '11 / 10 (one spare)' : 'No red-coin objective') : 'not applicable';
      let hunt = 'not applicable';
      if (root.hunt) {
        if (root.hunt.notAssigned) hunt = 'not assigned; ' + root.hunt.enemyCount + ' eligible enemies scanned';
        else if (root.hunt.preserved) hunt = root.hunt.oldTargets.join(', ') + ' kept';
        else if (root.hunt.generated) hunt = root.hunt.goal + ' goal (' + root.hunt.enemyCount + ' enemies − 3)';
        else hunt = 'no Hunt assignment';
      }
      const types = Array.isArray(root.missionTypes) ? root.missionTypes.map(item => item.name + ' (' + item.value + ')').join(' + ')
        : (root.missionTypes?.blocked ? 'BLOCKED' : 'unchanged');
      return `<tr><td>${escapeHtml(root.target)}</td><td>${root.streams || 0}</td><td>${escapeHtml(types)}</td><td>${escapeHtml(red)}</td><td>${escapeHtml(hunt)}</td></tr>`;
    }).join('');
    const scalarItems = [
      ...plan.scalarChanges,
      ...(plan.missionTypeChanges || []).filter(item => item.newType === 1 || item.newType === 2).map(item => ({
        root: item.root, type: item.newType, baseValue: item.baseValue, newValue: item.newValue,
        variance: item.variance, targetOrigin: item.targetOrigin
      }))
    ];
    const scalarRows = scalarItems.map(item => `<tr><td>${escapeHtml(item.root)}</td><td>${item.type === 1 ? 'Time Attack' : 'High Score'}</td><td style="text-align:right">${item.baseValue}</td><td style="text-align:right">${item.newValue}</td><td>${escapeHtml(item.targetOrigin || '')}</td><td style="text-align:right">${item.variance > 0 ? '+' : ''}${item.variance}%</td></tr>`).join('');
    const huntDetailRows = (plan.rootSummaries || []).filter(root => root.hunt?.counts).map(root => `<tr><td>${escapeHtml(root.target)}</td><td>${escapeHtml(Object.entries(root.hunt.counts).map(([name, count]) => `${name}: ${count}`).join(', '))}</td></tr>`).join('');
    const blocked = plan.blocked.length ? `<p style="color:#f99">${plan.blocked.map(escapeHtml).join('<br>')}</p>` : '';
    const typeCount = (plan.missionTypeChanges || []).length;
    const assignedRoots = new Set((plan.missionTypeChanges || []).map(item => item.root));
    const assignedLevelCount = assignedRoots.size;
    const redRootsFromAssignments = new Set((plan.missionTypeChanges || []).filter(item => item.newType === 4).map(item => item.root));
    const activeRedRoots = redRootsFromAssignments.size;
    const preservedHuntCount = (plan.rootSummaries || []).filter(root => root.hunt?.preserved).length;
    const generatedHuntCount = (plan.rootSummaries || []).filter(root => root.hunt?.generated).length;
    node.innerHTML = `<div style="margin:5px 0 6px;color:#9ab;font-size:12px">Seed: ${escapeHtml(plan.seed)}. ${typeCount} objective slots planned across ${assignedLevelCount} level(s); ${activeRedRoots} Red Coin objective(s) with 11 / 10 placements; ${preservedHuntCount} existing Hunt target(s) preserved; ${generatedHuntCount} Hunt goal(s) generated with a safety buffer of 3; ${scalarItems.length} time/high-score target(s); ${plan.coinChanges.filter(item => item.red).length} red-coin placements planned in total.</div><p style="margin:0 0 10px;color:#fc6;font-size:12px"><b>Preview only:</b> no replay mission or pickup/barrel has changed yet. Click the <b>Apply ... mission slots + ... edits</b> button, then save the project and build the patched VOL files.</p>${blocked}<table style="border-collapse:collapse;width:min(1100px,100%);font-size:12px"><thead><tr style="color:#9ab;text-align:left"><th style="padding:5px;border-bottom:1px solid #445">Replay level</th><th style="padding:5px;border-bottom:1px solid #445">Streams</th><th style="padding:5px;border-bottom:1px solid #445">Mission types</th><th style="padding:5px;border-bottom:1px solid #445">Red coins</th><th style="padding:5px;border-bottom:1px solid #445">Hunt target</th></tr></thead><tbody>${rows}</tbody></table><details style="margin-top:9px"><summary style="cursor:pointer;color:#9ab">Hunt enemy lists by class</summary><div style="overflow:auto;margin-top:6px"><table style="border-collapse:collapse;width:100%;font-size:12px"><thead><tr style="color:#9ab;text-align:left"><th style="padding:5px;border-bottom:1px solid #445">Level</th><th style="padding:5px;border-bottom:1px solid #445">Counted enemies</th></tr></thead><tbody>${huntDetailRows}</tbody></table></div></details><details style="margin-top:9px"><summary style="cursor:pointer;color:#9ab">Time Attack / high-score baseline and variation details</summary><div style="overflow:auto;margin-top:6px"><table style="border-collapse:collapse;width:100%;font-size:12px"><thead><tr style="color:#9ab;text-align:left"><th style="padding:5px;border-bottom:1px solid #445">Level</th><th style="padding:5px;border-bottom:1px solid #445">Objective</th><th style="padding:5px;border-bottom:1px solid #445;text-align:right">Baseline</th><th style="padding:5px;border-bottom:1px solid #445;text-align:right">New target</th><th style="padding:5px;border-bottom:1px solid #445">Source</th><th style="padding:5px;border-bottom:1px solid #445;text-align:right">Variance</th></tr></thead><tbody>${scalarRows}</tbody></table></div></details>`;
  }
  const updateProgress = progress => {
    const wrap = Viewer.$('ro_progress'), bar = Viewer.$('ro_progress_bar'), label = Viewer.$('ro_progress_label');
    if (!wrap || !bar || !label) return;
    wrap.style.display = 'block';
    const total = Math.max(1, Number(progress.total) || 1), current = Math.max(0, Number(progress.current) || 0);
    bar.value = Math.max(0, Math.min(100, Math.round(current / total * 100)));
    label.textContent = (progress.stage || 'Working') + ' · ' + current + ' / ' + total + (progress.label ? ' · ' + progress.label : '');
  };
  const hideProgress = () => { const node = Viewer.$('ro_progress'); if (node) node.style.display = 'none'; };
  function cancelScan() {
    if (!scanTask) return false;
    const task = scanTask; scanTask = null; task.cancel();
    Viewer.$('ro_scan').disabled = false; hideProgress();
    status('Replay-objective scan cancelled. No project changes were made.');
    return true;
  }
  async function scan() {
    if (scanTask) return null;
    scanResult = null; plan = null;
    Viewer.$('ro_scan').disabled = true;
    Viewer.$('ro_generate').disabled = true; Viewer.$('ro_apply').disabled = true; Viewer.$('ro_apply').textContent = 'Apply assignments and coin changes'; Viewer.$('ro_undo').disabled = undoStack.length === 0;
    const mission = typeof getMissionScan === 'function' ? getMissionScan() : null;
    if (!mission?.records?.length || !mission.ready) {
      Viewer.$('ro_scan').disabled = false;
      status('Scan MissionSelectDoors above first, and load all five source volumes plus every referenced StreamNextArea / SetNextArea destination before scanning objectives.');
      return null;
    }
    status('Preparing loaded LCS files for a background objective scan…');
    const task = startRandomizerWorker({ task: 'objective-scan', Viewer, project: getProject(), payload: { missionRecords: mission.records }, onProgress: updateProgress,
      fallback: () => scanReplayObjectiveRandomizer({ Viewer, EC, getWad, project: getProject(), missionRecords: mission.records, instanceReader }) });
    scanTask = task;
    try {
      scanResult = await task.promise;
      if (scanTask !== task) return null;
      const coinRoots = scanResult.roots;
      const readyCoins = coinRoots.filter(root => root.coins && root.coins.candidates.length >= 11 && !root.coins.unsafeExistingRed.length && !root.coins.donorMissing?.length && !root.missingStreams.length && !root.invalidStreams.length).length;
      const hunts = scanResult.roots.filter(root => (root.hunt?.enemies?.length || 0) > 3).length;
      const timeSlots = scanResult.roots.filter(root => STANDARD_TIME_BASELINES_SECONDS[root.target] != null
        || scanResult.senseiTargets.some(item => item.root === root.target && item.slot.type === 1 && item.slot.value > 0)).length;
      const targetVolumes = coinRoots.flatMap(root => (root.coins?.candidates || []).map(item => item.volume).filter(Boolean));
      const donorNames = new Set(coinRoots.flatMap(root => (root.coins?.candidates || []).flatMap(item => {
        if (item.kind === 'pickup') return item.originalClass === 'Pickup_MissionGoal' ? ['Pickup'] : ['Pickup_MissionGoal'];
        if (item.kind === 'barrel') return isMissionGoalBarrel(item.originalClass)
          ? [item.level.startsWith('30-') ? 'BarrelOfPickupsForest' : item.level.startsWith('50-') ? 'BarrelOfPickupsMoon' : 'BarrelOfPickups']
          : [missionGoalBarrelForRoot(root.target)];
        return [];
      })));
      const donorVolumes = [...donorNames].map(name => scanResult.classSources.get(name)?.volume).filter(Boolean);
      const requiredAvls = [...new Set([...targetVolumes, ...donorVolumes])];
      const missingAvls = requiredAvls.filter(volume => !avlOk(volume)).map(volume => volume.replace(/\.vol$/i, '.avl'));
      const notes = [];
      if (scanResult.warnings.length) notes.push(scanResult.warnings.length + ' warning(s); inspect Exclusions and scan notes.');
      if (missingAvls.length) notes.push('Potential target/donor audio archives not loaded: ' + missingAvls.join(', ') + '.');
      status('Scanned ' + scanResult.roots.length + ' replay destination(s) and their complete StreamNextArea / SetNextArea closures. ' + readyCoins + ' level(s) have 11+ safe coin positions for a possible Red Coin assignment. ' + hunts + ' level(s) have enough eligible enemies for a Hunt goal; existing Hunt targets will be reused and new goals will use enemy count − 3. ' + timeSlots + ' level(s) have a Beat the Clock baseline, including the five supplied standard-completion times. Mission-type randomization will assign distinct types to each level’s two slots. 20-12 excluded. ' + notes.join(' '));
      Viewer.$('ro_generate').disabled = !scanResult.ready;
      renderExclusions(); renderPreview();
      return scanResult;
    } catch (error) {
      if (!error?.cancelled) { status('Replay-objective scan failed: ' + (error?.message || error)); console.error(error); }
      return null;
    } finally {
      if (scanTask === task) scanTask = null;
      hideProgress(); Viewer.$('ro_scan').disabled = false;
    }
  }

  function generate() {
    if (!scanResult || !scanResult.ready) return null;
    try {
      let seed = Viewer.$('ro_seed').value.trim();
      if (!seed) { seed = 'random-' + Math.random().toString(36).slice(2, 10) + '-' + Date.now().toString(36); Viewer.$('ro_seed').value = seed; }
      plan = createReplayObjectivePlan(scanResult, seed, { randomizeMissionTypes: !!Viewer.$('ro_randomize_types')?.checked });
      plan.classSources = scanResult.classSources;
      renderPreview();
      Viewer.$('ro_apply').disabled = !plan.coinChanges.length && !plan.huntChanges.length && !plan.scalarChanges.length && !(plan.missionTypeChanges || []).length;
      const applyMissionCount = (plan.missionTypeChanges || []).length;
      const applyObjectCount = plan.counts?.coinEdits ?? plan.coinChanges.filter(coinItemNeedsWrite).length;
      Viewer.$('ro_apply').textContent = 'Apply ' + applyMissionCount + ' mission slots + ' + applyObjectCount + ' pickup/barrel/Totem edits';
      const assignedRoots = new Set((plan.missionTypeChanges || []).map(item => item.root));
      const redRoots = new Set((plan.missionTypeChanges || []).filter(item => item.newType === 4).map(item => item.root));
      const redPlacements = (plan.coinChanges || []).filter(item => item.red).length;
      status('Generated with seed "' + seed + '": ' + (plan.missionTypeChanges || []).length + ' Sensei objective slots across ' + assignedRoots.size + ' replay level(s), including ' + redRoots.size + ' Red Coin objective(s) and ' + redPlacements + ' red-coin placements. This is a preview only—click Apply to project, then Save project and Build patched .vol.');
      return plan;
    } catch (error) { status('Could not generate replay-objective changes: ' + (error?.message || error)); return null; }
  }
  let objectiveApplyActive = false;
  async function apply() {
    if (!plan || objectiveApplyActive) return null;
    objectiveApplyActive = true;
    const applyButton = Viewer.$('ro_apply');
    const generateButton = Viewer.$('ro_generate');
    applyButton.disabled = true;
    generateButton.disabled = true;
    let applyTask = null;
    const progress = createRandomizerApplyOverlay({
      title: 'Applying replay-objective changes',
      description: 'Checking the scanned project snapshots and importing required pickup/barrel classes in a background worker. The live project is only changed when the complete transaction is ready.',
      onCancel: () => applyTask?.cancel()
    });
    status('Applying replay-objective changes in a background worker…');
    try {
      applyTask = startRandomizerApplyWorker({
        task: 'objective-apply', Viewer, project: getProject(), plan,
        classSources: scanResult.classSources, avlOk, invalidateClassChecks,
        onProgress: value => progress.update(value),
        fallback: runtime => applyReplayObjectivePlanAsync(getProject(), plan,
          { getWad, EC, ensureClass, invalidateClassChecks, classSources: scanResult.classSources }, runtime)
      });
      const workerResult = await applyTask.promise;
      const batch = applyTask.commit(workerResult);
      undoStack.push(batch);
      summary(); if (typeof Viewer.refresh === 'function') Viewer.refresh();
      Viewer.$('ro_generate').disabled = true; Viewer.$('ro_apply').disabled = true; Viewer.$('ro_apply').textContent = 'Applied — Save project and Build'; Viewer.$('ro_undo').disabled = false;
      status('Applied ' + batch.appliedMissionTypeSlots + ' Sensei objective-type/value slot(s), ' + batch.appliedCoins + ' pickup/barrel/Totem coin-object change(s) and ' + batch.appliedTimeOrScoreTargets + ' time/high-score target(s) across ' + batch.levels + ' LCS files. The mission type is written to the Sensei objective register, not the MissionSelectDoor destination string. Mission types are unique per level; Red Coin uses 11 placements for a goal of 10. Save the project, then Build patched .vol.');
      return batch;
    } catch (error) {
      if (error?.cancelled) {
        status('Replay-objective Apply was cancelled. The background transaction was stopped before commit, so the open project is unchanged. The preview is still available to try again.');
        applyButton.disabled = false;
        applyButton.textContent = 'Apply assignments and coin changes';
        generateButton.disabled = false;
      } else {
        status('Could not apply replay-objective changes: ' + (error?.message || error));
        console.error(error);
        applyButton.disabled = false;
        generateButton.disabled = false;
      }
      return null;
    } finally {
      progress.close();
      applyTask = null;
      objectiveApplyActive = false;
    }
  }

  function reset() {
    cancelScan();
    scanResult = null; plan = null; undoStack.length = 0;
    Viewer.$('ro_generate').disabled = true; Viewer.$('ro_apply').disabled = true; Viewer.$('ro_apply').textContent = 'Apply assignments and coin changes'; Viewer.$('ro_undo').disabled = true;
    status('Project or archive set changed. Scan MissionSelectDoors above, then scan replay objectives again.');
    renderPreview(); renderExclusions();
  }
  function undo() {
    const batch = undoStack[undoStack.length - 1];
    if (!batch) return false;
    if (!batch.undo()) { status('Undo was not applied because one or more affected project records changed after this batch. Later edits have been left untouched.'); return false; }
    undoStack.pop(); summary(); if (typeof Viewer.refresh === 'function') Viewer.refresh();
    scanResult = null; plan = null;
    Viewer.$('ro_generate').disabled = true; Viewer.$('ro_apply').disabled = true; Viewer.$('ro_apply').textContent = 'Apply assignments and coin changes'; Viewer.$('ro_undo').disabled = undoStack.length === 0;
    status('Reverted the most recent replay-objective batch. Rescan before generating another one.'); renderPreview(); renderExclusions(); return true;
  }
  Viewer.$('ro_scan').onclick = scan;
  Viewer.$('ro_cancel_scan').onclick = cancelScan;
  Viewer.$('ro_generate').onclick = generate;
  Viewer.$('ro_apply').onclick = apply;
  Viewer.$('ro_undo').onclick = undo;
  if (typeof Viewer.subscribeFilesChanged === 'function') Viewer.subscribeFilesChanged(() => {
    cancelScan();
    scanResult = null; plan = null; undoStack.length = 0;
    Viewer.$('ro_generate').disabled = true; Viewer.$('ro_apply').disabled = true; Viewer.$('ro_apply').textContent = 'Apply assignments and coin changes'; Viewer.$('ro_undo').disabled = true;
    status('Archive files changed. Scan MissionSelectDoors and replay objectives again.'); renderPreview(); renderExclusions();
  });
  return { scan, generate, apply, undo, reset, get scanResult() { return scanResult; }, get plan() { return plan; }, get undoCount() { return undoStack.length; } };
}
