// Main-thread coordinator for isolated randomizer Apply transactions. It copies
// only the VOL archives that contain affected targets and donor classes; the
// live archive buffers remain attached to the editor throughout the operation.
const LEVEL_WAD = /^\d{2}-\d{2}\.LCS$/i;
const clone = value => value == null ? value : (typeof structuredClone === 'function'
  ? structuredClone(value) : JSON.parse(JSON.stringify(value)));
const json = value => JSON.stringify(value == null ? null : value);
const nextTaskTurn = () => new Promise(resolve => setTimeout(resolve, 0));
const archiveFingerprintCache = new WeakMap();

function targetAndSourceWads(task, plan, assignments, classSources) {
  if (task === 'enemy-apply') {
    const target = (assignments || []).map(item => item?.source?.wad);
    const source = (assignments || []).map(item => item?.donor?.wad);
    return [...new Set([...target, ...source].filter(Boolean))];
  }
  const target = [
    ...(plan?.coinChanges || []), ...(plan?.huntChanges || []),
    ...(plan?.scalarChanges || []), ...(plan?.missionTypeChanges || [])
  ].map(item => item?.wad);
  const sources = classSources || plan?.classSources;
  const sourceMap = sources instanceof Map ? sources : new Map(Object.entries(sources || {}));
  const donor = [];
  for (const item of plan?.coinChanges || []) {
    if (!item?.desiredClass || item.desiredClass === item.originalClass) continue;
    const source = sourceMap.get(item.desiredClass);
    if (source?.wad) donor.push(source.wad);
  }
  return [...new Set([...target, ...donor].filter(Boolean))];
}

function byteView(buffer) {
  if (buffer instanceof ArrayBuffer) return new Uint8Array(buffer);
  if (ArrayBuffer.isView(buffer)) return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  throw new Error('a loaded archive has no readable byte buffer');
}

async function fingerprintArchive(file, onProgress, processedBefore, totalBytes) {
  const source = file && file.buf;
  if (!source || (typeof source !== 'object' && typeof source !== 'function')) throw new Error('a loaded VOL archive has no readable byte buffer');
  const cached = archiveFingerprintCache.get(source);
  if (cached) {
    onProgress({ stage: 'Fingerprinting source archives', current: processedBefore + cached.bytes, total: Math.max(1, totalBytes), label: file.vol + ' · cached' });
    return cached;
  }
  const bytes = byteView(source);
  let hash = 2166136261;
  const chunkSize = 1024 * 1024;
  for (let start = 0; start < bytes.byteLength; start += chunkSize) {
    const end = Math.min(bytes.byteLength, start + chunkSize);
    for (let offset = start; offset < end; offset++) {
      hash ^= bytes[offset];
      hash = Math.imul(hash, 16777619);
    }
    onProgress({ stage: 'Fingerprinting source archives', current: processedBefore + end, total: Math.max(1, totalBytes), label: file.vol + ' · ' + Math.min(end, bytes.byteLength).toLocaleString() + ' / ' + bytes.byteLength.toLocaleString() + ' bytes' });
    await nextTaskTurn();
  }
  const value = { bytes: bytes.byteLength, hash: (hash >>> 0).toString(16).padStart(8, '0') };
  archiveFingerprintCache.set(source, value);
  return value;
}

function compressedWadCopy(file) {
  const bytes = byteView(file.buf);
  const start = Number.isInteger(file.off) ? file.off : 0;
  const size = Number.isFinite(file.size) ? Math.max(0, Math.floor(file.size)) : bytes.byteLength - start;
  if (start < 0 || size <= 0 || start + size > bytes.byteLength) throw new Error('invalid LCS archive range for ' + file.name);
  return bytes.slice(start, start + size).buffer;
}

