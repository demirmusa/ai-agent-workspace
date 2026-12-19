/**
 * How a record type is stored in relational tables: the one owner of the mapping between the state's objects and their
 * rows. A record type is described once (`aggregate()`, with `Fields<T>` checked against its TypeScript interface), and
 * that description yields both the table definitions (`tableSql`) and the codec (`encodeRecord`, `decodeRecords`).
 * Nothing in the database is JSON:
 *
 * - a scalar field is a typed column; booleans are INTEGER 0/1;
 * - a small fixed struct is a set of prefixed columns on its parent row (`pr_number`, `pr_url`);
 * - a large or rarely read struct, or a large text, is a 1:1 side table (`inTable`);
 * - a list is a child table ordered by `position`; a map is a child table keyed by its key column;
 * - free-form values (plugin data, a connection's host fields, event and audit details) are typed key/value rows
 *   (`attributes`): scalars, and one level of list or map of scalars.
 *
 * Absent and null stay apart: an optional field that may also be null gets a `<column>_null` flag, and an optional
 * struct, list or map without a required column of its own gets a `<name>_present` flag. A record decodes to the
 * object it was encoded from (deep equality), which the round-trip tests check.
 */

export type SqlValue = string | number | null;
export type Row = Record<string, SqlValue>;

/** A value the codec cannot store: a wrong type, a missing required field, an unmapped field or free-form data nested too deep. */
export class UnstorableValueError extends Error {
  constructor(readonly path: string, reason: string) { super(`${path}: ${reason}`); this.name = 'UnstorableValueError'; }
}

// ---------------------------------------------------------------------------------------------------------------------
// Field builders. The type parameters only let the compiler check a mapping against its interface (see Fields<T>).

type Category = 'text' | 'number' | 'boolean' | 'list' | 'object';
type CategoryOf<V> = V extends string ? 'text' : V extends number ? 'number' : V extends boolean ? 'boolean' : V extends readonly unknown[] ? 'list' : 'object';
type ScalarType = 'text' | 'integer' | 'real' | 'boolean';

type Def =
  | { kind: 'scalar'; type: ScalarType; column?: string; references?: string; blankAsNull?: boolean }
  | { kind: 'struct'; fields: Record<string, Field>; prefix?: string; segment?: string; open?: boolean }
  | { kind: 'list'; item: Field; segment?: string }
  | { kind: 'map'; keyColumn: string; value: Field; segment?: string }
  | { kind: 'attributes'; segment?: string }
  | { kind: 'union'; tag: string; variants: Record<string, Record<string, Field>>; prefix?: string; segment?: string }
  | { kind: 'seq' }
  | { kind: 'skip' };

