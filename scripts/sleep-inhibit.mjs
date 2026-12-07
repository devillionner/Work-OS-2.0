// Блокування сну ноутбука, поки runner виконує автопост: партія (Telegram 59 чатів при 30/год ≈ 2 год) довша за автопризупинення системи,
// а сон обриває runner посеред партії. Тримаємо inhibitor logind (`sleep:idle`, режим block) дочірнім процесом `systemd-inhibit`, який живе,
// поки потрібно. Екран гаснути може, обробку кришки (handle-lid-switch) не чіпаємо. Без systemd-inhibit чи logind мовчки пропускаємо (один рядок у журналі).
// Windows (3.24.21): дочірній Windows PowerShell тримає `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` і, бо на ноутбуці
// з Modern Standby від батареї такого запиту буває замало, на час партії ставить «сон від батареї: ніколи» (STANDBYIDLE DC = 0) у поточній
// схемі живлення. Попереднє значення лежить у `state/sleep-dc-original.txt` і повертається, щойно партія скінчилась (файл `state/sleep-release`)
// або runner зник (навіть після аварійного завершення: процес-помічник бачить, що runner помер). Файл, що лишився після збою помічника,
// повертається на старті runner. Сон від мережі, закриття кришки й дія при критичному заряді не змінюються. Екран гаснути може.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir } from './platform/paths.mjs';

export const INHIBIT_WHO = 'Work OS';
export const INHIBIT_WHY = 'Іде автопост';

const psQuote = (value) => `'${String(value).replace(/'/g, "''")}'`;
const originalFile = () => join(stateDir(), 'sleep-dc-original.txt');
const releaseFile = () => join(stateDir(), 'sleep-release');

/** Спільні функції скрипту: читання й запис таймауту сну від батареї (секунди) у поточній схемі. */
function dcFunctions() {
  return [
    // Останнє значення 0x… у виводі /q для цього параметра — індекс DC (перед ним мінімум, максимум, крок і AC); так не залежить від мови Windows.
    "function Get-Dc { $v = $null; foreach ($l in (& powercfg.exe /q SCHEME_CURRENT SUB_SLEEP STANDBYIDLE)) { if ($l -match ':\\s*0x([0-9a-fA-F]+)\\s*$') { $v = [Convert]::ToInt64($Matches[1], 16) } }; return $v }",
    'function Set-Dc([int64]$seconds) { & powercfg.exe /setdcvalueindex SCHEME_CURRENT SUB_SLEEP STANDBYIDLE $seconds | Out-Null; & powercfg.exe /setactive SCHEME_CURRENT | Out-Null }',
    // Повертаємо збережене лише коли там досі наш «ніколи» (людина могла сама змінити налаштування за час партії).
    'function Restore-Dc { if (Test-Path -LiteralPath $orig) { $saved = [int64](Get-Content -LiteralPath $orig -TotalCount 1); if ((Get-Dc) -eq 0 -and $saved -gt 0) { Set-Dc $saved }; Remove-Item -LiteralPath $orig -Force } }',
  ];
}

const encode = (lines) => ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(lines.join('\n'), 'utf16le').toString('base64')];

/** Скрипт для Windows PowerShell: ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED (0x80000003) і «сон від батареї: ніколи», поки живий runner і немає файла зняття. */
export function windowsInhibitCommand(pid, { original = originalFile(), release = releaseFile() } = {}) {
  return encode([
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$orig = ${psQuote(original)}; $stop = ${psQuote(release)}`,
    ...dcFunctions(),
    `Add-Type -Namespace WorkOs -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'`,
    // ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED (3.24.28): на ноутбуці з Modern Standby вимкнення екрана за тайм-аутом
    // саме переводить систему в сон (07.12 о 10:03, «Entering Modern Standby, Reason: SC_MONITORPOWER», посеред партії), і ES_SYSTEM_REQUIRED
    // цього не тримає. Тож поки йде автопост, екран сам не гасне; кришка й кнопка живлення, як і раніше, присипляють.
    '[void][WorkOs.Power]::SetThreadExecutionState([uint32]2147483651)',
    '$dc = Get-Dc',
    // Файл уже є — це справжнє значення людини, що лишилось від попереднього разу: не перезаписуємо нашим нулем.
    'if ($null -ne $dc -and $dc -gt 0) { if (-not (Test-Path -LiteralPath $orig)) { Set-Content -LiteralPath $orig -Value $dc -Encoding ascii }; Set-Dc 0 }',
    `while ((Get-Process -Id ${Number(pid)}) -and -not (Test-Path -LiteralPath $stop)) { Start-Sleep -Seconds 2 }`,
    'Restore-Dc',
    'Remove-Item -LiteralPath $stop -Force',
  ]);
}

