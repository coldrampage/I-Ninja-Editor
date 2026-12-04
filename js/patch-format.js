// Versioned distributable I-Ninja mod-patch container.
// Format v1 is a stored ZIP containing manifest.json and project.json. The
// project document carries all current editable operations and embedded assets;
// clean retail archives are deliberately never copied into the package.

export const PATCH_FORMAT_ID = 'ininja-mod-patch';
export const PATCH_FORMAT_VERSION = 1;
export const PATCH_FILE_EXTENSION = '.ininjapatch';
export const MAX_PATCH_FILE_BYTES = 512 * 1024 * 1024;

const encoder = new TextEncoder();

function asBytes(value) {
  if (typeof value === 'string') return encoder.encode(value);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError('ZIP entry data must be a string, ArrayBuffer or byte array');
}

function concatBytes(parts) {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const output = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  const data = asBytes(bytes);
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = crcTable[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// Portable SHA-256 fallback for browsers where Web Crypto is unavailable
// (notably some file:// deployments). Web Crypto is preferred when present.
const SHA256_K = new Uint32Array([
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
]);

function sha256Fallback(input) {
  const source = asBytes(input), bitLength = source.length * 8;
  if (!Number.isSafeInteger(bitLength)) throw new RangeError('data is too large for SHA-256 length encoding');
  const highBits = Math.floor(bitLength / 0x100000000), lowBits = bitLength >>> 0;
  const h = new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);
  const w = new Uint32Array(64), rotr = (x, n) => (x >>> n) | (x << (32 - n));
  const processBlock = (view, offset) => {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15], y = w[i - 2];
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a,b,c,d,e,f,g,hh] = h;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
  };

  // Process complete blocks directly from the original view. Only the final
  // one or two padded blocks are allocated, which matters for large retail VOLs.
  const completeLength = source.length - (source.length % 64);
  const sourceView = new DataView(source.buffer, source.byteOffset, completeLength);
  for (let offset = 0; offset < completeLength; offset += 64) processBlock(sourceView, offset);
  const tailLength = source.length - completeLength;
  const paddedTailLength = tailLength < 56 ? 64 : 128;
  const tail = new Uint8Array(paddedTailLength);
  tail.set(source.subarray(completeLength));
  tail[tailLength] = 0x80;
  const tailView = new DataView(tail.buffer);
  tailView.setUint32(paddedTailLength - 8, highBits, false);
  tailView.setUint32(paddedTailLength - 4, lowBits, false);
  for (let offset = 0; offset < paddedTailLength; offset += 64) processBlock(tailView, offset);
  return [...h].map(value => value.toString(16).padStart(8, '0')).join('');
}

export async function sha256Hex(input) {
  const bytes = asBytes(input);
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    try {
      const digest = await subtle.digest('SHA-256', bytes);
      return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
    } catch (error) {
      // Fall through to the portable implementation when Web Crypto rejects
      // the buffer (for example, due to a restricted runtime context).
    }
  }
  return sha256Fallback(bytes);
}

function dosDateTime(date) {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return {time, day};
}

