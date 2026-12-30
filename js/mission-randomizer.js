import { instances, analyseStrats } from './vol-core.js?v=step283-d3d-stage-alpha-preview';
import { classNameUseIndex } from './prefabs.js?v=step264-kappa-destination-aware-safety';
import { startRandomizerWorker } from './randomizer-worker-client.js?v=step271-enemy-model-copy-cache-fix';
import { drainRandomizerApplySteps, runRandomizerApplySteps, createRandomizerApplyOverlay } from './randomizer-apply-runtime.js?v=step260-ranxblocker-model-r3';
import { startRandomizerApplyWorker } from './randomizer-apply-worker-client.js?v=step271-enemy-model-copy-cache-fix';

const EXPECTED_VOLUMES = [10, 20, 30, 40, 50];
const OBJECTIVE_REGISTERS = [3, 4, 6, 7];
const LEVEL_ID = /^\d{2}-\d{2}$/;
const LEVEL_WAD = /^(\d{2}-\d{2})\.LCS$/i;

function volumeNumber(name) {
  const match = /(?:^|[\\/])(\d+)\.vol$/i.exec(String(name || ''));
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isInteger(value) && EXPECTED_VOLUMES.includes(value) ? value : null;
}

function cloneValue(value) {
  if (value === undefined) return undefined;
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

function projectMod(project, wad, index) {
  return project && project.wads && project.wads[wad] && project.wads[wad].mods && project.wads[wad].mods[String(index)] || null;
}

function editedText(mod, slot) {
  if (!mod) return undefined;
  const value = mod.texts && mod.texts[String(slot)];
  if (value === undefined) return undefined;
  return value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'value') ? String(value.value) : String(value);
}

function readText(S, offset) {
  if (!Number.isInteger(offset) || offset < 1 || offset >= S.A.length) return null;
  let end = offset;
  while (end < S.A.length && end - offset <= 4096 && S.A[end] !== 0) end++;
  if (end >= S.A.length || end - offset > 4096) return null;
  try { return new TextDecoder('utf-8').decode(S.A.subarray(offset, end)); }
  catch (_) { return String.fromCharCode(...S.A.subarray(offset, end)); }
}

function readR9Table(S, init, mod, allowEmpty = true) {
  const pointerSlot = init + 4 * 9;
  if (!S.w.rel.has(pointerSlot)) return null;
  const tableOff = S.U(pointerSlot);
  if (!Number.isInteger(tableOff) || tableOff <= 0 || tableOff + 40 > S.A.length) return null;
  const textSlots = [], baseValues = [], values = [];
  for (let language = 0; language < 5; language++) {
    const slot = tableOff + language * 8;
    const linked = S.w.rel.has(slot), ptr = S.U(slot);
    let value = '';
    if (linked) {
      value = readText(S, ptr);
      if (value === null) return null;
    } else if (!(allowEmpty && ptr === 0)) return null;
    baseValues.push(value);
    const override = editedText(mod, slot);
    if (override !== undefined) value = override;
    textSlots.push(slot); values.push(value);
  }
  return { tableOff, textSlots, baseValues, values };
}

function scoreObjective(regs) {
  const first = (regs[3] >>> 0) === 2;
  const second = (regs[6] >>> 0) === 2;
  if (first && second && (regs[4] >>> 0) !== (regs[7] >>> 0)) {
    return { conflict: true, active: true, value: null };
  }
  if (!first && !second) return { conflict: false, active: false, value: null };
  return { conflict: false, active: true, value: (first ? regs[4] : regs[7]) >>> 0 };
}

function formatMissionScore(value, languageIndex) {
  const n = Math.max(0, Math.floor(Number(value) || 0));
  const separator = languageIndex === 0 ? ',' : (languageIndex === 3 || languageIndex === 4 ? '.' : ' ');
  const formatted = String(n).replace(/\B(?=(\d{3})+(?!\d))/g, separator);
  return (languageIndex === 2 ? '' : ' ') + formatted;
}

function distanceSquared(a, b) {
  const ap = a.p || [0, 0, 0], bp = b.p || [0, 0, 0];
  return (ap[0] - bp[0]) ** 2 + (ap[1] - bp[1]) ** 2 + (ap[2] - bp[2]) ** 2;
}

function nearestUnique(items, candidates, maxDistance = Infinity) {
  let best = null, bestDistance = Infinity, tied = false;
  for (const candidate of candidates) {
    const d2 = distanceSquared(items, candidate);
    if (d2 > maxDistance * maxDistance) continue;
    if (d2 + 1e-6 < bestDistance) { best = candidate; bestDistance = d2; tied = false; }
    else if (Math.abs(d2 - bestDistance) <= 1e-6) tied = true;
  }
  return best && !tied ? { item: best, distance: Math.sqrt(bestDistance) } : null;
}

// The Sensei script uses Strat_FindByNameInRadius rather than a stored object
// link. Resolve only clear one-to-one proximity pairs; ambiguous neighbourhoods
// are surfaced to the UI and deliberately omitted from the shuffle pool.
export function pairMissionDoorAndSensei(doors, senseis, radius = null) {
  const nearestDoor = new Map(), nearestSensei = new Map();
  for (const sensei of senseis) {
    const found = nearestUnique(sensei, doors, Number.isFinite(radius) ? radius : Infinity);
    if (found) nearestDoor.set(sensei, found);
  }
  for (const door of doors) {
    const found = nearestUnique(door, senseis, Number.isFinite(radius) ? radius : Infinity);
    if (found) nearestSensei.set(door, found);
  }
  const pairs = [], unmatchedDoors = [], unmatchedSenseis = [];
  for (const door of doors) {
    const senseiMatch = nearestSensei.get(door);
    if (!senseiMatch || nearestDoor.get(senseiMatch.item)?.item !== door) {
      unmatchedDoors.push(door);
      continue;
    }
    pairs.push({ door, sensei: senseiMatch.item, distance: senseiMatch.distance });
  }
  for (const sensei of senseis) {
    const doorMatch = nearestDoor.get(sensei);
    if (!doorMatch || nearestSensei.get(doorMatch.item)?.item !== sensei) unmatchedSenseis.push(sensei);
  }
  return { pairs, unmatchedDoors, unmatchedSenseis, method: Number.isFinite(radius) ? 'script-radius + mutual-nearest' : 'mutual-nearest proximity' };
}

