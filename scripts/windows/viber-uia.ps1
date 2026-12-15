# Viber Desktop (Qt6/QML) через UI Automation: один виклик — одна команда, відповідь — один рядок JSON (Windows PowerShell 5.1, без прав адміністратора).
#   status          чи запущено, які діалоги відкриті, чи відкрита розмова, скільки символів у полі повідомлення
#   info            версія Viber Desktop і збірка Windows (відбиток середовища)
#   window          стан вікна (-Button state|restore|minimize): згорнуте вікно відновлюється без активації й без фокусу
#   geometry        екранні координати (фізичні пікселі): вікно, розмова, шапка (смуга назви чату), поле повідомлення, рядки списку чатів
#   messages        тексти повідомлень, видимих у стрічці відкритої розмови (UIA віддає повний текст; Y і X потрібні, щоб знайти останнє)
#   set-text/clear  записати/очистити поле повідомлення (кліки й символи через PostMessage, без активації вікна); текст у Base64 (UTF-8)
#   send            натиснути «Надіслати», але ЛИШЕ коли в полі рівно очікуваний текст (-ExpectBase64)
#   search          записати текст у поле пошуку (-TextBase64); search-clear — очистити
#   open-row        відкрити чат зі списку ліворуч (-Index порядковий номер видимого рядка, -Y очікуване положення: рядок має лишитись на місці)
#   attach          натиснути «+» (діалог «Send a file» відкривається окремим вікном: далі viber-dialog.ps1)
#   preview         стан вікна перегляду фото (підпис, кнопки, межі); preview-caption записує підпис, preview-send надсилає (лише з тим самим підписом),
#                   preview-close закриває перегляд без відправки
#   scroll-bottom   кнопка «до кінця стрічки»; wheel — прокрутка стрічки колесом (-Index дельта у «клацаннях», додатне — вгору)
#   dismiss         натиснути кнопку діалогу чи рекламної панелі за назвою (-Button, за замовчуванням OK)
#   close-popup     закрити діалог «×» без дії
#   open-link       відкрити запрошення спільноти (-TextBase64: viber://community_invite?data=…), без активації вікна
#   launch          запустити Viber Desktop у фоні (-TextBase64: шлях до Viber.exe): згорнутим і без активації, людині лишається її вікно
# Вікно Viber, закрите в трей (процес є, вікна не видно), кожна команда сама повертає згорнутим без активації (UIA не бачить схованих вікон).
# Відновлене для роботи вікно стоїть під усіма іншими (HWND_BOTTOM): гра чи інше вікно людини лишаються зверху.
# Важливо: Viber НЕ віддає через UIA назву чату (ні в шапці, ні в списку, ні в перегляді фото): ця команда нічого не знає про те, який чат відкрито.
# Тому вона не вирішує, КУДИ писати; запобіжник «це саме потрібний чат» (OCR шапки) мусить бути окремим і до `send`/`preview-send`.
param(
    [Parameter(Mandatory = $true)][ValidateSet('status', 'info', 'window', 'geometry', 'messages', 'set-text', 'clear', 'send', 'search', 'search-clear', 'open-row', 'attach', 'preview', 'preview-caption', 'preview-send', 'preview-close', 'scroll-bottom', 'wheel', 'dismiss', 'open-link', 'close-popup', 'leave-search', 'open-notes', 'launch', 'foreground', 'paste-image')][string]$Command,
    [string]$TextBase64 = '',
    [string]$ExpectBase64 = '',
    [string]$Button = 'OK',
    [int]$Index = -1,
    [int]$Y = -1
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
# Нативні виклики Win32 збираються з C# один раз і лежать бібліотекою в state\native (кеш за SHA-256 коду): Add-Type з кодом
# щоразу запускає компілятор (≈ 0,85 с), а помічник викликається десятки разів на один чат. Не вийшло зібрати в файл — як раніше, у пам'ять.
function Import-Native([string]$Source, [string]$Tag) {
    try {
        $sha = [Security.Cryptography.SHA256]::Create()
        $hash = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Source))) -replace '-', '').Substring(0, 16)
        $dir = Join-Path $env:LOCALAPPDATA 'WorkOS\state\native'
        $dll = Join-Path $dir "$Tag-$hash.dll"
        if (-not (Test-Path -LiteralPath $dll)) {
            New-Item -ItemType Directory -Force -Path $dir | Out-Null
            $tmp = Join-Path $dir "$Tag-$hash.$PID.dll"
            Add-Type -TypeDefinition $Source -OutputAssembly $tmp -OutputType Library
            Move-Item -LiteralPath $tmp -Destination $dll -Force -ErrorAction SilentlyContinue
            if (-not (Test-Path -LiteralPath $dll)) { $dll = $tmp }
        }
        Add-Type -Path $dll
    } catch { Add-Type -TypeDefinition $Source }
}
Import-Native @'
using System; using System.Runtime.InteropServices;
public class VU {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr h, bool altTab);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll", EntryPoint = "PostMessageW")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [StructLayout(LayoutKind.Sequential)] public struct WINDOWPLACEMENT { public int length, flags, showCmd; public POINT ptMin, ptMax; public RECT rcNormal; }
  [DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);
  [DllImport("user32.dll")] public static extern bool SetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, System.Text.StringBuilder s, int n);
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
  /// Найбільше сховане вікно Qt процесу: головне вікно Viber, закрите в трей.
  public static IntPtr HiddenQtWindow(uint pid) {
    IntPtr best = IntPtr.Zero; long bestArea = 0;
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid || IsWindowVisible(h)) return true;
      var sb = new System.Text.StringBuilder(256); GetClassName(h, sb, 256);
      if (!sb.ToString().StartsWith("Qt") || sb.ToString().IndexOf("QWindow", StringComparison.Ordinal) < 0) return true;
      RECT r; GetWindowRect(h, out r); long area = (long)(r.R - r.L) * (r.B - r.T);
      if (area > bestArea) { bestArea = area; best = h; }
      return true;
    }, IntPtr.Zero);
    return bestArea >= 300 * 300 ? best : IntPtr.Zero;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct STARTUPINFO {
    public int cb; public string lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
  [StructLayout(LayoutKind.Sequential)] public struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool CreateProcess(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  /// Запуск із вікном «згорнуте, без активації» (STARTF_USESHOWWINDOW + SW_SHOWMINNOACTIVE): перший ShowWindow програми бере це значення.
  public static int StartMinimized(string exe) {
    var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(si); si.dwFlags = 1; si.wShowWindow = 7;
    PROCESS_INFORMATION pi;
    // CREATE_BREAKAWAY_FROM_JOB (3.24.26): помічник живе в job-об'єкті runner (libuv: дітей убивають разом із батьком), і Viber, запущений
    // звідси, закривався при кожному перезапуску чи оновленні runner, а свіжий запуск давав збої. Не дозволено вийти з job — запуск як раніше.
    if (!CreateProcess(exe, "\"" + exe + "\"", IntPtr.Zero, IntPtr.Zero, false, 0x01000000, IntPtr.Zero, System.IO.Path.GetDirectoryName(exe), ref si, out pi)
        && !CreateProcess(exe, "\"" + exe + "\"", IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, System.IO.Path.GetDirectoryName(exe), ref si, out pi)) return 0;
    CloseHandle(pi.hThread); CloseHandle(pi.hProcess); return pi.dwProcessId;
  }
  [StructLayout(LayoutKind.Sequential)] public struct MONITORINFO { public int cbSize; public RECT rcMonitor, rcWork; public uint dwFlags; }
  [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
  /// Стан користувача для сповіщень: 3 — ексклюзивний повний екран Direct3D (гра згорнеться від будь-якої активації іншого вікна),
  /// 2 — інша програма на весь екран (вікно без рамки, презентація).
  [DllImport("shell32.dll")] public static extern int SHQueryUserNotificationState(out int state);
  [DllImport("user32.dll")] public static extern bool GetMonitorInfo(IntPtr m, ref MONITORINFO i);
  /// Активне вікно займає весь монітор (гра, відео на весь екран). Робочий стіл і панель задач не рахуються.
  public static bool ForegroundFullscreen(out uint pid) {
    pid = 0;
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) return false;
    GetWindowThreadProcessId(h, out pid);
    var sb = new System.Text.StringBuilder(64); GetClassName(h, sb, 64);
    string cls = sb.ToString();
    if (cls == "Progman" || cls == "WorkerW" || cls == "Shell_TrayWnd") return false;
    RECT r; if (!GetWindowRect(h, out r)) return false;
    var mi = new MONITORINFO(); mi.cbSize = Marshal.SizeOf(mi);
    if (!GetMonitorInfo(MonitorFromWindow(h, 2), ref mi)) return false;
    return r.L <= mi.rcMonitor.L && r.T <= mi.rcMonitor.T && r.R >= mi.rcMonitor.R && r.B >= mi.rcMonitor.B;
  }
  public struct RECT { public int L, T, R, B; }
  public struct POINT { public int X, Y; }
}
'@ 'viber-uia'
[void][VU]::SetProcessDPIAware()
# Контроль фокусу: команди, що щось змінюють у Viber, не мають забирати активне вікно в людини (Viber може бути на іншому робочому столі, і Windows
# перемкне екран). Активне вікно до дії порівнюється з активним після неї; зміну віддаємо у відповіді (focusStolen), і адаптер зупиняється.
$fgBefore = [VU]::GetForegroundWindow()
$mutating = @('set-text', 'clear', 'send', 'search', 'search-clear', 'open-row', 'attach', 'preview-caption', 'preview-send', 'preview-close', 'scroll-bottom', 'wheel', 'dismiss', 'open-link', 'close-popup', 'leave-search', 'open-notes', 'paste-image') -contains $Command
$AE = [System.Windows.Automation.AutomationElement]
$Walker = [System.Windows.Automation.TreeWalker]::RawViewWalker

function Reply($value) {
    if ($script:mutating -and $value -is [hashtable]) {
        $fgAfter = [VU]::GetForegroundWindow()
        if ($fgAfter -ne $script:fgBefore -and $script:hwnd -and $fgAfter -eq $script:hwnd) {
            # Viber сам вийшов наперед (27.11 так робив «Надіслати» в перегляді фото): одразу повертаємо людині її вікно, як після open-link.
            # Пауза автопосту — лише коли повернути не вдалось.
            for ($i = 0; $i -lt 3 -and $script:fgBefore -ne [IntPtr]::Zero -and [VU]::GetForegroundWindow() -eq $script:hwnd; $i++) {
                [VU]::SwitchToThisWindow($script:fgBefore, $true); Start-Sleep -Milliseconds 300
            }
            # 3.24.53: SwitchToThisWindow з фонового процесу Windows інколи не виконує (замок переднього плану; 2026-12-10 «scroll-bottom»
            # лишив Viber наперед, і автопост став на 30 хв). Згортання Viber Windows виконує завжди й сам активує попереднє вікно; далі
            # Viber одразу показується назад без активації й під усіма вікнами (згорнутий Qt не малює кадр і не віддає дерево UIA).
            if ([VU]::GetForegroundWindow() -eq $script:hwnd) {
                [void][VU]::ShowWindow($script:hwnd, 6); Start-Sleep -Milliseconds 250
                [void][VU]::ShowWindow($script:hwnd, 4)
                [void][VU]::SetWindowPos($script:hwnd, [IntPtr]1, 0, 0, 0, 0, 0x0013)
                Start-Sleep -Milliseconds 200
                if ([VU]::GetForegroundWindow() -eq $script:hwnd -and $script:fgBefore -ne [IntPtr]::Zero) { [VU]::SwitchToThisWindow($script:fgBefore, $true); Start-Sleep -Milliseconds 200 }
            }
            if ([VU]::GetForegroundWindow() -eq $script:hwnd) { $value['focusStolen'] = $true } else { $value['focusRestored'] = $true }
        }
    }
    [Console]::Out.WriteLine(($value | ConvertTo-Json -Compress -Depth 8)); exit 0
}
function FromB64([string]$value) { if (-not $value) { return '' } return [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($value)) }

# Повертає людині її вікно, якщо Viber вийшов наперед (запуск, повернення з трею).
function Give-BackForeground([IntPtr]$own) {
    for ($i = 0; $i -lt 5 -and $script:fgBefore -ne [IntPtr]::Zero -and [VU]::GetForegroundWindow() -ne $script:fgBefore -and ($own -eq [IntPtr]::Zero -or [VU]::GetForegroundWindow() -eq $own -or [VU]::GetForegroundWindow() -eq [IntPtr]::Zero); $i++) {
        [VU]::SwitchToThisWindow($script:fgBefore, $true); Start-Sleep -Milliseconds 300
    }
}

# Людина в грі чи відео на весь екран: адаптер у цей час Viber не чіпає (2026-12-01 тестова відправка на мить забрала фокус у гри).
if ($Command -eq 'foreground') {
    $fgPid = [uint32]0
    $full = [VU]::ForegroundFullscreen([ref]$fgPid)
    $fgName = if ($fgPid) { (Get-Process -Id $fgPid -ErrorAction SilentlyContinue).ProcessName } else { '' }
    $quns = 0; [void][VU]::SHQueryUserNotificationState([ref]$quns)
    Reply @{ ok = $true; fullscreen = ($full -and $fgName -ne 'Viber'); exclusive = ($quns -eq 3); quns = $quns; app = [string]$fgName }
}
$all = @(Get-Process -Name Viber -ErrorAction SilentlyContinue)
if ($Command -eq 'launch') {
    if ($all.Count -and $Button -ne 'force') { Reply @{ ok = $true; already = $true } }
    $exe = FromB64 $TextBase64
    if (-not $exe -or -not (Test-Path -LiteralPath $exe) -or [IO.Path]::GetFileName($exe) -ne 'Viber.exe') { Reply @{ ok = $false; reason = 'viber_desktop_not_running'; detail = 'Viber.exe не знайдено' } }
    $launchedPid = [VU]::StartMinimized($exe)
    if (-not $launchedPid) { Reply @{ ok = $false; reason = 'viber_desktop_not_running'; detail = 'Viber.exe не запустився' } }
    # Поки Viber стартує, він може вийти наперед (заставка, вікно входу): до 40 с повертаємо людині її вікно.
    $deadline = (Get-Date).AddSeconds(40)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 500
        $fg = [VU]::GetForegroundWindow(); $fgPid = [uint32]0; [void][VU]::GetWindowThreadProcessId($fg, [ref]$fgPid)
        if ($fgPid -and (Get-Process -Id $fgPid -ErrorAction SilentlyContinue).ProcessName -eq 'Viber') {
            [void][VU]::ShowWindow($fg, 7); Give-BackForeground $fg
        }
    }
    Reply @{ ok = $true; pid = $launchedPid }
}
$proc = $all | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $proc -and $all.Count) {
    # Viber закрито в трей: процес живий, вікно сховане. Показуємо його згорнутим без активації — у панелі задач, не на екрані.
    foreach ($candidate in $all) {
        $hidden = [VU]::HiddenQtWindow([uint32]$candidate.Id)
        if ($hidden -ne [IntPtr]::Zero) { [void][VU]::ShowWindow($hidden, 7); Start-Sleep -Milliseconds 800; Give-BackForeground $hidden; break }
    }
    $proc = Get-Process -Name Viber -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
}
if (-not $proc) { Reply @{ ok = $false; reason = $(if ($all.Count) { 'viber_desktop_window_missing' } else { 'viber_desktop_not_running' }) } }

