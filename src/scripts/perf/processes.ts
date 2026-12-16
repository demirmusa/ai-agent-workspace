import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { promisify } from 'node:util';
import { pathKey } from '../../shared/core/paths.js';
import { WATCHDOG_MARKER } from '../../control-server/process-supervisor.js';
import { PTY_HOST_SCRIPT } from '../../control-server/pty-hosts.js';
import { LAUNCHER_ARGS_VARIABLE } from '../../control-server/windows-launch.js';

/** The processes of one AIWS installation, grouped by what they do for it. */
export interface ProcessInfo { pid: number; ppid: number; name: string; command: string; workingSetBytes: number; privateBytes: number | null }
/** AIWS's own processes, in report order. Everything else under them (agent CLIs, shells, Git) is workload. */
export const PROCESS_ROLES = ['electron-main', 'electron-renderer', 'electron-gpu', 'electron-utility', 'control-service', 'pty-host', 'conpty', 'watchdog', 'powershell-helper'] as const;
export type ProcessRole = typeof PROCESS_ROLES[number];
export interface ProcessGroup { name: string; count: number; privateBytes: number | null; workingSetBytes: number }
export interface ProcessReport {
  servicePid: number | null; rootPid: number | null;
  /** AIWS's own processes by role, then their total. */
  roles: ProcessGroup[]; total: ProcessGroup;
  /** Processes running under AIWS that are not AIWS itself, by executable: agent CLIs, shells, Git and the like. */
  workload: ProcessGroup[];
  processes: Array<{ pid: number; ppid: number; role: ProcessRole | 'workload'; name: string; privateBytes: number | null; workingSetBytes: number }>;
  note?: string;
}
export interface ProcessAnchors {
  /** The control service holding the data directory's lock. */
  servicePid: number | null;
  /** The desktop app's browser profile, when the data directory is the app's; its Electron processes name it in `--user-data-dir`. */
  profileDirectory: string | null;
  /** This snapshot: it and its own processes are left out when it runs in an AIWS terminal. */
  selfPid: number;
}

const exec = promisify(execFile);
const POWERSHELL = /^(pwsh|powershell)(\.exe)?$/i, CONPTY = /^(openconsole|conhost)(\.exe)?$/i;
const chromiumType = (command: string): string | undefined => /--type=([\w-]+)/.exec(command)?.[1];
const profileOf = (command: string): string | undefined => { const match = /--user-data-dir=(?:"([^"]+)"|(\S+))/.exec(command); return match?.[1] ?? match?.[2]; };

/** A report without processes, saying why. */
export const emptyProcessReport = (servicePid: number | null, note: string): ProcessReport => ({ servicePid, rootPid: null, roles: [], total: { name: 'total', count: 0, privateBytes: 0, workingSetBytes: 0 }, workload: [], processes: [], note });

/** Every process of this machine with its memory: Win32_Process on Windows, `ps` elsewhere. */
export async function listProcesses(): Promise<ProcessInfo[]> {
  if (process.platform === 'win32') {
    const script = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; ppid = $_.ParentProcessId; name = $_.Name; command = $_.CommandLine; ws = $_.WorkingSetSize; private = $_.PrivatePageCount } } | ConvertTo-Json -Compress';
    const { stdout } = await exec('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 60_000, maxBuffer: 256 * 1024 * 1024 });
    const rows = JSON.parse(stdout.replace(/^﻿/, '')) as Array<{ pid: number; ppid: number; name: string; command: string | null; ws: number; private: number }>;
    return rows.map((row) => ({ pid: row.pid, ppid: row.ppid, name: row.name, command: row.command ?? '', workingSetBytes: Number(row.ws) || 0, privateBytes: Number(row.private) || 0 }));
  }
  // Names and command lines may hold spaces, so each column is read on its own.
  const column = async (field: string): Promise<Map<number, string>> => {
    const { stdout } = await exec('ps', ['-A', '-o', `pid=,${field}=`], { timeout: 30_000, maxBuffer: 256 * 1024 * 1024 });
    return new Map(stdout.split('\n').map((line) => /^\s*(\d+)\s(.*)$/.exec(line)).filter((match) => match !== null).map((match) => [Number(match[1]), match[2]!.trim()]));
  };
  const [parents, sizes, names, commands] = await Promise.all([column('ppid'), column('rss'), column('comm'), column('args')]);
  return [...parents].map(([pid, ppid]) => ({ pid, ppid: Number(ppid), name: basename(names.get(pid) ?? ''), command: commands.get(pid) ?? '', workingSetBytes: Number(sizes.get(pid) ?? 0) * 1024, privateBytes: null }));
}

/** Linux counts a process's private pages in smaps_rollup; other systems have no cheap equivalent outside Windows. */
async function linuxPrivateBytes(pid: number): Promise<number | null> {
  try {
    const rollup = await readFile(`/proc/${pid}/smaps_rollup`, 'utf8');
    return [...rollup.matchAll(/^Private_(?:Clean|Dirty|Hugetlb):\s+(\d+) kB/gm)].reduce((total, match) => total + Number(match[1]) * 1024, 0);
  } catch { return null; }
}

