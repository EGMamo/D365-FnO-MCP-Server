/**
 * Term matching shared by the semantic layer: the same normalisation, singular/plural forms and
 * scoring for labels, object names and curated glossary terms.
 */

export const normalize = (value: string) =>
  value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** The term, singular and plural, as lower-case words. */
export function termForms(term: string): string[] {
  const base = normalize(term);
  const forms = new Set([base]);
  if (base.endsWith('ies')) forms.add(`${base.slice(0, -3)}y`);
  else if (base.endsWith('es') && /(s|x|ch|sh)es$/.test(base)) forms.add(base.slice(0, -2));
  else if (base.endsWith('s') && !base.endsWith('ss')) forms.add(base.slice(0, -1));
  else if (base.endsWith('y') && !/[aeiou]y$/.test(base)) forms.add(`${base.slice(0, -1)}ies`);
  else forms.add(`${base}s`);
  return [...forms].filter(Boolean);
}

/** How well a label or name matches the term: 1 exact, lower for prefixes and partial matches, 0 for none. */
export function matchScore(candidate: string, forms: string[]): number {
  const value = normalize(candidate);
  if (!value) return 0;
  if (forms.includes(value)) return 1;
  const words = value.split(' ');
  const termWords = forms[0].split(' ');
  const formFirst = forms.some((f) => value.startsWith(`${f} `));
  if (formFirst) return words.length <= 3 ? 0.8 : 0.6;
  const allWords = termWords.every((w) => words.some((word) => word === w || termForms(w).includes(word)));
  if (allWords) return words.length <= 3 ? 0.7 : words.length <= 6 ? 0.5 : 0.3;
  if (forms.some((f) => value.includes(f))) return 0.3;
  return 0;
}