# Головне вікно: пошук серед вікон процесу надійний не завжди, тому запасний шлях — дескриптор головного вікна.
$win = $null
try {
    $cond = New-Object System.Windows.Automation.PropertyCondition($AE::ProcessIdProperty, $proc.Id)
    foreach ($w in $AE::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)) { if ($w.Current.ClassName -like 'MainWindow_*') { $win = $w } }
} catch { }
if (-not $win) { $win = $AE::FromHandle($proc.MainWindowHandle) }
if (-not $win -or $win.Current.ClassName -notlike 'MainWindow_*') { Reply @{ ok = $false; reason = 'viber_desktop_window_missing' } }
$hwnd = [IntPtr]$win.Current.NativeWindowHandle

if ($Command -eq 'window') {
    $iconic = [VU]::IsIconic($hwnd)
    if ($Button -eq 'restore' -and $iconic) { [void][VU]::ShowWindow($hwnd, 4); Start-Sleep -Milliseconds 700 }   # SW_SHOWNOACTIVATE: відновити без активації
    # Під усі вікна (HWND_BOTTOM, без руху, розміру й активації): гра чи робоче вікно людини лишаються зверху, а знімок вікна й кліки PostMessage працюють і так.
    if ($Button -eq 'restore' -or $Button -eq 'bottom') { [void][VU]::SetWindowPos($hwnd, [IntPtr]1, 0, 0, 0, 0, 0x0013); Give-BackForeground $hwnd }
    if ($Button -eq 'minimize' -and -not $iconic) { [void][VU]::ShowWindow($hwnd, 7) }                            # SW_SHOWMINNOACTIVE
    # За межі екрана на час задачі (3.24.12): вікно живе (знімок PrintWindow, UIA і кліки PostMessage працюють), але його ніде не видно —
    # ні поверх гри, ні під нею, ні на робочому столі. Колишнє розташування (WINDOWPLACEMENT) лежить у state\viber-window.json і
    # повертається командою `back` (згорнутим, без активації); якщо runner упав посеред задачі, наступна `back` поверне його з файла.
    if ($Button -eq 'offscreen') {
        $saved = Join-Path $env:LOCALAPPDATA 'WorkOS\state\viber-window.json'
        $wp = New-Object VU+WINDOWPLACEMENT; $wp.length = [System.Runtime.InteropServices.Marshal]::SizeOf($wp)
        [void][VU]::GetWindowPlacement($hwnd, [ref]$wp)
        if (-not (Test-Path -LiteralPath $saved)) {
            $record = @{ flags = $wp.flags; showCmd = $wp.showCmd; l = $wp.rcNormal.L; t = $wp.rcNormal.T; r = $wp.rcNormal.R; b = $wp.rcNormal.B; zoomed = [bool][VU]::IsZoomed($hwnd) }
            try { New-Item -ItemType Directory -Force -Path (Split-Path -Parent $saved) | Out-Null; [IO.File]::WriteAllText($saved, ($record | ConvertTo-Json -Compress)) } catch { }
        }
        # Розмір як у звичайного (не розгорнутого) вікна, але не менший за 1100×700, щоб розмова й шапка вміщались.
        $w = [Math]::Max(1100, $wp.rcNormal.R - $wp.rcNormal.L); $h = [Math]::Max(700, $wp.rcNormal.B - $wp.rcNormal.T)
        # 3.24.18: НЕ за межами екрана — там Qt не оновлює сцену й дерево UIA (2026-12-01 пробна відправка дійшла, а стрічка в UIA лишилась
        # старою: «не підтверджено», «розмова не з'явилась»). Вікно стоїть на основному моніторі, під усіма вікнами (HWND_BOTTOM) і без
        # активації: під грою чи робочими вікнами його не видно, а Viber малює й оновлюється як звичайне вікно.
        $left = 30; $top = 30
        $wp.flags = 0; $wp.showCmd = 4                                                       # SW_SHOWNOACTIVATE
        $wp.rcNormal.L = $left; $wp.rcNormal.T = $top; $wp.rcNormal.R = $left + $w; $wp.rcNormal.B = $top + $h
        [void][VU]::SetWindowPlacement($hwnd, [ref]$wp)
        [void][VU]::SetWindowPos($hwnd, [IntPtr]1, $left, $top, $w, $h, 0x0010)                # HWND_BOTTOM, SWP_NOACTIVATE
        Start-Sleep -Milliseconds 700
        Give-BackForeground $hwnd
    }
    if ($Button -eq 'back') {
        $saved = Join-Path $env:LOCALAPPDATA 'WorkOS\state\viber-window.json'
        if (Test-Path -LiteralPath $saved) {
            try {
                $record = Get-Content -LiteralPath $saved -Raw | ConvertFrom-Json
                $wp = New-Object VU+WINDOWPLACEMENT; $wp.length = [System.Runtime.InteropServices.Marshal]::SizeOf($wp)
                [void][VU]::GetWindowPlacement($hwnd, [ref]$wp)
                $wp.rcNormal.L = [int]$record.l; $wp.rcNormal.T = [int]$record.t; $wp.rcNormal.R = [int]$record.r; $wp.rcNormal.B = [int]$record.b
                # Згорнутим без активації; розгорнуте раніше вікно при відкритті людиною знову буде розгорнутим (WPF_RESTORETOMAXIMIZED).
                $wp.showCmd = 7; $wp.flags = $(if ($record.zoomed) { 2 } else { 0 })
                [void][VU]::SetWindowPlacement($hwnd, [ref]$wp)
                Give-BackForeground $hwnd
            } catch { }
            Remove-Item -LiteralPath $saved -Force -ErrorAction SilentlyContinue
        }
    }
    Reply @{ ok = $true; iconic = [bool]$iconic; zoomed = [bool][VU]::IsZoomed($hwnd) }
}

