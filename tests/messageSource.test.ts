import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { extractLabelRefs } from '../src/xpp/labelRefs.js';
import { findMessageSource, labelPattern, matchLabel } from '../src/indexer/messageSource.js';
import { openDb, getMeta, META_KEYS, LABEL_REFS_VERSION } from '../src/indexer/db.js';
import { buildIndex } from '../src/indexer/buildIndex.js';
import { seedDb } from './helpers/toolHarness.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));

describe('extractLabelRefs', () => {
  it('finds @File:Id and legacy ids once per method, at the first line, and skips comments and e-mail addresses', () => {
    const refs = extractLabelRefs([
      {
        name: 'validate',
        source: [
          'boolean validate()',
          '{',
          '    // error("@Contoso:Commented");',
          '    ret = checkFailed(strFmt("@Contoso:OnHold", this.AccountNum));',
          '    info(literalStr(@SYS12345));',
          '    warning("@Contoso:OnHold");',
          '    info("mail admin@contoso1 now");',
          '}',
        ].join('\n'),
      },
      { name: 'noLabels', source: 'void noLabels() { info("plain"); }' },
    ]);
    expect(refs).toEqual([
      { labelId: 'Contoso:OnHold', method: 'validate', line: 4 },
      { labelId: 'SYS12345', method: 'validate', line: 5 },
    ]);
  });
});

describe('findMessageSource', () => {
  const db = seedDb(
    [],
    [
      { labelId: 'Contoso:OnHold', value: 'Customer %1 is on hold for %2.' },
      { labelId: 'Contoso:Twice', value: 'Item %1 differs from %1.' },
      { labelId: 'Contoso:Generic', value: 'Customer' },
      { labelId: 'Contoso:Only', value: '%1' },
      { labelId: 'Contoso:Posting', value: 'The posting was cancelled.' },
      { labelId: 'Contoso:OnHold', value: 'Debitor %1 ist für %2 gesperrt.', language: 'de' },
    ]
  );
  const run = (text: string, language?: string) => findMessageSource(db, { text, language, limit: 5, usageLimit: 5 });

  it('matches a label exactly with its placeholders filled in, ignoring case, spacing and a closing period', () => {
    const [first] = run('customer  US-001 is on hold for Credit check').matches;
    expect(first).toMatchObject({
      labelId: 'Contoso:OnHold',
      reference: '@Contoso:OnHold',
      match: 'exact',
      score: 1,
      placeholders: { '%1': 'US-001', '%2': 'Credit check' },
    });
  });

  it('reads a repeated placeholder once', () => {
    expect(run('Item A1 differs from B2.').matches[0]).toMatchObject({ labelId: 'Contoso:Twice', match: 'exact', placeholders: { '%1': 'A1' } });
  });

  it('finds a label inside a longer message', () => {
    const [first] = run('Error executing code: The posting was cancelled. Stack trace follows.').matches;
    expect(first).toMatchObject({ labelId: 'Contoso:Posting', match: 'contained' });
    expect(first.score).toBeGreaterThan(0.5);
    expect(first.score).toBeLessThan(1);
  });

  it('never matches a label that is only a placeholder', () => {
    expect(run('anything at all').matches.map((m) => m.labelId)).not.toContain('Contoso:Only');
  });

  it('searches one language when asked', () => {
    const matches = run('Debitor 4711 ist für Bonität gesperrt.', 'de').matches;
    expect(matches.map((m) => [m.labelId, m.language, m.match])).toEqual([['Contoso:OnHold', 'de', 'exact']]);
  });

  it('says so when nothing matches', () => {
    const result = run('Zzzz qqqq');
    expect(result.matches).toEqual([]);
    expect(result.notes.some((note) => note.startsWith('No label text matches'))).toBe(true);
  });
});

