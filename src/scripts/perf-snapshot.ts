/**
 * `npm run perf:snapshot`: measures this machine's AIWS installation (processes, database, service metrics), prints it as
 * JSON and as a table, and compares two saved snapshots. See "Performance" in wiki/Development.md.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { renderComparison, renderSnapshot, takeSnapshot, type PerfSnapshot } from './perf/snapshot.js';

const USAGE = `Usage: npm run perf:snapshot [-- --out <file>]
       npm run perf:snapshot -- --compare <before.json> <after.json>`;
// npm runs scripts in the package folder; paths are relative to where the command was typed.
const path = (file: string): string => resolve(process.env.INIT_CWD ?? process.cwd(), file);
const read = async (file: string): Promise<PerfSnapshot> => JSON.parse(await readFile(path(file), 'utf8')) as PerfSnapshot;

async function main(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(USAGE); return 0; }
  if (args[0] === '--compare') {
    if (args.length !== 3) { console.error(USAGE); return 2; }
    console.log(renderComparison(await read(args[1]!), await read(args[2]!)));
    return 0;
  }
  if (args.length && (args[0] !== '--out' || args.length !== 2)) { console.error(USAGE); return 2; }
  const snapshot = await takeSnapshot();
  console.log(JSON.stringify(snapshot, null, 2));
  console.log(`\n${renderSnapshot(snapshot)}`);
  if (args[0] === '--out') { await writeFile(path(args[1]!), `${JSON.stringify(snapshot, null, 2)}\n`); console.log(`\nSaved to ${path(args[1]!)}`); }
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
