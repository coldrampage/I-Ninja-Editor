import { analyseStrats, siWad } from './vol-core.js?v=step283-d3d-stage-alpha-preview';

// Prefab library, dependency checks, linked-child copying and cross-level moves.
// Compare class dependency fingerprints and shared code-block membership rather
// than assuming that equal class names mean source/destination assets are identical.
// When one class in a shared block differs, every colliding sibling in that block
// must receive a private alias because the class copier imports the whole block.
const classReportSignature = report => JSON.stringify({
  bytes: report && report.bytes || 0,
  kinds: Object.entries(report && report.kinds || {}).sort(([a], [b]) => a.localeCompare(b)),
  strings: [...(report && report.strs || [])].sort(),
  classes: [...(report && report.classes || [])].sort(),
  fingerprint: report && report.fingerprint || null
});
const sameClassReport = (source, target) => !!source && !!target
  && !String(source.fingerprint || '').startsWith('analysis-error:')
  && !String(target.fingerprint || '').startsWith('analysis-error:')
  && classReportSignature(source) === classReportSignature(target);

export function sourceClassVariants(sourceReports, targetReports, rootName, sourceWad, targetNames = new Set(), sourceWadInfo = null) {
  const suffix = String(sourceWad || 'source').replace(/\.LCS$/i, '').replace(/[^A-Za-z0-9_]+/g, '_');
  const seen = new Set(), variants = new Map();
  const classByName = new Map((sourceWadInfo && sourceWadInfo.classes || []).map(c => [c.name, c]));
  const blockMembers = new Map();
  if (sourceWadInfo) for (const c of sourceWadInfo.classes || []) {
    const block = sourceWadInfo.U(c.off + 0x0c);
    if (!blockMembers.has(block)) blockMembers.set(block, []);
    blockMembers.get(block).push(c);
  }
  const addAlias = (name, force = false) => {
    if ((!force && !targetNames.has(name)) || variants.has(name)) return;
    const alias = `${name}__source_${suffix}`;
    variants.set(name, { name, alias, alreadyImported: targetNames.has(alias) });
  };
  function visit(name) {
    if (seen.has(name)) return;
    seen.add(name);
    const src = sourceReports && sourceReports[name];
    if (!src) return;

    const sourceClass = classByName.get(name);
    const members = sourceClass && sourceWadInfo
      ? (blockMembers.get(sourceWadInfo.U(sourceClass.off + 0x0c)) || [sourceClass])
      : [sourceClass].filter(Boolean);
    // groupOf() copies every class sharing a code block. If any member of that
    // block is missing or differs in the destination, the whole block must be
    // imported. The report fingerprint includes normalized bytecode, reachable
    // pointer payloads and the class's model/mesh memberships, not just counts.
    const blockNeedsCopy = sourceClass && sourceWadInfo && members.some(member => {
      if (!targetNames.has(member.name)) return true;
      const sourceMember = sourceReports && sourceReports[member.name];
      const targetMember = targetReports && targetReports[member.name];
      return !sourceMember || !targetMember
        || !sameClassReport(sourceMember, targetMember);
    });

    if (blockNeedsCopy) {
      for (const member of members) {
        addAlias(member.name);
        const memberReport = sourceReports && sourceReports[member.name];
        for (const child of memberReport && memberReport.classes || []) visit(child);
      }
    } else if (!sourceClass) {
      // Compatibility path for callers without a parsed source class table.
      const dst = targetReports && targetReports[name];
      if (dst && !sameClassReport(src, dst)) addAlias(name, true);
    }

    const dst = targetReports && targetReports[name];
    if (!sourceClass && dst && !sameClassReport(src, dst)) addAlias(name);
    for (const child of src.classes || []) visit(child);
  }
  // The root is part of the transplant too. Previously only its dependencies
  // were checked, so a same-named captain could silently retain the target's
  // script/model and play the wrong animation. Check it exactly like every
  // other class and import a private root whenever one of its dependencies
  // needs a private variant (the existing root's relocations cannot be retargeted).
  visit(rootName);
  if (targetNames.has(rootName) && variants.size && !variants.has(rootName)) addAlias(rootName, true);
  return [...variants.values()];
}

export function classNameUseIndex(source) {
  if (!source || source.classNameUses) return source && source.classNameUses || {};
  if (!source.A || !source.B) return {};
  const wad = source.w || siWad(source.A, source.B);
  if (!wad) return {};
  const summaries = {}, parsed = analyseStrats(source.A, source.B, summaries), out = {};
  (wad.classes || []).forEach((c, i) => {
    const ci = parsed && parsed.keys && summaries[parsed.keys[i]], lines = [];
    for (const h of ci && ci.handlers || []) for (const line of h.t || []) lines.push(line);
    for (const sub of ci && ci.subs || []) for (const line of sub.t || []) lines.push(line);
    for (const line of lines) {
      // A private alias changes the runtime class name. Any literal class-name
      // test or name lookup in the source scripts would continue asking for the
      // old name, so the importer must not silently alias that class.
      const calls = line.matchAll(/\bStrat_(IsClass|FindByName(?:InRadius)?|BroadcastName)\s*\(([^)]*)\)/g);
      for (const call of calls) for (const match of call[2].matchAll(/"([^"]+)"/g)) {
        const name = match[1];
        if (!out[name]) out[name] = [];
        if (!out[name].includes(c.name)) out[name].push(c.name);
      }
    }
  });
  source.classNameUses = out;
  return out;
}

function classNameLookupIndex(source) {
  if (!source || source.lookupNames) return source && source.lookupNames || {};
  if (!source.A || !source.B) return {};
  const wad = source.w || siWad(source.A, source.B);
  if (!wad) return {};
  const summaries = {}, parsed = analyseStrats(source.A, source.B, summaries), out = {};
  const fallbackOwners = new Set();
  const namesFromScript = (ci, className) => {
    const lines = [];
    for (const h of ci && ci.handlers || []) for (const line of h.t || []) lines.push(line);
    for (const sub of ci && ci.subs || []) for (const line of sub.t || []) lines.push(line);
    const found = new Set();
    for (const line of lines) {
      // A disassembly text block can contain an entire handler, not one
      // instruction per array entry. Scan every name-lookup/broadcast call in
      // the block: taking only String.match()'s first result misses later
      // calls such as LogTurretCutscene's FindByName after its camera broadcast.
      const calls = line.matchAll(/\bStrat_(FindByName(?:InRadius)?|BroadcastName)\s*\(([^)]*)\)/g);
      for (const call of calls) {
        const literals = [...call[2].matchAll(/"([^"]+)"/g)];
        if (literals.length) for (const match of literals) found.add(match[1]);
        // Some builds pass the lookup name through a temporary/string register,
        // so the disassembler prints `Strat_FindByName(?)` even though the class
        // report still resolves the backing string pointer. Only use that broad
        // per-class string fallback when an actual name-lookup native has an
        // unresolved argument; never use strings from ordinary Strat_IsClass,
        // debug, logging, or unrelated calls as companion candidates.
        else fallbackOwners.add(className);
      }
    }
    return [...found];
  };
  (wad.classes || []).forEach((c, i) => {
    const ci = parsed && parsed.keys && summaries[parsed.keys[i]];
    out[c.name] = namesFromScript(ci, c.name);
  });
  source.w = wad;
  source.lookupNames = out;
  source.lookupFallback = [...fallbackOwners];
  return out;
}

// Some I-Ninja scripts find companion strats by their literal class name
// (Strat_FindByName / Strat_BroadcastName) instead of using an instance-link
// register. Those instances are invisible to the regular linked-child walk.
// Follow exact string -> class-name matches recursively and return the source
// instances that must accompany a prefab. The root class itself is excluded:
// a favourite should not silently pull in every other copy of its own class.
export function discoverNamedCompanionInstances(source, rootClassName, options = {}) {
  if (!source || !source.rep || !source.cls || !Array.isArray(source.ents)) return [];
  const excluded = new Set([rootClassName, ...(options.excludeClasses || [])]);
  const seenClasses = new Set(excluded), seenInstances = new Set(), out = [];
  const canCopy = typeof options.canCopy === 'function' ? options.canCopy : () => true;
  const lookupNames = classNameLookupIndex(source);
  const queue = [rootClassName];
  while (queue.length) {
    const owner = queue.shift();
    const report = source.rep[owner];
    if (!report) continue;
    // Follow the class dependency graph as well as direct name lookups. A
    // wall's script references LogTurretCutscene, and that helper—not the wall
    // itself—performs Strat_FindByNameInRadius("LogTurret") after the break.
    for (const dependency of report.classes || []) {
      if (!source.cls.has(dependency) || seenClasses.has(dependency)) continue;
      seenClasses.add(dependency);
      queue.push(dependency);
    }
    // Only names passed to actual name-lookup/broadcast natives are companions.
    // Other script strings (for example Strat_IsClass tests) are not enough.
    const lookupCandidates = new Set(lookupNames[owner] || []);
    if ((source.lookupFallback || []).includes(owner)) {
      for (const candidate of report.strs || []) lookupCandidates.add(candidate);
    }
    for (const candidate of lookupCandidates) {
      if (!source.cls.has(candidate) || seenClasses.has(candidate)) continue;
      seenClasses.add(candidate);
      const matches = source.ents.filter(e => e && e.n === candidate
        && Number.isInteger(e.i) && canCopy(e));
      for (const e of matches) {
        const key = String(e.i);
        if (seenInstances.has(key)) continue;
        seenInstances.add(key);
        out.push({ name: candidate, i: e.i, via: owner });
      }
      // A looked-up class may itself perform further name lookups, even when
      // its instance is spawned dynamically and is not statically present.
      queue.push(candidate);
    }
  }
  return out;
}