export function startRandomizerApplyWorker({
  task, Viewer, project, plan, assignments, classSources, avlOk = () => false,
  invalidateClassChecks = () => {}, onProgress = () => {}, fallback
} = {}) {
  let worker = null, cancelled = false, settled = false, fallbackActive = false, rejectPromise = null;
  const targetWads = task === 'enemy-apply'
    ? [...new Set((assignments || []).map(item => item?.source?.wad).filter(Boolean))]
    : [...new Set([
      ...(plan?.coinChanges || []), ...(plan?.huntChanges || []),
      ...(plan?.scalarChanges || []), ...(plan?.missionTypeChanges || [])
    ].map(item => item?.wad).filter(Boolean))];
  const beforeWads = new Map(targetWads.map(wad => [wad, {
    existed: !!(project?.wads && Object.prototype.hasOwnProperty.call(project.wads, wad)),
    value: project?.wads?.[wad] == null ? undefined : clone(project.wads[wad])
  }]));
  const beforeDependencies = clone(project?.dependencies || null);
  const beforeDependenciesJson = json(beforeDependencies);
  const commit = result => {
    // Compatibility mode already ran the transaction against the live project
    // and returns its normal undoable batch directly.
    if (result && typeof result.undo === 'function' && !result.wads) return result;
    if (!result || !result.wads || typeof result.wads !== 'object') throw new Error('the Apply worker returned an incomplete project update');
    for (const [wad, snapshot] of beforeWads) {
      if (!Object.prototype.hasOwnProperty.call(result.wads, wad)) throw new Error('the Apply worker omitted changed project level ' + wad);
      const exists = !!(project.wads && Object.prototype.hasOwnProperty.call(project.wads, wad));
      if (exists !== snapshot.existed || json(exists ? project.wads[wad] : null) !== json(snapshot.existed ? snapshot.value : null)) {
        throw new Error(wad + ' changed while Apply was running; no worker changes were committed. Run the randomizer again.');
      }
    }
    if (json(project.dependencies || null) !== beforeDependenciesJson) {
      throw new Error('project dependency records changed while Apply was running; no worker changes were committed. Run the randomizer again.');
    }
    const afterWads = new Map();
    const afterWadsJson = new Map();
    for (const wad of targetWads) {
      const value = result.wads[wad] == null ? null : clone(result.wads[wad]);
      afterWads.set(wad, value);
      afterWadsJson.set(wad, json(value));
    }
    const afterDependencies = clone(result.dependencies || null);
    const afterDependenciesJson = json(afterDependencies);
    project.wads = project.wads || {};
    for (const [wad, value] of afterWads) {
      if (value === null) delete project.wads[wad];
      else project.wads[wad] = clone(value);
    }
    if (afterDependencies === null) delete project.dependencies;
    else project.dependencies = clone(afterDependencies);
    invalidateClassChecks();
    let undone = false;
    return {
      ...(result.summary || {}),
      undo() {
        if (undone) return false;
        for (const wad of targetWads) {
          const exists = !!(project.wads && Object.prototype.hasOwnProperty.call(project.wads, wad));
          const current = exists ? project.wads[wad] : null;
          if (json(current) !== afterWadsJson.get(wad)) return false;
        }
        if (json(project.dependencies || null) !== afterDependenciesJson) return false;
        project.wads = project.wads || {};
        for (const [wad, snapshot] of beforeWads) {
          if (snapshot.existed) project.wads[wad] = clone(snapshot.value);
          else delete project.wads[wad];
        }
        if (beforeDependencies === null) delete project.dependencies;
        else project.dependencies = clone(beforeDependencies);
        invalidateClassChecks();
        undone = true;
        return true;
      }
    };
  };

  const promise = new Promise((resolve, reject) => {
    rejectPromise = reject;
    const cancelError = () => {
      const error = new Error('Apply cancelled. The worker was stopped before its changes could be committed. The open project is unchanged.');
      error.cancelled = true;
      return error;
    };
    const rejectCancelled = () => {
      if (settled) return;
      settled = true;
      worker?.terminate(); worker = null;
      reject(cancelError());
    };
    const runFallback = async () => {
      fallbackActive = true;
      if (cancelled) return rejectCancelled();
      if (typeof fallback !== 'function') {
        settled = true;
        reject(new Error('Background Apply workers are unavailable in this browser and no compatibility path was provided.'));
        return;
      }
      try {
        onProgress({ stage: 'Using compatibility Apply mode', current: 0, total: 1, label: 'Web Workers unavailable' });
        const value = await fallback({
          onProgress,
          shouldCancel: () => cancelled
        });
        if (cancelled) return rejectCancelled();
        settled = true;
        resolve(value);
      } catch (error) {
        settled = true;
        reject(error);
      } finally {
        fallbackActive = false;
      }
    };
    if (typeof Worker !== 'function') { runFallback(); return; }
    try {
      worker = new Worker(new URL('./randomizer-apply-worker.js?v=step263-dragonwolf-private-variant-safety', import.meta.url), { type: 'module' });
    } catch (_) { runFallback(); return; }
    worker.onmessage = event => {
      const message = event.data || {};
      if (message.type === 'progress') {
        if (!cancelled) onProgress(message.progress || {});
      } else if (message.type === 'complete') {
        if (settled || cancelled) return;
        settled = true;
        worker?.terminate(); worker = null;
        resolve(message.result);
      } else if (message.type === 'error') {
        if (settled || cancelled) return;
        settled = true;
        worker?.terminate(); worker = null;
        const error = new Error(message.message || 'background Apply failed');
        if (message.stack) error.workerStack = message.stack;
        reject(error);
      }
    };
    worker.onerror = event => {
      if (settled || cancelled) return;
      settled = true;
      worker?.terminate(); worker = null;
      reject(new Error(event?.message || 'background Apply worker failed to load'));
    };
    (async () => {
      try {
        const requiredWads = targetAndSourceWads(task, plan, assignments, classSources);
        const fileByName = new Map((Viewer?.files || []).filter(file => LEVEL_WAD.test(String(file?.name || '')))
          .map(file => [String(file.name).toLowerCase(), file]));
        const requiredVolumes = new Set();
        const requiredFiles = [];
        const requiredFileNames = new Set();
        for (const wad of requiredWads) {
          const key = String(wad).toLowerCase();
          const file = fileByName.get(key);
          if (!file) throw new Error('required level ' + wad + ' is not loaded; load its source VOL and scan again');
          if (!file.vol || !file.buf) throw new Error('could not access the loaded VOL archive for ' + wad);
          requiredVolumes.add(String(file.vol).toLowerCase());
          if (!requiredFileNames.has(key)) {
            requiredFileNames.add(key);
            requiredFiles.push(file);
          }
        }
        const volumeFiles = new Map();
        for (const file of requiredFiles) {
          const key = String(file.vol || '').toLowerCase();
          if (!volumeFiles.has(key)) volumeFiles.set(key, file);
        }
        const volumeNames = [...requiredVolumes];
        const fingerprints = new Map();
        const totalFingerprintBytes = volumeNames.reduce((sum, key) => {
          const file = volumeFiles.get(key);
          return sum + (file?.buf?.byteLength || 0);
        }, 0);
        let fingerprintedBytes = 0;
        for (let index = 0; index < volumeNames.length; index++) {
          if (cancelled) return rejectCancelled();
          const key = volumeNames[index], file = volumeFiles.get(key);
          if (!file) throw new Error('could not find the archive bytes for ' + key);
          const value = await fingerprintArchive(file, onProgress, fingerprintedBytes, totalFingerprintBytes);
          fingerprints.set(key, value);
          fingerprintedBytes += value.bytes;
        }
        if (cancelled) return rejectCancelled();
        const transfer = [];
        const files = [];
        for (let index = 0; index < requiredFiles.length; index++) {
          if (cancelled) return rejectCancelled();
          const file = requiredFiles[index];
          const buffer = compressedWadCopy(file);
          transfer.push(buffer);
          files.push({ name: file.name, vol: file.vol, off: 0, size: buffer.byteLength,
            buffer, volumeFingerprint: fingerprints.get(String(file.vol || '').toLowerCase()) });
          if ((index + 1) % 8 === 0 || index + 1 === requiredFiles.length) {
            onProgress({ stage: 'Preparing affected LCS files', current: index + 1, total: requiredFiles.length, label: file.name });
            await nextTaskTurn();
          }
        }
        if (cancelled) return rejectCancelled();
        const wads = {};
        for (const wad of targetWads) {
          const source = beforeWads.get(wad);
          if (source?.existed) wads[wad] = clone(source.value);
        }
        const projectSnapshot = { wads, dependencies: clone(beforeDependencies), prefabs: [] };
        const avlVolumes = volumeNames.map(key => volumeFiles.get(key)?.vol).filter(volume => volume && avlOk(volume));
        const input = {
          type: 'apply', task, files, project: projectSnapshot,
          plan: plan || null, assignments: assignments || null,
          classSources: classSources || plan?.classSources || null,
          avlVolumes
        };
        if (cancelled) return rejectCancelled();
        worker.postMessage(input, transfer);
      } catch (error) {
        if (settled || cancelled) return rejectCancelled();
        settled = true;
        worker?.terminate(); worker = null;
        reject(error);
      }
    })();
  });

  return {
    promise, commit,
    cancel() {
      if (settled || cancelled) return false;
      cancelled = true;
      worker?.terminate(); worker = null;
      // In compatibility mode, let the cooperative transaction observe the
      // cancellation flag and finish its rollback before the promise rejects.
      if (!fallbackActive && rejectPromise) {
        const error = new Error('Apply cancelled. The worker was stopped before its changes could be committed. The open project is unchanged.');
        error.cancelled = true;
        settled = true;
        rejectPromise(error);
      }
      return true;
    }
  };
}