# Вихід з режиму пошуку: поле пошуку у фокусі ховає з дерева UIA всю розмову (лишаються лише рядки списку), і адаптер її «не бачить».
if ($Command -eq 'leave-search') {
    [void][VU]::PostMessage($hwnd, 0x0100, [IntPtr]0x1B, [IntPtr]1)
    [void][VU]::PostMessage($hwnd, 0x0101, [IntPtr]0x1B, [IntPtr]0xC0000001)
    Start-Sleep -Milliseconds 700
    Reply @{ ok = $true }
}

# Посилання-запрошення спільноти: Viber Desktop приймає viber://community_invite?data=<g2> (так його відкриває сторінка invite.viber.com) і не
# активує вікно (перевірено 2026-11-26: активним лишилось вікно людини). Інші схеми не приймаємо.
if ($Command -eq 'open-link') {
    $link = FromB64 $TextBase64
    if ($link -notmatch '^viber://community_invite\?data=[A-Za-z0-9%_.+=/\-]+$') { Reply @{ ok = $false; reason = 'invalid_viber_link' } }
    Start-Process $link
    Start-Sleep -Milliseconds 2500
    # Viber інколи сам виходить наперед (2026-11-26 12:22): повертаємо людині її вікно одразу, щоб не перемикати їй екран надовго.
    $restored = $false
    for ($i = 0; $i -lt 3 -and $fgBefore -ne [IntPtr]::Zero -and $fgBefore -ne $hwnd -and [VU]::GetForegroundWindow() -eq $hwnd; $i++) {
        [VU]::SwitchToThisWindow($fgBefore, $true); Start-Sleep -Milliseconds 300; $restored = $true
    }
    Reply @{ ok = $true; focusRestored = ($restored -and [VU]::GetForegroundWindow() -ne $hwnd) }
}

