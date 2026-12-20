/**
 * How a record type is stored in relational tables: the one owner of the mapping between the state's objects and their
 * rows. A record type is described once (`aggregate()`, with `Fields<T>` checked against its TypeScript interface), and
 * that description yields both the table definitions (`tableSql`) and the codec (`encodeRecord`, `decodeRecord`).
 * Nothing in the database is JSON:
 *
 * - a scalar field is a typed column; booleans are INTEGER 0/1;
 * - a small fixed struct is a set of prefixed columns on its parent row (`pr_number`, `pr_url`);
 * - a large or rarely read struct, or a large text, is a 1:1 side table (`inTable`);
 * - a list is a child table ordered by `position`; a map is a child table keyed by its key column;
 * - free-form values (plugin data, a connection's host fields, event and audit details) are value trees (`freeForm`,
 *   see VALUE_COLUMNS): one typed row per value, array and object, at any depth.
 *
 * Absent and null stay apart: an optional field that may also be null gets a `<column>_null` flag, and an optional
 * struct, list or map without a required column of its own gets a `<name>_present` flag. A record decodes to the
 * object it was encoded from (deep equality), which the round-trip tests check.
 */

export type SqlValue = string | number | null;
export type Row = Record<string, SqlValue>;

/** A value the codec cannot store: a wrong type, a missing required field, an unmapped field, or free-form data JSON could not hold either (a bigint, a cycle). */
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
  | { kind: 'freeForm'; segment?: string }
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
/**
 * A struct with the declared fields of `S`; any other key, and a declared one whose value does not fit its mapping, is a
 * free-form member (see `freeForm`) in the value tree table `<prefix>_fields`. A value that is not an object at all is
 * kept whole in that table.
 */
export const openStruct = <S>(fields: Fields<S>): Plain<'object'> => new Field({ kind: 'struct', fields: fields as Record<string, Field>, open: true }, false, false);
/** An ordered list in a child table; `item` is a scalar (one column) or a struct (its columns). */
export const list = (item: Field<Category, false, false>): Plain<'list'> => new Field({ kind: 'list', item }, false, false);
/** A map in a child table keyed by `keyColumn`, in insertion order; `value` is a scalar, struct, list or map. */
export const map = (keyColumn: string, value: Field<Category, false, false>): Plain<'object'> => new Field({ kind: 'map', keyColumn, value }, false, false);
/** Any JSON-compatible value, at any depth, as a value tree in a child table; an object is stored as its members. */
export const freeForm = (): Plain<'object'> => new Field({ kind: 'freeForm' }, false, false);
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

export interface Column { name: string; type: 'TEXT' | 'INTEGER' | 'REAL'; notNull: boolean; check?: 'boolean' | 'flag' | 'value-type'; references?: string }
export interface Index { name: string; columns: string[]; where?: string; unique?: boolean }
export interface TablePlan {
  name: string;
  kind: 'root' | 'side' | 'list' | 'map' | 'freeForm';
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
  | { kind: 'struct'; fields: Array<[string, Node]>; names: ReadonlySet<string>; skipped: ReadonlySet<string>; rest?: TablePlan }
  | { kind: 'union'; tag: string; tagColumn: string; variants: Map<string, Array<[string, Node]>> }
  | { kind: 'side'; table: TablePlan; inner: Node }
  | { kind: 'list'; table: TablePlan }
  | { kind: 'map'; table: TablePlan; keyColumn: string }
  | { kind: 'freeForm'; table: TablePlan }
  | { kind: 'seq' }
);

const snake = (name: string): string => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
const RESERVED = new Set(['default', 'order', 'group', 'select', 'from', 'where', 'table', 'index', 'check', 'references', 'unique', 'primary', 'foreign', 'values', 'to', 'as', 'by', 'in', 'is', 'not', 'null', 'and', 'or']);

/**
 * A value tree: the table of a free-form field, which holds any JSON-compatible value at any depth. Each value, array
 * and object is one row, numbered `node` 0, 1, … in document order (a parent before its children, siblings in order)
 * per owner row; `parent` is the node of the array or object holding it. An object member has its `key`, an array item
 * its `position`. An object stored as a field's value is stored as its members (rows without a parent, each with its
 * key); any other value is one row without a parent and without a key. So no rows is an empty object.
 *
 * A string is `text_value`; a number is `num_value`, a REAL: a JavaScript number is a double, so every one round-trips
 * exactly (another reader takes it as an f64, whole or not); a boolean is `num_value` 0 or 1. As in JSON, a number that
 * is not finite is null, and an undefined member is left out (an undefined array item is null).
 */