// ZIP method 0 (stored) keeps the format dependency-free and ensures no game
// archive is mistaken for a patch payload. ZIP64 is intentionally not emitted.
export function makeStoredZip(entries, createdAt = new Date()) {
  if (!Array.isArray(entries) || !entries.length) throw new Error('ZIP package must contain at least one entry');
  if (entries.length > 0xffff) throw new RangeError('ZIP package has too many entries');
  const names = new Set(), locals = [], centrals = [];
  let offset = 0;
  const {time, day} = dosDateTime(createdAt);
  for (const entry of entries) {
    if (!entry || typeof entry.name !== 'string' || !entry.name || entry.name.startsWith('/') || entry.name.includes('\\') || entry.name.split('/').some(part => part === '..' || part === '.')) {
      throw new Error('ZIP entry has an unsafe path');
    }
    if (names.has(entry.name)) throw new Error('ZIP package contains duplicate entry ' + entry.name);
    names.add(entry.name);
    const filename = encoder.encode(entry.name), bytes = asBytes(entry.data);
    if (bytes.length > 0xffffffff || offset > 0xffffffff) throw new RangeError('ZIP64 is not supported by this patch format version');
    const checksum = crc32(bytes);
    const local = new Uint8Array(30 + filename.length), localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true); localView.setUint16(4, 20, true);
    localView.setUint16(6, 0, true); localView.setUint16(8, 0, true);
    localView.setUint16(10, time, true); localView.setUint16(12, day, true);
    localView.setUint32(14, checksum, true); localView.setUint32(18, bytes.length, true); localView.setUint32(22, bytes.length, true);
    localView.setUint16(26, filename.length, true); localView.setUint16(28, 0, true); local.set(filename, 30);
    locals.push(local, bytes);

    const central = new Uint8Array(46 + filename.length), centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true); centralView.setUint16(4, 20, true); centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0, true); centralView.setUint16(10, 0, true);
    centralView.setUint16(12, time, true); centralView.setUint16(14, day, true);
    centralView.setUint32(16, checksum, true); centralView.setUint32(20, bytes.length, true); centralView.setUint32(24, bytes.length, true);
    centralView.setUint16(28, filename.length, true); centralView.setUint16(30, 0, true); centralView.setUint16(32, 0, true);
    centralView.setUint16(34, 0, true); centralView.setUint16(36, 0, true); centralView.setUint32(38, 0, true); centralView.setUint32(42, offset, true);
    central.set(filename, 46); centrals.push(central);
    offset += local.length + bytes.length;
  }
  const centralDirectory = concatBytes(centrals), end = new Uint8Array(22), endView = new DataView(end.buffer);
  if (offset > 0xffffffff || centralDirectory.length > 0xffffffff) throw new RangeError('ZIP64 is not supported by this patch format version');
  endView.setUint32(0, 0x06054b50, true); endView.setUint16(8, entries.length, true); endView.setUint16(10, entries.length, true);
  endView.setUint32(12, centralDirectory.length, true); endView.setUint32(16, offset, true); endView.setUint16(20, 0, true);
  return concatBytes([...locals, centralDirectory, end]);
}

function decodeUtf8(bytes, label) {
  try { return new TextDecoder('utf-8', {fatal: true}).decode(bytes); }
  catch (error) { throw new Error(label + ' is not valid UTF-8'); }
}

