// Transfers only the compressed LCS WAD ranges to the module worker. The
// original VOL buffers stay attached to Viewer.files and remain usable by the
// editor while background scans are running.
const LEVEL_WAD = /^\d{2}-\d{2}\.LCS$/i;

function nextTaskTurn() {
  return new Promise(resolve => setTimeout(resolve, 0));
}

function compressedWadBuffer(file) {
  const source = file && file.buf;
  if (!source) return null;
  let bytes;
  if (source instanceof ArrayBuffer) bytes = new Uint8Array(source);
  else if (ArrayBuffer.isView(source)) bytes = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  else return null;
  const start = Number.isInteger(file.off) ? file.off : 0;
  const size = Number.isFinite(file.size) ? Math.max(0, Math.floor(file.size)) : bytes.byteLength - start;
  if (start < 0 || start + size > bytes.byteLength || size <= 0) return null;
  return bytes.slice(start, start + size).buffer;
}

function projectModSnapshot(project) {
  const wads = {};
  for (const [wad, wadProject] of Object.entries(project && project.wads || {})) {
    const sourceMods = wadProject && wadProject.mods;
    if (!sourceMods || typeof sourceMods !== 'object') continue;
    const mods = {};
    for (const [index, source] of Object.entries(sourceMods)) {
      if (!source || typeof source !== 'object') continue;
      const mod = {};
      for (const key of ['classAlias', 'regs', 'texts', 'replayObjective']) {
        if (source[key] !== undefined) mod[key] = source[key];
      }
      if (Object.keys(mod).length) mods[index] = mod;
    }
    if (Object.keys(mods).length) wads[wad] = { mods };
  }
  return { wads };
}

export function startRandomizerWorker({ task, Viewer, project, payload = {}, onProgress = () => {}, fallback } = {}) {
  if (typeof Worker !== 'function' && typeof fallback === 'function') {
    let cancelled = false, settled = false, timer = null, rejectFallback = null;
    const promise = new Promise((resolve, reject) => {
      rejectFallback = reject;
      timer = setTimeout(() => {
        if (cancelled) return;
        onProgress({ stage: 'Using foreground compatibility mode', current: 0, total: 1, label: 'Web Workers unavailable' });
        try { const result = fallback(); settled = true; resolve(result); }
        catch (error) { settled = true; reject(error); }
      }, 0);
    });
    return { promise, cancel() {
      if (settled || cancelled) return false;
      cancelled = true; settled = true; if (timer !== null) clearTimeout(timer);
      const error = new Error('Scan cancelled. No project changes were made.'); error.cancelled = true; rejectFallback(error); return true;
    } };
  }
  let worker = null;
  let cancelled = false;
  let settled = false;
  let rejectPromise = null;
  const promise = new Promise((resolve, reject) => {
    rejectPromise = reject;
    if (typeof Worker !== 'function') {
      settled = true;
      reject(new Error('This browser does not support module Web Workers. Open the editor in a modern browser to run background scans.'));
      return;
    }
    try {
      worker = new Worker(new URL('./randomizer-worker.js?v=step263-dragonwolf-private-variant-safety', import.meta.url), { type: 'module' });
    } catch (error) {
      settled = true;
      reject(new Error('Could not start the background randomizer worker: ' + (error && error.message || error)));
      return;
    }
    worker.onmessage = event => {
      const message = event.data || {};
      if (message.type === 'progress') {
        if (!cancelled) onProgress(message.progress || {});
        return;
      }
      if (message.type === 'complete') {
        settled = true;
        worker.terminate();
        worker = null;
        resolve(message.result);
      } else if (message.type === 'error') {
        settled = true;
        worker.terminate();
        worker = null;
        const error = new Error(message.message || 'background randomizer scan failed');
        if (message.stack) error.workerStack = message.stack;
        reject(error);
      }
    };
    worker.onerror = event => {
      if (settled) return;
      settled = true;
      worker && worker.terminate();
      worker = null;
      reject(new Error(event && event.message || 'background randomizer worker failed to load'));
    };
  });

  (async () => {
    if (settled || cancelled) return;
    try {
      const sourceFiles = (Viewer && Viewer.files || []).filter(file => LEVEL_WAD.test(String(file && file.name || ''))
        && !file.projectBuildOutput && !file.projectPreviewTarget);
      const files = [], transfer = [];
      for (let index = 0; index < sourceFiles.length; index++) {
        if (cancelled || settled) return;
        const source = sourceFiles[index];
        const buffer = compressedWadBuffer(source);
        if (buffer) {
          files.push({ name: source.name, vol: source.vol || null, size: buffer.byteLength, buffer });
          transfer.push(buffer);
        }
        if ((index + 1) % 8 === 0 || index + 1 === sourceFiles.length) {
          onProgress({ stage: 'Preparing level data', current: index + 1, total: sourceFiles.length, label: source.name });
          await nextTaskTurn();
        }
      }
      if (cancelled || settled) return;
      // Empty inputs are still passed to the scanner so it can report the
      // normal missing-volume/donor diagnostics instead of a worker transport error.
      const input = {
        type: 'run', task, files,
        project: projectModSnapshot(project),
        ...payload
      };
      worker.postMessage(input, transfer);
    } catch (error) {
      if (settled || cancelled) return;
      settled = true;
      worker && worker.terminate();
      worker = null;
      rejectPromise(error);
    }
  })();

  return {
    promise,
    cancel() {
      if (settled || cancelled) return false;
      cancelled = true;
      settled = true;
      worker && worker.terminate();
      worker = null;
      const error = new Error('Scan cancelled. No project changes were made.');
      error.cancelled = true;
      rejectPromise(error);
      return true;
    }
  };
}
