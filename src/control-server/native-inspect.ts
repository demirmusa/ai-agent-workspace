import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { nativeBinary } from '../shared/core/native-binary.js';
import { ControlError } from './types.js';

/** One offline native process for a batch. Drain both pipes concurrently and
 * consume each result immediately so large batches do not queue in the heap. */
export async function inspectNative(command: string, input: Iterable<string> | AsyncIterable<Buffer | string>, receive: (value: unknown) => void): Promise<void> {
  const child = spawn(nativeBinary(), ['control', 'inspect', command], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const output = async () => {
    let pending = '';
    for await (const data of child.stdout.setEncoding('utf8')) {
      const text = pending + data;
      let start = 0;
      for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
        receive(JSON.parse(text.slice(start, end)));
        start = end + 1;
      }
      pending = text.slice(start);
    }
    if (pending) throw new Error('Incomplete native inspection response.');
  };
  try {
    const [[code]] = await Promise.all([once(child, 'close'), pipeline(input, child.stdin), output()]);
    if (code !== 0) throw new Error('Native inspection failed.');
  } catch (error) {
    if (error instanceof ControlError) throw error;
    throw new ControlError(`Native ${command} inspection failed. Check that the aiws binary was built with this controller (npm run build).`, 500);
  } finally { if (child.exitCode === null) child.kill(); }
}
