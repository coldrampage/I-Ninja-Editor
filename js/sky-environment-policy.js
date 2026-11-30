// Volume-specific defaults for clean standalone base/donor selection.
// A selected donor's paired LCS is also the only optional sky source.
const VOLUME_POLICIES = Object.freeze({
  '10.vol': Object.freeze({ cleanDonorLcm: '10-20.LCM', note: 'Existing safe clean donor; choose a sky-bearing donor explicitly when a copied sky is wanted.' }),
  '20.vol': Object.freeze({ cleanDonorLcm: '20-00.LCM', note: 'Step 152 in-game-confirmed matching base and sky donor.' }),
  '30.vol': Object.freeze({ cleanDonorLcm: '30-17.LCM', note: 'Existing in-game-confirmed clean donor; 30-17 has no paired sky, so choose 30-00.LCM when its Forest Skydome is wanted.' }),
  // 40-00 is the correct retail Mountain Gorge donor/source pair. Its 7,132
  // KD nodes are valid; parser cap is raised in Step 176. Exclude custom 40-78.
  '40.vol': Object.freeze({ cleanDonorLcm: '40-00.LCM', note: 'User-tested matching retail Mountain Gorge base and sky donor; 40-01/40-11 are intentionally skyless; custom 40-78 and broken manual 40-66 are excluded from the default donor policy.' }),
  // The user confirmed that a 50-00 donor + 50-00 sky with no Fog works in-game.
  '50.vol': Object.freeze({ cleanDonorLcm: '50-00.LCM', note: 'User-confirmed matching 50-00 base and sky donor; Fog is not copied.' }),
  // 70-01 is a user-confirmed working matching donor/source pair. 70-06
  // backgroundfaded is a special boxing-level backdrop and is not a generic sky.
  '70.vol': Object.freeze({ cleanDonorLcm: '70-01.LCM', note: 'User-confirmed matching 70-01 base and sky donor; 70-06 is a special backdrop.' })
});

function volumeKey(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return '';
  return text.endsWith('.vol') ? text : text + '.vol';
}
function getSkyVolumePolicy(volume) {
  return VOLUME_POLICIES[volumeKey(volume)] || null;
}
function preferredCleanDonorLcm(volume) {
  return getSkyVolumePolicy(volume)?.cleanDonorLcm || '';
}

export { VOLUME_POLICIES, getSkyVolumePolicy, preferredCleanDonorLcm };
