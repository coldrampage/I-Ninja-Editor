// Sounds panel: browse every registered WAVE/WAVS bank in a loaded level,
// preview its PCA stream, and replace that bank in place with project audio.
// The bank descriptor remains at its original LCS offset (including GUID/name),
// while the matching .PCA stream is rebuilt in the paired .avl.
import { decodeXboxAdpcm, encodeXboxAdpcm } from './audio-preview.js?v=step38-music-preview-replacement';

export function installSoundPanel({ Viewer, EC, getProject, getWad, volOf, avlOk, getAudioPca, onChange = () => {} }) {
  const $ = id => document.getElementById(id);
  const panel = document.createElement('div');
  panel.id = 'sd_panel';
  panel.style.cssText = 'position:fixed;left:262px;bottom:10px;width:590px;max-height:82vh;overflow:auto;background:#1b1e24f5;border:1px solid #444;padding:7px;display:none;z-index:22;font-size:12px;box-shadow:0 4px 24px #0009';
  panel.innerHTML = '<b>Sounds</b> <span class=h>preview and replace individual WAVE/WAVS sound banks</span> <button id=sd_x style="float:right">x</button><br>'
    + '<select id=sd_w style="width:100%;margin:5px 0"></select>'
    + '<div style="display:flex;gap:5px;margin-bottom:5px"><input id=sd_q type=text placeholder="search sound name…" style="flex:1;min-width:0"><select id=sd_kind><option value=all>WAVE + WAVS<option value=WAVE>WAVE (resident)<option value=WAVS>WAVS (streamed)</select></div>'
    + '<div id=sd_info class=h style="margin:2px 0 5px"></div>'
    + '<div id=sd_list style="display:flex;flex-direction:column;gap:3px;max-height:390px;overflow:auto;border:1px solid #333;padding:4px;background:#11151a"></div>'
    + '<div id=sd_sel class=h style="margin-top:6px;white-space:pre-wrap">Select a sound bank to preview or replace it.</div>'
    + '<div style="display:flex;gap:5px;margin-top:5px"><button id=sd_play disabled>▶ preview</button> <button id=sd_replace disabled>replace audio…</button> <button id=sd_revert disabled>revert original</button></div>'
    + '<input id=sd_file type=file accept="audio/*,.wav" style="display:none">'
    + '<div id=sd_status class=h style="margin-top:5px;white-space:pre-wrap"></div>'
    + '<div class=h style="margin-top:7px;border-top:1px solid #393f48;padding-top:5px">Sound effects are listed from each level’s registered WAVE/WAVS banks; MusicPlayerBank AMPC cues remain in the music controls. Audio bytes live in the matching .PCA inside its .avl. Replacements preserve the original bank identity and storage type. Legacy wsmp loop metadata is preserved unchanged; shorter replacements may need in-game loop verification.</div>';
  document.body.appendChild(panel);

  let rows = [], current = null, currentButton = null;
  let audioContext = null, audioSource = null, playbackToken = 0;
  const audioBuffers = new Map();
  const align = value => Math.ceil(value / 0x800) * 0x800;
  const hex = value => '0x' + Number(value >>> 0).toString(16).padStart(8, '0');
  const esc = value => Viewer.esc(String(value == null ? '' : value));

  function randomHex(bytes = 12) {
    if (!globalThis.crypto || typeof globalThis.crypto.getRandomValues !== 'function') throw new Error('secure random IDs are unavailable in this browser');
    const data = new Uint8Array(bytes); globalThis.crypto.getRandomValues(data);
    return Array.from(data, x => x.toString(16).padStart(2, '0')).join('');
  }
  function bytesToBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x6000) binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + 0x6000)));
    return btoa(binary);
  }
  function base64ToBytes(text) {
    if (typeof text !== 'string' || !text) throw new Error('the imported sound has no ADPCM data');
    const binary = atob(text), bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  function projectWad(w) {
    const P = getProject(); P.wads = P.wads || {};
    const record = P.wads[w] = P.wads[w] || { vol: volOf(w) || null, mods: {}, adds: [], del: [], music: {}, sounds: {} };
    record.mods = record.mods || {}; record.adds = Array.isArray(record.adds) ? record.adds : [];
    record.del = Array.isArray(record.del) ? record.del : []; record.music = record.music || {}; record.sounds = record.sounds || {};
    return record;
  }
  function replacementFor(w, off) {
    const id = getProject().wads && getProject().wads[w] && getProject().wads[w].sounds && getProject().wads[w].sounds[String(off)];
    return id ? { id: String(id), asset: (getProject().audioAssets || {})[String(id)] || null } : null;
  }
  function bankRows(w) {
    const g = getWad(w); if (!g || !g.A || !g.B) return [];
    const S = EC.SrcCtx(g.A, g.B), out = [], handleCounts = new Map(), musicBanks = new Set();
    for (const [handleOff, handleType] of S.res) if (handleType === 0x115) {
      const bankOff = S.U(handleOff); handleCounts.set(bankOff, (handleCounts.get(bankOff) || 0) + 1);
    }
    // MusicPlayerBank owns AMPC cue banks, which already have their dedicated
    // music replacement UI. Keep those cues out of the sound-effects list.
    for (const instance of S.w.instances || []) {
      if (S.w.classes[instance.cls]?.name !== 'MusicPlayerBank' || !instance.init) continue;
      try {
        const init = S.U(instance.init), ampcOff = init ? S.U(init) : 0;
        if (!ampcOff) continue;
        for (const cue of EC.ampcTracks(S, ampcOff).tracks || []) musicBanks.add(cue.bankOff);
      } catch (_) { /* an unresolved music bank is not a replacement candidate here */ }
    }
    for (const [off, type] of S.res) {
      if (type !== 0x113 || musicBanks.has(off)) continue;
      const info = EC.bankInfo(g.A, off), bank = EC.parseBank(g.A, off), riff = EC.riffChunks(g.A, off);
      if (!info || !bank || !riff || !['WAVE', 'WAVS'].includes(info.kind)) continue;
      const fmt = riff.chunks['fmt '] && riff.chunks['fmt '][0];
      const fact = riff.chunks.fact && riff.chunks.fact[0];
      const wsmp = riff.chunks.wsmp && riff.chunks.wsmp[0];
      if (!fmt || fmt.n < 20) continue;
      const d = new DataView(g.A.buffer, g.A.byteOffset, g.A.byteLength);
      const formatTag = d.getUint16(fmt.at, true), channels = d.getUint16(fmt.at + 2, true), sampleRate = d.getUint32(fmt.at + 4, true);
      const bits = d.getUint16(fmt.at + 14, true), blockAlign = d.getUint16(fmt.at + 12, true);
      const samples = fact && fact.n >= 4 ? d.getUint32(fact.at, true) : Number(bank.samples || 0);
      const handleCount = handleCounts.get(off) || 0;
      const name = String(bank.name || '').trim() || ('sound @' + hex(off));
      const edit = replacementFor(w, off);
      out.push({ wad: w, off, kind: info.kind, info, bank, name, samples, channels, sampleRate, bits, blockAlign, formatTag,
        handleCount, hasWsmp: !!wsmp, wsmpBytes: wsmp ? wsmp.n : 0, replace: edit, supported: formatTag === 0x0069 && (channels === 1 || channels === 2) && bits === 4 && blockAlign === 36 * channels && samples > 0 && sampleRate >= 8000 && sampleRate <= 48000 });
    }
    out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }) || a.off - b.off);
    return out;
  }
  function status(text) { const host = $('sd_status'); if (host) host.textContent = text || ''; }
  function select(item) {
    const changed = (!current && !!item) || (!!current && !item) || (!!current && !!item && (current.wad !== item.wad || current.off !== item.off));
    if (changed && (audioSource || currentButton)) stopPreview();
    if (currentButton) setButton(currentButton, false);
    currentButton = null; current = item || null;
    if (!item) {
      $('sd_sel').textContent = 'Select a sound bank to preview or replace it.';
      $('sd_play').disabled = $('sd_replace').disabled = $('sd_revert').disabled = true;
      return;
    }
    const replacement = item.replace;
    const asset = replacement && replacement.asset;
    const avlReady = !!(avlOk && avlOk(volOf(item.wad)));
    $('sd_sel').textContent = item.name + '\n' + item.kind + ' bank @' + hex(item.off) + ' · ' + item.channels + ' channel(s) · ' + item.sampleRate + ' Hz · ' + (item.samples / item.sampleRate).toFixed(2) + ' s · ' + item.handleCount + ' registered handle(s)'
      + (replacement ? '\nProject replacement: ' + (asset ? asset.name + ' (' + asset.sampleRate + ' Hz, ' + asset.channels + ' ch, ' + (asset.samples / asset.sampleRate).toFixed(2) + ' s)' : 'missing imported asset — re-import it') : '\nUsing original game audio')
      + '\nBank-level replacement: existing references remain attached to this bank offset.'
      + (item.hasWsmp ? '\nLegacy wsmp sample-loop metadata is present and will be preserved byte-for-byte; its units are not consistent across retail banks, so it is not recalculated.' + (asset && Number(asset.samples) < item.samples ? '\nWarning: this replacement is shorter than the original. Check this sound’s looping in-game because the original wsmp data is retained.' : '') : '')
      + (!avlReady && !(asset && asset.adpcm) ? '\nLoad the paired ' + String(volOf(item.wad) || '').replace(/\.vol$/i, '') + '.avl to preview or replace this sound.' : '');
    $('sd_play').disabled = !item.supported || !(avlReady || (asset && asset.adpcm));
    $('sd_play').textContent = '▶ preview';
    $('sd_replace').disabled = !avlReady || !item.supported;
    $('sd_replace').title = !avlReady ? 'Load the matching .avl before replacing audio' : !item.supported ? 'Only valid Xbox IMA ADPCM WAVE/WAVS banks can be replaced' : 'Replace this sound bank with an audio file';
    $('sd_revert').disabled = !replacement;
  }
  function setButton(button, playing, loading = false) {
    if (!button) return;
    button.textContent = loading ? '…' : playing ? 'Ⅱ' : '▶';
    button.title = loading ? 'Loading audio preview' : playing ? 'Pause audio preview' : 'Play audio preview';
  }
  function stopPreview() {
    playbackToken++;
    const oldSource = audioSource, oldButton = currentButton;
    audioSource = null; currentButton = null;
    if (oldSource) { oldSource.onended = null; try { oldSource.stop(); } catch (_) {} }
    if (oldButton) setButton(oldButton, false);
  }
  async function ensureAudioContext() {
    const Audio = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Audio) throw new Error('audio preview is not supported by this browser');
    if (!audioContext) audioContext = new Audio();
    if (audioContext.state === 'suspended' && typeof audioContext.resume === 'function') await audioContext.resume();
    return audioContext;
  }
  async function bufferFor(item, context) {
    const edit = replacementFor(item.wad, item.off), asset = edit && edit.asset;
    const key = asset ? 'custom|' + edit.id : item.wad + '|' + item.off;
    if (audioBuffers.has(key)) return audioBuffers.get(key);
    let bytes, channels, samples, sampleRate;
    if (asset) {
      bytes = base64ToBytes(asset.adpcm); channels = +asset.channels; samples = +asset.samples; sampleRate = +asset.sampleRate;
    } else {
      if (typeof getAudioPca !== 'function') throw new Error('load the matching .avl to preview this sound');
      const g = getWad(item.wad), source = await getAudioPca(item.wad);
      if (!g || !source || !(source.pca instanceof Uint8Array)) throw new Error('the paired PCA stream is unavailable');
      const fmt = EC.riffChunks(g.A, item.off)?.chunks?.['fmt ']?.[0];
      const fact = EC.riffChunks(g.A, item.off)?.chunks?.fact?.[0];
      if (!fmt) throw new Error('the sound has no readable Xbox ADPCM format record');
      const d = new DataView(g.A.buffer, g.A.byteOffset, g.A.byteLength);
      channels = d.getUint16(fmt.at + 2, true); sampleRate = d.getUint32(fmt.at + 4, true);
      samples = fact && fact.n >= 4 ? d.getUint32(fact.at, true) : item.samples;
      const streamAt = (item.kind === 'WAVE' ? 0 : align(source.h78)) + item.info.off;
      if (item.info.len <= 0 || streamAt < 0 || streamAt + item.info.len > source.pca.length) throw new Error('the sound stream falls outside its .PCA');
      bytes = source.pca.subarray(streamAt, streamAt + item.info.len);
    }
    if ((channels !== 1 && channels !== 2) || !Number.isInteger(samples) || samples < 1 || !Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 48000) throw new Error('unsupported audio metadata');
    if (samples > sampleRate * 180 || samples * channels * 4 > 64 * 1024 * 1024) throw new Error('sound exceeds the three-minute preview or memory limit');
    const audio = context.createBuffer(channels, samples, sampleRate);
    const destinations = Array.from({ length: channels }, (_, ch) => audio.getChannelData(ch));
    decodeXboxAdpcm(bytes, channels, samples, destinations);
    audioBuffers.set(key, audio);
    return audio;
  }
  async function togglePreview(item, button) {
    if (currentButton === button && audioSource) { stopPreview(); return; }
    stopPreview();
    const token = playbackToken + 1; playbackToken = token; currentButton = button; setButton(button, false, true);
    try {
      const context = await ensureAudioContext(), buffer = await bufferFor(item, context);
      if (token !== playbackToken || currentButton !== button) return;
      const source = context.createBufferSource(); source.buffer = buffer; source.connect(context.destination);
      source.onended = () => { if (token === playbackToken && audioSource === source) { audioSource = null; currentButton = null; setButton(button, false); } };
      audioSource = source; setButton(button, true); source.start(0);
    } catch (error) {
      if (token === playbackToken) { stopPreview(); status('Preview failed: ' + (error && error.message || error)); }
    }
  }
  async function importAudio(file, kind) {
    if (!file || typeof file.arrayBuffer !== 'function') throw new Error('choose an audio file');
    if (Number.isFinite(file.size) && file.size > 64 * 1024 * 1024) throw new Error('source audio file exceeds the 64 MiB import limit');
    const context = await ensureAudioContext();
    const decoded = await context.decodeAudioData((await file.arrayBuffer()).slice(0));
    const channels = decoded.numberOfChannels, sampleRate = Math.round(decoded.sampleRate), samples = decoded.length;
    if (channels !== 1 && channels !== 2) throw new Error('sound imports must be mono or stereo');
    if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 48000) throw new Error('sample rate must be between 8,000 and 48,000 Hz');
    if (!Number.isInteger(samples) || samples < 1 || samples > sampleRate * 180) throw new Error('sound must be no longer than three minutes');
    if (samples * channels * 4 > 96 * 1024 * 1024) throw new Error('decoded audio exceeds the temporary import-memory limit');
    const pcm = Array.from({ length: channels }, (_, ch) => new Float32Array(decoded.getChannelData(ch)));
    const adpcm = encodeXboxAdpcm(pcm);
    if (adpcm.length > 12 * 1024 * 1024) throw new Error('encoded sound exceeds the 12 MiB per-file limit');
    const id = randomHex(12), stem = String(file.name || 'imported').replace(/\.[^.]*$/, '').normalize('NFKD').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 22) || 'imported';
    return { id, name: String(file.name || 'imported audio').slice(0, 120), bankName: 'custom_' + stem + '_' + id.slice(0, 6) + '.wav', guid: randomHex(16), kind, sampleRate, channels, samples, isMusic: false, adpcm: bytesToBase64(adpcm), bytes: adpcm.length };
  }
  function draw() {
    if (audioSource || currentButton) stopPreview();
    const w = $('sd_w').value, query = String($('sd_q').value || '').toLowerCase().trim(), kind = $('sd_kind').value;
    if (!w) { rows = []; $('sd_info').textContent = 'Load a level .vol to browse its sound banks.'; $('sd_list').innerHTML = '<div class=h>No levels loaded.</div>'; select(null); return; }
    rows = bankRows(w);
    const volume = volOf(w), ready = !!(avlOk && avlOk(volume));
    $('sd_info').textContent = rows.length + ' WAVE/WAVS sound-effect bank(s) in ' + w + ' (MusicPlayerBank cues excluded) · ' + (ready ? 'paired ' + String(volume || '').replace(/\.vol$/i, '') + '.avl loaded' : 'paired ' + String(volume || '').replace(/\.vol$/i, '') + '.avl not loaded — preview/replacement unavailable');
    const visible = rows.filter(item => (kind === 'all' || item.kind === kind) && (!query || item.name.toLowerCase().includes(query) || hex(item.off).includes(query)));
    const host = $('sd_list'); host.innerHTML = '';
    if (!visible.length) { const empty = document.createElement('div'); empty.className = 'h'; empty.textContent = rows.length ? 'No sound banks match this filter.' : 'No registered WAVE/WAVS sound banks were found in this level.'; host.appendChild(empty); }
    for (const item of visible) {
      const row = document.createElement('div'); row.style.cssText = 'display:flex;align-items:center;gap:6px;padding:5px;border:1px solid #303944;background:#171c23';
      const detail = document.createElement('div'); detail.style.cssText = 'flex:1;min-width:0';
      const title = document.createElement('div'); title.style.cssText = 'font-weight:bold;overflow-wrap:anywhere'; title.textContent = item.name; detail.appendChild(title);
      const meta = document.createElement('div'); meta.className = 'h'; meta.textContent = item.kind + ' · ' + (item.sampleRate ? item.sampleRate.toLocaleString() + ' Hz · ' : '') + item.channels + ' ch · ' + (item.samples && item.sampleRate ? (item.samples / item.sampleRate).toFixed(2) + ' s · ' : '') + hex(item.off) + ' · ' + item.handleCount + ' handle(s)'; detail.appendChild(meta);
      const replacement = item.replace;
      const badge = document.createElement('div'); badge.className = 'h'; badge.style.cssText = 'color:' + (replacement ? '#fc6' : '#8a9') + ';font-size:10px'; badge.textContent = (replacement ? (replacement.asset ? 'project replacement' : 'missing project audio') : 'original') + (item.hasWsmp ? ' · wsmp loop data' : ''); detail.appendChild(badge);
      row.appendChild(detail);
      const play = document.createElement('button'); play.textContent = '▶'; play.title = !item.supported ? 'Preview unavailable: unsupported sound format' : 'Play this sound'; play.disabled = !item.supported || !(ready || (replacement && replacement.asset && replacement.asset.adpcm)); play.onclick = event => { event.preventDefault(); event.stopPropagation(); togglePreview(item, play); }; row.appendChild(play);
      const replace = document.createElement('button'); replace.textContent = 'replace…'; replace.disabled = !ready || !item.supported; replace.title = !ready ? 'Load the paired .avl first' : !item.supported ? 'Unsupported sound descriptor' : 'Replace this sound'; replace.onclick = () => { select(item); $('sd_file').click(); }; row.appendChild(replace);
      row.style.borderColor = current && current.wad === item.wad && current.off === item.off ? '#68a' : '#303944';
      row.onclick = () => select(item);
      host.appendChild(row);
    }
    if (current && current.wad === w) {
      const refreshed = rows.find(x => x.off === current.off); select(refreshed || null);
    } else select(null);
  }
  function refreshLevels() {
    const names = [...new Set((Viewer.files || []).filter(f => /\.LCS$/i.test(f.name || '') && !/FAIL/i.test(f.name || '')).map(f => f.name))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const selectedLevel = Viewer.sel && Viewer.D && Viewer.D.find(level => level.id === Viewer.sel.L);
    const keep = $('sd_w').value || (selectedLevel && selectedLevel.LCS && selectedLevel.LCS.name) || '';
    $('sd_w').innerHTML = names.map(name => '<option value="' + esc(name) + '">' + esc(name) + '</option>').join('');
    if (names.includes(keep)) $('sd_w').value = keep;
    return names;
  }
  function openPanel() {
    panel.style.display = 'block';
    refreshLevels();
    draw();
  }

  $('sd_x').onclick = () => { stopPreview(); panel.style.display = 'none'; };
  $('sd_w').onchange = () => { stopPreview(); current = null; draw(); };
  $('sd_q').oninput = draw;
  $('sd_kind').onchange = draw;
  $('sd_play').onclick = () => { if (current) togglePreview(current, $('sd_play')); };
  $('sd_replace').onclick = () => { if (current && !$('sd_replace').disabled) $('sd_file').click(); };
  $('sd_revert').onclick = () => {
    if (!current) return;
    stopPreview(); const P = projectWad(current.wad); delete P.sounds[String(current.off)];
    const keep = current; audioBuffers.delete('custom|' + (keep.replace && keep.replace.id)); draw();
    $('sd_status').textContent = 'Restored ' + keep.name + ' to its original audio. Build the patched .vol and paired .avl to apply the change.';
    onChange();
  };
  $('sd_file').onchange = async event => {
    const file = event.target.files && event.target.files[0]; event.target.value = '';
    if (!file || !current) return;
    const target = current;
    try {
      if (!(avlOk && avlOk(volOf(target.wad)))) throw new Error('load the matching .avl before replacing a sound');
      const asset = await importAudio(file, target.kind);
      const P = projectWad(target.wad); getProject().audioAssets = getProject().audioAssets || {};
      getProject().audioAssets[asset.id] = asset; P.sounds[String(target.off)] = asset.id;
      audioBuffers.clear(); draw();
      $('sd_status').textContent = 'Replaced ' + target.name + ' with ' + asset.name + ' as ' + asset.kind + ' · ' + asset.sampleRate + ' Hz · ' + asset.channels + ' channel(s) · ' + (asset.samples / asset.sampleRate).toFixed(2) + ' s. Save the project and build ' + target.wad + ' with its paired .avl.' + (target.hasWsmp ? '\nThe original wsmp sample-loop metadata was preserved byte-for-byte and not rescaled.' + (asset.samples < target.samples ? '\nWarning: the replacement is shorter than the original; check looping in-game.' : '') : '');
      onChange();
    } catch (error) { $('sd_status').textContent = 'Sound replacement failed: ' + (error && error.message || error); }
  };
  Viewer.$('ed_sd').onclick = () => { if (panel.style.display === 'none') openPanel(); else { stopPreview(); panel.style.display = 'none'; } };
  return { refresh: () => { if (panel.style.display !== 'none') { refreshLevels(); draw(); } }, syncFromProject: () => { audioBuffers.clear(); if (panel.style.display !== 'none') { refreshLevels(); draw(); } }, close() { stopPreview(); panel.style.display = 'none'; } };
}
