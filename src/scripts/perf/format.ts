/** The one place `npm run perf:snapshot` turns numbers into text, for snapshots and comparisons alike. */
export type Unit = 'bytes' | 'bytes/s' | 'ms' | 'count' | 'per s' | 'per min';

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];
const decimal = (value: number, digits: number): string => value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });

/** A value in its unit; '-' when a snapshot does not have it. */
export function formatValue(value: number | null | undefined, unit: Unit): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '-';
  if (unit === 'bytes' || unit === 'bytes/s') {
    let scaled = Math.abs(value), index = 0;
    while (scaled >= 1024 && index < BYTE_UNITS.length - 1) { scaled /= 1024; index++; }
    return `${value < 0 ? '-' : ''}${index ? decimal(scaled, 1) : scaled} ${BYTE_UNITS[index]}${unit === 'bytes/s' ? '/s' : ''}`;
  }
  if (unit === 'ms') return `${decimal(value, Math.abs(value) < 10 ? 2 : 1)} ms`;
  if (unit === 'count') return decimal(value, Number.isInteger(value) ? 0 : 2);
  return `${decimal(value, 2)} ${unit === 'per s' ? '/s' : '/min'}`;
}

/** The difference between two values, with its percentage when the first is not zero. */
export function formatChange(before: number | null | undefined, after: number | null | undefined, unit: Unit): string {
  if (before === null || before === undefined || after === null || after === undefined) return '-';
  const delta = after - before;
  if (delta === 0) return '0';
  const percent = before ? ` (${delta > 0 ? '+' : ''}${decimal(delta / Math.abs(before) * 100, 1)}%)` : '';
  return `${delta > 0 ? '+' : ''}${formatValue(delta, unit)}${percent}`;
}

/** A plain-text table: the first column left-aligned, the others right-aligned. */
export function renderTable(header: string[], rows: string[][]): string {
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => (row[column] ?? '').length)));
  const line = (cells: string[]): string => cells.map((cell, column) => column ? cell.padStart(widths[column]!) : cell.padEnd(widths[column]!)).join('  ').trimEnd();
  return [line(header), line(widths.map((width) => '-'.repeat(width))), ...rows.map(line)].join('\n');
}