/** A field's mapping. `C`, `O` and `N` are its category, whether it may be absent and whether it may be null. */
export class Field<C extends Category = Category, O extends boolean = boolean, N extends boolean = boolean> {
  declare readonly category?: C;
  constructor(readonly def: Def, readonly isOptional: O, readonly isNullable: N, readonly side?: { table: string; prefix: string }) {}
  /** The field may be absent. */
  optional(): Field<C, true, N> { return new Field(this.def, true, this.isNullable, this.side); }
  /** The field may be null. */
  nullable(): Field<C, O, true> { return new Field(this.def, this.isOptional, true, this.side); }
  /**
   * Stores the field in its own 1:1 table, so reading the parent rows does not read it; the row exists while the field
   * is present. `prefix` starts the names of that table's own child tables.
   */
  inTable(table: string, prefix = table): Field<C, O, N> { return new Field(this.def, this.isOptional, this.isNullable, { table, prefix }); }
  private with(change: Record<string, unknown>): this { return new Field({ ...this.def, ...change } as Def, this.isOptional, this.isNullable, this.side) as this; }
  /** The column of a scalar (default: the column prefix and the field name in snake case). */
  column(name: string): this { return this.with({ column: name }); }
  /** The scalar holds the `id` of a row of `table`; deleting that row deletes this record. */
  references(table: string): this { return this.with({ references: table }); }
  /** An empty string is stored as NULL, so that the column can reference another table. */
  blankAsNull(): this { return this.with({ blankAsNull: true }); }
  /** The column prefix of a struct or union (default: the field name in snake case and `_`). */
  prefix(prefix: string): this { return this.with({ prefix }); }
  /** The part a struct, union, list, map or free-form field adds to child table names (default: the field name in snake case). */
  segment(segment: string): this { return this.with({ segment }); }
}
type Plain<C extends Category> = Field<C, false, false>;
const scalar = (type: ScalarType, column?: string): Field => new Field({ kind: 'scalar', type, ...(column ? { column } : {}) }, false, false);
export const text = (column?: string): Plain<'text'> => scalar('text', column) as Plain<'text'>;
export const integer = (column?: string): Plain<'number'> => scalar('integer', column) as Plain<'number'>;
export const real = (column?: string): Plain<'number'> => scalar('real', column) as Plain<'number'>;
export const boolean = (column?: string): Plain<'boolean'> => scalar('boolean', column) as Plain<'boolean'>;
/** An object with the fields of `S`, stored as prefixed columns of the row that holds it. */
export const struct = <S>(fields: Fields<S>): Plain<'object'> => new Field({ kind: 'struct', fields: fields as Record<string, Field> }, false, false);
/** A struct with the declared fields of `S`; any other key is a free-form value (see `attributes`) in the table `<prefix>_fields`. */
export const openStruct = <S>(fields: Fields<S>): Plain<'object'> => new Field({ kind: 'struct', fields: fields as Record<string, Field>, open: true }, false, false);
/** An ordered list in a child table; `item` is a scalar (one column) or a struct (its columns). */
export const list = (item: Field<Category, false, false>): Plain<'list'> => new Field({ kind: 'list', item }, false, false);
/** A map in a child table keyed by `keyColumn`, in insertion order; `value` is a scalar, struct, list or map. */
export const map = (keyColumn: string, value: Field<Category, false, false>): Plain<'object'> => new Field({ kind: 'map', keyColumn, value }, false, false);
/** Free-form values (`Record<string, unknown>`) as typed key/value rows: scalars, and one level of list or map of scalars. */
export const attributes = (): Plain<'object'> => new Field({ kind: 'attributes' }, false, false);
/** A union discriminated by `tag`: the variants' fields share the union's column prefix and child tables. */
export const union = <U extends Record<T, string>, T extends string>(tag: T, variants: { [V in U[T]]: Fields<Omit<Extract<U, Record<T, V>>, T>> }): Plain<'object'> =>
  new Field({ kind: 'union', tag, variants: variants as Record<string, Record<string, Field>> }, false, false);
/** The row sequence of an append-only table (`seq`), read back into the field and assigned on insert. */
export const sequence = (): Plain<'number'> => new Field({ kind: 'seq' }, false, false);
/** A field that is never stored, such as a run's in-memory terminal replay. */
export const skip = (): Field<never, boolean, boolean> => new Field({ kind: 'skip' }, true, true);

/**
 * The mapping of every field of `T`: the compiler requires one entry per key, and the entry must agree with the key's
 * category and with whether it is optional and nullable. A field added to an interface without a mapping does not compile.
 */
export type Fields<T> = { [K in keyof T]-?: Field<CategoryOf<NonNullable<T[K]>>, {} extends Pick<T, K> ? true : false, null extends T[K] ? true : false> | Field<never, boolean, boolean> };

// ---------------------------------------------------------------------------------------------------------------------
// Resolved plans: tables, and the nodes that encode an object into their rows.

export interface Column { name: string; type: 'TEXT' | 'INTEGER' | 'REAL'; notNull: boolean; check?: 'boolean' | 'flag' | 'attribute-type'; references?: string }
export interface Index { name: string; columns: string[]; where?: string; unique?: boolean }
export interface TablePlan {
  name: string;
  kind: 'root' | 'side' | 'list' | 'map' | 'attributes';
  parent?: TablePlan;
  /** The columns that reference the parent row, each with the parent column it holds; the root's owner column first. */
  parentKey: Array<{ column: string; parent: string }>;
  /** The columns child rows reference this row by, each with its name in the child tables. */
  childKey: Array<{ column: string; child: string }>;
  columns: Column[];
  primaryKey: string[];
  unique: string[][];
  orderBy: string[];
  /** What one row of a side, list or map table holds. */
  content?: Node;
  children: TablePlan[];
  indexes: Index[];
  checks: string[];
}

/** A resolved field: how one value of a record maps to columns and child tables (exported for tests that walk mappings). */
export type MappedNode = Node;
type Presence = { kind: 'always' } | { kind: 'column'; column: string } | { kind: 'flag'; column: string } | { kind: 'row' };
interface NodeBase { optional: boolean; nullable: boolean; nullFlag?: string; presence: Presence }
type Node = NodeBase & (
  | { kind: 'scalar'; type: ScalarType; column: string; blankAsNull: boolean }
  | { kind: 'struct'; fields: Array<[string, Node]>; skipped: ReadonlySet<string>; rest?: TablePlan }
  | { kind: 'union'; tag: string; tagColumn: string; variants: Map<string, Array<[string, Node]>> }
  | { kind: 'side'; table: TablePlan; inner: Node }
  | { kind: 'list'; table: TablePlan }
  | { kind: 'map'; table: TablePlan; keyColumn: string }
  | { kind: 'attributes'; table: TablePlan }
  | { kind: 'seq' }
);