export const VALUE_TYPES = ['null', 'boolean', 'number', 'string', 'array', 'object'] as const;
const VALUE_COLUMNS: Column[] = [
  { name: 'node', type: 'INTEGER', notNull: true }, { name: 'parent', type: 'INTEGER', notNull: false },
  { name: 'key', type: 'TEXT', notNull: false }, { name: 'position', type: 'INTEGER', notNull: false },
  { name: 'type', type: 'TEXT', notNull: true, check: 'value-type' }, { name: 'text_value', type: 'TEXT', notNull: false }, { name: 'num_value', type: 'REAL', notNull: false },
];
const VALUE_CHECKS = [
  'CHECK (parent IS NULL OR parent < node)', 'CHECK (key IS NULL OR position IS NULL)',
  "CHECK ((text_value IS NOT NULL) = (type = 'string'))", "CHECK ((num_value IS NOT NULL) = (type IN ('number', 'boolean')))",
  "CHECK (type <> 'boolean' OR num_value IN (0, 1))",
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
/** A child table of `scope.table`: `kind` side (1:1), list (ordered by position), map (keyed) or freeForm (a value tree). */
function childTable(scope: Scope, name: string, kind: Exclude<TablePlan['kind'], 'root'>, keyColumn?: string): TablePlan {
  const parent = scope.table;
  const parentKey = parent.childKey.map(({ column, child }) => ({ column: child, parent: column }));
  const columns: Column[] = parentKey.map(({ column, parent: from }) => ({ name: column, type: parent.columns.find((item) => item.name === from)!.type, notNull: true }));
  const keys = parentKey.map(({ column }) => column);
  const table: TablePlan = { name, kind, parent, parentKey, childKey: [], columns, primaryKey: keys, unique: [], orderBy: keys, children: [], indexes: [], checks: [] };
  if (kind === 'freeForm') { columns.push(...VALUE_COLUMNS); table.checks.push(...VALUE_CHECKS); table.primaryKey = table.orderBy = [...keys, 'node']; }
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
        const rest = def.open ? childTable(inner, `${inner.tablePrefix}_fields`, 'freeForm') : undefined;
        node = { ...base({ kind: 'always' }), kind: 'struct', fields, names: new Set(fields.map(([item]) => item)), skipped, ...(rest ? { rest } : {}) };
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
    case 'list': case 'map': case 'freeForm': {
      const presence: Presence = optional || nullable ? { kind: 'flag', column: flag(`${name}_present`) } : { kind: 'always' };
      const nullFlag = optional && nullable ? flag(`${name}_null`) : undefined;
      const table = childTable(scope, `${scope.tablePrefix}_${segment}`, def.kind, def.kind === 'map' ? def.keyColumn : undefined);
      if (def.kind !== 'freeForm' && !table.content) {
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
    if (column.check === 'value-type') line += ` CHECK (${column.name} IN (${VALUE_TYPES.map((type) => `'${type}'`).join(', ')}))`;
    if (column.references) line += ` REFERENCES ${column.references} (id) ON DELETE CASCADE`;
    return line;
  });
  if (!seqKey) lines.push(`PRIMARY KEY (${table.primaryKey.join(', ')})`);
  for (const unique of table.unique) lines.push(`UNIQUE (${unique.join(', ')})`);
  if (table.parent) lines.push(`FOREIGN KEY (${table.parentKey.map(({ column }) => column).join(', ')}) REFERENCES ${table.parent.name} (${table.parentKey.map(({ parent }) => parent).join(', ')}) ON DELETE CASCADE`);
  lines.push(...table.checks);
  const statements = [`CREATE TABLE ${table.name} (\n  ${lines.join(',\n  ')}\n) STRICT;`];
  statements.push(...indexSql(table));
  return statements.join('\n');
}

/** Indexes are additive within a schema version. On an existing database create only the missing ones. */
export function indexSql(table: TablePlan): string[] {
  return table.indexes.map((index) => `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${index.name} ON ${table.name} (${index.columns.join(', ')})${index.where ? ` WHERE ${index.where}` : ''};`);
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
const blankRows = new WeakMap<TablePlan, string>();
/**
 * A new row of `table` with every column null (a flag 0). It is parsed from JSON, since V8 builds a parsed object with
 * all its properties at once: a wide row given its columns one by one becomes a dictionary several times the size, and
 * encoding or reading every record allocated mostly those.
 */
export function blankRow(table: TablePlan): Row {
  let json = blankRows.get(table);
  if (json === undefined) blankRows.set(table, json = JSON.stringify(Object.fromEntries(table.columns.map((column) => [column.name, column.check === 'flag' ? 0 : null]))));
  return JSON.parse(json) as Row;
}
/** A new row of a child table, with the parent columns taken from the parent row. */
function childRow(table: TablePlan, parentRow: Row): Row {
  const row = blankRow(table), key = table.parent!.childKey;
  for (let index = 0; index < key.length; index++) row[key[index]!.child] = parentRow[key[index]!.column] ?? null;
  return row;
}

/**
 * The path of a field, for an error message: `parent` with the member `key` or the item `key`. The encoder passes the
 * parts and joins them only for an error or a nested value, as it writes every field of every record it compares.
 */
const fieldPath = (parent: string, key?: string | number): string => key === undefined ? parent : typeof key === 'number' ? `${parent}[${key}]` : `${parent}.${key}`;

function scalarValue(node: Extract<Node, { kind: 'scalar' }>, value: unknown, parent: string, key?: string | number): SqlValue {
  switch (node.type) {
    case 'text': if (typeof value !== 'string') throw new UnstorableValueError(fieldPath(parent, key), `expected text, got ${typeof value}`); return node.blankAsNull && value === '' ? null : value;
    case 'integer': if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new UnstorableValueError(fieldPath(parent, key), `expected an integer, got ${String(value)}`); return value;
    case 'real': if (typeof value !== 'number' || !Number.isFinite(value)) throw new UnstorableValueError(fieldPath(parent, key), `expected a finite number, got ${String(value)}`); return value;
    case 'boolean': if (typeof value !== 'boolean') throw new UnstorableValueError(fieldPath(parent, key), `expected a boolean, got ${typeof value}`); return value ? 1 : 0;
  }
}

/** A value as JSON writes it: `toJSON` applied (a Date is its ISO text) and a boxed primitive unboxed. */
function jsonValue(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return value;
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  const result = typeof toJSON === 'function' ? toJSON.call(value, key) as unknown : value;
  return result instanceof Number || result instanceof String || result instanceof Boolean ? result.valueOf() : result;
}
/** What JSON leaves out of an object (and writes as null in an array). */
const omitted = (value: unknown): boolean => value === undefined || typeof value === 'function' || typeof value === 'symbol';
const isObjectValue = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

type TreeWork = { parent: number | null; key: string | null; position: number | null; value: unknown } | { leave: object };
/** The path of a value tree row, for an error message. */
function treePath(rows: readonly Row[], row: Row, base: string): string {
  const parts: string[] = [];
  for (let at: Row | undefined = row; at; at = at.parent === null ? undefined : rows[at.parent as number]) parts.push(at.key !== null ? `.${at.key}` : at.position !== null ? `[${at.position}]` : '');
  return base + parts.reverse().join('');
}
/**
 * The value tree rows of a free-form value (see VALUE_COLUMNS), holding what JSON would write. An object is stored as
 * its members, except those in `skip`; any other value as one row. It walks with its own stack, so any depth fits.
 */
function treeRows(value: unknown, table: TablePlan, parentRow: Row, path: string, skip?: ReadonlySet<string>): Row[] {
  const rows: Row[] = [], work: TreeWork[] = [], open = new Set<object>();
  // The children of a container, pushed last to first so that they are numbered first to last.
  const children = (parent: number | null, container: object, skipped?: ReadonlySet<string>): void => {
    const items: TreeWork[] = [];
    if (Array.isArray(container)) container.forEach((item: unknown, position) => { const entry = jsonValue(item, String(position)); items.push({ parent, key: null, position, value: omitted(entry) ? null : entry }); });
    else for (const [key, item] of Object.entries(container)) { const entry = jsonValue(item, key); if (!skipped?.has(key) && !omitted(entry)) items.push({ parent, key, position: null, value: entry }); }
    work.push({ leave: container });
    for (let index = items.length - 1; index >= 0; index--) work.push(items[index]!);
    open.add(container);
  };
  const top = jsonValue(value, '');
  if (isObjectValue(top)) children(null, top, skip);
  else work.push({ parent: null, key: null, position: null, value: omitted(top) ? null : top });
  while (work.length) {
    const item = work.pop()!;
    if ('leave' in item) { open.delete(item.leave); continue; }
    const node = rows.length, entry = item.value;
    const row = childRow(table, parentRow);
    row.node = node; row.parent = item.parent; row.key = item.key; row.position = item.position; row.type = 'null';
    rows.push(row);
    if (typeof entry === 'string') { row.type = 'string'; row.text_value = entry; }
    // -0 is written as 0, as JSON writes it.
    else if (typeof entry === 'number') { if (Number.isFinite(entry)) { row.type = 'number'; row.num_value = entry === 0 ? 0 : entry; } }
    else if (typeof entry === 'boolean') { row.type = 'boolean'; row.num_value = entry ? 1 : 0; }
    else if (typeof entry === 'object' && entry !== null) {
      if (open.has(entry)) throw new UnstorableValueError(treePath(rows, row, path), 'the value contains itself');
      row.type = Array.isArray(entry) ? 'array' : 'object';
      children(node, entry);
    } else if (entry !== null) throw new UnstorableValueError(treePath(rows, row, path), `a ${typeof entry} is not a JSON value`);
  }
  return rows;
}

class Encoder {
  readonly out = new Map<TablePlan, Row[]>();
  push(table: TablePlan, row: Row): void { let rows = this.out.get(table); if (!rows) this.out.set(table, rows = []); rows.push(row); }
  /** Writes like `write`, or leaves `row` and the rows written so far unchanged and returns false when the value does not fit. */
  tryWrite(node: Node, value: unknown, row: Row, parent: string, key?: string): boolean {
    // A scalar is written whole or not at all, so it needs no copy to try.
    if (node.kind === 'scalar') {
      try { this.write(node, value, row, parent, key); return true; } catch (error) { if (error instanceof UnstorableValueError) return false; throw error; }
    }
    const scratch = new Encoder(), copy = { ...row };
    try { scratch.write(node, value, copy, parent, key); } catch (error) { if (error instanceof UnstorableValueError) return false; throw error; }
    Object.assign(row, copy);
    for (const [table, rows] of scratch.out) for (const item of rows) this.push(table, item);
    return true;
  }
  /**
   * Writes `value`, the field `node` maps, into `row`; child rows take their parent columns from `row`. The field is
   * `key` of `parent` (see fieldPath). Fields are read by index: an iterator or a destructured pair per field allocated
   * more than the rows.
   */
  write(node: Node, value: unknown, row: Row, parent: string, key?: string | number): void {
    if (value === undefined) {
      if (!node.optional && node.kind !== 'seq') throw new UnstorableValueError(fieldPath(parent, key), 'required field is missing');
      return;
    }
    if (value === null) {
      if (!node.nullable) throw new UnstorableValueError(fieldPath(parent, key), 'field may not be null');
      if (node.nullFlag) row[node.nullFlag] = 1;
      return;
    }
    if (node.presence.kind === 'flag') row[node.presence.column] = 1;
    if (node.kind === 'scalar') { row[node.column] = scalarValue(node, value, parent, key); return; }
    if (node.kind === 'seq') { if (typeof value === 'number' && value > 0) row.seq = value; return; }
    const path = fieldPath(parent, key);
    switch (node.kind) {
      case 'struct': {
        const { fields } = node;
        if (node.rest) {
          const object = jsonValue(value, '');
          // A declared field whose value does not fit its mapping is kept with the free-form members instead; a value
          // that is not an object is kept whole.
          let kept = node.names;
          if (isObjectValue(object)) for (let index = 0; index < fields.length; index++) {
            const name = fields[index]![0];
            if (!this.tryWrite(fields[index]![1], object[name], row, path, name)) { if (kept === node.names) kept = new Set(kept); (kept as Set<string>).delete(name); }
          }
          for (const item of treeRows(object, node.rest, row, path, kept)) this.push(node.rest, item);
          return;
        }
        if (!isPlainObject(value)) throw new UnstorableValueError(path, 'expected an object');
        for (let index = 0; index < fields.length; index++) { const name = fields[index]![0]; this.write(fields[index]![1], value[name], row, path, name); }
        for (const name in value) if (!node.names.has(name) && !node.skipped.has(name) && value[name] !== undefined) throw new UnstorableValueError(`${path}.${name}`, 'field has no mapping');
        return;
      }
      case 'union': {
        if (!isPlainObject(value)) throw new UnstorableValueError(path, 'expected an object');
        const tag = value[node.tag], fields = typeof tag === 'string' ? node.variants.get(tag) : undefined;
        if (!fields) throw new UnstorableValueError(`${path}.${node.tag}`, `unknown variant ${String(tag)}`);
        row[node.tagColumn] = tag as string;
        for (const name in value) if (name !== node.tag && value[name] !== undefined && !fields.some((field) => field[0] === name)) throw new UnstorableValueError(`${path}.${name}`, 'field has no mapping');
        for (let index = 0; index < fields.length; index++) { const name = fields[index]![0]; this.write(fields[index]![1], value[name], row, path, name); }
        return;
      }
      case 'side': {
        const sideRow = childRow(node.table, row);
        this.push(node.table, sideRow);
        this.write(node.inner, value, sideRow, path);
        return;
      }
      case 'list': {
        if (!Array.isArray(value)) throw new UnstorableValueError(path, 'expected a list');
        value.forEach((item, position) => {
          const itemRow = childRow(node.table, row);
          itemRow.position = position;
          this.push(node.table, itemRow);
          this.write(node.table.content!, item, itemRow, path, position);
        });
        return;
      }
      case 'map': {
        if (!isPlainObject(value)) throw new UnstorableValueError(path, 'expected an object');
        let position = 0;
        for (const name in value) {
          const item = value[name];
          if (item === undefined) continue;
          const itemRow = childRow(node.table, row);
          itemRow[node.keyColumn] = name; itemRow.position = position++;
          this.push(node.table, itemRow);
          this.write(node.table.content!, item, itemRow, path, name);
        }
        return;
      }
      case 'freeForm': for (const item of treeRows(value, node.table, row, path)) this.push(node.table, item); return;
    }
  }
}

/**
 * The rows of one record. `key` is required for an aggregate keyed outside the record; `position` places it in its
 * collection, or is a journal entry's `seq` (without it, the entry gets the next one when it is inserted).
 */
export function encodeRecord<T>(aggregateOf: Aggregate<T>, value: T, options: { key?: string; position?: number } = {}): Encoded {
  const encoder = new Encoder(), row = blankRow(aggregateOf.root);
  if (!aggregateOf.keyField) row[aggregateOf.keyColumn] = options.key ?? null;
  if (aggregateOf.order === 'position') row.position = options.position ?? 0;
  else if (options.position !== undefined) row.seq = options.position;
  encoder.push(aggregateOf.root, row);
  encoder.write(aggregateOf.node, value, row, aggregateOf.name);
  if (typeof row[aggregateOf.keyColumn] !== 'string') throw new UnstorableValueError(aggregateOf.name, 'record has no key');
  return new Map(aggregateOf.tables.filter((table) => encoder.out.has(table)).map((table) => [table, encoder.out.get(table)!]));
}

// ---------------------------------------------------------------------------------------------------------------------
// Decoding

/** Sets an object member, `__proto__` included (as JSON.parse does). */
function setMember(holder: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') Object.defineProperty(holder, key, { value, enumerable: true, writable: true, configurable: true });
  else holder[key] = value;
}
/** The value of value tree rows given in node order; `into` receives the members of an object stored as its members. */
function readTree(rows: readonly Row[], into: Record<string, unknown> = {}): unknown {
  const nodes: unknown[] = [];
  let value: unknown = into;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    const item = row.type === 'object' ? {} : row.type === 'array' ? [] : row.type === 'string' ? row.text_value : row.type === 'number' ? row.num_value : row.type === 'boolean' ? row.num_value === 1 : null;
    nodes[row.node as number] = item;
    if (row.parent === null && row.key === null) { value = item; continue; }
    const holder = row.parent === null ? into : nodes[row.parent as number];
    if (Array.isArray(holder)) holder.push(item);
    else if (isObjectValue(holder) && row.key !== null) setMember(holder, row.key as string, item);
    else throw new Error(`Value tree row ${String(row.node)} has no array or object to belong to.`);
  }
  return value;
}

/**
 * The child rows of one record, by table, each table in its `orderBy` order. Decoding takes a parent row's children
 * from here, grouped per record only; `visited` collects the rows decoding used in the order encoding writes them.
 */
class RecordRows {
  private groups: Map<TablePlan, Map<string, Row[]>> | undefined;
  constructor(private readonly rows: ReadonlyMap<TablePlan, Row[]>, readonly visited?: Encoded) {}
  children(table: TablePlan, parentRow: Row): Row[] {
    const all = this.rows.get(table) ?? [];
    let items = all;
    // Below the root, a table's rows belong to several parent rows of the record.
    if (table.parent!.kind !== 'root' && all.length) {
      let byParent = this.groups?.get(table);
      if (!byParent) {
        (this.groups ??= new Map()).set(table, byParent = new Map());
        for (const row of all) { const key = groupKey(table.parentKey.map(({ column }) => row[column] ?? null)); let group = byParent.get(key); if (!group) byParent.set(key, group = []); group.push(row); }
      }
      items = byParent.get(groupKey(table.parent!.childKey.map(({ column }) => parentRow[column] ?? null))) ?? [];
    }
    if (this.visited && items.length) { let seen = this.visited.get(table); if (!seen) this.visited.set(table, seen = []); seen.push(...items); }
    return items;
  }
}
const groupKey = (values: SqlValue[]): string => values.map((value) => value === null ? '\u0001' : String(value)).join('\u0000');

/** Sets the fields of a struct or union variant that are present in `row` on `value`. */
function readFields(fields: ReadonlyArray<readonly [string, Node]>, value: Record<string, unknown>, row: Row, rows: RecordRows): Record<string, unknown> {
  // Indexed: the decoder runs once per field of every record read, and an iterator here allocated more than the records.
  for (let index = 0; index < fields.length; index++) { const field = fields[index]!, item = read(field[1], row, rows); if (item !== undefined) value[field[0]] = item; }
  return value;
}
/** The value `node` maps, read from `row`; undefined when the field is absent. */
function read(node: Node, row: Row, rows: RecordRows): unknown {
  if (node.nullFlag && row[node.nullFlag] === 1) return null;
  let sideRow: Row | undefined;
  let present: boolean;
  switch (node.presence.kind) {
    case 'always': present = true; break;
    case 'column': present = row[node.presence.column] !== null || (node.kind === 'scalar' && node.blankAsNull); break;
    case 'flag': present = row[node.presence.column] === 1; break;
    case 'row': sideRow = node.kind === 'side' ? rows.children(node.table, row)[0] : undefined; present = sideRow !== undefined; break;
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
      const value = readFields(node.fields, {}, row, rows);
      return node.rest ? readTree(rows.children(node.rest, row), value) : value;
    }
    case 'union': {
      const tag = row[node.tagColumn] as string;
      return readFields(node.variants.get(tag) ?? [], { [node.tag]: tag }, row, rows);
    }
    case 'side': return read(node.inner, sideRow!, rows);
    case 'list': return rows.children(node.table, row).map((item) => read(node.table.content!, item, rows));
    case 'map': {
      const value: Record<string, unknown> = {};
      const items = rows.children(node.table, row);
      for (let index = 0; index < items.length; index++) { const item = items[index]!; setMember(value, item[node.keyColumn] as string, read(node.table.content!, item, rows)); }
      return value;
    }
    case 'freeForm': return readTree(rows.children(node.table, row));
  }
}

/**
 * Decodes one record from its root row and its child rows by table (each in the table's `orderBy` order). With
 * `visited`, the rows it decoded are added to it by table, in the order `encodeRecord` gives them: the record's rows
 * as stored, ready for a digest without encoding the record again.
 */
export function decodeRecord<T>(aggregateOf: Aggregate<T>, root: Row, children: ReadonlyMap<TablePlan, Row[]>, visited?: Encoded): T {
  visited?.set(aggregateOf.root, [root]);
  return read(aggregateOf.node, root, new RecordRows(children, visited)) as T;
}
