// Small, pure helpers for the prefab source-archive fallback flow.
// A loose LCS is not a substitute for its original containing VOL when the
// favourite records which clean VOL it came from.
const key = value => String(value || '').trim().toLowerCase();

export function findLoadedSourceWad(files, wadName, requiredVolume = null) {
  const wadKey = key(wadName), volumeKey = key(requiredVolume);
  if (!wadKey) return null;
  return (files || []).find(file => file && file.buf && key(file.name) === wadKey
    && (!volumeKey || key(file.vol) === volumeKey)) || null;
}

export function missingSourceWads(wants, files) {
  return [...(wants || [])]
    .filter(([wadName, requirement]) => !findLoadedSourceWad(files, wadName, requirement && requirement.vol));
}

// The full game-folder picker is only for missing WAD/VOL data. When the VOL
// is already present and just its paired AVL is absent, a targeted AVL picker
// is the less surprising fallback.
export function sourceArchivePrompt({ missingWadCount = 0, missingAvlCount = 0, hasDirectoryHandle = false, hasSourceVolumeFiles = false } = {}) {
  if (missingWadCount > 0 && !hasDirectoryHandle && !hasSourceVolumeFiles) return 'folder';
  if (missingAvlCount > 0 && !hasDirectoryHandle) return 'avl';
  return 'none';
}