const snake = (name: string): string => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
const RESERVED = new Set(['default', 'order', 'group', 'select', 'from', 'where', 'table', 'index', 'check', 'references', 'unique', 'primary', 'foreign', 'values', 'to', 'as', 'by', 'in', 'is', 'not', 'null', 'and', 'or']);

/** Values of free-form rows: `position` -1 is the value itself; a list or a map has its items at 0, 1, … */
export const ATTRIBUTE_TYPES = ['string', 'number', 'boolean', 'null', 'list', 'map'] as const;
const ATTRIBUTE_COLUMNS: Column[] = [
  { name: 'key', type: 'TEXT', notNull: true }, { name: 'position', type: 'INTEGER', notNull: true }, { name: 'member', type: 'TEXT', notNull: false },
  { name: 'type', type: 'TEXT', notNull: true, check: 'attribute-type' }, { name: 'text_value', type: 'TEXT', notNull: false }, { name: 'num_value', type: 'REAL', notNull: false },
];

/** Where a field is resolved: the table holding its columns, the column and table name prefixes, and whether its columns are always written. */
interface Scope { table: TablePlan; columnPrefix: string; tablePrefix: string; required: boolean; registry: Map<string, TablePlan> }

function addColumn(table: TablePlan, column: Column): void {
  if (!/^[a-z][a-z0-9_]*$/.test(column.name) || RESERVED.has(column.name)) throw new Error(`${table.name}: ${column.name} is not a plain column name.`);
  const existing = table.columns.find((item) => item.name === column.name);
  if (!existing) { table.columns.push(column); return; }
  // Variants of a union share a column only when they agree on it.
  if (existing.type !== column.type || existing.check !== column.check || existing.references !== column.references) throw new Error(`Column ${table.name}.${column.name} is mapped twice.`);
  existing.notNull &&= column.notNull;
}
/** A child table of `scope.table`: `kind` side (1:1), list (ordered by position), map (keyed) or attributes (free-form rows). */
function childTable(scope: Scope, name: string, kind: Exclude<TablePlan['kind'], 'root'>, keyColumn?: string): TablePlan {
  const parent = scope.table;
  const parentKey = parent.childKey.map(({ column, child }) => ({ column: child, parent: column }));
  const columns: Column[] = parentKey.map(({ column, parent: from }) => ({ name: column, type: parent.columns.find((item) => item.name === from)!.type, notNull: true }));
  const keys = parentKey.map(({ column }) => column);
  const table: TablePlan = { name, kind, parent, parentKey, childKey: [], columns, primaryKey: keys, unique: [], orderBy: keys, children: [], indexes: [], checks: [] };
  if (kind === 'attributes') { columns.push(...ATTRIBUTE_COLUMNS); table.primaryKey = [...keys, 'key', 'position']; table.orderBy = table.primaryKey; }
  if (kind === 'list') {
    columns.push({ name: 'position', type: 'INTEGER', notNull: true });
    table.primaryKey = table.orderBy = [...keys, 'position'];
    table.childKey = [...keys.map((column) => ({ column, child: column })), { column: 'position', child: `${name.slice(scope.tablePrefix.length + 1)}_position` }];
  }
  if (kind === 'map') {
    columns.push({ name: keyColumn!, type: 'TEXT', notNull: true }, { name: 'position', type: 'INTEGER', notNull: true });
    table.primaryKey = [...keys, keyColumn!]; table.orderBy = [...keys, 'position'];
    table.childKey = table.primaryKey.map((column) => ({ column, child: column }));
  }
  if (kind === 'side') table.childKey = keys.map((column) => ({ column, child: column }));
  const existing = scope.registry.get(name);
  if (existing) {
    // A union's variants may declare the same list; they then share its table.
    if (existing.kind !== kind || existing.parent !== parent || JSON.stringify(existing.columns.slice(0, columns.length)) !== JSON.stringify(columns)) throw new Error(`Table ${name} is mapped twice.`);
    return existing;
  }
  scope.registry.set(name, table); parent.children.push(table);
  return table;
}