describe('label references in the index', () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  it('records code usages of classes and form methods (by owner) and re-reads them once after an upgrade', async () => {
    const root = fs.mkdtempSync(path.join(testDir, '.tmp-labelrefs-'));
    roots.push(root);
    const model = path.join(root, 'Contoso', 'Contoso');
    fs.mkdirSync(path.join(model, 'AxClass'), { recursive: true });
    fs.mkdirSync(path.join(model, 'AxForm'), { recursive: true });
    fs.mkdirSync(path.join(model, 'AxLabelFile', 'LabelResources', 'en-US'), { recursive: true });
    fs.writeFileSync(path.join(model, 'AxLabelFile', 'LabelResources', 'en-US', 'Contoso.en-US.label.txt'), 'OnHold=Customer %1 is on hold.\n');
    fs.writeFileSync(
      path.join(model, 'AxClass', 'ContosoCheck.xml'),
      `<AxClass><Name>ContosoCheck</Name><SourceCode><Declaration><![CDATA[class ContosoCheck {}]]></Declaration>
<Methods><Method><Name>check</Name><Source><![CDATA[
void check()
{
    throw error(strFmt("@Contoso:OnHold", 1));
}
]]></Source></Method></Methods></SourceCode></AxClass>`
    );
    fs.writeFileSync(
      path.join(model, 'AxForm', 'ContosoForm.xml'),
      `<AxForm><Name>ContosoForm</Name><SourceCode><Methods/><DataSources><DataSource><Name>CustTable</Name><Methods>
<Method><Name>validateWrite</Name><Source><![CDATA[
public boolean validateWrite()
{
    return checkFailed("@Contoso:OnHold");
}
]]></Source></Method></Methods></DataSource></DataSources></SourceCode></AxForm>`
    );
    const db = openDb(':memory:');
    await buildIndex(db, root, true);
    expect(getMeta(db, META_KEYS.labelRefsVersion)).toBe(String(LABEL_REFS_VERSION));
    const usages = () => findMessageSource(db, { text: 'Customer 7 is on hold.', limit: 1, usageLimit: 10 }).matches[0].usages;
    expect(usages().map((u) => [u.objectType, u.objectName, u.member, u.line])).toEqual([
      ['Class', 'ContosoCheck', 'check', 4],
      ['Form', 'ContosoForm', 'CustTable.validateWrite', 4],
    ]);

    db.exec(`DELETE FROM ax_label_refs; DELETE FROM ax_meta WHERE key = 'label_refs_version'`);
    expect(findMessageSource(db, { text: 'Customer 7 is on hold.', limit: 1, usageLimit: 10 }).notes[0]).toContain(
      'before label references were extracted'
    );
    await buildIndex(db, root, false);
    expect(usages()).toHaveLength(2);
    db.close();
  });
});

describe('matchLabel', () => {
  /** The matcher this replaced: one regex with a lazy group per placeholder. Correct, but it backtracks without bound. */
  const byRegex = (label: string, text: string, whole: boolean): string[] | null => {
    const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const source = label
      .split(/(%[1-9])/)
      .map((part) => (/^%[1-9]$/.test(part) ? '([\\s\\S]*?)' : part.split(' ').map(escape).join('\\s+')))
      .join('');
    const found = new RegExp(whole ? `^${source}$` : source, 'iu').exec(text);
    return found ? found.slice(1) : null;
  };

  it('captures what each placeholder stands for', () => {
    const pattern = labelPattern('Account %1 does not exist in %2');
    expect(matchLabel(pattern, 'account 1001 does not exist in USMF', true)).toEqual(['1001', 'USMF']);
    expect(matchLabel(pattern, 'Error: Account 1001 does not exist in USMF now', false)).toEqual(['1001', '']);
    expect(matchLabel(pattern, 'Account 1001 does not exist', true)).toBeNull();
    expect(matchLabel(labelPattern('Posted'), 'Posted twice', true)).toBeNull();
    expect(matchLabel(labelPattern('%1%2 failed'), 'Job failed', true)).toEqual(['', 'Job']);
  });

  it('agrees with the lazy-group regex on generated labels and texts', () => {
    let seed = 12345;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const words = ['a', 'b', 'ab', 'x', 'not', 'a.b', '(a)'];
    const pick = <T>(items: T[]) => items[random(items.length)];
    let compared = 0;
    for (let round = 0; round < 4000; round++) {
      const label = Array.from({ length: 1 + random(5) }, () => (random(3) === 0 ? `%${1 + random(3)}` : pick(words)))
        .join(random(4) === 0 ? '' : ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const text = Array.from({ length: random(9) }, () => pick(words)).join(' ');
      if (label === '') continue;
      for (const whole of [true, false]) {
        expect(matchLabel(labelPattern(label), text, whole), `${JSON.stringify(label)} on ${JSON.stringify(text)} whole=${whole}`).toEqual(
          byRegex(label, text, whole)
        );
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(7000);
  });

  it('stays fast where the regex took the cube of the text length', () => {
    const db = seedDb([], [{ labelId: 'ZZ:Slow', value: '%1 %2 %3 %4 does not exist' }]);
    const text = `${'a '.repeat(980)}does not exis`;
    const started = Date.now();
    findMessageSource(db, { text, limit: 5, usageLimit: 5 });
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
