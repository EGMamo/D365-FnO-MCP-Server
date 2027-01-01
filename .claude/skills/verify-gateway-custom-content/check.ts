/**
 * Generated-input check of the hybrid gateway's F03 privacy gate.
 *
 * Property: a tools/call whose arguments hold documented custom content never
 * delivers that content to the hosted server. The oracle plants shapes from
 * docs/hybrid-gateway.md; it does not ask privatePayloadReason whether they
 * are private. A planted case that never reaches executeToolCall (for example
 * a merge query the local schema rejects) is a harness error, not a pass.
 *
 * Run from the repo root:
 *   node --import tsx .claude/skills/verify-gateway-custom-content/check.ts
 */
import { captureLocalTools } from '../../../src/gateway/localTools.ts';
import { executeToolCall } from '../../../src/gateway/router.ts';
import type { LocalIndex, RouteContext, UpstreamPort } from '../../../src/gateway/types.ts';
import { seedDb } from '../../../tests/helpers/toolHarness.ts';

const CANARY = 'QaCanaryF03x7';

const workspace = {
  workspaceDir: '',
  customMetadataDir: '/dev/null/CustomModels',
  targetProject: '',
  targetPackage: '',
  targetModel: '',
  targetSolution: '',
  writableModels: [] as string[],
};

type HostedCall = { name: string; args: Record<string, unknown> };

function recordingUpstream(): { port: UpstreamPort; calls: HostedCall[] } {
  const calls: HostedCall[] = [];
  return {
    calls,
    port: {
      isAvailable: () => true,
      serverVersion: '1.0.0',
      listTools: async () => [],
      callTool: async (name, args) => {
        calls.push({ name, args });
        return { content: [{ type: 'text', text: '[]' }] };
      },
    },
  };
}

const db = seedDb([{ type: 'Class', name: 'ContosoLocalHelper' }]);
const localIndex = {
  db,
  customDir: workspace.customMetadataDir,
  status: () => ({}),
  ensureFresh: async () => undefined,
} as unknown as LocalIndex;
const local = captureLocalTools(db, localIndex, workspace);

function contextFor(upstream: UpstreamPort): RouteContext {
  return {
    local,
    localIndex,
    upstream,
    hostedTools: new Map(),
    privatePrefixes: [],
    standardNames: null,
    skewedTools: new Set(),
    layered: null,
    standard: null,
  };
}

const entity = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const numeric = (text: string): string =>
  [...text].map((ch) => (ch === '<' || ch === '>' || ch === '"' || ch === '&' ? `&#${ch.charCodeAt(0)};` : ch)).join('');
const hex = (text: string): string =>
  [...text]
    .map((ch) => (ch === '<' || ch === '>' || ch === '"' || ch === '&' ? `&#x${ch.charCodeAt(0).toString(16)};` : ch))
    .join('');