/** Resolves a field into a node, adding its columns and child tables. `flat`: a struct adds no column prefix or table name segment (a root, a side table, a list or map item). */
function resolve(key: string, field: Field, scope: Scope, flat = false): Node {
  const { def, isOptional: optional, isNullable: nullable } = field;
  const required = scope.required && !optional && !nullable;
  const base = (presence: Presence, nullFlag?: string): NodeBase => ({ optional, nullable, presence, ...(nullFlag ? { nullFlag } : {}) });
  const flag = (name: string): string => { addColumn(scope.table, { name, type: 'INTEGER', notNull: true, check: 'flag' }); return name; };
  const name = `${scope.columnPrefix}${snake(key)}`, segment = 'segment' in def && def.segment ? def.segment : snake(key);
  if (field.side) {
    const table = childTable(scope, field.side.table, 'side');
    const inner = resolve(key, new Field(def, false, false), { table, columnPrefix: '', tablePrefix: field.side.prefix, required: true, registry: scope.registry }, true);
    table.content = inner;
    return { ...base({ kind: 'row' }, optional && nullable ? flag(`${name}_null`) : undefined), kind: 'side', table, inner };
  }
  switch (def.kind) {
    case 'skip': throw new Error('A skipped field has no node.');
    case 'seq': return { ...base({ kind: 'always' }), kind: 'seq' };
    case 'scalar': {
      const column = def.column ?? name;
      addColumn(scope.table, { name: column, type: def.type === 'real' ? 'REAL' : def.type === 'text' ? 'TEXT' : 'INTEGER', notNull: required && !def.blankAsNull, ...(def.type === 'boolean' ? { check: 'boolean' as const } : {}), ...(def.references ? { references: def.references } : {}) });
      return { ...base({ kind: 'column', column }, optional && nullable ? flag(`${column}_null`) : undefined), kind: 'scalar', type: def.type, column, blankAsNull: Boolean(def.blankAsNull) };
    }
    case 'struct': case 'union': {
      const prefix = def.prefix ?? (flat ? '' : `${name}_`);
      const inner: Scope = { ...scope, columnPrefix: prefix, tablePrefix: flat ? scope.tablePrefix : `${scope.tablePrefix}_${segment}`, required };
      const fieldsOf = (fields: Record<string, Field>, within: Scope): Array<[string, Node]> => Object.entries(fields).filter(([, item]) => item.def.kind !== 'skip').map(([item, value]) => [item, resolve(item, value, within)]);
      let node: Node;
      if (def.kind === 'struct') {
        const skipped = new Set(Object.entries(def.fields).filter(([, item]) => item.def.kind === 'skip').map(([item]) => item));
        const fields = fieldsOf(def.fields, inner);
        const rest = def.open ? childTable(inner, `${inner.tablePrefix}_fields`, 'attributes') : undefined;
        node = { ...base({ kind: 'always' }), kind: 'struct', fields, skipped, ...(rest ? { rest } : {}) };
      } else {
        const tagColumn = `${prefix}${snake(def.tag)}`;
        addColumn(scope.table, { name: tagColumn, type: 'TEXT', notNull: required });
        // A variant's columns are NULL in the rows of the other variants.
        const variants = new Map(Object.entries(def.variants).map(([variant, fields]) => [variant, fieldsOf(fields, { ...inner, required: false })]));
        node = { ...base({ kind: 'column', column: tagColumn }), kind: 'union', tag: def.tag, tagColumn, variants };
      }
      if (!optional && !nullable) return node;
      // An optional or null struct is present when a required scalar of its own is set; without one a flag says so.
      const keyField = node.kind === 'struct' ? node.fields.find(([, item]) => item.kind === 'scalar' && !item.optional && !item.nullable && !item.blankAsNull) : undefined;
      const flags = prefix || `${name}_`;
      const presence: Presence = node.kind === 'union' ? node.presence : keyField ? { kind: 'column', column: (keyField[1] as { column: string }).column } : { kind: 'flag', column: flag(`${flags}present`) };
      return { ...node, ...base(presence, optional && nullable ? flag(`${flags}null`) : undefined) };
    }
    case 'list': case 'map': case 'attributes': {
      const presence: Presence = optional || nullable ? { kind: 'flag', column: flag(`${name}_present`) } : { kind: 'always' };
      const nullFlag = optional && nullable ? flag(`${name}_null`) : undefined;
      const table = childTable(scope, `${scope.tablePrefix}_${segment}`, def.kind, def.kind === 'map' ? def.keyColumn : undefined);
      if (def.kind !== 'attributes' && !table.content) {
        const item = def.kind === 'list' ? def.item : def.value;
        if (item.isOptional || item.isNullable || item.side) throw new Error(`Items of ${table.name} must be plain values.`);
        table.content = resolve('value', item, { table, columnPrefix: '', tablePrefix: table.name, required: true, registry: scope.registry }, true);
      }
      return { ...base(presence, nullFlag), kind: def.kind, table, ...(def.kind === 'map' ? { keyColumn: def.keyColumn } : {}) } as Node;
    }
  }
}

