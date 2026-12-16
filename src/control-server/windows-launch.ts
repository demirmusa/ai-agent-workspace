import { execFile, spawn, spawnSync, type ExecFileException } from 'node:child_process';

/**
 * Spawn `detached` for a helper that must outlive, or stay outside, the process that starts it. On Windows Node puts a
 * process into a kill-on-close job of its own once it starts a child that is not detached, and puts every such child in
 * it too: the child dies the moment its parent does, and a job made for the parent afterwards nests under that one, so
 * its processes die with the parent as well. A detached child stays out of it. Elsewhere this is false: detached would
 * start a new session there.
 */
export const DETACHED_ON_WINDOWS = process.platform === 'win32';

export interface PowerShellHost { executable: string; standardArguments: boolean }
let cachedHost: PowerShellHost | undefined;
function hostFrom(status: number | null, stdout: string): PowerShellHost {
  const version = /PowerShell\s+(\d+)\.(\d+)/i.exec(stdout);
  const standardArguments = status === 0 && Boolean(version && (Number(version[1]) > 7 || Number(version[1]) === 7 && Number(version[2]) >= 3));
  return { executable: standardArguments ? 'pwsh.exe' : 'powershell.exe', standardArguments };
}
function powerShellHost(): PowerShellHost {
  if (cachedHost) return cachedHost;
  const probe = spawnSync('pwsh.exe', ['--version'], { windowsHide: true, timeout: 2500, maxBuffer: 1024, encoding: 'utf8' });
  return cachedHost = hostFrom(probe.status, probe.stdout ?? '');
}
/** Probe PowerShell in the background at startup, so the first launch does not wait for it. */
export function warmPowerShellHost(): void {
  if (process.platform !== 'win32' || cachedHost) return;
  execFile('pwsh.exe', ['--version'], { windowsHide: true, timeout: 2500, maxBuffer: 1024, encoding: 'utf8' }, (error, stdout) => {
    cachedHost ??= hostFrom(error ? 1 : 0, stdout ?? '');
  });
}

function taskkill(pid: number): Promise<void> {
  return new Promise((resolve) => {
    const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.once('error', () => resolve()); killer.once('close', () => resolve());
  });
}
/**
 * taskkill /T only sees the children that exist when it runs, so a launcher killed while it starts can
 * leave behind the process it creates a moment later. Such orphans keep the dead launcher as their parent
 * and are swept up afterwards; the creation time excludes unrelated processes of a recycled parent ID.
 */
export async function killWindowsProcessTree(pid: number, startedAt: number): Promise<void> {
  await taskkill(pid);
  const script = `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${pid}' | Where-Object { $_.CreationDate -ge [DateTimeOffset]::FromUnixTimeMilliseconds(${Math.floor(startedAt) - 1000}).LocalDateTime } | ForEach-Object { $_.ProcessId }`;
  const orphans = await new Promise<number[]>((resolve) => execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 10_000, encoding: 'utf8' },
    (error, stdout) => resolve(error ? [] : stdout.split(/\s+/).map(Number).filter((value) => Number.isInteger(value) && value > 0))));
  await Promise.all(orphans.map(taskkill));
}