export function readMissionDoorSearchRadius(scriptText, nativeCalls = []) {
  const text = String(scriptText || ''), callPattern = /Strat_FindByNameInRadius\s*\(([^)]*)\)/ig;
  const values = [];
  let unresolved = 0;
  let match;
  while ((match = callPattern.exec(text))) {
    const nextCall = text.indexOf('Strat_FindByNameInRadius', callPattern.lastIndex);
    const end = nextCall < 0 ? Math.min(text.length, callPattern.lastIndex + 500) : nextCall;
    const nearby = text.slice(callPattern.lastIndex, end);
    if (!/Strat_HandleToPtr\s*\(\s*["']MissionSelectDoor["']\s*\)/i.test(nearby)) continue;
    // SI_CAT documents this native as (string className, float radius).
    // Some retail scripts decompile the first argument as '?' even though
    // the subsequent HandleToPtr explicitly identifies MissionSelectDoor.
    const args = match[1].split(',');
    if (args.length !== 2 || (!/^\s*["']MissionSelectDoor["']\s*$/i.test(args[0]) && !/^\s*\?\s*$/.test(args[0]))) continue;
    const radiusMatch = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*$/i.exec(args[1]);
    if (!radiusMatch) { unresolved++; continue; }
    const radius = Number(radiusMatch[1]);
    if (Number.isFinite(radius) && radius > 0) values.push(radius);
    else unresolved++;
  }

  // The script analyser also retains typed native-call arguments with their
  // recovered values. Prefer them when the pretty-printer rendered a native
  // input as '?'. Pair each radius call only with a subsequent
  // MissionSelectDoor HandleToPtr call in the same script scope, before the
  // next radius lookup; a different lookup elsewhere in the class is not proof.
  const calls = Array.isArray(nativeCalls) ? nativeCalls : [];
  const orderedCalls = calls.map((call, index) => ({ call, index }))
    .filter(item => item.call && typeof item.call.native === 'string');
  const byScope = new Map();
  for (const item of orderedCalls) {
    const scopeKey = item.call.scope == null ? '__unspecified__' : String(item.call.scope);
    if (!byScope.has(scopeKey)) byScope.set(scopeKey, []);
    byScope.get(scopeKey).push(item);
  }
  for (const scoped of byScope.values()) {
    if (scoped.every(item => Number.isFinite(item.call.call))) scoped.sort((a, b) => a.call.call - b.call.call);
  }
  for (const item of orderedCalls) {
    const call = item.call;
    if (call.native !== 'Strat_FindByNameInRadius' || !Array.isArray(call.args) || call.args.length !== 2) continue;
    const className = call.args[0] && call.args[0].value;
    if (className != null && String(className) !== 'MissionSelectDoor') continue;
    const scopeKey = call.scope == null ? '__unspecified__' : String(call.scope);
    const scoped = byScope.get(scopeKey) || [];
    const at = scoped.findIndex(candidate => candidate.call === call);
    let hasDoorHandleLookup = false;
    for (let next = at + 1; at >= 0 && next < scoped.length; next++) {
      const following = scoped[next].call;
      if (following.native === 'Strat_FindByNameInRadius') break;
      if (following.native === 'Strat_HandleToPtr' && Array.isArray(following.args)
        && following.args.some(arg => arg && String(arg.value) === 'MissionSelectDoor')) {
        hasDoorHandleLookup = true;
        break;
      }
    }
    if (!hasDoorHandleLookup) continue;
    const radiusArg = call.args[1], radius = Number(radiusArg && radiusArg.value);
    if (radiusArg && radiusArg.value != null && Number.isFinite(radius) && radius > 0) {
      values.push(radius);
      if (unresolved > 0) unresolved--;
    } else unresolved++;
  }

  const unique = [...new Set(values.map(value => Math.round(value * 1000000) / 1000000))];
  return unique.length > 1 || (values.length > 0 && unresolved > 0)
    ? { radius: null, ambiguous: true }
    : { radius: unique.length ? unique[0] : null, ambiguous: false };
}

function scriptLookupRadius(Viewer, levelId, senseiEntity, wad, analysisCache, scriptAnalyser = analyseStrats) {
  try {
    // Prefer the Viewer cache when this level has already been analysed by the
    // Scripts tab. The randomizer must also work when a level is merely present
    // in a loaded VOL and has not been opened in the 3D viewer, so analyse the
    // raw LCS WAD directly in that case rather than silently using geometry.
    let classInfo = null;
    const cachedLevel = Viewer.SCR && Viewer.SCR.levels && Viewer.SCR.levels[levelId];
    if (cachedLevel && cachedLevel[senseiEntity.i] && typeof Viewer.scr === 'function') {
      const info = Viewer.scr({ ...senseiEntity, L: levelId });
      classInfo = info && info.c;
    }
    if (!classInfo) {
      let parsed = analysisCache.get(levelId);
      if (!parsed) {
        const classes = {};
        const analysis = scriptAnalyser(wad.A, wad.B, classes);
        parsed = { analysis, classes };
        analysisCache.set(levelId, parsed);
      }
      const row = parsed.analysis && parsed.analysis[senseiEntity.i];
      classInfo = row && parsed.classes[row.k];
    }
    const rows = classInfo ? (classInfo.handlers || []).concat(classInfo.subs || []) : [];
    const text = rows.flatMap(row => Array.isArray(row.t) ? row.t : []).join('\n');
    return readMissionDoorSearchRadius(text, classInfo && classInfo.parameters);
  } catch (_) { return { radius: null, ambiguous: false }; }
}

function isGuardianEntity(entity) {
  return /^Guardian(?:_|\b|-)/i.test(String(entity && entity.n || ''));
}

// Only the named Guardian offerkeepers have the two 70-series level/cost
// pairs. Guardian_FindMePrompt is a separate UI helper and is never edited.
function isGuardianRandomizerEntity(entity) {
  return /^Guardian_(?!FindMePrompt(?:_|$))/i.test(String(entity && entity.n || ''));
}

const GUARDIAN_OFFER_SLOTS = Object.freeze([
  { key: 'first', label: 'Offer 1', levelRegister: 2, priceRegister: 4 },
  { key: 'second', label: 'Offer 2', levelRegister: 5, priceRegister: 7 }
]);

function makeGuardianRecords({ entity, wad, levelId, S, project }) {
  const inst = S.w.instances[entity.i];
  if (!inst || !Number.isInteger(inst.init)) return { error: 'Guardian initial registers are unavailable' };
  const params = entity.params || [];
  const mod = projectMod(project, wad, entity.i);
  const offers = [];
  for (const config of GUARDIAN_OFFER_SLOTS) {
    const levelSlot = inst.init + 4 * config.levelRegister;
    const priceSlot = inst.init + 4 * config.priceRegister;
    const levelParam = params[config.levelRegister], priceParam = params[config.priceRegister];
    if (!levelParam || !S.w.rel.has(levelSlot)) return { error: 'R' + config.levelRegister + ' is not a linked 70-series level string' };
    const pointer = S.U(levelSlot);
    const baseTarget = S.str(pointer) || levelParam.s || null;
    if (!/^70-\d{2}$/.test(String(baseTarget || ''))) return { error: 'R' + config.levelRegister + ' does not contain a valid 70-series level ID' };
    const targetOverride = editedText(mod, levelSlot);
    const target = targetOverride === undefined ? String(baseTarget) : String(targetOverride);
    if (!/^70-\d{2}$/.test(target)) return { error: 'R' + config.levelRegister + ' project override is not a valid 70-series level ID' };
    if (!priceParam || S.w.rel.has(priceSlot)) return { error: 'R' + config.priceRegister + ' is pointer-backed rather than a coin price' };
    const basePrice = Number(priceParam.v);
    if (!Number.isSafeInteger(basePrice) || basePrice <= 0) return { error: 'R' + config.priceRegister + ' does not contain a positive integer coin price' };
    const priceOverride = mod && mod.regs ? mod.regs[String(config.priceRegister)] : undefined;
    const price = priceOverride === undefined ? basePrice : Number(priceOverride);
    if (!Number.isSafeInteger(price) || price <= 0) return { error: 'R' + config.priceRegister + ' project override is not a positive integer coin price' };
    offers.push({
      key: wad + '#' + entity.i + ':' + config.key,
      level: levelId,
      wad,
      guardianName: String(entity.n),
      guardianIndex: entity.i,
      guardianInit: inst.init,
      offer: config.key,
      offerLabel: config.label,
      levelRegister: config.levelRegister,
      levelSlot,
      target,
      baseTarget: String(baseTarget),
      priceRegister: config.priceRegister,
      price,
      basePrice
    });
  }
  return { offers };
}

function isGuardianLevel(entities) {
  return (entities || []).some(isGuardianEntity);
}

function makeSenseiRecord({ entity, wad, S, project }) {
  const inst = S.w.instances[entity.i];
  if (!inst || !Number.isInteger(inst.init)) return { error: 'Sensei_MissionSelect initial registers are unavailable' };
  const params = entity.params || [];
  if (params.length < 10 || OBJECTIVE_REGISTERS.some(k => !params[k] || !Number.isFinite(Number(params[k].v)))) {
    return { error: 'Sensei_MissionSelect does not expose the expected R0–R9 registers' };
  }
  // R3/R4/R6/R7 are objective scalars, not pointers. Refuse to copy a
  // pointer-backed slot even if its address happens to look like a number.
  if (OBJECTIVE_REGISTERS.some(k => S.w.rel.has(inst.init + 4 * k) || params[k].s != null)) {
    return { error: 'Sensei_MissionSelect objective registers include pointer-backed data and cannot be copied safely' };
  }
  const mod = projectMod(project, wad, entity.i), regs = {}, baseRegs = {};
  for (let k = 0; k < 10; k++) {
    baseRegs[k] = Number(params[k].v) >>> 0;
    const override = mod && mod.regs ? mod.regs[String(k)] : undefined;
    regs[k] = (override === undefined ? baseRegs[k] : override) >>> 0;
  }
  const r9 = readR9Table(S, inst.init, mod, true);
  const score = scoreObjective(regs);
  if (score.conflict) return { error: 'both replay slots have different high-score goals; R9 can display only one score' };
  return { index: entity.i, init: inst.init, p: entity.p, regs, baseRegs, r9, score };
}

function makeDoorRecord({ entity, wad, levelId, S, project }) {
  const inst = S.w.instances[entity.i];
  if (!inst || !Number.isInteger(inst.init)) return { error: 'MissionSelectDoor initial registers are unavailable' };
  const slot = inst.init;
  if (!S.w.rel.has(slot)) return { error: 'R0 is not a linked destination-level string' };
  const base = S.str(S.U(slot)) || (entity.params && entity.params[0] && entity.params[0].s) || null;
  const mod = projectMod(project, wad, entity.i);
  const target = editedText(mod, slot) ?? base;
  if (!LEVEL_ID.test(String(target || ''))) return { error: 'R0 is not a valid level ID (expected NN-NN)' };
  return { index: entity.i, init: inst.init, slot, target: String(target), baseTarget: base, p: entity.p };
}

export function scanMissionRandomizer({ Viewer, EC, getWad, project = {}, instanceReader = instances, scriptAnalyser = analyseStrats, onProgress = () => {} }) {
  const loadedLcsFiles = (Viewer.files || []).filter(file => LEVEL_WAD.test(String(file.name || '')) && !file.projectBuildOutput && !file.projectPreviewTarget);
  const files = loadedLcsFiles.filter(file => volumeNumber(file.vol) != null);
  const loadedLcsById = new Map();
  for (const file of loadedLcsFiles) {
    const match = LEVEL_WAD.exec(file.name);
    if (match && !loadedLcsById.has(match[1])) loadedLcsById.set(match[1], file);
  }
  const foundVolumes = new Set(files.map(file => volumeNumber(file.vol)));
  const missingVolumes = EXPECTED_VOLUMES.filter(number => !foundVolumes.has(number));
  const levels = new Map(), errors = [];
  for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
    const file = files[fileIndex];
    onProgress({ stage: 'Reading mission levels', current: fileIndex + 1, total: files.length, label: file.name });
    const match = LEVEL_WAD.exec(file.name), id = match && match[1];
    if (!id || levels.has(id)) continue;
    try {
      const wad = getWad(file.name);
      if (!wad || !wad.A || !wad.B) throw new Error('could not read this LCS WAD');
      const entities = instanceReader(wad.A, wad.B, file), S = EC.SrcCtx(wad.A, wad.B, file);
      levels.set(id, { id, wad: file.name, volume: file.vol, entities, S, guardian: isGuardianLevel(entities) });
    } catch (error) {
      errors.push(id + ': ' + (error && error.message || error));
    }
  }
  const guardianLevels = new Set([...levels.values()].filter(level => level.guardian).map(level => level.id));
  const guardianObjects = [...levels.values()].flatMap(level =>
    level.entities.filter(isGuardianEntity).map(entity => ({
      level: level.id, entity: entity.i, name: String(entity.n || 'Guardian')
    }))
  );
  // Guardian offers are deliberately collected into a second, independent
  // pool. Their 70-series destinations have red coins and no replay Sensei
  // objectives, so they never enter the MissionSelectDoor/Sensei pool below.
  const guardianRecords = [], guardianIssues = [];
  for (const level of levels.values()) {
    for (const entity of level.entities.filter(isGuardianRandomizerEntity)) {
      const parsed = makeGuardianRecords({ entity, wad: level.wad, levelId: level.id, S: level.S, project });
      if (parsed.error) {
        guardianIssues.push(level.id + ' #' + entity.i + ' ' + entity.n + ': ' + parsed.error);
        continue;
      }
      guardianRecords.push(...parsed.offers);
    }
  }
  const guardianTargetSet = new Set();
  for (const offer of guardianRecords) {
    if (guardianTargetSet.has(offer.target)) guardianIssues.push(offer.level + ' ' + offer.guardianName + ' ' + offer.offerLabel + ': duplicate Guardian destination ' + offer.target);
    guardianTargetSet.add(offer.target);
    const targetFile = loadedLcsById.get(offer.target);
    if (!targetFile) guardianIssues.push(offer.level + ' ' + offer.guardianName + ' ' + offer.offerLabel + ': ' + offer.target + ' is not loaded; load 70.vol and scan again');
    else if (!/(?:^|[\\/])70\.vol$/i.test(String(targetFile.vol || ''))) {
      guardianIssues.push(offer.level + ' ' + offer.guardianName + ' ' + offer.offerLabel + ': ' + offer.target + ' is not sourced from 70.vol');
    }
  }
  guardianRecords.sort((a, b) => a.wad.localeCompare(b.wad, undefined, { numeric: true })
    || a.level.localeCompare(b.level, undefined, { numeric: true })
    || a.guardianName.localeCompare(b.guardianName)
    || a.levelRegister - b.levelRegister);
  const guardianOfferkeepers = new Set(guardianRecords.map(record => record.wad + '#' + record.guardianIndex));
  if (guardianRecords.length < 8 || guardianOfferkeepers.size < 4) {
    guardianIssues.push('Expected all four retail Guardian offerkeepers (eight offer slots); found ' + guardianOfferkeepers.size + ' Guardian actor(s) and ' + guardianRecords.length + ' valid offer slot(s)');
  }
  const guardianReady = guardianRecords.length >= 8 && guardianOfferkeepers.size >= 4 && guardianIssues.length === 0;
  const targetGuardianCache = new Map(), unverifiedDestinations = new Set();
  const records = [], excluded = [];
  let doorCount = 0, senseiCount = 0;
  let pairingIndex = 0;
  for (const level of levels.values()) {
    onProgress({ stage: 'Pairing mission doors and Senseis', current: ++pairingIndex, total: levels.size, label: level.id });
    const doors = level.entities.filter(entity => entity.n === 'MissionSelectDoor');
    const senseis = level.entities.filter(entity => entity.n === 'Sensei_MissionSelect');
    doorCount += doors.length; senseiCount += senseis.length;
    // Guardian_* actors are separate entities, not mission-door slots. Do not
    // discard every MissionSelectDoor/Sensei pair in a mixed-content LCS:
    // only the Guardian actor itself is left untouched by this randomizer.
    if (!doors.length) continue;
    if (!senseis.length) {
      for (const door of doors) excluded.push({ level: level.id, entity: door.i, reason: 'no nearby Sensei_MissionSelect was found' });
      continue;
    }
    const levelWad = getWad(level.wad), scriptAnalysisCache = new Map();
    const radiusInfo = senseis.map(sensei => scriptLookupRadius(Viewer, level.id, sensei, levelWad, scriptAnalysisCache, scriptAnalyser));
    const knownRadii = [...new Set(radiusInfo.filter(info => info.radius != null).map(info => info.radius))];
    if (radiusInfo.some(info => info.ambiguous) || knownRadii.length > 1) {
      for (const door of doors) excluded.push({ level: level.id, entity: door.i, reason: 'Sensei scripts contain conflicting MissionSelectDoor search radii' });
      continue;
    }
    const radius = knownRadii.length ? knownRadii[0] : null;
    const paired = pairMissionDoorAndSensei(doors, senseis, radius);
    for (const sensei of paired.unmatchedSenseis) excluded.push({ level: level.id, entity: sensei.i, reason: 'Sensei_MissionSelect is not uniquely paired with a MissionSelectDoor' });
    for (const door of paired.unmatchedDoors) excluded.push({ level: level.id, entity: door.i, reason: 'door/Sensei pairing is ambiguous or outside the script search radius' });
    for (const pair of paired.pairs) {
      try {
        const door = makeDoorRecord({ entity: pair.door, wad: level.wad, levelId: level.id, S: level.S, project });
        if (door.error) throw new Error(door.error);
        // No 70-series arena/Guardian level is a replay-objective destination.
        // Keep the entire 70-xx family out of the standard MissionSelectDoor
        // pool, not just the eight IDs currently offered by Guardians.
        if (/^70-\d{2}$/i.test(String(door.target || ''))) throw new Error('destination ' + door.target + ' is a 70-series level reserved for the separate Guardian/arena flow and is never part of the standard replay-objective pool');
        // The randomization pool comes only from MissionSelectDoor slots in
        // 10–50.vol. For Guardian safety, inspect only each referenced R0
        // destination WAD on demand; do not turn the full archive LCS listing
        // into the randomization pool.
        let destinationKind = targetGuardianCache.get(door.target);
        if (destinationKind == null) {
          if (levels.has(door.target)) destinationKind = levels.get(door.target).guardian ? 'guardian' : 'safe';
          else {
            const targetFile = loadedLcsById.get(door.target);
            if (!targetFile) destinationKind = 'not-loaded';
            else {
              try {
                const targetWad = getWad(targetFile.name);
                if (!targetWad || !targetWad.A || !targetWad.B) throw new Error('could not read this LCS WAD');
                destinationKind = isGuardianLevel(instanceReader(targetWad.A, targetWad.B, targetFile)) ? 'guardian' : 'safe';
              } catch (error) {
                errors.push(door.target + ': destination Guardian check failed: ' + (error && error.message || error));
                destinationKind = 'unreadable';
              }
            }
          }
          targetGuardianCache.set(door.target, destinationKind);
        }
        if (destinationKind === 'guardian') throw new Error('destination ' + door.target + ' contains Guardian actor(s) and is reserved for separate Guardian randomization');
        if (destinationKind === 'unreadable') throw new Error('destination ' + door.target + ' could not be inspected for a Guardian class');
        if (destinationKind === 'not-loaded') unverifiedDestinations.add(door.target);
        const sensei = makeSenseiRecord({ entity: pair.sensei, wad: level.wad, S: level.S, project });
        if (sensei.error) throw new Error(sensei.error);
        records.push({
          key: level.wad + '#' + door.index,
          level: level.id,
          wad: level.wad,
          volume: level.volume,
          door,
          sensei,
          pairing: paired.method,
          pairingDistance: pair.distance,
          destinationCheck: destinationKind
        });
      } catch (error) {
        excluded.push({ level: level.id, entity: pair.door.i, reason: error && error.message || String(error) });
      }
    }
  }
  records.sort((a, b) => a.volume.localeCompare(b.volume, undefined, { numeric: true }) || a.level.localeCompare(b.level, undefined, { numeric: true }) || a.door.index - b.door.index);
  onProgress({ stage: 'Mission scan complete', current: 1, total: 1, label: records.length + ' paired mission slots' });
  return {
    records, excluded, errors, missingVolumes, unverifiedDestinations: [...unverifiedDestinations].sort(),
    volumeNames: [...foundVolumes].sort((a, b) => a - b).map(number => number + '.vol'),
    levelCount: levels.size, doorCount, senseiCount,
    ready: missingVolumes.length === 0 && records.length >= 2 && unverifiedDestinations.size === 0,
    guardianLevels: [...guardianLevels].sort(), guardianObjects,
    guardianRecords, guardianIssues, guardianReady
  };
}

function fnvSeed(text) {
  let value = 2166136261;
  for (const char of String(text || '')) { value ^= char.charCodeAt(0); value = Math.imul(value, 16777619); }
  return value >>> 0 || 0x9e3779b9;
}

function seededRandom(seed) {
  let value = fnvSeed(seed);
  return () => {
    value ^= value << 13; value ^= value >>> 17; value ^= value << 5;
    return (value >>> 0) / 4294967296;
  };
}

export function createMissionShuffle(records, seed = '') {
  const pool = (records || []).slice();
  if (pool.length < 2) throw new Error('at least two eligible MissionSelectDoor slots are required');
  if (pool.some(record => record.destinationCheck && record.destinationCheck !== 'safe')) {
    throw new Error('all destination LCS files must be inspected and confirmed non-Guardian before generating a shuffle');
  }
  const rng = seededRandom(seed || 'i-ninja-mission-randomizer-default');
  const candidates = pool.map((source, sourceIndex) => pool.map((donor, donorIndex) => donorIndex)
    .filter(donorIndex => {
      const donor = pool[donorIndex];
      const donorHasHighScore = scoreObjective(donor.sensei.regs).active;
      return donorIndex !== sourceIndex
        && donor.key !== source.key
        && String(donor.door.target) !== String(source.door.target)
        // A high-score donor requires a writable five-language R9 label in
        // the receiving Sensei. Exclude only that assignment edge, rather than
        // discarding an otherwise valid non-high-score slot.
        && (!donorHasHighScore || !!(source.sensei.r9 && source.sensei.r9.textSlots && source.sensei.r9.textSlots.length === 5));
    }));
  for (const list of candidates) {
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
  }
  // Randomized bipartite matching guarantees every source slot receives a
  // unique donor and a genuinely different destination, even with duplicate
  // destinations in the original door list.
  const donorToSource = Array(pool.length).fill(-1);
  const sourceOrder = pool.map((_, index) => ({ index, tie: rng() })).sort((a, b) => candidates[a.index].length - candidates[b.index].length || a.tie - b.tie).map(item => item.index);
  function assign(sourceIndex, visited) {
    for (const donorIndex of candidates[sourceIndex]) {
      if (visited.has(donorIndex)) continue;
      visited.add(donorIndex);
      if (donorToSource[donorIndex] < 0 || assign(donorToSource[donorIndex], visited)) {
        donorToSource[donorIndex] = sourceIndex;
        return true;
      }
    }
    return false;
  }
  for (const sourceIndex of sourceOrder) {
    if (!assign(sourceIndex, new Set())) throw new Error('no complete shuffle can give every door a different destination; add more eligible MissionSelectDoor slots or change the pool');
  }
  const sourceToDonor = Array(pool.length).fill(-1);
  donorToSource.forEach((sourceIndex, donorIndex) => { sourceToDonor[sourceIndex] = donorIndex; });
  return pool.map((source, index) => {
    const donor = pool[sourceToDonor[index]];
    return { source, donor, target: donor.door.target };
  });
}


// Guardian offers are shuffled separately from the standard replay-door pool.
// Donors must come from another Guardian actor, every original offer is used
// exactly once, and the receiving offer keeps its own price tier with a seeded
// +/-20% variation.
export function createGuardianShuffle(records, seed = '') {
  const pool = (records || []).slice();
  if (pool.length < 4) throw new Error('at least four Guardian offer slots are required');
  const owners = new Set(pool.map(record => record && record.guardianName));
  if (owners.size < 2) throw new Error('Guardian offers must come from at least two different Guardian actors');
  if (pool.some(record => !record || !record.key || !/^70-\d{2}$/.test(String(record.target || ''))
    || !Number.isSafeInteger(Number(record.price)) || Number(record.price) <= 0)) {
    throw new Error('Guardian offer data is incomplete or contains an invalid destination/coin price');
  }
  if (new Set(pool.map(record => record.key)).size !== pool.length) throw new Error('Guardian offer slots must be unique');
  if (new Set(pool.map(record => record.target)).size !== pool.length) throw new Error('Guardian destinations must be unique before they can be shuffled');

  const rng = seededRandom('guardian:' + (seed || 'i-ninja-guardian-randomizer-default'));
  const candidates = pool.map(source => pool.map((donor, index) => index)
    .filter(index => pool[index].guardianName !== source.guardianName && pool[index].target !== source.target));
  for (const list of candidates) {
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
  }
  const donorToSource = Array(pool.length).fill(-1);
  const sourceOrder = pool.map((_, index) => ({ index, tie: rng() }))
    .sort((a, b) => candidates[a.index].length - candidates[b.index].length || a.tie - b.tie)
    .map(item => item.index);
  function assign(sourceIndex, visited) {
    for (const donorIndex of candidates[sourceIndex]) {
      if (visited.has(donorIndex)) continue;
      visited.add(donorIndex);
      if (donorToSource[donorIndex] < 0 || assign(donorToSource[donorIndex], visited)) {
        donorToSource[donorIndex] = sourceIndex;
        return true;
      }
    }
    return false;
  }
  for (const sourceIndex of sourceOrder) {
    if (!assign(sourceIndex, new Set())) {
      throw new Error('no complete Guardian shuffle can move every 70-series level to a different Guardian; check that at least two Guardians have valid offers');
    }
  }
  const sourceToDonor = Array(pool.length).fill(-1);
  donorToSource.forEach((sourceIndex, donorIndex) => { sourceToDonor[sourceIndex] = donorIndex; });
  return pool.map((source, index) => {
    const donor = pool[sourceToDonor[index]];
    const factor = 0.8 + rng() * 0.4;
    const basePrice = Number(source.price);
    const minimumPrice = Math.ceil(basePrice * 0.8), maximumPrice = Math.floor(basePrice * 1.2);
    const price = Math.max(minimumPrice, Math.min(maximumPrice, Math.round(basePrice * factor)));
    return { source, donor, target: donor.target, price, variance: price / Number(source.price) - 1 };
  });
}

// Enemy randomization is deliberately based on this small, verified donor roster
// from the two combat-arena levels. Script-sensitive patrol/copter enemies and
// objective-linked captains are never candidates or donors.
export const ENEMY_DONOR_ROSTER = Object.freeze([
  { name: 'Ranx', wad: '70-09.LCS' },
  { name: 'FightableFuseLightingRanx', wad: '70-09.LCS' },
  { name: 'Kappa', wad: '70-09.LCS' },
  { name: 'DragonWolf', wad: '70-09.LCS' },
  { name: 'StrikeForceBallRanx', wad: '70-09.LCS' },
  { name: 'RanxBlocker', wad: '70-10.LCS' },
  { name: 'GuardDog', wad: '70-10.LCS' },
  { name: 'Rocket_Rax', wad: '70-10.LCS' },
  { name: 'RanxSaw', wad: '70-10.LCS' },
  { name: 'SpikeyBagaman', wad: '70-10.LCS' },
  { name: 'EliteNinjaAssassin', wad: '70-10.LCS' }
]);

const ENEMY_DONOR_NAMES = new Set(ENEMY_DONOR_ROSTER.map(enemy => enemy.name));
// The two retail Forest Kappas are bound to level-specific door/turret
// behaviour. Protect them even if a future archive parser misses their link
// metadata; other Kappas remain eligible where their own wiring is clear.
const LEVEL_PROTECTED_ENEMY_CLASSES = new Map([
  ['30-13|Kappa', '30-13 override: Kappa is wired to the door sequence; never randomized'],
  ['30-24|Kappa', '30-24 override: Kappa is wired to the turret-door sequence; never randomized']
]);
// A donor's class scripts may be copied identically, but its model resources
// are resolved against each destination LCS. These retail-specific cases have
// different local model/split-model implementations and must not use the 70-09
// donor. Use a destination-native implementation where one is known to work;
// otherwise omit that donor from that destination only.
const LEVEL_ENEMY_DONOR_RULES = new Map([
  ['20-03|FightableFuseLightingRanx', {
    mode: 'local',
    reason: 'uses the native 20-03 Fuse Ranx model and split-model set; the imported 70-09 model set is unsafe here'
  }],
  ['20-08|FightableFuseLightingRanx', {
    mode: 'exclude',
    reason: '20-08 has incompatible local Rax rig/model resources; the imported Fuse Ranx resolves to the wrong skeleton'
  }],
  ['20-21|FightableFuseLightingRanx', {
    mode: 'exclude',
    reason: '20-21 has an incompatible local Rax combat/model setup; the imported Fuse Ranx crashes on hit'
  }],
  ['20-25|FightableFuseLightingRanx', {
    mode: 'exclude',
    reason: '20-25 has incompatible local Rax rig and split-model resources; the imported Fuse Ranx uses the wrong skeleton and standard sword split model'
  }],
  ['20-27|FightableFuseLightingRanx', {
    mode: 'exclude',
    reason: '20-27 has incompatible local Rax rig and split-model resources; the imported Fuse Ranx uses the wrong skeleton and standard sword split model'
  }],
  ['50-08|StrikeForceBallRanx', {
    mode: 'local',
    reason: 'uses the native 50-08 StrikeForceBallRanx model variant instead of importing the incompatible 70-09 ball/head resources'
  }]
]);
const levelEnemyDonorRuleKey = (level, donorName) => String(level || '') + '|' + String(donorName || '');
const PROTECTED_ENEMY_CLASS = /^(?:Mine_?LayerRax_Patrol|CopterRanx|(?:Ranx|Rax|Kappa)Captain(?:_|$))/i;
const DONOR_ARENA_WADS = new Set(['70-09.LCS', '70-10.LCS']);
// These verified donors declare only the spawner/default-spawn flag in R0.
// They are intentionally usable for replacements with longer source register
// layouts: the class switch shrinks the init array to one slot and R0 survives.
const R0_ONLY_ENEMY_DONORS = new Set(['StrikeForceBallRanx', 'GuardDog', 'SpikeyBagaman']);
function donorFitsEnemyRegisters(donor, sourceNinit, sourceName = '') {
  // RanxBlocker has one extra class-specific register: R3 is only its
  // model-variant offset. When replacing it with ordinary Ranx, dropping this
  // final register is safe (the core LCS writer already supports this shrink).
  const safeRanxBlockerToRanxShrink = donor.name === 'Ranx' && sourceName === 'RanxBlocker'
    && sourceNinit === 4 && donor.ninit === 3;
  return donor.ninit >= sourceNinit
    || (R0_ONLY_ENEMY_DONORS.has(donor.name) && donor.ninit === 1)
    || safeRanxBlockerToRanxShrink;
}

function enemyDonorSourceRestrictionReason(donor, source) {
  if (!donor || !source) return 'replacement donor/source metadata is incomplete';
  const levelRule = LEVEL_ENEMY_DONOR_RULES.get(levelEnemyDonorRuleKey(source.level, donor.name));
  if (levelRule && levelRule.mode === 'exclude') return levelRule.reason;
  if (levelRule && levelRule.mode === 'local'
    && (!donor.localLevelVariant || String(donor.wad || '').toLowerCase() !== String(source.wad || '').toLowerCase())) {
    return 'this destination requires its native ' + donor.name + ' implementation from ' + source.wad + ' instead of the imported arena variant';
  }
  if (donor.name === 'FightableFuseLightingRanx') {
    // Kappa has a different rig, hit/split behaviour and model contract. Even
    // in a multi-member EnemyGenerator the Fuse Ranx replacement crashes when
    // it is cut apart, so never pair these two classes.
    if (source.name === 'Kappa') return 'FightableFuseLightingRanx is never used to replace Kappa; Kappa and Fuse Ranx have incompatible combat/split-model behaviour';
    // FightableFuseLightingRanx is a group-oriented arena enemy. The retail
    // donor is spawned as a seven-member EnemyGenerator group. Do not introduce
    // it into singleton (or ungrouped) spawners. If an enemy has several parent
    // EnemyGenerators, every containing group must have multiple combat members.
    const groups = source.enemyGeneratorGroupSizes;
    if (!Array.isArray(groups) || !groups.length || !groups.every(size => Number.isInteger(size) && size >= 2)) {
      return 'FightableFuseLightingRanx is only offered for EnemyGenerator groups containing at least two actual combat enemies';
    }
  }
  return '';
}

function donorFitsEnemySource(donor, source) {
  if (!donorFitsEnemyRegisters(donor, source && source.ninit, source && source.name)) return false;
  return !enemyDonorSourceRestrictionReason(donor, source);
}

// Find donor dependencies (including every class copied with a shared code
// block) whose names are hard-coded in source scripts. When a target already
// contains one of these names, conservatively omit the donor for that level:
// a private alias could otherwise leave the literal script lookup unresolved.
function enemyDonorScriptVariantRisks(sourceWad, sourceReports, rootName, nameUses) {
  const classes = sourceWad && sourceWad.classes || [];
  const classByName = new Map(classes.map(record => [String(record && record.name || ''), record]));
  const blockMembers = new Map();
  if (sourceWad && typeof sourceWad.U === 'function') for (const record of classes) {
    if (!record || !Number.isInteger(record.off)) continue;
    let block;
    try { block = sourceWad.U(record.off + 0x0c); }
    catch (_) { continue; }
    if (!blockMembers.has(block)) blockMembers.set(block, []);
    blockMembers.get(block).push(record.name);
  }
  const seen = new Set(), queue = [String(rootName || '')];
  while (queue.length) {
    const name = queue.shift();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    for (const dependency of sourceReports && sourceReports[name] && sourceReports[name].classes || []) {
      if (dependency && !seen.has(dependency)) queue.push(String(dependency));
    }
    const classRecord = classByName.get(name);
    if (classRecord && Number.isInteger(classRecord.off) && sourceWad && typeof sourceWad.U === 'function') {
      try {
        const block = sourceWad.U(classRecord.off + 0x0c);
        for (const sibling of blockMembers.get(block) || []) if (sibling && !seen.has(sibling)) queue.push(String(sibling));
      } catch (_) { /* The dependency report still provides the readable portion of the closure. */ }
    }
  }
  return [...seen].filter(name => nameUses && Array.isArray(nameUses[name]) && nameUses[name].length)
    .map(name => ({ name, owners: nameUses[name].slice() }));
}

// Most enemy classes use R0 as their spawner/default-spawn flag. Rocket_Rax
// stores that same semantic flag in R3 instead. These mappings are applied
// after the class pointer is changed and the destination init array is resized.
export function enemySpawnRegister(className) {
  return String(className || '') === 'Rocket_Rax' ? 3 : 0;
}

function enemyProjectModJson(project, wad, index) {
  return JSON.stringify(projectMod(project, wad, index) || null);
}

function enemyVolumeName(file) {
  const value = String(file && file.vol || '');
  return /\d+\.vol$/i.test(value) ? value : null;
}

function enemySourceFile(Viewer, wadName) {
  return (Viewer.files || []).find(file => file && String(file.name).toLowerCase() === String(wadName).toLowerCase()
    && !file.projectBuildOutput && !file.projectPreviewTarget) || null;
}

function isEnemyArenaSource(file) {
  return DONOR_ARENA_WADS.has(String(file && file.name || '').toUpperCase());
}

function isEnemyGeneratorCombatMember(className) {
  const name = String(className || '');
  // EnemyGenerator registers can also point at helper objects such as
  // JumpOutRanxBlocker. Those are level mechanics/animation blockers, not
  // additional combatants, and must not make a singleton Fuse-Ranx spawn look
  // like a multi-enemy encounter. Count only known combat enemies: supported
  // donor types plus progression-protected enemy classes.
  return ENEMY_DONOR_NAMES.has(name) || PROTECTED_ENEMY_CLASS.test(name);
}

function indexLinksByEntity(links) {
  const byEntity = new Map();
  for (const link of links || []) {
    if (!link || !Number.isInteger(link[0])) continue;
    const entity = link[0];
    let list = byEntity.get(entity);
    if (!list) byEntity.set(entity, list = []);
    list.push(link);
  }
  return byEntity;
}

// Resolve incoming instance references as well as the source entity's own
// outgoing link-table entries. A door/turret can own the link to an enemy, so
// checking only linksByEntity.get(enemyIndex) misses the target actor. Keep
// ordinary EnemyGenerator spawn groups eligible: those links identify the
// intended enemy slots and the class swap preserves their instance indices.
function indexIncomingEnemyLinks(entities, S, linksByEntity) {
  const entityByIndex = new Map((entities || []).map(entity => [entity.i, entity]));
  const incoming = new Map();
  for (const [sourceIndex, links] of linksByEntity || []) {
    const sourceEntity = entityByIndex.get(sourceIndex);
    const sourceInstance = S.w.instances[sourceIndex];
    const sourceClass = sourceInstance && S.w.classes[sourceInstance.cls];
    if (!sourceEntity || !sourceInstance || !sourceClass || !Number.isInteger(sourceClass.ninit)) continue;
    const resolved = [];
    const generatorMembers = new Set();
    for (const link of links || []) {
      const register = Number(link && link[1]);
      if (!Number.isInteger(register) || register < 0 || register >= sourceClass.ninit) continue;
      const slot = sourceInstance.init + register * 4;
      if (!Number.isInteger(slot) || slot < 0 || slot + 4 > S.A.length || S.w.rel.has(slot)) continue;
      const targetIndex = S.U(slot) >>> 0;
      const targetEntity = entityByIndex.get(targetIndex);
      if (!targetEntity) continue;
      resolved.push({ targetIndex, register });
      // EnemyGenerator R1 can chain to another EnemyGenerator, and R25 can
      // point to the auxiliary shield. Its other registers can also reference
      // helper objects (notably JumpOutRanxBlocker). Count only verified
      // combat-enemy classes, not every non-generator object in the link table.
      if (String(sourceEntity.n || '') === 'EnemyGenerator'
        && isEnemyGeneratorCombatMember(targetEntity.n)) {
        generatorMembers.add(targetIndex);
      }
    }
    const enemyGeneratorGroupSize = String(sourceEntity.n || '') === 'EnemyGenerator'
      ? generatorMembers.size : null;
    for (const { targetIndex, register } of resolved) {
      let refs = incoming.get(targetIndex);
      if (!refs) incoming.set(targetIndex, refs = []);
      refs.push({
        source: sourceIndex,
        name: String(sourceEntity.n || ''),
        register,
        enemyGeneratorGroupSize
      });
    }
  }
  return incoming;
}

export function scanEnemyRandomizer({ Viewer, EC, getWad, project = {}, instanceReader = instances, donorRoster = ENEMY_DONOR_ROSTER, onProgress = () => {} }) {
  const files = (Viewer.files || []).filter(file => LEVEL_WAD.test(String(file && file.name || ''))
    && !file.projectBuildOutput && !file.projectPreviewTarget);
  const filesByName = new Map(files.map(file => [String(file.name).toLowerCase(), file]));
  const errors = [], excluded = [], missingDonors = [], unsafeDonors = [];
  const donorByName = new Map();
  const donorLevelCache = new Map();

  // Verify the donor levels themselves on every scan. A class name in a class
  // table alone is not enough: it must also be represented by a real arena
  // enemy instance so the source is known to be the intended combat-arena copy.
  for (let donorIndex = 0; donorIndex < donorRoster.length; donorIndex++) {
    const donor = donorRoster[donorIndex];
    const name = String(donor && donor.name || ''), wadName = String(donor && donor.wad || '');
    onProgress({ stage: 'Verifying enemy donors', current: donorIndex + 1, total: donorRoster.length, label: name || wadName });
    if (!name || !wadName || PROTECTED_ENEMY_CLASS.test(name) || !ENEMY_DONOR_NAMES.has(name)) {
      errors.push('invalid or protected donor roster entry: ' + name);
      continue;
    }
    const file = filesByName.get(wadName.toLowerCase());
    if (!file) { missingDonors.push(wadName); continue; }
    try {
      let donorLevel = donorLevelCache.get(wadName.toLowerCase());
      if (!donorLevel) {
        const wad = getWad(wadName), S = wad && wad.A && wad.B && EC.SrcCtx(wad.A, wad.B, file);
        if (!S || !S.w) throw new Error('could not parse donor LCS');
        const reports = typeof EC.classReports === 'function' ? EC.classReports(S.A, S.B) : {};
        donorLevel = { S, reports, entities: instanceReader(wad.A, wad.B, file), nameUses: classNameUseIndex(S) };
        donorLevelCache.set(wadName.toLowerCase(), donorLevel);
      }
      const { S, reports, entities, nameUses } = donorLevel;
      // A literal lookup of the donor's own class name does not make the donor
      // globally unusable: when the destination has no colliding class, the
      // importer can install the donor under its original name and the script
      // lookup remains valid. Treat the root exactly like any other
      // script-sensitive dependency and omit this donor only from destinations
      // where the class is already present and would need a private alias.
      const scriptVariantRisks = enemyDonorScriptVariantRisks(S.w, reports, name, nameUses);
      const instancesForName = entities.filter(entity => entity.n === name);
      if (!instancesForName.length) throw new Error('no instantiated ' + name + ' enemy in ' + wadName);
      const counts = new Set();
      for (const entity of instancesForName) {
        const instance = S.w.instances[entity.i], classRecord = instance && S.w.classes[instance.cls];
        if (!instance || !classRecord || !Number.isInteger(classRecord.ninit)) throw new Error(name + ' has no usable class/register metadata');
        counts.add(classRecord.ninit);
      }
      if (counts.size !== 1) throw new Error(name + ' has inconsistent init-register counts in ' + wadName);
      donorByName.set(name, { name, wad: wadName, ninit: [...counts][0], scriptVariantRisks });
    } catch (error) {
      errors.push(wadName + ' ' + name + ': ' + (error && error.message || error));
    }
  }

  const donorPool = donorRoster.map(donor => donorByName.get(donor.name)).filter(Boolean);
  const donorCounts = Object.fromEntries(donorPool.map(donor => [donor.name, donor.ninit]));
  const records = [], classCounts = Object.create(null), protectedCounts = Object.create(null);
  const targetVariantExclusions = [], spawnerDonorExclusions = [], levelDonorExclusions = [], localDonorOverrides = [];
  let scannedLevels = 0;
  const targetFiles = files.filter(file => !isEnemyArenaSource(file));
  let targetFileIndex = 0;
  for (const file of files) {
    // These are the two read-only donor arenas, not randomization targets.
    if (isEnemyArenaSource(file)) continue;
    onProgress({ stage: 'Scanning enemy placements', current: ++targetFileIndex, total: targetFiles.length, label: file.name });
    scannedLevels++;
    const levelMatch = LEVEL_WAD.exec(String(file.name));
    const level = levelMatch ? levelMatch[1] : String(file.name).replace(/\.LCS$/i, '');
    const wadName = String(file.name), volume = enemyVolumeName(file);
    try {
      const wad = getWad(wadName);
      if (!wad || !wad.A || !wad.B) throw new Error('could not read this LCS WAD');
      const entities = instanceReader(wad.A, wad.B, file), S = EC.SrcCtx(wad.A, wad.B, file);
      if (!S || !S.w) throw new Error('could not parse STRAT instances');
      const linksByEntity = indexLinksByEntity(S.w.links);
      const incomingLinksByEntity = indexIncomingEnemyLinks(entities, S, linksByEntity);
      const targetClassNames = new Set((S.w.classes || []).map(record => String(record && record.name || '')).filter(Boolean));
      const targetClassesByName = new Map((S.w.classes || []).map(record => [String(record && record.name || ''), record]));
      const levelDonorPool = [];
      for (const donor of donorPool) {
        const rule = LEVEL_ENEMY_DONOR_RULES.get(levelEnemyDonorRuleKey(level, donor.name));
        if (rule && rule.mode === 'exclude') {
          levelDonorExclusions.push({ level, wad: wadName, donor: donor.name, reason: rule.reason });
          continue;
        }
        if (rule && rule.mode === 'local') {
          const localClass = targetClassesByName.get(donor.name);
          const localInstance = entities.some(entity => entity.n === donor.name);
          if (!localClass || !localInstance || !Number.isInteger(localClass.ninit)) {
            levelDonorExclusions.push({ level, wad: wadName, donor: donor.name,
              reason: 'the verified destination-native donor implementation is not present in this LCS; the imported arena donor is withheld instead' });
            continue;
          }
          const localDonor = { ...donor, wad: wadName, ninit: localClass.ninit, scriptVariantRisks: [], localLevelVariant: true };
          levelDonorPool.push(localDonor);
          localDonorOverrides.push({ level, wad: wadName, donor: donor.name, sourceWad: donor.wad, reason: rule.reason });
          continue;
        }
        levelDonorPool.push(donor);
      }
      const potentiallyUnsafeDonors = levelDonorPool.filter(donor =>
        (donor.scriptVariantRisks || []).some(risk => targetClassNames.has(risk.name)));
      const targetUnsafeDonors = new Map();
      // Presence of a same-named dependency is enough to make this a potential
      // private-variant collision. Be deliberately conservative here instead
      // of running the full (and expensive) target class-fingerprint analysis
      // during every background scan: if the destination contains a class
      // that donor scripts look up by its literal name, never offer that donor
      // for this level. Levels without that class retain the donor normally.
      for (const donor of potentiallyUnsafeDonors) {
        const unsafeVariants = (donor.scriptVariantRisks || []).filter(risk => targetClassNames.has(risk.name));
        if (!unsafeVariants.length) continue;
        const names = unsafeVariants.map(item => item.name).join(', ');
        const exclusion = {
          level, wad: wadName, donor: donor.name, variants: unsafeVariants,
          reason: 'target contains script-sensitive dependency class(es) ' + names + '; excluded to prevent a private alias from breaking literal script-name lookups'
        };
        targetUnsafeDonors.set(donor.name, exclusion);
        targetVariantExclusions.push(exclusion);
      }
      const dataView = new DataView(S.A.buffer, S.A.byteOffset, S.A.byteLength);
      let baseFingerprint = null;
      // Level-specific 10-01 override: Ranx attached to the EnemyGenerator are
      // genuine hunt-objective enemies. The four unlinked Ranx are spawned by
      // breakable platforms and must not count toward the hunt objective.
      const enemyGeneratorRanx = new Set();
      if (level === '10-01') {
        const entityByIndex = new Map(entities.map(item => [item.i, item]));
        for (const generator of entities) {
          if (String(generator.n || '') !== 'EnemyGenerator') continue;
          const generatorInstance = S.w.instances[generator.i];
          const generatorClass = generatorInstance && S.w.classes[generatorInstance.cls];
          if (!generatorInstance || !generatorClass || !Number.isInteger(generatorClass.ninit)) continue;
          for (const link of linksByEntity.get(generator.i) || []) {
            const register = Number(link[1]);
            if (!Number.isInteger(register) || register < 0 || register >= generatorClass.ninit) continue;
            const slot = generatorInstance.init + register * 4;
            if (S.w.rel.has(slot)) continue;
            const targetIndex = S.U(slot) >>> 0;
            const target = entityByIndex.get(targetIndex);
            if (target && String(target.n || '') === 'Ranx') enemyGeneratorRanx.add(targetIndex);
          }
        }
      }
      for (const entity of entities) {
        const className = String(entity.n || '');
        const levelProtectionReason = LEVEL_PROTECTED_ENEMY_CLASSES.get(level + '|' + className);
        if (PROTECTED_ENEMY_CLASS.test(className) || levelProtectionReason) {
          protectedCounts[className] = (protectedCounts[className] || 0) + 1;
          excluded.push({ level, entity: entity.i, name: className, reason: levelProtectionReason || 'protected enemy: special node/trigger behaviour or level-objective wiring; never randomized' });
          continue;
        }
        if (!ENEMY_DONOR_NAMES.has(className)) continue;
        classCounts[className] = (classCounts[className] || 0) + 1;
        if (level === '10-01' && className === 'Ranx' && !enemyGeneratorRanx.has(entity.i)) {
          excluded.push({ level, entity: entity.i, name: className, reason: '10-01 override: breakable-platform spawn; excluded from enemy randomization so the hunt-the-enemies objective only counts the EnemyGenerator-linked Ranx' });
          continue;
        }
        const instance = S.w.instances[entity.i], classRecord = instance && S.w.classes[instance.cls];
        if (!instance || !classRecord || !Number.isInteger(classRecord.ninit) || classRecord.ninit < 1) {
          excluded.push({ level, entity: entity.i, name: className, reason: 'enemy class has no readable initial-register definition' });
          continue;
        }
        const mod = projectMod(project, wadName, entity.i);
        if (mod && mod.classAlias) {
          excluded.push({ level, entity: entity.i, name: className, reason: 'this instance already has a project class replacement; undo that replacement before rescanning' });
          continue;
        }
        const init = instance.init;
        if (!Number.isInteger(init) || init < 0 || init + classRecord.ninit * 4 > S.A.length) {
          excluded.push({ level, entity: entity.i, name: className, reason: 'enemy initial-register array is outside the LCS data block' });
          continue;
        }
        const baseRegisters = Array.from({ length: classRecord.ninit }, (_, register) => S.U(init + 4 * register) >>> 0);
        const currentRegisters = baseRegisters.slice();
        for (const [registerText, value] of Object.entries(mod && mod.regs || {})) {
          const register = Number(registerText), numeric = Number(value);
          if (!Number.isInteger(register) || register < 0 || register >= currentRegisters.length
            || !Number.isFinite(numeric) || !Number.isInteger(numeric) || numeric < 0 || numeric > 0xffffffff) continue;
          currentRegisters[register] = numeric >>> 0;
        }
        const spawnRegister = enemySpawnRegister(className);
        if (spawnRegister >= classRecord.ninit || S.w.rel.has(init + spawnRegister * 4)) {
          excluded.push({ level, entity: entity.i, name: className, reason: 'the class-specific spawner register R' + spawnRegister + ' is not a readable numeric value' });
          continue;
        }
        const spawnFlag = currentRegisters[spawnRegister];
        if (spawnFlag !== 0 && spawnFlag !== 1) {
          excluded.push({ level, entity: entity.i, name: className, reason: 'R' + spawnRegister + ' is not the supported numeric spawn flag 0 or 1' });
          continue;
        }
        const r0 = currentRegisters[0];
        // Link-table registers can refer to level-specific instance indices.
        // A class swap could reinterpret those references, so keep such special
        // instances unchanged rather than risking a broken trigger/owner link.
        const linkRegisters = (linksByEntity.get(entity.i) || []).map(link => link[1]);
        if (linkRegisters.length) {
          excluded.push({ level, entity: entity.i, name: className, reason: 'one or more registers link to another level instance; kept unchanged to protect level-specific wiring' });
          continue;
        }
        const incomingRefs = incomingLinksByEntity.get(entity.i) || [];
        const nonGeneratorRefs = incomingRefs.filter(ref => ref.name !== 'EnemyGenerator' && ref.name !== 'EnemyGeneratorShield');
        if (nonGeneratorRefs.length) {
          const details = nonGeneratorRefs.map(ref => ref.name + ' #' + ref.source + ' R' + ref.register).join(', ');
          excluded.push({ level, entity: entity.i, name: className, reason: 'another level object links to this enemy (' + details + '); kept unchanged to protect door/turret/trigger wiring' });
          continue;
        }
        const enemyGeneratorGroupsBySource = new Map();
        for (const ref of incomingRefs) {
          if (ref.name !== 'EnemyGenerator' || !Number.isInteger(ref.enemyGeneratorGroupSize)) continue;
          enemyGeneratorGroupsBySource.set(ref.source, {
            index: ref.source,
            combatMemberCount: ref.enemyGeneratorGroupSize
          });
        }
        const enemyGeneratorGroups = [...enemyGeneratorGroupsBySource.values()];
        const enemyGeneratorGroupSizes = enemyGeneratorGroups.map(group => group.combatMemberCount);
        const sourceCompatibility = { level, wad: wadName, name: className, ninit: classRecord.ninit, enemyGeneratorGroupSizes };
        const compatibleDonors = levelDonorPool.filter(donor => donor.name !== className && donorFitsEnemySource(donor, sourceCompatibility));
        const eligibleDonors = compatibleDonors.filter(donor => !targetUnsafeDonors.has(donor.name));
        const fuseDonor = levelDonorPool.find(donor => donor.name === 'FightableFuseLightingRanx');
        const fuseRestriction = fuseDonor && className !== fuseDonor.name
          && donorFitsEnemyRegisters(fuseDonor, classRecord.ninit, className)
          ? enemyDonorSourceRestrictionReason(fuseDonor, sourceCompatibility) : '';
        if (fuseRestriction) {
          const groupLabel = enemyGeneratorGroups.length
            ? enemyGeneratorGroups.map(group => 'EnemyGenerator #' + group.index + ' combat members ' + group.combatMemberCount).join('; ')
            : 'no verified EnemyGenerator parent';
          spawnerDonorExclusions.push({
            level, entity: entity.i, name: className, donor: 'FightableFuseLightingRanx',
            groups: enemyGeneratorGroups, reason: fuseRestriction + (className === 'Kappa' ? '' : ' (' + groupLabel + ')')
          });
        }
        if (!eligibleDonors.length) {
          const scriptSensitive = compatibleDonors.map(donor => targetUnsafeDonors.get(donor.name)).filter(Boolean);
          const reason = scriptSensitive.length
            ? 'all register-compatible donor(s) require private class variants with literal script-name references in ' + wadName
            : (fuseRestriction
              ? fuseRestriction
              : 'no different donor enemy has a compatible register layout or a verified R0-only spawn-flag layout');
          excluded.push({ level, entity: entity.i, name: className, reason });
          continue;
        }
        const shapeSlot = instance.off + 0x34, pathSlot = instance.off + 0x30;
        if (!baseFingerprint) baseFingerprint = { A: EC.fnv(S.A), B: EC.fnv(S.B) };
        records.push({
          key: wadName + '#' + entity.i,
          level, wad: wadName, volume,
          index: entity.i, name: className, ninit: classRecord.ninit,
          init, r0, spawnRegister, spawnFlag,
          registers: currentRegisters,
          enemyGeneratorGroupSizes,
          enemyGeneratorGroups,
          eligibleDonors,
          position: Array.isArray(entity.p) ? entity.p.slice(0, 3) : null,
          rotation: Array.isArray(entity.r) ? entity.r.slice(0, 4) : null,
          shapePtr: dataView.getUint32(shapeSlot, true),
          shapeLinked: S.w.rel.has(shapeSlot),
          pathPtr: dataView.getUint32(pathSlot, true),
          pathLinked: S.w.rel.has(pathSlot),
          baseFingerprint,
          modJson: JSON.stringify(mod || null)
        });
      }
    } catch (error) {
      errors.push(level + ': ' + (error && error.message || error));
    }
  }
  records.sort((a, b) => String(a.volume || '').localeCompare(String(b.volume || ''), undefined, { numeric: true })
    || a.level.localeCompare(b.level, undefined, { numeric: true }) || a.index - b.index);
  onProgress({ stage: 'Enemy scan complete', current: 1, total: 1, label: records.length + ' eligible enemy instances' });
  return {
    records, excluded, errors, missingDonors: [...new Set(missingDonors)], unsafeDonors, targetVariantExclusions, spawnerDonorExclusions, levelDonorExclusions, localDonorOverrides, donorPool, donorCounts,
    selectedDonorNames: donorRoster.map(donor => donor.name), protectedCounts, classCounts, scannedLevels,
    targetVolumes: [...new Set(records.map(record => record.volume).filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
    ready: missingDonors.length === 0 && errors.length === 0 && donorPool.length + unsafeDonors.length === donorRoster.length && donorPool.length > 0 && records.length > 0
  };
}

export function createEnemyShuffle(records, seed = '') {
  const pool = (records || []).slice();
  if (!pool.length) throw new Error('no eligible enemy instances were found');
  const rng = seededRandom(seed || 'i-ninja-enemy-randomizer-default');
  return pool.map(source => {
    const choices = (source.eligibleDonors || []).filter(donor => donor.name !== source.name && donorFitsEnemySource(donor, source));
    if (!choices.length) throw new Error(source.key + ' has no register-compatible replacement type');
    const donor = choices[Math.floor(rng() * choices.length)];
    const sourceSpawnRegister = Number.isInteger(source.spawnRegister) ? source.spawnRegister : enemySpawnRegister(source.name);
    const spawnFlag = Number.isInteger(source.spawnFlag) ? source.spawnFlag : (source.registers || [])[sourceSpawnRegister];
    const donorSpawnRegister = enemySpawnRegister(donor.name);
    const postSwapRegs = {};
    if (sourceSpawnRegister !== donorSpawnRegister || donor.name === 'Rocket_Rax' || R0_ONLY_ENEMY_DONORS.has(donor.name)) {
      // Explicitly carry R0 into the one-register classes after init-array
      // truncation; this is their only register and controls spawner mode.
      postSwapRegs[String(donorSpawnRegister)] = spawnFlag;
    }
    // RanxBlocker R3 is a relative model-variant offset, not a direct colour
    // number. The donor script adds it to Save_GetVar(23), subtracts one and
    // clamps the result to variants 1..5. Retail instances use offsets 0..2.
    // Assign it only after the destination class has been installed/resized.
    if (donor.name === 'RanxBlocker') postSwapRegs['3'] = Math.floor(rng() * 3);
    return { source, donor, postSwapRegs };
  });
}

function assertEnemyRecordFresh(project, getWad, EC, record, fingerprintCache = new Map()) {
  if (enemyProjectModJson(project, record.wad, record.index) !== record.modJson) {
    throw record.level + ' enemy #' + record.index + ' has changed in the project since the scan; scan again before applying';
  }
  // Every enemy in one LCS shares the exact same archive fingerprint. Hashing
  // both full decompressed WAD blocks for every placement made Apply scale as
  // enemies × level-size; cache the fingerprint once per source LCS instead.
  let fingerprint = fingerprintCache.get(record.wad);
  if (!fingerprintCache.has(record.wad)) {
    const wad = getWad(record.wad);
    fingerprint = wad && wad.A && wad.B ? { A: EC.fnv(wad.A), B: EC.fnv(wad.B) } : null;
    fingerprintCache.set(record.wad, fingerprint);
  }
  if (!fingerprint || fingerprint.A !== record.baseFingerprint.A || fingerprint.B !== record.baseFingerprint.B) {
    throw record.level + ' changed after the scan; scan again before applying';
  }
}

function restoreProjectWads(project, snapshots) {
  project.wads = project.wads || {};
  for (const [wad, snapshot] of snapshots) {
    if (snapshot.existed) project.wads[wad] = cloneValue(snapshot.value);
    else delete project.wads[wad];
  }
}

function* applyEnemyShuffleSteps(project, assignments, { getWad, EC, ensureClass, invalidateClassChecks = () => {} } = {}) {
  if (!project || typeof project !== 'object') throw new Error('an open project is required');
  if (typeof ensureClass !== 'function') throw new Error('the class importer is not available');
  const list = Array.isArray(assignments) ? assignments : [];
  if (!list.length) throw new Error('at least one enemy assignment is required');
  const seen = new Set();
  for (const assignment of list) {
    const source = assignment && assignment.source, donor = assignment && assignment.donor;
    if (!source || !donor || !source.wad || !Number.isInteger(source.index)) throw new Error('an enemy assignment is incomplete');
    if (seen.has(source.key)) throw new Error('an enemy instance appears more than once in the shuffle');
    seen.add(source.key);
    if (DONOR_ARENA_WADS.has(source.wad.toUpperCase())) throw new Error('the 70-09/70-10 combat arenas are donor-only and cannot be modified');
    if (!ENEMY_DONOR_NAMES.has(donor.name) || PROTECTED_ENEMY_CLASS.test(donor.name)) throw new Error('protected or unsupported replacement enemy: ' + donor.name);
    if (PROTECTED_ENEMY_CLASS.test(source.name)) throw new Error('protected enemy cannot be changed: ' + source.name);
    // Keep the destination-specific scanner decision authoritative during
    // Apply as well. A stale or externally modified assignment must not
    // bypass Kappa/DragonWolf literal-name protections and reach the importer.
    if (Array.isArray(source.eligibleDonors) && !source.eligibleDonors.some(candidate => candidate
      && candidate.name === donor.name && String(candidate.wad || '').toLowerCase() === String(donor.wad || '').toLowerCase()
      && !!candidate.localLevelVariant === !!donor.localLevelVariant)) {
      throw new Error('replacement donor ' + donor.name + ' from ' + donor.wad + ' is not import-safe for destination ' + source.wad + '; scan and generate again');
    }
    const donorRestriction = enemyDonorSourceRestrictionReason(donor, source);
    if (donorRestriction) throw new Error(source.key + ' cannot use ' + donor.name + ': ' + donorRestriction);
    if (donor.name === source.name || !Number.isInteger(source.ninit) || !Number.isInteger(donor.ninit)
      || !donorFitsEnemySource(donor, source)) {
      throw new Error('replacement for ' + source.key + ' is not register-compatible');
    }
    const sourceSpawnRegister = Number.isInteger(source.spawnRegister) ? source.spawnRegister : enemySpawnRegister(source.name);
    const sourceSpawnFlag = Number.isInteger(source.spawnFlag) ? source.spawnFlag
      : (Array.isArray(source.registers) ? source.registers[sourceSpawnRegister] : source.r0);
    if (sourceSpawnRegister < 0 || sourceSpawnRegister >= source.ninit || (sourceSpawnFlag !== 0 && sourceSpawnFlag !== 1)) {
      throw source.key + ' has an unsupported class-specific spawn flag';
    }
    if (!Array.isArray(source.registers) || source.registers.length !== source.ninit || source.registers[sourceSpawnRegister] !== sourceSpawnFlag) {
      throw source.key + ' register snapshot is incomplete';
    }
    if (source.registers.some(value => !Number.isInteger(value) || value < 0 || value > 0xffffffff)) throw source.key + ' has an invalid register snapshot';
    if (donor.name === 'RanxBlocker' && (!assignment.postSwapRegs || !Number.isInteger(assignment.postSwapRegs['3']) || assignment.postSwapRegs['3'] < 0 || assignment.postSwapRegs['3'] > 2)) {
      throw source.key + ' has no valid post-swap RanxBlocker R3 variant-offset assignment';
    }
    if (R0_ONLY_ENEMY_DONORS.has(donor.name) && (donor.ninit !== 1
      || assignment.postSwapRegs?.['0'] !== sourceSpawnFlag)) {
      throw source.key + ' has no valid post-swap R0 spawner flag for one-register donor ' + donor.name;
    }
  }

  // A batch is atomic: class import failure or cancellation in one level rolls
  // back every class import, dependency record and instance edit made here.
  const targetWads = [...new Set(list.map(item => item.source.wad))];
  const beforeWads = new Map();
  for (let index = 0; index < targetWads.length; index++) {
    const wad = targetWads[index];
    beforeWads.set(wad, {
      existed: !!(project.wads && Object.prototype.hasOwnProperty.call(project.wads, wad)),
      value: project.wads && project.wads[wad] ? cloneValue(project.wads[wad]) : undefined
    });
    yield { stage: 'Snapshotting target project levels', current: index + 1, total: targetWads.length, label: wad };
  }
  const beforeDependencies = cloneValue(project.dependencies || null);
  try {
    const checked = new Set();
    const fingerprintCache = new Map();
    let checkedCount = 0;
    for (const { source } of list) {
      if (checked.has(source.key)) continue;
      assertEnemyRecordFresh(project, getWad, EC, source, fingerprintCache);
      checked.add(source.key);
      checkedCount++;
      if (checkedCount % 40 === 0 || checkedCount === list.length) {
        yield { stage: 'Checking scan snapshots', current: checkedCount, total: list.length, label: source.level };
      }
    }

    const importTasks = new Map();
    for (const { source, donor } of list) {
      const key = source.wad + '|' + donor.wad + '|' + donor.name;
      if (!importTasks.has(key)) importTasks.set(key, { key, source, donor });
    }
    const targetAlias = new Map();
    let importedCount = 0;
    for (const { key, source, donor } of importTasks.values()) {
      const reason = ensureClass(source.wad, donor.wad, donor.name);
      if (reason) throw source.wad + ': could not import ' + donor.name + ' from ' + donor.wad + ': ' + reason;
      const ops = project.wads && project.wads[source.wad] && project.wads[source.wad].classes || [];
      const classPlan = ops.find(item => item && item.from && item.from.w === donor.wad && item.from.name === donor.name);
      // Enemy replacements must retain their complete model-part records.
      // Geometry/material-only part matching can splice a part from a different
      // rig into split_Rax (e.g. the Ranx sword/body assembly), causing detached
      // bones or crashes when the actor is split. copyGraph will still reuse
      // compatible immutable meshes, materials and textures.
      if (classPlan) {
        const force = new Set(Array.isArray(classPlan.forceCopyTypes) ? classPlan.forceCopyTypes : []);
        force.add(0x21);
        force.add(0x22);
        classPlan.forceCopyTypes = [...force];
      }
      const variant = classPlan && (classPlan.variants || []).find(item => item.name === donor.name);
      targetAlias.set(key, variant && variant.alias || donor.name);
      importedCount++;
      yield { stage: 'Importing replacement enemy classes', current: importedCount, total: importTasks.size, label: source.level + ' · ' + donor.name };
    }

    let writtenCount = 0;
    for (const { source, donor, postSwapRegs = {} } of list) {
      const wadProject = project.wads[source.wad];
      if (!wadProject) throw 'class importer did not create target project data for ' + source.wad;
      wadProject.mods = wadProject.mods || {};
      const key = String(source.index);
      const mod = wadProject.mods[key] || (wadProject.mods[key] = { d: [0, 0, 0], dy: 0, dp: 0, dr: 0, regs: {}, texts: {}, sounds: {} });
      const aliasKey = source.wad + '|' + donor.wad + '|' + donor.name;
      // Class aliases are applied before init-register resizing and the regs
      // overlay in editor-core.js. These are semantic post-swap remaps only:
      // Rocket_Rax's spawner flag lives in R3, while normal enemies use R0.
      // The R0-only StrikeForceBallRanx/GuardDog/SpikeyBagaman donors receive
      // an explicit R0 override when their destination init array is shrunk.
      // RanxBlocker R3 is randomized as a retail-range 0..2 model-variant offset.
      mod.classAlias = targetAlias.get(aliasKey);
      const sourceSpawnRegister = Number.isInteger(source.spawnRegister) ? source.spawnRegister : enemySpawnRegister(source.name);
      const sourceSpawnFlag = Number.isInteger(source.spawnFlag) ? source.spawnFlag : source.registers[sourceSpawnRegister];
      const donorSpawnRegister = enemySpawnRegister(donor.name);
      mod.regs = mod.regs || {};
      if (sourceSpawnRegister !== donorSpawnRegister || donor.name === 'Rocket_Rax') {
        mod.regs[String(donorSpawnRegister)] = sourceSpawnFlag;
      }
      if (R0_ONLY_ENEMY_DONORS.has(donor.name)) mod.regs['0'] = postSwapRegs['0'];
      if (donor.name === 'RanxBlocker') mod.regs['3'] = postSwapRegs['3'];
      // Ordinary Ranx has no R3. Remove a prior RanxBlocker model-variant
      // override when its four-register instance is safely shrunk to Ranx.
      if (donor.name === 'Ranx' && source.name === 'RanxBlocker') delete mod.regs['3'];
      writtenCount++;
      if (writtenCount % 60 === 0 || writtenCount === list.length) {
        yield { stage: 'Applying enemy replacements', current: writtenCount, total: list.length, label: source.level + ' · #' + source.index };
      }
    }

    const afterWads = new Map();
    const afterWadsJson = new Map();
    for (let index = 0; index < targetWads.length; index++) {
      const wad = targetWads[index];
      const value = cloneValue(project.wads && project.wads[wad] || null);
      afterWads.set(wad, value);
      afterWadsJson.set(wad, JSON.stringify(value));
      yield { stage: 'Finalising undo snapshots', current: index + 1, total: targetWads.length, label: wad };
    }
    const afterDependencies = cloneValue(project.dependencies || null);
    const afterDependenciesJson = JSON.stringify(afterDependencies);
    let undone = false;
    return {
      applied: list.length,
      levels: targetWads.length,
      undo() {
        if (undone) return false;
        for (const wad of targetWads) {
          const currentExists = !!(project.wads && Object.prototype.hasOwnProperty.call(project.wads, wad));
          const current = currentExists ? JSON.stringify(project.wads[wad]) : null;
          if (current !== afterWadsJson.get(wad)) return false;
        }
        if (JSON.stringify(project.dependencies || null) !== afterDependenciesJson) return false;
        restoreProjectWads(project, beforeWads);
        if (beforeDependencies === null) delete project.dependencies;
        else project.dependencies = cloneValue(beforeDependencies);
        undone = true;
        invalidateClassChecks();
        return true;
      }
    };
  } catch (error) {
    restoreProjectWads(project, beforeWads);
    if (beforeDependencies === null) delete project.dependencies;
    else project.dependencies = cloneValue(beforeDependencies);
    invalidateClassChecks();
    throw error;
  }
}

export function applyEnemyShuffle(project, assignments, options = {}) {
  return drainRandomizerApplySteps(applyEnemyShuffleSteps(project, assignments, options));
}

export function applyEnemyShuffleAsync(project, assignments, options = {}, runtime = {}) {
  return runRandomizerApplySteps(applyEnemyShuffleSteps(project, assignments, options), runtime);
}

function ensureMod(project, wad, index, created) {
  project.wads = project.wads || {};
  let wadProject = project.wads[wad];
  if (!wadProject) { wadProject = project.wads[wad] = { mods: {}, adds: [], del: [] }; created.wads.add(wad); }
  wadProject.mods = wadProject.mods || {};
  const key = String(index);
  let mod = wadProject.mods[key];
  if (!mod) {
    mod = wadProject.mods[key] = { d: [0, 0, 0], dy: 0, dp: 0, dr: 0, regs: {}, texts: {}, sounds: {} };
    created.mods.add(wad + '|' + key);
  }
  return mod;
}

function captureField(project, undo, wad, index, section, key) {
  const mod = projectMod(project, wad, index), values = mod && mod[section];
  const existed = !!values && Object.prototype.hasOwnProperty.call(values, String(key));
  undo.push({ wad, index, section, key: String(key), sectionExisted: !!values, existed, value: existed ? cloneValue(values[String(key)]) : undefined });
}

function assertMissionRecordFresh(project, record) {
  const doorMod = projectMod(project, record.wad, record.door.index);
  const currentDoorOverride = editedText(doorMod, record.door.slot);
  const currentDoorTarget = currentDoorOverride === undefined
    ? (record.door.baseTarget === undefined ? record.door.target : record.door.baseTarget)
    : currentDoorOverride;
  if (String(currentDoorTarget) !== String(record.door.target)) {
    throw `${record.level} MissionSelectDoor #${record.door.index} changed after the scan; scan again before applying`;
  }
  const senseiMod = projectMod(project, record.wad, record.sensei.index);
  for (const register of OBJECTIVE_REGISTERS) {
    const override = senseiMod && senseiMod.regs ? senseiMod.regs[String(register)] : undefined;
    const base = record.sensei.baseRegs && record.sensei.baseRegs[register];
    const current = override === undefined ? (base === undefined ? record.sensei.regs[register] : base) : override;
    if ((Number(current) >>> 0) !== (Number(record.sensei.regs[register]) >>> 0)) {
      throw `${record.level} Sensei_MissionSelect #${record.sensei.index} R${register} changed after the scan; scan again before applying`;
    }
  }
  if (record.sensei.r9 && Array.isArray(record.sensei.r9.textSlots)) {
    for (let language = 0; language < record.sensei.r9.textSlots.length; language++) {
      const slot = record.sensei.r9.textSlots[language];
      const override = editedText(senseiMod, slot);
      const base = record.sensei.r9.baseValues && record.sensei.r9.baseValues[language];
      const current = override === undefined ? (base === undefined ? record.sensei.r9.values[language] : base) : override;
      if (String(current) !== String(record.sensei.r9.values[language])) {
        throw `${record.level} Sensei_MissionSelect #${record.sensei.index} R9 display text changed after the scan; scan again before applying`;
      }
    }
  }
}

function assertGuardianRecordFresh(project, record) {
  const mod = projectMod(project, record.wad, record.guardianIndex);
  const currentText = editedText(mod, record.levelSlot);
  const currentTarget = currentText === undefined ? record.baseTarget : currentText;
  if (String(currentTarget) !== String(record.target)) {
    throw `${record.level} ${record.guardianName} ${record.offerLabel} destination changed after the scan; scan again before applying`;
  }
  const override = mod && mod.regs ? mod.regs[String(record.priceRegister)] : undefined;
  const currentPrice = override === undefined ? record.basePrice : Number(override);
  if (Number(currentPrice) !== Number(record.price)) {
    throw `${record.level} ${record.guardianName} ${record.offerLabel} coin price changed after the scan; scan again before applying`;
  }
}

export function applyMissionShuffle(project, assignments) {
  if (!project || typeof project !== 'object') throw new Error('an open project is required');
  const list = Array.isArray(assignments) ? assignments : [];
  if (list.length < 2) throw new Error('at least two mission assignments are required');
  const sources = new Set(), donors = new Set();
  for (const assignment of list) {
    const source = assignment && assignment.source, donor = assignment && assignment.donor, target = assignment && assignment.target;
    if (!source || !donor || !source.door || !source.sensei || !donor.door || !donor.sensei) throw new Error('a shuffle assignment is incomplete');
    if (sources.has(source.key) || donors.has(donor.key)) throw new Error('shuffle assignments must use each door slot exactly once');
    if (source.key === donor.key) throw new Error('a mission cannot be assigned to its own slot');
    sources.add(source.key); donors.add(donor.key);
    if (!Number.isInteger(source.door.slot) || source.door.slot !== source.door.init || !Number.isInteger(source.sensei.index)) throw new Error('source register/text slot metadata is invalid');
    if (String(target || '') !== String(donor.door.target || '') || !LEVEL_ID.test(String(target || '')) || String(target) === String(source.door.target)) throw new Error('each assigned door must receive a different valid donor destination');
    if (OBJECTIVE_REGISTERS.some(k => !Number.isFinite(Number(donor.sensei.regs[k])))) throw new Error('donor replay objective registers are incomplete');
    if (scoreObjective(donor.sensei.regs).conflict) throw new Error('donor has two different high-score targets and cannot be safely copied');
    if (scoreObjective(donor.sensei.regs).active && (!source.sensei.r9 || !Array.isArray(source.sensei.r9.textSlots) || source.sensei.r9.textSlots.length !== 5)) {
      throw new Error('source Sensei has no safe five-language R9 display table for the destination high-score objective');
    }
  }
  if (sources.size !== donors.size || [...sources].some(key => !donors.has(key))) throw new Error('every original MissionSelectDoor slot must be assigned exactly once');

  // A scan can be stale if the user edits a door or Sensei before applying.
  // Verify the effective R0 and objective registers against the project before
  // mutating any slot, so the batch never overwrites intervening user edits.
  const checkedRecords = new Set();
  for (const { source, donor } of list) {
    for (const record of [source, donor]) {
      if (checkedRecords.has(record.key)) continue;
      assertMissionRecordFresh(project, record);
      checkedRecords.add(record.key);
    }
  }

  const undo = [], created = { wads: new Set(), mods: new Set() };
  try {
    for (const { source, donor, target } of list) {
      const doorMod = ensureMod(project, source.wad, source.door.index, created);
      captureField(project, undo, source.wad, source.door.index, 'texts', source.door.slot);
      doorMod.texts = doorMod.texts || {};
      doorMod.texts[String(source.door.slot)] = {
        owner: source.door.init,
        slot: source.door.slot,
        ownerKind: 'init',
        value: String(target)
      };

      const senseiMod = ensureMod(project, source.wad, source.sensei.index, created);
      for (const register of OBJECTIVE_REGISTERS) {
        captureField(project, undo, source.wad, source.sensei.index, 'regs', register);
        senseiMod.regs = senseiMod.regs || {};
        senseiMod.regs[String(register)] = donor.sensei.regs[register] >>> 0;
      }

      const score = scoreObjective(donor.sensei.regs);
      if (score.active) {
        const formatted = donor.sensei.r9 && donor.sensei.r9.values || [];
        for (let language = 0; language < 5; language++) {
          const slot = source.sensei.r9.textSlots[language];
          captureField(project, undo, source.wad, source.sensei.index, 'texts', slot);
          // R9 is a formatted display label for the selected replay score.
          // Recompute it from the donor's objective register rather than
          // trusting a possibly stale project-side label override.
          const value = formatMissionScore(score.value, language);
          senseiMod.texts = senseiMod.texts || {};
          senseiMod.texts[String(slot)] = {
            owner: source.sensei.r9.tableOff,
            slot,
            ownerKind: 'data',
            allowEmptyPointer: true,
            value
          };
        }
      }
    }
  } catch (error) {
    restoreMissionShuffle(project, undo, created);
    throw error;
  }
  let reverted = false;
  return {
    applied: list.length,
    undo: () => {
      if (reverted) return false;
      restoreMissionShuffle(project, undo, created); reverted = true; return true;
    }
  };
}

export function applyGuardianShuffle(project, assignments) {
  if (!project || typeof project !== 'object') throw new Error('an open project is required');
  const list = Array.isArray(assignments) ? assignments : [];
  if (list.length < 4) throw new Error('at least four Guardian offer assignments are required');
  const sources = new Set(), donors = new Set();
  for (const assignment of list) {
    const source = assignment && assignment.source, donor = assignment && assignment.donor;
    const target = assignment && assignment.target, price = Number(assignment && assignment.price);
    if (!source || !donor || !donor.key || !donor.guardianName || !source.wad || !Number.isInteger(source.guardianIndex)
      || !Number.isInteger(source.guardianInit) || !Number.isInteger(source.levelSlot)
      || !Number.isInteger(source.priceRegister)) throw new Error('a Guardian offer assignment is incomplete');
    if (sources.has(source.key) || donors.has(donor.key)) throw new Error('Guardian shuffle assignments must use each offer slot exactly once');
    if (source.key === donor.key || source.guardianName === donor.guardianName) throw new Error('a Guardian offer must receive a 70-series level from a different Guardian');
    sources.add(source.key); donors.add(donor.key);
    if (String(target || '') !== String(donor.target || '') || !/^70-\d{2}$/.test(String(target || ''))
      || String(target) === String(source.target)) throw new Error('each Guardian offer must receive a different valid 70-series level');
    if (!Number.isSafeInteger(price) || price <= 0) throw new Error('each Guardian offer must have a positive integer coin price');
    const basePrice = Number(source.price);
    if (!Number.isSafeInteger(basePrice) || basePrice <= 0 || price < Math.ceil(basePrice * 0.8) || price > Math.floor(basePrice * 1.2)) {
      throw new Error('Guardian coin price must remain within +/-20% of the receiving offer slot price');
    }
  }
  if (sources.size !== donors.size || [...sources].some(key => !donors.has(key))) {
    throw new Error('every original Guardian offer must be assigned exactly once');
  }
  for (const record of list.map(item => item.source)) assertGuardianRecordFresh(project, record);

  const undo = [], created = { wads: new Set(), mods: new Set() };
  try {
    for (const { source, target, price } of list) {
      const mod = ensureMod(project, source.wad, source.guardianIndex, created);
      captureField(project, undo, source.wad, source.guardianIndex, 'texts', source.levelSlot);
      mod.texts = mod.texts || {};
      mod.texts[String(source.levelSlot)] = {
        owner: source.guardianInit,
        slot: source.levelSlot,
        ownerKind: 'init',
        value: String(target)
      };
      captureField(project, undo, source.wad, source.guardianIndex, 'regs', source.priceRegister);
      mod.regs = mod.regs || {};
      mod.regs[String(source.priceRegister)] = price >>> 0;
    }
  } catch (error) {
    restoreMissionShuffle(project, undo, created);
    throw error;
  }
  let reverted = false;
  return {
    applied: list.length,
    undo: () => {
      if (reverted) return false;
      restoreMissionShuffle(project, undo, created); reverted = true; return true;
    }
  };
}

function restoreMissionShuffle(project, undo, created) {
  for (let i = undo.length - 1; i >= 0; i--) {
    const entry = undo[i], wadProject = project.wads && project.wads[entry.wad], mod = wadProject && wadProject.mods && wadProject.mods[String(entry.index)];
    if (!mod) continue;
    mod[entry.section] = mod[entry.section] || {};
    if (entry.existed) mod[entry.section][entry.key] = cloneValue(entry.value);
    else delete mod[entry.section][entry.key];
    if (!entry.sectionExisted && mod[entry.section] && !Object.keys(mod[entry.section]).length) delete mod[entry.section];
  }
  for (const key of created.mods) {
    const split = key.lastIndexOf('|'), wad = key.slice(0, split), index = key.slice(split + 1);
    const wadProject = project.wads && project.wads[wad], mod = wadProject && wadProject.mods && wadProject.mods[index];
    if (!mod) continue;
    const knownKeys = new Set(['d', 'dy', 'dp', 'dr', 'regs', 'texts', 'sounds']);
    const hasUnknownFields = Object.keys(mod).some(field => !knownKeys.has(field));
    const hasEdits = hasUnknownFields || (mod.d || []).some(value => value) || mod.dy || mod.dp || mod.dr || Object.keys(mod.regs || {}).length || Object.keys(mod.texts || {}).length || Object.keys(mod.sounds || {}).length || mod.trigger || mod.path || mod.lk && mod.lk.length || mod.classAlias || mod.classClone;
    if (!hasEdits) delete wadProject.mods[index];
  }
  for (const wad of created.wads) {
    const wadProject = project.wads && project.wads[wad];
    if (wadProject && !Object.keys(wadProject.mods || {}).length && !(wadProject.adds || []).length && !(wadProject.del || []).length) delete project.wads[wad];
  }
}

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

export function installMissionRandomizer({ Viewer, EC, getProject, getWad, summary = () => {}, instanceReader = instances, ensureClass, invalidateClassChecks = () => {}, avlOk = () => false }) {
  const root = Viewer.$('rand');
  if (!root) return { scan: () => null, generate: () => null, apply: () => null, scanEnemies: () => null, generateEnemies: () => null, applyEnemies: () => null };
  root.innerHTML = `
    <div style="max-width:1120px;margin:0 auto">
      <h2 style="margin:0 0 6px">Mission randomizer</h2>
      <p style="color:#9aa;margin:4px 0 10px">Only individual <b>MissionSelectDoor</b> objects in the 10–50.vol archives are considered. BossDoor and HUBtoHUBDoor objects are ignored; Guardian actors are left untouched without excluding other mission slots in the same LCS. All 70-series destinations are excluded from the standard replay-objective pool. Enable the separate Guardian option to shuffle the eight Guardian offers between Yang, Aria, Twikki and Zarola and vary their coin prices by ±20%; 70-series levels keep their existing Red Coins and receive no replay-objective data. Each standard door is paired with its nearby Sensei_MissionSelect using the script's radius lookup when available.</p>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:8px 0">
        <button id="mr_scan">Scan MissionSelectDoors</button>
        <label>Seed <input id="mr_seed" type="text" maxlength="80" placeholder="optional seed" style="width:150px;background:#101419;color:#ddd;border:1px solid #444"></label>
        <button id="mr_generate" disabled>Generate shuffle</button>
        <button id="mr_apply" disabled>Apply to project</button>
        <button id="mr_undo" disabled>Undo last apply</button>
      </div>
      <label style="display:block;color:#cbd5e1;font-size:12px;margin:5px 0" title="Separately shuffles the eight 70-series offers stored by Guardian actors. These levels stay out of the normal MissionSelectDoor/replay-objective pool."><input id="mr_guardian_enabled" type="checkbox" style="accent-color:#69b8a5"> Also shuffle <b>Guardian_</b> offers (70-series levels + coin prices varied by ±20%)</label>
      <div id="mr_guardian_note" style="color:#9aa;font-size:11px;margin:4px 0">Guardian offers are left untouched unless this option is enabled.</div>
      <label id="mr_fallback_review" style="display:none;color:#fc6;font-size:12px;margin:5px 0"><input id="mr_confirm_fallback" type="checkbox"> I have reviewed the mutual-nearest proximity pairings in the preview and confirmed they match the intended Sensei/door pairs.</label>
      <div id="mr_progress" style="display:none;margin:6px 0;padding:7px;background:#111820;border:1px solid #344;border-radius:5px"><div style="display:flex;gap:8px;align-items:center"><progress id="mr_progress_bar" max="100" value="0" style="flex:1;height:12px"></progress><button id="mr_cancel_scan">Cancel scan</button></div><div id="mr_progress_label" style="color:#9ab;font-size:11px;margin-top:4px" aria-live="polite">Preparing scan</div></div>
      <div id="mr_status" style="white-space:pre-wrap;color:#fc6;margin:7px 0">Load 10.vol, 20.vol, 30.vol, 40.vol and 50.vol, then scan for MissionSelectDoor objects.</div>
      <div id="mr_preview" style="overflow:auto"></div>
      <details id="mr_exclusions" style="margin-top:12px"><summary style="cursor:pointer;color:#9ab">Excluded doors and scan notes</summary><div id="mr_exclusion_list" style="white-space:pre-wrap;color:#9aa;margin-top:6px"></div></details>
      <div style="margin-top:12px;color:#899;font-size:11px;line-height:1.45">Objective transfer copies R3/R4/R6/R7 from the donor door slot's paired Sensei_MissionSelect. The source slot's belt locks R5/R8 are not changed. For high-score objectives, the five-language R9 label is refreshed too. New destinations are guaranteed to differ from each source door's current destination. Changes are project edits only; save the project and use Build patched .vol to apply them to game archives.</div>
      <hr style="border:0;border-top:1px solid #344;margin:22px 0 16px">
      <h2 style="margin:0 0 6px">Enemy randomizer</h2>
      <p style="color:#9aa;margin:4px 0 10px">Uses the 11 enemy classes instantiated in <b>70-09.LCS</b> and <b>70-10.LCS</b> as donors. Those two arena levels are read-only and never randomized. Every other currently loaded LCS level is scanned. Mine_LayerRax_Patrol, CopterRanx, Ranx/Rax Captains and Kappa Captains are protected. Normal Kappa remains a replacement donor only where the destination has no conflicting Kappa/KappaHead class, because KappaHand scripts look up those names literally; it remains a valid target for other donors. The spawner flag follows its class-specific register: R0 for normal enemies, R3 for Rocket_Rax. The one-register <b>StrikeForceBallRanx</b>, <b>GuardDog</b> and <b>SpikeyBagaman</b> donors can replace longer-register enemies; their R0 spawner flag is explicitly preserved and unused source-only trailing registers are discarded. Normal Ranx can also replace RanxBlocker: its class-specific R3 model-variant offset is safely dropped when the instance shrinks from four registers to three. Other replacements must have at least as many init registers as the original enemy. FightableFuseLightingRanx is only offered for EnemyGenerator groups with at least two linked spawn members; it is withheld from single-enemy or ungrouped spawners. In <b>10-01.LCS</b>, only Ranx linked from the EnemyGenerator are randomized; Ranx spawned by breakable platforms are excluded. Position, rotation, waypoint pointer and trigger-zone shape are retained. When a replacement is <b>RanxBlocker</b>, its R3 model-variant offset is assigned a seeded value from 0–2 after the class swap. The donor script adds R3 to <code>Save_GetVar(23)</code> before clamping to one of five model variants; R3 is not a direct colour number. Instances with level-instance link registers are left untouched.</p>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:8px 0">
        <button id="er_scan">Scan enemies</button>
        <label>Seed <input id="er_seed" type="text" maxlength="80" placeholder="optional seed" style="width:150px;background:#101419;color:#ddd;border:1px solid #444"></label>
        <button id="er_generate" disabled>Generate replacements</button>
        <button id="er_apply" disabled>Apply to project</button>
        <button id="er_undo" disabled>Undo last apply</button>
      </div>
      <fieldset id="er_donor_filter" style="margin:8px 0 12px;padding:9px 11px;border:1px solid #344;border-radius:6px;min-width:0">
        <legend style="padding:0 5px;color:#cbd5e1;font-size:13px;font-weight:600">Replacement enemy types</legend>
        <div style="display:flex;gap:7px;align-items:center;flex-wrap:wrap;margin-bottom:8px">
          <span style="color:#9aa;font-size:11px;flex:1 1 280px">Checked types can appear as replacements. Unchecked types will not be introduced; existing enemies of those types can still be replaced by checked types.</span>
          <button type="button" id="er_donors_all" style="font-size:11px;padding:3px 8px">Select all</button>
          <button type="button" id="er_donors_none" style="font-size:11px;padding:3px 8px">Clear all</button>
        </div>
        <div id="er_donor_options" role="group" aria-label="Replacement enemy types" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:6px 12px">
          ${ENEMY_DONOR_ROSTER.map((enemy, index) => `<label style="display:flex;gap:7px;align-items:center;color:#d5dce5;font-size:12px;min-width:0"><input type="checkbox" data-enemy-donor="${escapeHtml(enemy.name)}" checked style="accent-color:#69b8a5"><span>${escapeHtml(enemy.name)}</span></label>`).join('')}
        </div>
        <div id="er_donor_count" style="color:#9aa;font-size:11px;margin-top:7px">${ENEMY_DONOR_ROSTER.length} of ${ENEMY_DONOR_ROSTER.length} replacement types enabled</div>
      </fieldset>
      <div id="er_progress" style="display:none;margin:6px 0;padding:7px;background:#111820;border:1px solid #344;border-radius:5px"><div style="display:flex;gap:8px;align-items:center"><progress id="er_progress_bar" max="100" value="0" style="flex:1;height:12px"></progress><button id="er_cancel_scan">Cancel scan</button></div><div id="er_progress_label" style="color:#9ab;font-size:11px;margin-top:4px" aria-live="polite">Preparing scan</div></div>
      <div id="er_status" style="white-space:pre-wrap;color:#fc6;margin:7px 0">Load the game volumes including 70.vol (the two arena donor levels), then scan. All currently loaded non-arena LCS levels are considered.</div>
      <div id="er_preview" style="overflow:auto"></div>
      <details id="er_exclusions" style="margin-top:12px"><summary style="cursor:pointer;color:#9ab">Protected enemies, skipped instances and scan notes</summary><div id="er_exclusion_list" style="white-space:pre-wrap;color:#9aa;margin-top:6px"></div></details>
      <div style="margin-top:12px;color:#899;font-size:11px;line-height:1.45">The class swap preserves all shared register values except the explicit class-specific mappings: Rocket_Rax receives the effective spawn flag in R3 (and maps its own R3 spawn flag back to R0 when changed to a normal enemy); RanxBlocker R3 is set to a seeded model-variant offset from 0–2 after the class swap. The script combines it with Save_GetVar(23) and clamps the selection to variants 1–5. Other registers, position/rotation, waypoint data and trigger shape remain unchanged. New register slots required by a larger replacement class start at zero. Cross-level class scripts and their dependencies are imported through the editor's class-import system. Load 70.avl and the matching .avl for each target volume when sound dependencies are required; a missing audio archive stops and rolls back the whole batch. Project edits remain reversible until saved.</div>
    </div>`;

  let scanResult = null, assignments = null, guardianAssignments = null;
  let enemyScanResult = null, enemyAssignments = null;
  let missionScanTask = null, enemyScanTask = null;
  const enemyUndoStack = [];
  let pairingReviewAccepted = false;
  const undoStack = [];
  const status = message => { const node = Viewer.$('mr_status'); if (node) node.textContent = message; };
  const enemyStatus = message => { const node = Viewer.$('er_status'); if (node) node.textContent = message; };
  const updateProgress = (prefix, progress) => {
    const safe = prefix === 'er' ? 'er' : 'mr';
    const wrap = Viewer.$(safe + '_progress'), bar = Viewer.$(safe + '_progress_bar'), label = Viewer.$(safe + '_progress_label');
    if (!wrap || !bar || !label) return;
    wrap.style.display = 'block';
    const total = Math.max(1, Number(progress.total) || 1), current = Math.max(0, Number(progress.current) || 0);
    bar.value = Math.max(0, Math.min(100, Math.round(current / total * 100)));
    label.textContent = (progress.stage || 'Working') + ' · ' + current + ' / ' + total + (progress.label ? ' · ' + progress.label : '');
  };
  const hideProgress = prefix => { const node = Viewer.$(prefix + '_progress'); if (node) node.style.display = 'none'; };
  function cancelMissionScan() { if (!missionScanTask) return false; const task = missionScanTask; missionScanTask = null; task.cancel(); hideProgress('mr'); Viewer.$('mr_scan').disabled = false; status('Mission scan cancelled. No project changes were made.'); return true; }
  function cancelEnemyScan() { if (!enemyScanTask) return false; const task = enemyScanTask; enemyScanTask = null; task.cancel(); hideProgress('er'); Viewer.$('er_scan').disabled = false; enemyStatus('Enemy scan cancelled. No project changes were made.'); return true; }
  const enemyDonorInputs = () => {
    const node = Viewer.$('er_donor_options');
    return node && typeof node.querySelectorAll === 'function' ? [...node.querySelectorAll('input[data-enemy-donor]')] : [];
  };
  const selectedEnemyDonorRoster = () => {
    const selected = new Set(enemyDonorInputs().filter(input => input.checked)
      .map(input => input.getAttribute('data-enemy-donor') || input.dataset && input.dataset.enemyDonor).filter(Boolean));
    return ENEMY_DONOR_ROSTER.filter(enemy => selected.has(enemy.name));
  };
  const updateEnemyDonorCount = () => {
    const count = selectedEnemyDonorRoster().length;
    const node = Viewer.$('er_donor_count');
    if (node) node.textContent = count + ' of ' + ENEMY_DONOR_ROSTER.length + ' replacement types enabled';
    return count;
  };
  function invalidateEnemyDonorSelection() {
    if (enemyScanTask) cancelEnemyScan();
    enemyScanResult = null; enemyAssignments = null;
    Viewer.$('er_generate').disabled = true; Viewer.$('er_apply').disabled = true;
    updateEnemyDonorCount(); renderEnemyPreview(); renderEnemyExcluded();
    enemyStatus('Replacement enemy types changed. Scan enemies again to rebuild the eligible pool before generating replacements.');
  }
  const renderEnemyExcluded = () => {
    const node = Viewer.$('er_exclusion_list');
    if (!node) return;
    if (!enemyScanResult) { node.textContent = ''; return; }
    const lines = [];
    for (const item of enemyScanResult.excluded || []) lines.push(item.level + ' #' + item.entity + ' ' + item.name + ': ' + item.reason);
    for (const error of enemyScanResult.errors || []) lines.push('scan error: ' + error);
    for (const donor of enemyScanResult.unsafeDonors || []) lines.push('unsafe donor omitted: ' + donor.name + ' from ' + donor.wad + ' (' + donor.reason + (donor.owners && donor.owners.length ? '; referenced by ' + donor.owners.join(', ') : '') + ')');
    for (const item of enemyScanResult.spawnerDonorExclusions || []) lines.push(item.level + ' #' + item.entity + ' ' + item.name + ': ' + item.donor + ' donor withheld (' + item.reason + ')');
    for (const item of enemyScanResult.levelDonorExclusions || []) lines.push(item.level + ': ' + item.donor + ' donor withheld for this destination (' + item.reason + ')');
    for (const item of enemyScanResult.localDonorOverrides || []) lines.push(item.level + ': using native ' + item.donor + ' donor from ' + item.wad + ' instead of ' + item.sourceWad + ' (' + item.reason + ')');
    for (const wad of enemyScanResult.missingDonors || []) lines.push('missing donor level: ' + wad);
    node.textContent = lines.length ? lines.join('\n') : 'No protected or skipped enemy instances.';
  };
  const renderEnemyPreview = () => {
    const node = Viewer.$('er_preview');
    if (!node) return;
    if (!enemyAssignments || !enemyAssignments.length) { node.innerHTML = ''; return; }
    const counts = new Map();
    for (const { source, donor } of enemyAssignments) {
      const key = source.name + '|' + donor.name;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    const summaryRows = [...counts].sort((a, b) => a[0].localeCompare(b[0])).map(([key, count]) => {
      const [from, to] = key.split('|');
      return `<tr><td>${escapeHtml(from)}</td><td style="color:#8fd">${escapeHtml(to)}</td><td style="text-align:right">${count}</td></tr>`;
    }).join('');
    const detailRows = enemyAssignments.map(({ source, donor, postSwapRegs = {} }) => {
      const sourceSpawnRegister = Number.isInteger(source.spawnRegister) ? source.spawnRegister : enemySpawnRegister(source.name);
      const sourceSpawnFlag = Number.isInteger(source.spawnFlag) ? source.spawnFlag : (source.registers || [])[sourceSpawnRegister];
      let special = 'R' + sourceSpawnRegister + '=' + sourceSpawnFlag + ' spawn';
      if (sourceSpawnRegister !== enemySpawnRegister(donor.name) || donor.name === 'Rocket_Rax') special += ' → R' + enemySpawnRegister(donor.name);
      if (donor.name === 'RanxBlocker') special += ' · R3 offset=' + postSwapRegs['3'];
      return `<tr><td>${escapeHtml(source.level)} <span style="color:#899">#${source.index}</span></td><td>${escapeHtml(source.name)}</td><td style="color:#8fd">${escapeHtml(donor.name)}</td><td>${escapeHtml(special)}</td><td>${source.ninit} → ${donor.ninit} registers</td><td>trigger/path kept</td></tr>`;
    }).join('');
    node.innerHTML = `<div style="margin:5px 0 10px;color:#9ab;font-size:12px">${enemyAssignments.length} enemy instance(s) assigned across ${new Set(enemyAssignments.map(x => x.source.wad)).size} level(s). Each replacement differs from the original type; most donors have at least as many init registers as the target, with three documented one-register donors handled by explicit R0 mapping. Rocket_Rax spawn flags map through R3; RanxBlocker receives a post-swap R3 model-variant offset.</div><table style="border-collapse:collapse;width:min(700px,100%);font-size:12px"><thead><tr style="color:#9ab;text-align:left"><th style="padding:5px;border-bottom:1px solid #445">Original type</th><th style="padding:5px;border-bottom:1px solid #445">Replacement type</th><th style="padding:5px;border-bottom:1px solid #445;text-align:right">Instances</th></tr></thead><tbody>${summaryRows}</tbody></table><details style="margin-top:9px"><summary style="cursor:pointer;color:#9ab">Show all ${enemyAssignments.length} instance replacements</summary><div style="overflow:auto;margin-top:6px"><table style="border-collapse:collapse;width:100%;font-size:12px"><thead><tr style="color:#9ab;text-align:left"><th style="padding:5px;border-bottom:1px solid #445">Level / object</th><th style="padding:5px;border-bottom:1px solid #445">Original</th><th style="padding:5px;border-bottom:1px solid #445">Replacement</th><th style="padding:5px;border-bottom:1px solid #445">Spawn / special registers</th><th style="padding:5px;border-bottom:1px solid #445">Init registers</th><th style="padding:5px;border-bottom:1px solid #445">Trigger / path</th></tr></thead><tbody>${detailRows}</tbody></table></div></details>`;
  };
  const renderExcluded = () => {
    const node = Viewer.$('mr_exclusion_list');
    if (!node) return;
    if (!scanResult) { node.textContent = ''; return; }
    const lines = [];
    for (const item of scanResult.excluded || []) lines.push(item.level + ' #' + item.entity + ': ' + item.reason);
    for (const error of scanResult.errors || []) lines.push('scan error: ' + error);
    for (const guardian of scanResult.guardianObjects || []) {
      lines.push(guardian.level + ' #' + guardian.entity + ': ' + guardian.name + ' — Guardian actor left untouched by standard door shuffle; other mission slots in this LCS remain eligible');
    }
    for (const issue of scanResult.guardianIssues || []) lines.push('Guardian shuffle unavailable: ' + issue);
    node.textContent = lines.length ? lines.join('\n') : 'No exclusions or scan errors.';
  };
  const guardianShuffleEnabled = () => !!Viewer.$('mr_guardian_enabled')?.checked;
  const updateMissionGenerateButton = () => {
    const includeGuardians = guardianShuffleEnabled();
    const standardReady = !!(scanResult && scanResult.ready);
    const guardianReady = !!(scanResult && scanResult.guardianReady);
    const needsReview = standardReady && scanResult.records.some(record => record.pairing === 'mutual-nearest proximity') && !pairingReviewAccepted;
    Viewer.$('mr_generate').disabled = includeGuardians
      ? (!guardianReady || needsReview)
      : (!standardReady || needsReview);
    const note = Viewer.$('mr_guardian_note');
    if (note && scanResult) {
      const count = (scanResult.guardianRecords || []).length;
      if (!includeGuardians) note.textContent = count
        ? count + ' Guardian offer slot(s) found. They are separate from the standard level/replay-objective pool and remain untouched unless enabled.'
        : 'No Guardian offer slots have been scanned yet.';
      else if (guardianReady) note.textContent = count + ' Guardian offer slot(s) ready. They will be shuffled separately; their own price tiers receive seeded ±20% variation.';
      else note.textContent = 'Guardian shuffle blocked: ' + (scanResult.guardianIssues || []).join('; ');
    }
    return !Viewer.$('mr_generate').disabled;
  };
  const renderPreview = () => {
    const node = Viewer.$('mr_preview');
    if (!node) return;
    const sections = [];
    if (assignments && assignments.length) {
      const rows = assignments.map(({ source, donor, target }) => `<tr><td>${escapeHtml(source.level)} <span style="color:#899">#${source.door.index}</span></td><td>${escapeHtml(source.door.target)}</td><td style="color:#8fd">${escapeHtml(target)}</td><td>${escapeHtml(donor.level)} <span style="color:#899">#${donor.door.index}</span></td><td>${[3, 4, 6, 7].map(k => 'R' + k + '=' + (donor.sensei.regs[k] >>> 0)).join(' · ')}</td><td>R5/R8 kept</td><td>${escapeHtml(source.pairing)} (${source.pairingDistance.toFixed(1)} units)</td></tr>`).join('');
      sections.push(`<h3 style="margin:10px 0 4px;font-size:13px">Standard level doors</h3><table style="border-collapse:collapse;width:100%;font-size:12px"><thead><tr style="color:#9ab;text-align:left"><th style="padding:5px;border-bottom:1px solid #445">Door slot</th><th style="padding:5px;border-bottom:1px solid #445">Current target</th><th style="padding:5px;border-bottom:1px solid #445">New target</th><th style="padding:5px;border-bottom:1px solid #445">Objective source</th><th style="padding:5px;border-bottom:1px solid #445">Transferred objectives</th><th style="padding:5px;border-bottom:1px solid #445">Belt locks</th><th style="padding:5px;border-bottom:1px solid #445">Pairing</th></tr></thead><tbody>${rows}</tbody></table>`);
    }
    if (guardianAssignments && guardianAssignments.length) {
      const rows = guardianAssignments.map(({ source, donor, target, price, variance }) => {
        const delta = (variance >= 0 ? '+' : '') + (variance * 100).toFixed(1) + '%';
        return `<tr><td>${escapeHtml(source.guardianName)} <span style="color:#899">${escapeHtml(source.offerLabel)}</span></td><td>${escapeHtml(source.target)}</td><td style="color:#8fd">${escapeHtml(target)}</td><td>${escapeHtml(donor.guardianName)}</td><td>${Number(source.price).toLocaleString('en-GB')}</td><td style="color:#8fd">${Number(price).toLocaleString('en-GB')} <span style="color:#9ab">(${delta})</span></td></tr>`;
      }).join('');
      sections.push(`<h3 style="margin:14px 0 4px;font-size:13px">Guardian offers · separate 70-series shuffle</h3><div style="color:#9aa;font-size:11px;margin-bottom:5px">Only the Guardian level-string and coin-price registers change. Offer price tiers stay with their receiving Guardian slot; each price varies by ±20%. No replay objectives are copied and 70-series levels are not added to the standard pool.</div><div style="overflow:auto"><table style="border-collapse:collapse;width:100%;font-size:12px"><thead><tr style="color:#9ab;text-align:left"><th style="padding:5px;border-bottom:1px solid #445">Guardian / offer</th><th style="padding:5px;border-bottom:1px solid #445">Current 70 level</th><th style="padding:5px;border-bottom:1px solid #445">New 70 level</th><th style="padding:5px;border-bottom:1px solid #445">Level from</th><th style="padding:5px;border-bottom:1px solid #445">Base price</th><th style="padding:5px;border-bottom:1px solid #445">New price</th></tr></thead><tbody>${rows}</tbody></table></div>`);
    }
    node.innerHTML = sections.join('');
  };

  async function scan() {
    if (missionScanTask) return null;
    scanResult = null; assignments = null; guardianAssignments = null; pairingReviewAccepted = false;
    Viewer.$('mr_confirm_fallback').checked = false; Viewer.$('mr_fallback_review').style.display = 'none';
    Viewer.$('mr_generate').disabled = true; Viewer.$('mr_apply').disabled = true; Viewer.$('mr_undo').disabled = undoStack.length === 0;
    Viewer.$('mr_scan').disabled = true;
    status('Preparing loaded LCS files for a background mission scan…');
    const task = startRandomizerWorker({ task: 'mission-scan', Viewer, project: getProject(), onProgress: progress => updateProgress('mr', progress),
      fallback: () => scanMissionRandomizer({ Viewer, EC, getWad, project: getProject(), instanceReader }) });
    missionScanTask = task;
    try {
      scanResult = await task.promise;
      if (missionScanTask !== task) return null;
      const missing = scanResult.missingVolumes.length ? 'Missing required archives: ' + scanResult.missingVolumes.map(number => number + '.vol').join(', ') + '. ' : '';
      const fallbackPairs = scanResult.records.filter(record => record.pairing === 'mutual-nearest proximity').length;
      pairingReviewAccepted = false;
      Viewer.$('mr_confirm_fallback').checked = false;
      Viewer.$('mr_fallback_review').style.display = fallbackPairs ? 'block' : 'none';
      const message = missing + 'Scanned ' + scanResult.volumeNames.length + ' volume(s), ' + scanResult.levelCount + ' LCS level(s), ' + scanResult.doorCount + ' MissionSelectDoor(s), ' + scanResult.senseiCount + ' Sensei_MissionSelect object(s). ' + scanResult.records.length + ' candidate door/Sensei slot(s) found.';
      const pairingNote = fallbackPairs ? '\n' + fallbackPairs + ' slot(s) were paired by unique mutual-nearest position because the script radius was not available as a literal. Review these rows and acknowledge the checkbox before generating.' : '';
      const guardianNote = scanResult.unverifiedDestinations.length ? '\nSHUFFLE BLOCKED: Guardian status could not be checked because these destination LCS files are not loaded: ' + scanResult.unverifiedDestinations.join(', ') + '. Load the volumes containing these levels and scan again before generating or applying.' : '';
      const guardianSummary = '\nSeparate Guardian pool: ' + (scanResult.guardianRecords || []).length + ' offer slot(s) found; ' + (scanResult.guardianReady ? 'all referenced 70-series LCS files are verified in 70.vol.' : 'not ready — ' + (scanResult.guardianIssues || []).join('; '));
      status(message + pairingNote + guardianNote + guardianSummary + (scanResult.records.length < 2 ? '\nAt least two eligible standard slots are required for the standard shuffle; Guardian-only shuffle remains available when its separate pool is ready.' : ''));
      updateMissionGenerateButton();
      renderExcluded(); renderPreview();
      return scanResult;
    } catch (error) {
      if (!error?.cancelled) { status('Mission scan failed: ' + (error && error.message || error)); console.error(error); }
      return null;
    } finally {
      if (missionScanTask === task) missionScanTask = null;
      hideProgress('mr'); Viewer.$('mr_scan').disabled = false;
    }
  }

  function generate() {
    if (!scanResult) return null;
    const includeGuardians = guardianShuffleEnabled();
    if (includeGuardians && !scanResult.guardianReady) {
      status('Guardian shuffle is enabled but its separate pool is not ready: ' + (scanResult.guardianIssues || []).join('; ') + '. Load the relevant hub volumes and 70.vol, then scan again.');
      return null;
    }
    if (!scanResult.ready && !includeGuardians) {
      status('The standard MissionSelectDoor pool is not ready. Load all five 10–50.vol archives and resolve the listed scan exclusions.');
      return null;
    }
    if (scanResult.ready && scanResult.records.some(record => record.pairing === 'mutual-nearest proximity') && !pairingReviewAccepted) {
      status('Review the mutual-nearest proximity pairings in the preview and tick the confirmation before generating.');
      return null;
    }
    try {
      let seed = Viewer.$('mr_seed').value.trim();
      if (!seed) {
        seed = 'random-' + Math.random().toString(36).slice(2, 10) + '-' + Date.now().toString(36);
        Viewer.$('mr_seed').value = seed;
      }
      assignments = scanResult.ready ? createMissionShuffle(scanResult.records, seed) : null;
      guardianAssignments = includeGuardians ? createGuardianShuffle(scanResult.guardianRecords, seed) : null;
      renderPreview();
      Viewer.$('mr_apply').disabled = !(assignments && assignments.length) && !(guardianAssignments && guardianAssignments.length);
      const standardCount = assignments ? assignments.length : 0;
      const guardianCount = guardianAssignments ? guardianAssignments.length : 0;
      status('Generated ' + standardCount + ' standard door slot(s)' + (includeGuardians ? ' and ' + guardianCount + ' separate Guardian offer(s)' : '') + ' with seed "' + seed + '". Guardian offer price tiers remain with their receiving slots and receive seeded ±20% variation. Review both preview sections before applying.');
      return { missions: assignments, guardians: guardianAssignments };
    } catch (error) { assignments = null; guardianAssignments = null; renderPreview(); Viewer.$('mr_apply').disabled = true; status('Could not generate shuffle: ' + (error && error.message || error)); return null; }
  }

  function apply() {
    const hasMissions = !!(assignments && assignments.length);
    const hasGuardians = !!(guardianAssignments && guardianAssignments.length);
    if (!hasMissions && !hasGuardians) return null;
    const batches = [];
    try {
      const project = getProject();
      if (hasMissions) batches.push(applyMissionShuffle(project, assignments));
      if (hasGuardians) batches.push(applyGuardianShuffle(project, guardianAssignments));
      const batch = {
        applied: batches.reduce((sum, item) => sum + item.applied, 0),
        missionApplied: hasMissions ? assignments.length : 0,
        guardianApplied: hasGuardians ? guardianAssignments.length : 0,
        undo: () => {
          let reverted = true;
          for (let index = batches.length - 1; index >= 0; index--) reverted = batches[index].undo() && reverted;
          return reverted;
        }
      };
      undoStack.push(batch);
      if (typeof summary === 'function') summary();
      if (typeof Viewer.refresh === 'function') Viewer.refresh();
      assignments = null; guardianAssignments = null; renderPreview();
      Viewer.$('mr_generate').disabled = true;
      Viewer.$('mr_apply').disabled = true;
      Viewer.$('mr_undo').disabled = false;
      const details = [];
      if (batch.missionApplied) details.push(batch.missionApplied + ' standard mission door(s) with replay objectives; R5/R8 belt locks kept');
      if (batch.guardianApplied) details.push(batch.guardianApplied + ' separate Guardian offer(s) with 70-series destinations shuffled and coin prices varied by ±20%');
      status('Applied ' + details.join('; ') + ' to the open project. The groups remain separate and can be undone together. ' + undoStack.length + ' randomizer batch(es) can be undone. Save the project, then Build patched .vol to write the changes into archive copies.');
      return batch;
    } catch (error) {
      for (let index = batches.length - 1; index >= 0; index--) {
        try { batches[index].undo(); } catch (_) { /* Preserve the original apply failure. */ }
      }
      status('Could not apply shuffle: ' + (error && error.message || error) + '. Any earlier part of this combined batch was rolled back.');
      console.error(error); return null;
    }
  }

  async function scanEnemies() {
    if (enemyScanTask) return null;
    enemyScanResult = null; enemyAssignments = null;
    const donorRoster = selectedEnemyDonorRoster();
    if (!donorRoster.length) {
      Viewer.$('er_generate').disabled = true; Viewer.$('er_apply').disabled = true;
      enemyStatus('Select at least one replacement enemy type before scanning.');
      return null;
    }
    Viewer.$('er_scan').disabled = true;
    Viewer.$('er_generate').disabled = true; Viewer.$('er_apply').disabled = true; Viewer.$('er_undo').disabled = enemyUndoStack.length === 0;
    enemyStatus('Preparing loaded LCS files and checking the selected donor types in a background worker…');
    const task = startRandomizerWorker({ task: 'enemy-scan', Viewer, project: getProject(), payload: { donorRoster }, onProgress: progress => updateProgress('er', progress),
      fallback: () => scanEnemyRandomizer({ Viewer, EC, getWad, project: getProject(), instanceReader, donorRoster }) });
    enemyScanTask = task;
    try {
      enemyScanResult = await task.promise;
      if (enemyScanTask !== task) return null;
      const missing = enemyScanResult.missingDonors.length ? 'Missing combat-arena donor level(s): ' + enemyScanResult.missingDonors.join(', ') + '. ' : '';
      const protectedCount = Object.values(enemyScanResult.protectedCounts).reduce((sum, count) => sum + count, 0);
      const unsafeCount = (enemyScanResult.unsafeDonors || []).length;
      const targetVariantExclusions = enemyScanResult.targetVariantExclusions || [];
      const targetUnsafeCount = targetVariantExclusions.length;
      const targetUnsafeGroups = new Map();
      for (const exclusion of targetVariantExclusions) {
        const group = targetUnsafeGroups.get(exclusion.donor) || { levels: [], variants: [] };
        if (!group.levels.includes(exclusion.level)) group.levels.push(exclusion.level);
        for (const variant of exclusion.variants || []) {
          const description = variant.name + (variant.owners && variant.owners.length ? ' via ' + variant.owners.join('/') : '');
          if (!group.variants.includes(description)) group.variants.push(description);
        }
        targetUnsafeGroups.set(exclusion.donor, group);
      }
      const targetUnsafeSummary = [...targetUnsafeGroups].map(([donor, group]) => donor + ' (' + group.variants.join(', ') + ') in ' + group.levels.join(', ')).join('; ');
      const fuseSpawnerExclusionCount = (enemyScanResult.spawnerDonorExclusions || []).length;
      const levelDonorExclusionCount = (enemyScanResult.levelDonorExclusions || []).length;
      const localDonorOverrideCount = (enemyScanResult.localDonorOverrides || []).length;
      const selectedDonorNames = enemyScanResult.selectedDonorNames || donorRoster.map(donor => donor.name);
      const statusText = missing + 'Scanned ' + enemyScanResult.scannedLevels + ' non-arena LCS level(s). Target volumes with eligible enemies: ' + (enemyScanResult.targetVolumes.join(', ') || 'none') + '. Found ' + enemyScanResult.records.length + ' eligible enemy instance(s). Protected enemies seen: ' + protectedCount + '. Verified selected replacement types: ' + enemyScanResult.donorPool.length + '/' + selectedDonorNames.length + (unsafeCount ? ' (' + unsafeCount + ' donor(s) omitted during source validation).' : ' verified.') + ' Selected: ' + selectedDonorNames.join(', ') + '.' + (targetUnsafeCount ? ' Destination-specific script-variant exclusions: ' + targetUnsafeSummary + '.' : '')
        + (fuseSpawnerExclusionCount ? ' FightableFuseLightingRanx withheld from ' + fuseSpawnerExclusionCount + ' incompatible source instance(s), including Kappa.' : '')
        + (levelDonorExclusionCount ? ' ' + levelDonorExclusionCount + ' destination-specific donor restriction(s).' : '')
        + (localDonorOverrideCount ? ' Using ' + localDonorOverrideCount + ' destination-native donor variant(s).' : '');
      const requiredAvls = [...new Set(['70.vol', ...enemyScanResult.targetVolumes])];
      const missingAvls = requiredAvls.filter(volume => !avlOk(volume)).map(volume => volume.replace(/\.vol$/i, '.avl'));
      const audioNote = missingAvls.length ? '\nFor full sound-dependent class imports, load the paired audio archive(s): ' + missingAvls.join(', ') + '. Missing audio archives cause Apply to stop and roll back the whole batch.' : '';
      const readinessNote = enemyScanResult.errors.length ? '\nScan errors must be resolved before generating.' : (!enemyScanResult.records.length ? '\nNo eligible enemies were found in the loaded levels.' : '');
      enemyStatus(statusText + audioNote + readinessNote);
      Viewer.$('er_generate').disabled = !enemyScanResult.ready;
      renderEnemyExcluded(); renderEnemyPreview();
      return enemyScanResult;
    } catch (error) {
      if (!error?.cancelled) { enemyStatus('Enemy scan failed: ' + (error && error.message || error)); console.error(error); }
      return null;
    } finally {
      if (enemyScanTask === task) enemyScanTask = null;
      hideProgress('er'); Viewer.$('er_scan').disabled = false;
    }
  }

  function generateEnemies() {
    if (!enemyScanResult || !enemyScanResult.ready) return null;
    try {
      let seed = Viewer.$('er_seed').value.trim();
      if (!seed) {
        seed = 'random-' + Math.random().toString(36).slice(2, 10) + '-' + Date.now().toString(36);
        Viewer.$('er_seed').value = seed;
      }
      enemyAssignments = createEnemyShuffle(enemyScanResult.records, seed);
      renderEnemyPreview();
      Viewer.$('er_apply').disabled = false;
      enemyStatus('Generated ' + enemyAssignments.length + ' enemy replacement(s) with seed "' + seed + '". Review the mapping and instance list before applying. FightableFuseLightingRanx is restricted to multi-member EnemyGenerator groups. Ranx may replace RanxBlocker by dropping its class-specific R3 offset; Rocket_Rax uses the source spawn flag in R3; RanxBlocker receives a retail-range 0–2 model-variant offset when used as a replacement. Other compatible registers, transforms, paths and trigger zones remain attached to each original instance.');
      return enemyAssignments;
    } catch (error) { enemyStatus('Could not generate enemy replacements: ' + (error && error.message || error)); return null; }
  }

  let enemyApplyActive = false;
  async function applyEnemies() {
    if (!enemyAssignments || !enemyAssignments.length || enemyApplyActive) return null;
    enemyApplyActive = true;
    const applyButton = Viewer.$('er_apply');
    const generateButton = Viewer.$('er_generate');
    applyButton.disabled = true;
    generateButton.disabled = true;
    let applyTask = null;
    const progress = createRandomizerApplyOverlay({
      title: 'Applying enemy replacements',
      description: 'Importing enemy classes and preparing the project update in a background worker. The live project is only changed when the complete transaction is ready.',
      onCancel: () => applyTask?.cancel()
    });
    enemyStatus('Applying enemy replacements in a background worker…');
    try {
      applyTask = startRandomizerApplyWorker({
        task: 'enemy-apply', Viewer, project: getProject(), assignments: enemyAssignments, avlOk, invalidateClassChecks,
        onProgress: value => progress.update(value),
        fallback: runtime => applyEnemyShuffleAsync(getProject(), enemyAssignments,
          { getWad, EC, ensureClass, invalidateClassChecks }, runtime)
      });
      const workerResult = await applyTask.promise;
      const batch = applyTask.commit(workerResult);
      enemyUndoStack.push(batch);
      if (typeof summary === 'function') summary();
      if (typeof Viewer.refresh === 'function') Viewer.refresh();
      Viewer.$('er_generate').disabled = true;
      Viewer.$('er_apply').disabled = true;
      Viewer.$('er_undo').disabled = false;
      enemyStatus('Applied ' + batch.applied + ' enemy class replacement(s) across ' + batch.levels + ' level(s). Each target keeps its class-specific spawn flag (normal enemies R0; Rocket_Rax R3), other existing registers except the explicit post-swap R3 rules, transform, path and trigger shape. RanxBlocker R3 is set to its seeded 0–2 model-variant offset after the class swap. FightableFuseLightingRanx is never assigned to single-member or ungrouped EnemyGenerator spawners. The 10-01 breakable-platform Ranx are excluded, while EnemyGenerator-linked Ranx remain eligible. The 70-09/70-10 donor arenas were not modified. Save the project, then Build patched .vol to write the edits into archive copies.');
      return batch;
    } catch (error) {
      if (error?.cancelled) {
        enemyStatus('Enemy Apply was cancelled. The background transaction was stopped before commit, so the open project is unchanged. The preview is still available to try again.');
        applyButton.disabled = false;
        generateButton.disabled = false;
      } else {
        enemyStatus('Could not apply enemy replacements: ' + (error && error.message || error));
        console.error(error);
        applyButton.disabled = false;
        generateButton.disabled = false;
      }
      return null;
    } finally {
      progress.close();
      applyTask = null;
      enemyApplyActive = false;
    }
  }

  function undoEnemies() {
    const batch = enemyUndoStack[enemyUndoStack.length - 1];
    if (!batch) return false;
    const reverted = batch.undo();
    if (!reverted) {
      enemyStatus('Undo was not applied because one or more affected project levels or dependency records changed after the randomizer batch. Those later edits have been left untouched.');
      return false;
    }
    enemyUndoStack.pop();
    if (typeof summary === 'function') summary();
    if (typeof Viewer.refresh === 'function') Viewer.refresh();
    enemyScanResult = null; enemyAssignments = null;
    Viewer.$('er_generate').disabled = true; Viewer.$('er_apply').disabled = true; Viewer.$('er_undo').disabled = enemyUndoStack.length === 0;
    enemyStatus('Reverted the most recent enemy-randomizer batch. Other project edits were left alone; scan again before generating a new batch.');
    renderEnemyPreview(); renderEnemyExcluded();
    return true;
  }

  function reset() {
    cancelMissionScan(); cancelEnemyScan();
    scanResult = null; assignments = null; guardianAssignments = null; pairingReviewAccepted = false; undoStack.length = 0;
    enemyScanResult = null; enemyAssignments = null; enemyUndoStack.length = 0;
    Viewer.$('mr_confirm_fallback').checked = false;
    Viewer.$('mr_fallback_review').style.display = 'none';
    Viewer.$('mr_generate').disabled = true;
    Viewer.$('mr_apply').disabled = true;
    Viewer.$('mr_undo').disabled = true;
    Viewer.$('er_generate').disabled = true;
    Viewer.$('er_apply').disabled = true;
    Viewer.$('er_undo').disabled = true;
    status('Project or archive context changed. Scan again before generating a shuffle.');
    enemyStatus('Project or archive context changed. Scan again before generating enemy replacements.');
    renderExcluded(); renderPreview(); renderEnemyExcluded(); renderEnemyPreview();
    return true;
  }

  function undo() {
    const batch = undoStack.pop();
    if (!batch) return false;
    const reverted = batch.undo();
    if (typeof summary === 'function') summary();
    if (typeof Viewer.refresh === 'function') Viewer.refresh();
    scanResult = null; assignments = null; guardianAssignments = null; pairingReviewAccepted = false;
    Viewer.$('mr_confirm_fallback').checked = false;
    Viewer.$('mr_fallback_review').style.display = 'none';
    Viewer.$('mr_generate').disabled = true;
    Viewer.$('mr_apply').disabled = true;
    Viewer.$('mr_undo').disabled = undoStack.length === 0;
    status(reverted ? 'Reverted the most recent randomizer batch. ' + undoStack.length + ' earlier batch(es) remain undoable; scan again before generating another shuffle. Other project edits were left alone.' : 'There was no randomizer application to undo.');
    renderPreview();
    return reverted;
  }

  Viewer.$('mr_scan').onclick = scan;
  Viewer.$('mr_cancel_scan').onclick = cancelMissionScan;
  Viewer.$('er_scan').onclick = scanEnemies;
  Viewer.$('er_cancel_scan').onclick = cancelEnemyScan;
  for (const input of enemyDonorInputs()) input.onchange = invalidateEnemyDonorSelection;
  Viewer.$('er_donors_all').onclick = () => { enemyDonorInputs().forEach(input => { input.checked = true; }); invalidateEnemyDonorSelection(); };
  Viewer.$('er_donors_none').onclick = () => { enemyDonorInputs().forEach(input => { input.checked = false; }); invalidateEnemyDonorSelection(); };
  updateEnemyDonorCount();
  Viewer.$('er_generate').onclick = generateEnemies;
  Viewer.$('er_apply').onclick = applyEnemies;
  Viewer.$('er_undo').onclick = undoEnemies;
  Viewer.$('mr_confirm_fallback').onchange = () => {
    pairingReviewAccepted = !!Viewer.$('mr_confirm_fallback').checked;
    if (!pairingReviewAccepted && assignments && assignments.some(item => item.source.pairing === 'mutual-nearest proximity')) {
      assignments = null; guardianAssignments = null; Viewer.$('mr_apply').disabled = true; renderPreview();
      status('Pairing review was unchecked. Generate a new preview after reviewing the proximity pairings.');
    }
    updateMissionGenerateButton();
  };
  Viewer.$('mr_guardian_enabled').onchange = () => {
    assignments = null; guardianAssignments = null;
    Viewer.$('mr_apply').disabled = true; renderPreview();
    updateMissionGenerateButton();
    status(Viewer.$('mr_guardian_enabled').checked
      ? 'Guardian shuffle enabled as a separate pool. Scan results must confirm all Guardian offer slots and their 70.vol destinations before Generate.'
      : 'Guardian shuffle disabled. The standard MissionSelectDoor pool is unchanged; Guardian offers will be left untouched.');
  };
  Viewer.$('mr_generate').onclick = generate;
  Viewer.$('mr_apply').onclick = apply;
  Viewer.$('mr_undo').onclick = undo;
  if (typeof Viewer.subscribeFilesChanged === 'function') Viewer.subscribeFilesChanged(() => {
    cancelMissionScan(); cancelEnemyScan();
    scanResult = null; assignments = null; guardianAssignments = null; pairingReviewAccepted = false; undoStack.length = 0;
    enemyScanResult = null; enemyAssignments = null; enemyUndoStack.length = 0;
    Viewer.$('mr_confirm_fallback').checked = false;
    Viewer.$('mr_fallback_review').style.display = 'none';
    Viewer.$('mr_generate').disabled = true; Viewer.$('mr_apply').disabled = true; Viewer.$('mr_undo').disabled = true;
    Viewer.$('er_generate').disabled = true; Viewer.$('er_apply').disabled = true; Viewer.$('er_undo').disabled = true;
    status('Archive files changed. Scan again to refresh the MissionSelectDoor pool.');
    enemyStatus('Archive files changed. Scan again to refresh the enemy pool.');
    renderExcluded(); renderPreview(); renderEnemyExcluded(); renderEnemyPreview();
  });
  return {
    scan, generate, apply, undo, reset,
    scanEnemies, generateEnemies, applyEnemies, undoEnemies,
    get scanResult() { return scanResult; }, get assignments() { return assignments; }, get guardianAssignments() { return guardianAssignments; }, get undoCount() { return undoStack.length; }, get pairingReviewAccepted() { return pairingReviewAccepted; },
    get enemyScanResult() { return enemyScanResult; }, get enemyAssignments() { return enemyAssignments; }, get enemyUndoCount() { return enemyUndoStack.length; },
    get selectedEnemyDonorNames() { return selectedEnemyDonorRoster().map(enemy => enemy.name); }
  };
}