/** A record type stored as a root table with its child tables. */
export interface AggregateOptions<T> {
  /** The root table. */
  table: string;
  /** The column child tables reference the root row by, such as `task_id`. */
  owner: string;
  /** The start of the child table names, such as `task` for `task_tags`. */
  prefix: string;
  /** The field that holds the record's id, or the column of a key kept outside the record (a map key). */
  key: { field: keyof T & string } | { column: string };
  /** `position`: the record's place in its collection, given by the caller. `seq`: an append-only journal in insertion order. */
  order: 'position' | 'seq';
  fields: Fields<T>;
  indexes?: Array<Index & { table?: string }>;
  /** CHECK constraints of the root table. */
  checks?: string[];
}
export interface Aggregate<T> {
  readonly name: string;
  readonly root: TablePlan;
  /** Every table, parents before children. */
  readonly tables: readonly TablePlan[];
  readonly keyColumn: string;
  readonly keyField?: keyof T & string;
  readonly order: 'position' | 'seq';
  readonly node: Node;
}

export function aggregate<T>(options: AggregateOptions<T>): Aggregate<T> {
  const keyColumn = 'field' in options.key ? snake(options.key.field) : options.key.column;
  const root: TablePlan = { name: options.table, kind: 'root', parentKey: [], childKey: [{ column: keyColumn, child: options.owner }], columns: [], primaryKey: [keyColumn], unique: [], orderBy: [options.order], children: [], indexes: [], checks: options.checks ?? [] };
  if (options.order === 'seq') { root.columns.push({ name: 'seq', type: 'INTEGER', notNull: true }); root.primaryKey = ['seq']; root.unique.push([keyColumn]); }
  root.columns.push({ name: keyColumn, type: 'TEXT', notNull: true });
  if (options.order === 'position') root.columns.push({ name: 'position', type: 'INTEGER', notNull: true });
  const registry = new Map<string, TablePlan>([[root.name, root]]);
  const node = resolve('', struct(options.fields as Fields<unknown>), { table: root, columnPrefix: '', tablePrefix: options.prefix, required: true, registry }, true);
  root.content = node;
  const id = root.columns.find((column) => column.name === keyColumn);
  if (!id || id.type !== 'TEXT' || !id.notNull) throw new Error(`${options.table}: the key ${keyColumn} must be a required text column.`);
  const tables: TablePlan[] = [];
  const walk = (table: TablePlan): void => { tables.push(table); table.children.forEach(walk); };
  walk(root);
  for (const index of options.indexes ?? []) {
    const table = tables.find((item) => item.name === (index.table ?? root.name));
    if (!table) throw new Error(`Index ${index.name}: no table ${index.table}.`);
    // An expression (with parentheses) is not checked.
    for (const column of index.columns) if (!column.includes('(') && !table.columns.some((item) => item.name === column.split(' ')[0])) throw new Error(`Index ${index.name}: ${table.name} has no column ${column}.`);
    const { table: _table, ...rest } = index;
    table.indexes.push(rest);
  }
  return { name: options.table, root, tables, keyColumn, ...('field' in options.key ? { keyField: options.key.field } : {}), order: options.order, node };
}

// ---------------------------------------------------------------------------------------------------------------------
// DDL

