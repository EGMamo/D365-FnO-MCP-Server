import { describe, expect, it } from 'vitest';
import { NO_SYMBOL_HINT, withoutMissHint } from '../src/tools/missHints.js';

describe('withoutMissHint', () => {
  const extras = [{ type: 'text', text: NO_SYMBOL_HINT }, { type: 'text', text: '{"knowledge":{}}' }];

  it('keeps the hint when the merged result is empty', () => {
    expect(withoutMissHint(extras, NO_SYMBOL_HINT, true)).toEqual(extras);
  });

  it('drops only the hint once the merged result has rows', () => {
    expect(withoutMissHint(extras, NO_SYMBOL_HINT, false)).toEqual([{ type: 'text', text: '{"knowledge":{}}' }]);
  });
});