// Read only the intentionally small ZIP subset written by makeStoredZip.
// Rejecting deflate, descriptors, ZIP64, extra fields and trailing data keeps
// the importer deterministic and avoids needing a third-party archive parser.
export function readStoredZip(input) {
  const bytes = asBytes(input);
  if (bytes.byteLength < 22) throw new Error('patch ZIP is too short');
  if (bytes.byteLength > MAX_PATCH_FILE_BYTES) throw new Error('patch file exceeds the 512 MiB import limit');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let endOffset = -1;
  const scanStart = Math.max(0, bytes.byteLength - 22 - 0xffff);
  for (let at = bytes.byteLength - 22; at >= scanStart; at--) {
    if (view.getUint32(at, true) === 0x06054b50) { endOffset = at; break; }
  }
  if (endOffset < 0) throw new Error('patch ZIP has no end-of-central-directory record');
  const disk = view.getUint16(endOffset + 4, true), centralDisk = view.getUint16(endOffset + 6, true);
  const diskEntries = view.getUint16(endOffset + 8, true), entryCount = view.getUint16(endOffset + 10, true);
  const centralSize = view.getUint32(endOffset + 12, true), centralOffset = view.getUint32(endOffset + 16, true);
  const commentLength = view.getUint16(endOffset + 20, true);
  if (disk !== 0 || centralDisk !== 0 || diskEntries !== entryCount) throw new Error('multi-disk ZIP files are not supported');
  if (entryCount < 1 || entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) throw new Error('empty or ZIP64 patch archives are not supported');
  if (commentLength !== 0 || endOffset + 22 + commentLength !== bytes.byteLength) throw new Error('patch ZIP comments, trailing or truncated data are not supported');
  if (centralOffset + centralSize !== endOffset) throw new Error('patch ZIP central directory bounds are invalid');

  const entries = new Map(), localRanges = [];
  let centralAt = centralOffset;
  for (let index = 0; index < entryCount; index++) {
    if (centralAt + 46 > endOffset || view.getUint32(centralAt, true) !== 0x02014b50) throw new Error('patch ZIP central directory is malformed');
    const versionNeeded = view.getUint16(centralAt + 6, true), flags = view.getUint16(centralAt + 8, true);
    const method = view.getUint16(centralAt + 10, true), checksum = view.getUint32(centralAt + 16, true);
    const compressedSize = view.getUint32(centralAt + 20, true), uncompressedSize = view.getUint32(centralAt + 24, true);
    const nameLength = view.getUint16(centralAt + 28, true), extraLength = view.getUint16(centralAt + 30, true);
    const entryCommentLength = view.getUint16(centralAt + 32, true), startDisk = view.getUint16(centralAt + 34, true);
    const localOffset = view.getUint32(centralAt + 42, true);
    const recordEnd = centralAt + 46 + nameLength + extraLength + entryCommentLength;
    if (!nameLength || recordEnd > endOffset) throw new Error('patch ZIP contains an incomplete central-directory entry');
    if (versionNeeded > 20 || flags !== 0 || method !== 0 || extraLength !== 0 || entryCommentLength !== 0 || startDisk !== 0) {
      throw new Error('patch ZIP uses an unsupported compression, flag, extension or disk feature');
    }
    if (compressedSize !== uncompressedSize || compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error('patch ZIP contains an invalid or ZIP64 entry size');
    }
    const name = decodeUtf8(bytes.subarray(centralAt + 46, centralAt + 46 + nameLength), 'patch ZIP entry name');
    if (!name || name.startsWith('/') || name.includes('\\') || name.includes(':') || name.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('patch ZIP contains an unsafe entry path');
    }
    if (entries.has(name)) throw new Error('patch ZIP contains duplicate entry ' + name);
    if (localOffset + 30 > centralOffset || view.getUint32(localOffset, true) !== 0x04034b50) throw new Error('patch ZIP local file header is invalid for ' + name);
    const localVersion = view.getUint16(localOffset + 4, true), localFlags = view.getUint16(localOffset + 6, true);
    const localMethod = view.getUint16(localOffset + 8, true), localCrc = view.getUint32(localOffset + 14, true);
    const localCompressed = view.getUint32(localOffset + 18, true), localUncompressed = view.getUint32(localOffset + 22, true);
    const localNameLength = view.getUint16(localOffset + 26, true), localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength, dataEnd = dataStart + uncompressedSize;
    if (localVersion > 20 || localFlags !== flags || localMethod !== method || localCrc !== checksum ||
        localCompressed !== compressedSize || localUncompressed !== uncompressedSize || localExtraLength !== 0 || localNameLength !== nameLength) {
      throw new Error('patch ZIP local and central headers disagree for ' + name);
    }
    if (dataStart > centralOffset || dataEnd > centralOffset) throw new Error('patch ZIP entry data is out of bounds for ' + name);
    const localName = decodeUtf8(bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength), 'patch ZIP local entry name');
    if (localName !== name) throw new Error('patch ZIP local entry name does not match its directory record');
    const data = bytes.subarray(dataStart, dataEnd);
    if (crc32(data) !== checksum) throw new Error('patch ZIP CRC check failed for ' + name);
    entries.set(name, data);
    localRanges.push({start: localOffset, end: dataEnd, name});
    centralAt = recordEnd;
  }
  if (centralAt !== endOffset) throw new Error('patch ZIP central directory contains unexpected data');
  localRanges.sort((a, b) => a.start - b.start);
  let localEnd = 0;
  for (const range of localRanges) {
    if (range.start !== localEnd) throw new Error('patch ZIP contains gaps, overlaps or unindexed local data');
    localEnd = range.end;
  }
  if (localEnd !== centralOffset) throw new Error('patch ZIP local data does not end at the central directory');
  return entries;
}