# Обхід у ширину (від вікна донизу) з лімітом вузлів: Qt повторює елементи в піддеревах списку чатів і рекламного вебвікна з різними RuntimeId,
# тож обхід у глибину вичерпував ліміт на списку, а права панель (розмова) то з'являлась, то зникала. Рядки списку (delegateLoader) і
# AdsWebView не розгортаємо: їхні діти не потрібні, а розмова лежить значно вище за ці гілки.
$seen = New-Object System.Collections.Generic.HashSet[string]
$nodes = New-Object System.Collections.Generic.List[object]
$queue = New-Object System.Collections.Generic.Queue[object]
$queue.Enqueue(@($win, 0))
while ($queue.Count -gt 0 -and $nodes.Count -lt 1500) {
    $item = $queue.Dequeue()
    $element = $item[0]
    $depth = $item[1]
    $current = $element.Current
    if ($current.AutomationId -like '*AdsWebView*') { continue }
    if (-not $seen.Add(($element.GetRuntimeId() -join '.'))) { continue }
    $nodes.Add($element)
    if ($depth -ge 14 -or $current.AutomationId -match '(^|.)delegateLoader$') { continue }
    $child = $Walker.GetFirstChild($element)
    $forward = New-Object System.Collections.Generic.HashSet[string]
    while ($child -ne $null) { [void]$forward.Add(($child.GetRuntimeId() -join '.')); $queue.Enqueue(@($child, ($depth + 1))); $child = $Walker.GetNextSibling($child) }
    # Рекламний AdsWebView рве ланцюжок сусідів (3.24.23, 04.12): після нього GetNextSibling іде вже до дітей вікна, і права панель
    # (SplitView з розмовою) з першого дитини не досяжна, хоча GetLastChild її віддає. Тому ще йдемо від останньої дитини назад,
    # доки не зустрінемо вже знайдену.
    $child = $Walker.GetLastChild($element)
    while ($child -ne $null -and $forward.Add(($child.GetRuntimeId() -join '.'))) { $queue.Enqueue(@($child, ($depth + 1))); $child = $Walker.GetPreviousSibling($child) }
}

function IdOf($n) { return [string]$n.Current.AutomationId }
function FindById([string]$pattern, [string]$type = '') {
    foreach ($n in $nodes) {
        $c = $n.Current
        if ($c.AutomationId -match $pattern -and (-not $type -or $c.ControlType.ProgrammaticName -eq $type)) { return $n }
    }
    return $null
}
function FindAllById([string]$pattern, [string]$type = '') {
    $found = @()
    foreach ($n in $nodes) {
        $c = $n.Current
        if ($c.AutomationId -match $pattern -and (-not $type -or $c.ControlType.ProgrammaticName -eq $type)) { $found += $n }
    }
    return $found
}
# Межі елемента у фізичних екранних пікселях; поза екраном (нескінченні значення) — $null.
function RectOf($n) {
    if (-not $n) { return $null }
    $b = $n.Current.BoundingRectangle
    if ($b.IsEmpty -or [double]::IsInfinity($b.X) -or [double]::IsInfinity($b.Y) -or [double]::IsInfinity($b.Width) -or [double]::IsInfinity($b.Height)) { return $null }
    return @{ x = [int]$b.X; y = [int]$b.Y; w = [int]$b.Width; h = [int]$b.Height }
}
function ValueOf($n) {
    try { return [string]$n.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } catch { return '' }
}
function SetValueOf($n, [string]$text) { $n.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($text) }
# Справжній клік у вікно (PostMessage миші): Invoke на рядках списку чатів Viber не відкриває розмову. Координати — екранні фізичні.
function ClickAt([int]$sx, [int]$sy) {
    $cp = New-Object VU+POINT; [void][VU]::ClientToScreen($hwnd, [ref]$cp)
    $cx = $sx - $cp.X; $cy = $sy - $cp.Y
    $l = [IntPtr]((($cy -band 0xFFFF) -shl 16) -bor ($cx -band 0xFFFF))
    [void][VU]::PostMessage($hwnd, 0x0200, [IntPtr]::Zero, $l)   # WM_MOUSEMOVE
    Start-Sleep -Milliseconds 120
    [void][VU]::PostMessage($hwnd, 0x0201, [IntPtr]1, $l)         # WM_LBUTTONDOWN
    Start-Sleep -Milliseconds 90
    [void][VU]::PostMessage($hwnd, 0x0202, [IntPtr]::Zero, $l)    # WM_LBUTTONUP
}
function InvokeOf($n) { $n.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() }

