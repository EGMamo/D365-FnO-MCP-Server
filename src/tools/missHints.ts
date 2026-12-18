/**
 * Texts some tools add after an empty result, so a model has a next step instead of guessing a name. The hybrid
 * gateway drops them from a hosted answer when its local index found something.
 */

/** After an empty search_symbols result. */
export const NO_SYMBOL_HINT =
  'No object, member or glossary term matches. Search one AOT name or part of it (SalesTable, SalesTable.Delivery*), ' +
  'or one plain business word, which the glossary maps to objects. Do not use a name this search did not return.';

/** After an empty find_usages result on an index without a compiler usage snapshot. */
export const NO_XREF_HINT =
  'No compiler usage snapshot is imported, so an empty list says nothing about callers. Use find_references for declared references, or search_code (where listed) for callers by text.';

/** `extras` without the miss hint `hint`, for a merged result that is not empty after all. */
export function withoutMissHint<T>(extras: T[], hint: string, mergedIsEmpty: boolean): T[] {
  if (mergedIsEmpty) return extras;
  return extras.filter((item) => !(typeof item === 'object' && item !== null && (item as { text?: unknown }).text === hint));
}