function safeBaseArchive(record) {
  if (!record || typeof record !== 'object') throw new Error('patch base archive entry is invalid');
  const name = String(record.name || '');
  if (!/^[A-Za-z0-9._-]+\.(?:vol|avl)$/i.test(name)) throw new Error('patch base archive has an invalid name: ' + name);
  const type = record.type === 'audio-volume' ? 'audio-volume' : record.type === 'volume' ? 'volume' : '';
  if (!type || (type === 'volume' && !/\.vol$/i.test(name)) || (type === 'audio-volume' && !/\.avl$/i.test(name))) throw new Error('patch base archive type does not match ' + name);
  const sizeBytes = Number(record.sizeBytes), sha256 = String(record.sha256 || '').toLowerCase();
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) throw new Error('patch base archive has an invalid size: ' + name);
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('patch base archive has no valid SHA-256 identity: ' + name);
  if (record.requiredByWads != null && (!Array.isArray(record.requiredByWads) || record.requiredByWads.some(value => typeof value !== 'string' || value.length > 128))) {
    throw new Error('patch base archive has invalid WAD requirement labels: ' + name);
  }
  const pairedWith = record.pairedWith == null ? null : String(record.pairedWith);
  if (type === 'audio-volume' && (!pairedWith || !/^[A-Za-z0-9._-]+\.vol$/i.test(pairedWith))) throw new Error('patch audio archive has no valid paired VOL: ' + name);
  if (type === 'volume' && pairedWith) throw new Error('patch VOL must not declare a paired archive: ' + name);
  return {
    name, type, sizeBytes, sha256,
    ...(pairedWith ? {pairedWith} : {}),
    requiredByWads: [...new Set((record.requiredByWads || []).map(String))].sort()
  };
}

function safeRequirements(requirements = {}) {
  const wads = Array.isArray(requirements.wads) ? requirements.wads : [];
  return {
    wads: wads.map(record => ({
      name: String(record.name || ''), role: record.role === 'source' ? 'source' : 'target',
      volume: record.volume ? String(record.volume) : null,
      fingerprint: record.fingerprint && typeof record.fingerprint === 'object' ? {
        ...(record.fingerprint.A != null ? {A: String(record.fingerprint.A)} : {}),
        ...(record.fingerprint.B != null ? {B: String(record.fingerprint.B)} : {})
      } : null,
      uses: [...new Set((record.uses || []).map(String))].sort(),
      classes: [...new Set((record.classes || []).map(String))].sort(),
      avlRequired: record.avlRequired == null ? null : !!record.avlRequired
    })).sort((a, b) => a.role.localeCompare(b.role) || a.name.localeCompare(b.name)),
    volumes: [...new Set((requirements.volumes || []).map(String))].sort()
  };
}

function parseJsonEntry(bytes, label) {
  try { return JSON.parse(decodeUtf8(bytes, label)); }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error(label + ' contains invalid JSON: ' + error.message);
    throw error;
  }
}

function safeProjectVolumeName(name, label = 'patch dependency') {
  const value = String(name || '');
  if (!/^[A-Za-z0-9._-]+\.vol$/i.test(value)) throw new Error(label + ' has an invalid VOL name: ' + value);
  return value;
}

function volumeForProjectWad(wadName, record, project) {
  if (record && record.vol) return safeProjectVolumeName(record.vol, 'project WAD ' + wadName);
  const prefix = (String(wadName || '').match(/^(\d+)-/) || [])[1];
  if (!prefix) throw new Error('patch project dependency ' + wadName + ' does not identify its base VOL');
  const keys = Object.keys(project.vols || {});
  const candidates = [prefix + '.vol', prefix.padStart(2, '0') + '.vol'];
  return safeProjectVolumeName(keys.find(key => candidates.some(candidate => key.toLowerCase() === candidate.toLowerCase())) || candidates[1], 'project WAD ' + wadName);
}

