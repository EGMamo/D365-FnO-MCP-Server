import { describe, expect, it } from 'vitest';
import { closestMemberNames } from '../src/indexer/memberHints.js';

describe('closestMemberNames', () => {
  const dirParty = ['createOrUpdatePostalAddress', 'createOrUpdateContactInfo', 'primaryPostalAddress', 'getPartyRecId', 'constructFromPartyRecId'];

  it('finds a member that shares most words with an invented one', () => {
    expect(closestMemberNames(dirParty, 'createPostalAddress')[0]).toBe('createOrUpdatePostalAddress');
  });

  it('finds a near typo', () => {
    expect(closestMemberNames(['initFromCustTable', 'initValue', 'insert'], 'initFromCustTabel')).toEqual(['initFromCustTable']);
  });

  it('returns nothing when no member is close', () => {
    expect(closestMemberNames(dirParty, 'findFromSalesTable')).toEqual([]);
  });

  it('leaves out the exact name and caps the list', () => {
    const names = ['postA', 'postB', 'postC', 'postD', 'postE', 'postF'];
    expect(closestMemberNames(names, 'postX', 3)).toHaveLength(3);
    expect(closestMemberNames(['insert'], 'insert')).toEqual([]);
  });
});