// Windows job objects without a native module: a short PowerShell calls the Win32 API for the process named in
// AIWS_JOB_PROCESS. JOBOBJECT_EXTENDED_LIMIT_INFORMATION (class 9) holds LimitFlags at offset 16 on 32 and 64 bit.
const JOB_API = String.raw`Add-Type -Namespace AiwsJob -Name Native -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetInformationJobObject(IntPtr job, int infoClass, byte[] info, int length);
[DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(int access, bool inherit, int pid);
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess, out IntPtr target, int access, bool inherit, int options);
[DllImport("kernel32.dll")] public static extern IntPtr GetCurrentProcess();
'@
$native = [AiwsJob.Native]
function Fail($step) { [Console]::Out.WriteLine("error $step $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"); exit 1 }
function Limit($job, $flags) { $size = if ([IntPtr]::Size -eq 8) { 144 } else { 112 }; $info = New-Object byte[] $size; [BitConverter]::GetBytes([int]$flags).CopyTo($info, 16); $native::SetInformationJobObject($job, 9, $info, $size) }
$process = $native::OpenProcess(0x0141, $false, [int]$env:AIWS_JOB_PROCESS); if ($process -eq [IntPtr]::Zero) { Fail 'open' }
`;
/** JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE and JOB_OBJECT_LIMIT_BREAKAWAY_OK: a program that asks to leave the job (a browser a CLI opens) may. */
const KILL_ON_CLOSE = 0x2000, BREAKAWAY_OK = 0x800;
// The handle is duplicated into the process before the process joins the job, so the job never closes with this script.
const CONTAIN = `${JOB_API}$job = $native::CreateJobObjectW([IntPtr]::Zero, [IntPtr]::Zero); if ($job -eq [IntPtr]::Zero) { Fail 'create' }
if (-not (Limit $job ${KILL_ON_CLOSE | BREAKAWAY_OK})) { Fail 'limit' }
$target = [IntPtr]::Zero; if (-not $native::DuplicateHandle($native::GetCurrentProcess(), $job, $process, [ref]$target, 0, $false, 2)) { Fail 'duplicate' }
if (-not $native::AssignProcessToJobObject($job, $process)) { Fail 'assign' }
[Console]::Out.WriteLine("ok $target")`;
const RELEASE = `${JOB_API}$job = [IntPtr]::Zero; if (-not $native::DuplicateHandle($process, [IntPtr][long]$env:AIWS_JOB_HANDLE, $native::GetCurrentProcess(), [ref]$job, 0, $false, 2)) { Fail 'duplicate' }
if (-not (Limit $job ${BREAKAWAY_OK})) { Fail 'limit' }
[Console]::Out.WriteLine('ok')`;
/**
 * Runs PowerShell for a job script and passes on its output. The process to contain must not start a child that is not
 * detached before it is in its job (DETACHED_ON_WINDOWS), and PowerShell does nothing without a console, which a detached
 * process lacks: so this short Node process is started detached and starts PowerShell itself.
 */
const JOB_RELAY = String.raw`require('node:child_process').execFile('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',process.env.AIWS_JOB_SCRIPT],{windowsHide:true,timeout:20000,encoding:'utf8'},(error,stdout,stderr)=>{process.stdout.write(stdout||'');process.stderr.write(stderr||(error?error.message:''))})`;
function jobScript(script: string, pid: number, handle = 0): Promise<string> {
  // PowerShell 7's module path in the environment can break Windows PowerShell's own modules.
  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1', AIWS_JOB_SCRIPT: script, AIWS_JOB_PROCESS: String(pid), AIWS_JOB_HANDLE: String(handle) }; delete env.PSModulePath;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', JOB_RELAY], { env, windowsHide: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => { stdout += text; }); child.stderr.setEncoding('utf8').on('data', (text: string) => { stderr += text; });
    const timer = setTimeout(() => child.kill(), 25_000);
    child.once('error', (error) => { clearTimeout(timer); resolve(`error ${error.message}`); });
    child.once('close', () => { clearTimeout(timer); resolve(/^(ok.*|error .*)$/m.exec(stdout)?.[1] ?? `error ${(stderr || 'no answer').trim().split(/\r?\n/)[0]}`); });
  });
}
/**
 * Puts process `pid` into a new job object that kills every process in it when the job's last handle closes, and leaves
 * that handle in the process itself: the process and everything it starts from then on end together, also when it is
 * killed (taskkill /F) or crashes. Returns the job's handle in the process, or why it could not be done.
 */
export async function containInJob(pid: number): Promise<{ handle: number } | { error: string }> {
  const answer = await jobScript(CONTAIN, pid), handle = Number(/^ok (\d+)$/.exec(answer)?.[1]);
  return handle > 0 ? { handle } : { error: `Windows job object: ${answer}` };
}
/** Clears the kill-on-close limit of a job containInJob made, so the processes still in it outlive the process that ends now. */
export async function releaseJob(pid: number, handle: number): Promise<void> { await jobScript(RELEASE, pid, handle); }