function validateRequirements(requirements) {
  if (!requirements || typeof requirements !== 'object' || Array.isArray(requirements)) throw new Error('patch manifest requirements are missing or invalid');
  const wads = requirements.wads == null ? [] : requirements.wads;
  const volumes = requirements.volumes == null ? [] : requirements.volumes;
  if (!Array.isArray(wads) || !Array.isArray(volumes)) throw new Error('patch manifest WAD and volume requirements must be arrays');
  for (const record of wads) {
    if (!record || typeof record !== 'object' || Array.isArray(record) || !/^[A-Za-z0-9._-]{1,120}\.(?:LCS|LCM)$/i.test(String(record.name || ''))) {
      throw new Error('patch manifest contains an invalid WAD requirement');
    }
    if (record.role !== 'source' && record.role !== 'target') throw new Error('patch manifest contains an invalid WAD dependency role');
    if (record.volume != null) safeProjectVolumeName(record.volume, 'manifest WAD ' + record.name);
    if (record.avlRequired != null && typeof record.avlRequired !== 'boolean') throw new Error('patch manifest contains an invalid AVL requirement for ' + record.name);
    for (const field of ['uses', 'classes']) if (record[field] != null && (!Array.isArray(record[field]) || record[field].some(value => typeof value !== 'string' || value.length > 160))) {
      throw new Error('patch manifest contains invalid ' + field + ' for ' + record.name);
    }
  }
  for (const volume of volumes) safeProjectVolumeName(volume, 'manifest volume requirement');
  return {wads, volumes};
}

function requiredArchiveNames(project, requirements) {
  const requiredVolumes = new Set(), requiredAvls = new Map();
  const addWad = (name, record, role) => {
    if (record && record.requiredForBuild === false) return;
    const volume = volumeForProjectWad(name, record, project);
    requiredVolumes.add(volume.toLowerCase());
    const needsAvl = role === 'source' ? !record || record.avlRequired !== false : !!(record && record.avlRequired === true);
    if (needsAvl) requiredAvls.set(volume.replace(/\.vol$/i, '.avl').toLowerCase(), volume);
  };
  const dependencies = project.dependencies && typeof project.dependencies === 'object' ? project.dependencies : {};
  for (const [name, record] of Object.entries(dependencies.sources || {})) addWad(name, record, 'source');
  for (const [name, record] of Object.entries(dependencies.targets || {})) addWad(name, record, 'target');
  for (const [volume, record] of Object.entries(dependencies.volumes || {})) {
    if (!record || record.requiredForBuild !== false) requiredVolumes.add(safeProjectVolumeName(volume, 'project standalone-volume dependency').toLowerCase());
  }
  for (const record of requirements.wads) {
    const volume = record.volume || volumeForProjectWad(record.name, null, project);
    requiredVolumes.add(volume.toLowerCase());
    const needsAvl = record.role === 'source' ? record.avlRequired !== false : record.avlRequired === true;
    if (needsAvl) requiredAvls.set(volume.replace(/\.vol$/i, '.avl').toLowerCase(), volume);
  }
  for (const volume of requirements.volumes) requiredVolumes.add(volume.toLowerCase());
  return {requiredVolumes, requiredAvls};
}