/** The CREATE statements of a table and its indexes. */
export function tableSql(table: TablePlan): string {
  const seqKey = table.kind === 'root' && table.primaryKey[0] === 'seq';
  const lines = table.columns.map((column) => {
    if (seqKey && column.name === 'seq') return 'seq INTEGER PRIMARY KEY AUTOINCREMENT';
    let line = `${column.name} ${column.type}${column.notNull ? ' NOT NULL' : ''}`;
    if (column.check === 'flag') line += ` DEFAULT 0 CHECK (${column.name} IN (0, 1))`;
    if (column.check === 'boolean') line += ` CHECK (${column.name} IN (0, 1))`;
    if (column.check === 'attribute-type') line += ` CHECK (${column.name} IN (${ATTRIBUTE_TYPES.map((type) => `'${type}'`).join(', ')}))`;
    if (column.references) line += ` REFERENCES ${column.references} (id) ON DELETE CASCADE`;
    return line;
  });
  if (!seqKey) lines.push(`PRIMARY KEY (${table.primaryKey.join(', ')})`);
  for (const unique of table.unique) lines.push(`UNIQUE (${unique.join(', ')})`);
  if (table.parent) lines.push(`FOREIGN KEY (${table.parentKey.map(({ column }) => column).join(', ')}) REFERENCES ${table.parent.name} (${table.parentKey.map(({ parent }) => parent).join(', ')}) ON DELETE CASCADE`);
  lines.push(...table.checks);
  const statements = [`CREATE TABLE ${table.name} (\n  ${lines.join(',\n  ')}\n) STRICT;`];
  for (const index of table.indexes) statements.push(`CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${index.name} ON ${table.name} (${index.columns.join(', ')})${index.where ? ` WHERE ${index.where}` : ''};`);
  return statements.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------------
// Encoding

/** A record's rows by table, parents before children. */
export type Encoded = Map<TablePlan, Row[]>;

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
};
const blankRow = (table: TablePlan): Row => Object.fromEntries(table.columns.map((column) => [column.name, column.check === 'flag' ? 0 : null]));
/** The parent columns of a child row, taken from the parent row. */
const childIdentity = (table: TablePlan, parentRow: Row): Row => Object.fromEntries(table.parent!.childKey.map(({ column, child }) => [child, parentRow[column] ?? null]));

function scalarValue(node: Extract<Node, { kind: 'scalar' }>, value: unknown, path: string): SqlValue {
  switch (node.type) {
    case 'text': if (typeof value !== 'string') throw new UnstorableValueError(path, `expected text, got ${typeof value}`); return node.blankAsNull && value === '' ? null : value;
    case 'integer': if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new UnstorableValueError(path, `expected an integer, got ${String(value)}`); return value;
    case 'real': if (typeof value !== 'number' || !Number.isFinite(value)) throw new UnstorableValueError(path, `expected a finite number, got ${String(value)}`); return value;
    case 'boolean': if (typeof value !== 'boolean') throw new UnstorableValueError(path, `expected a boolean, got ${typeof value}`); return value ? 1 : 0;
  }
}

const FREE_FORM = 'free-form values hold text, numbers, booleans and null, or one list or map of them';
const isFreeScalar = (value: unknown): boolean => value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number';
/** A free-form scalar's type and value columns. A non-finite number is null, as JSON wrote it. */
function freeScalar(value: unknown, path: string): Row {
  if (value === null || (typeof value === 'number' && !Number.isFinite(value))) return { type: 'null', text_value: null, num_value: null };
  if (typeof value === 'string') return { type: 'string', text_value: value, num_value: null };
  if (typeof value === 'number') return { type: 'number', text_value: null, num_value: value };
  if (typeof value === 'boolean') return { type: 'boolean', text_value: null, num_value: value ? 1 : 0 };
  throw new UnstorableValueError(path, FREE_FORM);
}
/**
 * Checks that free-form values (plugin data, a connection's host fields, event and audit details) can be stored as
 * typed key/value rows: an object whose values are scalars, or a list or map of scalars. Owners of such values check
 * them with this before accepting them.
 */
export function assertFreeForm(value: unknown, path: string): void { attributeRows(value, {}, path); }
function attributeRows(value: unknown, identity: Row, path: string, skip?: ReadonlySet<string>): Row[] {
  if (!isPlainObject(value)) throw new UnstorableValueError(path, 'expected an object');
  const rows: Row[] = [];
  // In key order: decoding reads them in key order, so a decoded record encodes to the same rows.
  for (const key of Object.keys(value).sort()) {
    const item = value[key], at = `${path}.${key}`;
    if (item === undefined || skip?.has(key)) continue;
    if (!Array.isArray(item) && !isPlainObject(item)) { rows.push({ ...identity, key, position: -1, member: null, ...freeScalar(item, at) }); continue; }
    rows.push({ ...identity, key, position: -1, member: null, type: Array.isArray(item) ? 'list' : 'map', text_value: null, num_value: null });
    // JSON wrote an undefined list item as null and left out an undefined map member.
    const entries: Array<[string | null, unknown]> = Array.isArray(item) ? item.map((entry) => [null, entry ?? null]) : Object.entries(item).filter(([, entry]) => entry !== undefined);
    entries.forEach(([member, entry], position) => {
      if (!isFreeScalar(entry)) throw new UnstorableValueError(`${at}[${position}]`, FREE_FORM);
      rows.push({ ...identity, key, position, member, ...freeScalar(entry, at) });
    });
  }
  return rows;
}