/** cmd.exe re-parses a batch launcher's command line: these characters can end a quoted argument, expand a variable or start a new command. */
const CMD_UNSAFE = /["%^&|<>()!\r\n]/;
/**
 * Runs a CLI found on PATH and collects its output. Batch launchers need cmd.exe, so the arguments must be fixed
 * words and the path must not contain cmd metacharacters; null when they do and the CLI cannot be run safely.
 */
export function execCli(path: string, args: readonly string[], options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; cwd?: string }): Promise<{ error: ExecFileException | null; stdout: string; stderr: string }> | null {
  const batch = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(path);
  if (batch && (/["%^&|<>]/.test(path) || args.some((arg) => !arg || /\s/.test(arg) || CMD_UNSAFE.test(arg)))) return null;
  // cmd.exe resolves %~dp0 of a quoted bare name to the working directory, where npm.cmd then fails to find its own files.
  const launcher = /[\\/\s]/.test(path) ? `"${path}"` : path;
  const [file, argv] = batch ? [options.env.ComSpec ?? options.env.COMSPEC ?? 'cmd.exe', ['/d', '/s', '/c', `"${launcher} ${args.join(' ')}"`]] : [path, [...args]];
  return new Promise((resolve) => {
    execFile(file, argv, { ...options, windowsHide: true, encoding: 'utf8', windowsVerbatimArguments: batch }, (error, stdout, stderr) => resolve({ error, stdout: stdout ?? '', stderr: stderr ?? '' }));
  });
}

/** Carries a launched CLI's arguments as JSON; the launcher's PowerShell command line names it. */
export const LAUNCHER_ARGS_VARIABLE = 'AIWS_EXEC_ARGS';
const BATCH_GUARD = String.raw`$aiwsCommand = Get-Command -Name $env:AIWS_EXECUTABLE -CommandType Application,ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1; if ($aiwsCommand -and $aiwsCommand.Path -match '\.(cmd|bat)$' -and @($aiwsArgs | Where-Object { $_ -match '["%\r\n]' }).Count) { [Console]::Error.WriteLine("$($aiwsCommand.Path) is a batch launcher; cmd.exe cannot pass an argument containing a quote, % or a line break safely. Install the native or PowerShell launcher of this CLI."); exit 1 }; `;
/**
 * No user argument becomes PowerShell source; PS 7.3+ preserves native argv quotes. A command that resolves to a
 * .cmd/.bat launcher runs through cmd.exe, which cannot keep an argument holding a quote, % or a line break intact
 * (a prompt such as `a" & calc` would start another command), so such arguments are refused for batch launchers.
 */
export function windowsLauncher(executable: string, args: string[], env: NodeJS.ProcessEnv, host?: PowerShellHost): { executable: string; args: string[]; env: NodeJS.ProcessEnv } {
  if (process.platform !== 'win32' || /\.(?:exe|com)$/i.test(executable)) return { executable, args, env };
  const shell = host ?? powerShellHost();
  if (!shell.standardArguments && args.some((arg) => arg.includes('"') || arg === '' || /\s/.test(arg) && /\\$/.test(arg))) throw new Error('This Windows launcher requires PowerShell 7.3 or newer to preserve quoted or empty CLI arguments. Install PowerShell 7.3+ or use a native .exe launcher. Plain flags such as --yolo remain supported by Windows PowerShell.');
  return { executable: shell.executable, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    `${shell.standardArguments ? "$PSNativeCommandArgumentPassing = 'Standard'; " : ''}[string[]]$aiwsArgs = ConvertFrom-Json $env:${LAUNCHER_ARGS_VARIABLE}; ${BATCH_GUARD}& $env:AIWS_EXECUTABLE @aiwsArgs; if ($null -eq $LASTEXITCODE) { exit 0 }; exit $LASTEXITCODE`],
    env: { ...env, AIWS_EXECUTABLE: executable, [LAUNCHER_ARGS_VARIABLE]: JSON.stringify(args) } };
}