/** Лише повернення збереженого значення (на старті runner, якщо помічник колись не встиг). */
export function windowsRestoreCommand({ original = originalFile() } = {}) {
  return encode(["$ErrorActionPreference = 'SilentlyContinue'", `$orig = ${psQuote(original)}`, ...dcFunctions(), 'Restore-Dc']);
}

/**
 * @param {{ spawnFn?: typeof spawn, log?: (line: string) => void, onChange?: (active: boolean) => void, pid?: number }} [options]
 * `sync(want)` ставить або знімає блокування; повторні виклики з тим самим значенням нічого не роблять.
 */
export function createSleepInhibitor({ spawnFn = spawn, log = () => {}, onChange = () => {}, pid = process.pid } = {}) {
  let child = null;
  let stopping = null;
  const windows = process.platform === 'win32';
  if (windows) {
    try { mkdirSync(stateDir(), { recursive: true }); rmSync(releaseFile(), { force: true }); } catch { /* тека стану створиться пізніше */ }
    // Помічник попереднього runner міг загинути, не повернувши сон від батареї: повертаємо зараз.
    if (existsSync(originalFile())) { try { spawnFn('powershell.exe', windowsRestoreCommand(), { stdio: 'ignore', windowsHide: true }).on('error', () => {}); } catch { /* наступна партія поверне */ } }
  }
  let unavailable = false;
  const state = { active: false };

  const set = (active) => { if (state.active !== active) { state.active = active; onChange(active); } };

  function acquire() {
    if (unavailable || child || stopping) return;
    if (windows) { try { rmSync(releaseFile(), { force: true }); } catch { /* немає файла */ } }
    // Утримувана команда сама завершується, коли помирає runner (`tail --pid`): навіть після SIGKILL блокування не лишиться назавжди.
    const args = windows ? windowsInhibitCommand(pid) : ['--what=sleep:idle', `--who=${INHIBIT_WHO}`, `--why=${INHIBIT_WHY}`, '--mode=block', 'tail', `--pid=${pid}`, '-f', '/dev/null'];
    let spawned;
    // Windows: без detached (3.24.27): PowerShell у режимі detached не стартує. Якщо помічник загине разом із runner, сон від батареї повертає наступний старт runner.
    try { spawned = windows ? spawnFn('powershell.exe', args, { stdio: 'ignore', windowsHide: true }) : spawnFn('systemd-inhibit', args, { stdio: 'ignore', detached: true }); }
    catch { unavailable = true; log(`Блокування сну недоступне: ${windows ? 'powershell.exe' : 'systemd-inhibit'} не запускається. Пропускаю.`); return; }
    child = spawned;
    const startedAt = Date.now();
    spawned.on('error', () => {
      if (child === spawned) child = null;
      unavailable = true; set(false);
      log(`Блокування сну недоступне: немає ${windows ? 'powershell.exe' : 'systemd-inhibit'}. Пропускаю.`);
    });
    spawned.on('exit', (code) => {
      if (child === spawned) child = null;
      set(false);
      // Негайний вихід із помилкою — logind недоступний (немає systemd, контейнер): не повторюємо.
      if (code !== 0 && code !== null && Date.now() - startedAt < 3000 && !unavailable) { unavailable = true; log('Блокування сну недоступне: logind не відповідає. Пропускаю.'); }
    });
    set(true);
  }

  function release() {
    if (!child) return;
    const leaving = child;
    child = null;
    set(false);
    if (windows) {
      // Не вбиваємо: помічник має сам повернути сон від батареї. Файл зняття — сигнал; не вийшов за 15 с — завершуємо примусово.
      stopping = leaving;
      try { mkdirSync(stateDir(), { recursive: true }); writeFileSync(releaseFile(), String(Date.now())); } catch { try { leaving.kill(); } catch { /* уже завершився */ } }
      const timer = setTimeout(() => { try { leaving.kill(); } catch { /* уже завершився */ } }, 15_000);
      timer.unref?.();
      leaving.once('exit', () => { clearTimeout(timer); if (stopping === leaving) stopping = null; });
      if (leaving.exitCode !== null) stopping = null;
      return;
    }
    try { process.kill(-leaving.pid, 'SIGTERM'); } catch { try { leaving.kill('SIGTERM'); } catch { /* уже завершився */ } }
  }

  return {
    get active() { return state.active; },
    sync(want) { if (want) acquire(); else release(); },
    release,
  };
}