// The coordinator injects live project/archive services and narrow entity-editor
// callbacks so this module does not depend on coordinator lexical scope.
export function installPrefabManager({
  Viewer, EC, getProject, wadOf, getWad, readWad, instances, fixups, siWad,
  volOf, avlOk, vbase, WS, r3, sndPlan, summary,
  getGround, getEntityRecord, ensureSourceArchives = async () => {}, updateEntity
}) {
  let SP = {}, PFI = {}, SCx = {}, PFR = {}, LKC = {}, TCR = new Map(), TCI = new Map(), CNU = new Map(), LFC = new Map(), RRC = new Map(), pfFor = null;
  let lastPlacementWarnings = [];
  const lvOf = w => w.replace(/\.LCS$/i, '');
  const cloneTrigger = t => t && ({ ty: t.ty, box: t.box.slice(), poly: t.poly ? t.poly.slice() : null });
  const clonePath = path => Array.isArray(path) ? path.map(n => n.slice(0, 3).map(Number)) : null;
  const clonePathMap = map => Array.isArray(map) ? map.slice() : null;
  const cleanPathMap = (map, path) => {
    if (map == null) return null;
    if (!Array.isArray(path) || !Array.isArray(map) || map.length !== path.length
      || map.some(i => !Number.isInteger(i) || i < 0 || i > 63)) return null;
    return map.slice();
  };
  const cleanPath = path => {
    if (path == null) return null;
    if (!Array.isArray(path) || path.length < 1 || path.length > 64
      || path.some(n => !Array.isArray(n) || n.length < 3 || !n.slice(0, 3).every(v => Number.isFinite(Number(v))))) return null;
    return path.map(n => n.slice(0, 3).map(v => r3(Number(v))));
  };

  // Any strat wad in a loaded volume can provide a prefab, whether or not its
  // level is currently open in the 3D view.
  function spLoad(w) {
    if (SP[w]) return SP[w];
    const f = Viewer.files.find(x => x.name === w);
    if (!f) return null;
    const [A, B] = readWad(f.buf, f), ents = instances(A, B), pick = {}, first = {};
    for (const e of ents) {
      if (first[e.n] === undefined) first[e.n] = e.i;
      if (pick[e.n] === undefined && !EC.prefabCheck(A, B, e.i)) pick[e.n] = e.i;
    }
    let rep = {};
    if (typeof EC.classReports === 'function') {
      try { rep = EC.classReports(A, B); }
      catch (e) { console.error('class report failed for', w, e); }
    }
    const wad = siWad(A, B);
    return SP[w] = {
      A, B, ents, pick, first, rep, w: wad,
      cls: new Set(wad.classes.map(c => c.name))
    };
  }

  function srcEnt(a) {
    const l = Viewer.D.find(x => x.id === lvOf(a.from.w));
    if (l) return (l.all0 || l.ents).find(e => e.i === a.from.i && !e.added);
    const s = spLoad(a.from.w);
    return s && s.ents[a.from.i];
  }
  const sourceClass = a => { const e = srcEnt(a); return e && e.n; };

  // Project dependencies are explicit data, not a value re-derived from a
  // source object at save time. In particular, the source level may be closed
  // when the destination project is saved. Cache full-volume hashes because
  // several objects/classes commonly come from the same archive.
  const volumeFingerprintCache = new Map();
  function fingerprintLcs(w) {
    const key = String(w || '').toLowerCase();
    const parsed = getWad(w);
    if (!parsed || !parsed.A || !parsed.B || !EC || typeof EC.fnv !== 'function') return null;
    const cached = LFC.get(key);
    if (cached && cached.A === parsed.A && cached.B === parsed.B) return cached.value;
    const value = { A: EC.fnv(parsed.A), B: EC.fnv(parsed.B) };
    LFC.set(key, { A: parsed.A, B: parsed.B, value });
    return value;
  }
  function fingerprintVolume(file) {
    if (!file || !file.buf || !EC || typeof EC.fnv !== 'function') return null;
    const key = file.vol || file.name;
    const supplied = file.volumeFingerprint;
    if (supplied && Number.isFinite(Number(supplied.bytes)) && typeof supplied.hash === 'string') {
      const value = { bytes: Number(supplied.bytes), hash: String(supplied.hash) };
      const cached = volumeFingerprintCache.get(key);
      if (cached && cached.supplied && cached.value.bytes === value.bytes && cached.value.hash === value.hash) return cached.value;
      volumeFingerprintCache.set(key, { supplied: true, value });
      return value;
    }
    const cached = volumeFingerprintCache.get(key);
    if (cached && cached.buf === file.buf) return cached.value;
    const value = { bytes: file.buf.byteLength, hash: EC.fnv(new Uint8Array(file.buf)) };
    volumeFingerprintCache.set(key, { buf: file.buf, value });
    return value;
  }
  function dependencyTables() {
    const project = getProject();
    project.dependencies = project.dependencies && typeof project.dependencies === 'object' ? project.dependencies : {};
    project.dependencies.sources = project.dependencies.sources && typeof project.dependencies.sources === 'object' ? project.dependencies.sources : {};
    project.dependencies.targets = project.dependencies.targets && typeof project.dependencies.targets === 'object' ? project.dependencies.targets : {};
    return project.dependencies;
  }
  function rememberSourceDependency(w, classNames = []) {
    const dependencies = dependencyTables(), key = String(w || ''), file = Viewer.files.find(f => String(f.name).toLowerCase() === key.toLowerCase());
    const source = spLoad(key), volume = file && file.vol || (key.match(/^(\d+)-/) ? key.match(/^(\d+)-/)[1] + '.vol' : null);
    const prior = dependencies.sources[key] || {};
    const lcsFingerprint = source ? fingerprintLcs(key) : null;
    const volumeFingerprint = fingerprintVolume(file);
    if (prior.lcsFingerprint && lcsFingerprint && (prior.lcsFingerprint.A !== lcsFingerprint.A || prior.lcsFingerprint.B !== lcsFingerprint.B)) {
      throw 'source level ' + key + ' differs from the source data already recorded in this project';
    }
    if (prior.volumeFingerprint && volumeFingerprint && (prior.volumeFingerprint.bytes !== volumeFingerprint.bytes || prior.volumeFingerprint.hash !== volumeFingerprint.hash)) {
      throw 'source volume ' + volume + ' differs from the source data already recorded in this project';
    }
    const names = new Set([...(prior.classes || []), ...classNames.filter(Boolean).map(String)]);
    let avlRequired = prior.avlRequired === true ? true : (prior.avlRequired === false ? false : null);
    if (avlRequired == null && source && source.rep && names.size) {
      const queue = [...names], seen = new Set();
      let fullyResolved = true, requiresAudio = false;
      while (queue.length) {
        const name = queue.shift(); if (!name || seen.has(name)) continue; seen.add(name);
        const report = source.rep[name];
        if (!report) { fullyResolved = false; continue; }
        if (Number(report.kinds && report.kinds.sound) > 0) requiresAudio = true;
        for (const dependency of report.classes || []) if (!seen.has(dependency)) queue.push(dependency);
      }
      // Unknown classes must not be treated as audio-free. Keep the flag null
      // until a loaded source report proves the complete class closure.
      if (fullyResolved) avlRequired = requiresAudio;
    }
    const record = {
      wad: key, vol: volume || prior.vol || null,
      lcsFingerprint: prior.lcsFingerprint || lcsFingerprint || null,
      volumeFingerprint: prior.volumeFingerprint || volumeFingerprint || null,
      classes: [...names].sort(), avlRequired,
      avlFingerprint: prior.avlFingerprint || null,
      legacy: !!prior.legacy && !lcsFingerprint && !volumeFingerprint
    };
    dependencies.sources[key] = record;
    return record;
  }
  function rememberTargetDependency(w, use, avlRequired = false) {
    const dependencies = dependencyTables(), key = String(w || ''), file = Viewer.files.find(f => String(f.name).toLowerCase() === key.toLowerCase());
    const target = getWad(key), prior = dependencies.targets[key] || {};
    const fingerprint = target ? fingerprintLcs(key) : null;
    const volumeFingerprint = fingerprintVolume(file);
    if (prior.fingerprint && fingerprint && (prior.fingerprint.A !== fingerprint.A || prior.fingerprint.B !== fingerprint.B)) {
      throw 'destination level ' + key + ' differs from the base data already recorded in this project';
    }
    if (prior.volumeFingerprint && volumeFingerprint && (prior.volumeFingerprint.bytes !== volumeFingerprint.bytes || prior.volumeFingerprint.hash !== volumeFingerprint.hash)) {
      throw 'destination volume ' + (file && file.vol || key) + ' differs from the base data already recorded in this project';
    }
    const uses = new Set([...(prior.uses || []), ...(use ? [String(use)] : [])]);
    dependencies.targets[key] = {
      wad: key, vol: file && file.vol || prior.vol || null,
      fingerprint: prior.fingerprint || fingerprint || null,
      volumeFingerprint: prior.volumeFingerprint || volumeFingerprint || null,
      uses: [...uses].sort(), avlRequired: !!(prior.avlRequired || avlRequired),
      avlFingerprint: prior.avlFingerprint || null
    };
    return dependencies.targets[key];
  }
  function stampAddedRecord(targetWad, record) {
    if (!record || !record.from || !record.from.w) return record;
    const className = record.className || sourceClass(record) || null;
    if (className) record.className = className;
    record.sourceDependency = String(record.from.w);
    if (String(record.from.w).toLowerCase() !== String(targetWad).toLowerCase()) {
      rememberSourceDependency(record.from.w, className ? [className] : []);
    }
    rememberTargetDependency(targetWad, 'cross-level-copy');
    return record;
  }

  const srcCtx = w => SCx[w] || (SCx[w] = (() => {
    const g = getWad(w);
    return EC.SrcCtx(g.A, g.B);
  })());

  // 30-22 contains one legacy LogTurretTotemPole instance whose R0=1 selects
  // the long model with a log base. New copies should select the common
  // standalone model by clearing R0, but must leave R1 and R2 alone. In
  // particular, R2 is the Red Coin spawn flag (0=off, 1=on), so normalising
  // the model must never turn a normal pole into a Red Coin spawner.
  // Resolve effective registers from source bytes, source project overrides
  // and incoming copy overrides before applying this one legacy-model fix.
  function normaliseCopiedTotemPoleRegs(record) {
    const incoming = { ...(record && record.regs || {}) };
    if (!record || !record.from || !record.from.w || !Number.isInteger(Number(record.from.i))) return incoming;
    const entity = srcEnt(record);
    if (!entity || entity.n !== 'LogTurretTotemPole') return incoming;
    try {
      const S = srcCtx(record.from.w), instance = S.w.instances[Number(record.from.i)];
      const cls = instance && S.w.classes[instance.cls];
      if (!instance || !cls || cls.ninit < 3) return incoming;
      const values = Array.from({ length: 3 }, (_, register) => S.U(instance.init + register * 4) >>> 0);
      const sourceProject = ((getProject().wads || {})[record.from.w] || {}).mods || {};
      for (const [register, value] of Object.entries(sourceProject[String(record.from.i)]?.regs || {})) {
        if (+register >= 0 && +register < 3) values[+register] = Number(value) >>> 0;
      }
      for (const [register, value] of Object.entries(incoming)) {
        if (+register >= 0 && +register < 3) values[+register] = Number(value) >>> 0;
      }
      if (values[0] === 1 && values[1] === 0 && values[2] === 0) {
        return { ...incoming, '0': 0 };
      }
    } catch (_) { /* Leave an unreadable source's incoming registers unchanged. */ }
    return incoming;
  }

  // Dry-run the actual class transplant so the UI can say whether a prefab
  // and its dependencies can be introduced into the target level.
  function tryClass(tw, w, name) {
    const k = tw + '|' + w + '|' + name;
    if (PFR[k]) return PFR[k];
    const tg = getWad(tw);
    // Class reports and the target class index depend only on the unchanged
    // retail LCS bytes. Rebuilding the full report table for every donor class
    // made a many-enemy Apply repeat the same expensive analysis dozens of
    // times per target level. Keep one immutable analysis per target LCS.
    let targetInfo = TCI.get(tw);
    if (!targetInfo) {
      const parsed = siWad(tg.A, tg.B);
      targetInfo = { parsed, classes: new Map(parsed.classes.map(c => [c.name, c.off])) };
      TCI.set(tw, targetInfo);
    }
    const tc = targetInfo.classes;
    try {
      const SS = srcCtx(w);
      SS.wadName = w;
      const sourceReports = SS.rep || (SS.rep = EC.classReports(SS.A, SS.B));
      let targetReports = TCR.get(tw);
      if (!targetReports) { targetReports = EC.classReports(tg.A, tg.B); TCR.set(tw, targetReports); }
      const variants = sourceClassVariants(sourceReports, targetReports, name, w, new Set(tc.keys()), SS.w || siWad(SS.A, SS.B));
      let nameUses = CNU.get(w);
      if (!nameUses) { nameUses = classNameUseIndex(SS); CNU.set(w, nameUses); }
      for (const variant of variants) {
        const owners = nameUses[variant.name] || [];
        if (owners.length) throw 'cannot import a private ' + variant.name + ' variant: source scripts use the literal class name in ' + owners.join(', ') + ', and those references would not recognise the renamed class';
      }
      const rootVariant = variants.find(v => v.name === name);
      const aliases = Object.fromEntries(variants.map(v => [v.name, v.alias]));
      // A dependency variant already imported by an earlier prefab can be reused
      // by resolving its source class name to the stable private alias.
      const classHook = n => aliases[n] && tc.has(aliases[n]) ? tc.get(aliases[n]) : tc.get(n);
      const names = [];
      if (!tc.has(name) || (rootVariant && !rootVariant.alreadyImported)) names.push(name);
      for (const v of variants) if (!v.alreadyImported && !names.includes(v.name)) names.push(v.name);
      if (!names.length) return PFR[k] = { ok: true, classes: [], variants: variants.map(({name, alias}) => ({name, alias})), bytes: 0 };
      const resolverKey = String(tw).toLowerCase() + '|' + String(w).toLowerCase();
      let resourceResolver = RRC.get(resolverKey);
      if (!resourceResolver) {
        resourceResolver = EC.resResolver(SS, srcCtx(tw)).hook;
        RRC.set(resolverKey, resourceResolver);
      }
      const r = EC.transplantClasses(tg.A, tg.B, SS, names, {
        res: resourceResolver,
        cls: classHook, addRes: true, snd: sndPlan(tw)
      }, { allowDup: variants.length > 0, aliases });
      return PFR[k] = { ok: true, classes: r.classes, variants: variants.map(({name, alias}) => ({name, alias})), bytes: r.A.length - tg.A.length };
    } catch (e) {
      return PFR[k] = { ok: false, why: String(e) };
    }
  }

  // Ensure the target project's class list contains the required dependency.
  function ensureClass(tw, w, name) {
    const P = WS(tw), targetWad = getWad(tw), sourceWad = spLoad(w);
    const sameWad = String(tw).toLowerCase() === String(w).toLowerCase();
    const sourceDependency = sameWad ? {avlRequired:false} : rememberSourceDependency(w, [name]);
    rememberTargetDependency(tw, 'imported-class', sourceDependency.avlRequired !== false);
    if (P.classes.some(k => k.from.name === name && k.from.w === w)) return null;
    // Lightweight embed/test hosts may not expose parsed class reports. In that
    // case retain the legacy reuse path for an already-present class rather
    // than attempting a transplant without source identity evidence.
    if (targetWad && targetWad.cls.has(name) && (!sourceWad || !sourceWad.rep || !sourceWad.rep[name])) return null;
    const r = tryClass(tw, w, name);
    if (!r.ok) return r.why;
    // No operation is needed when the same implementation and all of its
    // dependencies are already present. A differing same-named implementation
    // is recorded with its private alias so patchLcs can bind the new instance
    // to that source-specific class instead of the destination's older one.
    if ((r.classes || []).length || (r.variants || []).length) {
      P.classes.push({ from: { w, name }, sourceDependency: w, variants: r.variants || [] });
    }
    return null;
  }

  function why(s, name, tcls, seen = new Set()) {
    if (tcls.has(name) || seen.has(name)) return [];
    seen.add(name);
    const r = s.rep[name];
    if (!r) return ['no dependency data'];
    const out = [...r.reasons];
    for (const c of r.classes) {
      if (tcls.has(c)) continue;
      const sub = why(s, c, tcls, seen);
      if (sub.length) out.push('needs class ' + c + ': ' + sub[0]);
    }
    return out;
  }

  function repText(s, name, tcls, w) {
    const r = s.rep[name];
    if (!r) return name + ': no dependency data';
    const k = Object.entries(r.kinds).filter(([t]) => t !== 'code').map(([t, n]) => n + ' ' + t).join(', ');
    const ws = why(s, name, tcls);
    return name + ' (' + lvOf(w) + '): ' + r.bytes + ' bytes of code. Pointers: ' + (k || 'none') + '.'
      + (r.classes.length ? ' Uses classes: ' + r.classes.map(c => c + (tcls.has(c) ? '' : ' (missing here)')).join(', ') + '.' : '')
      + (r.strs.length ? ' Strings: ' + r.strs.map(x => '"' + x + '"').join(', ') + '.' : '')
      + (tcls.has(name) ? ' This level already has the class.' : ws.length
        ? ' Cannot be placed: ' + ws.join('; ') + '.'
        : ' Select it to check whether it can be copied into this level.');
  }

  async function fillPrefabs(force) {
    const T = Viewer.$('ed_lv').value, tw = wadOf(T), cl = Viewer.$('ed_cl');
    if (!tw) { cl.innerHTML = ''; pfFor = null; return; }
    if (pfFor === T && !force && cl.options.length) return;
    pfFor = T;
    const targetFile = Viewer.files.find(file => file && file.name === tw);
    const previewRecord = targetFile && targetFile.projectPreviewTarget
      ? (getProject()?.levelModels || []).find(record => record && record.id === targetFile.projectPreviewRecordId) : null;
    const cleanStandalonePreview = !!(previewRecord && !previewRecord.targetLcm);
    const cleanPreviewOwnClasses = new Set(['NinjaStartPoint']);
    if (cleanStandalonePreview && previewRecord.copyHubSkyEnvironment) {
      cleanPreviewOwnClasses.add('CustomSkydome');
      cleanPreviewOwnClasses.add('SkydomeBlank');
    }
    const ws = [tw, ...Viewer.files.map(f => f.name)
      .filter(n => /^\d+-\d+\.LCS$/i.test(n) && n !== tw)
      .sort((a, b) => a.localeCompare(b, 0, { numeric: true }))];
    let h = '', k = 0;
    const na = {};
    for (const w of ws) {
      if (!SP[w]) {
        Viewer.$('ed_sum').textContent = 'reading prefabs from ' + w + ' (' + ++k + '/' + ws.length + ')...';
        await new Promise(r => setTimeout(r));
      }
      const s = spLoad(w), t = SP[tw];
      if (!s) continue;
      const own = w === tw, src = own ? s.first : s.pick;
      const names = Object.keys(src).filter(n => t.cls.has(n) && (!own || !cleanStandalonePreview || cleanPreviewOwnClasses.has(n))).sort();
      if (!own) for (const n of Object.keys(s.first)) {
        if (!t.cls.has(n) && !na[n]) na[n] = { w, i: s.first[n], s };
      }
      if (names.length) h += '<optgroup label="' + lvOf(w) + (own ? ' (this level)' : '') + '">'
        + names.map(n => {
          const v = w + '|' + src[n];
          PFI[v] = repText(s, n, t.cls, w);
          return '<option value="' + v + '">' + n + ' (#' + src[n] + ')</option>';
        }).join('') + '</optgroup>';
    }
    const nn = Object.keys(na).sort(), t = SP[tw];
    if (nn.length) h += '<optgroup label="class missing in this level (cannot place)">'
      + nn.map(n => {
        const v = '!' + na[n].w + '|' + na[n].i, ok = !why(na[n].s, n, t.cls).length;
        PFI[v] = repText(na[n].s, n, t.cls, na[n].w);
        return '<option value="' + v + '">' + n + ' (' + lvOf(na[n].w) + ')'
          + (ok ? (((na[n].s.rep[n] || { kinds: {} }).kinds.sound || 0)
            && !(avlOk(volOf(tw)) && avlOk(volOf(na[n].w)))
            ? ' - copyable (load the .avl for its sounds)' : ' - copyable') : ' - not copyable')
          + '</option>';
      }).join('') + '</optgroup>';
    if (pfFor === T) { cl.innerHTML = h; showRep(); }
    summary();
  }

  function showRep() {
    let r = Viewer.$('ed_rep');
    if (!r) {
      r = document.createElement('div');
      r.id = 'ed_rep'; r.className = 'h';
      r.style.cssText = 'margin-top:3px;max-height:110px;overflow:auto';
      Viewer.$('ed_cl').parentNode.after(r);
    }
    const v = Viewer.$('ed_cl').value;
    let t = PFI[v] || '';
    if (v && v[0] === '!') {
      const [w] = v.slice(1).split('|');
      const name = Viewer.$('ed_cl').selectedOptions[0].textContent.split(' (')[0];
      const tw = wadOf(Viewer.$('ed_lv').value);
      if (tw) {
        const x = tryClass(tw, w, name);
        t += x.ok
          ? '\nCheck: can be copied into ' + lvOf(tw) + ' (' + x.classes.join(', ') + ' ; +' + x.bytes + ' bytes). Press add to place one.'
          : '\nCheck: cannot be copied: ' + x.why + '.';
      }
    }
    r.style.whiteSpace = 'pre-wrap';
    r.textContent = t;
  }

  Viewer.$('ed_lv').onfocus = Viewer.$('ed_cl').onfocus = () => fillPrefabs();
  Viewer.$('ed_lv').onchange = () => fillPrefabs();
  Viewer.$('ed_cl').onchange = showRep;
  Viewer.$('ed_add').onclick = () => {
    const T = Viewer.$('ed_lv').value, v = Viewer.$('ed_cl').value;
    if (!T || !v) return;
    const miss = v[0] === '!', [w, i] = (miss ? v.slice(1) : v).split('|'), tw = wadOf(T);
    if (miss) {
      const name = Viewer.$('ed_cl').selectedOptions[0].textContent.split(' (')[0];
      const reason = ensureClass(tw, w, name);
      if (reason) { showRep(); Viewer.$('ed_sum').textContent = 'cannot add ' + name + ': ' + reason; return; }
    }
    const ground = getGround();
    const p = ground(innerWidth / 2, innerHeight / 2, Viewer.sel ? Viewer.sel.p[1] : 0)
      || Viewer.ggame(Viewer.camera.position.clone().addScaledVector(Viewer.fwd(), 25));
    const pi = pushAdds(tw, { from: { w, i: +i }, p: p.map(r3), dy: 0, regs: {} });
    Viewer.refresh();
    const lv = Viewer.D.find(l => l.id === T);
    Viewer.sel = Viewer.all.find(o => o.L === T && o.i === lv.nb + pi);
    Viewer.inspect(Viewer.sel);
    updateEntity();
    Viewer.need = true;
  };


  // ---- project-wide prefab favourites
  // A favourite is a reusable recipe pointing at a source game instance. It stores
  // root transform/register overrides separately from the source binary data; linked
  // children are reconstructed by the same link-aware copy path used by normal prefabs.
  function library() {
    const project = getProject();
    if (!Array.isArray(project.prefabs)) project.prefabs = [];
    // Project JSON can be hand-edited or imported from an older experimental
    // build. Keep malformed entries from breaking the editor's startup UI.
    const valid = project.prefabs.filter(f => f && typeof f === 'object'
      && f.from && typeof f.from.w === 'string'
      && Number.isInteger(Number(f.from.i)) && Number(f.from.i) >= 0);
    if (valid.length !== project.prefabs.length) {
      project.prefabs.splice(0, project.prefabs.length, ...valid);
    }
    return project.prefabs;
  }

  const safeText = (value, max) => String(value == null ? '' : value).trim().slice(0, max);
  const escapeHtml = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[c]);

  function currentFavorite() {
    const id = Viewer.$('ed_fav_list').value;
    return library().find(f => String(f.id) === String(id)) || null;
  }

  function renderFavorites(keepSelection = true) {
    const list = Viewer.$('ed_fav_list');
    if (!list) return;
    const previous = keepSelection ? String(list.value || '') : '';
    const items = library();
    list.innerHTML = items.map(f => {
      const category = f.category ? '[' + f.category + '] ' : '';
      const linked = f.includeLinked && f.linkedCount ? ' +' + f.linkedCount : '';
      const companions = f.companionCount ? ' ↗' + f.companionCount : '';
      const label = category + (f.name || f.sourceName || 'Unnamed prefab')
        + ' — ' + (f.sourceName || f.from.w + '#' + f.from.i) + linked + companions;
      return '<option value="' + escapeHtml(f.id) + '">' + escapeHtml(label) + '</option>';
    }).join('');
    if (items.some(f => String(f.id) === previous)) list.value = previous;
    Viewer.$('ed_fav_count').textContent = '(' + items.length + ')';
    showFavorite();
  }

  function showFavorite(message) {
    const info = Viewer.$('ed_fav_info');
    if (!info) return;
    const f = currentFavorite();
    if (!f) {
      info.textContent = message || (library().length
        ? 'Select a favourite to see its source and placement details.'
        : 'No favourites saved yet. Select an entity and save it here.');
      return;
    }
    const src = srcEnt({ from: f.from });
    const sourceText = src
      ? src.n + ' · ' + f.from.w + ' #' + f.from.i
      : (f.sourceName || 'Unknown class') + ' · ' + f.from.w + ' #' + f.from.i + ' (source not loaded)';
    const graphNodes = Array.isArray(f.nodes) ? f.nodes : [];
    const graphCount = graphNodes.length ? graphNodes.filter(n => !n.named).length - 1 : (f.linkedCount || 0);
    const companionCount = graphNodes.filter(n => n.named).length || Number(f.companionCount) || 0;
    const linkText = f.includeLinked
      ? 'Linked children: ' + Math.max(0, graphCount) + ' (per-child registers and internal links saved)'
      : 'Linked children: not included';
    const companionText = companionCount
      ? '\nNamed runtime companions: ' + companionCount + ' (discovered from script class-name references)'
      : '';
    info.textContent = (message ? message + '\n' : '')
      + sourceText + '\n' + (f.category ? 'Category: ' + f.category + '\n' : '')
      + linkText + companionText
      + (f.note ? '\n' + f.note : '');
  }

  function nextFavoriteId() {
    return library().reduce((max, f) => Math.max(max, Number(f.id) || 0), 0) + 1;
  }

  function selectedRecipe() {
    const R = getEntityRecord();
    if (!R || !R.e) throw 'select an entity in the 3D view first';
    const H = R.add || R.m || {};
    const from = R.add
      ? { w: R.add.from.w, i: +R.add.from.i }
      : { w: R.w, i: +R.e.i };
    const source = srcEnt({ from });
    if (!source) throw 'the original source instance could not be found';
    const sourceWad = getWad(from.w);
    if (!sourceWad) throw 'load the source volume containing ' + from.w;
    const linkedCount = Math.max(0, linkTree(from.w, from.i).length - 1);
    const hasCustomLinks = !!(H.lk && H.lk.length);
    return {
      from, source, sourceWad, linkedCount, hasCustomLinks, record: R,
      dy: Number(H.dy) || 0, dp: Number(H.dp) || 0, dr: Number(H.dr) || 0,
      regs: { ...(H.regs || {}) }, trigger: cloneTrigger(H.trigger), path: clonePath(H.path), pathMap: clonePathMap(H.pathMap)
    };
  }

  function saveFavorite() {
    try {
      const recipe = selectedRecipe();
      const name = safeText(Viewer.$('ed_fav_name').value, 80)
        || recipe.source.n + ' (' + lvOf(recipe.from.w) + ')';
      const category = safeText(Viewer.$('ed_fav_category').value, 32);
      const includeLinked = !!Viewer.$('ed_fav_links').checked;
      const graph = captureFavoriteGraph(recipe, includeLinked);
      const fps = {};
      for (const node of graph.nodes) {
        if (fps[node.from.w]) continue;
        const g = getWad(node.from.w);
        if (!g) throw 'load the source volume containing ' + node.from.w;
        fps[node.from.w] = typeof EC.fnv === 'function'
          ? { A: EC.fnv(g.A), B: EC.fnv(g.B) } : null;
      }
      const fp = fps[recipe.from.w] || (typeof EC.fnv === 'function'
        ? { A: EC.fnv(recipe.sourceWad.A), B: EC.fnv(recipe.sourceWad.B) } : null);
      const nodes = graph.nodes.map(n => ({
        from: { ...n.from }, vol: n.vol, offset: n.offset.slice(),
        dy: n.dy, dp: n.dp, dr: n.dr, regs: { ...n.regs },
        trigger: cloneTrigger(n.trigger), path: clonePath(n.path), pathMap: clonePathMap(n.pathMap),
        links: n.links.map(x => x.slice()), named: !!n.named, namedVia: n.namedVia || null
      }));
      const favorite = {
        id: nextFavoriteId(), name, category,
        sourceName: recipe.source.n,
        from: recipe.from,
        vol: volOf(recipe.from.w) || nodes[0]?.vol || null,
        includeLinked,
        linkedCount: includeLinked ? nodes.filter(n => !n.named).length - 1 : 0,
        companionCount: nodes.filter(n => n.named).length,
        dy: recipe.dy, dp: recipe.dp, dr: recipe.dr,
        regs: recipe.regs, trigger: cloneTrigger(recipe.trigger), path: clonePath(recipe.path), pathMap: clonePathMap(recipe.pathMap),
        fp, fps, nodes,
        note: graph.truncated ? 'Linked group reached the 24-object safety limit; some linked objects may not be included.' : ''
      };
      library().push(favorite);
      Viewer.$('ed_fav_name').value = '';
      renderFavorites(false);
      Viewer.$('ed_fav_list').value = String(favorite.id);
      showFavorite('Saved favourite "' + name + '" with ' + Math.max(0, nodes.filter(n => !n.named).length - 1)
        + ' linked child setting(s) and ' + nodes.filter(n => n.named).length + ' named runtime companion(s).');
      summary();
    } catch (error) {
      Viewer.$('ed_fav_info').textContent = 'Could not save favourite: ' + error;
    }
  }

  function validateFavorite(raw, id) {
    if (!raw || typeof raw !== 'object' || !raw.from || typeof raw.from.w !== 'string'
      || !Number.isInteger(Number(raw.from.i)) || Number(raw.from.i) < 0) return null;
    const name = safeText(raw.name || raw.sourceName, 80);
    if (!name) return null;
    const cleanRegs = value => {
      const regs = {};
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [key, item] of Object.entries(value)) {
          if (/^\d+$/.test(key) && Number.isFinite(Number(item))) regs[key] = Number(item) >>> 0;
        }
      }
      return regs;
    };
    const cleanTrigger = value => {
      if (!value || typeof value !== 'object') return null;
      const ty = Number(value.ty), box = Array.isArray(value.box) && value.box.length === 6 ? value.box.map(Number) : null;
      if (!Number.isInteger(ty) || ty < 0 || ty > 6 || !box || !box.every(Number.isFinite)
        || ![0, 1, 2].every(k => box[k] < box[k + 3])) return null;
      let poly = null;
      if (ty === 5 || ty === 6) {
        if (!Array.isArray(value.poly) || value.poly.length < 9 || value.poly.length % 3
          || value.poly.length > 192 || !value.poly.every(Number.isFinite)) return null;
        poly = value.poly.map(Number);
      }
      return { ty, box, poly };
    };
    const fp = raw.fp && typeof raw.fp.A === 'string' && typeof raw.fp.B === 'string'
      ? { A: raw.fp.A, B: raw.fp.B } : null;
    const fps = {};
    if (raw.fps && typeof raw.fps === 'object' && !Array.isArray(raw.fps)) {
      for (const [wad, hash] of Object.entries(raw.fps)) {
        if (hash && typeof hash.A === 'string' && typeof hash.B === 'string') {
          fps[safeText(wad, 128)] = { A: hash.A, B: hash.B };
        }
      }
    }
    const nodes = [];
    if (Array.isArray(raw.nodes) && raw.nodes.length > 0 && raw.nodes.length <= 24) {
      for (const n of raw.nodes) {
        if (!n || !n.from || typeof n.from.w !== 'string'
          || !Number.isInteger(Number(n.from.i)) || Number(n.from.i) < 0) { nodes.length = 0; break; }
        const offset = Array.isArray(n.offset) && n.offset.length === 3 ? n.offset.map(Number) : [0, 0, 0];
        if (!offset.every(Number.isFinite)) { nodes.length = 0; break; }
        const links = [];
        if (Array.isArray(n.links)) for (const edge of n.links) {
          if (Array.isArray(edge) && edge.length >= 2
            && Number.isInteger(Number(edge[0])) && Number(edge[0]) >= 0
            && Number.isInteger(Number(edge[1])) && Number(edge[1]) >= 0
            && Number(edge[1]) < raw.nodes.length) links.push([Number(edge[0]), Number(edge[1])]);
        }
        nodes.push({
          from: { w: safeText(n.from.w, 128), i: Number(n.from.i) },
          vol: safeText(n.vol, 128) || null, offset,
          dy: Number.isFinite(Number(n.dy)) ? Number(n.dy) : 0,
          dp: Number.isFinite(Number(n.dp)) ? Number(n.dp) : 0,
          dr: Number.isFinite(Number(n.dr)) ? Number(n.dr) : 0,
          regs: cleanRegs(n.regs), trigger: cleanTrigger(n.trigger), path: cleanPath(n.path), pathMap: cleanPathMap(n.pathMap, n.path),
          links, named: n.named === true, namedVia: n.named === true ? safeText(n.namedVia, 80) || null : null
        });
      }
    }
    // The first graph node must be the same source as the legacy root reference.
    if (nodes.length && (nodes[0].from.w !== raw.from.w || nodes[0].from.i !== Number(raw.from.i))) nodes.length = 0;
    return {
      id, name, category: safeText(raw.category, 32),
      sourceName: safeText(raw.sourceName || name, 80),
      from: { w: safeText(raw.from.w, 128), i: Number(raw.from.i) },
      vol: safeText(raw.vol, 128) || null,
      includeLinked: raw.includeLinked !== false,
      linkedCount: Math.max(0, Math.min(1000, Number(raw.linkedCount) || 0)),
      companionCount: Math.max(0, Math.min(1000, nodes.filter(n => n.named).length || Number(raw.companionCount) || 0)),
      dy: Number.isFinite(Number(raw.dy)) ? Number(raw.dy) : 0,
      dp: Number.isFinite(Number(raw.dp)) ? Number(raw.dp) : 0,
      dr: Number.isFinite(Number(raw.dr)) ? Number(raw.dr) : 0,
      regs: cleanRegs(raw.regs), trigger: cleanTrigger(raw.trigger), path: cleanPath(raw.path), pathMap: cleanPathMap(raw.pathMap, raw.path), fp, fps, nodes,
      note: safeText(raw.note, 240)
    };
  }

  // Older v2 favourites were saved before named runtime companions were
  // captured. Upgrade those recipes at placement time so users do not need to
  // delete and recreate their existing favourites after updating the editor.
  function augmentNamedRuntimeCompanions(favorite) {
    const root = srcEnt({ from: favorite.from });
    if (!root) return 0;
    const project = getProject();
    const modsFor = (w, i) => ((((project.wads || {})[w] || {}).mods || {})[i] || {});
    const rootMod = modsFor(favorite.from.w, favorite.from.i);
    const rootDelta = rootMod.d || [0, 0, 0];
    const rootPosition = root.p.map((v, k) => v + (Number(rootDelta[k]) || 0));
    let nodes = Array.isArray(favorite.nodes) && favorite.nodes.length
      ? favorite.nodes.map(n => ({
        ...n, from: { ...n.from }, offset: (n.offset || [0, 0, 0]).slice(),
        regs: { ...(n.regs || {}) }, links: (n.links || []).map(e => e.slice()),
        trigger: cloneTrigger(n.trigger), path: clonePath(n.path), pathMap: clonePathMap(n.pathMap)
      }))
      : [{
        from: { ...favorite.from }, vol: favorite.vol || volOf(favorite.from.w) || (String(favorite.from.w).split('-')[0] + '.vol'),
        offset: [0, 0, 0], dy: favorite.dy || 0, dp: favorite.dp || 0, dr: favorite.dr || 0,
        regs: { ...(favorite.regs || {}) }, trigger: cloneTrigger(favorite.trigger),
        path: clonePath(favorite.path), pathMap: clonePathMap(favorite.pathMap),
        links: [], named: false, namedVia: null
      }];
    if (!nodes.length || nodes[0].from.w !== favorite.from.w || Number(nodes[0].from.i) !== Number(favorite.from.i)) return 0;

    const byKey = new Map(nodes.map((node, index) => [node.from.w + '#' + node.from.i, index]));
    const incoming = new Set();
    nodes.forEach(node => (node.links || []).forEach(edge => incoming.add(Number(edge[1]))));
    const queue = nodes.map((_, index) => index);
    const rootClassName = root.n;
    let added = 0, changed = false;
    for (let q = 0; q < queue.length && nodes.length < 24; q++) {
      const item = nodes[queue[q]], source = spLoad(item.from.w), entity = srcEnt({ from: item.from });
      if (!source || !entity) continue;
      for (const companion of discoverNamedCompanionInstances(source, entity.n, {
        excludeClasses: [rootClassName],
        canCopy: e => !EC.prefabCheck(source.A, source.B, e.i)
      })) {
        const key = item.from.w + '#' + companion.i;
        let index = byKey.get(key);
        if (index === undefined) {
          const child = source.ents.find(e => e.i === companion.i);
          if (!child) continue;
          const childMod = modsFor(item.from.w, companion.i), delta = childMod.d || [0, 0, 0];
          const childPosition = child.p.map((v, k) => v + (Number(delta[k]) || 0));
          index = nodes.length;
          nodes.push({
            from: { w: item.from.w, i: companion.i },
            vol: volOf(item.from.w) || (String(item.from.w).split('-')[0] + '.vol'),
            offset: childPosition.map((v, k) => r3(v - rootPosition[k])),
            dy: Number(childMod.dy) || 0, dp: Number(childMod.dp) || 0, dr: Number(childMod.dr) || 0,
            regs: { ...(childMod.regs || {}) }, trigger: cloneTrigger(childMod.trigger),
            path: clonePath(childMod.path), pathMap: clonePathMap(childMod.pathMap),
            links: [], named: true, namedVia: companion.via
          });
          byKey.set(key, index);
          queue.push(index);
          added++;
          changed = true;
        } else if (index !== 0 && !incoming.has(index) && !(nodes[index].links || []).length && !nodes[index].named) {
          nodes[index].named = true;
          nodes[index].namedVia = companion.via;
          changed = true;
        }
      }
    }
    if (changed || !Array.isArray(favorite.nodes) || !favorite.nodes.length) {
      favorite.nodes = nodes;
      favorite.companionCount = nodes.filter(n => n.named).length;
    }
    return added;
  }

  async function placeFavorite() {
    try {
      const favorite = currentFavorite();
      if (!favorite) throw 'select a saved favourite first';
      const targetId = Viewer.$('ed_lv').value, tw = wadOf(targetId);
      if (!targetId || !tw) throw 'select a loaded target level first';
      await ensureSourceArchives(favorite, { targetW: tw });
      const recoveredCompanions = augmentNamedRuntimeCompanions(favorite);
      const source = srcEnt({ from: favorite.from });
      if (!source) throw 'source instance ' + favorite.from.w + ' #' + favorite.from.i + ' could not be read';
      const checkFingerprint = (wadName, expected) => {
        if (!expected || typeof EC.fnv !== 'function') return;
        const g = getWad(wadName);
        if (!g) throw 'source volume containing ' + wadName + ' is not available';
        const actual = { A: EC.fnv(g.A), B: EC.fnv(g.B) };
        if (actual.A !== expected.A || actual.B !== expected.B) {
          throw 'source ' + wadName + ' does not match the game data this favourite was saved from';
        }
      };
      if (favorite.fp) checkFingerprint(favorite.from.w, favorite.fp);
      for (const [wadName, expected] of Object.entries(favorite.fps || {})) checkFingerprint(wadName, expected);
      const ground = getGround();
      const at = ground(innerWidth / 2, innerHeight / 2, Viewer.sel ? Viewer.sel.p[1] : 0)
        || Viewer.ggame(Viewer.camera.position.clone().addScaledVector(Viewer.fwd(), 25));
      lastPlacementWarnings = [];
      const start = Array.isArray(favorite.nodes) && favorite.nodes.length
        ? pushFavoriteGraph(tw, favorite, at)
        : (() => {
          const sourceWad = getWad(favorite.from.w);
          if (!sourceWad) throw 'source volume containing ' + favorite.from.w + ' is not available';
          if (tw !== favorite.from.w) {
            const reason = ensureClass(tw, favorite.from.w, source.n);
            if (reason) throw 'cannot place ' + source.n + ': ' + reason;
            const bad = EC.prefabCheck(sourceWad.A, sourceWad.B, favorite.from.i);
            if (bad) throw 'source instance cannot be copied safely: ' + bad;
          }
          return pushAdds(tw, {
            from: { ...favorite.from }, p: at.map(r3),
            dy: favorite.dy || 0, dp: favorite.dp || 0, dr: favorite.dr || 0,
            regs: { ...(favorite.regs || {}) }, trigger: cloneTrigger(favorite.trigger), path: clonePath(favorite.path), pathMap: clonePathMap(favorite.pathMap)
          }, { deep: favorite.includeLinked });
        })();
      Viewer.refresh();
      const level = Viewer.D.find(l => l.id === targetId);
      Viewer.sel = level && Viewer.all.find(o => o.L === targetId && o.i === level.nb + start) || null;
      Viewer.inspect(Viewer.sel);
      updateEntity();
      Viewer.need = true;
      showFavorite((recoveredCompanions ? 'Recovered ' + recoveredCompanions + ' missing name-based runtime companion(s); save the project to keep this favourite upgrade.\n' : '')
        + 'Placed "' + favorite.name + '" in ' + targetId + '.'
        + (lastPlacementWarnings.length
          ? '\n\nWaypoint adjustment needed before running this level:\n' + lastPlacementWarnings.join('\n')
          : ''));
    } catch (error) {
      Viewer.$('ed_fav_info').textContent = 'Could not place favourite: ' + error;
    }
  }

  function removeFavorite() {
    const favorite = currentFavorite();
    if (!favorite) return;
    const items = library(), index = items.indexOf(favorite);
    if (index >= 0) items.splice(index, 1);
    renderFavorites(false);
    summary();
  }

  function downloadLibrary() {
    const items = library();
    if (!items.length) {
      showFavorite('There are no favourites to export.');
      return;
    }
    const blob = new Blob([JSON.stringify({
      app: 'ininja-prefab-library', v: 2, prefabs: items
    }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'ininja-prefabs.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    showFavorite('Exported ' + items.length + ' favourite(s).');
  }

  async function importLibrary(event) {
    const input = event.target, file = input.files && input.files[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (data.app !== 'ininja-prefab-library' || ![1, 2].includes(data.v) || !Array.isArray(data.prefabs)) {
        throw 'not an I-Ninja prefab library';
      }
      const items = library(), keys = new Set(items.map(f => f.name + '|' + f.from.w + '|' + f.from.i));
      let imported = 0, skipped = 0;
      for (const raw of data.prefabs) {
        const candidate = validateFavorite(raw, nextFavoriteId());
        if (!candidate) { skipped++; continue; }
        const key = candidate.name + '|' + candidate.from.w + '|' + candidate.from.i;
        if (keys.has(key)) { skipped++; continue; }
        candidate.id = nextFavoriteId();
        items.push(candidate);
        keys.add(key);
        imported++;
      }
      renderFavorites(false);
      summary();
      showFavorite('Imported ' + imported + ' favourite(s); skipped ' + skipped + ' invalid or duplicate entr' + (skipped === 1 ? 'y.' : 'ies.'));
    } catch (error) {
      showFavorite('Import failed: ' + error);
    }
    input.value = '';
  }

  Viewer.$('ed_fav_save').onclick = saveFavorite;
  Viewer.$('ed_fav_place').onclick = placeFavorite;
  Viewer.$('ed_fav_delete').onclick = removeFavorite;
  Viewer.$('ed_fav_export').onclick = downloadLibrary;
  Viewer.$('ed_fav_import').onclick = () => Viewer.$('ed_fav_file').click();
  Viewer.$('ed_fav_file').onchange = importLibrary;
  // Do not rebuild this <select> on focus: replacing its options during the
  // browser's pointer-selection sequence resets the native selection to item 1.
  // All library mutations already call renderFavorites() explicitly.
  Viewer.$('ed_fav_list').onchange = () => showFavorite();
  renderFavorites();

  // Source link table cache: each pair is [owner instance, register index].
  function srcLinks(w) {
    if (LKC[w]) return LKC[w];
    const g = getWad(w);
    if (!g) return null;
    const imp = fixups(g.B), h = (imp[0x8000010e] || [])[0];
    if (h == null) return null;
    const d = new DataView(g.A.buffer, g.A.byteOffset, g.A.length), U = o => d.getUint32(o, true);
    const ins = U(h + 0x28), nin = d.getUint16(h + 0x30, true), lnk = U(h + 0x2c), nlk = d.getUint16(h + 0x32, true), rows = [];
    for (let i = 0; i < nlk; i++) rows.push([d.getUint16(lnk + 4 * i, true), d.getUint16(lnk + 4 * i + 2, true)]);
    return LKC[w] = { U, F: o => d.getFloat32(o, true), ins, nin, rows, imp };
  }

  function linkTree(w, i) {
    const L = srcLinks(w);
    if (!L) return [{ i, par: -1, reg: -1 }];
    const out = [{ i, par: -1, reg: -1 }], seen = new Set([i]);
    for (let n = 0; n < out.length && out.length < 24; n++) {
      const o = L.ins + out[n].i * 0x3c, ip = L.U(o + 0x2c);
      for (const [ow, rg] of L.rows) {
        if (ow !== out[n].i) continue;
        const c = L.U(ip + 4 * rg);
        if (c < L.nin && !seen.has(c)) { seen.add(c); out.push({ i: c, par: n, reg: rg }); }
      }
    }
    return out;
  }

  // Capture the live linked prefab, not just the source's original link tree.
  // Register changes and link retargets on original children and copied children
  // are stored per node, with links expressed as indices within this portable graph.
  function captureFavoriteGraph(recipe, includeLinked) {
    const project = getProject(), nodes = [], byKey = new Map(), queue = [];
    let truncated = false;
    const rootRecord = recipe.record, rootPosition = rootRecord.e.p.slice();
    const sourceWadOf = w => volOf(w) || String(w).split('-')[0] + '.vol';
    const addNode = (key, from, position, H, kind, ownerW) => {
      if (byKey.has(key)) return byKey.get(key);
      if (nodes.length >= 24) { truncated = true; return -1; }
      const idx = nodes.length;
      byKey.set(key, idx);
      nodes.push({
        from: { w: from.w, i: +from.i }, vol: sourceWadOf(from.w),
        offset: position.map((v, k) => r3(v - rootPosition[k])),
        dy: Number(H.dy) || 0, dp: Number(H.dp) || 0, dr: Number(H.dr) || 0,
        regs: { ...(H.regs || {}) }, trigger: cloneTrigger(H.trigger), path: clonePath(H.path), pathMap: clonePathMap(H.pathMap),
        links: [], linked: false, named: false, namedVia: null
      });
      queue.push({ idx, kind, ownerW, from: { w: from.w, i: +from.i }, H });
      return idx;
    };
    const addOriginal = (w, i, override) => {
      const key = 'o|' + w + '#' + i;
      if (byKey.has(key)) return byKey.get(key);
      const src = srcEnt({ from: { w, i } });
      if (!src) return -1;
      const H = override || (((project.wads || {})[w] || {}).mods || {})[i] || {};
      const d = H.d || [0, 0, 0], position = src.p.map((v, k) => v + (Number(d[k]) || 0));
      return addNode(key, { w, i }, position, H, 'original', w);
    };
    const addAdded = (ownerW, a, index) => {
      const key = 'a|' + ownerW + '#' + (a.id === undefined ? index : a.id);
      if (byKey.has(key)) return byKey.get(key);
      const src = srcEnt(a);
      if (!src) return -1;
      return addNode(key, a.from, a.p.slice(), a, 'added', ownerW);
    };
    const findAdded = (w, id) => {
      const adds = (((project.wads || {})[w] || {}).adds || []);
      const index = adds.findIndex(a => a.id !== undefined && String(a.id) === String(id));
      return index < 0 ? null : { a: adds[index], index };
    };

    const rootIndex = rootRecord.add
      ? addAdded(rootRecord.w, rootRecord.add, rootRecord.e.added - 1)
      : addOriginal(recipe.from.w, recipe.from.i, rootRecord.m);
    if (rootIndex < 0) throw 'could not capture the selected prefab root';
    // Walk normal instance-link registers when the user asked to include
    // linked children. Named runtime companions are discovered independently:
    // scripts such as SneakSentinel use Strat_FindByName("SneakTeleport"), so
    // their required companion has no instance-link edge to follow.
    for (let q = 0; q < queue.length; q++) {
      const item = queue[q], L = srcLinks(item.from.w);
      if (includeLinked && L) {
        const sourceIndex = item.from.i, ip = L.U(L.ins + sourceIndex * 0x3c + 0x2c);
        for (const [owner, rg] of L.rows) {
          if (owner !== sourceIndex) continue;
          let child = -1;
          const customLink = (item.H.lk || []).find(edge => +edge[0] === rg);
          if (customLink) {
            const found = findAdded(item.ownerW || item.from.w, customLink[1]);
            if (found) child = addAdded(item.ownerW || item.from.w, found.a, found.index);
          } else {
            let target;
            if (item.H.regs && item.H.regs[rg] !== undefined) target = Number(item.H.regs[rg]) >>> 0;
            else if (item.kind === 'added' && item.ownerW && item.ownerW !== item.from.w) {
              // A cross-level copy has no valid inherited instance links unless the
              // user explicitly reconnected them in the destination level.
              continue;
            } else target = L.U(ip + 4 * rg);
            const targetW = item.kind === 'added' ? (item.ownerW || item.from.w) : item.from.w;
            const targetL = targetW === item.from.w ? L : srcLinks(targetW);
            if (targetL && target < targetL.nin) child = addOriginal(targetW, target);
          }
          if (child >= 0) {
            nodes[item.idx].links.push([rg, child]);
            nodes[child].linked = true;
            nodes[child].named = false;
            nodes[child].namedVia = null;
          }
        }
      }

      const source = spLoad(item.from.w), entity = srcEnt({ from: item.from });
      if (!source || !entity) continue;
      const rootSource = srcEnt({ from: recipe.from });
      const rootClassName = rootSource ? rootSource.n : entity.n;
      for (const companion of discoverNamedCompanionInstances(source, entity.n, {
        // The whole graph must never pull in another placement of its own root
        // class. This exclusion is global, not just local to each recursion step.
        excludeClasses: rootClassName ? [rootClassName] : [],
        // Keep the exported discovery helper independent of editor internals;
        // the installed manager supplies the actual source-instance safety check.
        canCopy: e => !EC.prefabCheck(source.A, source.B, e.i)
      })) {
        const child = addOriginal(item.from.w, companion.i);
        if (child < 0 || child === item.idx) continue;
        // Only mark objects reached exclusively by literal class-name lookup.
        // The incoming `linked` flag is important: checking outgoing links here
        // could misclassify an ordinary linked child that itself has no children.
        if (child !== rootIndex && !nodes[child].linked && !nodes[child].named) {
          nodes[child].named = true;
          nodes[child].namedVia = companion.via;
        }
      }
    }
    return { nodes, truncated, companionCount: nodes.filter(n => n.named).length };
  }

  function pushFavoriteGraph(tw, favorite, at) {
    lastPlacementWarnings = [];
    const nodes = favorite.nodes, P = WS(tw), base = P.adds.length;
    if (!Array.isArray(nodes) || !nodes.length || nodes.length > 24) throw 'invalid favourite linked-object graph';

    // A script can use Strat_FindByName to find a runtime companion. From the
    // script's point of view that companion is selected by class name, so adding
    // another identical copy on every placement makes the lookup ambiguous.
    // Reuse an exact source copy already added to this project, or a compatible
    // instance already in the destination level. Never silently bind the name to
    // a different same-named class implementation.
    const target = spLoad(tw), incoming = new Set(), skipNamed = new Set();
    nodes.forEach(node => (node.links || []).forEach(edge => {
      const targetIndex = Number(edge && edge[1]);
      if (Number.isInteger(targetIndex)) incoming.add(targetIndex);
    }));
    const deletedTargetInstances = new Set((P.del || []).map(Number));
    nodes.forEach((node, index) => {
      if (!node.named || incoming.has(index) || (node.links || []).length) return;
      const src = srcEnt({ from: node.from }), source = spLoad(node.from.w);
      if (!src || !source) return;
      const existingProjectCopy = (P.adds || []).some(a => a.from && a.from.w === node.from.w
        && Number(a.from.i) === Number(node.from.i));
      if (src.n === 'LogTurret') {
        const expected = at.map((v, k) => v + (node.offset[k] || 0));
        const existing = [];
        const project = getProject(), targetProject = (project.wads || {})[tw] || {};
        const targetMods = targetProject.mods || {};
        const deleted = new Set((targetProject.del || []).map(Number));
        if (target) for (const e of target.ents || []) {
          if (e.n !== 'LogTurret' || deleted.has(e.i)) continue;
          const delta = targetMods[e.i] && targetMods[e.i].d || [0, 0, 0];
          existing.push({ p: e.p.map((v, k) => v + (Number(delta[k]) || 0)), label: tw + ' #' + e.i });
        }
        for (const a of targetProject.adds || []) {
          if (!a || !a.from || typeof a.from.w !== 'string') continue;
          const targetSource = srcEnt(a);
          if (targetSource && targetSource.n === 'LogTurret') existing.push({
            p: a.p.slice(), label: tw + ' added #' + (a.id ?? '?')
          });
        }
        if (existing.length > 1) {
          throw 'the LogTurret cutscene uses a level-wide camera broadcast and name lookup; only one LogTurret sequence can exist in a level. Remove duplicate LogTurret instances first';
        }
        if (existing.length === 1) {
          const current = existing[0];
          const d2 = current.p.reduce((sum, v, k) => sum + (v - expected[k]) ** 2, 0);
          skipNamed.add(index);
          if (d2 > 2.5 ** 2) {
            const root = srcEnt({ from: nodes[0].from });
            lastPlacementWarnings.push('Reused ' + current.label + ' instead of adding another LogTurret. '
              + 'This prefab’s camera waypoint is not aligned with it; select the placed '
              + (root && root.n || 'wall/totem') + ' and move the waypoint used by the Log Turret cutscene '
              + 'onto the existing LogTurret before running the level.');
          }
          return;
        }
      } else if (existingProjectCopy) { skipNamed.add(index); return; }
      if (!target || !target.cls.has(src.n)) return;
      const srcSig = classReportSignature(source.rep && source.rep[src.n]);
      const dstSig = classReportSignature(target.rep && target.rep[src.n]);
      if (!sameClassReport(source.rep && source.rep[src.n], target.rep && target.rep[src.n])) {
        throw 'named runtime companion ' + src.n + ' already exists in the destination with a different script; the name-based lookup cannot safely distinguish the two versions';
      }
      if (target.ents.some(e => e.n === src.n && !deletedTargetInstances.has(e.i))) skipNamed.add(index);
    });

    // Multiple LogTurretWall pieces (and LogTurretTotemPole props) can share
    // the level's single LogTurret/camera sequence. Only the named turret is a
    // level-wide singleton; rejecting repeated walls was stricter than the
    // original levels, including 30-02, which contains two walls.
    const singletonNames = new Set(['LogTurret']);
    const targetProject = (getProject().wads || {})[tw] || {};
    const targetMods = targetProject.mods || {}, deleted = new Set((targetProject.del || []).map(Number));
    const counts = new Map();
    for (const name of singletonNames) counts.set(name, 0);
    if (target) for (const e of target.ents || []) {
      if (singletonNames.has(e.n) && !deleted.has(e.i)) counts.set(e.n, counts.get(e.n) + 1);
    }
    for (const a of targetProject.adds || []) {
      if (!a || !a.from || typeof a.from.w !== 'string') continue;
      const e = srcEnt(a);
      if (e && singletonNames.has(e.n)) counts.set(e.n, counts.get(e.n) + 1);
    }
    nodes.forEach((node, index) => {
      if (skipNamed.has(index)) return;
      const e = srcEnt({ from: node.from });
      if (e && singletonNames.has(e.n)) counts.set(e.n, counts.get(e.n) + 1);
    });
    for (const name of singletonNames) if (counts.get(name) > 1) {
      throw 'the LogTurret cutscene uses a shared, level-wide camera broadcast and name lookup; only one LogTurret can safely exist in a level. Remove the existing duplicate before placing another';
    }

    // Validate all source classes and dependencies before adding any prefab
    // instances. Roll back dependency entries if a later child is not copyable.
    const oldClassCount = P.classes.length;
    try {
      nodes.forEach((node, index) => {
        if (skipNamed.has(index)) return;
        const src = srcEnt({ from: node.from }), g = getWad(node.from.w);
        if (!src || !g) throw 'source instance ' + node.from.w + ' #' + node.from.i + ' is unavailable';
        if (tw !== node.from.w) {
          const reason = ensureClass(tw, node.from.w, src.n);
          if (reason) throw 'cannot place child ' + src.n + ': ' + reason;
          const bad = EC.prefabCheck(g.A, g.B, node.from.i);
          if (bad) throw 'child ' + src.n + ' cannot be copied safely: ' + bad;
        }
      });
    } catch (error) {
      P.classes.splice(oldClassCount);
      throw error;
    }

    let id = addMaxId();
    const recs = [], recordByNode = new Map();
    nodes.forEach((node, index) => {
      if (skipNamed.has(index)) return;
      const record = {
        from: { ...node.from },
        p: at.map((v, k) => r3(v + (node.offset[k] || 0))),
        dy: node.dy || 0, dp: node.dp || 0, dr: node.dr || 0,
        regs: normaliseCopiedTotemPoleRegs({ from: node.from, regs: node.regs }), trigger: cloneTrigger(node.trigger), path: clonePath(node.path), pathMap: clonePathMap(node.pathMap),
        id: ++id, lk: [], namedCompanion: !!node.named, namedVia: node.named ? node.namedVia || null : null
      };
      recs.push(record);
      recordByNode.set(index, record);
    });
    nodes.forEach((node, index) => {
      const owner = recordByNode.get(index);
      if (!owner) return;
      for (const edge of node.links || []) {
        const rg = +edge[0], targetIndex = +edge[1], targetRecord = recordByNode.get(targetIndex);
        if (!Number.isInteger(rg) || rg < 0 || !targetRecord) continue;
        owner.lk.push([rg, targetRecord.id]);
      }
    });
    recs.forEach(record => stampAddedRecord(tw, record));
    P.adds.push(...recs);
    const namedCount = recs.filter(r => r.namedCompanion).length;
    const reusedCount = skipNamed.size;
    Viewer.$('ed_sum').textContent = 'placed favourite graph: ' + recs.length + ' object(s)' + (namedCount ? ', including ' + namedCount + ' named runtime companion(s)' : '') + (reusedCount ? '; reused ' + reusedCount + ' existing named companion(s)' : '')
      + (lastPlacementWarnings.length ? '; waypoint adjustment required before running' : '');
    return base;
  }

  const addMaxId = () => Math.max(0, ...Object.values(getProject().wads || {})
    .flatMap(P => (P.adds || []).map(x => x.id || 0)));

  // Add one prefab, or include the recursively linked objects as independent
  // project additions and rewire every internal link between those copies.
  function pushAdds(tw, a, options = {}) {
    const P = WS(tw), base = P.adds.length;
    const deep = options.deep === undefined
      ? !!(Viewer.$('ed_deep') && Viewer.$('ed_deep').checked)
      : !!options.deep;
    if (!deep) { a.regs = normaliseCopiedTotemPoleRegs(a); stampAddedRecord(tw, a); P.adds.push(a); return base; }
    const tree = linkTree(a.from.w, a.from.i);
    if (tree.length < 2) { a.regs = normaliseCopiedTotemPoleRegs(a); stampAddedRecord(tw, a); P.adds.push(a); return base; }
    const L = srcLinks(a.from.w);
    const pos = n => {
      const o = L.ins + tree[n].i * 0x3c;
      return [L.F(o + 0x10), L.F(o + 0x14), L.F(o + 0x18)];
    };
    const root = pos(0);
    let id = addMaxId();
    const recs = tree.map((t, n) => {
      const p = pos(n);
      return {
        from: { w: a.from.w, i: t.i },
        p: n ? a.p.map((v, k) => r3(v + p[k] - root[k])) : a.p,
        dy: n ? 0 : a.dy, dp: n ? 0 : (a.dp || 0), dr: n ? 0 : (a.dr || 0),
        regs: normaliseCopiedTotemPoleRegs({ from: { w: a.from.w, i: t.i }, regs: n ? {} : a.regs }),
        trigger: n ? cloneTrigger((((getProject().wads || {})[a.from.w] || {}).mods || {})[t.i]?.trigger) : cloneTrigger(a.trigger),
        path: n ? clonePath((((getProject().wads || {})[a.from.w] || {}).mods || {})[t.i]?.path) : clonePath(a.path),
        pathMap: n ? clonePathMap((((getProject().wads || {})[a.from.w] || {}).mods || {})[t.i]?.pathMap) : clonePathMap(a.pathMap),
        id: ++id, lk: []
      };
    });
    const tIdx = new Map(tree.map((t, n) => [t.i, n]));
    tree.forEach((t, n) => {
      const ip = L.U(L.ins + t.i * 0x3c + 0x2c), seenR = new Set();
      for (const [ow, rg] of L.rows) {
        if (ow !== t.i || seenR.has(rg)) continue;
        const c = L.U(ip + 4 * rg), m = c < L.nin ? tIdx.get(c) : undefined;
        if (m === undefined) continue;
        seenR.add(rg);
        recs[n].lk.push([rg, recs[m].id]);
      }
    });
    const skipped = [];
    const keep = recs.map((r, n) => {
      if (!n || lvOf(r.from.w) === lvOf(tw)) return true;
      try {
        const nm = srcEnt(r).n, reason = ensureClass(tw, r.from.w, nm);
        if (reason) throw nm + ': ' + reason;
        const s = getWad(r.from.w), bad = EC.prefabCheck(s.A, s.B, r.from.i);
        if (bad) throw bad;
        return true;
      } catch (x) { skipped.push(String(x)); return false; }
    });
    const ids = new Set(recs.filter((r, n) => keep[n]).map(r => r.id));
    recs.forEach(r => { r.lk = r.lk.filter(l => ids.has(l[1])); });
    recs.forEach((r, n) => { if (keep[n]) { stampAddedRecord(tw, r); P.adds.push(r); } });
    Viewer.$('ed_sum').textContent = 'copied ' + recs.filter((r, n) => keep[n]).length + ' linked object(s)'
      + (skipped.length ? '; skipped: ' + skipped.join(' | ') : '');
    return base;
  }

  function stripLinkRegs(a) {
    const L = srcLinks(a.from.w);
    if (L) for (const [ow, rg] of L.rows) if (ow === a.from.i) delete a.regs[rg];
    for (const rg of a.linkRegs || []) delete a.regs[rg];
    a.lk = [];
    a.linkRegs = [];
  }

  // Attach the existing cross-level control to the current entity inspector.
  // Entity-editor calls this after it has re-rendered the inspector markup.
  function injectMoveControl() {
    const R = getEntityRecord(), S = Viewer.$('ed_sel');
    if (!R || !R.add || !S) return;
    S.insertAdjacentHTML('beforeend', '<div style="margin-top:3px"><span class=h>belongs to level</span> <select id=ed_relv>'
      + Viewer.D.filter(l => wadOf(l.id)).map(l => '<option' + (l.id === Viewer.sel.L ? ' selected' : '') + '>' + l.id + '</option>').join('')
      + '</select></div>');
    Viewer.$('ed_relv').onchange = ev => {
      const nw = wadOf(ev.target.value), old = R.w;
      if (!nw || nw === old) return;
      const P = WS(old), a0 = R.add, grp = new Set([a0]);
      if (a0.id !== undefined) {
        let ch = true;
        while (ch) {
          ch = false;
          for (const x of P.adds) {
            if (grp.has(x)) continue;
            if ([...grp].some(y => (y.lk || []).some(l => l[1] === x.id))
              || (x.lk || []).some(l => [...grp].some(y => y.id === l[1]))) {
              grp.add(x); ch = true;
            }
          }
        }
      }
      try {
        for (const a of grp) {
          if (lvOf(a.from.w) !== lvOf(nw)) {
            const nm = srcEnt(a).n, reason = ensureClass(nw, a.from.w, nm);
            if (reason) throw nm + ' cannot be copied into ' + nw + ': ' + reason;
            const s = getWad(a.from.w), bad = EC.prefabCheck(s.A, s.B, a.from.i);
            if (bad) throw bad;
          }
        }
      } catch (x) {
        Viewer.$('ed_sum').textContent = 'cannot move: ' + x;
        updateEntity();
        return;
      }
      P.adds = P.adds.filter(x => !grp.has(x));
      const N = WS(nw), first = N.adds.length;
      for (const a of grp) {
        const keep = a.lk || [];
        stripLinkRegs(a);
        a.lk = keep.filter(l => [...grp].some(y => y.id === l[1]));
        stampAddedRecord(nw, a);
        N.adds.push(a);
      }
      Viewer.refresh();
      const L = lvOf(nw), lv = Viewer.D.find(l => l.id === L);
      Viewer.sel = Viewer.all.find(o => o.L === L && o.i === lv.nb + first + [...grp].indexOf(a0));
      Viewer.inspect(Viewer.sel);
      updateEntity();
      Viewer.need = true;
      Viewer.$('ed_sum').textContent = 'moved ' + grp.size + ' object(s) to ' + nw;
    };
  }

  function resetCaches() {
    SP = {}; PFI = {}; SCx = {}; PFR = {}; LKC = {}; TCR = new Map(); TCI = new Map(); CNU = new Map(); LFC = new Map(); RRC = new Map(); volumeFingerprintCache.clear(); pfFor = null;
  }
  function invalidateChecks() { PFR = {}; }

  return {
    srcEnt, sourceClass, ensureClass, pushAdds, stripLinkRegs, addMaxId,
    rememberSourceDependency, rememberTargetDependency, stampAddedRecord,
    injectMoveControl, resetCaches, invalidateChecks,
    captureFavoriteGraph, pushFavoriteGraph, augmentNamedRuntimeCompanions,
    fillPrefabs, showRep, renderFavorites, saveFavorite, placeFavorite
  };
}
