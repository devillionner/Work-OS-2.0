# Вимикає звук Viber Desktop у мікшері Windows (лише цій програмі, без прав адміністратора): для кожного активного пристрою виводу
# звуку шукає аудіосесії процесів Viber і ставить їм «без звуку» й гучність 0. Windows пам'ятає гучність програми, тож після
# перезапуску Viber лишається тихим. Сесія з'являється лише тоді, коли Viber уперше щось програв, тому runner викликає це повторно.
# Відповідь — один рядок JSON: скільки сесій Viber знайдено й заглушено.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type @'
using System; using System.Runtime.InteropServices; using System.Collections.Generic;
namespace WorkOsAudio {
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorCom {}
  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int dataFlow, int stateMask, out IMMDeviceCollection devices);
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
  }
  [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceCollection { int GetCount(out int count); int Item(int index, out IMMDevice device); }
  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice { int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface); }
  [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionManager2 {
    int GetAudioSessionControl(IntPtr a, int b, out IntPtr c);
    int GetSimpleAudioVolume(IntPtr a, int b, out IntPtr c);
    int GetSessionEnumerator(out IAudioSessionEnumerator sessions);
  }
  [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionEnumerator { int GetCount(out int count); int GetSession(int index, out IAudioSessionControl2 session); }
  [ComImport, Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionControl2 {
    int GetState(out int s); int GetDisplayName(out IntPtr n); int SetDisplayName(IntPtr n, IntPtr g); int GetIconPath(out IntPtr p); int SetIconPath(IntPtr p, IntPtr g);
    int GetGroupingParam(out Guid g); int SetGroupingParam(ref Guid g, IntPtr c); int RegisterAudioSessionNotification(IntPtr n); int UnregisterAudioSessionNotification(IntPtr n);
    int GetSessionIdentifier(out IntPtr id); int GetSessionInstanceIdentifier(out IntPtr id); int GetProcessId(out uint pid);
  }
  [ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface ISimpleAudioVolume { int SetMasterVolume(float level, ref Guid ctx); int GetMasterVolume(out float level); int SetMute(bool mute, ref Guid ctx); int GetMute(out bool mute); }
  public static class Mixer {
    public static int MuteProcesses(int[] pids) {
      var set = new HashSet<uint>(); foreach (var p in pids) set.Add((uint)p);
      var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorCom());
      IMMDeviceCollection devices; enumerator.EnumAudioEndpoints(0, 1, out devices);   // eRender, DEVICE_STATE_ACTIVE
      int count; devices.GetCount(out count); int muted = 0; Guid empty = Guid.Empty;
      Guid iidManager = typeof(IAudioSessionManager2).GUID;
      for (int i = 0; i < count; i++) {
        IMMDevice device; devices.Item(i, out device);
        object o; device.Activate(ref iidManager, 23, IntPtr.Zero, out o);             // CLSCTX_ALL
        var manager = (IAudioSessionManager2)o;
        IAudioSessionEnumerator sessions; manager.GetSessionEnumerator(out sessions);
        int n; sessions.GetCount(out n);
        for (int j = 0; j < n; j++) {
          IAudioSessionControl2 session; sessions.GetSession(j, out session);
          uint pid; session.GetProcessId(out pid);
          if (!set.Contains(pid)) continue;
          var volume = (ISimpleAudioVolume)session;
          volume.SetMute(true, ref empty); volume.SetMasterVolume(0f, ref empty); muted++;
        }
      }
      return muted;
    }
  }
}
'@
$pids = @(Get-Process -Name Viber -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
if (-not $pids.Count) { [Console]::Out.WriteLine((@{ ok = $true; running = $false; muted = 0 } | ConvertTo-Json -Compress)); exit 0 }
try {
    $muted = [WorkOsAudio.Mixer]::MuteProcesses([int[]]$pids)
    [Console]::Out.WriteLine((@{ ok = $true; running = $true; muted = $muted } | ConvertTo-Json -Compress))
} catch {
    [Console]::Out.WriteLine((@{ ok = $false; reason = 'mute_failed'; detail = [string]$_.Exception.Message } | ConvertTo-Json -Compress))
}