# Фокус (3.22.2): UIA SetValue й Invoke у Viber Desktop роблять вікно Viber активним (перевірено 2026-11-26: пошук, поле повідомлення, «Надіслати»),
# а повідомлення миші й клавіатури, надіслані у вікно (PostMessage), — ні. Тому всі дії, що щось змінюють, ідуть через PostMessage:
# клік по центру елемента, символи WM_CHAR (перенос рядка — U+2028, Viber зберігає його як «\n»), а текст із емодзі поза BMP (WM_CHAR їх губить) —
# через буфер обміну й пункт «Paste» контекстного меню Viber (буфер людини зберігається й повертається).
function CenterOf($n) { $r = RectOf $n; if (-not $r) { return $null }; return @(($r.x + [int]($r.w / 2)), ($r.y + [int]($r.h / 2))) }
function ClickNode($n) { $c = CenterOf $n; if (-not $c) { return $false }; ClickAt $c[0] $c[1]; return $true }
function RightClickAt([int]$sx, [int]$sy) {
    $cp = New-Object VU+POINT; [void][VU]::ClientToScreen($hwnd, [ref]$cp)
    $l = [IntPtr](((($sy - $cp.Y) -band 0xFFFF) -shl 16) -bor (($sx - $cp.X) -band 0xFFFF))
    [void][VU]::PostMessage($hwnd, 0x0200, [IntPtr]::Zero, $l)
    Start-Sleep -Milliseconds 100
    [void][VU]::PostMessage($hwnd, 0x0204, [IntPtr]2, $l)         # WM_RBUTTONDOWN
    Start-Sleep -Milliseconds 80
    [void][VU]::PostMessage($hwnd, 0x0205, [IntPtr]::Zero, $l)    # WM_RBUTTONUP
}
function PostKey([int]$vk, [int]$times = 1) {
    for ($i = 0; $i -lt $times; $i++) {
        [void][VU]::PostMessage($hwnd, 0x0100, [IntPtr]$vk, [IntPtr]1)
        [void][VU]::PostMessage($hwnd, 0x0101, [IntPtr]$vk, [IntPtr]0xC0000001)
        Start-Sleep -Milliseconds 6
    }
}
function PostChars([string]$text) {
    foreach ($ch in $text.Replace("`r`n", "`n").ToCharArray()) {
        $code = [int]$ch
        if ($code -eq 10) { $code = 0x2028 }
        [void][VU]::PostMessage($hwnd, 0x0102, [IntPtr]$code, [IntPtr]1)
        Start-Sleep -Milliseconds 6
    }
}
function HasAstral([string]$text) { foreach ($ch in $text.ToCharArray()) { if ([char]::IsSurrogate($ch)) { return $true } }; return $false }
# Пункт контекстного меню Viber за назвою (меню з'являється в тому самому вікні, UIA бачить його пункти).
function MenuItemByName([string]$name) {
    $cond = New-Object System.Windows.Automation.AndCondition(
        (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, [System.Windows.Automation.ControlType]::MenuItem)),
        (New-Object System.Windows.Automation.PropertyCondition($AE::NameProperty, $name)))
    for ($i = 0; $i -lt 8; $i++) {
        $item = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
        if ($item -and (RectOf $item)) { return $item }
        Start-Sleep -Milliseconds 150
    }
    return $null
}
# Контекстне меню поля: правий клік → пункт за назвою. Неактивний пункт (напр. «Select All» у порожньому полі) не натискається; меню закривається кліком у поле.
function FieldMenu($field, [string]$name) {
    $c = CenterOf $field
    RightClickAt $c[0] $c[1]
    Start-Sleep -Milliseconds 350
    $item = MenuItemByName $name
    if ($item -and $item.Current.IsEnabled) { [void](ClickNode $item); Start-Sleep -Milliseconds 300; return $true }
    ClickAt $c[0] $c[1]
    Start-Sleep -Milliseconds 200
    return $false
}
function PasteViaClipboard($field, [string]$text) {
    Add-Type -AssemblyName System.Windows.Forms
    $saved = @{}
    try { $old = [Windows.Forms.Clipboard]::GetDataObject(); if ($old) { foreach ($f in $old.GetFormats($false)) { try { $saved[$f] = $old.GetData($f) } catch { } } } } catch { }
    try {
        [Windows.Forms.Clipboard]::SetText($text)
        $ok = FieldMenu $field 'Paste'
        Start-Sleep -Milliseconds 400
        return $ok
    } finally {
        try {
            if ($saved.Count) { $d = New-Object Windows.Forms.DataObject; foreach ($k in $saved.Keys) { try { $d.SetData($k, $saved[$k]) } catch { } }; [Windows.Forms.Clipboard]::SetDataObject($d, $true) }
            else { [Windows.Forms.Clipboard]::Clear() }
        } catch { }
    }
}
# Записати текст у поле без активації вікна: виділити все через меню, стерти, вписати (символами або вставкою). Повертає те, що стоїть у полі після.
function SetFieldText($field, [string]$text) {
    $c = CenterOf $field
    if (-not $c) { return $null }
    if ((ValueOf $field).Length -gt 0) {
        [void](FieldMenu $field 'Select All')
        PostKey 0x08
        Start-Sleep -Milliseconds 250
        if ((ValueOf $field).Length -gt 0) { ClickAt $c[0] $c[1]; PostKey 0x23; PostKey 0x08 ((ValueOf $field).Length + 4); Start-Sleep -Milliseconds 250 }
    } else {
        ClickAt $c[0] $c[1]
        Start-Sleep -Milliseconds 250
    }
    if ($text) {
        if (HasAstral $text) { [void](PasteViaClipboard $field $text) } else { PostChars $text }
        Start-Sleep -Milliseconds 500
    }
    return (ValueOf $field)
}
function SameText([string]$a, [string]$b) { return ($a.Replace("`r`n", "`n").Replace([string][char]0x2028, "`n") -ceq $b.Replace("`r`n", "`n").Replace([string][char]0x2028, "`n")) }

# Діалоги Qt Quick Controls: заголовок і назви кнопок (це службовий текст застосунку, не чати).
$popups = @()
# Підказки-тости Viber (`ToastBubbleHighlights` — кнопка «Show highlight» над стрічкою, 2026-11-30) теж QQuickPopupItem, але нічого
# не блокують і закрити їх Escape не можна: їх не рахуємо, інакше адаптер бачив «невідоме вікно» й стояв (партія 39/97 о 11:21).
foreach ($n in $nodes) {
    # Спливна підказка з текстом останнього повідомлення чату (`LastMessageToolTip`, ToolTip) теж не діалог (3.24.23, 04.12).
    if ($n.Current.ClassName -eq 'QQuickPopupItem' -and $n.Current.AutomationId -notlike '*ToastBubble*' -and $n.Current.AutomationId -notlike '*LastMessageToolTip*' -and $n.Current.ControlType.ProgrammaticName -ne 'ControlType.ToolTip') {
        $buttons = @()
        $kid = $Walker.GetFirstChild($n)
        while ($kid -ne $null) { if ($kid.Current.ControlType.ProgrammaticName -eq 'ControlType.Button' -and $kid.Current.Name) { $buttons += $kid.Current.Name }; $kid = $Walker.GetNextSibling($kid) }
        $popups += @{ title = [string]$n.Current.Name; buttons = $buttons }
    }
}
# Кнопка вступу на сторінці спільноти, відкритої за запрошенням (назва кнопки — службовий текст застосунку).
$joinButtons = @()
foreach ($n in $nodes) {
    if ($n.Current.ControlType.ProgrammaticName -eq 'ControlType.Button' -and $n.Current.Name -match '^(Join|Приєднатися|Вступить|Присоединиться)') { $joinButtons += [string]$n.Current.Name }
}

