import { prepareCached, resolveLabel, type Database } from '../indexer/db.js';
import { keptPerConnection } from '../indexer/dataSignature.js';
import type { SodRule } from './model.js';

/**
 * Finance and Operations segregation-of-duties presets (C5).
 *
 * A preset names two kinds of work that one person should not hold together. It never names a duty itself: each
 * side describes the duties it means by duty-name patterns and by words of the duty label (en-US), and is resolved
 * against the duties this index holds. The rules a preset yields therefore only ever name indexed duties, and a side
 * no indexed duty matches is reported as unresolved instead of guessed.
 *
 * Matching is a heuristic over names and labels: review the resolved duties before acting on a conflict.
 */

export interface SodSide {
  /** What the side covers, in plain words. */
  description: string;
  /** Case-insensitive globs over the duty name (`*` any run of characters). */
  names: readonly string[];
  /** Word sets over the duty label text: a duty matches when its label holds every word of one set. */
  labelWords: readonly (readonly string[])[];
}

export interface SodPreset {
  id: string;
  title: string;
  /** The business area, for grouping. */
  area: string;
  sideA: SodSide;
  sideB: SodSide;
}

const vendorMaster: SodSide = {
  description: 'maintain vendor master data or vendor bank accounts',
  names: ['*Vend*Master*Maint*', '*VendTable*Maint*', '*Vend*Bank*Maint*'],
  labelWords: [['maintain', 'vendor', 'master'], ['maintain', 'vendor', 'bank'], ['vendor', 'bank', 'account', 'maintain']],
};
const vendorPayment: SodSide = {
  description: 'process, generate, post or release vendor payments',
  names: ['*Vend*Paym*Process*', '*Vend*Paym*Generat*', '*Vend*Paym*Post*', '*Vend*Paym*Release*', '*Vend*Paym*Maint*'],
  labelWords: [['process', 'vendor', 'payment'], ['generate', 'vendor', 'payment'], ['post', 'vendor', 'payment'], ['release', 'vendor', 'payment']],
};
const paymentRelease: SodSide = {
  description: 'release, approve or post payments',
  names: ['*Paym*Release*', '*Paym*Approv*', '*Paym*Post*'],
  labelWords: [['release', 'payment'], ['approve', 'payment'], ['post', 'payment']],
};

