// Resolve one automatic sky from the currently loaded stream list.
// The first loaded stream is the preferred source because game levels normally
// place their sky object in the initial stream. Later streams are only a fallback
// when that first stream has no sky marker. Ambiguous CustomSkydome sets retain
// the previously displayed sky rather than selecting an arbitrary instance.
export function resolveLoadedSceneSky(levels = []) {
  const loaded = Array.isArray(levels) ? levels.filter(Boolean) : [];
  if (!loaded.length) return { kind: 'none', count: 0 };

  const markers = level => (Array.isArray(level?.ents) ? level.ents : [])
    .filter(entity => entity && /^(?:CustomSkydome|SkydomeBlank)$/i.test(String(entity.n || '')));
  const first = markers(loaded[0]);
  const blank = first.find(entity => /^SkydomeBlank$/i.test(String(entity.n || '')));
  if (blank) return { kind: 'blank', levelId: loaded[0].id, streamIndex: 0, entity: blank };

  const firstDomes = first.filter(entity => /^CustomSkydome$/i.test(String(entity.n || '')));
  if (firstDomes.length === 1) {
    return {
      kind: 'custom',
      levelId: loaded[0].id,
      streamIndex: 0,
      entity: firstDomes[0],
      descriptor: Number(firstDomes[0].params?.[0]?.v)
    };
  }
  if (firstDomes.length > 1) return { kind: 'ambiguous', count: firstDomes.length, levelId: loaded[0].id, streamIndex: 0 };

  const later = loaded.slice(1).flatMap((level, offset) => markers(level).map(entity => ({ level, entity, streamIndex: offset + 1 })));
  const laterBlanks = later.filter(row => /^SkydomeBlank$/i.test(String(row.entity.n || '')));
  const laterDomes = later.filter(row => /^CustomSkydome$/i.test(String(row.entity.n || '')));
  if (laterBlanks.length && !laterDomes.length) {
    return { kind: 'blank', levelId: laterBlanks[0].level.id, streamIndex: laterBlanks[0].streamIndex, entity: laterBlanks[0].entity };
  }
  if (laterDomes.length === 1 && !laterBlanks.length) {
    const row = laterDomes[0];
    return {
      kind: 'custom',
      levelId: row.level.id,
      streamIndex: row.streamIndex,
      entity: row.entity,
      descriptor: Number(row.entity.params?.[0]?.v)
    };
  }
  if (laterDomes.length || laterBlanks.length) {
    return { kind: 'ambiguous', count: laterDomes.length + laterBlanks.length, levelId: loaded[0].id, streamIndex: 0 };
  }
  return { kind: 'none', count: 0, levelId: loaded[0].id, streamIndex: 0 };
}
