import { installTriggerEditor } from './trigger-editor.js?v=step16-cylinder-resize';
import { installPathEditor } from './path-editor.js?v=step216-bundle-textures-1024';
import { decodeXboxAdpcm, encodeXboxAdpcm } from './audio-preview.js?v=step38-music-preview-replacement';
import { IA } from './strat-assembler.js?v=step231-duplicate-class-null-fix';
import { siWad } from './vol-core.js?v=step283-d3d-stage-alpha-preview';
// Entity inspector, transforms, register editing, link reassignment and entity copy/paste.
// All application state and cross-feature operations are injected by the coordinator.
export function installEntityEditor({
  Viewer, EC, getProject, wadOf, getWad, WS, base, put, unzero, srcEnt,
  addMaxId, ensureClass, pushAdds, stripLinkRegs, summary, rmList, r3, getAudioPca = null, setTriggerOverlayRender = () => {}, setPathOverlayRender = () => {}, onCustomModelChange = () => {}
}) {
  let clip = null;
  let customPasteSeq = 0;
  let grab = false;
  let mouse = { x: 0, y: 0 };
  let linkPick = null;
  let regOpen = false;
  const dataCtxCache = new WeakMap();
  const previewCache = new Map();
  const scriptModelCache = new WeakMap();
  const previewCacheLimit = 64 * 1024 * 1024;
  let previewCacheBytes = 0;
  let previewAudio = { context: null, source: null, button: null, buffer: null, offset: 0, startedAt: 0, playing: false, request: 0 };

  function setPreviewButton(button, state) {
    if (!button) return;
    const label = button.dataset && button.dataset.soundMusic === '1' ? 'music' : 'audio';
    if (state === 'playing') { button.textContent = 'Ⅱ'; button.title = 'Pause ' + label + ' preview'; button.setAttribute && button.setAttribute('aria-label', 'Pause ' + label + ' preview'); }
    else if (state === 'loading') { button.textContent = '…'; button.title = 'Loading ' + label + ' preview'; button.setAttribute && button.setAttribute('aria-label', 'Loading ' + label + ' preview'); }
    else { button.textContent = '▶'; button.title = 'Play ' + label + ' preview'; button.setAttribute && button.setAttribute('aria-label', 'Play ' + label + ' preview'); }
  }
  function stopPreview(resetOffset = true) {
    const old = previewAudio;
    previewAudio = { ...old, source: null, playing: false, button: null, buffer: resetOffset ? null : old.buffer, offset: resetOffset ? 0 : old.offset, request: old.request + 1 };
    if (old.source) { old.source.onended = null; try { old.source.stop(); } catch (_) {} }
    setPreviewButton(old.button, 'stopped');
  }
  function pausePreview() {
    const p = previewAudio;
    if (!p.playing || !p.source || !p.context) return;
    p.offset = Math.min(p.buffer.duration, p.offset + Math.max(0, p.context.currentTime - p.startedAt));
    const node = p.source; p.source = null; p.playing = false; node.onended = null;
    try { node.stop(); } catch (_) {}
    setPreviewButton(p.button, 'stopped');
  }
  function cachePreview(key, buffer) {
    const size = buffer.length * buffer.numberOfChannels * 4;
    if (size > previewCacheLimit) return buffer;
    if (previewCache.has(key)) { previewCacheBytes -= previewCache.get(key).size; previewCache.delete(key); }
    previewCache.set(key, { buffer, size }); previewCacheBytes += size;
    while (previewCacheBytes > previewCacheLimit && previewCache.size > 1) {
      const first = previewCache.keys().next().value, old = previewCache.get(first);
      previewCache.delete(first); previewCacheBytes -= old.size;
    }
    return buffer;
  }
  async function audioBufferFor(wad, bankOff, context, options = {}) {
    const key = String(wad) + '|' + Number(bankOff);
    const cached = previewCache.get(key);
    if (cached) { previewCache.delete(key); previewCache.set(key, cached); return cached.buffer; }
    if (typeof getAudioPca !== 'function') throw new Error('Audio preview needs the matching .avl archive loaded');
    const g = getWad(wad);
    if (!g || !g.A || !g.B) throw new Error('The source level for this sound is not loaded');
    const info = EC.bankInfo(g.A, bankOff), riff = EC.riffChunks(g.A, bankOff), bank = EC.parseBank(g.A, bankOff);
    if (!info || !riff || !bank || !['WAVE', 'WAVS'].includes(info.kind)) throw new Error('This is not a supported WAVE/WAVS sound bank');
    const fmt = riff.chunks['fmt '] && riff.chunks['fmt '][0];
    if (!fmt || fmt.n < 20) throw new Error('The sound bank has no complete Xbox ADPCM format record');
    const d = new DataView(g.A.buffer, g.A.byteOffset, g.A.byteLength);
    const formatTag = d.getUint16(fmt.at, true), channels = d.getUint16(fmt.at + 2, true), sampleRate = d.getUint32(fmt.at + 4, true);
    const blockAlign = d.getUint16(fmt.at + 12, true), bits = d.getUint16(fmt.at + 14, true), samplesPerBlock = d.getUint16(fmt.at + 18, true);
    const fact = riff.chunks.fact && riff.chunks.fact[0], samples = fact && fact.n >= 4 ? d.getUint32(fact.at, true) : bank.samples;
    if (formatTag !== 0x0069 || (channels !== 1 && channels !== 2) || bits !== 4 || blockAlign !== 36 * channels || samplesPerBlock !== 64 || !sampleRate || !samples) {
      throw new Error('Unsupported sound format (expected Xbox IMA ADPCM)');
    }
    const isMusic = !!options.music, maxSeconds = isMusic ? 300 : 180, maxBytes = isMusic ? 96 * 1024 * 1024 : 64 * 1024 * 1024;
    if (samples > sampleRate * maxSeconds) throw new Error('Sound is longer than the ' + (isMusic ? '5-minute music' : '3-minute sound') + ' preview limit');
    if (samples * channels * 4 > maxBytes) throw new Error('Decoded audio exceeds the ' + Math.round(maxBytes / (1024 * 1024)) + ' MiB temporary preview-memory limit');
    const source = await getAudioPca(wad);
    if (!source || !(source.pca instanceof Uint8Array) || !Number.isInteger(source.h78)) throw new Error('The matching .PCA audio data could not be read');
    const streamAt = (info.kind === 'WAVE' ? 0 : Math.ceil(source.h78 / 0x800) * 0x800) + info.off;
    if (info.len <= 0 || streamAt < 0 || streamAt + info.len > source.pca.length) throw new Error('The sound stream is outside its .PCA file');
    const audio = context.createBuffer(channels, samples, sampleRate);
    const destinations = Array.from({ length: channels }, (_, ch) => audio.getChannelData(ch));
    decodeXboxAdpcm(source.pca.subarray(streamAt, streamAt + info.len), channels, samples, destinations);
    return cachePreview(key, audio);
  }
  function base64ToBytes(text) {
    if (typeof text !== 'string' || !text) throw new Error('custom sound has no ADPCM payload');
    const binary = atob(text), bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  function bytesToBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x6000) binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + 0x6000)));
    return btoa(binary);
  }
  function randomHex(n = 16) {
    const bytes = new Uint8Array(n);
    if (!globalThis.crypto || typeof globalThis.crypto.getRandomValues !== 'function') throw new Error('secure random IDs are unavailable in this browser');
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, x => x.toString(16).padStart(2, '0')).join('');
  }
  async function customAudioBufferFor(id, context, options = {}) {
    const key = 'custom|' + id, cached = previewCache.get(key);
    if (cached) { previewCache.delete(key); previewCache.set(key, cached); return cached.buffer; }
    const asset = (getProject().audioAssets || {})[id];
    if (!asset) throw new Error('custom sound asset is missing from the project');
    const data = base64ToBytes(asset.adpcm);
    const isMusic = !!options.music || !!asset.isMusic, maxSeconds = isMusic ? 300 : 180, maxBytes = isMusic ? 96 * 1024 * 1024 : 64 * 1024 * 1024;
    if (+asset.samples > +asset.sampleRate * maxSeconds) throw new Error('Custom audio exceeds the ' + (isMusic ? '5-minute music' : '3-minute sound') + ' preview limit');
    if (+asset.samples * +asset.channels * 4 > maxBytes) throw new Error('Decoded audio exceeds the ' + Math.round(maxBytes / (1024 * 1024)) + ' MiB temporary preview-memory limit');
    const audio = context.createBuffer(+asset.channels, +asset.samples, +asset.sampleRate);
    const destinations = Array.from({ length: +asset.channels }, (_, ch) => audio.getChannelData(ch));
    decodeXboxAdpcm(data, +asset.channels, +asset.samples, destinations);
    return cachePreview(key, audio);
  }
  // Imported audio is project content, not a browser cache. Keep only assets
  // still referenced by an entity edit or the copy buffer; replaced/unused
  // imports are pruned so repeated experiments do not grow project memory.
  function pruneUnusedAudioAssets() {
    const project = getProject(), assets = project && project.audioAssets;
    if (!assets) return;
    const used = new Set();
    const inspectEdits = edits => {
      for (const value of Object.values(edits || {})) {
        if (value && typeof value === 'object' && value.customId) used.add(String(value.customId));
      }
    };
    for (const P of Object.values(project.wads || {})) {
      for (const edit of Object.values(P.mods || {})) { inspectEdits(edit && edit.sounds); inspectEdits(edit && edit.classClone && edit.classClone.soundOverrides); }
      for (const add of P.adds || []) inspectEdits(add && add.sounds);
      for (const id of Object.values(P.music || {})) if (id) used.add(String(id));
      for (const id of Object.values(P.sounds || {})) if (id) used.add(String(id));
    }
    for (const script of Object.values(project.scripts || {})) inspectEdits(script && script.sounds);
    inspectEdits(clip && clip.sounds);
    if (clip && clip.group && Array.isArray(clip.items)) for (const item of clip.items) inspectEdits(item && item.sounds);
    for (const id of Object.keys(assets)) if (!used.has(id)) {
      delete assets[id];
      const key = 'custom|' + id, cached = previewCache.get(key);
      if (cached) { previewCache.delete(key); previewCacheBytes = Math.max(0, previewCacheBytes - cached.size); }
    }
  }
  function releasePreviewResources() {
    const context = previewAudio.context;
    stopPreview();
    previewCache.clear(); previewCacheBytes = 0;
    previewAudio = { context: null, source: null, button: null, buffer: null, offset: 0, startedAt: 0, playing: false, request: previewAudio.request + 1 };
    if (context && typeof context.close === 'function') {
      try { const closing = context.close(); if (closing && typeof closing.catch === 'function') closing.catch(() => {}); } catch (_) {}
    }
  }

  async function importCustomAudio(file, kind, options = {}) {
    if (!file || typeof file.arrayBuffer !== 'function') throw new Error('choose an audio file');
    if (Number.isFinite(file.size) && file.size > 64 * 1024 * 1024) throw new Error('source audio file is larger than the 64 MiB import limit');
    const Audio = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Audio) throw new Error('audio decoding is not supported by this browser');
    let context = previewAudio.context;
    if (!context) { context = new Audio(); previewAudio.context = context; }
    const input = await file.arrayBuffer();
    const decoded = await context.decodeAudioData(input.slice(0));
    const channels = decoded.numberOfChannels;
    if (channels !== 1 && channels !== 2) throw new Error('custom sounds must be mono or stereo (1 or 2 channels)');
    const sampleRate = Math.round(decoded.sampleRate), samples = decoded.length;
    if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 48000) throw new Error('audio sample rate must be between 8,000 and 48,000 Hz');
    const isMusic = !!options.music, maxSeconds = isMusic ? 300 : 180, maxBytes = isMusic ? 16 * 1024 * 1024 : 12 * 1024 * 1024;
    if (!Number.isInteger(samples) || samples < 1 || samples > sampleRate * maxSeconds) throw new Error('audio must be no longer than ' + (isMusic ? '5 minutes' : '3 minutes'));
    if (samples * channels * 4 > 96 * 1024 * 1024) throw new Error('decoded audio exceeds the 96 MiB temporary import-memory limit');
    const pcm = Array.from({ length: channels }, (_, ch) => new Float32Array(decoded.getChannelData(ch)));
    const adpcm = encodeXboxAdpcm(pcm);
    if (adpcm.length > maxBytes) throw new Error('encoded ' + (isMusic ? 'music' : 'sound') + ' is larger than the ' + Math.round(maxBytes / (1024 * 1024)) + ' MiB per-file limit');
    const id = randomHex(12), stem = String(file.name || 'imported').replace(/\.[^.]*$/, '').normalize('NFKD').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 22) || 'imported';
    return {
      id, name: String(file.name || 'imported audio').slice(0, 120),
      bankName: 'custom_' + stem + '_' + id.slice(0, 6) + '.wav',
      guid: randomHex(16), kind: kind === 'WAVS' ? 'WAVS' : 'WAVE',
      sampleRate, channels, samples, isMusic, adpcm: bytesToBase64(adpcm), bytes: adpcm.length
    };
  }
  async function togglePreview(button) {
    const customId = button && button.dataset && button.dataset.soundCustomId;
    const bankOff = Number(button && button.dataset && button.dataset.soundBankOff);
    const wad = button && button.dataset && button.dataset.soundWad;
    const isMusic = !!(button && button.dataset && button.dataset.soundMusic === '1');
    if (!button || (!customId && (!Number.isInteger(bankOff) || bankOff <= 0 || !wad))) return;
    if (previewAudio.button === button && previewAudio.playing) { pausePreview(); return; }
    if (previewAudio.button === button && previewAudio.buffer && !previewAudio.playing) {
      if (previewAudio.offset >= previewAudio.buffer.duration) previewAudio.offset = 0;
      try { await startPreview(button, previewAudio.buffer, previewAudio.offset); }
      catch (error) {
        stopPreview();
        if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'audio preview unavailable: ' + (error && error.message || error);
      }
      return;
    }
    stopPreview();
    const Audio = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Audio) { if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'audio preview is not supported by this browser'; return; }
    let context = previewAudio.context;
    if (!context) { context = new Audio(); previewAudio.context = context; }
    const request = previewAudio.request + 1;
    previewAudio = { ...previewAudio, context, button, buffer: null, offset: 0, playing: false, request };
    setPreviewButton(button, 'loading');
    try {
      if (context.state === 'suspended' && typeof context.resume === 'function') await context.resume();
      const buffer = customId ? await customAudioBufferFor(customId, context, { music: isMusic }) : await audioBufferFor(wad, bankOff, context, { music: isMusic });
      if (previewAudio.request !== request || previewAudio.button !== button) return;
      previewAudio.buffer = buffer;
      await startPreview(button, buffer, 0);
    } catch (error) {
      if (previewAudio.request === request) {
        stopPreview();
        if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'audio preview unavailable: ' + (error && error.message || error);
      }
    }
  }
  async function startPreview(button, buffer, offset) {
    const p = previewAudio, context = p.context;
    if (!context || p.button !== button) return;
    if (context.state === 'suspended' && typeof context.resume === 'function') await context.resume();
    const node = context.createBufferSource(); node.buffer = buffer; node.connect(context.destination);
    const request = p.request;
    node.onended = () => {
      if (previewAudio.request === request && previewAudio.source === node) {
        const b = previewAudio.button;
        previewAudio = { ...previewAudio, source: null, playing: false, buffer: null, offset: 0, button: null };
        setPreviewButton(b, 'stopped');
      }
    };
    previewAudio.source = node; previewAudio.buffer = buffer; previewAudio.offset = offset;
    previewAudio.startedAt = context.currentTime; previewAudio.playing = true;
    setPreviewButton(button, 'playing');
    node.start(0, offset);
  }
  const LANG = ['English', 'French', 'German', 'Spanish', 'Italian'];
  const LANG_CODE = { eng: 'English', fre: 'French', fra: 'French', ger: 'German', deu: 'German', spa: 'Spanish', ita: 'Italian' };
  const BELTS = ['Yellow', 'Green', 'Blue', 'Red', 'Black'];
  const MISSION_TYPES = { 1: 'Beat the clock', 2: 'Beat the highscore', 3: 'Hunt the enemies', 4: 'Find the red coinage', 7: 'Disabled' };
  const MISSION_GOAL_HINT = { 1: 'time to beat · seconds', 2: 'score to beat', 3: 'enemies to defeat', 4: 'red coins to find', 7: 'disabled-slot placeholder · unused' };

  const musicCueKey = value => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  function dataContext(w) {
    const g = getWad(w);
    if (!g || !g.A || !g.B) return null;
    let c = dataCtxCache.get(g);
    if (c) return c;
    try {
      const S = EC.SrcCtx(g.A, g.B), sounds = [], musicBanks = [];
      for (const [off, type] of S.res) if (type === 0x115 && S.w.rel.has(off)) {
        const bankOff = S.U(off), bank = EC.parseBank(g.A, bankOff), info = EC.bankInfo(g.A, bankOff);
        if (S.res.get(bankOff) !== 0x113 || !bank || !info) continue;
        const item = { off, bankOff, name: bank.name || ('bank @0x' + bankOff.toString(16)), kind: info.kind };
        if (info.kind === 'WAVE' || info.kind === 'WAVS') sounds.push(item);
        else if (info.kind === 'AMPC') {
          try {
            const catalog = EC.ampcTracks(S, bankOff);
            item.catalog = catalog;
            item.tracksByCue = new Map(catalog.tracks.filter(t => t.bankOff != null).map(t => [musicCueKey(t.cueName), t]));
          } catch (error) { item.musicError = String(error && error.message || error); item.tracksByCue = new Map(); }
          musicBanks.push(item);
        }
      }
      sounds.sort((a, b) => a.name.localeCompare(b.name));
      musicBanks.sort((a, b) => a.name.localeCompare(b.name));
      c = { S, sounds, musicBanks }; dataCtxCache.set(g, c); return c;
    } catch (_) { return null; }
  }
  function readText(S, off) {
    if (!Number.isInteger(off) || off < 1 || off >= S.A.length) return null;
    let end = off; while (end < S.A.length && end - off <= 4096 && S.A[end] !== 0) end++;
    if (end >= S.A.length || end - off > 4096) return null;
    try { return new TextDecoder('utf-8').decode(S.A.subarray(off, end)); }
    catch (_) { return String.fromCharCode(...S.A.subarray(off, end)); }
  }
  function languageFor(name, index) {
    const m = /_([a-z]{3})_/i.exec(name || '');
    return m && LANG_CODE[m[1].toLowerCase()] || LANG[index] || ('Language ' + (index + 1));
  }
  function localisedTable(ctx, baseOff, options = {}) {
    const S = ctx && ctx.S, U = S && S.U, allowEmptyText = !!options.allowEmptyText;
    if (!S || !Number.isInteger(baseOff) || baseOff < 0 || baseOff + 5 * 8 > S.A.length) return null;
    const entries = [];
    for (let i = 0; i < 5; i++) {
      const textSlot = baseOff + i * 8, textLinked = S.w.rel.has(textSlot), textOff = U(textSlot);
      let text = null;
      if (textLinked) text = readText(S, textOff);
      else if (allowEmptyText && textOff === 0) text = '';
      if (text === null || (!allowEmptyText && !text.trim())) return null;
      const audioField = textSlot + 4, audioHandle = U(audioField);
      let audioOff = null, audioBankOff = null, audioName = null, audioKind = null;
      if (audioHandle) {
        if (!S.w.rel.has(audioField) || !S.w.rel.has(audioHandle) || S.res.get(audioHandle) !== 0x115) return null;
        audioBankOff = U(audioHandle);
        if (S.res.get(audioBankOff) !== 0x113) return null;
        const b = EC.parseBank(S.A, audioBankOff), bi = EC.bankInfo(S.A, audioBankOff);
        if (!b || !bi || !['WAVE', 'WAVS'].includes(bi.kind)) return null;
        audioOff = audioHandle; audioName = b.name; audioKind = bi.kind;
      }
      entries.push({ index: i, lang: languageFor(audioName, i), textSlot, textOff, text, allowEmptyPointer: !textLinked && textOff === 0, audioSlot: audioHandle ? audioField : null, audioOff, audioBankOff, audioName, audioKind });
    }
    return entries.length === 5 ? entries : null;
  }
  function missionRegisterValue(R, k) {
    const H = R && (R.add || R.m), regs = H && H.regs || {}, params = R && R.e && R.e.params || [];
    return regs[k] === undefined ? ((params[k] && params[k].v) >>> 0) : (regs[k] >>> 0);
  }
  function missionScoreState(R) {
    if (!R || !R.e || R.e.n !== 'Sensei_MissionSelect') return { active: false, conflict: false };
    const first = missionRegisterValue(R, 3) === 2, second = missionRegisterValue(R, 6) === 2;
    const firstValue = missionRegisterValue(R, 4), secondValue = missionRegisterValue(R, 7);
    return { active: first || second, first, second, conflict: first && second && firstValue !== secondValue,
      goalReg: first && !second ? 4 : second && !first ? 7 : (first && second && firstValue === secondValue ? 4 : null),
      value: first && !second ? firstValue : second && !first ? secondValue : (first && second && firstValue === secondValue ? firstValue : null) };
  }
  function formatMissionScore(value, languageIndex) {
    const n = Math.max(0, Math.floor(Number(value) || 0));
    const separator = languageIndex === 0 ? ',' : (languageIndex === 3 || languageIndex === 4 ? '.' : ' ');
    const formatted = String(n).replace(/\B(?=(\d{3})+(?!\d))/g, separator);
    return (languageIndex === 2 ? '' : ' ') + formatted;
  }
  function syncMissionScoreText(R) {
    const state = missionScoreState(R);
    if (!state.active || state.conflict || state.goalReg == null) return state;
    const source = R.add ? R.add.from : { w: R.w, i: R.e.i };
    const ctx = source && dataContext(source.w), sourceInst = ctx && ctx.S.w.instances[source.i];
    if (!ctx || !sourceInst) return state;
    const regSlot = sourceInst.init + 4 * 9;
    if (!ctx.S.w.rel.has(regSlot)) return state;
    const tableOff = ctx.S.U(regSlot), S = ctx.S;
    if (!Number.isInteger(tableOff) || tableOff < 1 || tableOff + 40 > S.A.length) return state;
    // The mission score label is a five-language table of 8-byte text/audio
    // records. Only text pointers are replaced; any existing audio links stay intact.
    const desired = [];
    for (let i = 0; i < 5; i++) {
      const slot = tableOff + i * 8, textPointer = S.U(slot);
      if ((!S.w.rel.has(slot) && textPointer !== 0) || (S.w.rel.has(slot) && readText(S, textPointer) === null)) return state;
      desired.push({ slot, value: formatMissionScore(state.value, i), current: S.w.rel.has(slot) ? readText(S, textPointer) : '' });
    }
    const changes = desired.filter(item => item.current !== item.value);
    if (!changes.length) return state;
    const H = R.add || R.m; H.texts = H.texts || {};
    for (const item of changes) {
      H.texts[item.slot] = { owner: tableOff, slot: item.slot, ownerKind: 'data', allowEmptyPointer: true, value: item.value };
    }
    summary();
    return state;
  }
  function floatFromBits(v) { const b = new ArrayBuffer(4), d = new DataView(b); d.setUint32(0, v >>> 0, true); return d.getFloat32(0, true); }
  function floatToBits(v) { const b = new ArrayBuffer(4), d = new DataView(b); d.setFloat32(0, +v, true); return d.getUint32(0, true); }
  // Script angles are fixed-point turns: 4096 units = 360 degrees.
  function angleFromBits(v) { const n = (((v >>> 0) + 2048) % 4096 + 4096) % 4096 - 2048; return n * 360 / 4096; }
  function angleToBits(v) { return Math.round((+v || 0) * 4096 / 360) >>> 0; }
  function customAngleToBits(v) { const deg = (((Number(v) || 0) % 360) + 360) % 360; return Math.round(deg * 4096 / 360) & 4095; }
  function musicCuesFor(wad) {
    const m = /^(\d+)-\d+\.LCS$/i.exec(String(wad || ''));
    if (!m) return null;
    const bankWad = m[1] + '-99.LCS', ctx = dataContext(bankWad);
    if (!ctx) return null;
    try {
      const S = ctx.S, cues = [];
      for (const inst of S.w.instances) {
        const cls = S.w.classes[inst.cls];
        if (!cls || cls.name !== 'MusicPlayerBank') continue;
        const handleOff = S.w.rel.has(inst.init) ? S.U(inst.init) : 0;
        const musicBank = ctx.musicBanks.find(x => x.off === handleOff);
        // MusicStart value N selects MusicPlayerBank register R(N+1).
        for (let k = 1; k < 11; k++) {
          const slot = inst.init + 4 * k;
          if (!S.w.rel.has(slot)) continue;
          const name = S.str(S.U(slot));
          if (!name) continue;
          const track = musicBank && musicBank.tracksByCue && musicBank.tracksByCue.get(musicCueKey(name));
          const musicEdits = getProject().wads[bankWad] && getProject().wads[bankWad].music || {};
          const customId = track && track.bankOff != null ? musicEdits[String(track.bankOff)] || null : null;
          cues.push({ value: k, name, register: k + 1, bankOff: track ? track.bankOff : null, kind: track ? track.kind : null, customId, replaceable: !!(track && track.replaceable), related: track ? track.related : [] });
        }
        if (cues.length) return { wad: bankWad, cues, musicBank };
      }
      return { wad: bankWad, cues: [] };
    } catch (_) { return null; }
  }

  const ent = q => {
    if (q && q.customModel) return q;
    const lv = Viewer.D.find(l => l.id === q.L);
    return lv && lv.ents.find(e => e.i === q.i);
  };
  function customModelRecord(q) {
    if (!q || !q.customModel) return null;
    const records = getProject().customModels && getProject().customModels[q.customModelWad || wadOf(q.L)];
    return records && Array.isArray(records.instances) ? records.instances.find(x => x && x.id === q.customModelId) || null : null;
  }

  // Editable records cover native LCS entities plus project-backed custom-model
  // placements surfaced by the Models panel as virtual selectable entities.
  function rec(q) {
    const e = ent(q), w = wadOf(q.L);
    if (!e || !w) return null;
    if (e.customModel) { const custom = customModelRecord(e); return custom ? { e, w, custom } : null; }
    const P = WS(w);
    if (e.added) return { e, w, add: P.adds[e.added - 1] };
    const m = P.mods[e.i] || (P.mods[e.i] = { d: [0, 0, 0], dy: 0, dp: 0, dr: 0, regs: {}, texts: {}, sounds: {} });
    return { e, w, m, classClone: m.classClone || null, classAlias: m.classAlias || null };
  }

  function redo(R, deferRender = false) {
    const PRJ = getProject();
    if (R.custom) {
      const p = R.custom.position || [0, 0, 0], rot = R.custom.rotation || [0, 0, 0];
      R.e.p = p.slice(0, 3); R.e.r = customAngleToBits(180 + (Number(rot[1]) || 0)); R.e.customScale = (R.custom.scale || [1, 1, 1])[0] || 1;
      const half = (180 + (Number(rot[1]) || 0)) * Math.PI / 360;
      R.e.q = [0, Math.sin(half), 0, Math.cos(half)];
      if (!deferRender) { Viewer.buildEnts(); Viewer.need = true; update(); }
      return;
    }
    if (R.add) {
      const s = srcEnt(R.add), B = base(s);
      put(R.e, {
        d: R.add.p.map((v, j) => v - B.p[j]),
        dy: R.add.dy || 0, dp: R.add.dp || 0, dr: R.add.dr || 0,
        regs: R.add.regs, trigger: R.add.trigger, path: R.add.path, pathMap: R.add.pathMap
      });
    } else {
      put(R.e, R.m);
      if (!unzero(R.m)) delete PRJ.wads[R.w].mods[R.e.i];
    }
    const q = Viewer.all.find(o => o.L === Viewer.sel.L && o.i === R.e.i);
    Object.assign(q, {
      p: R.e.p, b: R.e.b, poly: R.e.poly, path: R.e.path, shape: R.e.shape, pathbox: R.e.pathbox, xzOnly: R.e.xzOnly,
      r: R.e.r, q: R.e.q, params: R.e.params
    });
    if (!deferRender) {
      Viewer.buildEnts();
      Viewer.need = true;
      update();
    }
  }

  function setPos(R, p, deferRender = false) {
    if (!R) return;
    if (R.custom) R.custom.position = p.map(r3);
    else if (R.add) R.add.p = p.map(r3);
    else R.m.d = p.map((v, k) => r3(v - base(R.e).p[k]));
    redo(R, deferRender);
  }
  function setPositionsBatch(items, positionFor) {
    const list = (items || []).map(item => rec(item)).filter(Boolean);
    if (!list.length) return 0;
    for (const R of list) {
      const next = typeof positionFor === 'function' ? positionFor(R.e, R) : positionFor;
      if (!Array.isArray(next) || next.length < 3 || !next.slice(0, 3).every(Number.isFinite)) continue;
      setPos(R, next, true);
    }
    Viewer.buildEnts(); Viewer.need = true; update();
    return list.length;
  }
  function setYaw(R, deg) {
    if (R.custom) { const yaw = ((Number(deg) || 0) % 360 + 360) % 360; R.custom.rotation = [0, r3(yaw), 0]; }
    else { const dy = r3((deg / 360 * 4096) - (R.add ? base(srcEnt(R.add)).r : base(R.e).r)); if (R.add) R.add.dy = dy; else R.m.dy = dy; }
    redo(R);
  }
  function setCustomScale(R, value) {
    const scale = Number(value); if (!Number.isFinite(scale) || scale <= 0) throw 'scale must be a positive finite number';
    if (!R.custom) return;
    R.custom.scale = [scale, scale, scale]; redo(R);
  }
  function setTilt(R, key, deg) {
    const v = r3(deg / 360 * 4096);
    if (R.add) R.add[key] = v;
    else R.m[key] = v;
    redo(R);
  }
  function setReg(R, k, v) {
    const H = R.add || R.m; H.regs = H.regs || {}; H.regs[k] = v >>> 0;
    if (R.e.n === 'Sensei_MissionSelect' && [3, 4, 6, 7].includes(+k)) syncMissionScoreText(R);
    redo(R);
  }
  function setText(R, owner, slot, value, ownerKind = 'data', allowEmptyPointer = false) {
    const H = R.add || R.m; H.texts = H.texts || {}; H.texts[slot] = { owner, slot, ownerKind, allowEmptyPointer: !!allowEmptyPointer, value: String(value) };
    summary();
  }
  function resetText(R, slot) { const H = R.add || R.m; if (H.texts) delete H.texts[slot]; redo(R); }
  function setSound(R, owner, slot, off, ownerKind = 'data') {
    const H = R.add || R.m; H.sounds = H.sounds || {}; H.sounds[slot] = { owner, slot, off: +off, ownerKind };
    pruneUnusedAudioAssets(); summary();
  }
  function setCustomSound(R, owner, slot, customId, ownerKind = 'data') {
    const H = R.add || R.m; H.sounds = H.sounds || {}; H.sounds[slot] = { owner, slot, customId: String(customId), ownerKind };
    pruneUnusedAudioAssets(); summary();
  }
  function resetSound(R, slot) { const H = R.add || R.m; if (H.sounds) delete H.sounds[slot]; pruneUnusedAudioAssets(); redo(R); }
  function setTrigger(R, trigger) {
    const H = R.add || R.m;
    if (trigger) H.trigger = { ty: trigger.ty, box: trigger.box.slice(), poly: trigger.poly ? trigger.poly.slice() : null };
    else delete H.trigger;
    redo(R);
  }
  function setPath(R, path, pathMap = null) {
    const H = R.add || R.m;
    if (path) {
      H.path = path.map(node => node.map((v, k) => r3(v - R.e.p[k])));
      if (Array.isArray(pathMap)) H.pathMap = pathMap.slice();
      else delete H.pathMap;
    } else { delete H.path; delete H.pathMap; }
    redo(R);
  }
  const triggerEditor = installTriggerEditor({
    Viewer, setOverlayRender: setTriggerOverlayRender,
    commit: (q, trigger) => { const R = rec(q); if (R) setTrigger(R, trigger); }
  });
  const pathEditor = installPathEditor({
    Viewer, setOverlayRender: setPathOverlayRender,
    commit: (q, path, pathMap) => { const R = rec(q); if (R) setPath(R, path, pathMap); }
  });

  function currentYawForStep(R, pendingInputYaw = null) {
    if (Number.isFinite(pendingInputYaw)) return pendingInputYaw;
    // Custom placements store editor yaw directly in degrees. Native STRAT
    // entities store their heading in 4096 units per turn.
    return R.custom
      ? (Number((R.custom.rotation || [0, 0, 0])[1]) || 0)
      : ((Number(R.e.r) || 0) / 4096 * 360);
  }

  function rotateByStep(R, delta, pendingInputYaw = null) {
    if (!R) return;
    setYaw(R, currentYawForStep(R, pendingInputYaw) + delta);
  }

  function bindRotateStep(button, R, delta) {
    // Keep the yaw input focused until click is dispatched. Its blur/change
    // handler redraws the inspector and used to detach the button before the
    // click could run when the user had just typed 15 or -15 degrees.
    button.onmousedown = event => {
      if (event && event.button !== undefined && event.button !== 0) return;
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
    };
    button.onclick = () => {
      const yawInput = Viewer.$('ed_w');
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      let pendingYaw = null;
      if (active && active === yawInput) {
        const value = String(active.value ?? '').trim();
        const parsed = Number(value);
        if (value !== '' && Number.isFinite(parsed)) pendingYaw = parsed;
      } else if (active && active !== button && typeof active.onchange === 'function') {
        // Preserve a pending position/scale/tilt edit before update() redraws
        // the inspector in response to the rotation step.
        active.onchange.call(active);
      }
      // Resolve the current record after committing another focused field;
      // that commit may itself have rebuilt the inspector and selection row.
      rotateByStep(rec(Viewer.sel) || R, delta, pendingYaw);
    };
  }

  const nudge = (dx, dy, dz) => {
    const targets = Array.isArray(Viewer.selected) && Viewer.selected.length ? Viewer.selected : (Viewer.sel ? [Viewer.sel] : []);
    if (!targets.length) return;
    setPositionsBatch(targets, e => [e.p[0] + dx, e.p[1] + dy, e.p[2] + dz]);
  };

  // Group rotation is an additive yaw offset per object. It deliberately does
  // not orbit object positions around a group pivot: every member turns by the
  // same amount while its current position and spacing stay unchanged.
  function rotateSelectionByAxis(items, deltaDegrees, axis = 'yaw') {
    const targets = (items || Viewer.selected || []).slice();
    const delta = Number(deltaDegrees), key = ({ yaw: 'dy', pitch: 'dp', roll: 'dr' })[axis];
    if (!key) throw new Error('unsupported group rotation axis');
    if (targets.length < 2 || !Number.isFinite(delta) || Math.abs(delta) < 1e-9) return 0;
    const records = targets.map(item => rec(item));
    if (records.some(record => !record)) throw new Error('one of the selected objects is no longer editable');
    if (axis !== 'yaw' && records.some(record => record.custom)) throw new Error('custom model placements support group yaw only');
    for (const R of records) {
      if (R.custom) {
        const rotation = (R.custom.rotation || [0, 0, 0]).slice();
        rotation[1] = r3((((Number(rotation[1]) || 0) + delta) % 360 + 360) % 360);
        R.custom.rotation = rotation;
      } else {
        const H = R.add || R.m;
        H[key] = r3((Number(H[key]) || 0) + delta * 4096 / 360);
      }
      redo(R, true);
    }
    Viewer.buildEnts(); Viewer.need = true; update();
    return records.length;
  }

  function groupRegisterInfo(items) {
    const targets = (items || []).slice();
    if (targets.length < 2) return null;
    const records = targets.map(item => rec(item));
    if (records.some(record => !record || record.custom)) return null;
    if (new Set(records.map(record => String(record.e.L))).size !== 1 || new Set(records.map(record => String(record.w))).size !== 1) return null;
    const type = String(records[0].e.n || '');
    const sourceWad = record => String(record.add ? record.add.from && record.add.from.w : record.w);
    const expectedSourceWad = sourceWad(records[0]);
    const paramCount = (records[0].e.params || []).length;
    if (!type || records.some(record => String(record.e.n || '') !== type || sourceWad(record) !== expectedSourceWad || (record.e.params || []).length !== paramCount)) return null;
    const rows = [];
    for (let k = 0; k < paramCount; k++) {
      const values = [];
      let label = '', registerKind = null;
      let safe = true;
      for (const R of records) {
        const p = (R.e.params || [])[k];
        const H = R.add || R.m;
        if (!p || p.s != null && String(p.s) !== '' || (H.linkRegs || []).some(index => +index === k) || (H.lk || []).some(link => +link[0] === k)) { safe = false; break; }
        const SI = Viewer.scr(R.e);
        if (SI && Array.isArray(SI.l) && SI.l.some(link => +link[0] === k)) { safe = false; break; }
        const role = SI && SI.c && SI.c.roles && SI.c.roles[k] || {}, kind = role.ty || 'raw';
        if (registerKind == null) registerKind = kind; else if (registerKind !== kind) { safe = false; break; }
        // Do not expose pointer-backed data, text, sound, or resource handles as
        // bulk numeric fields. This panel edits only scalar instance registers.
        const source = R.add ? R.add.from : { w: R.w, i: R.e.i };
        const ctx = source && dataContext(source.w), sourceInst = ctx && ctx.S && ctx.S.w && ctx.S.w.instances[source.i];
        if (ctx && sourceInst && ctx.S.w.rel.has(sourceInst.init + 4 * k)) { safe = false; break; }
        const value = Object.prototype.hasOwnProperty.call(H.regs || {}, k) ? Number(H.regs[k]) : Number(p.v);
        if (!Number.isFinite(value)) { safe = false; break; }
        values.push(value >>> 0);
        if (!label) {
          label = role && role.note ? String(role.note) : '';
        }
      }
      if (!safe || values.length !== records.length) continue;
      rows.push({ index: k, label, kind: registerKind || 'raw', value: values.every(value => value === values[0]) ? values[0] : null, mixed: !values.every(value => value === values[0]) });
    }
    return { type, rows, count: records.length };
  }

  function applyGroupRegister(items, index, value) {
    const info = groupRegisterInfo(items);
    const k = Number(index), raw = Number(value);
    if (String(value ?? '').trim() === '' || !Number.isInteger(k)) throw new Error('enter a register index and value');
    if (!info || !info.rows.some(row => row.index === k)) throw new Error('register is not a shared scalar register for this selection');
    if (!Number.isInteger(raw) || raw < 0 || raw > 0xffffffff) throw new Error('register value must be an unsigned 32-bit integer');
    const records = items.map(item => rec(item));
    for (const R of records) {
      const H = R.add || R.m;
      H.regs = H.regs || {};
      H.regs[k] = raw >>> 0;
      if (R.e.n === 'Sensei_MissionSelect' && [3, 4, 6, 7].includes(k)) syncMissionScoreText(R);
      redo(R, true);
    }
    Viewer.buildEnts(); Viewer.need = true; update(); summary();
    if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'set register r' + k + ' to ' + (raw >>> 0) + ' on ' + records.length + ' ' + info.type + ' object(s)';
    return records.length;
  }

  function deleteGroupSelection(items) {
    const targets = (items || Viewer.selected || []).slice();
    if (targets.length < 2) return false;
    const records = targets.map(item => rec(item));
    if (records.some(record => !record)) throw new Error('one of the selected objects is no longer editable');
    const levelIds = new Set(targets.map(item => String(item.L)));
    if (levelIds.size !== 1) throw new Error('group deletion is restricted to one level');
    const wad = records[0].w, P = WS(wad), adds = P.adds || [];
    if (records.some(record => record.w !== wad)) throw new Error('group deletion cannot span archive targets');
    const selectedBase = new Set(records.filter(R => !R.custom && !R.add).map(R => +R.e.i));
    const selectedAddIds = new Set(records.filter(R => R.add && R.add.id != null).map(R => String(R.add.id)));
    const selectedAddIndexes = new Set(records.filter(R => R.add).map(R => adds.indexOf(R.add)).filter(index => index >= 0));
    const selectedCustomIds = new Set(records.filter(R => R.custom).map(R => String(R.custom.id)));
    const selectedOwners = new Set(records.map(R => R.custom ? 'custom|' + R.w + '|' + R.custom.id : R.add ? 'added|' + R.w + '|' + (R.add.id == null ? adds.indexOf(R.add) : R.add.id) : 'native|' + R.w + '|' + R.e.i));
    const external = [];

    // Preserve the normal native-instance safety check, but allow links whose
    // source is also in this deletion set because those objects disappear as a
    // unit. Links from anything outside the set still block the whole action.
    if (selectedBase.size) {
      const g = getWad(wad), deleted = new Set(P.del || []);
      if (g && g.A && g.B && typeof EC.referrers === 'function') {
        for (const targetIndex of selectedBase) {
          const refs = EC.referrers(g.A, g.B, targetIndex) || [];
          for (const owner of refs) if (!deleted.has(owner) && !selectedBase.has(+owner)) external.push('#' + owner + ' → #' + targetIndex);
        }
      }
    }

    // Project-authored links are not all present in the original archive link
    // table, so include register overrides and stable IDs from copied objects.
    for (const [ownerIndex, edit] of Object.entries(P.mods || {})) {
      const ownerKey = 'native|' + wad + '|' + ownerIndex;
      if (selectedOwners.has(ownerKey) || (P.del || []).includes(+ownerIndex)) continue;
      for (const register of edit.linkRegs || []) if (selectedBase.has(Number((edit.regs || {})[register]))) external.push('#' + ownerIndex + ' r' + register);
      for (const [register, targetId] of edit.lk || []) if (selectedAddIds.has(String(targetId))) external.push('#' + ownerIndex + ' r' + register);
    }
    for (let index = 0; index < adds.length; index++) {
      const add = adds[index], ownerKey = 'added|' + wad + '|' + (add.id == null ? index : add.id);
      if (selectedOwners.has(ownerKey)) continue;
      for (const register of add.linkRegs || []) if (selectedBase.has(Number((add.regs || {})[register]))) external.push('added #' + (add.id ?? index + 1) + ' r' + register);
      for (const [register, targetId] of add.lk || []) if (selectedAddIds.has(String(targetId))) external.push('added #' + (add.id ?? index + 1) + ' r' + register);
    }
    if (external.length) throw new Error('cannot delete the group because unselected objects link to ' + [...new Set(external)].join(', ') + '. Remove or change those links first');

    for (const R of records) {
      if (R.custom) {
        const C = getProject().customModels && getProject().customModels[R.w];
        if (C && Array.isArray(C.instances)) C.instances = C.instances.filter(instance => !instance || String(instance.id) !== String(R.custom.id));
      } else if (R.add) {
        // Actual array removal happens below in descending index order.
      } else {
        P.del = P.del || [];
        if (!P.del.includes(+R.e.i)) P.del.push(+R.e.i);
        delete P.mods[R.e.i];
      }
    }
    for (const index of [...selectedAddIndexes].sort((a, b) => b - a)) if (index >= 0 && index < adds.length) adds.splice(index, 1);
    if (P.del) P.del.sort((a, b) => a - b);
    pruneUnusedAudioAssets();
    if (typeof Viewer.setSelection === 'function') Viewer.setSelection([]); else Viewer.sel = null;
    Viewer.inspect(null); Viewer.refresh(); update(); Viewer.need = true; summary();
    if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'deleted group of ' + targets.length + ' object(s) from ' + targets[0].L;
    return targets.length;
  }

  const SCRIPT_MODEL_NATIVES = {
    Strat_SetModel: 'model', Strat_SetModelEx: 'model',
    Strat_SetAttachModel: 'attachment', Strat_SetShadowModel: 'shadow'
  };
  const SCRIPT_SOUND_NATIVES = new Set(['Sound_Play', 'Sound_PlayVol', 'Sound_Stop', 'Sound_SetVolume']);
  const scriptHex = n => '0x' + (Number(n) >>> 0).toString(16);
  // Native RGB channels may be emitted as signed ri8 immediates. Interpret
  // their bit pattern as an unsigned colour channel for the picker.
  const scriptRgbByte = value => { const n = Number(value); return Number.isFinite(n) ? ((Math.trunc(n) % 256) + 256) % 256 : 0; };
  const scriptAttr = value => Viewer.esc(String(value ?? '')).replace(/"/g, '&quot;');
  function scriptSourceWad(R, SI) { return SI && SI.w || R.w || (Viewer.sel && wadOf(Viewer.sel.L)) || null; }
  function scriptModelsFor(w) {
    const g = getWad(w); if (!g || !g.A || !g.B) return [];
    let rows = scriptModelCache.get(g); if (rows) return rows;
    try {
      rows = (EC.parseModels(g.A, g.B).modelGroups || []).filter(x =>
        x && Number.isInteger(x.descriptor) && Array.isArray(x.parts) && x.parts.length &&
        !x.suppressed && ['model', 'attachment', 'shadow'].includes(x.kind));
    } catch (_) { rows = []; }
    scriptModelCache.set(g, rows); return rows;
  }
  function scriptLiteralInfo(source, type, value) {
    if (!source || source.relocated) return null;
    if (source.kind === 'rf8' && type === 'f') return { kind: 'float', value: Number(value) };
    if (source.kind === 'ri32' && type === 'f') return { kind: 'float', value: Number(value) };
    if (source.kind === 'ri32' && type === 'a') return { kind: 'angle', value: angleFromBits(value) };
    if ((source.kind === 'ri32' || source.kind === 'ri8') && type === 'b') return { kind: 'bool', value: !!Number(value) };
    if ((source.kind === 'ri32' || source.kind === 'ri8') && type === 'i') return { kind: 'int', value: Number(value) };
    return null;
  }
  function scriptValueFromLiteralToken(source, type, token, fallback) {
    if (source && source.relocated) { const match = /^&A\[(0x[\da-f]+|\d+)\]$/i.exec(token || ''); return match ? Number(match[1]) : fallback; }
    if (source && source.kind === 'rf8') { const number = Number(token); return Number.isFinite(number) ? number : fallback; }
    const raw = Number(token); if (!Number.isFinite(raw)) return fallback;
    if (type === 'f') return floatFromBits(raw >>> 0);
    return source && source.kind === 'ri8' ? Math.trunc(raw) : (raw >>> 0);
  }
  function scriptOverrideKey(w, source) {
    const block = scriptSourceBlock(w, source);
    return block.p + ':' + block.index;
  }
  function scriptCurrentLiteralValue(w, arg, cache, classClone = null) {
    const source = arg && arg.source; if (!source || !w) return arg && arg.value;
    const g = getWad(w); if (!g || !g.A || !g.B) return arg.value;
    try {
      if (!cache.context) cache.context = IA.wadCtx(g.A, g.B);
      const c = cache.context, found = IA.blockOf(c, source.off); if (!found) return arg.value;
      const [p, n] = found, decoded = IA.decodeBlock(g.A, p, n, c.rel);
      if (decoded.errs.length) return arg.value;
      const index = decoded.ins.findIndex(ins => ins.off === source.off);
      if (index < 0) return arg.value;
      const cloneToken = classClone && classClone.paramOverrides
        ? classClone.paramOverrides[p + ':' + index]
        : undefined;
      if (cloneToken !== undefined) return scriptValueFromLiteralToken(source, arg.type, cloneToken, arg.value);
      const saved = getProject().scripts && getProject().scripts[w] && getProject().scripts[w].blocks && getProject().scripts[w].blocks[scriptHex(p)];
      if (saved === undefined) return arg.value;
      let block = cache.blocks.get(p);
      if (!block) {
        const assembled = IA.assembleBlock(saved), parsed = IA.parseBlockText(saved), items = parsed.items.filter(x => x.ln);
        block = { assembled, items, originalCount: decoded.ins.length }; cache.blocks.set(p, block);
      }
      if (index >= block.items.length || block.assembled.insnOffs[index] !== source.off) return arg.value;
      return scriptValueFromLiteralToken(source, arg.type, block.items[index].ln.ops[1], arg.value);
    } catch (_) { return arg.value; }
  }
  function scriptParameterRows(R, SI, autoOpen = false) {
    const calls = SI && SI.c && Array.isArray(SI.c.parameters) ? SI.c.parameters : [];
    if (!calls.length) return '';
    const w = scriptSourceWad(R, SI), ctx = dataContext(w), sounds = ctx ? ctx.sounds : [], models = scriptModelsFor(w), valueCache = { context: null, blocks: new Map() };
    let editableCount = 0;
    const panels = [];
    for (const call of calls) {
      const args = call.args || [], currentArgs = args.map(a => ({ ...a, value: scriptCurrentLiteralValue(w, a, valueCache, R.classClone) })), controls = [], modelKind = SCRIPT_MODEL_NATIVES[call.native];
      const used = new Set();
      if (call.native === 'Model_SetMaterialAlpha') {
        const materialName = currentArgs[0] && currentArgs[0].value != null ? currentArgs[0].value : 'unresolved material';
        const layerIndex = currentArgs[1] && currentArgs[1].value != null ? currentArgs[1].value : '?';
        controls.push('<div class=h>Runtime material-layer opacity · ' + scriptAttr(materialName) + ' · layer ' + scriptAttr(layerIndex) + '. This native targets the named material layer on instances of this script class; it does not edit shared texture pixels. Every draw part using that material layer on an instance may be affected.</div>');
      } else if (call.native === 'Strat_SetAlpha') {
        controls.push('<div class=h>Runtime object opacity (0–100%) · this sets the draw-context alpha used by LCM TFACTOR. It affects the object as a whole, including every part that inherits its runtime alpha.</div>');
      }
      const directPointer = arg => arg && arg.valueKind === 'p' && arg.source && arg.source.kind === 'ri32' && arg.source.relocated && Number.isInteger(arg.value);
      if ((call.native === 'Color_PackRGB' || call.native === 'Strat_SetColor') && args.length >= 3 && currentArgs.slice(0, 3).every(a => a && a.valueKind === 'i' && scriptLiteralInfo(a.source, 'i', a.value))) {
        const rgb = currentArgs.slice(0, 3).map(a => scriptRgbByte(a.value));
        const colourLabel = call.native === 'Color_PackRGB' ? 'packed RGB colour' : 'RGB colour';
        controls.push('<div class=reglink><span class=h>' + colourLabel + '</span> <input type=color data-script-rgb="' + call.call + '" value="#' + rgb.map(x => x.toString(16).padStart(2, '0')).join('') + '"> <span class=h>R, G and B constants</span></div>');
        args.slice(0, 3).forEach(a => used.add(a.index)); editableCount += 3;
      }
      if (modelKind && directPointer(currentArgs[0])) {
        const current = currentArgs[0].value, choices = [];
        for (const group of models.filter(x => x.kind === modelKind)) {
          const refs = [...(group.entryRefs || []), ...(group.handlerRefs || []), ...(group.collMeshRefs || [])];
          for (const ref of refs) if (Number.isInteger(ref.table) && ref.table >= 0 && ref.table + 4 <= (getWad(w) && getWad(w).A ? getWad(w).A.length : 0) && !choices.some(x => x.value === ref.table)) choices.push({ value: ref.table, group });
        }
        // A model table pointer is already the selected resource address. Do
        // not dereference it while rendering the dropdown: some valid table
        // entries are not 4-byte descriptor records, and that can throw an
        // out-of-bounds DataView error before the user makes an edit.
        const currentChoice = choices.find(x => x.value === current) || null;
        const found = !!currentChoice;
        const opts = (found ? '' : '<option value="' + current + '" selected>current ' + scriptHex(current) + ' · unresolved model reference</option>') + choices.map(x => '<option value="' + x.value + '"' + (x.value === current ? ' selected' : '') + '>' + scriptAttr(x.group.displayName || x.group.name || modelKind) + ' · ' + x.group.parts.length + ' part(s) · ' + scriptHex(x.value) + '</option>').join('');
        controls.push('<div class=reglink><span class=h>model reference</span> <select data-script-param="' + call.call + ':0" data-script-param-kind="pointer" style="max-width:290px">' + opts + '</select></div>');
        used.add(0); editableCount++;
      }
      if (SCRIPT_SOUND_NATIVES.has(call.native) && directPointer(currentArgs[0])) {
        const sourceOff = currentArgs[0].source.off, current = currentArgs[0].value;
        const script = (getProject().scripts || {})[w] || {};
        const cloneKey = R.classClone ? scriptOverrideKey(w, currentArgs[0].source) : '';
        const scriptSound = R.classClone && R.classClone.soundOverrides && R.classClone.soundOverrides[cloneKey]
          || (script.sounds || {})[String(sourceOff)];
        const selectedCustomId = scriptSound && scriptSound.customId ? String(scriptSound.customId) : '';
        const selected = selectedCustomId ? 'custom:' + selectedCustomId : String(current);
        const found = sounds.some(x => String(x.off) === selected);
        const choices = sounds.map(x => '<option value="' + x.off + '" data-bank-off="' + x.bankOff + '"' + (String(x.off) === selected ? ' selected' : '') + '>' + scriptAttr(x.name) + ' · ' + x.kind + '</option>').join('');
        const assets = Object.entries(getProject().audioAssets || {}).filter(([, a]) => a && ['WAVE','WAVS'].includes(a.kind)).sort((a, b) => String(a[1].name).localeCompare(String(b[1].name)));
        const selectedAsset = selectedCustomId && (getProject().audioAssets || {})[selectedCustomId];
        if (selectedCustomId && !assets.some(([id]) => id === selectedCustomId)) assets.unshift([selectedCustomId, selectedAsset || { name: 'missing custom audio', kind: scriptSound.kind || 'WAVE' }]);
        const assetOptions = assets.map(([id, a]) => '<option value="custom:' + scriptAttr(id) + '"' + (selected === 'custom:' + id ? ' selected' : '') + '>' + scriptAttr('★ ' + (a.name || a.bankName || id) + ' · imported ' + (a.kind || '')) + '</option>').join('');
        const unresolved = !selectedCustomId && !found ? '<option value="' + current + '" selected>current ' + scriptHex(current) + ' · unresolved sound</option>' : '';
        const selectedChoice = sounds.find(x => String(x.off) === selected), importKind = selectedAsset ? selectedAsset.kind : (selectedChoice && selectedChoice.kind) || '';
        const canImport = ['WAVE','WAVS'].includes(importKind);
        const preview = '<button type=button data-sound-preview data-script-sound-preview="1" data-sound-wad="' + scriptAttr(w) + '" data-sound-bank-off="' + (selectedChoice && selectedChoice.bankOff != null ? selectedChoice.bankOff : '') + '" data-sound-custom-id="' + scriptAttr(selectedCustomId) + '" title="Preview sound"' + ((!selectedCustomId && !selectedChoice) || (selectedCustomId && !selectedAsset) ? ' disabled' : '') + '>▶</button>';
        const importer = '<button type=button data-script-sound-import data-script-sound-source="' + sourceOff + '" data-script-sound-wad="' + scriptAttr(w) + '" data-script-sound-kind="' + scriptAttr(importKind) + '"' + (!canImport ? ' disabled title="Select a resolved WAVE/WAVS sound first to choose its storage type"' : '') + '>import audio…</button><input type=file accept="audio/*,.wav" data-script-sound-import-file data-script-sound-source="' + sourceOff + '" data-script-sound-wad="' + scriptAttr(w) + '" data-script-sound-kind="' + scriptAttr(importKind) + '" style="display:none">';
        controls.push('<div class=reglink><span class=h>sound</span> <select data-script-param="' + call.call + ':0" data-script-param-source="' + sourceOff + '" data-script-param-kind="sound" style="max-width:240px">' + unresolved + choices + assetOptions + '</select> ' + preview + ' ' + importer + '<div class=h>local sound or imported project audio · ' + (canImport ? importKind : 'choose a resolved WAVE/WAVS sound to import') + '</div></div>');
        used.add(0); editableCount++;
      }
      for (const arg of currentArgs) {
        if (used.has(arg.index)) continue;
        const info = scriptLiteralInfo(arg.source, arg.type, arg.value);
        if (!info) continue;
        const key = call.call + ':' + arg.index, label = scriptAttr(arg.name || ('arg' + arg.index));
        if (info.kind === 'bool') {
          controls.push('<div class=reglink><span class=h>' + label + '</span> <label><input type=checkbox data-script-param="' + key + '" data-script-param-kind="bool"' + (info.value ? ' checked' : '') + '> ' + (info.value ? 'true' : 'false') + '</label></div>');
        } else {
          const step = info.kind === 'int' ? '1' : (info.kind === 'angle' ? '0.1' : (arg.source.kind === 'rf8' ? '0.125' : '0.01'));
          const compactRange = arg.source.kind === 'rf8' ? ' min="0" max="31.875"' : '';
          const shown = info.kind === 'angle' ? +info.value.toFixed(3) : (Number.isFinite(info.value) ? +info.value.toPrecision(7) : 0);
          const opacityArg = info.kind === 'float' && ((call.native === 'Strat_SetAlpha' && arg.index === 0) || (call.native === 'Model_SetMaterialAlpha' && arg.index === 2));
          if (opacityArg) {
            const objectOpacity = call.native === 'Strat_SetAlpha';
            const opacityMax = objectOpacity ? (arg.source.kind === 'rf8' ? '31.875' : '100') : '1';
            const opacityStep = arg.source.kind === 'rf8' ? '0.125' : (objectOpacity ? '1' : '0.01');
            const shownPercent = objectOpacity ? shown : shown * 100;
            controls.push('<div class=reglink><span class=h>' + label + '</span> <input type=range data-script-param="' + key + '" data-script-param-kind="opacity" min="0" max="' + opacityMax + '" step="' + opacityStep + '" value="' + shown + '" aria-label="' + label + ' 0 to 100 percent"> <span class=h>' + Math.round(shownPercent) + '%</span></div>');
          } else {
            controls.push('<div class=reglink><span class=h>' + label + '</span> <input type=number data-script-param="' + key + '" data-script-param-kind="' + info.kind + '" value="' + shown + '" step="' + step + '"' + compactRange + ' style="width:105px"></div>');
          }
        }
        editableCount++;
      }
      if (controls.length) {
        const handler = (SI.c.handlers || []).find(x => x.id === call.scope), sub = (SI.c.subs || []).find(x => x.id === call.scope);
        const place = call.scope === 'entry' ? 'entry' : handler ? handler.on + ' · ' + call.scope : sub ? sub.on + ' · ' + call.scope : call.scope;
        panels.push('<details><summary>' + scriptAttr(call.native) + ' · ' + scriptAttr(place) + ' · ' + scriptHex(call.call) + '</summary>' + controls.join('') + '</details>');
      }
    }
    if (!panels.length) return '';
    return '<details class=scriptparams' + (autoOpen ? ' open' : '') + '><summary>script parameters · ' + editableCount + ' editable literal(s)</summary><div class=h>These controls edit literal constants in this class script and therefore affect every instance using it in the selected level, including instances spawned by other scripts. If the same variant exists in multiple levels, choose the source level above and edit each level separately. Values calculated at runtime or supplied by registers remain in the bytecode editor.</div>' + panels.join('') + '</details>';
  }
  function scriptSourceBlock(w, source) {
    const g = getWad(w); if (!g || !g.A || !g.B) throw new Error('The script source volume ' + w + ' is not loaded');
    const c = IA.wadCtx(g.A, g.B), found = IA.blockOf(c, source.off);
    if (!found) throw new Error('The literal instruction is outside the script code blocks');
    const [p, n] = found, decoded = IA.decodeBlock(g.A, p, n, c.rel);
    if (decoded.errs.length) throw new Error(decoded.errs[0]);
    const index = decoded.ins.findIndex(i => i.off === source.off);
    if (index < 0) throw new Error('The literal instruction is no longer in the source block');
    const saved = getProject().scripts && getProject().scripts[w] && getProject().scripts[w].blocks && getProject().scripts[w].blocks[scriptHex(p)];
    const text = saved === undefined ? IA.fmtBlock(g.A, p, n, c.rel, null, IA.extTargets(c)) : saved;
    const parsed = IA.parseBlockText(text), items = parsed.items.filter(x => x.ln), assembled = IA.assembleBlock(text);
    if (!items[index] || assembled.insnOffs[index] !== source.off) throw new Error('This script block has a structural bytecode edit; use the Scripts bytecode editor for this block first');
    return { g, c, p, n, index, text, lines: text.split(/\r?\n/), item: items[index] };
  }
  function scriptLiteralToken(source, type, kind, value) {
    if (source.kind === 'ri8') {
      if (kind === 'float' || kind === 'angle') throw new Error('This compact immediate cannot safely encode this value type');
      const n = Math.round(Number(value));
      if (kind === 'rgb') { if (!Number.isFinite(n) || n < 0 || n > 255) throw new Error('RGB channels must be between 0 and 255'); return String(n > 127 ? n - 256 : n); }
      if (!Number.isFinite(n) || n < -128 || n > 127) throw new Error('8-bit immediate must be between -128 and 127'); return String(n);
    }
    if (source.kind === 'rf8') {
      const n = Number(value), raw = Math.round(n * 8);
      if (!Number.isFinite(n) || Math.abs(raw - n * 8) > 1e-6 || raw < 0 || raw > 255) throw new Error('This float immediate must be a multiple of 0.125 between 0 and 31.875');
      const encoded = raw / 8; return Number.isInteger(encoded) ? encoded.toFixed(1) : String(encoded);
    }
    if (source.kind !== 'ri32') throw new Error('Unsupported literal instruction type');
    let raw;
    if (kind === 'pointer') {
      const n = Number(value); if (!Number.isInteger(n) || n < 1) throw new Error('Choose a valid resource/model offset');
      return '&A[' + scriptHex(n) + ']';
    }
    if (kind === 'float') raw = floatToBits(Number(value));
    else if (kind === 'angle') raw = angleToBits(value);
    else if (kind === 'bool') raw = value ? 1 : 0;
    else if (kind === 'rgb') { const n = Math.round(Number(value)); if (!Number.isFinite(n) || n < 0 || n > 255) throw new Error('RGB channels must be between 0 and 255'); raw = n; }
    else {
      const n = Number(value); if (!Number.isFinite(n) || !Number.isInteger(n) || n < -2147483648 || n > 0xffffffff) throw new Error('Value must be a 32-bit integer'); raw = n >>> 0;
    }
    return '0x' + (raw >>> 0).toString(16).padStart(8, '0');
  }
  function applyScriptParameterEdits(R, SI, requested) {
    const w = scriptSourceWad(R, SI); if (!w) throw new Error('Could not resolve the source volume for this script');
    if (R.classClone) {
      R.classClone.paramOverrides = R.classClone.paramOverrides || {};
      for (const item of requested) {
        const { source, type, kind, value, call, argIndex } = item;
        if (!source || (kind === 'pointer' ? !source.relocated : source.relocated)) throw new Error('This parameter is not a direct editable literal');
        const block = scriptSourceBlock(w, source), key = block.p + ':' + block.index;
        const expected = source.kind === 'rf8' ? 'fmov' : 'mov';
        if (block.item.ln.mn !== expected || block.item.ln.ops.length !== 2) throw new Error('The source instruction is not a supported literal load');
        R.classClone.paramOverrides[key] = scriptLiteralToken(source, type, kind, value);
        if (R.classClone.soundOverrides) delete R.classClone.soundOverrides[key];
      }
      for (const item of requested) {
        const arg = item.call.args.find(x => x.index === item.argIndex);
        if (arg) arg.value = item.kind === 'pointer' ? Number(item.value) : item.kind === 'float' ? Number(item.value) : item.kind === 'angle' ? angleToBits(item.value) : item.kind === 'bool' ? (item.value ? 1 : 0) : Number(item.value);
      }
      return 'saved ' + requested.length + ' script literal edit(s) to this unique class copy';
    }
    const blocks = new Map();
    for (const item of requested) {
      const { source, type, kind, value, call, argIndex } = item;
      if (!source || (kind === 'pointer' ? !source.relocated : source.relocated)) throw new Error('This parameter is not a direct editable literal');
      const block = scriptSourceBlock(w, source), key = block.p;
      let group = blocks.get(key); if (!group) { group = { ...block, changes: [] }; blocks.set(key, group); }
      const token = scriptLiteralToken(source, type, kind, value);
      group.changes.push({ ...item, token, line: block.item });
    }
    const edits = new Map();
    for (const [p, group] of blocks) {
      for (const change of group.changes) {
        // Every supported direct literal is the second operand of a mov/fmov.
        const expected = change.source.kind === 'rf8' ? 'fmov' : 'mov';
        if (change.line.ln.mn !== expected) throw new Error('The source instruction is not a supported literal load');
        const item = change.line, ln = item.ln;
        if (ln.ops.length !== 2) throw new Error('Unexpected literal instruction operand count');
        ln.ops[1] = change.token;
        const raw = group.lines[item.li] || '', commentAt = raw.indexOf(';'), comment = commentAt >= 0 ? raw.slice(commentAt) : '', indent = (/^\s*/.exec(raw) || [''])[0];
        const notes = Object.entries(ln.notes || {}).map(([k, v]) => '{' + k + '=' + v + '}').join('');
        group.lines[item.li] = indent + ln.mn.padEnd(13) + ' ' + ln.ops.join(', ') + notes + (comment ? ' ' + comment : '');
      }
      const nextText = group.lines.join('\n');
      const assembled = IA.assembleBlock(nextText);
      if (assembled.insnOffs.length !== IA.decodeBlock(group.g.A, group.p, group.n, group.c.rel).ins.length) throw new Error('Literal edit changed the number of instructions');
      edits.set(p, nextText);
    }
    const first = blocks.values().next().value, linked = IA.relink(first.g.A, first.g.B, edits), verified = IA.verify(first.c, linked.A, linked.B, linked.info.relocs, new Set(edits.keys()));
    if (!verified || !Array.isArray(verified.bad) || verified.bad.length) throw new Error('Script bytecode verification failed: ' + ((verified && verified.bad || []).slice(0, 3).join('; ') || 'unknown verification error'));
    const project = getProject(); project.scripts = project.scripts || {}; const script = project.scripts[w] = project.scripts[w] || { blocks: {} }; script.blocks = script.blocks || {};
    for (const [p, text] of edits) script.blocks[scriptHex(p)] = text;
    // Update this live analysis so the inspector immediately reflects the newly saved values.
    for (const item of requested) { const arg = item.call.args.find(x => x.index === item.argIndex); if (arg) { arg.value = item.kind === 'pointer' ? Number(item.value) : item.kind === 'float' ? Number(item.value) : item.kind === 'angle' ? angleToBits(item.value) : item.kind === 'bool' ? (item.value ? 1 : 0) : Number(item.value); } }
    return 'saved ' + requested.length + ' script literal edit(s) to the project';
  }

  // Script-tab selection can refer to a class variant with no placed instance.
  // Keep its source level explicit so literal edits are written to the correct LCS.
  let scriptParamLevel = '', scriptParamVariant = '';

  function bindScriptParameterInputs(S, R, SI) {
    S.querySelectorAll('[data-script-param]').forEach(i => i.onchange = () => {
      const [callOff, argIndex] = String(i.dataset.scriptParam || '').split(':').map(Number);
      const call = SI && SI.c && (SI.c.parameters || []).find(x => x.call === callOff), arg = call && call.args.find(x => x.index === argIndex);
      if (!arg) return;
      const uiKind = i.dataset.scriptParamKind || 'int';
      try {
        if (uiKind === 'sound' && String(i.value).startsWith('custom:')) {
          const customId = String(i.value).slice(7), asset = (getProject().audioAssets || {})[customId];
          if (!asset || !['WAVE', 'WAVS'].includes(asset.kind)) throw new Error('the selected imported sound is missing or has an unsupported bank type');
          const w = scriptSourceWad(R, SI), project = getProject();
          if (R.classClone) {
            const key = scriptOverrideKey(w, arg.source);
            R.classClone.soundOverrides = R.classClone.soundOverrides || {};
            R.classClone.soundOverrides[key] = { customId, kind: asset.kind };
            if (R.classClone.paramOverrides) delete R.classClone.paramOverrides[key];
          } else {
            project.scripts = project.scripts || {};
            const script = project.scripts[w] = project.scripts[w] || { blocks: {} }; script.sounds = script.sounds || {};
            script.sounds[String(arg.source.off)] = { customId, kind: asset.kind };
          }
          pruneUnusedAudioAssets(); update();
          if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'selected imported sound ' + asset.name + ' for ' + call.native + '. Save the project and build the paired .vol/.avl to apply it.';
          return;
        }
        if (uiKind === 'sound') {
          if (R.classClone) {
            const key = scriptOverrideKey(scriptSourceWad(R, SI), arg.source);
            if (R.classClone.soundOverrides) delete R.classClone.soundOverrides[key];
          } else {
            const w = scriptSourceWad(R, SI), script = getProject().scripts && getProject().scripts[w];
            if (script && script.sounds) { delete script.sounds[String(arg.source.off)]; if (!Object.keys(script.sounds).length) delete script.sounds; }
          }
          pruneUnusedAudioAssets();
        }
        const value = uiKind === 'bool' ? !!i.checked : Number(i.value);
        const opacityMax = call.native === 'Strat_SetAlpha' ? (arg.source.kind === 'rf8' ? 31.875 : 100) : 1;
        if (uiKind === 'opacity' && (!Number.isFinite(value) || value < 0 || value > opacityMax)) throw new Error('opacity must be between 0 and ' + opacityMax);
        const editKind = uiKind === 'sound' ? 'pointer' : (uiKind === 'opacity' ? 'float' : uiKind);
        const message = applyScriptParameterEdits(R, SI, [{ source: arg.source, type: arg.type, kind: editKind, value, call, argIndex }]);
        update(); if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = message + '. Save the project to keep it; Build patched .vol to apply it.';
      } catch (error) { if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'script parameter edit failed: ' + (error && error.message || error); }
    });
    S.querySelectorAll('input[data-script-rgb]').forEach(i => i.onchange = () => {
      const callOff = Number(i.dataset.scriptRgb), call = SI && SI.c && (SI.c.parameters || []).find(x => x.call === callOff);
      if (!call || !/^#[0-9a-f]{6}$/i.test(i.value)) return;
      const rgb = [1, 3, 5].map(n => parseInt(i.value.slice(n, n + 2), 16));
      try {
        const requested = rgb.map((value, argIndex) => ({ source: call.args[argIndex].source, type: call.args[argIndex].type, kind: 'rgb', value, call, argIndex }));
        const message = applyScriptParameterEdits(R, SI, requested);
        update(); if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = message + '. Save the project to keep it; Build patched .vol to apply it.';
      } catch (error) { if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'RGB edit failed: ' + (error && error.message || error); }
    });
    S.querySelectorAll('button[data-script-sound-preview]').forEach(b => b.onclick = event => {
      if (event) { event.preventDefault && event.preventDefault(); event.stopPropagation && event.stopPropagation(); }
      return togglePreview(b);
    });
    S.querySelectorAll('button[data-script-sound-import]').forEach(b => b.onclick = () => {
      const input = b.parentNode && b.parentNode.querySelector ? b.parentNode.querySelector('input[data-script-sound-import-file]') : null;
      if (input && !b.disabled) input.click();
    });
    S.querySelectorAll('input[data-script-sound-import-file]').forEach(input => input.onchange = async () => {
      const file = input.files && input.files[0]; if (!file) return;
      try {
        const kind = input.dataset.scriptSoundKind;
        if (!['WAVE', 'WAVS'].includes(kind)) throw new Error('select a resolved WAVE/WAVS sound first so its storage type can be retained');
        const asset = await importCustomAudio(file, kind);
        const project = getProject(); project.audioAssets = project.audioAssets || {}; project.audioAssets[asset.id] = asset;
        const w = input.dataset.scriptSoundWad, sourceOff = Number(input.dataset.scriptSoundSource);
        if (!w || !Number.isInteger(sourceOff) || sourceOff < 0) throw new Error('script sound source is no longer available');
        project.scripts = project.scripts || {};
        if (R.classClone) {
          const arg = (SI && SI.c && SI.c.parameters || []).flatMap(call => call.args || []).find(candidate => candidate.source && candidate.source.off === sourceOff);
          if (!arg) throw new Error('script sound parameter is no longer present');
          const key = scriptOverrideKey(w, arg.source);
          R.classClone.soundOverrides = R.classClone.soundOverrides || {};
          R.classClone.soundOverrides[key] = { customId: asset.id, kind: asset.kind };
          if (R.classClone.paramOverrides) delete R.classClone.paramOverrides[key];
        } else {
          project.scripts = project.scripts || {};
          const script = project.scripts[w] = project.scripts[w] || { blocks: {} }; script.sounds = script.sounds || {};
          script.sounds[String(sourceOff)] = { customId: asset.id, kind: asset.kind };
        }
        update();
        if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'imported ' + asset.name + ' as ' + asset.kind + ' · ' + asset.sampleRate + ' Hz · ' + asset.channels + ' channel(s) · ' + (asset.samples / asset.sampleRate).toFixed(2) + ' s. Save the project and build the paired .vol/.avl to apply the script sound.';
      } catch (error) {
        if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'script audio import failed: ' + (error && error.message || error);
      } finally { input.value = ''; }
    });
  }

  function renderScriptSelection(S) {
    const index = Viewer.scrIx, name = Viewer.scrSel;
    const group = index && index.by && index.by[name];
    const variant = group && group.vars && group.vars[Viewer.scrVar];
    const c = variant && Viewer.SCR && Viewer.SCR.classes && Viewer.SCR.classes[variant.k];
    if (!group || !variant || !c) {
      S.innerHTML = '<b>Script parameters</b><div class=h>Select a script class in the Scripts panel to edit its direct literal parameters here.</div>';
      return;
    }

    const variantId = group.name + '|' + variant.k;
    if (scriptParamVariant !== variantId) { scriptParamVariant = variantId; scriptParamLevel = ''; }
    const sources = (variant.levels || []).map(level => ({ level, w: wadOf(level) }))
      .filter(x => x.w && getWad(x.w));
    const selected = sources.find(x => x.level === scriptParamLevel)
      || sources.find(x => x.level === Viewer.$('ed_lv').value)
      || sources[0];
    const tags = (c.tags || []).map(t => '<span class=tag>' + Viewer.esc(t) + '</span>').join('');
    const incoming = index.rev && index.rev[group.name];
    const spawnedOnly = !(variant.inst && variant.inst.length) && !!(incoming && incoming.size);
    let h = '<b style="color:' + Viewer.col(group.name) + '">' + Viewer.esc(group.name) + '</b> <span class=h>script class parameters' + (spawnedOnly ? ' · spawned only' : '') + '</span><div>' + tags + '</div>';
    h += '<div class=h>Direct literal edits affect every instance of this exact class variant in the selected source level, including objects created by Strat_Spawn. Script classes with different variants in other levels must be edited separately.</div>';
    if (!sources.length) {
      h += '<p class=h>No source LCS for this script variant is currently loaded. Open the volume containing one of: ' + Viewer.esc((variant.levels || []).join(', ') || 'unknown') + '.</p>';
      S.innerHTML = h;
      return;
    }

    scriptParamLevel = selected.level;
    if (sources.length > 1) {
      h += '<div class=reglink><span class=h>edit source level</span> <select id=ed_script_param_level style="max-width:190px">' + sources.map(x => '<option value="' + Viewer.esc(x.level) + '"' + (x.level === selected.level ? ' selected' : '') + '>' + Viewer.esc(x.level) + ' · ' + Viewer.esc(x.w) + '</option>').join('') + '</select></div>';
    } else h += '<div class=h>Source: ' + Viewer.esc(selected.w) + '</div>';

    const SI = { c, w: selected.w };
    const R = { w: selected.w, e: { n: group.name, i: -1, L: selected.level, params: [] } };
    const params = scriptParameterRows(R, SI, true);
    h += params || '<p class=h>No directly editable literal parameters were found for this class. Runtime-calculated values and register-supplied arguments can be inspected in the Scripts panel and edited in the bytecode editor when appropriate.</p>';
    S.innerHTML = h;
    const levelSelect = Viewer.$('ed_script_param_level');
    if (levelSelect) levelSelect.onchange = () => { scriptParamLevel = levelSelect.value; update(); };
    bindScriptParameterInputs(S, R, SI);
  }

  function update() {
    stopPreview();
    pruneUnusedAudioAssets();
    summary();
    rmList();
    const S = Viewer.$('ed_sel'), selected = Array.isArray(Viewer.selected) && Viewer.selected.length ? Viewer.selected : (Viewer.sel ? [Viewer.sel] : []);
    const R = selected.length === 1 ? rec(selected[0]) : (Viewer.sel && selected.length ? rec(Viewer.sel) : null), SI = Viewer.sel && Viewer.scr(Viewer.sel);
    const lv = Viewer.$('ed_lv'), cur = lv.value;
    lv.innerHTML = Viewer.D.filter(l => wadOf(l.id)).map(l => '<option>' + l.id + '</option>').join('');
    if (cur) lv.value = cur;
    else if (Viewer.sel && wadOf(Viewer.sel.L)) lv.value = Viewer.sel.L;
    if (Viewer.tab === 'scr') {
      renderScriptSelection(S);
      return;
    }
    if (selected.length > 1) {
      const count = selected.length, registerInfo = groupRegisterInfo(selected), hasCustomSelection = selected.some(item => item.customModel);
      const bulkRegisterPanel = registerInfo && registerInfo.rows.length
        ? '<details class=bulkregisters><summary>bulk registers · ' + Viewer.esc(registerInfo.type) + '</summary><div class=h>Only shared scalar registers are shown. Pointer-backed, linked, text and audio registers are excluded. Applying a value writes the same raw 32-bit value to every selected object.</div>'
          + registerInfo.rows.map(row => '<div class=reglink>r' + row.index + (row.label ? ' <span class=h>' + Viewer.esc(row.label) + '</span>' : '')
            + ' <input type=number id=ed_bulk_r' + row.index + ' min=0 max=4294967295 step=1 value="' + (row.mixed ? '' : row.value) + '" placeholder="' + (row.mixed ? 'mixed' : 'value') + '" style="width:120px">'
            + ' <button data-bulk-apply="' + row.index + '">apply to all</button></div>').join('') + '</details>'
        : '<div class=h>Bulk register editing is available only when all selected objects share the same native class and register layout.</div>';
      S.innerHTML = '<b>' + count + ' objects selected</b> <span class=h>Ctrl/Cmd-click in the 3D view to add or remove objects. Selection is kept within one level.</span><br>'
        + '<label>move step <input type=number id=ed_st value=' + (S.dataset.st || 1) + ' step="any" style="width:58px"></label><br>'
        + ['-X', '+X', '-Y', '+Y', '-Z', '+Z'].map(t => '<button data-n="' + t + '">' + t + '</button>').join('')
        + '<div class=reglink><label>rotation offset step <input type=number id=ed_rot_st value=' + (S.dataset.rotSt || 15) + ' min="-360" max="360" step="any" style="width:64px">&deg;</label> '
        + ['yaw', ...(hasCustomSelection ? [] : ['pitch', 'roll'])].map(axis => '<span>' + axis + ' <button data-group-rot="' + axis + ':-">−</button> <button data-group-rot="' + axis + ':+">+</button></span>').join(' ') + '</div>'
        + '<br><button id=ed_cp>copy selection</button> <button id=ed_ps>paste selection</button> <button id=ed_del_group>delete selection</button> <button id=ed_sel_clear>clear selection</button>'
        + bulkRegisterPanel
        + '<div class=h>Rotation adds the same angle offset to each selected object independently; positions are not orbited around a group pivot.' + (hasCustomSelection ? ' Custom model placements support yaw only.' : '') + ' Move and copy/paste preserve relative spacing.</div>'; 
      Viewer.$('ed_st').onchange = () => { S.dataset.st = Viewer.$('ed_st').value; };
      Viewer.$('ed_rot_st').onchange = () => { S.dataset.rotSt = Viewer.$('ed_rot_st').value; };
      S.querySelectorAll('button[data-n]').forEach(button => {
        button.onclick = () => {
          const step = Number(Viewer.$('ed_st').value) || 1, axis = { X: 0, Y: 1, Z: 2 }[button.dataset.n[1]], delta = [0, 0, 0];
          delta[axis] = button.dataset.n[0] === '-' ? -step : step; nudge(...delta);
        };
      });
      S.querySelectorAll('button[data-group-rot]').forEach(button => button.onclick = () => {
        const step = Number(Viewer.$('ed_rot_st').value), [axis, direction] = String(button.dataset.groupRot || '').split(':');
        if (!Number.isFinite(step) || step === 0) { Viewer.$('ed_sum').textContent = 'enter a non-zero rotation offset'; return; }
        try { rotateSelectionByAxis(selected, direction === '-' ? -step : step, axis); }
        catch (error) { Viewer.$('ed_sum').textContent = 'cannot rotate selection: ' + (error && error.message || error); }
      });
      S.querySelectorAll('button[data-bulk-apply]').forEach(button => button.onclick = () => {
        const index = +button.dataset.bulkApply, input = Viewer.$('ed_bulk_r' + index);
        try {
          if (!input || String(input.value).trim() === '') throw new Error('enter a register value first');
          applyGroupRegister(selected, index, input.value);
        } catch (error) { Viewer.$('ed_sum').textContent = 'cannot update register: ' + (error && error.message || error); }
      });
      Viewer.$('ed_del_group').onclick = () => {
        try { deleteGroupSelection(selected); }
        catch (error) { Viewer.$('ed_sum').textContent = 'cannot delete selection: ' + (error && error.message || error); }
      };
      Viewer.$('ed_cp').onclick = copy;
      Viewer.$('ed_ps').onclick = () => paste();
      Viewer.$('ed_sel_clear').onclick = () => { Viewer.setSelection([]); Viewer.inspect(null); update(); };
      return;
    }
    if (!R) {
      S.innerHTML = '<span class=h>click an entity to edit it</span>';
      triggerEditor.render(S, null, null);
      pathEditor.render(S, null, null);
      return;
    }
    const e = R.e, f = (id, v, st) => '<input type=number id=' + id + ' value="' + v + '" step=' + st + ' style="width:62px">';
    if (R.custom) {
      const p = R.custom.position || [0, 0, 0], rot = R.custom.rotation || [0, 0, 0], scale = (R.custom.scale || [1, 1, 1])[0] || 1;
      S.innerHTML = '<b style="color:#8fd">' + Viewer.esc(e.n) + '</b> <span class=h>custom model · ' + Viewer.esc(R.w) + '</span><br>X ' + f('ed_x', p[0], .5) + ' Y ' + f('ed_y', p[1], .5) + ' Z ' + f('ed_z', p[2], .5) + '<br>yaw ' + f('ed_w', +(rot[1] || 0).toFixed(1), 5) + '&deg; &nbsp; scale ' + f('ed_custom_scale', scale, .1) + '<br>step <input type=number id=ed_st value=' + (S.dataset.st || 1) + ' style="width:48px"><br>'
        + ['-X', '+X', '-Y', '+Y', '-Z', '+Z'].map(t => '<button data-n="' + t + '">' + t + '</button>').join('') + ' <button data-n="L">&#8634;15</button><button data-n="R">&#8635;15</button><br><button id=ed_cp>copy</button> <button id=ed_ps>paste</button> <button id=ed_del>delete</button>'
        + '<div class=h>Hold G + move mouse to drag on the ground plane. Ctrl+C / Ctrl+V copies this model placement to the cursor. This custom static-model writer currently exports yaw and uniform scale.</div>';
      const g = id => +Viewer.$(id).value;
      for (const id of ['ed_x', 'ed_y', 'ed_z']) Viewer.$(id).onchange = () => setPos(R, [g('ed_x'), g('ed_y'), g('ed_z')]);
      Viewer.$('ed_w').onchange = () => setYaw(R, g('ed_w'));
      Viewer.$('ed_custom_scale').onchange = () => { try { setCustomScale(R, g('ed_custom_scale')); } catch (error) { Viewer.$('ed_sum').textContent = String(error); } };
      Viewer.$('ed_st').onchange = () => { S.dataset.st = g('ed_st'); };
      S.querySelectorAll('button[data-n]').forEach(b => {
        const t = b.dataset.n;
        if (t === 'L') { bindRotateStep(b, R, -15); return; }
        if (t === 'R') { bindRotateStep(b, R, 15); return; }
        b.onclick = () => {
          const step = +Viewer.$('ed_st').value || 1, axis = { X: 0, Y: 1, Z: 2 }[t[1]], delta = [0, 0, 0];
          delta[axis] = t[0] === '-' ? -step : step; nudge(...delta);
        };
      });
      Viewer.$('ed_cp').onclick = copy;
      Viewer.$('ed_ps').onclick = () => paste();
      Viewer.$('ed_del').onclick = () => {
        const models = getProject().customModels || {}, C = models[R.w];
        if (C && Array.isArray(C.instances)) C.instances = C.instances.filter(x => x && x.id !== R.custom.id);
        Viewer.sel = null; Viewer.refresh(); Viewer.inspect(null); update();
      };
      // Keep the Models panel's placement selector and transform fields in sync
      // when a custom object is selected directly in the 3D view or changed here.
      onCustomModelChange(R.w, R.custom.id);
      return;
    }
    // Resolve register pointers against the source wad. A small, validated
    // five-language record (text pointer + optional sound-bank pointer) is
    // presented as editable linked data rather than an opaque address.
    const source = R.add ? R.add.from : { w: R.w, i: e.i };
    const ctx = source && dataContext(source.w);
    const sourceInst = ctx && ctx.S.w.instances[source.i];
    const H = R.add || R.m, textEdits = H.texts || (H.texts = {}), soundEdits = H.sounds || (H.sounds = {});
    const linkedTables = new Map(), directStrings = new Map(), audioLinks = new Map(), musicBankLinks = new Map();
    if (ctx && sourceInst) for (let k = 0; k < e.params.length; k++) {
      const slot = sourceInst.init + 4 * k;
      if (!ctx.S.w.rel.has(slot)) continue;
      const ptr = ctx.S.U(slot), isMissionScore = e.n === 'Sensei_MissionSelect' && k === 9, table = localisedTable(ctx, ptr, { allowEmptyText: isMissionScore });
      if (table) {
        linkedTables.set(k, { owner: ptr, entries: table, missionScore: isMissionScore });
        if (isMissionScore && missionScoreState(R).active) {
          const hasSavedScoreText = table.some(item => Object.prototype.hasOwnProperty.call(textEdits, item.textSlot));
          if (!hasSavedScoreText) syncMissionScoreText(R);
        }
      } else if (e.n === 'MusicPlayerBank' && k === 0) {
        const bank = (ctx.musicBanks || []).find(x => x.off === ptr);
        if (bank) musicBankLinks.set(k, bank);
      } else if (ctx.S.res.get(ptr) === 0x115 && ctx.S.w.rel.has(ptr)) {
        const bankOff = ctx.S.U(ptr), info = EC.bankInfo(ctx.S.A, bankOff);
        if (ctx.S.res.get(bankOff) === 0x113 && info && (info.kind === 'WAVE' || info.kind === 'WAVS')) {
          audioLinks.set(k, { owner: sourceInst.init, ownerKind: 'init', slot, off: ptr, kind: info.kind });
        }
      } else {
        const text = !ctx.S.res.has(ptr) ? ctx.S.str(ptr) : null;
        if (text !== null) directStrings.set(k, { owner: sourceInst.init, ownerKind: 'init', slot, text });
      }
    }
    const musicCues = e.n === 'MusicStart' ? musicCuesFor(R.w) : null;
    const textControl = (owner, slot, value, key, allowEmptyPointer = false) => {
      const edit = textEdits[slot], current = edit && typeof edit === 'object' ? edit.value : (edit === undefined ? value : edit);
      return '<div class=regdata-row><label>' + Viewer.esc(key) + '</label><textarea rows=2 data-text-slot="' + slot + '" data-text-owner="' + owner + '"' + (allowEmptyPointer ? ' data-text-allow-empty="1"' : '') + '>' + Viewer.esc(current == null ? '' : current) + '</textarea>'
        + (edit !== undefined ? ' <button data-text-reset="' + slot + '">reset</button>' : '') + '</div>';
    };
    const soundControl = (owner, slot, currentOff, kind, key, ownerKind = 'data') => {
      if (currentOff == null) return '<div class=regdata-row><label>' + Viewer.esc(key) + '</label><span class=h>no sound link</span></div>';
      const edit = soundEdits[slot], selectedCustomId = edit && typeof edit === 'object' ? edit.customId : null;
      const selected = selectedCustomId ? 'custom:' + selectedCustomId : String(edit === undefined ? currentOff : (edit && typeof edit === 'object' ? edit.off : edit));
      const choices = (ctx.sounds || []).filter(b => b.kind === kind);
      if (!selectedCustomId && !choices.some(b => String(b.off) === selected)) choices.unshift({ off: +selected, bankOff: null, name: 'current sound @0x' + Number(selected).toString(16), kind });
      const assets = Object.entries(getProject().audioAssets || {}).filter(([, a]) => a && a.kind === kind).sort((a, b) => String(a[1].name).localeCompare(String(b[1].name)));
      const selectedAsset = selectedCustomId && (getProject().audioAssets || {})[selectedCustomId];
      if (selectedCustomId && !assets.some(([id]) => id === selectedCustomId)) assets.unshift([selectedCustomId, selectedAsset || { name: 'missing custom audio', kind }]);
      const options = choices.map(b => '<option value="' + b.off + '" data-bank-off="' + (b.bankOff == null ? '' : b.bankOff) + '"' + (String(b.off) === selected ? ' selected' : '') + '>' + Viewer.esc(b.name) + '</option>').join('')
        + assets.map(([id, a]) => '<option value="custom:' + Viewer.esc(id) + '"' + (selected === 'custom:' + id ? ' selected' : '') + '>' + Viewer.esc('★ ' + (a.name || a.bankName || id) + ' · imported') + '</option>').join('');
      const selectedChoice = choices.find(b => String(b.off) === selected);
      const preview = '<button type=button data-sound-preview data-sound-wad="' + Viewer.esc(source.w).replace(/"/g, '&quot;') + '" data-sound-bank-off="' + (selectedChoice && selectedChoice.bankOff != null ? selectedChoice.bankOff : '') + '" data-sound-custom-id="' + Viewer.esc(selectedCustomId || '') + '" title="Play audio preview" aria-label="Play audio preview"' + ((!selectedCustomId && (!selectedChoice || selectedChoice.bankOff == null)) || (selectedCustomId && !selectedAsset) ? ' disabled' : '') + '>▶</button>';
      const importButton = '<button type=button data-sound-import data-sound-slot="' + slot + '" data-sound-owner="' + owner + '" data-sound-owner-kind="' + ownerKind + '" data-sound-kind="' + kind + '">import audio…</button><input type=file accept="audio/*,.wav" data-sound-import-file data-sound-slot="' + slot + '" data-sound-owner="' + owner + '" data-sound-owner-kind="' + ownerKind + '" data-sound-kind="' + kind + '" style="display:none">';
      return '<div class=regdata-row><label>' + Viewer.esc(key) + '</label><select data-sound-slot="' + slot + '" data-sound-owner="' + owner + '" data-sound-owner-kind="' + ownerKind + '">' + options + '</select> ' + preview + ' ' + importButton
        + (edit !== undefined ? ' <button data-sound-reset="' + slot + '">reset</button>' : '') + '<div class=h>' + Viewer.esc(kind + ' bank · select, import or play to preview') + '</div></div>';
    };
    const dataRegisterHtml = (k, meta) => '<details class=regdata><summary>↗ linked text/audio data · 5 languages</summary>' + meta.entries.map(item => {
      const text = textControl(meta.owner, item.textSlot, item.text, item.lang + ' text', !!item.allowEmptyPointer);
      const audio = item.audioSlot == null ? '<div class=regdata-row><label>' + Viewer.esc(item.lang + ' audio') + '</label><span class=h>no audio pointer</span></div>' : soundControl(meta.owner, item.audioSlot, item.audioOff, item.audioKind, item.lang + ' audio');
      return '<div class=regdata-lang><b>' + Viewer.esc(item.lang) + '</b>' + text + audio + '</div>';
    }).join('') + '</details>';
    const regHtml = e.params.map((p, k) => {
      // EnemyGenerator reserves R1–R20 as enemy-object handles. These are
      // optional slots even when the LCS link table has no entry yet, so expose
      // every slot as a link picker rather than a numeric register textbox.
      if (/^EnemyGenerators?$/i.test(e.n) && k === 0) {
        const value = (H.regs || {})[k] === undefined ? p.v : H.regs[k];
        return '<div>r0 <input type=number id=ed_r0 data-wave-count-k=0 min=0 step=1 value="' + (value >>> 0) + '" style="width:100px"> <span class=h>enemies per wave · 0 spawns all configured enemies at once</span></div>';
      }
      if (/^EnemyGenerators?$/i.test(e.n) && k >= 1 && k <= 20) {
        const sourceLink = SI && SI.l && SI.l.find(a => a[0] == k);
        const addedLink = (H.lk || []).find(a => a[0] == k);
        const hasRegOverride = Object.prototype.hasOwnProperty.call(H.regs || {}, k);
        const isManualLink = (H.linkRegs || []).some(r => +r === k);
        const rawTargetIndex = hasRegOverride ? (H.regs[k] >>> 0) : (p.v >>> 0);
        let target = null, targetText = 'empty enemy slot';
        if (addedLink) {
          const adds = WS(R.w).adds || [], ai = adds.findIndex(a => a.id === addedLink[1]);
          if (ai >= 0) target = Viewer.all.find(o => o.L === Viewer.sel.L && o.added === ai + 1) || null;
        } else if (hasRegOverride || sourceLink || isManualLink || rawTargetIndex !== 0) {
          const targetIndex = sourceLink && !hasRegOverride ? sourceLink[1] : rawTargetIndex;
          target = Viewer.all.find(o => o.L === Viewer.sel.L && o.i === targetIndex) || null;
        }
        if (target) targetText = '→ #' + target.i + ' ' + (target.displayName || target.n);
        else if (addedLink) targetText = '→ linked copied enemy';
        else if (sourceLink || hasRegOverride || isManualLink) targetText = '→ target #' + (sourceLink && !hasRegOverride ? sourceLink[1] : rawTargetIndex);
        const on = linkPick && linkPick.L === Viewer.sel.L && linkPick.i === e.i && linkPick.k == k;
        const overridden = hasRegOverride || isManualLink || !!addedLink;
        return '<div class=reglink>r' + k + ' <span class=h>enemy slot ' + k + '</span> <span class=h>' + Viewer.esc(targetText) + '</span> <button data-lk=' + k + (on ? ' style="background:#fa0"' : '') + '>' + (on ? 'click target...' : 'link...') + '</button>' + (overridden ? ' <button data-lkr=' + k + ' title="restore this enemy slot">reset</button>' : '') + '</div>';
      }
      const lq = !p.s && SI && SI.l.find(a => a[0] == k);
      if (lq) {
        const ov = (H.lk || []).some(l => l[0] == k) || (H.regs || {})[k] !== undefined;
        const on = linkPick && linkPick.L === Viewer.sel.L && linkPick.i === e.i && linkPick.k == k;
        return '<div>r' + k + ' <span class=h>' + Viewer.esc(Viewer.regTxt(Viewer.sel, SI, k)) + '</span> <button data-lk=' + k + (on ? ' style="background:#fa0"' : '') + '>' + (on ? 'click target...' : 'link...') + '</button>' + (ov ? ' <button data-lkr=' + k + ' title="back to what the copied/original object had">reset</button>' : '') + '</div>';
      }
      if (linkedTables.has(k)) {
        const meta = linkedTables.get(k);
        const missionState = meta.missionScore ? missionScoreState(R) : null;
        const missionHint = !meta.missionScore ? '' : (missionState.conflict
          ? '<div class=h style="color:#f88">Both replay slots are set to different high-score targets, but this object has only one R9 display string. Use one high-score slot per object (other mission-select objects in this level can also use highscore).</div>'
          : missionState.goalReg != null
            ? '<div class=h>High-score display text is automatically generated from R' + missionState.goalReg + ' in all five languages. Other mission-select objects have independent text resources.</div>'
            : '<div class=h>When either replay slot is set to Beat the highscore, R9 is automatically populated from its goal value in all five languages.</div>');
        return '<div class=reglink>r' + k + ' <span class=h>↗ ' + (meta.entries.some(x => x.audioOff != null) ? 'localised dialogue / audio' : 'localised text') + ' table</span></div>' + dataRegisterHtml(k, meta) + missionHint;
      }
      if (directStrings.has(k)) {
        const d = directStrings.get(k), edit = textEdits[d.slot], current = edit && typeof edit === 'object' ? edit.value : (edit === undefined ? d.text : edit);
        const levelDestination = /^(MissionSelectDoor|BossDoor_.+|HUBtoHUBDoor)$/i.test(e.n) && /^\d{2}-\d{2}$/.test(String(d.text || ''));
        if (e.n === 'MusicPlayerBank' && musicBankLinks.has(0)) {
          const musicBank = musicBankLinks.get(0), track = musicBank.tracksByCue && musicBank.tracksByCue.get(musicCueKey(current));
          const musicWad = source.w, projectMusic = getProject().wads[musicWad] && getProject().wads[musicWad].music || {};
          const customId = track && track.bankOff != null ? projectMusic[String(track.bankOff)] || '' : '';
          const asset = customId && (getProject().audioAssets || {})[customId];
          const playable = !!(track && track.bankOff != null);
          const preview = '<button type=button data-sound-preview data-sound-music="1" data-sound-wad="' + Viewer.esc(musicWad).replace(/"/g, '&quot;') + '" data-sound-bank-off="' + (track && track.bankOff != null ? track.bankOff : '') + '" data-sound-custom-id="' + Viewer.esc(customId).replace(/"/g, '&quot;') + '" title="Play music preview" aria-label="Play music preview"' + (!playable || (customId && !asset) ? ' disabled' : '') + '>▶</button>';
          const canReplace = !!(track && track.replaceable && track.bankOff != null);
          const reason = track && track.related && track.related.length ? 'replacement disabled: this cue has additional related streams (' + track.related.map(x => x.name).join(', ') + ')' : (!track ? 'cue does not match an AMPC track' : 'replace this cue in ' + musicWad);
          const importer = '<button type=button data-music-import data-music-wad="' + Viewer.esc(musicWad).replace(/"/g, '&quot;') + '" data-music-bank-off="' + (track && track.bankOff != null ? track.bankOff : '') + '" data-music-kind="' + (track && track.kind || 'WAVS') + '"' + (!canReplace ? ' disabled title="' + Viewer.esc(reason).replace(/"/g, '&quot;') + '"' : '') + '>replace music…</button><input type=file accept="audio/*,.wav" data-music-import-file data-music-wad="' + Viewer.esc(musicWad).replace(/"/g, '&quot;') + '" data-music-bank-off="' + (track && track.bankOff != null ? track.bankOff : '') + '" data-music-kind="' + (track && track.kind || 'WAVS') + '" style="display:none">';
          const reset = customId ? ' <button data-music-reset data-music-wad="' + Viewer.esc(musicWad).replace(/"/g, '&quot;') + '" data-music-bank-off="' + track.bankOff + '">reset original</button>' : '';
          const relatedHint = track && track.related && track.related.length ? ' · related AMPC streams: ' + track.related.map(x => x.name).join(', ') + ' (preview plays the primary stream only; replacement disabled)' : '';
          return '<div class=reglink>r' + k + ' <span class=h>↗ AMPC music cue</span> <input type=text data-text-slot="' + d.slot + '" data-text-owner="' + d.owner + '" data-text-kind="' + d.ownerKind + '" value="' + Viewer.esc(current == null ? '' : current).replace(/"/g, '&quot;') + '" data-music-cue-name="1" style="width:220px"> ' + preview + ' ' + importer + reset + '<div class=h>' + Viewer.esc((track && track.bankName ? track.bankName + ' · ' + track.kind : 'cue not resolved to a WAVE/WAVS track') + ' · name must match an AMPC cue; adding a new name also requires an AMPC catalogue entry' + relatedHint) + '</div></div>';
        }
        return '<div class=reglink>r' + k + ' <span class=h>↗ ' + (levelDestination ? 'destination level' : 'string') + '</span> <input type=text data-text-slot="' + d.slot + '" data-text-owner="' + d.owner + '" data-text-kind="' + d.ownerKind + '" value="' + Viewer.esc(current == null ? '' : current).replace(/"/g, '&quot;') + '" style="width:260px">' + (levelDestination ? ' <span class=h>level to load, e.g. 30-01</span>' : '') + (edit !== undefined ? ' <button data-text-reset="' + d.slot + '">reset</button>' : '') + '</div>';
      }
      const role = SI && SI.c && SI.c.roles && SI.c.roles[k] || {}, raw = (H.regs || {})[k] === undefined ? p.v : (H.regs || {})[k];
      if (audioLinks.has(k)) {
        const a = audioLinks.get(k);
        return '<div class=reglink>r' + k + ' ' + soundControl(a.owner, a.slot, a.off, a.kind, 'audio', a.ownerKind) + '</div>';
      }
      if (musicBankLinks.has(k)) {
        const b = musicBankLinks.get(k);
        return '<div class=reglink>r' + k + ' <span class=h>↗ music bank (AMPC)</span><div class=h>' + Viewer.esc(b.name) + '</div></div>';
      }
      if (e.n === 'MusicStart' && k === 0) {
        const value = raw >>> 0;
        if (musicCues && musicCues.cues.length) {
          const found = musicCues.cues.some(c => c.value === value);
          const options = (found ? '' : '<option value="' + value + '" selected>' + value + ' · cue not found</option>')
            + musicCues.cues.map(c => '<option value="' + c.value + '"' + (c.value === value ? ' selected' : '') + '>' + c.value + ' · ' + Viewer.esc(c.name) + '</option>').join('');
          const selectedCue = musicCues.cues.find(c => c.value === value);
          const preview = '<button type=button data-sound-preview data-sound-music="1" data-sound-wad="' + Viewer.esc(musicCues.wad).replace(/"/g, '&quot;') + '" data-sound-bank-off="' + (selectedCue && selectedCue.bankOff != null ? selectedCue.bankOff : '') + '" data-sound-custom-id="' + Viewer.esc(selectedCue && selectedCue.customId || '').replace(/"/g, '&quot;') + '" title="Play selected music cue" aria-label="Play selected music cue"' + ((!selectedCue || selectedCue.bankOff == null) ? ' disabled' : '') + '>▶</button>';
          return '<div>r' + k + ' <select data-music-k="' + k + '">' + options + '</select> ' + preview + ' <span class=h>music cue from ' + Viewer.esc(musicCues.wad) + ' · replace tracks in MusicPlayerBank on ' + Viewer.esc(musicCues.wad) + '</span></div>';
        }
        return '<div>r' + k + ' <input type=number id=ed_r' + k + ' data-k=' + k + ' value=' + value + ' style="width:100px"> <span class=h>music cue index; load ' + Viewer.esc((String(R.w || '').match(/^(\d+)-/) || [,'?'])[1] + '-99.LCS') + ' to resolve cue names</span></div>';
      }
      // RanxBlocker R3 is read by its script as an offset: clamp(1, Save_GetVar(23) + R3 - 1, 5).
      // Private source variants retain the same script and register contract. Retail levels use 0..2.
      if (/^RanxBlocker(?:__source_.+)?$/i.test(e.n) && k === 3) {
        const value = raw >>> 0, choices = ['0 · no offset', '1 · +1 variant', '2 · +2 variants'];
        const labels = choices.map((label, v) => '<option value="' + v + '"' + (v === value ? ' selected' : '') + '>' + label + '</option>').join('');
        const unknown = value > 2 ? '<option value="' + value + '" selected>' + value + ' · outside known retail range</option>' : '';
        return '<div>r' + k + ' <select data-ranx-variant-offset-k="' + k + '">' + unknown + labels + '</select> <span class=h>model-variant offset · script combines R3 with Save_GetVar(23), then clamps to variants 1–5; stock R3 values are 0–2</span></div>';
      }
      if (e.n === 'Sensei_MissionSelect' && (k === 3 || k === 6)) {
        const value = raw >>> 0, otherTypeReg = k === 3 ? 6 : 3, otherType = missionRegisterValue(R, otherTypeReg);
        const options = Object.entries(MISSION_TYPES).map(([v, name]) => {
          const disabled = +v === 2 && otherType === 2 && value !== 2 ? ' disabled' : '';
          return '<option value="' + v + '"' + (+v === value ? ' selected' : '') + disabled + '>' + v + ' · ' + Viewer.esc(name) + '</option>';
        }).join('');
        const unknown = MISSION_TYPES[value] ? '' : '<option value="' + value + '" selected>' + value + ' · unknown mission type</option>';
        return '<div>r' + k + ' <select data-mission-type-k="' + k + '">' + unknown + options + '</select> <span class=h>mission replay ' + (k === 3 ? '1' : '2') + ' type</span>' + (otherType === 2 && value !== 2 ? ' <span class=h>highscore is already assigned to the other replay slot</span>' : '') + '</div>';
      }
      if (e.n === 'Sensei_MissionSelect' && (k === 4 || k === 7)) {
        const value = raw >>> 0, typeReg = k - 1, missionType = (H.regs || {})[typeReg] === undefined ? e.params[typeReg]?.v : H.regs[typeReg], hint = MISSION_GOAL_HINT[missionType] || 'mission goal value';
        return '<div>r' + k + ' <input type=number id=ed_r' + k + ' data-k=' + k + ' value=' + value + ' style="width:100px"> <span class=h>' + Viewer.esc(hint) + ' · replay ' + (k === 4 ? '1' : '2') + '</span></div>';
      }
      if ((e.n === 'Sensei_MissionSelect' && (k === 5 || k === 8)) || (e.n === 'Sensei_BossSelect' && k === 1)) {
        const value = raw >>> 0, missionBelt = e.n === 'Sensei_MissionSelect';
        const choices = (missionBelt ? [{ value: 0, label: 'No belt requirement' }] : []).concat(BELTS.map((name, i) => ({ value: i + 1, label: name + ' belt' })));
        const options = choices.map(x => '<option value="' + x.value + '"' + (x.value === value ? ' selected' : '') + '>' + x.value + ' · ' + Viewer.esc(x.label) + '</option>').join('');
        const unknown = choices.some(x => x.value === value) ? '' : '<option value="' + value + '" selected>' + value + ' · unknown belt lock</option>';
        const label = e.n === 'Sensei_BossSelect' ? 'boss belt lock' : 'mission replay ' + (k === 5 ? '1' : '2') + ' belt lock';
        return '<div>r' + k + ' <select data-belt-lock-k="' + k + '">' + unknown + options + '</select> <span class=h>' + label + (missionBelt ? ' · 0 = no belt requirement, 1–5 = belt lock' : ' · 1–5') + '</span></div>';
      }
      if (e.n === 'Sensei_BossSelect' && k === 0) {
        return '<div>r' + k + ' <input type=number id=ed_r' + k + ' data-k=' + k + ' value=' + (raw >>> 0) + ' style="width:100px"> <span class=h>textbox text ID (numeric lookup; table not resolved)</span></div>';
      }
      if (role.ty === 'f') {
        const value = floatFromBits(raw), shown = Number.isFinite(value) ? +value.toPrecision(7) : 0;
        return '<div>r' + k + ' <input type=number data-float-k="' + k + '" value="' + shown + '" step="0.01" style="width:100px"> <span class=h>' + Viewer.esc(role.note || 'float') + '</span></div>';
      }
      if (role.ty === 'a') {
        const value = angleFromBits(raw), shown = Number.isFinite(value) ? +value.toFixed(3) : 0;
        return '<div>r' + k + ' <input type=number data-angle-k="' + k + '" value="' + shown + '" step="0.1" style="width:100px"> <span class=h>' + Viewer.esc(role.note || 'angle · degrees') + '</span></div>';
      }
      if (role.ty === 'b') {
        return '<div>r' + k + ' <label><input type=checkbox data-bool-k="' + k + '"' + (raw ? ' checked' : '') + '> ' + (raw ? 'true' : 'false') + '</label> <span class=h>' + Viewer.esc(role.note || 'boolean') + '</span></div>';
      }
      const isPointer = !!(ctx && sourceInst && ctx.S.w.rel.has(sourceInst.init + 4 * k));
      let semanticHint = '';
      if (e.n === 'Sensei_MissionSelect' && (k === 1 || k === 9)) semanticHint = 'possible text/string lookup ID · unconfirmed';
      else if (e.n.startsWith('Guardian_') && !/Prompt/i.test(e.n) && !isPointer && role.ty !== 'f' && role.ty !== 'a' && role.ty !== 'b') semanticHint = 'mission goal value · coin count or time target, depending on guardian';
      const note = semanticHint || (role.note && !/^(unused|tested in conditions|reassigned by the script)/i.test(role.note) ? role.note : '');
      const hint = note ? ' <span class=h>' + Viewer.esc(note) + '</span>' : '';
      return '<div>r' + k + ' ' + (p.s ? '<span class=h>"' + Viewer.esc(p.s) + '"</span>' : '<input type=number id=ed_r' + k + ' data-k=' + k + ' value=' + (raw >>> 0) + ' style="width:100px">') + hint + '</div>';
    }).join('');
    const entityDisplayName = e.displayName || e.n;
    S.innerHTML = '<b style="color:' + Viewer.col(entityDisplayName) + '">' + Viewer.esc(entityDisplayName) + '</b> <span class=h>' + Viewer.sel.L + ' #' + e.i + (e.added ? ' (new, copy of #' + R.add.from.i + ')' : '') + (R.classClone ? ' · unique script class ' + scriptAttr(R.classAlias || R.classClone.alias) : '') + '</span><br>X ' + f('ed_x', e.p[0], .5) + ' Y ' + f('ed_y', e.p[1], .5) + ' Z ' + f('ed_z', e.p[2], .5) + '<br>yaw ' + f('ed_w', +(e.r / 4096 * 360).toFixed(1), 5) + '&deg;<br>pitch ' + f('ed_pt', +(((R.add || R.m).dp || 0) / 4096 * 360).toFixed(1), 5) + '&deg; roll ' + f('ed_rl', +(((R.add || R.m).dr || 0) / 4096 * 360).toFixed(1), 5) + '&deg; <span class=h>(change from original)</span><br>step <input type=number id=ed_st value=' + (S.dataset.st || 1) + ' style="width:48px"><br>'
      + ['-X', '+X', '-Y', '+Y', '-Z', '+Z'].map(t => '<button data-n="' + t + '">' + t + '</button>').join('') + ' <button data-n="L">&#8634;15</button><button data-n="R">&#8635;15</button><br><button id=ed_cp>copy</button> <button id=ed_ps>paste</button> <button id=ed_dup' + (e.added ? ' disabled title="Duplicate class is available for placed source-level objects, not pasted project instances"' : '') + '>Duplicate class</button> ' + '<button id=ed_del>' + (e.added ? 'delete' : 'remove') + '</button>'
      + '<div class=h>Ctrl/Cmd-click other objects in the 3D view to select a group. Hold G + move mouse to drag the group together. Ctrl+C / Ctrl+V copies and pastes the group with relative spacing preserved.</div>'
      + (e.params.length ? '<details' + (regOpen || linkPick ? ' open' : '') + '><summary>registers</summary>' + regHtml + '<div class=h>Pointer-backed strings, dialogue/audio tables, sound links with play/pause previews, and music-bank resources are shown as linked data. Float, fixed-point angle, boolean, music-cue, mission-type, belt-lock, and RanxBlocker belt registers use typed controls; other numeric registers remain raw values with script-use hints where available. Linked object registers have a link... button: press it, then click the object to link to (same level; Esc cancels).</div></details>' : '')
      + scriptParameterRows(R, SI);

    triggerEditor.render(S, Viewer.sel, R);
    pathEditor.render(S, Viewer.sel, R);
    const g = id => +Viewer.$(id).value;
    for (const id of ['ed_x', 'ed_y', 'ed_z']) Viewer.$(id).onchange = () => setPos(R, [g('ed_x'), g('ed_y'), g('ed_z')]);
    Viewer.$('ed_w').onchange = () => setYaw(R, g('ed_w'));
    Viewer.$('ed_pt').onchange = () => setTilt(R, 'dp', g('ed_pt'));
    Viewer.$('ed_rl').onchange = () => setTilt(R, 'dr', g('ed_rl'));
    Viewer.$('ed_st').onchange = () => { S.dataset.st = g('ed_st'); };
    S.querySelectorAll('button[data-n]').forEach(b => {
      const t = b.dataset.n;
      if (t === 'L') { bindRotateStep(b, R, -15); return; }
      if (t === 'R') { bindRotateStep(b, R, 15); return; }
      b.onclick = () => {
        const s = +Viewer.$('ed_st').value || 1, ax = { X: 0, Y: 1, Z: 2 }[t[1]], v = [0, 0, 0];
        v[ax] = t[0] == '-' ? -s : s;
        nudge(...v);
      };
    });
    S.querySelectorAll('input[data-k]').forEach(i => i.onchange = () => setReg(R, +i.dataset.k, +i.value));
    S.querySelectorAll('input[data-wave-count-k]').forEach(i => i.onchange = () => setReg(R, +i.dataset.waveCountK, Math.max(0, Math.floor(Number(i.value) || 0))));
    S.querySelectorAll('input[data-float-k]').forEach(i => i.onchange = () => setReg(R, +i.dataset.floatK, floatToBits(+i.value)));
    S.querySelectorAll('input[data-angle-k]').forEach(i => i.onchange = () => setReg(R, +i.dataset.angleK, angleToBits(i.value)));
    S.querySelectorAll('input[data-bool-k]').forEach(i => i.onchange = () => setReg(R, +i.dataset.boolK, i.checked ? 1 : 0));
    S.querySelectorAll('[data-script-param]').forEach(i => i.onchange = () => {
      const [callOff, argIndex] = String(i.dataset.scriptParam || '').split(':').map(Number);
      const call = SI && SI.c && (SI.c.parameters || []).find(x => x.call === callOff), arg = call && call.args.find(x => x.index === argIndex);
      if (!arg) return;
      const uiKind = i.dataset.scriptParamKind || 'int';
      try {
        if (uiKind === 'sound' && String(i.value).startsWith('custom:')) {
          const customId = String(i.value).slice(7), asset = (getProject().audioAssets || {})[customId];
          if (!asset || !['WAVE','WAVS'].includes(asset.kind)) throw new Error('the selected imported sound is missing or has an unsupported bank type');
          const w = scriptSourceWad(R, SI), project = getProject();
          if (R.classClone) {
            const key = scriptOverrideKey(w, arg.source);
            R.classClone.soundOverrides = R.classClone.soundOverrides || {};
            R.classClone.soundOverrides[key] = { customId, kind: asset.kind };
            if (R.classClone.paramOverrides) delete R.classClone.paramOverrides[key];
          } else {
            project.scripts = project.scripts || {};
            const script = project.scripts[w] = project.scripts[w] || { blocks: {} }; script.sounds = script.sounds || {};
            script.sounds[String(arg.source.off)] = { customId, kind: asset.kind };
          }
          pruneUnusedAudioAssets(); update();
          if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'selected imported sound ' + asset.name + ' for ' + call.native + '. Save the project and build the paired .vol/.avl to apply it.';
          return;
        }
        if (uiKind === 'sound') {
          if (R.classClone) {
            const key = scriptOverrideKey(scriptSourceWad(R, SI), arg.source);
            if (R.classClone.soundOverrides) delete R.classClone.soundOverrides[key];
          } else {
            const w = scriptSourceWad(R, SI), script = getProject().scripts && getProject().scripts[w];
            if (script && script.sounds) { delete script.sounds[String(arg.source.off)]; if (!Object.keys(script.sounds).length) delete script.sounds; }
          }
          pruneUnusedAudioAssets();
        }
        const value = uiKind === 'bool' ? !!i.checked : Number(i.value);
        const message = applyScriptParameterEdits(R, SI, [{ source: arg.source, type: arg.type, kind, value, call, argIndex }]);
        update(); if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = message + '. Save the project to keep it; Build patched .vol to apply it.';
      } catch (error) { if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'script parameter edit failed: ' + (error && error.message || error); }
    });
    S.querySelectorAll('input[data-script-rgb]').forEach(i => i.onchange = () => {
      const callOff = Number(i.dataset.scriptRgb), call = SI && SI.c && (SI.c.parameters || []).find(x => x.call === callOff);
      if (!call || !/^#[0-9a-f]{6}$/i.test(i.value)) return;
      const rgb = [1, 3, 5].map(n => parseInt(i.value.slice(n, n + 2), 16));
      try {
        const requested = rgb.map((value, argIndex) => ({ source: call.args[argIndex].source, type: call.args[argIndex].type, kind: 'rgb', value, call, argIndex }));
        const message = applyScriptParameterEdits(R, SI, requested);
        update(); if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = message + '. Save the project to keep it; Build patched .vol to apply it.';
      } catch (error) { if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'RGB edit failed: ' + (error && error.message || error); }
    });
    S.querySelectorAll('select[data-music-k]').forEach(i => i.onchange = () => setReg(R, +i.dataset.musicK, +i.value));
    S.querySelectorAll('select[data-mission-type-k]').forEach(i => i.onchange = () => setReg(R, +i.dataset.missionTypeK, +i.value));
    S.querySelectorAll('select[data-belt-lock-k]').forEach(i => i.onchange = () => setReg(R, +i.dataset.beltLockK, +i.value));
    S.querySelectorAll('select[data-ranx-variant-offset-k]').forEach(i => i.onchange = () => setReg(R, +i.dataset.ranxVariantOffsetK, +i.value));
    S.querySelectorAll('[data-text-slot]').forEach(i => { const commit = () => { setText(R, +i.dataset.textOwner, +i.dataset.textSlot, i.value, i.dataset.textKind || 'data', i.dataset.textAllowEmpty === '1'); if (i.dataset.musicCueName === '1') update(); }; i.onchange = commit; });
    S.querySelectorAll('select[data-sound-slot]').forEach(i => i.onchange = () => {
      const option = Array.from(i.options || []).find(o => String(o.value) === String(i.value));
      const row = i.parentNode, button = row && row.querySelector ? row.querySelector('button[data-sound-preview]') : null;
      if (button) {
        if (previewAudio.button === button) stopPreview();
        const isCustom = String(i.value).startsWith('custom:');
        button.dataset.soundCustomId = isCustom ? String(i.value).slice(7) : '';
        const off = option && option.dataset ? option.dataset.bankOff : '';
        button.dataset.soundBankOff = isCustom ? '' : (off || '');
        button.disabled = isCustom ? !((getProject().audioAssets || {})[button.dataset.soundCustomId]) : !off;
        setPreviewButton(button, 'stopped');
      }
      if (String(i.value).startsWith('custom:')) setCustomSound(R, +i.dataset.soundOwner, +i.dataset.soundSlot, String(i.value).slice(7), i.dataset.soundOwnerKind || 'data');
      else setSound(R, +i.dataset.soundOwner, +i.dataset.soundSlot, +i.value, i.dataset.soundOwnerKind || 'data');
    });
    S.querySelectorAll('button[data-sound-preview]').forEach(b => b.onclick = () => togglePreview(b));
    // Script-parameter previews are nested inside expandable native-call rows.
    // Give them an explicit handler so the click never bubbles into row/summary
    // handlers and the browser gesture is passed directly to AudioContext.
    S.querySelectorAll('button[data-script-sound-preview]').forEach(b => b.onclick = event => {
      if (event) { event.preventDefault && event.preventDefault(); event.stopPropagation && event.stopPropagation(); }
      return togglePreview(b);
    });
    S.querySelectorAll('button[data-sound-import]').forEach(b => b.onclick = () => {
      const input = b.parentNode && b.parentNode.querySelector ? b.parentNode.querySelector('input[data-sound-import-file]') : null;
      if (input) input.click();
    });
    S.querySelectorAll('input[data-sound-import-file]').forEach(input => input.onchange = async () => {
      const file = input.files && input.files[0]; if (!file) return;
      try {
        const asset = await importCustomAudio(file, input.dataset.soundKind || 'WAVE');
        const project = getProject(); project.audioAssets = project.audioAssets || {}; project.audioAssets[asset.id] = asset;
        setCustomSound(R, +input.dataset.soundOwner, +input.dataset.soundSlot, asset.id, input.dataset.soundOwnerKind || 'data');
        update();
        if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'imported ' + asset.name + ' as ' + asset.kind + ' · ' + asset.sampleRate + ' Hz · ' + asset.channels + ' channel(s) · ' + (asset.samples / asset.sampleRate).toFixed(2) + ' s. Save the project to keep the imported sound.';
      } catch (error) {
        if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'audio import failed: ' + (error && error.message || error);
      } finally { input.value = ''; }
    });
    S.querySelectorAll('button[data-script-sound-import]').forEach(b => b.onclick = () => {
      const input = b.parentNode && b.parentNode.querySelector ? b.parentNode.querySelector('input[data-script-sound-import-file]') : null;
      if (input && !b.disabled) input.click();
    });
    S.querySelectorAll('input[data-script-sound-import-file]').forEach(input => input.onchange = async () => {
      const file = input.files && input.files[0]; if (!file) return;
      try {
        const kind = input.dataset.scriptSoundKind;
        if (!['WAVE','WAVS'].includes(kind)) throw new Error('select a resolved WAVE/WAVS sound first so its storage type can be retained');
        const asset = await importCustomAudio(file, kind);
        const project = getProject(); project.audioAssets = project.audioAssets || {}; project.audioAssets[asset.id] = asset;
        const w = input.dataset.scriptSoundWad, sourceOff = Number(input.dataset.scriptSoundSource);
        if (!w || !Number.isInteger(sourceOff) || sourceOff < 0) throw new Error('script sound source is no longer available');
        if (R.classClone) {
          const arg = (SI && SI.c && SI.c.parameters || []).flatMap(call => call.args || []).find(candidate => candidate.source && candidate.source.off === sourceOff);
          if (!arg) throw new Error('script sound parameter is no longer present');
          const key = scriptOverrideKey(w, arg.source);
          R.classClone.soundOverrides = R.classClone.soundOverrides || {};
          R.classClone.soundOverrides[key] = { customId: asset.id, kind: asset.kind };
          if (R.classClone.paramOverrides) delete R.classClone.paramOverrides[key];
        } else {
          project.scripts = project.scripts || {};
          const script = project.scripts[w] = project.scripts[w] || { blocks: {} }; script.sounds = script.sounds || {};
          script.sounds[String(sourceOff)] = { customId: asset.id, kind: asset.kind };
        }
        update();
        if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'imported ' + asset.name + ' as ' + asset.kind + ' · ' + asset.sampleRate + ' Hz · ' + asset.channels + ' channel(s) · ' + (asset.samples / asset.sampleRate).toFixed(2) + ' s. Save the project and build the paired .vol/.avl to apply the script sound.';
      } catch (error) {
        if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'script audio import failed: ' + (error && error.message || error);
      } finally { input.value = ''; }
    });
    S.querySelectorAll('button[data-music-import]').forEach(b => b.onclick = () => {
      const input = b.parentNode && b.parentNode.querySelector ? b.parentNode.querySelector('input[data-music-import-file]') : null;
      if (input && !b.disabled) input.click();
    });
    S.querySelectorAll('input[data-music-import-file]').forEach(input => input.onchange = async () => {
      const file = input.files && input.files[0]; if (!file) return;
      try {
        const asset = await importCustomAudio(file, input.dataset.musicKind || 'WAVS', { music: true });
        const project = getProject(); project.audioAssets = project.audioAssets || {}; project.audioAssets[asset.id] = asset;
        const target = WS(input.dataset.musicWad); target.music = target.music || {}; target.music[String(+input.dataset.musicBankOff)] = asset.id;
        update();
        if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'imported ' + asset.name + ' as ' + asset.kind + ' music · ' + asset.sampleRate + ' Hz · ' + asset.channels + ' channel(s) · ' + (asset.samples / asset.sampleRate).toFixed(2) + ' s. Rebuild ' + input.dataset.musicWad + ' with its paired .avl; cue names and existing MusicStart IDs remain unchanged.';
      } catch (error) {
        if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'music import failed: ' + (error && error.message || error);
      } finally { input.value = ''; }
    });
    S.querySelectorAll('button[data-music-reset]').forEach(b => b.onclick = () => {
      const target = WS(b.dataset.musicWad); if (target.music) delete target.music[String(+b.dataset.musicBankOff)];
      update();
      if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'restored the original music stream for ' + b.dataset.musicWad + '; rebuild the level and paired .avl to apply it.';
    });
    S.querySelectorAll('button[data-text-reset]').forEach(b => b.onclick = () => resetText(R, +b.dataset.textReset));
    S.querySelectorAll('button[data-sound-reset]').forEach(b => b.onclick = () => resetSound(R, +b.dataset.soundReset));
    S.querySelectorAll('button[data-lk]').forEach(b => b.onclick = () => startLink(+b.dataset.lk));
    S.querySelectorAll('button[data-lkr]').forEach(b => b.onclick = () => resetLink(R, +b.dataset.lkr));
    const dt = S.querySelector('details');
    if (dt) dt.ontoggle = () => { regOpen = dt.open; };
    Viewer.$('ed_cp').onclick = copy;
    Viewer.$('ed_ps').onclick = () => paste();
    const duplicateButton = Viewer.$('ed_dup'); if (duplicateButton) duplicateButton.onclick = duplicateClass;
    const dl = Viewer.$('ed_del');
    if (dl) dl.onclick = () => {
      if (R.custom) {
        const C = getProject().customModels && getProject().customModels[R.w];
        if (C && Array.isArray(C.instances)) C.instances = C.instances.filter(x => x && x.id !== R.custom.id);
        Viewer.sel = null; Viewer.refresh(); Viewer.inspect(null); update(); return;
      }
      const P = WS(R.w);
      if (R.e.added) {
        const rid = R.add && R.add.id;
        P.adds.splice(R.e.added - 1, 1);
        if (rid !== undefined) for (const x of [...P.adds, ...Object.values(P.mods)]) if (x.lk) x.lk = x.lk.filter(l => l[1] !== rid);
      } else {
        const g = getWad(R.w), rf = g ? EC.referrers(g.A, g.B, R.e.i).filter(o => !P.del.includes(o)) : [];
        // Include project-added optional links (not yet present in the source
        // LCS link table) in the deletion guard so a linked enemy cannot be
        // removed while an EnemyGenerator still points at it.
        const manualRefs = [];
        for (const [owner, edit] of Object.entries(P.mods || {})) {
          if (+owner === R.e.i || P.del.includes(+owner)) continue;
          for (const rg of edit.linkRegs || []) if ((edit.regs || {})[rg] === R.e.i) manualRefs.push('#' + owner + ' r' + rg);
        }
        for (let ai = 0; ai < (P.adds || []).length; ai++) {
          const add = P.adds[ai];
          for (const rg of add.linkRegs || []) if ((add.regs || {})[rg] === R.e.i) manualRefs.push('added #' + (add.id ?? ai + 1) + ' r' + rg);
        }
        if (rf.length || manualRefs.length) {
          Viewer.$('ed_sum').textContent = 'cannot remove #' + R.e.i + ': ' + rf.map(o => '#' + o).concat(manualRefs).join(', ') + ' link to it. Remove or change those first.';
          return;
        }
        P.del.push(R.e.i);
        delete P.mods[R.e.i];
      }
      Viewer.sel = null;
      Viewer.inspect(null);
      Viewer.refresh();
    };
  }

  // ---- manual link reassignment
  function startLink(k) {
    const R = Viewer.sel && rec(Viewer.sel);
    if (!R) return;
    linkPick = { L: Viewer.sel.L, i: R.e.i, k };
    Viewer.cv.style.cursor = 'crosshair';
    update();
    Viewer.$('ed_sum').textContent = 'r' + k + ' of ' + R.e.n + ' #' + R.e.i + ': click the object to link to (same level, Esc cancels)';
  }
  function endPick(msg) {
    linkPick = null;
    Viewer.cv.style.cursor = '';
    update();
    if (msg) Viewer.$('ed_sum').textContent = msg;
  }
  function finishLink(q) {
    const lp = linkPick;
    if (!lp) return;
    if (q.L !== lp.L) {
      Viewer.$('ed_sum').textContent = 'the target has to be in the same level (' + lp.L + '): click again, or Esc to cancel';
      return;
    }
    const src = Viewer.all.find(o => o.L === lp.L && o.i === lp.i), R = src && rec(src);
    if (!R) { endPick(); return; }
    const H = R.add || R.m, te = ent(q);
    H.lk = (H.lk || []).filter(l => l[0] !== lp.k);
    H.linkRegs = (H.linkRegs || []).filter(r => +r !== lp.k);
    if (te && te.added) {
      const T = WS(wadOf(q.L)).adds[te.added - 1];
      if (T.id === undefined) T.id = addMaxId() + 1;
      H.lk.push([lp.k, T.id]);
      delete H.regs[lp.k];
    } else {
      H.regs[lp.k] = q.i >>> 0;
      if (/^EnemyGenerators?$/i.test(R.e.n) && lp.k >= 1 && lp.k <= 20) H.linkRegs.push(lp.k);
    }
    const nm = q.displayName || q.n;
    linkPick = null;
    Viewer.cv.style.cursor = '';
    afterLink(lp.L, R.e.i);
    Viewer.$('ed_sum').textContent = 'r' + lp.k + ' of ' + R.e.n + ' #' + R.e.i + ' now links to #' + q.i + ' ' + nm;
  }
  function resetLink(R, k) {
    const H = R.add || R.m;
    H.lk = (H.lk || []).filter(l => l[0] !== k);
    H.linkRegs = (H.linkRegs || []).filter(r => +r !== k);
    delete H.regs[k];
    afterLink(Viewer.sel.L, R.e.i);
  }
  function afterLink(L, i) {
    Viewer.refresh();
    Viewer.sel = Viewer.all.find(o => o.L === L && o.i === i) || null;
    Viewer.inspect(Viewer.sel);
    update();
    Viewer.need = true;
  }

  const previousMouseUp = globalThis.onmouseup;
  globalThis.onmouseup = e => {
    if (linkPick && Viewer.mdown && Viewer.mdown.b == 0 && Math.hypot(e.clientX - Viewer.mdown.x, e.clientY - Viewer.mdown.y) < 4 && e.target === Viewer.cv) {
      const q = Viewer.nearest(e.clientX, e.clientY);
      Viewer.mdown = null;
      Viewer.drag = null;
      if (q) finishLink(q);
      return;
    }
    if (typeof previousMouseUp === 'function') previousMouseUp(e);
  };
  globalThis.addEventListener('keydown', e => { if (e.code === 'Escape' && linkPick) endPick('link pick cancelled'); });

  function duplicateClass() {
    if (!Viewer.sel) return;
    const R = rec(Viewer.sel);
    if (!R || R.custom || R.add) return;
    try {
      const g = getWad(R.w);
      if (!g || !g.A || !g.B) throw new Error('the source level is not loaded');
      const parsed = siWad(g.A, g.B), instance = parsed && parsed.instances[R.e.i];
      if (!instance || instance.cls < 0) throw new Error("could not resolve the placed object script class");
      const placedClass = parsed.classes[instance.cls];
      const sourceClass = R.classClone && R.classClone.sourceClass || placedClass.name;
      const baseClass = parsed.classes.find(c => c.name === sourceClass);
      if (!baseClass) throw new Error('the original source class is no longer present in this level');
      const sourceBlock = parsed.U(baseClass.off + 0x0c);
      const group = parsed.classes.filter(c => parsed.U(c.off + 0x0c) === sourceBlock).sort((a, b) => a.entry - b.entry);
      if (!group.length) throw new Error('the source class has no code-block group to duplicate');

      const P = WS(R.w), usedNames = new Set(parsed.classes.map(c => c.name));
      // A previous Duplicate class action may already have queued aliases that
      // are not present in the source WAD yet. Include those pending names so
      // successive duplicates cannot collide during the same project build.
      for (const op of P.classes || []) for (const variant of op.variants || []) if (variant && variant.alias) usedNames.add(String(variant.alias));
      let serial = 1, variants = [], aliases = null;
      for (;;) {
        const tryVariants = group.map((c, index) => {
          const clean = String(c.name || 'Class').replace(/[^A-Za-z0-9_]/g, '_') || 'Class';
          const suffix = '_' + serial + (index ? '_' + index : '');
          return { name: c.name, alias: ('DUP_' + clean.slice(0, Math.max(1, 46 - suffix.length)) + suffix) };
        });
        if (tryVariants.every(v => !usedNames.has(v.alias)) && new Set(tryVariants.map(v => v.alias)).size === tryVariants.length) {
          variants = tryVariants; aliases = Object.fromEntries(tryVariants.map(v => [v.name, v.alias])); break;
        }
        serial++; if (serial > 9999) throw new Error('could not allocate a unique class name');
      }
      const alias = aliases[sourceClass];
      const id = 'classdup_' + R.e.i + '_' + serial;
      const clone = {
        id, sourceWad: R.w, sourceClass, alias, variants,
        paramOverrides: {}, soundOverrides: {}
      };
      const inherited = R.classClone || null;
      const script = (getProject().scripts || {})[R.w] || {};
      const sourceInfo = Viewer.scr(Viewer.sel), calls = sourceInfo && sourceInfo.c && sourceInfo.c.parameters || [];
      for (const call of calls) {
        for (const arg of call.args || []) {
          if (!arg.source) continue;
          const isDirectLiteral = !!scriptLiteralInfo(arg.source, arg.type, arg.value);
          const isModelPointer = !!SCRIPT_MODEL_NATIVES[call.native] && arg.index === 0 && arg.valueKind === 'p' && arg.source.kind === 'ri32' && arg.source.relocated;
          const isSoundPointer = SCRIPT_SOUND_NATIVES.has(call.native) && arg.index === 0 && arg.valueKind === 'p' && arg.source.kind === 'ri32' && arg.source.relocated;
          if (!isDirectLiteral && !isModelPointer && !isSoundPointer) continue;
          const block = scriptSourceBlock(R.w, arg.source), key = block.p + ':' + block.index;
          const inheritedTokenRaw = inherited && inherited.paramOverrides ? inherited.paramOverrides[key] : undefined;
          // Treat the Step 230 null placeholder as absent when duplicating an
          // already-cloned object as well as when building its existing clone.
          const inheritedToken = inheritedTokenRaw == null || String(inheritedTokenRaw).trim().toLowerCase() === 'null' ? undefined : inheritedTokenRaw;
          // A newly duplicated class already contains the exact source bytecode.
          // Store only copy-on-write differences, not a snapshot of every literal.
          // Reassembling an untouched block is unnecessary and can make an otherwise
          // byte-identical clone fail when the formatter cannot express an unrelated
          // instruction in that block (for example, a decoded null operand).
          const sourceText = IA.fmtBlock(block.g.A, block.p, block.n, block.c.rel, null, IA.extTargets(block.c));
          const sourceItems = IA.parseBlockText(sourceText).items.filter(item => item.ln);
          const originalToken = sourceItems[block.index] && sourceItems[block.index].ln.ops[1];
          const currentToken = block.item && block.item.ln && block.item.ln.ops[1];
          const activeToken = inheritedToken !== undefined ? inheritedToken : currentToken;
          if (activeToken !== undefined && activeToken !== originalToken) clone.paramOverrides[key] = activeToken;
          if (isSoundPointer) {
            const prior = inherited && inherited.soundOverrides && inherited.soundOverrides[key];
            const globalSound = (script.sounds || {})[String(arg.source.off)];
            const sound = prior || globalSound;
            if (sound && sound.customId) clone.soundOverrides[key] = { customId: String(sound.customId), kind: sound.kind || (getProject().audioAssets || {})[sound.customId]?.kind || 'WAVE' };
          }
        }
      }

      R.m.classAlias = alias;
      R.m.classClone = clone;
      P.classes.push({
        cloneId: id,
        from: { w: R.w, name: sourceClass },
        variants,
        preserveExternalEvents: true
      });
      pruneUnusedAudioAssets();
      const selectedLevel = Viewer.sel.L, selectedIndex = R.e.i;
      // Refresh rebuilds Viewer.all from the project-backed level entities. Rebind
      // selection afterwards so the inspector and 3D labels immediately show the
      // new private class alias instead of retaining the stale pre-refresh object.
      Viewer.refresh();
      Viewer.sel = Viewer.all.find(e => e.L === selectedLevel && e.i === selectedIndex) || null;
      Viewer.inspect(Viewer.sel); update(); Viewer.need = true;
      if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'created unique script class ' + alias + ' for placed object #' + R.e.i + '; its direct parameters can now be edited independently. Build the level to apply the new class.';
    } catch (error) {
      if (Viewer.$('ed_sum')) Viewer.$('ed_sum').textContent = 'could not duplicate script class: ' + (error && error.message || error);
    }
  }

  const cloneEditMap = edits => Object.fromEntries(Object.entries(edits || {}).map(([k, v]) => [k, v && typeof v === 'object' ? { ...v } : v]));
  const cloneTriggerEdit = value => value ? { ty: value.ty, box: (value.box || []).slice(), poly: value.poly ? value.poly.slice() : null } : null;
  const clonePathEdit = value => Array.isArray(value) ? value.map(node => node.slice()) : null;
  function snapshotGroupItem(q) {
    const R = rec(q);
    if (!R) throw 'one of the selected objects is no longer editable';
    if (R.custom) {
      return {
        type: 'custom', fromWad: R.w, position: (R.custom.position || q.p || [0, 0, 0]).slice(),
        instance: { ...R.custom, position: (R.custom.position || q.p || [0, 0, 0]).slice(), rotation: (R.custom.rotation || [0, 0, 0]).slice(), scale: (R.custom.scale || [1, 1, 1]).slice() },
        identity: { kind: 'custom', wad: R.w, id: String(R.custom.id) }, selectionKey: 'custom|' + String(q.L) + '|' + String(q.customModelId)
      };
    }
    const H = R.add || R.m, from = R.add ? R.add.from : { w: R.w, i: R.e.i };
    const addList = (getProject().wads && getProject().wads[R.w] && getProject().wads[R.w].adds) || [];
    const addIndex = R.add ? addList.indexOf(R.add) : -1;
    return {
      type: 'native', ownerWad: R.w, at: R.w, from: { ...from }, position: (q.p || R.e.p || [0, 0, 0]).slice(),
      dy: H.dy || 0, dp: H.dp || 0, dr: H.dr || 0, regs: { ...(H.regs || {}) },
      linkRegs: (H.linkRegs || []).slice(), lk: (H.lk || []).map(link => link.slice()),
      texts: cloneEditMap(H.texts), sounds: cloneEditMap(H.sounds), trigger: cloneTriggerEdit(H.trigger),
      path: clonePathEdit(H.path), pathMap: H.pathMap ? H.pathMap.slice() : null,
      identity: R.add ? { kind: 'added', wad: R.w, id: R.add.id == null ? null : R.add.id, index: addIndex } : { kind: 'native', wad: R.w, index: R.e.i },
      selectionKey: String(q.L) + '#' + String(q.i)
    };
  }
  function copyGroupSelection() {
    const selected = Array.isArray(Viewer.selected) ? Viewer.selected : [];
    if (selected.length < 2) return false;
    const anchor = Viewer.sel && Viewer.sel.p ? Viewer.sel.p.slice() : selected[selected.length - 1].p.slice();
    const items = selected.map(snapshotGroupItem);
    clip = { group: true, anchor, primaryKey: Viewer.sel && (Viewer.sel.customModel ? 'custom|' + Viewer.sel.L + '|' + Viewer.sel.customModelId : Viewer.sel.L + '#' + Viewer.sel.i), items };
    pruneUnusedAudioAssets();
    Viewer.$('ed_sum').textContent = 'copied group of ' + items.length + ' object(s); relative spacing and positions will be preserved';
    return true;
  }

  function copy() {
    if (!Viewer.sel) return;
    if (copyGroupSelection()) return;
    const R = rec(Viewer.sel);
    if (!R) return;
    if (R.custom) {
      clip = { customModel: true, fromWad: R.w, instance: { ...R.custom, position: (R.custom.position || [0, 0, 0]).slice(), rotation: (R.custom.rotation || [0, 0, 0]).slice(), scale: (R.custom.scale || [1, 1, 1]).slice() } };
      Viewer.$('ed_sum').textContent = 'copied custom model placement ' + (R.custom.name || R.custom.assetId);
      return;
    }
    const H = R.add || R.m;
    const cloneEdits = edits => Object.fromEntries(Object.entries(edits || {}).map(([k, v]) => [k, v && typeof v === 'object' ? { ...v } : v]));
    clip = R.add
      ? { from: { ...R.add.from }, dy: R.add.dy || 0, dp: R.add.dp || 0, dr: R.add.dr || 0, regs: { ...R.add.regs }, linkRegs: (R.add.linkRegs || []).slice(), texts: cloneEdits(R.add.texts), sounds: cloneEdits(R.add.sounds), trigger: R.add.trigger && { ty: R.add.trigger.ty, box: R.add.trigger.box.slice(), poly: R.add.trigger.poly && R.add.trigger.poly.slice() }, path: R.add.path && R.add.path.map(n => n.slice()), pathMap: R.add.pathMap && R.add.pathMap.slice() }
      : { from: { w: R.w, i: R.e.i }, dy: R.m.dy || 0, dp: R.m.dp || 0, dr: R.m.dr || 0, regs: { ...R.m.regs }, linkRegs: (R.m.linkRegs || []).slice(), texts: cloneEdits(R.m.texts), sounds: cloneEdits(R.m.sounds), trigger: R.m.trigger && { ty: R.m.trigger.ty, box: R.m.trigger.box.slice(), poly: R.m.trigger.poly && R.m.trigger.poly.slice() }, path: R.m.path && R.m.path.map(n => n.slice()), pathMap: R.m.pathMap && R.m.pathMap.slice() };
    clip.lk = (H.lk || []).map(l => l.slice());
    clip.at = R.w;
    pruneUnusedAudioAssets();
    Viewer.$('ed_sum').textContent = 'copied ' + R.e.n;
  }
  function ground(mx, my, y) {
    const v = new Viewer.V3(mx / globalThis.innerWidth * 2 - 1, -(my / globalThis.innerHeight) * 2 + 1, .5)
      .unproject(Viewer.camera).sub(Viewer.camera.position).normalize();
    if (Math.abs(v.y) < 1e-3) return null;
    const t = (y - Viewer.camera.position.y) / v.y;
    if (t < 0 || t > 5000) return null;
    return Viewer.ggame(Viewer.camera.position.clone().addScaledVector(v, t));
  }
  function pasteGroup(at) {
    const targetLevel = Viewer.sel && Viewer.sel.L, targetWad = targetLevel && wadOf(targetLevel);
    if (!targetWad) throw new Error('select a loaded target level first');
    const anchor = Array.isArray(clip.anchor) ? clip.anchor : (clip.items[0] && clip.items[0].position) || [0, 0, 0];
    const targetOrigin = at || ground(mouse.x, mouse.y, Viewer.sel.p[1]) || [Viewer.sel.p[0] + 3, Viewer.sel.p[1], Viewer.sel.p[2] + 3];
    const delta = targetOrigin.map((value, axis) => value - (anchor[axis] || 0));
    const project = getProject(), nativeItems = clip.items.filter(item => item && item.type === 'native'), customItems = clip.items.filter(item => item && item.type === 'custom');
    // Validate every native source before writing any additions. This mirrors
    // the existing single-object cross-level copy checks.
    for (const item of nativeItems) {
      const sourceWad = item.from && item.from.w;
      if (!sourceWad) throw new Error('a selected object has no source LCS');
      const sourceLevel = sourceWad.replace(/\.LCS$/i, '');
      if (sourceLevel !== targetLevel) {
        const source = getWad(sourceWad);
        if (!source) throw new Error('source level ' + sourceWad + ' is not loaded');
        const e = srcEnt({ from: item.from });
        if (!e) throw new Error('source object ' + sourceWad + ' #' + item.from.i + ' is unavailable');
        const reason = ensureClass(targetWad, sourceWad, e.n);
        if (reason) throw new Error(e.n + ' cannot be copied into ' + targetWad + ': ' + reason);
        const bad = EC.prefabCheck(source.A, source.B, item.from.i);
        if (bad) throw new Error(bad);
      }
    }
    // Check all custom-model dependencies before creating any of the group.
    for (const item of customItems) {
      const source = project.customModels && project.customModels[item.fromWad];
      if (!source || !(source.assets || []).some(asset => asset && asset.id === item.instance.assetId)) {
        throw new Error('custom model asset ' + (item.instance && item.instance.assetId || '?') + ' is no longer available');
      }
    }

    let nextId = addMaxId();
    const nativeCopies = [], customCopies = [], idByIdentity = new Map();
    const identityKey = identity => {
      if (!identity) return null;
      if (identity.kind === 'native') return 'native|' + identity.wad + '|' + identity.index;
      if (identity.kind === 'added') return identity.id == null ? null : 'added|' + identity.wad + '|' + identity.id;
      return identity.kind === 'custom' ? 'custom|' + identity.wad + '|' + identity.id : null;
    };
    for (const item of nativeItems) {
      const record = {
        from: { ...item.from },
        p: item.position.map((value, axis) => r3(value + delta[axis])),
        dy: item.dy || 0, dp: item.dp || 0, dr: item.dr || 0,
        regs: { ...(item.regs || {}) }, linkRegs: (item.linkRegs || []).slice(), lk: (item.lk || []).map(link => link.slice()),
        texts: cloneEditMap(item.texts), sounds: cloneEditMap(item.sounds),
        trigger: cloneTriggerEdit(item.trigger), path: clonePathEdit(item.path), pathMap: item.pathMap ? item.pathMap.slice() : null,
        id: ++nextId
      };
      nativeCopies.push({ item, record, index: null });
      const key = identityKey(item.identity); if (key) idByIdentity.set(key, record.id);
    }
    // Custom placements keep their source assets in the project file; copy the
    // asset metadata into the destination level and give each placement a new ID.
    for (const item of customItems) {
      const source = project.customModels[item.fromWad], sourceAsset = (source.assets || []).find(asset => asset && asset.id === item.instance.assetId);
      const destination = project.customModels[targetWad] || (project.customModels[targetWad] = { assets: [], instances: [] });
      destination.assets = Array.isArray(destination.assets) ? destination.assets : [];
      destination.instances = Array.isArray(destination.instances) ? destination.instances : [];
      if (!destination.assets.some(asset => asset && asset.id === sourceAsset.id)) destination.assets.push({ ...sourceAsset });
      let id;
      do { id = 'cmi_group_' + Date.now().toString(36) + '_' + (++customPasteSeq).toString(36); }
      while (destination.instances.some(instance => instance && instance.id === id));
      const position = item.position.map((value, axis) => r3(value + delta[axis]));
      const instance = { ...item.instance, id, position, rotation: (item.instance.rotation || [0, 0, 0]).slice(), scale: (item.instance.scale || [1, 1, 1]).slice(), name: (item.instance.name || 'Custom model') + ' copy' };
      destination.instances.push(instance);
      customCopies.push({ item, id, instance });
      const key = identityKey(item.identity); if (key) idByIdentity.set(key, id);
    }

    // For source links whose target is also in the copied group, point the new
    // objects at the new copies. Cross-level external links are stripped just
    // like the existing one-object paste path; same-level links to unselected
    // existing additions are retained.
    for (const entry of nativeCopies) {
      const { item, record } = entry, sameLevel = String(item.at || item.ownerWad || item.from.w).toLowerCase() === String(targetWad).toLowerCase();
      if (!sameLevel) stripLinkRegs(record);
      const keptLinkRegs = [];
      for (const rg of item.linkRegs || []) {
        const targetIndex = Number(item.regs && item.regs[rg]);
        const mapped = idByIdentity.get('native|' + item.ownerWad + '|' + targetIndex);
        if (mapped != null) {
          record.lk = record.lk || []; record.lk.push([+rg, mapped]); delete record.regs[rg];
        } else if (sameLevel) keptLinkRegs.push(+rg);
      }
      record.linkRegs = keptLinkRegs;
      const linksByRegister = new Map();
      for (const [rg, oldId] of item.lk || []) {
        const mapped = idByIdentity.get('added|' + item.ownerWad + '|' + oldId);
        if (mapped != null) linksByRegister.set(+rg, mapped);
        else if (sameLevel) linksByRegister.set(+rg, oldId);
      }
      for (const [rg, targetId] of record.lk || []) if (!linksByRegister.has(+rg) && sameLevel) linksByRegister.set(+rg, targetId);
      record.lk = [...linksByRegister].map(([rg, targetId]) => [rg, targetId]);
      entry.index = pushAdds(targetWad, record, { deep: false });
    }

    Viewer.refresh();
    const created = [];
    const level = Viewer.D.find(candidate => candidate.id === targetLevel);
    for (const entry of nativeCopies) {
      const q = Viewer.all.find(candidate => candidate.L === targetLevel && candidate.added === entry.index + 1)
        || (level && Viewer.all.find(candidate => candidate.L === targetLevel && candidate.i === level.nb + entry.index));
      if (q) created.push(q);
    }
    for (const entry of customCopies) {
      const q = Viewer.all.find(candidate => candidate.L === targetLevel && candidate.customModel && candidate.customModelId === entry.id);
      if (q) created.push(q);
    }
    const primaryItemKey = clip.primaryKey;
    let primary = null;
    for (const entry of nativeCopies) if (primaryItemKey && entry.item.selectionKey === primaryItemKey) primary = Viewer.all.find(candidate => candidate.L === targetLevel && candidate.added === entry.index + 1) || null;
    if (!primary) for (const entry of customCopies) if (primaryItemKey && entry.item.selectionKey === primaryItemKey) primary = Viewer.all.find(candidate => candidate.L === targetLevel && candidate.customModel && candidate.customModelId === entry.id) || null;
    primary = primary || created[created.length - 1] || null;
    if (typeof Viewer.setSelection === 'function') Viewer.setSelection(created, primary);
    else Viewer.sel = primary;
    Viewer.inspect(Viewer.sel); update(); Viewer.need = true;
    Viewer.$('ed_sum').textContent = 'pasted group: ' + created.length + ' object(s) into ' + targetLevel + ' with original relative spacing preserved';
  }

  function paste(at) {
    if (!clip || !Viewer.sel) return;
    if (clip.group && Array.isArray(clip.items)) {
      try { pasteGroup(at); }
      catch (error) { Viewer.$('ed_sum').textContent = 'cannot paste group: ' + (error && error.message || error); }
      return;
    }
    const w = wadOf(Viewer.sel.L);
    if (clip.customModel) {
      try {
        if (!w) throw 'select a loaded target level first';
        const source = getProject().customModels && getProject().customModels[clip.fromWad];
        const sourceAsset = source && (source.assets || []).find(a => a && a.id === clip.instance.assetId);
        if (!sourceAsset) throw 'the copied custom model asset is no longer available';
        getProject().customModels = getProject().customModels || {};
        const dest = getProject().customModels[w] || (getProject().customModels[w] = { assets: [], instances: [] });
        dest.assets = Array.isArray(dest.assets) ? dest.assets : []; dest.instances = Array.isArray(dest.instances) ? dest.instances : [];
        if (!dest.assets.some(a => a.id === sourceAsset.id)) dest.assets.push({ ...sourceAsset });
        const origin = Viewer.sel.p || clip.instance.position || [0, 0, 0];
        const position = (at || ground(mouse.x, mouse.y, origin[1]) || [origin[0] + 3, origin[1], origin[2] + 3]).map(r3);
        let id; do { id = 'cmi_paste_' + Date.now().toString(36) + '_' + (++customPasteSeq).toString(36); } while (dest.instances.some(x => x.id === id));
        const inst = { ...clip.instance, id, position, rotation: (clip.instance.rotation || [0, 0, 0]).slice(), scale: (clip.instance.scale || [1, 1, 1]).slice(), name: (clip.instance.name || 'Custom model') + ' copy' };
        dest.instances.push(inst); Viewer.refresh();
        Viewer.sel = Viewer.all.find(o => o.customModel && o.customModelId === id) || null;
        Viewer.inspect(Viewer.sel); update(); Viewer.need = true;
        Viewer.$('ed_sum').textContent = 'pasted custom model ' + inst.name + ' at ' + position.map(v => v.toFixed(1)).join(', ');
      } catch (error) { Viewer.$('ed_sum').textContent = 'cannot paste custom model: ' + (error && error.message || error); }
      return;
    }
    const p = at || (() => {
      const sp = Viewer.sel.p, g = ground(mouse.x, mouse.y, Viewer.sel.p[1]);
      return g || [sp[0] + 3, sp[1], sp[2] + 3];
    })();
    const cloneEdits = edits => Object.fromEntries(Object.entries(edits || {}).map(([k, v]) => [k, v && typeof v === 'object' ? { ...v } : v]));
    const a = { from: { ...clip.from }, p: p.map(r3), dy: clip.dy, dp: clip.dp || 0, dr: clip.dr || 0, regs: { ...clip.regs }, linkRegs: (clip.linkRegs || []).slice(), texts: cloneEdits(clip.texts), sounds: cloneEdits(clip.sounds), trigger: clip.trigger && { ty: clip.trigger.ty, box: clip.trigger.box.slice(), poly: clip.trigger.poly && clip.trigger.poly.slice() }, path: clip.path && clip.path.map(n => n.slice()), pathMap: clip.pathMap && clip.pathMap.slice() };
    if (clip.at === w && ((clip.lk && clip.lk.length) || (clip.linkRegs && clip.linkRegs.length))) {
      if (clip.lk && clip.lk.length) a.lk = clip.lk.map(l => l.slice());
    } else stripLinkRegs(a);
    // Cross-level clones require the source class and its dependencies in the target level.
    try {
      const t = getWad(w), s = getWad(clip.from.w);
      if (clip.from.w.replace(/\.LCS$/i, '') !== w.replace(/\.LCS$/i, '')) {
        const n = srcEnt(a).n, why = ensureClass(w, clip.from.w, n);
        if (why) throw n + ' cannot be copied into ' + w + ': ' + why;
        const bad = EC.prefabCheck(s.A, s.B, a.from.i);
        if (bad) throw bad;
      }
    } catch (x) {
      Viewer.$('ed_sum').textContent = 'cannot paste: ' + x;
      return;
    }
    const pi = pushAdds(w, a);
    Viewer.refresh();
    const L = w.replace(/\.LCS$/i, ''), lv = Viewer.D.find(l => l.id === L);
    Viewer.sel = Viewer.all.find(o => o.L === L && o.i === lv.nb + pi);
    Viewer.inspect(Viewer.sel);
    update();
    Viewer.need = true;
  }

  globalThis.addEventListener('keydown', e => {
    const t = e.target && e.target.tagName;
    if (t === 'INPUT' || t === 'SELECT') return;
    if (e.code === 'KeyG') grab = true;
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyC') { copy(); e.preventDefault(); }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyV') { paste(); e.preventDefault(); }
  });
  globalThis.addEventListener('keyup', e => { if (e.code === 'KeyG') grab = false; });
  globalThis.addEventListener('pagehide', releasePreviewResources, { once: true });
  Viewer.cv.addEventListener('mousemove', e => {
    mouse = { x: e.clientX, y: e.clientY };
    if (grab && Viewer.sel && !Viewer.drag) {
      const primary = Viewer.sel, g = ground(e.clientX, e.clientY, primary.p[1]);
      if (g) {
        const delta = [g[0] - primary.p[0], 0, g[2] - primary.p[2]];
        if (Math.abs(delta[0]) + Math.abs(delta[2]) > 1e-5) {
          const targets = Array.isArray(Viewer.selected) && Viewer.selected.length ? Viewer.selected : [primary];
          setPositionsBatch(targets, item => [item.p[0] + delta[0], item.p[1] + delta[1], item.p[2] + delta[2]]);
        }
      }
    }
  });

  return {
    update,
    ent,
    rec,
    setPosition: (q, p) => { const R = rec(q); if (R) setPos(R, p); },
    moveSelection: delta => nudge(+delta[0] || 0, +delta[1] || 0, +delta[2] || 0),
    rotateSelection: (deltaDegrees, axis = 'yaw') => rotateSelectionByAxis(Viewer.selected, deltaDegrees, axis),
    deleteSelection: () => deleteGroupSelection(Viewer.selected),
    setGroupRegister: (k, v) => applyGroupRegister(Viewer.selected, k, v),
    groupRegisterInfo: () => groupRegisterInfo(Viewer.selected),
    setYaw: (q, deg) => { const R = rec(q); if (R) setYaw(R, deg); },
    setRegister: (q, k, v) => { const R = rec(q); if (R) setReg(R, k, v); },
    setTrigger: (q, trigger) => { const R = rec(q); if (R) setTrigger(R, trigger); },
    setPath: (q, path, pathMap) => { const R = rec(q); if (R) setPath(R, path, pathMap); },
    copy,
    paste,
    ground,
    cancelLinkPick: () => { if (linkPick) endPick('link pick cancelled'); }
  };
}