/**
 * The processes of the installation the anchors point at: the desktop app's Electron main process and everything below it
 * (or the service and everything below it when it runs as `aiws control serve`), each with its role.
 */
export function classifyProcesses(all: ProcessInfo[], anchors: ProcessAnchors): ProcessReport {
  const byPid = new Map(all.map((item) => [item.pid, item])), children = new Map<number, ProcessInfo[]>();
  for (const item of all) {
    if (item.pid === item.ppid) continue;
    const siblings = children.get(item.ppid); if (siblings) siblings.push(item); else children.set(item.ppid, [item]);
  }
  const service = anchors.servicePid === null ? undefined : byPid.get(anchors.servicePid);
  // The desktop app runs the service in an Electron utility process; its parent, the main process, is the root. Without a
  // running service, the app's other Electron processes name its browser profile.
  const profile = anchors.profileDirectory === null ? null : pathKey(resolve(anchors.profileDirectory));
  const inProfile = (item: ProcessInfo): boolean => { const directory = profileOf(item.command); return directory !== undefined && pathKey(resolve(directory)) === profile; };
  const chromium = service ? (chromiumType(service.command) ? service : undefined) : profile === null ? undefined : all.find((item) => chromiumType(item.command) && inProfile(item));
  const root = (chromium && byPid.get(chromium.ppid)) ?? service;
  if (!root) return emptyProcessReport(null, 'No AIWS process of this data directory is running.');
  // The snapshot itself, and the npm and shell processes that started it, are not part of what it measures.
  const excluded = new Set<number>([anchors.selfPid]);
  for (let parent = byPid.get(byPid.get(anchors.selfPid)?.ppid ?? -1); parent && /perf[:-]snapshot/.test(parent.command); parent = byPid.get(parent.ppid)) excluded.add(parent.pid);
  const roles = new Map<number, ProcessRole | 'workload'>(), queue = [root];
  for (let item = queue.shift(); item; item = queue.shift()) {
    if (excluded.has(item.pid) || roles.has(item.pid)) continue;
    roles.set(item.pid, roleOf(item, root, service, roles.get(item.ppid)));
    queue.push(...children.get(item.pid) ?? []);
  }
  const members = [...roles].map(([pid, role]) => ({ ...byPid.get(pid)!, role }));
  const group = (name: string, items: typeof members): ProcessGroup => ({ name, count: items.length,
    privateBytes: items.every((item) => item.privateBytes !== null) ? items.reduce((total, item) => total + item.privateBytes!, 0) : null, workingSetBytes: items.reduce((total, item) => total + item.workingSetBytes, 0) });
  const own = members.filter((item) => item.role !== 'workload'), workload = members.filter((item) => item.role === 'workload');
  return {
    servicePid: service?.pid ?? null, rootPid: root.pid,
    roles: PROCESS_ROLES.map((role) => group(role, own.filter((item) => item.role === role))).filter((item) => item.count), total: group('total', own),
    workload: [...new Set(workload.map((item) => item.name))].map((name) => group(name, workload.filter((item) => item.name === name))).sort((a, b) => (b.privateBytes ?? b.workingSetBytes) - (a.privateBytes ?? a.workingSetBytes)),
    processes: members.map(({ pid, ppid, role, name, privateBytes, workingSetBytes }) => ({ pid, ppid, role, name, privateBytes, workingSetBytes })),
  };
}

function roleOf(item: ProcessInfo, root: ProcessInfo, service: ProcessInfo | undefined, parentRole: ProcessRole | 'workload' | undefined): ProcessRole | 'workload' {
  if (item.pid === service?.pid) return 'control-service';
  if (item.pid === root.pid) return 'electron-main';
  const type = chromiumType(item.command);
  if (type === 'renderer') return 'electron-renderer';
  if (type === 'gpu-process') return 'electron-gpu';
  if (type) return 'electron-utility';
  if (item.command.includes(PTY_HOST_SCRIPT)) return 'pty-host';
  if (item.command.includes(WATCHDOG_MARKER)) return 'watchdog';
  // PowerShell the service runs itself (session discovery, process sweeps) or that launches an agent CLI for a PTY.
  if (POWERSHELL.test(item.name) && (item.ppid === service?.pid || item.command.includes(LAUNCHER_ARGS_VARIABLE))) return 'powershell-helper';
  if (parentRole === 'pty-host' && CONPTY.test(item.name)) return 'conpty';
  return 'workload';
}

/** The installation's processes with their memory; on Linux private memory is read for its own processes only. */
export async function processReport(anchors: ProcessAnchors): Promise<ProcessReport> {
  const all = await listProcesses(), report = classifyProcesses(all, anchors);
  if (process.platform !== 'linux') return report;
  const members = new Set(report.processes.map((item) => item.pid));
  return classifyProcesses(await Promise.all(all.map(async (item) => members.has(item.pid) ? { ...item, privateBytes: await linuxPrivateBytes(item.pid) } : item)), anchors);
}