# Розмова: панель стрічки (StackView), поле повідомлення й кнопка відправки (числові суфікси класів залежать від збірки Viber).
$stack = FindById 'SplitView_QMLTYPE_\d+\.StackView_QMLTYPE_\d+$' 'ControlType.Pane'
$composer = FindById 'StackView_QMLTYPE_\d+\.QQuickTextEdit_QML_\d+$' 'ControlType.Edit'
$sendButton = FindById 'StackView_QMLTYPE_\d+\.SendToolbarButton$' 'ControlType.Button'
$aiPanel = FindById 'AISendButton' 'ControlType.Button'
$composerValue = if ($composer) { ValueOf $composer } else { '' }
$conversationOpen = [bool]($composer -and $sendButton)

# Перегляд фото (Popup після вибору файла): підпис, кнопка відправки, «×».
$previewCaption = FindById 'Popup\.ScrollView_QMLTYPE_\d+\.TextArea_QMLTYPE_\d+(_QML_\d+)?$' 'ControlType.Edit'
$previewSend = FindById 'Popup\.RoundIconButton_QMLTYPE_\d+(_QML_\d+)?$' 'ControlType.Button'
$previewClose = $null
foreach ($n in (FindAllById 'Popup\.IconButton_QMLTYPE_\d+(_QML_\d+)?$' 'ControlType.Button')) {
    $r = RectOf $n
    if ($r -and (-not $previewClose -or $r.y -lt (RectOf $previewClose).y)) { $previewClose = $n }
}
$previewOpen = [bool]($previewCaption -and $previewSend)

# Рядки списку чатів ліворуч: групи delegateLoader, що лежать лівіше за розмову. Назв UIA не віддає, лише межі.
function ListRows() {
    $stackRect = RectOf $stack
    $winRect = New-Object VU+RECT; [void][VU]::GetWindowRect($hwnd, [ref]$winRect)
    $rows = @()
    # Результати пошуку — розділи («Conversations», «Bots»…): група delegateLoader на весь розділ, без дітей; заголовок розділу має кнопку
    # PrimaryButton праворуч. Рядки всередині — по 72 px від верху групи до заголовка наступного розділу.
    $headers = @()
    foreach ($n in (FindAllById 'ApplicationWindowContentControl\.PrimaryButton_QMLTYPE_\d+(_QML_\d+)?$' 'ControlType.Button')) { $hr = RectOf $n; if ($hr -and ($hr.x - $winRect.L) -lt 300) { $headers += $hr.y } }
    $headers = @($headers | Sort-Object)
    foreach ($n in (FindAllById '(^|\.)delegateLoader$' 'ControlType.Group')) {
        $r = RectOf $n
        if (-not $r -or $r.h -lt 50 -or $r.w -lt 200 -or $r.w -gt 420) { continue }
        if ($stackRect -and $r.x -ge $stackRect.x) { continue }
        if (($r.y - $winRect.T) -lt 120 -or $r.y -gt $winRect.B) { continue }
        if ($r.h -le 140) { if (($r.y + $r.h) -le $winRect.B) { $rows += $r }; continue }
        $bottom = [Math]::Min($r.y + $r.h, $winRect.B)
        foreach ($hy in $headers) { if ($hy -gt $r.y) { $bottom = [Math]::Min($bottom, $hy - 10); break } }
        for ($y = $r.y; ($y + 64) -le $bottom; $y += 72) { $rows += @{ x = $r.x; y = $y; w = $r.w; h = 72 } }
    }
    # Той самий рядок буває віддано кількома вузлами з різницею в 1–2 px: лишаємо один на кожні пів рядка.
    $unique = @()
    foreach ($row in @($rows | Sort-Object { $_.y })) { if (-not $unique.Count -or ($row.y - $unique[-1].y) -ge 36) { $unique += $row } }
    return $unique
}