export function validatePatchProjectArchiveCoverage(project, baseArchives, requirements) {
  const archives = baseArchives.map(safeBaseArchive), archiveByName = new Map();
  for (const archive of archives) {
    const key = archive.name.toLowerCase();
    if (archiveByName.has(key)) throw new Error('patch manifest contains duplicate base archive ' + archive.name);
    archiveByName.set(key, archive);
  }
  for (const archive of archives.filter(item => item.type === 'audio-volume')) {
    const paired = archiveByName.get(archive.pairedWith.toLowerCase());
    if (!paired || paired.type !== 'volume') throw new Error('patch AVL ' + archive.name + ' has no matching base VOL ' + archive.pairedWith);
    if (archive.name.replace(/\.avl$/i, '').toLowerCase() !== archive.pairedWith.replace(/\.vol$/i, '').toLowerCase()) {
      throw new Error('patch AVL ' + archive.name + ' does not match its paired VOL name');
    }
  }
  const safeReqs = validateRequirements(requirements), needed = requiredArchiveNames(project, safeReqs);
  for (const volume of needed.requiredVolumes) {
    const archive = archiveByName.get(volume);
    if (!archive || archive.type !== 'volume') throw new Error('patch is missing the required clean base VOL ' + volume);
  }
  for (const [avl, volume] of needed.requiredAvls) {
    const archive = archiveByName.get(avl);
    if (!archive || archive.type !== 'audio-volume' || archive.pairedWith.toLowerCase() !== volume.toLowerCase()) {
      throw new Error('patch is missing the required paired clean base AVL ' + avl + ' for ' + volume);
    }
  }
  return true;
}

// Validate and extract a Step 239-compatible patch. The file is treated as
// untrusted input: only two exact paths, bounded stored entries, CRCs, project
// digest, manifest structure and dependency coverage are accepted.
export async function readPatchPackage(input) {
  const entries = readStoredZip(input);
  if (entries.size !== 2 || !entries.has('manifest.json') || !entries.has('project.json')) {
    throw new Error('patch must contain exactly manifest.json and project.json');
  }
  const manifestBytes = entries.get('manifest.json'), projectBytes = entries.get('project.json');
  if (manifestBytes.byteLength > 8 * 1024 * 1024) throw new Error('patch manifest is larger than the supported limit');
  const manifest = parseJsonEntry(manifestBytes, 'patch manifest');
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('patch manifest is not a JSON object');
  if (manifest.format !== PATCH_FORMAT_ID) throw new Error('file is not an I-Ninja mod patch');
  if (manifest.formatVersion !== PATCH_FORMAT_VERSION) throw new Error('patch format version ' + manifest.formatVersion + ' is not supported (this editor supports version ' + PATCH_FORMAT_VERSION + ')');
  if (!manifest.app || manifest.app.name !== 'I-Ninja Editor' || typeof manifest.app.version !== 'string') throw new Error('patch manifest does not identify an I-Ninja Editor build');
  if (typeof manifest.name !== 'string' || !manifest.name.trim() || manifest.name.length > 200) throw new Error('patch manifest has an invalid mod name');
  if (!manifest.project || manifest.project.path !== 'project.json' || manifest.project.app !== 'ininja-editor') throw new Error('patch manifest project descriptor is invalid');
  const schemaVersion = Number(manifest.project.schemaVersion), projectSize = Number(manifest.project.sizeBytes);
  const projectHash = String(manifest.project.sha256 || '').toLowerCase();
  if (!Number.isInteger(schemaVersion) || schemaVersion < 1 || !Number.isSafeInteger(projectSize) || projectSize <= 0 || projectSize > MAX_PATCH_FILE_BYTES || !/^[0-9a-f]{64}$/.test(projectHash)) {
    throw new Error('patch manifest project identity is invalid');
  }
  if (projectBytes.byteLength !== projectSize) throw new Error('patch project payload size does not match the manifest');
  if (await sha256Hex(projectBytes) !== projectHash) throw new Error('patch project payload SHA-256 check failed');
  const project = parseJsonEntry(projectBytes, 'patch project');
  if (!project || typeof project !== 'object' || Array.isArray(project) || project.app !== 'ininja-editor') throw new Error('patch payload is not an I-Ninja Editor project');
  const actualSchemaVersion = Number.isInteger(Number(project.v)) && Number(project.v) > 0 ? Number(project.v) : 1;
  if (actualSchemaVersion !== schemaVersion) throw new Error('patch project schema version does not match its manifest');
  if (!manifest.packageNotes || manifest.packageNotes.payloadModel !== 'editable-project-recipe' || manifest.packageNotes.retailArchivesIncluded !== false) {
    throw new Error('patch package payload model is not supported or claims to include retail archives');
  }
  if (!Array.isArray(manifest.baseArchives)) throw new Error('patch manifest base archive list is invalid');
  const requirements = validateRequirements(manifest.requirements);
  const baseArchives = manifest.baseArchives.map(safeBaseArchive);
  validatePatchProjectArchiveCoverage(project, baseArchives, requirements);
  return {manifest, project, baseArchives, requirements, byteLength: asBytes(input).byteLength};
}