export const SOD_PRESETS: readonly SodPreset[] = Object.freeze([
  {
    id: 'vendor-master-vs-payment',
    title: 'Vendor master or bank data vs vendor payment',
    area: 'Accounts payable',
    sideA: vendorMaster,
    sideB: vendorPayment,
  },
  {
    id: 'po-create-vs-approve',
    title: 'Create purchase orders vs approve them',
    area: 'Procurement',
    sideA: {
      description: 'create or maintain purchase orders',
      names: ['*Purch*Order*Maint*', '*PurchTable*Maint*', '*Purch*Order*Creat*'],
      labelWords: [['maintain', 'purchase', 'order'], ['create', 'purchase', 'order']],
    },
    sideB: {
      description: 'approve purchase orders',
      names: ['*Purch*Order*Approv*', '*PurchTable*Approv*'],
      labelWords: [['approve', 'purchase', 'order']],
    },
  },
  {
    id: 'goods-receipt-vs-payment',
    title: 'Receive goods vs pay vendors',
    area: 'Procurement',
    sideA: {
      description: 'register product receipts for purchases',
      names: ['*Purch*Receiv*', '*Product*Receipt*', '*VendPackingSlip*'],
      labelWords: [['product', 'receipt'], ['receive', 'purchase']],
    },
    sideB: vendorPayment,
  },
  {
    id: 'vendor-invoice-create-vs-approve',
    title: 'Enter vendor invoices vs approve them',
    area: 'Accounts payable',
    sideA: {
      description: 'enter or maintain vendor invoices',
      names: ['*VendInvoice*Maint*', '*Vend*Invoice*Enter*', '*VendInvoice*Creat*'],
      labelWords: [['maintain', 'vendor', 'invoice'], ['enter', 'vendor', 'invoice']],
    },
    sideB: {
      description: 'approve vendor invoices',
      names: ['*VendInvoice*Approv*', '*Vend*Invoice*Approv*'],
      labelWords: [['approve', 'vendor', 'invoice']],
    },
  },
  {
    id: 'payment-prepare-vs-release',
    title: 'Prepare payments vs release them',
    area: 'Accounts payable',
    sideA: {
      description: 'prepare payment proposals or payment journals',
      names: ['*Paym*Proposal*', '*Paym*Journal*Maint*', '*Paym*Prepar*'],
      labelWords: [['payment', 'proposal'], ['prepare', 'payment'], ['maintain', 'payment', 'journal']],
    },
    sideB: paymentRelease,
  },
  {
    id: 'customer-master-vs-refund',
    title: 'Customer master or bank data vs customer refunds',
    area: 'Accounts receivable',
    sideA: {
      description: 'maintain customer master data or customer bank accounts',
      names: ['*Cust*Master*Maint*', '*CustTable*Maint*', '*Cust*Bank*Maint*'],
      labelWords: [['maintain', 'customer', 'master'], ['maintain', 'customer', 'bank']],
    },
    sideB: {
      description: 'process customer refunds or reimbursements',
      names: ['*Cust*Refund*', '*Cust*Reimburs*'],
      labelWords: [['customer', 'refund'], ['customer', 'reimbursement']],
    },
  },
  {
    id: 'credit-note-create-vs-post',
    title: 'Create credit notes vs approve or post them',
    area: 'Accounts receivable',
    sideA: {
      description: 'create or maintain credit notes and free text invoices',
      names: ['*Credit*Note*Maint*', '*Credit*Note*Creat*', '*FreeText*Maint*'],
      labelWords: [['maintain', 'credit', 'note'], ['create', 'credit', 'note'], ['maintain', 'free', 'text', 'invoice']],
    },
    sideB: {
      description: 'approve or post credit notes and free text invoices',
      names: ['*Credit*Note*Approv*', '*Credit*Note*Post*', '*FreeText*Post*', '*FreeText*Approv*'],
      labelWords: [['approve', 'credit', 'note'], ['post', 'credit', 'note'], ['post', 'free', 'text', 'invoice']],
    },
  },
  {
    id: 'gl-journal-create-vs-post',
    title: 'Enter general journals vs post them',
    area: 'General ledger',
    sideA: {
      description: 'enter or maintain general journals',
      names: ['*LedgerJournal*Maint*', '*GeneralJournal*Maint*', '*Ledger*Journal*Enter*'],
      labelWords: [['maintain', 'general', 'journal'], ['enter', 'general', 'journal']],
    },
    sideB: {
      description: 'post or approve general journals',
      names: ['*LedgerJournal*Post*', '*GeneralJournal*Post*', '*LedgerJournal*Approv*'],
      labelWords: [['post', 'general', 'journal'], ['approve', 'general', 'journal']],
    },
  },
  {
    id: 'bank-setup-vs-payment-release',
    title: 'Bank and payment setup vs payment release',
    area: 'Cash and bank management',
    sideA: {
      description: 'maintain bank accounts or payment methods',
      names: ['*Bank*Account*Maint*', '*Bank*Setup*', '*Paym*Method*Maint*', '*Paym*Setup*'],
      labelWords: [['maintain', 'bank', 'account'], ['set', 'up', 'bank'], ['maintain', 'payment', 'method']],
    },
    sideB: paymentRelease,
  },
  {
    id: 'role-assignment-vs-approval',
    title: 'Assign security roles vs approve transactions',
    area: 'Security',
    sideA: {
      description: 'assign users to security roles or maintain security',
      names: ['*Security*Role*Assign*', '*User*Role*Maint*', '*Security*Maint*'],
      labelWords: [['assign', 'role'], ['maintain', 'user', 'role'], ['maintain', 'security']],
    },
    sideB: {
      description: 'approve documents or workflow items',
      names: ['*Approv*'],
      labelWords: [['approve']],
    },
  },
]);

export const SOD_PRESET_IDS = SOD_PRESETS.map((preset) => preset.id) as [string, ...string[]];