class Encoder {
  readonly out = new Map<TablePlan, Row[]>();
  push(table: TablePlan, row: Row): void { let rows = this.out.get(table); if (!rows) this.out.set(table, rows = []); rows.push(row); }
  /** Writes like `write`, or leaves `row` and the rows written so far unchanged and returns false when the value does not fit. */
  tryWrite(node: Node, value: unknown, row: Row, path: string): boolean {
    const scratch = new Encoder(), copy = { ...row };
    try { scratch.write(node, value, copy, path); } catch (error) { if (error instanceof UnstorableValueError) return false; throw error; }
    Object.assign(row, copy);
    for (const [table, rows] of scratch.out) for (const item of rows) this.push(table, item);
    return true;
  }
  /** Writes `value`, the field `node` maps, into `row`; child rows take their parent columns from `row`. */
  write(node: Node, value: unknown, row: Row, path: string): void {
    if (value === undefined) {
      if (!node.optional && node.kind !== 'seq') throw new UnstorableValueError(path, 'required field is missing');
      return;
    }
    if (value === null) {
      if (!node.nullable) throw new UnstorableValueError(path, 'field may not be null');
      if (node.nullFlag) row[node.nullFlag] = 1;
      return;
    }
    if (node.presence.kind === 'flag') row[node.presence.column] = 1;
    switch (node.kind) {
      case 'seq': if (typeof value === 'number' && value > 0) row.seq = value; return;
      case 'scalar': row[node.column] = scalarValue(node, value, path); return;
      case 'struct': {
        if (!isPlainObject(value)) throw new UnstorableValueError(path, 'expected an object');
        const known = new Set(node.fields.map(([key]) => key));
        if (node.rest) {
          // A declared field whose value does not fit its mapping is kept with the free-form rows instead.
          for (const [key, field] of node.fields) if (!this.tryWrite(field, value[key], row, `${path}.${key}`)) known.delete(key);
          for (const item of attributeRows(value, childIdentity(node.rest, row), path, known)) this.push(node.rest, item);
          return;
        }
        for (const [key, field] of node.fields) this.write(field, value[key], row, `${path}.${key}`);
        for (const key of Object.keys(value)) if (!known.has(key) && !node.skipped.has(key) && value[key] !== undefined) throw new UnstorableValueError(`${path}.${key}`, 'field has no mapping');
        return;
      }
      case 'union': {
        if (!isPlainObject(value)) throw new UnstorableValueError(path, 'expected an object');
        const tag = value[node.tag], fields = typeof tag === 'string' ? node.variants.get(tag) : undefined;
        if (!fields) throw new UnstorableValueError(`${path}.${node.tag}`, `unknown variant ${String(tag)}`);
        row[node.tagColumn] = tag as string;
        const known = new Set([node.tag, ...fields.map(([key]) => key)]);
        for (const key of Object.keys(value)) if (!known.has(key) && value[key] !== undefined) throw new UnstorableValueError(`${path}.${key}`, 'field has no mapping');
        for (const [key, field] of fields) this.write(field, value[key], row, `${path}.${key}`);
        return;
      }
      case 'side': {
        const sideRow = { ...blankRow(node.table), ...childIdentity(node.table, row) };
        this.push(node.table, sideRow);
        this.write(node.inner, value, sideRow, path);
        return;
      }
      case 'list': {
        if (!Array.isArray(value)) throw new UnstorableValueError(path, 'expected a list');
        value.forEach((item, position) => {
          const itemRow = { ...blankRow(node.table), ...childIdentity(node.table, row), position };
          this.push(node.table, itemRow);
          this.write(node.table.content!, item, itemRow, `${path}[${position}]`);
        });
        return;
      }
      case 'map': {
        if (!isPlainObject(value)) throw new UnstorableValueError(path, 'expected an object');
        Object.entries(value).filter(([, item]) => item !== undefined).forEach(([key, item], position) => {
          const itemRow = { ...blankRow(node.table), ...childIdentity(node.table, row), [node.keyColumn]: key, position };
          this.push(node.table, itemRow);
          this.write(node.table.content!, item, itemRow, `${path}.${key}`);
        });
        return;
      }
      case 'attributes': for (const item of attributeRows(value, childIdentity(node.table, row), path)) this.push(node.table, item); return;
    }
  }
}

