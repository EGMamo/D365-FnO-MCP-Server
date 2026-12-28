/**
 * Kernel (system) types: names every X++ developer uses that are built into the runtime, so no metadata file
 * declares them and the index has no row for them (`NoYes`, `RecId`, `Object`, `Common`). The list is kept by hand
 * and holds lower-case names. An index lookup always comes first, so a name the index does have is answered from it.
 */

export type KernelKind = 'class' | 'enum' | 'type' | 'record' | 'name';

const words = (text: string): string[] => text.trim().split(/\s+/);

const KERNEL_CLASSES = words(
  'args array asciiio binaryio binary bindata box classfactory comio commaio commatextio connection dictclass dictenum dictfield ' +
    'dictindex dictmethod dictrelation dicttable dicttype dictionary datetimeutil enumerator formrun formdatasource ' +
    'formcontrol formbuildcontrol formdesign global image info infolog io list listenumerator listiterator map mapenumerator mapiterator ' +
    'object query querybuilddatasource querybuildfieldlist querybuildlink querybuildrange querybuilddynalink queryrun queryfilter ' +
    'recordinsertlist recordsortedlist resultset session set setenumerator setiterator sqlstatementexecutepermission statement struct ' +
    'textbuffer textio treenode userconnection xapplication xclassfactory xglobal xinfo xrecord xsession xversioncontrol ' +
    // Event handler arguments the generators and common code use.
    'xppprepostargs dataeventargs validateeventargs validatefieldvalueeventargs formeventargs ' +
    'formdatasourceeventargs formcontroleventargs xformrun ' +
    'formstringcontrol formintcontrol formint64control formrealcontrol formdatecontrol formdatetimecontrol formcheckboxcontrol ' +
    'formcomboboxcontrol formbuttoncontrol formcommandbuttoncontrol formmenubuttoncontrol formgroupcontrol formtabpagecontrol ' +
    'formgridcontrol formreferencegroupcontrol formsegmentedentrycontrol formdataobject formobjectset ' +
    'modifyfieldeventargs modifyfieldvalueeventargs'
);

const KERNEL_ENUMS = words(
  // The real 10.0.2790.105 index has no NoYes, yet every confirm/post answer uses NoYes::No.
  'noyes dialogbutton dialogboxtype sortorder joinmode fieldgroupextendedfieldtype querytype dbbackend exception ' +
    // Event types, and the enums standard code checks files and records with (`file.status() != IO_Status::Ok`).
    'dataeventtype formeventtype formdatasourceeventtype formcontroleventtype types tablegroupall ' +
    'io_status concurrencymodel utilelementtype tabletype timezone'
);

/** System types for the ids and names of elements: standard code declares variables and fields with them. */
const KERNEL_VALUE_TYPES = words(
  'fieldid tableid classid recid enumid extendedtypeid indexid dataareaid tablename fieldname classname methodname filename'
);

/** The base of every table buffer. */
const KERNEL_RECORDS = words('common');

/** Kernel names whose kind this list does not vouch for. */
const KERNEL_OTHER = words('error');

const KINDS = new Map<string, KernelKind>([
  ...KERNEL_CLASSES.map((name) => [name, 'class'] as const),
  ...KERNEL_ENUMS.map((name) => [name, 'enum'] as const),
  ...KERNEL_VALUE_TYPES.map((name) => [name, 'type'] as const),
  ...KERNEL_RECORDS.map((name) => [name, 'record'] as const),
  ...KERNEL_OTHER.map((name) => [name, 'name'] as const),
]);

/** Kernel (system) types and classes: real, but not AOT elements, so the index cannot know them. Lower case. */
export const KERNEL_TYPES: ReadonlySet<string> = new Set(KINDS.keys());

/** What kind of kernel type `name` is; undefined when it is not one (any letter case). */
export function kernelKind(name: string): KernelKind | undefined {
  return KINDS.get(name.trim().toLowerCase());
}

const KIND_TEXT: Record<KernelKind, string> = {
  class: 'a kernel class',
  enum: 'a kernel enum',
  type: 'a kernel system type',
  record: 'the kernel base type of every table buffer',
  name: 'a kernel (system) name',
};

/** The AOT object types a caller may ask for that fit each kind; any other asked type gets a "not a ..." remark. */
const FITTING_TYPES: Record<KernelKind, readonly string[]> = {
  class: ['Class'],
  enum: ['Enum'],
  type: ['Edt'],
  record: ['Table', 'Map'],
  name: ['Class', 'Enum', 'Edt', 'Table', 'Map'],
};

/** The few facts about a kernel type that are fixed by the language, so they can be stated without an index row. */
const FACTS: Readonly<Record<string, string>> = {
  noyes: 'Its values are No (0) and Yes (1).',
  recid: 'It is a 64-bit integer (int64): the type of the RecId field every table has.',
  object: 'It is the root of the class hierarchy: a class that declares no parent extends it.',
  common: 'Every table buffer can be assigned to a Common variable.',
};

const TYPE_WORDS: Readonly<Record<string, string>> = {
  Class: 'a class',
  Table: 'a table',
  Enum: 'an enum',
  Edt: 'an extended data type',
  Form: 'a form',
  Query: 'a query',
  View: 'a view',
  Map: 'a map',
  DataEntity: 'a data entity',
};

/**
 * What to answer when `name` was asked for as an element of type `askedType` and the index has no such element,
 * but the name is a kernel type: it exists, and a list of similar names would send the caller to a wrong one.
 * Undefined when `name` is not a kernel type.
 */
export function kernelTypeNote(name: string, askedType?: string): string | undefined {
  const kind = kernelKind(name);
  if (!kind) return undefined;
  const shown = name.trim();
  const asked = askedType === undefined ? undefined : TYPE_WORDS[askedType];
  const mismatch = asked !== undefined && askedType !== undefined && !FITTING_TYPES[kind].includes(askedType) ? `, not ${asked}` : '';
  const fact = FACTS[shown.toLowerCase()];
  return (
    `${shown} is ${KIND_TEXT[kind]}${mismatch}. It exists and can be used in X++ as it is, ` +
    'but it is built into the runtime and no metadata file declares it, so the index has no details for it ' +
    `and no similar name should be used in its place.${fact ? ` ${fact}` : ''}`
  );
}
