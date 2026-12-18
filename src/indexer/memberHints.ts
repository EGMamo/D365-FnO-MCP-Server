import { maxTypoEdits, nameWords, osaDistance } from './fuzzyNames.js';

/**
 * The member names closest to one that does not exist, for a "did you mean" on a miss: names sharing most of
 * its CamelCase words first (createPostalAddress -> createOrUpdatePostalAddress), then near typos
 * (initFromCustTabel -> initFromCustTable). Names sharing too little are left out, so an empty list means
 * nothing is close.
 */
export function closestMemberNames(names: readonly string[], query: string, limit: number = 5): string[] {
  const q = query.toLowerCase();
  if (q.length === 0) return [];
  const queryWords = [...new Set(nameWords(query).map((word) => word.toLowerCase()))];
  const maxEdits = maxTypoEdits(q);
  const scored: Array<{ name: string; shared: number; distance: number }> = [];
  for (const name of new Set(names)) {
    const lower = name.toLowerCase();
    if (lower === q) continue;
    const words = new Set(nameWords(name).map((word) => word.toLowerCase()));
    const shared = queryWords.filter((word) => words.has(word)).length;
    const distance = osaDistance(q, lower, maxEdits);
    const wordsClose = queryWords.length > 0 && shared * 2 >= queryWords.length && shared >= Math.min(2, queryWords.length);
    if (!wordsClose && distance > maxEdits) continue;
    scored.push({ name, shared, distance });
  }
  return scored
    .sort((a, b) => b.shared - a.shared || a.distance - b.distance || a.name.length - b.name.length || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map((entry) => entry.name);
}