// Resolve archive bytes separately from parsing the container: the editor can
// supply already-loaded clean archives or files from a user-granted game
// folder. No archive is registered/applied until every identity has passed.
export async function verifyPatchBaseArchives(baseArchives, resolveArchive) {
  if (!Array.isArray(baseArchives) || typeof resolveArchive !== 'function') throw new TypeError('base archive verification requires an archive list and resolver');
  const verified = [];
  for (const record of baseArchives) {
    const raw = await resolveArchive(record);
    if (!raw) throw new Error('required clean base archive ' + record.name + ' could not be read');
    const bytes = asBytes(raw);
    if (bytes.byteLength !== record.sizeBytes) throw new Error('base archive ' + record.name + ' has a different size from the patch requirement');
    if (await sha256Hex(bytes) !== record.sha256) throw new Error('base archive ' + record.name + ' does not match this patch; use the exact clean game version');
    verified.push({record, bytes});
  }
  return verified;
}

export async function createPatchPackage({
  project, baseArchives = [], requirements = {}, appVersion = '1.1.9',
  name = 'I-Ninja mod', createdUtc = new Date().toISOString()
} = {}) {
  if (!project || typeof project !== 'object' || Array.isArray(project) || project.app !== 'ininja-editor') {
    throw new Error('cannot export a patch without a valid I-Ninja Editor project');
  }
  const projectText = JSON.stringify(project, null, 2);
  if (typeof projectText !== 'string') throw new Error('project could not be serialised');
  const projectBytes = encoder.encode(projectText);
  const archives = baseArchives.map(safeBaseArchive);
  const uniqueArchives = new Set();
  for (const archive of archives) {
    const key = archive.type + ':' + archive.name.toLowerCase();
    if (uniqueArchives.has(key)) throw new Error('patch package contains duplicate base archive ' + archive.name);
    uniqueArchives.add(key);
  }
  archives.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
  const manifest = {
    format: PATCH_FORMAT_ID,
    formatVersion: PATCH_FORMAT_VERSION,
    app: {name: 'I-Ninja Editor', version: String(appVersion)},
    name: String(name || 'I-Ninja mod'),
    createdUtc: new Date(createdUtc).toISOString(),
    project: {
      path: 'project.json', app: 'ininja-editor', schemaVersion: Number(project.v) || 1,
      sizeBytes: projectBytes.length, sha256: await sha256Hex(projectBytes)
    },
    baseArchives: archives,
    requirements: safeRequirements(requirements),
    packageNotes: {
      payloadModel: 'editable-project-recipe',
      retailArchivesIncluded: false,
      assets: 'Current project assets are embedded in project.json. No source VOL or AVL is distributed.'
    }
  };
  const manifestBytes = encoder.encode(JSON.stringify(manifest, null, 2));
  const bytes = makeStoredZip([
    {name: 'manifest.json', data: manifestBytes},
    {name: 'project.json', data: projectBytes}
  ], new Date(createdUtc));
  if (bytes.byteLength > MAX_PATCH_FILE_BYTES) throw new Error('mod project is larger than the 512 MiB patch v1 import limit; remove unused embedded assets before exporting');
  return {bytes, manifest, projectBytes};
}
