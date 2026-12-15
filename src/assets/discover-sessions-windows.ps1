# Native ownership evidence for live-session discovery on Windows. DiscoveryHelper (control-server/discovery-helper.ts)
# starts this once per service and owns the protocol: the C# below is compiled once, then every line read from stdin is a
# request {"paths":[...]} and every answer is one line on stdout, {"processes":[...],"owners":{...}} or {"error":"..."}.
# Both directions are UTF-8. The script ends when stdin closes, so it never outlives the service.
# It only reads: it takes no lock and never changes a process.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class AiwsNative {
 const uint QueryLimitedInformation = 0x1000;
 const int ProcessCommandLineInformation = 60, MoreData = 234, MaximumOwners = 256;
 static readonly string[] Names = { "codex", "claude", "node" };
 [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
 [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
 [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int infoClass, IntPtr info, int length, out int returned);
 [StructLayout(LayoutKind.Sequential)] public struct UniqueProcess { public int pid; public System.Runtime.InteropServices.ComTypes.FILETIME start; }
 [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct Info {
  public UniqueProcess process;
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string app;
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string service;
  public uint type, status, session;
  [MarshalAs(UnmanagedType.Bool)] public bool restartable;
 }
 [DllImport("rstrtmgr.dll",CharSet=CharSet.Unicode)] static extern int RmStartSession(out uint session,int flags,string key);
 [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint session);
 [DllImport("rstrtmgr.dll",CharSet=CharSet.Unicode)] static extern int RmRegisterResources(uint session,uint files,string[] names,uint apps,UniqueProcess[] processes,uint services,string[] serviceNames);
 [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint session,out uint needed,ref uint count,[In,Out] Info[] infos,ref uint reasons);
 public sealed class Item { public int ProcessId { get; set; } public string Name { get; set; } public string CommandLine { get; set; } public string StartedAt { get; set; } }
 // codex.exe, claude.exe and node.exe with their command line and start time, the same facts Win32_Process reports.
 public static List<Item> Processes() {
  var result = new List<Item>();
  foreach (var process in Process.GetProcesses()) using (process) {
   if (Array.IndexOf(Names, process.ProcessName.ToLowerInvariant()) < 0) continue;
   var item = new Item { ProcessId = process.Id, Name = process.ProcessName + ".exe" };
   IntPtr handle = OpenProcess(QueryLimitedInformation, false, process.Id);
   if (handle != IntPtr.Zero) try {
    long creation, exit, kernel, user;
    if (GetProcessTimes(handle, out creation, out exit, out kernel, out user)) item.StartedAt = DateTime.FromFileTimeUtc(creation).ToString("o");
    item.CommandLine = CommandLine(handle);
   } finally { CloseHandle(handle); }
   result.Add(item);
  }
  return result;
 }
 static string CommandLine(IntPtr process) {
  int length; NtQueryInformationProcess(process, ProcessCommandLineInformation, IntPtr.Zero, 0, out length);
  if (length <= 0) return null;
  IntPtr buffer = Marshal.AllocHGlobal(length);
  try {
   if (NtQueryInformationProcess(process, ProcessCommandLineInformation, buffer, length, out length) != 0) return null;
   // UNICODE_STRING: its length in bytes, then (pointer-aligned) the text.
   IntPtr text = Marshal.ReadIntPtr(buffer, IntPtr.Size);
   return text == IntPtr.Zero ? null : Marshal.PtrToStringUni(text, (ushort)Marshal.ReadInt16(buffer) / 2);
  } finally { Marshal.FreeHGlobal(buffer); }
 }
 // The processes that have the file open, from the Restart Manager. A list call costs tens of milliseconds once a
 // process holds the file, so the first call already brings room for the usual few owners instead of only asking how many.
 public static int[] Owners(string path) {
  uint handle; if(RmStartSession(out handle,0,Guid.NewGuid().ToString("N"))!=0)return new int[0];
  try {
   if(RmRegisterResources(handle,1,new[]{path},0,null,0,null)!=0)return new int[0];
   uint needed=0,count=8,reasons=0; var infos=new Info[count]; int code=RmGetList(handle,out needed,ref count,infos,ref reasons);
   if(code==MoreData) { if(needed>MaximumOwners)return new int[0]; infos=new Info[needed]; count=needed; code=RmGetList(handle,out needed,ref count,infos,ref reasons); }
   if(code!=0)return new int[0];
   var result=new List<int>(); for(int i=0;i<count;i++) result.Add(infos[i].process.pid); return result.ToArray();
  } finally { RmEndSession(handle); }
 }
}
'@
$utf8 = New-Object System.Text.UTF8Encoding $false
$reader = New-Object System.IO.StreamReader -ArgumentList ([Console]::OpenStandardInput()), $utf8
$writer = New-Object System.IO.StreamWriter -ArgumentList ([Console]::OpenStandardOutput()), $utf8
$writer.AutoFlush = $true
while ($null -ne ($line = $reader.ReadLine())) {
  if (-not $line.Trim()) { continue }
  try {
    $request = $line | ConvertFrom-Json
    $processes = @([AiwsNative]::Processes() | Where-Object { $_.Name -ne 'node.exe' -or $_.CommandLine -match '[/\\](?:@anthropic-ai[/\\]claude-code|@openai[/\\]codex)[/\\]' } | ForEach-Object {
      @{ pid = $_.ProcessId; name = $_.Name; command = $_.CommandLine; startedAt = $_.StartedAt }
    })
    $owners = @{}
    foreach ($path in $request.paths) { $owners[$path] = @([AiwsNative]::Owners($path)) }
    $answer = @{ processes = $processes; owners = $owners } | ConvertTo-Json -Depth 6 -Compress
  } catch { $answer = @{ error = $_.Exception.Message } | ConvertTo-Json -Compress }
  $writer.WriteLine($answer)
}