const globs = new Map<string, RegExp>();

/** Case-insensitive glob: `*` matches any run of characters. */
function globMatches(pattern: string, value: string): boolean {
  let glob = globs.get(pattern);
  if (!glob) {
    const body = pattern.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*/g, '.*');
    glob = new RegExp(`^${body}$`, 'i');
    globs.set(pattern, glob);
  }
  return glob.test(value);
}

interface IndexedDuty {
  name: string;
  /** en-US label text, lower case; empty when the duty has no label or it does not resolve. */
  label: string;
}

/** Every duty with its label, kept per connection: reading 3,000 labels again on each call was a quarter of it. */
const indexedDuties = keptPerConnection((db: Database): IndexedDuty[] => {
  const rows = prepareCached(
    db,
    `SELECT o.name, p.value AS label_id FROM ax_objects o
       LEFT JOIN ax_properties p ON p.object_id = o.id AND p.key = 'label'
      WHERE o.type = 'SecurityDuty' ORDER BY o.name`
  ).all() as { name: string; label_id: string | null }[];
  return rows.map((row) => ({
    name: row.name,
    label: row.label_id ? (row.label_id.startsWith('@') ? (resolveLabel(db, row.label_id)?.value ?? '') : row.label_id).toLowerCase() : '',
  }));
});

const words = (text: string): Set<string> => new Set(text.split(/[^a-z0-9]+/).filter(Boolean));

/** Duties of the index a side means, by name pattern or label words. */
export function resolveSide(side: SodSide, duties: readonly IndexedDuty[]): string[] {
  return duties
    .filter((duty) => {
      if (side.names.some((pattern) => globMatches(pattern, duty.name))) return true;
      if (!duty.label) return false;
      const labelWords = words(duty.label);
      // Plural forms in labels ("payments", "orders") count as the word.
      return side.labelWords.some((set) => set.every((w) => labelWords.has(w) || labelWords.has(`${w}s`)));
    })
    .map((duty) => duty.name);
}

export interface ResolvedPreset {
  id: string;
  title: string;
  area: string;
  sideA: { description: string; duties: string[] };
  sideB: { description: string; duties: string[] };
  /** Why the preset produced no rules, when it did not. */
  unresolved?: string;
}

/** Most rules one preset may expand to (the cross product of its two sides). */
export const MAX_RULES_PER_PRESET = 400;

/**
 * Resolves presets against the indexed duties and expands each into duty-pair rules (every duty of side A against
 * every duty of side B, a duty never against itself).
 */
export function expandPresets(db: Database, ids: readonly string[]): { presets: ResolvedPreset[]; rules: SodRule[] } {
  const duties = indexedDuties(db);
  const presets: ResolvedPreset[] = [];
  const rules: SodRule[] = [];
  for (const preset of SOD_PRESETS.filter((p) => ids.includes(p.id))) {
    const a = resolveSide(preset.sideA, duties);
    const b = resolveSide(preset.sideB, duties);
    const resolved: ResolvedPreset = {
      id: preset.id,
      title: preset.title,
      area: preset.area,
      sideA: { description: preset.sideA.description, duties: a },
      sideB: { description: preset.sideB.description, duties: b },
    };
    const missing = [a.length === 0 ? `no indexed duty matches "${preset.sideA.description}"` : '', b.length === 0 ? `no indexed duty matches "${preset.sideB.description}"` : '']
      .filter(Boolean);
    if (missing.length > 0) {
      resolved.unresolved = `${missing.join(' and ')}; the preset was not checked.`;
    } else {
      let count = 0;
      for (const dutyA of a) {
        for (const dutyB of b) {
          if (dutyA === dutyB || count >= MAX_RULES_PER_PRESET) continue;
          rules.push({ name: `${preset.id}: ${dutyA} / ${dutyB}`, dutyA, dutyB });
          count++;
        }
      }
      if (count >= MAX_RULES_PER_PRESET) resolved.unresolved = `more than ${MAX_RULES_PER_PRESET} duty pairs; only the first ${MAX_RULES_PER_PRESET} were checked.`;
    }
    presets.push(resolved);
  }
  return { presets, rules };
}