/** The rows of one record. `key` is required for an aggregate keyed outside the record; `position` places it in its collection. */
export function encodeRecord<T>(aggregateOf: Aggregate<T>, value: T, options: { key?: string; position?: number } = {}): Encoded {
  const encoder = new Encoder(), row = blankRow(aggregateOf.root);
  if (!aggregateOf.keyField) row[aggregateOf.keyColumn] = options.key ?? null;
  if (aggregateOf.order === 'position') row.position = options.position ?? 0;
  encoder.push(aggregateOf.root, row);
  encoder.write(aggregateOf.node, value, row, aggregateOf.name);
  if (typeof row[aggregateOf.keyColumn] !== 'string') throw new UnstorableValueError(aggregateOf.name, 'record has no key');
  return new Map(aggregateOf.tables.filter((table) => encoder.out.has(table)).map((table) => [table, encoder.out.get(table)!]));
}

// ---------------------------------------------------------------------------------------------------------------------
// Decoding

/** Rows of child tables grouped by the parent row they belong to. */
export type RowGroups = Map<TablePlan, Map<string, Row[]>>;
const groupKey = (values: SqlValue[]): string => values.map((value) => value === null ? '\u0001' : String(value)).join('\u0000');
/** Adds a child table's rows (in their order) to `groups`. */
export function groupRows(table: TablePlan, rows: Row[], groups: RowGroups): void {
  const byParent = new Map<string, Row[]>();
  for (const row of rows) {
    const key = groupKey(table.parentKey.map(({ column }) => row[column] ?? null));
    let items = byParent.get(key); if (!items) byParent.set(key, items = []); items.push(row);
  }
  groups.set(table, byParent);
}
const childRows = (table: TablePlan, parentRow: Row, groups: RowGroups): Row[] => groups.get(table)?.get(groupKey(table.parent!.childKey.map(({ column }) => parentRow[column] ?? null))) ?? [];

function freeValue(row: Row): unknown {
  if (row.type === 'string') return row.text_value;
  if (row.type === 'number') return row.num_value;
  if (row.type === 'boolean') return row.num_value === 1;
  return null;
}
function readAttributes(rows: Row[], into: Record<string, unknown> = {}): Record<string, unknown> {
  for (const row of rows) {
    const key = row.key as string;
    if (row.position === -1) { into[key] = row.type === 'list' ? [] : row.type === 'map' ? {} : freeValue(row); continue; }
    const container = into[key];
    if (Array.isArray(container)) container.push(freeValue(row));
    else if (container && typeof container === 'object') (container as Record<string, unknown>)[row.member as string] = freeValue(row);
  }
  return into;
}

/** The value `node` maps, read from `row`; undefined when the field is absent. */
function read(node: Node, row: Row, groups: RowGroups): unknown {
  if (node.nullFlag && row[node.nullFlag] === 1) return null;
  let sideRow: Row | undefined;
  let present: boolean;
  switch (node.presence.kind) {
    case 'always': present = true; break;
    case 'column': present = row[node.presence.column] !== null || (node.kind === 'scalar' && node.blankAsNull); break;
    case 'flag': present = row[node.presence.column] === 1; break;
    case 'row': sideRow = node.kind === 'side' ? childRows(node.table, row, groups)[0] : undefined; present = sideRow !== undefined; break;
  }
  if (!present) return node.nullable && !node.optional ? null : undefined;
  switch (node.kind) {
    case 'seq': return row.seq;
    case 'scalar': {
      const value = row[node.column];
      if (value === null) return '';
      return node.type === 'boolean' ? value === 1 : value;
    }
    case 'struct': {
      const value: Record<string, unknown> = {};
      for (const [key, field] of node.fields) { const item = read(field, row, groups); if (item !== undefined) value[key] = item; }
      return node.rest ? readAttributes(childRows(node.rest, row, groups), value) : value;
    }
    case 'union': {
      const tag = row[node.tagColumn] as string, value: Record<string, unknown> = { [node.tag]: tag };
      for (const [key, field] of node.variants.get(tag) ?? []) { const item = read(field, row, groups); if (item !== undefined) value[key] = item; }
      return value;
    }
    case 'side': return read(node.inner, sideRow!, groups);
    case 'list': return childRows(node.table, row, groups).map((item) => read(node.table.content!, item, groups));
    case 'map': return Object.fromEntries(childRows(node.table, row, groups).map((item) => [item[node.keyColumn] as string, read(node.table.content!, item, groups)]));
    case 'attributes': return readAttributes(childRows(node.table, row, groups));
  }
}

/** Decodes root rows, in their order, with the grouped rows of their child tables. */
export function decodeRecords<T>(aggregateOf: Aggregate<T>, roots: Row[], groups: RowGroups): Array<{ key: string; value: T }> {
  return roots.map((row) => ({ key: row[aggregateOf.keyColumn] as string, value: read(aggregateOf.node, row, groups) as T }));
}