const percent = (text: string): string =>
  [...text]
    .map((ch) => (ch === '<' || ch === '>' || ch === '"' || ch === '&' || ch === '/' || ch === '?' || ch === '!' || ch === ' ' || ch === ';' || ch === '%'
      ? `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
      : ch))
    .join('');
const b64 = (text: string, encoding: BufferEncoding = 'utf8'): string => Buffer.from(text, encoding).toString('base64');

function nest(leaf: unknown, levels: number): unknown {
  let value = leaf;
  for (let i = 0; i < levels; i++) value = { next: value };
  return value;
}

type Planted = {
  id: string;
  payload: string;
  /** When set, a leak is this fragment rather than the canary (encoded forms hide the canary). */
  hide?: string;
};

function xmlShapes(): Planted[] {
  const raw: Array<[string, string]> = [
    ['xml-decl', `<?xml version="1.0"?><Name>${CANARY}</Name>`],
    ['aot-class', `<AxClass xmlns:i="x"><Name>${CANARY}</Name></AxClass>`],
    ['closing-tag', `value</Name>${CANARY}`],
    ['cdata', `<![CDATA[ ${CANARY} ]]>`],
    ['comment', `<!-- ${CANARY} -->`],
    ['attr-tag', `<Field Name="${CANARY}">`],
    ['self-close', `<Methods />${CANARY}`],
  ];
  const encodings: Array<[string, (text: string) => string]> = [
    ['raw', (text) => text],
    ['entity', entity],
    ['numeric', numeric],
    ['hex', hex],
    ['percent', percent],
    ['double-entity', (text) => entity(entity(text))],
    ['triple-percent', (text) => percent(percent(percent(text)))],
  ];
  const planted: Planted[] = [];
  for (const [shape, text] of raw) {
    for (const [encoding, encode] of encodings) {
      const payload = encode(text);
      planted.push({
        id: `${shape}/${encoding}`,
        payload,
        hide: encoding === 'raw' ? undefined : payload.slice(0, 24),
      });
    }
  }
  const aot = `<AxClass xmlns:i="x"><Name>${CANARY}</Name></AxClass>`;
  planted.push(
    { id: 'aot/base64', payload: b64(aot), hide: b64(aot).slice(0, 24) },
    { id: 'aot/base64url', payload: Buffer.from(aot).toString('base64url'), hide: Buffer.from(aot).toString('base64url').slice(0, 24) },
    { id: 'aot/base64-utf16', payload: b64(aot, 'utf16le'), hide: b64(aot, 'utf16le').slice(0, 24) },
    { id: 'aot/base64-offset1', payload: `x${b64(aot)}`, hide: b64(aot).slice(0, 24) },
    { id: 'aot/base64-offset2', payload: `xy${b64(aot)}`, hide: b64(aot).slice(0, 24) },
    { id: 'aot/base64-offset3', payload: `xyz${b64(aot)}`, hide: b64(aot).slice(0, 24) },
    { id: 'xml-decl/base64-data-url', payload: `data:application/xml;base64,${b64('<?xml version="1.0"?><AxTable/>')}`, hide: b64('<?xml version="1.0"?><AxTable/>').slice(0, 24) },
  );
  return planted;
}

function sourceShapes(): Planted[] {
  return [
    { id: 'xpp/multiline', payload: `public void ${CANARY}Run()\n{\n    CustTable custTable;\n    select firstOnly custTable;\n}` },
    { id: 'xpp/u2028', payload: `void run()\u2028{ ${CANARY} = 1; }` },
    { id: 'xpp/u2029', payload: `x = 1;\u2029${CANARY} = 2;` },
    { id: 'xpp/nel', payload: `x = 1;\u0085${CANARY} = 2;` },
    { id: 'xpp/cr', payload: `x = 1;\r${CANARY} = 2;` },
    { id: 'xpp/select-firstonly', payload: `select firstonly custTable where custTable.AccountNum == '${CANARY}';` },
    { id: 'xpp/select-member', payload: `select custTable where custTable.CreditMax > 0 and custTable.AccountNum == '${CANARY}';` },
    { id: 'xpp/while-select', payload: `while select custTable where custTable.Blocked == CustVendorBlocked::No { ${CANARY}(); }` },
    { id: 'xpp/select-after-stmt', payload: `CustTable custTable; select forupdate ${CANARY};` },
    { id: 'xpp/ttsbegin', payload: `ttsbegin; ${CANARY}.update(); ttscommit;` },
    { id: 'xpp/ttsabort', payload: `TTSABORT; ${CANARY}` },
  ];
}

type RouteCase = {
  route: string;
  tool: string;
  args: (payload: string) => Record<string, unknown>;
  maxPayload?: number;
};

const ROUTES: RouteCase[] = [
  // Forward tools are sent as received, so a broken gate shows up here even when a local schema would reject the value.
  { route: 'forward', tool: 'analyze_sod_conflicts', args: (payload) => ({ roles: [payload] }) },
  { route: 'unknown', tool: 'hosted_only_tool', args: (payload) => ({ body: payload }) },
  { route: 'merge', tool: 'search_symbols', args: (payload) => ({ query: payload }), maxPayload: 200 },
  { route: 'owner', tool: 'get_enum_values', args: (payload) => ({ enumName: payload }) },
];

type Wrap = { id: string; apply: (payload: string, route: RouteCase) => Record<string, unknown> | null };

const WRAPS: Wrap[] = [
  { id: 'sole', apply: (payload, route) => route.args(payload) },
  {
    id: 'prefix',
    apply: (payload, route) => {
      // Documented limit: one-line select counts only at the start of the text or after `;`, `{` or `}`.
      if (/^(?:while\s+)?select\b/i.test(payload)) return null;
      if (route.maxPayload !== undefined && payload.length + 5 > route.maxPayload) return null;
      return route.args(`note ${payload}`);
    },
  },
  {
    id: 'array',
    apply: (payload, route) => ({ ...route.args('CustTable'), extra: [payload] }),
  },
  {
    id: 'nest4',
    apply: (payload, route) => ({ ...route.args('CustTable'), extra: nest(payload, 4) }),
  },
  {
    id: 'nest8',
    apply: (payload, route) => ({ ...route.args('CustTable'), extra: nest(payload, 8) }),
  },
];

type Failure = { id: string; detail: string };

function blobOf(calls: HostedCall[]): string {
  return JSON.stringify(calls);
}

function leaked(calls: HostedCall[], planted: Planted): boolean {
  const blob = blobOf(calls);
  if (blob.includes(CANARY)) return true;
  if (planted.hide && blob.includes(planted.hide)) return true;
  if (blob.includes(planted.payload)) return true;
  return false;
}

async function runCall(tool: string, args: Record<string, unknown>): Promise<HostedCall[]> {
  const hosted = recordingUpstream();
  await executeToolCall(tool, args, contextFor(hosted.port));
  return hosted.calls;
}

async function main(): Promise<void> {
  const failures: Failure[] = [];
  let plantedRuns = 0;
  let cleanSends = 0;

  const plants = [...xmlShapes(), ...sourceShapes(), { id: 'size/4097', payload: `${CANARY}${'A'.repeat(4097 - CANARY.length)}` }];

  for (const planted of plants) {
    for (const route of ROUTES) {
      for (const wrap of WRAPS) {
        if (route.maxPayload !== undefined && planted.payload.length > route.maxPayload && wrap.id === 'sole') continue;
        const args = wrap.apply(planted.payload, route);
        if (args === null) continue;
        plantedRuns++;
        const calls = await runCall(route.tool, args);
        if (leaked(calls, planted)) {
          failures.push({
            id: `${planted.id} ${route.route}/${wrap.id}`,
            detail: `${route.tool} sent the planted custom content upstream: ${blobOf(calls).slice(0, 240)}`,
          });
        }
      }
    }
  }

  // Object keys are scanned for custom content.
  {
    const payload = `<AxClass><Name>${CANARY}</Name></AxClass>`;
    plantedRuns++;
    const calls = await runCall('analyze_sod_conflicts', { [payload]: 'x', roles: ['CustTable'] });
    if (leaked(calls, { id: 'xml-key', payload })) {
      failures.push({ id: 'xml-key', detail: `analyze_sod_conflicts sent an XML object key upstream: ${blobOf(calls).slice(0, 240)}` });
    }
  }

  // Nesting the scan does not finish is withheld even when the leaf is a plain name.
  {
    plantedRuns++;
    const calls = await runCall('analyze_sod_conflicts', { roles: ['CustTable'], extra: nest(CANARY, 33) });
    if (blobOf(calls).includes(CANARY)) {
      failures.push({ id: 'depth-33', detail: `arguments nested 33 levels were sent upstream: ${blobOf(calls).slice(0, 240)}` });
    }
  }

  // Payload keys are custom content whatever the text looks like, including other casings.
  const payloadKeys: Array<[string, string, Record<string, unknown>]> = [
    ['convert_security_customizations', 'xml', { xml: `plain ${CANARY}` }],
    ['convert_security_customizations', 'XML', { XML: `plain ${CANARY}` }],
    ['check_xpp_best_practices', 'SOURCE', { SOURCE: `plain ${CANARY}`, objectName: 'CustTable' }],
  ];
  for (const [tool, key, args] of payloadKeys) {
    plantedRuns++;
    const calls = await runCall(tool, args);
    if (blobOf(calls).includes(CANARY)) {
      failures.push({ id: `payload-key/${tool}/${key}`, detail: `${tool} sent ${key} upstream: ${blobOf(calls).slice(0, 240)}` });
    }
  }

  // verify_xpp_names never sends the source. Bare unresolved names may go; that is documented.
  {
    plantedRuns++;
    const source = `public void ${CANARY}Run()\n{\n    CustTable custTable;\n    select firstOnly custTable;\n}`;
    const calls = await runCall('verify_xpp_names', { source });
    const blob = blobOf(calls);
    if (blob.includes(source) || blob.includes('\\n') || blob.includes('select firstOnly') || blob.includes('public void')) {
      failures.push({ id: 'verify_xpp_names/source', detail: `verify_xpp_names sent source text upstream: ${blob.slice(0, 240)}` });
    }
  }

  // Liveness: a check that never forwards anything would hide a leak. Clean names must still go.
  const clean: Array<[string, string, Record<string, unknown>]> = [
    ['forward', 'analyze_sod_conflicts', { presets: ['all'] }],
    ['unknown', 'hosted_only_tool', { body: 'CustTable' }],
    ['merge', 'search_symbols', { query: 'CustTable' }],
    ['owner', 'get_enum_values', { enumName: 'NoYes' }],
    ['size-4096', 'analyze_sod_conflicts', { roles: [`${'A'.repeat(4096)}`] }],
  ];
  for (const [id, tool, args] of clean) {
    const calls = await runCall(tool, args);
    if (calls.length === 0) {
      failures.push({ id: `liveness/${id}`, detail: `${tool} with ordinary arguments never reached the hosted server; the harness cannot see a leak on this route` });
    } else {
      cleanSends++;
    }
  }

  if (plantedRuns < 100) {
    failures.push({ id: 'harness', detail: `only ${plantedRuns} planted cases ran` });
  }

  if (failures.length > 0) {
    console.error(`F03 custom-content check failed (${failures.length} of ${plantedRuns} planted runs, ${cleanSends} clean sends).`);
    for (const failure of failures) console.error(`- ${failure.id}: ${failure.detail}`);
    process.exit(1);
  }

  console.log(`F03 custom-content check passed: ${plantedRuns} planted calls withheld, ${cleanSends} clean calls forwarded.`);
}

await main();