switch ($Command) {
    'info' {
        $version = ''
        try { $version = [string]$proc.MainModule.FileVersionInfo.FileVersion } catch { }
        Reply @{ ok = $true; version = $version; windows = ('Windows ' + [System.Environment]::OSVersion.Version.ToString()) }
    }
    'status' {
        Reply @{ ok = $true; running = $true; popups = $popups; join = @($joinButtons); stackOpen = [bool]$stack; conversationOpen = $conversationOpen; composerLength = $composerValue.Length; aiPanel = [bool]$aiPanel; previewOpen = $previewOpen }
    }
    'geometry' {
        $wr = New-Object VU+RECT; [void][VU]::GetWindowRect($hwnd, [ref]$wr)
        $cr = New-Object VU+RECT; [void][VU]::GetClientRect($hwnd, [ref]$cr)
        $cp = New-Object VU+POINT; [void][VU]::ClientToScreen($hwnd, [ref]$cp)
        $stackRect = RectOf $stack
        $search = FindById 'SplitView_QMLTYPE_\d+\.StackView_QMLTYPE_\d+\.SearchButton_QMLTYPE_\d+$' 'ControlType.Button'
        $searchRect = RectOf $search
        $headerRect = $null
        if ($stackRect -and $searchRect) {
            # Смуга назви: від правого краю аватара до кнопки пошуку, по центру кнопок шапки. Усе від меж стрічки, не фіксовані пікселі.
            $centerY = $searchRect.y + [int]($searchRect.h / 2)
            $top = [Math]::Max($stackRect.y, $centerY - 40)
            $left = $stackRect.x + 70
            $headerRect = @{ x = $left; y = $top; w = [Math]::Max(0, $searchRect.x - 8 - $left); h = 80 }
        }
        $searchField = FindById 'SearchItem_QMLTYPE_\d+(_QML_\d+)?\.TextFieldItem_QMLTYPE_\d+$' 'ControlType.Edit'
        Reply @{
            ok = $true
            window = @{ hwnd = [int64]$hwnd; x = $wr.L; y = $wr.T; w = ($wr.R - $wr.L); h = ($wr.B - $wr.T); clientX = $cp.X; clientY = $cp.Y; clientW = $cr.R; clientH = $cr.B; iconic = [bool][VU]::IsIconic($hwnd); zoomed = [bool][VU]::IsZoomed($hwnd) }
            conversationOpen = $conversationOpen
            stack = $stackRect
            header = $headerRect
            composer = (RectOf $composer)
            searchField = (RectOf $searchField)
            searchValue = $(if ($searchField) { ValueOf $searchField } else { '' })
            previewOpen = $previewOpen
            rows = @(ListRows)
        }
    }
    'messages' {
        if (-not $conversationOpen) { Reply @{ ok = $false; reason = 'viber_desktop_no_conversation' } }
        $stackRect = RectOf $stack
        $composerRect = RectOf $composer
        $feedTop = if ($stackRect) { $stackRect.y + 60 } else { 0 }
        $feedBottom = if ($composerRect) { $composerRect.y } else { 100000 }
        $items = @()
        $keys = @{}
        foreach ($n in (FindAllById 'StackView_QMLTYPE_\d+(\.FeedDelegate_QMLTYPE_\d+)?\.TextEditItem_QMLTYPE_\d+(_QML_\d+)?$' 'ControlType.Edit')) {
            $r = RectOf $n
            if (-not $r -or ($r.y + $r.h) -lt $feedTop -or $r.y -gt $feedBottom) { continue }
            $v = ValueOf $n
            if (-not $v) { continue }
            $key = "$($r.y)|$v"
            if ($keys.ContainsKey($key)) { continue }
            $keys[$key] = 1
            $items += @{ x = $r.x; y = $r.y; w = $r.w; h = $r.h; length = $v.Length; text = $(if ($v.Length -gt 600) { $v.Substring(0, 600) } else { $v }) }
        }
        Reply @{ ok = $true; stack = $stackRect; feedTop = $feedTop; feedBottom = $feedBottom; messages = @($items | Sort-Object { $_.y }) }
    }
    'dismiss' {
        foreach ($n in $nodes) {
            if ($n.Current.ClassName -eq 'QQuickPopupItem') {
                $kid = $Walker.GetFirstChild($n)
                while ($kid -ne $null) {
                    if ($kid.Current.Name -eq $Button -and (ClickNode $kid)) { Start-Sleep -Milliseconds 500; Reply @{ ok = $true; dismissed = $Button } }
                    $kid = $Walker.GetNextSibling($kid)
                }
            }
        }
        # Рекламні панелі Viber («Give images a new look») — не QQuickPopupItem: кнопку шукаємо за назвою по всьому вікну.
        foreach ($n in $nodes) {
            if ($n.Current.ControlType.ProgrammaticName -eq 'ControlType.Button' -and $n.Current.Name -eq $Button -and (ClickNode $n)) { Start-Sleep -Milliseconds 500; Reply @{ ok = $true; dismissed = $Button } }
        }
        Reply @{ ok = $false; reason = 'dialog_button_not_found' }
    }
    'open-notes' {
        # Швидкий перехід у «My Notes»: найлівіший круглий значок (≈32×32) над списком чатів (у звичайному вигляді — група delegateLoader,
        # у режимі пошуку — TabComponent). Якщо там інший чат, адаптер це побачить за шапкою й нічого не надішле.
        # Координати — відносно вікна: з 3.24.12 вікно на час партії стоїть за межами екрана (x < 0), і абсолютні межі ловили не ту кнопку.
        $wr = New-Object VU+POINT; [void][VU]::ClientToScreen($hwnd, [ref]$wr)   # початок клієнтської області (без рамки й заголовка)
        $best = $null
        foreach ($n in $nodes) {
            $r = RectOf $n
            if (-not $r -or ($r.x - $wr.X) -ge 60 -or ($r.y - $wr.Y) -lt 40 -or ($r.y - $wr.Y) -gt 220 -or $r.w -lt 26 -or $r.w -gt 40 -or $r.h -lt 26 -or $r.h -gt 40) { continue }
            if (-not $best -or $r.x -lt $best.x) { $best = $r }
        }
        if (-not $best) { Reply @{ ok = $false; reason = 'notes_tab_not_found' } }
        ClickAt ($best.x + [int]($best.w / 2)) ($best.y + [int]($best.h / 2))
        Start-Sleep -Milliseconds 900
        Reply @{ ok = $true; at = $best }
    }
    'close-popup' {
        # «×» діалогу (кнопка без назви, найвища в діалозі) — закрити без дії (наприклад, сторінку вступу в спільноту).
        foreach ($n in $nodes) {
            if ($n.Current.ClassName -ne 'QQuickPopupItem') { continue }
            $best = $null; $bestY = [double]::MaxValue
            $kid = $Walker.GetFirstChild($n)
            while ($kid -ne $null) {
                if ($kid.Current.ControlType.ProgrammaticName -eq 'ControlType.Button' -and -not $kid.Current.Name) { $r = RectOf $kid; if ($r -and $r.y -lt $bestY) { $best = $kid; $bestY = $r.y } }
                $kid = $Walker.GetNextSibling($kid)
            }
            if ($best -and (ClickNode $best)) { Start-Sleep -Milliseconds 600; Reply @{ ok = $true; closed = $true } }
        }
        Reply @{ ok = $false; reason = 'dialog_close_not_found' }
    }
    'set-text' {
        if ($popups.Count -gt 0) { Reply @{ ok = $false; reason = 'viber_desktop_dialog'; popups = $popups } }
        if (-not $conversationOpen) { Reply @{ ok = $false; reason = 'viber_desktop_no_conversation' } }
        $text = FromB64 $TextBase64
        $after = SetFieldText $composer $text
        $same = SameText $after $text
        Reply @{ ok = $same; matches = $same; length = $after.Length }
    }
    'clear' {
        if (-not $composer) { Reply @{ ok = $false; reason = 'viber_desktop_no_conversation' } }
        $after = SetFieldText $composer ''
        Reply @{ ok = ($after.Length -eq 0) }
    }
    'send' {
        if ($popups.Count -gt 0) { Reply @{ ok = $false; reason = 'viber_desktop_dialog'; popups = $popups } }
        if (-not $conversationOpen) { Reply @{ ok = $false; reason = 'viber_desktop_no_conversation' } }
        $expect = FromB64 $ExpectBase64
        if (-not $expect -or -not (SameText $composerValue $expect)) { Reply @{ ok = $false; reason = 'composer_mismatch'; length = $composerValue.Length } }
        [void](ClickNode $sendButton)
        Start-Sleep -Milliseconds 1800
        $left = if ($composer) { ValueOf $composer } else { '' }
        Reply @{ ok = ($left.Length -eq 0); composerCleared = ($left.Length -eq 0) }
    }
    'search' {
        $field = FindById 'SearchItem_QMLTYPE_\d+(_QML_\d+)?\.TextFieldItem_QMLTYPE_\d+$' 'ControlType.Edit'
        if (-not $field) { Reply @{ ok = $false; reason = 'viber_desktop_search_missing' } }
        $text = FromB64 $TextBase64
        $c = CenterOf $field
        ClickAt $c[0] $c[1]
        Start-Sleep -Milliseconds 250
        $len = (ValueOf $field).Length
        if ($len -gt 0) { PostKey 0x23; PostKey 0x08 ($len + 2) }
        PostChars $text
        Start-Sleep -Milliseconds 900
        $after = ValueOf $field
        Reply @{ ok = ($after -eq $text); value = $after }
    }
    'search-clear' {
        $field = FindById 'SearchItem_QMLTYPE_\d+(_QML_\d+)?\.TextFieldItem_QMLTYPE_\d+$' 'ControlType.Edit'
        if ($field -and (ValueOf $field).Length -gt 0) {
            $c = CenterOf $field
            ClickAt $c[0] $c[1]
            Start-Sleep -Milliseconds 200
            PostKey 0x23
            PostKey 0x08 ((ValueOf $field).Length + 2)
            Start-Sleep -Milliseconds 400
        }
        Reply @{ ok = (-not $field -or (ValueOf $field).Length -eq 0) }
    }
    'open-row' {
        $rowList = @(ListRows)
        if ($Index -lt 0 -or $Index -ge $rowList.Count) { Reply @{ ok = $false; reason = 'row_not_found'; count = $rowList.Count } }
        $pick = $rowList[$Index]
        if ($Y -ge 0 -and [Math]::Abs($pick.y - $Y) -gt 4) { Reply @{ ok = $false; reason = 'row_moved'; expectedY = $Y; actualY = $pick.y } }
        # Клік по тілу рядка (правіше за аватар, лівіше за час): на назві чату.
        ClickAt ($pick.x + 150) ($pick.y + 28)
        Start-Sleep -Milliseconds 1200
        Reply @{ ok = $true; y = $pick.y }
    }
    'attach' {
        if ($popups.Count -gt 0) { Reply @{ ok = $false; reason = 'viber_desktop_dialog'; popups = $popups } }
        if (-not $conversationOpen) { Reply @{ ok = $false; reason = 'viber_desktop_no_conversation' } }
        # «+» — найлівіша кнопка-іконка в рядку поля повідомлення (на тій самій висоті, що й поле).
        $composerRect = RectOf $composer
        $plus = $null
        foreach ($n in (FindAllById 'StackView_QMLTYPE_\d+\.IconButton_QMLTYPE_\d+(_QML_\d+)?$')) {
            $r = RectOf $n
            if (-not $r -or [Math]::Abs(($r.y + $r.h / 2) - ($composerRect.y + $composerRect.h / 2)) -gt 30 -or $r.x -ge $composerRect.x) { continue }
            if (-not $plus -or $r.x -lt (RectOf $plus).x) { $plus = $n }
        }
        if (-not $plus) { Reply @{ ok = $false; reason = 'viber_desktop_attach_missing' } }
        [void](ClickNode $plus)
        Reply @{ ok = $true }
    }
    'paste-image' {
        # Фото вставкою з буфера обміну (3.24.110): вікно вибору файла у Windows власника підміняє rustyfiles (2026-12-14), його вікно стає
        # поверх усього й не має полів Win32. Картинка кладеться в буфер, поле отримує «Paste» з контекстного меню (без активації вікна),
        # Viber відкриває той самий перегляд фото з підписом. Буфер людини зберігається й повертається.
        if ($popups.Count -gt 0) { Reply @{ ok = $false; reason = 'viber_desktop_dialog'; popups = $popups } }
        if (-not $conversationOpen) { Reply @{ ok = $false; reason = 'viber_desktop_no_conversation' } }
        $file = FromB64 $TextBase64
        if (-not $file -or -not (Test-Path -LiteralPath $file)) { Reply @{ ok = $false; reason = 'image_missing' } }
        Add-Type -AssemblyName System.Windows.Forms, System.Drawing
        $saved = @{}
        try { $old = [Windows.Forms.Clipboard]::GetDataObject(); if ($old) { foreach ($f in $old.GetFormats($false)) { try { $saved[$f] = $old.GetData($f) } catch { } } } } catch { }
        $img = $null
        $ok = $false
        try {
            $img = [System.Drawing.Image]::FromFile($file)
            $data = New-Object Windows.Forms.DataObject
            $data.SetImage($img)
            [Windows.Forms.Clipboard]::SetDataObject($data, $true)
            # 14.12: у двох чатах поспіль «Paste» не знайшовся, а за хвилину в тому самому стані був і активний — меню з'являється не одразу.
            # До трьох спроб з довшою паузою; не вийшло — у відповіді пункти меню, які було видно (для журналу).
            $seen = @()
            for ($try = 0; $try -lt 3 -and -not $ok; $try++) {
                if ($try) { Start-Sleep -Milliseconds 600 }
                $ok = FieldMenu $composer 'Paste'
                if (-not $ok) {
                    $c1 = CenterOf $composer; RightClickAt $c1[0] $c1[1]; Start-Sleep -Milliseconds 700
                    $seen = @($win.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, [System.Windows.Automation.ControlType]::MenuItem))) | ForEach-Object { $_.Current.Name + ':' + $_.Current.IsEnabled })
                    $pasteItem = MenuItemByName 'Paste'
                    if ($pasteItem -and $pasteItem.Current.IsEnabled) { [void](ClickNode $pasteItem); Start-Sleep -Milliseconds 300; $ok = $true }
                    else { PostKey 0x1B; Start-Sleep -Milliseconds 200; ClickAt $c1[0] $c1[1]; Start-Sleep -Milliseconds 200 }
                }
            }
            Start-Sleep -Milliseconds 700
        } finally {
            try {
                if ($saved.Count) { $d = New-Object Windows.Forms.DataObject; foreach ($k in $saved.Keys) { try { $d.SetData($k, $saved[$k]) } catch { } }; [Windows.Forms.Clipboard]::SetDataObject($d, $true) }
                else { [Windows.Forms.Clipboard]::Clear() }
            } catch { }
            if ($img) { $img.Dispose() }
        }
        Reply @{ ok = $ok; reason = $(if ($ok) { '' } else { 'paste_menu_missing: ' + ($seen -join ', ') }) }
    }
    'preview' {
        $closeRect = RectOf $previewClose
        Reply @{ ok = $true; previewOpen = $previewOpen; captionLength = $(if ($previewCaption) { (ValueOf $previewCaption).Length } else { 0 }); send = (RectOf $previewSend); close = $closeRect; caption = (RectOf $previewCaption) }
    }
    'preview-caption' {
        if (-not $previewOpen) { Reply @{ ok = $false; reason = 'viber_desktop_no_preview' } }
        $text = FromB64 $TextBase64
        $after = SetFieldText $previewCaption $text
        $same = SameText $after $text
        Reply @{ ok = $same; length = $after.Length }
    }
    'preview-send' {
        if (-not $previewOpen) { Reply @{ ok = $false; reason = 'viber_desktop_no_preview' } }
        $expect = FromB64 $ExpectBase64
        $current = ValueOf $previewCaption
        # Підпис порожній лише коли це відправка фото без підпису (-ExpectBase64 порожній і поле порожнє).
        if (-not (SameText $current $expect)) { Reply @{ ok = $false; reason = 'caption_mismatch'; length = $current.Length } }
        [void](ClickNode $previewSend)
        Start-Sleep -Milliseconds 2500
        Reply @{ ok = $true }
    }
    'preview-close' {
        if (-not $previewClose) { Reply @{ ok = $true; closed = $false } }
        [void](ClickNode $previewClose)
        Start-Sleep -Milliseconds 700
        Reply @{ ok = $true; closed = $true }
    }
    'scroll-bottom' {
        $b = FindById 'StackView_QMLTYPE_\d+\.ScrollToBottomItem_QMLTYPE_\d+(_QML_\d+)?$' 'ControlType.Button'
        if ($b -and (ClickNode $b)) { Start-Sleep -Milliseconds 500 }
        Reply @{ ok = $true; pressed = [bool]$b }
    }
    'wheel' {
        $stackRect = RectOf $stack
        if (-not $stackRect) { Reply @{ ok = $false; reason = 'viber_desktop_no_conversation' } }
        $cx = $stackRect.x + [int]($stackRect.w / 2)
        $cy = $stackRect.y + [int]($stackRect.h / 2)
        $delta = [int]($Index * 120)
        $wParam = [IntPtr]((($delta -band 0xFFFF) -shl 16))
        $lParam = [IntPtr](((($cy -band 0xFFFF) -shl 16)) -bor ($cx -band 0xFFFF))
        [void][VU]::PostMessage($hwnd, 0x020A, $wParam, $lParam)
        Start-Sleep -Milliseconds 400
        Reply @{ ok = $true; at = @($cx, $cy) }
    }
}
