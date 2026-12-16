import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { vi } from 'vitest';

/**
 * Puts fake agent CLIs named `names` first on PATH; the PTY host comes from the shared test setup. Each is an interactive
 * stand-in for an agent TUI: it records how it was started (in a proof file per process) and talks over the PTY. On Windows
 * it is a batch launcher, or with `powershell` a PowerShell one, which can also take multi-line arguments such as a prompt.
 */
export function fakeAgentCli(root: string, names: string[], { powershell = false } = {}): { proof: (name: string) => string } {
  const bin = join(root, 'bin'), proofs = join(root, 'proofs'); mkdirSync(bin); mkdirSync(proofs);
  const script = join(bin, 'fake-agent.cjs');
  writeFileSync(script, `const fs=require('node:fs'),path=require('node:path');const [name,...args]=process.argv.slice(2);
fs.writeFileSync(path.join(${JSON.stringify(proofs)},name+'-'+process.pid+'.json'),JSON.stringify({name,args,cwd:process.cwd(),pid:process.pid,tty:process.stdin.isTTY,aiws:Object.keys(process.env).filter(key=>key.startsWith('AIWS_'))}));
process.stdin.setRawMode(true);process.stdout.write(name.toUpperCase()+'-TUI-READY\\r\\n');
process.stdin.on('data',data=>{const text=data.toString();if(text.includes('q'))process.exit(4);process.stdout.write('AGENT-HEARD:'+text.trim()+'\\r\\n');});`);
  for (const name of names) {
    if (process.platform === 'win32' && powershell) writeFileSync(join(bin, `${name}.ps1`), `& "${process.execPath}" "${script}" ${name} @args\r\nexit $LASTEXITCODE\r\n`);
    else if (process.platform === 'win32') writeFileSync(join(bin, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "${script}" ${name} %*\r\n`);
    else writeFileSync(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" ${name} "$@"\n`, { mode: 0o755 });
  }
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  vi.stubEnv(pathKey, bin + delimiter + (process.env[pathKey] ?? ''));
  vi.stubEnv('AIWS_TERMINAL_SECRET', 'must-not-leak');
  return { proof: (name) => { const file = readdirSync(proofs).find((entry) => entry.startsWith(`${name}-`)); return file ? join(proofs, file) : ''; } };
}
