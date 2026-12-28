import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { applyNameAlias, nameAliasTarget, registerWithNameAlias, withNameAlias } from '../src/tools/nameAlias.js';

describe('nameAliasTarget', () => {
  it('names the one object-name parameter of a tool', () => {
    expect(nameAliasTarget(['entityName', 'maxItems'])).toBe('entityName');
    expect(nameAliasTarget(['className', 'methodName'])).toBe('className');
    expect(nameAliasTarget(['name', 'limit'])).toBe('name');
  });

  it('gives no alias to a tool with none or with two candidates', () => {
    expect(nameAliasTarget(['name', 'entityName'])).toBeNull();
    expect(nameAliasTarget(['query', 'limit'])).toBeNull();
    expect(nameAliasTarget(['tableName', 'className'])).toBeNull();
  });
});

describe('applyNameAlias', () => {
  it('moves name to the target and keeps the other arguments', () => {
    expect(applyNameAlias('entityName', { name: 'CustCustomerV3Entity', maxItems: 5 })).toEqual({ entityName: 'CustCustomerV3Entity', maxItems: 5 });
  });

  it('moves another tool’s spelling to the target, also to name', () => {
    expect(applyNameAlias('objectName', { className: 'VendInvoiceInfoTable', methodName: 'delete' })).toEqual({ objectName: 'VendInvoiceInfoTable', methodName: 'delete' });
    expect(applyNameAlias('name', { tableName: 'CustTable' })).toEqual({ name: 'CustTable' });
    expect(applyNameAlias('tableName', { name: 'CustTable', objectName: 'CustTable' })).toEqual({ tableName: 'CustTable' });
  });

  it('leaves the arguments alone when two other spellings disagree', () => {
    const two = { className: 'A', tableName: 'B' };
    expect(applyNameAlias('objectName', two)).toBe(two);
  });

  it('leaves the arguments alone when the target is given, the spelling is no string or there is no target', () => {
    const both = { name: 'A', entityName: 'B' };
    expect(applyNameAlias('entityName', both)).toBe(both);
    const numeric = { name: 5 };
    expect(applyNameAlias('entityName', numeric)).toBe(numeric);
    const plain = { name: 'A' };
    expect(applyNameAlias(null, plain)).toBe(plain);
    expect(applyNameAlias('entityName', undefined)).toBeUndefined();
    expect(applyNameAlias('entityName', ['x'])).toEqual(['x']);
  });
});

describe('withNameAlias', () => {
  const schema = z.object({ entityName: z.string(), maxItems: z.number().default(10) });

  it('validates name as the target and still lists only the real parameters', async () => {
    const aliased = withNameAlias(schema);
    expect(aliased).toBeInstanceOf(z.ZodObject);
    expect(await aliased['~standard'].validate({ name: 'X' })).toEqual({ value: { entityName: 'X', maxItems: 10 } });
    expect(await aliased['~standard'].validate({ entityName: 'Y' })).toEqual({ value: { entityName: 'Y', maxItems: 10 } });
    expect(aliased['~standard'].jsonSchema.input({ target: 'draft-2020-12' })).toEqual(schema['~standard'].jsonSchema.input({ target: 'draft-2020-12' }));
    expect(Object.keys(aliased.shape)).toEqual(['entityName', 'maxItems']);
  });

  it('still rejects a call with neither spelling', async () => {
    const result = await withNameAlias(schema)['~standard'].validate({});
    expect('issues' in result && result.issues?.length).toBeTruthy();
  });

  it('returns a schema that takes no alias unchanged', () => {
    const none = z.object({ query: z.string() });
    expect(withNameAlias(none)).toBe(none);
  });

  it('reads another spelling as a tool’s own name', async () => {
    const own = z.object({ name: z.string() });
    expect(await withNameAlias(own)['~standard'].validate({ className: 'SalesFormLetter' })).toEqual({ value: { name: 'SalesFormLetter' } });
  });
});

describe('registerWithNameAlias', () => {
  it('registers the aliased schema and puts registerTool back', () => {
    const registered: { name: string; inputSchema: z.ZodObject }[] = [];
    const registerTool = (name: string, config: { inputSchema: z.ZodObject }): void => void registered.push({ name, inputSchema: config.inputSchema });
    const server = { registerTool } as unknown as McpServer;
    const own = z.object({ query: z.string() });
    const table = z.object({ tableName: z.string() });
    registerWithNameAlias(server, () => {
      server.registerTool('with_query', { inputSchema: own }, () => ({ content: [] }));
      server.registerTool('with_table', { inputSchema: table }, () => ({ content: [] }));
    });
    expect(registered[0]?.inputSchema).toBe(own);
    expect(registered[1]?.inputSchema).not.toBe(table);
    expect(registered[1]?.inputSchema['~standard'].validate({ name: 'CustTable' })).toEqual({ value: { tableName: 'CustTable' } });
    server.registerTool('after', { inputSchema: table }, () => ({ content: [] }));
    expect(registered[2]?.inputSchema).toBe(table);
  });
});
