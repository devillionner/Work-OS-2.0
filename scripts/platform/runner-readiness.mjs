// Готовність runner на Windows (3.24.58, задача 3 роадмапу): одна перевірка всього, від чого залежить автопост, для двох місць.
//   node scripts/platform/runner-readiness.mjs --check   друкує список «що не так → як виправити» (так його викликає install.ps1 -Check);
//   runner надсилає ті самі пункти live-каналом (`runner_readiness`), і картка «Runner на цьому ПК» показує їх без запитів до бази.
// Лише читання: файли, реєстр (reg.exe), powercfg, порт браузера runner і вже відкриті вкладки WhatsApp і Telegram (вираз без змін на сторінці).
// Вікон не відкриває, фокус не забирає, вкладок не створює й не закриває, нічого не надсилає.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { uptime } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IS_WINDOWS, runnerDir, runnerEnvFile, stateDir, statusFile } from './paths.mjs';
import { tesseractReady } from './tesseract-ocr.mjs';

const NODE_MIN = [22, 13, 0];
const CODE_HINT = 'створи код у Work OS («Налаштування → Сервіс → Runner на цьому ПК») і виконай команду встановлення з ним у Win+X → «Термінал»';
const SHOW_BROWSER = 'У меню значка runner біля годинника обери «Показати браузер runner»';
const HIDE_BROWSER = 'потім там само обери «Сховати браузер runner»';

/**
 * @typedef {'ok'|'problem'|'later'|'unknown'} ReadinessState
 * @typedef {{key: string, state: ReadinessState, title: string, text: string, fix?: string}} ReadinessItem
 * @typedef {{whatsapp: ReadinessItem, telegram: ReadinessItem}} ReadinessLogins
 */

const item = (key, state, title, text, fix) => (fix && state !== 'ok' ? { key, state, title, text, fix } : { key, state, title, text });

function run(file, args, timeoutMs = 5000) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs, encoding: 'utf8' }, (error, stdout) => resolve({ ok: !error, out: String(stdout || '') }));
  });
}

function readEnvFile() {
  const values = {};
  try {
    for (const line of readFileSync(runnerEnvFile(), 'utf8').replace(/^﻿/, '').split(/\r?\n/)) {
      const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (match) values[match[1]] = match[2];
    }
  } catch { /* файла немає */ }
  return values;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

/** Замок процесу (runner.lock, standby.lock): живий pid, записаний після останнього запуску системи. */
function lockAlive(name) {
  try {
    const held = JSON.parse(readFileSync(join(stateDir(), name), 'utf8'));
    return Number(held.startedAt) > Date.now() - uptime() * 1000 && pidAlive(Number(held.pid));
  } catch { return false; }
}

function nodeItem() {
  const parts = process.versions.node.split('.').map(Number);
  let fresh = true;
  for (let index = 0; index < 3; index += 1) { if (parts[index] !== NODE_MIN[index]) { fresh = parts[index] > NODE_MIN[index]; break; } }
  return fresh
    ? item('node', 'ok', 'Node', `Версія ${process.versions.node}`)
    : item('node', 'problem', 'Node', `Версія ${process.versions.node} застара: потрібен ${NODE_MIN.join('.')} або новіший`, `Новий Node ставить інсталятор: ${CODE_HINT}.`);
}

function linkItem(mode) {
  if (mode === 'runner') return item('link', 'ok', 'Прив’язка до Work OS', 'Runner на зв’язку з Work OS');
  const env = readEnvFile();
  if (env.WORK_OS_URL && env.WORK_OS_EXECUTOR_TOKEN) return item('link', 'ok', 'Прив’язка до Work OS', `Прив’язано до ${env.WORK_OS_URL}`);
  return item('link', 'problem', 'Прив’язка до Work OS', 'Ще не прив’язаний до твого Work OS', `Щоб прив’язати, ${CODE_HINT}.`);
}

function runnerItem(mode) {
  if (mode === 'runner') return item('runner', 'ok', 'Runner', 'Працює');
  let detail = '';
  try { const status = JSON.parse(readFileSync(statusFile(), 'utf8')); detail = String(status.detail || ''); } catch { /* стану ще немає */ }
  if (lockAlive('runner.lock')) return item('runner', 'ok', 'Runner', detail ? `Працює: ${detail}` : 'Працює');
  return item('runner', 'problem', 'Runner', 'Зараз не запущений',
    'У меню значка runner біля годинника обери «Перезапустити runner». Значка немає — у Work OS натисни «Запустити runner» або перезавантаж ПК; не допомогло — виконай команду встановлення ще раз.');
}

async function startupFolder() {
  const answer = await run('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders', '/v', 'Startup']);
  const match = /Startup\s+REG_\w+\s+(.+)$/m.exec(answer.out);
  if (match) return match[1].trim();
  return process.env.APPDATA ? join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup') : '';
}

async function autostartItem() {
  const folder = await startupFolder();
  const shortcut = Boolean(folder) && existsSync(join(folder, 'Work OS runner.lnk'));
  const task = shortcut ? true : (await run('schtasks.exe', ['/Query', '/TN', 'Work OS runner'])).ok;
  const protocol = (await run('reg.exe', ['query', 'HKCU\\Software\\Classes\\workos-runner\\shell\\open\\command'])).ok;
  if (shortcut || task) {
    if (protocol) return item('autostart', 'ok', 'Автозапуск', 'Runner стартує сам після входу в Windows');
    return item('autostart', 'problem', 'Автозапуск', 'Автозапуск є, але посилання workos-runner:// не зареєстроване', `Без нього кнопка «Запустити runner» на цьому ПК не спрацює. Щоб виправити, ${CODE_HINT}: токен лишиться.`);
  }
  return item('autostart', 'problem', 'Автозапуск', 'Runner не стартує сам після входу в Windows', `Щоб виправити, ${CODE_HINT}: вона створить автозапуск і посилання workos-runner://, токен лишиться.`);
}

function standbyItem() {
  if (lockAlive('standby.lock')) return item('standby', 'ok', 'Черговий', 'Кнопка «Запустити runner» з телефону дійде до ПК');
  return item('standby', 'problem', 'Черговий', 'Не працює: з телефону runner не запустити',
    'Черговий стартує разом зі значком runner біля годинника: перезавантаж ПК або виконай команду встановлення ще раз.');
}

function findBrowser() {
  if (process.env.WORK_OS_BROWSER && existsSync(process.env.WORK_OS_BROWSER)) return process.env.WORK_OS_BROWSER;
  const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  for (const name of [['Microsoft', 'Edge', 'Application', 'msedge.exe'], ['Google', 'Chrome', 'Application', 'chrome.exe']]) {
    for (const root of roots) { const candidate = join(root, ...name); if (existsSync(candidate)) return candidate; }
  }
  return '';
}

const localWebSocket = (url) => { try { const parsed = new URL(url); return parsed.protocol === 'ws:' && ['127.0.0.1', 'localhost'].includes(parsed.hostname); } catch { return false; } };

async function cdpPages(base) {
  try {
    const response = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) return null;
    const pages = await response.json();
    return Array.isArray(pages) ? pages.filter((page) => page?.type === 'page') : null;
  } catch { return null; }
}

/** Один вираз у вже відкритій вкладці (лише читання), без підписок і без змін на сторінці. */
function evaluate(wsUrl, expression) {
  return new Promise((resolve) => {
    if (!localWebSocket(wsUrl) || typeof WebSocket !== 'function') { resolve(undefined); return; }
    let socket;
    const done = (value) => { clearTimeout(timer); try { socket?.close(); } catch { /* уже закрито */ } resolve(value); };
    const timer = setTimeout(() => done(undefined), 5000);
    try { socket = new WebSocket(wsUrl); } catch { done(undefined); return; }
    socket.addEventListener('open', () => socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } })));
    socket.addEventListener('message', (event) => {
      try { const message = JSON.parse(String(event.data)); if (message.id === 1) done(message.result?.result?.value); } catch { /* інше повідомлення */ }
    });
    socket.addEventListener('error', () => done(undefined));
  });
}

const WHATSAPP_STATE_JS = `(() => {
  const text = (document.body && document.body.innerText || '').slice(0, 4000);
  return {
    chats: Boolean(document.querySelector('#pane-side')),
    qr: Boolean(document.querySelector('canvas[aria-label*="QR" i], [data-ref] canvas')) || /(?:link with phone number|log in to whatsapp|увійти у whatsapp)/i.test(text),
  };
})()`;
const TELEGRAM_STATE_JS = `(() => { try { const raw = localStorage.getItem('user_auth'); return raw ? Boolean((JSON.parse(raw) || {}).id) : false; } catch (error) { return null; } })()`;

const WHATSAPP_FIX = `${SHOW_BROWSER}, увійди у WhatsApp Web QR-кодом з телефону (WhatsApp → Пов’язані пристрої), ${HIDE_BROWSER}.`;
const TELEGRAM_FIX = `${SHOW_BROWSER}, увійди в Telegram Web QR-кодом з телефону (Telegram → Налаштування → Пристрої), ${HIDE_BROWSER}.`;

/** Входи у WhatsApp Web і Telegram Web у браузері runner: дивимось лише на вже відкриті вкладки. */
async function loginItems(base, pages) {
  const pending = (key, title) => item(key, 'unknown', title, 'Браузер runner не відповідає, вхід перевірю, коли він запуститься');
  if (!pages) return { whatsapp: pending('whatsapp', 'WhatsApp Web'), telegram: pending('telegram', 'Telegram Web') };
  const whatsappPage = pages.find((page) => String(page.url || '').startsWith('https://web.whatsapp.com/') && page.webSocketDebuggerUrl);
  const telegramPage = pages.find((page) => String(page.url || '').startsWith('https://web.telegram.org/') && page.webSocketDebuggerUrl);
  let whatsapp = item('whatsapp', 'unknown', 'WhatsApp Web', 'Вкладку WhatsApp ще не відкрито: runner відкриє її сам');
  if (whatsappPage) {
    const state = await evaluate(whatsappPage.webSocketDebuggerUrl, WHATSAPP_STATE_JS);
    if (state?.chats) whatsapp = item('whatsapp', 'ok', 'WhatsApp Web', 'Увійдено');
    else if (state?.qr) whatsapp = item('whatsapp', 'problem', 'WhatsApp Web', 'Не увійдено в браузері runner', WHATSAPP_FIX);
    else whatsapp = item('whatsapp', 'unknown', 'WhatsApp Web', 'Сторінка ще завантажується, перевір трохи згодом');
  }
  let telegram = item('telegram', 'unknown', 'Telegram Web', 'Вкладку Telegram ще не відкрито: runner відкриє її сам');
  if (telegramPage) {
    const state = await evaluate(telegramPage.webSocketDebuggerUrl, TELEGRAM_STATE_JS);
    if (state === true) telegram = item('telegram', 'ok', 'Telegram Web', 'Увійдено');
    else if (state === false) telegram = item('telegram', 'problem', 'Telegram Web', 'Не увійдено в браузері runner', TELEGRAM_FIX);
    else telegram = item('telegram', 'unknown', 'Telegram Web', 'Сторінка ще завантажується, перевір трохи згодом');
  }
  return { whatsapp, telegram };
}

function viberExe() {
  if (process.env.WORK_OS_VIBER_DESKTOP && existsSync(process.env.WORK_OS_VIBER_DESKTOP)) return process.env.WORK_OS_VIBER_DESKTOP;
  const roots = [process.env.LOCALAPPDATA, process.env.APPDATA, process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean);
  for (const root of roots) for (const rel of [['Viber', 'Viber.exe'], ['Programs', 'Viber', 'Viber.exe']]) { const file = join(root, ...rel); if (existsSync(file)) return file; }
  return '';
}

/** Viber Desktop увійшов (прив'язаний до телефону): у %APPDATA%\ViberPC з'являється тека з номером телефону. */
function viberActivated() {
  try { return readdirSync(join(process.env.APPDATA || '', 'ViberPC'), { withFileTypes: true }).some((entry) => entry.isDirectory() && /^\d{6,}$/.test(entry.name)); } catch { return false; }
}

function viberItem() {
  if (!viberExe()) {
    return item('viber', 'problem', 'Viber Desktop', 'Не встановлено: без нього автопост Viber не працює',
      'Постав Viber Desktop з viber.com/download або виконай команду встановлення ще раз: вона запропонує поставити його сама.');
  }
  if (!viberActivated()) return item('viber', 'problem', 'Viber Desktop', 'Встановлено, але не увійдено', 'Відкрий Viber Desktop і увійди QR-кодом з телефону (Viber на телефоні → QR-сканер).');
  return item('viber', 'ok', 'Viber Desktop', 'Встановлено й увійдено');
}

async function ocrItem() {
  if (await tesseractReady().catch(() => false)) return item('ocr', 'ok', 'Розпізнавання тексту', 'Tesseract з українською на місці');
  return item('ocr', 'later', 'Розпізнавання тексту', 'Tesseract ще не завантажений',
    'Робити нічого не треба: runner сам завантажить ≈ 8 МБ перед першою партією Viber. Якщо пункт не зникає, перевір інтернет на ПК.');
}

async function smartAppControlItem() {
  const answer = await run('reg.exe', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy', '/v', 'VerifiedAndReputablePolicyState']);
  const match = /VerifiedAndReputablePolicyState\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(answer.out);
  const value = match ? Number.parseInt(match[1], 16) : -1;
  const where = 'Безпека Windows → Керування програмами та браузером → Smart App Control → Вимкнено';
  if (value === 1) return item('sac', 'problem', 'Smart App Control', 'Увімкнено: Windows блокує керування Viber Desktop', `Вимкни: ${where}.`);
  if (value === 2) return item('sac', 'later', 'Smart App Control', 'У режимі оцінки: Windows може сам його ввімкнути, і Viber стане', `Краще вимкнути одразу: ${where}.`);
  return item('sac', 'ok', 'Smart App Control', value === 0 ? 'Вимкнено' : 'На цьому ПК немає');
}

/** Хвилини до сну від мережі (0 — ніколи, -1 — невідомо). */
async function acSleepMinutes() {
  const answer = await run('powercfg.exe', ['/query', 'SCHEME_CURRENT', 'SUB_SLEEP', 'STANDBYIDLE']);
  const values = [...answer.out.matchAll(/:\s*0x([0-9a-f]{8})\s*$/gim)].map((match) => Number.parseInt(match[1], 16));
  return values.length >= 2 ? Math.round(values[values.length - 2] / 60) : -1;
}

async function sleepItem() {
  const minutes = await acSleepMinutes();
  if (minutes < 0) return item('sleep', 'unknown', 'Сон від мережі', 'Не вдалося прочитати налаштування живлення');
  if (minutes === 0) return item('sleep', 'ok', 'Сон від мережі', 'Від мережі ПК не засинає');
  return item('sleep', 'later', 'Сон від мережі', `Від мережі ПК засинає через ${minutes} хв: поки спить, runner не працює й з телефону не запуститься`,
    'У параметрах живлення Windows постав сон від мережі «Ніколи» або виконай команду встановлення ще раз: вона запропонує це сама. Від батареї все лишиться як було.');
}

/**
 * Збирає пункти готовності. `mode: 'runner'` — викликає сам runner (прив'язка й процес очевидно є); `'cli'` — install.ps1 -Check.
 * `skipLogins` (runner зайнятий партією) — входи не перевіряються, береться останній відомий результат `cachedLogins`.
 * @param {{mode?: 'runner'|'cli', cdpBase?: string, skipLogins?: boolean, cachedLogins?: ReadinessLogins|null}} [options]
 * @returns {Promise<{at: number, items: ReadinessItem[], logins: ReadinessLogins}>}
 */
export async function collectReadiness({ mode = 'cli', cdpBase = '', skipLogins = false, cachedLogins = null } = {}) {
  const base = (cdpBase || `http://127.0.0.1:${Number(process.env.WORK_OS_CDP_PORT) || 9222}`).replace(/\/$/, '');
  const browser = findBrowser();
  const pages = await cdpPages(base);
  const browserItem = pages ? item('browser', 'ok', 'Браузер runner', 'Працює окремим профілем')
    : !browser ? item('browser', 'problem', 'Браузер runner', 'Не знайдено Edge чи Chrome', 'Постав Microsoft Edge (microsoft.com/edge) або Google Chrome, потім у меню значка runner обери «Перезапустити runner».')
      : item('browser', 'problem', 'Браузер runner', 'Не відповідає', 'Браузер піднімає сам runner: у меню значка runner біля годинника обери «Перезапустити runner».');
  const logins = skipLogins && cachedLogins ? cachedLogins : await loginItems(base, pages);
  const [autostart, ocr, sac, sleep] = await Promise.all([autostartItem(), ocrItem(), smartAppControlItem(), sleepItem()]);
  const items = [nodeItem(), linkItem(mode), runnerItem(mode), autostart, standbyItem(), browserItem, logins.whatsapp, logins.telegram, viberItem(), ocr, sac, sleep];
  return { at: Date.now(), items, logins };
}

/** Текст для консолі: що в порядку, потім «що не так → як виправити», потім що можна відкласти. */
export function formatReadiness(report, version = '') {
  const lines = [`Перевірка runner на цьому ПК${version ? ` (Work OS ${version})` : ''}`, ''];
  for (const entry of report.items) lines.push(`  ${entry.state === 'ok' ? '✔' : entry.state === 'problem' ? '✖' : entry.state === 'later' ? '!' : '·'} ${entry.title}: ${entry.text}`);
  const problems = report.items.filter((entry) => entry.state === 'problem');
  const later = report.items.filter((entry) => entry.state === 'later');
  if (problems.length) {
    lines.push('', 'Що не так і як виправити:');
    problems.forEach((entry, index) => { lines.push(`  ${index + 1}. ${entry.title}: ${entry.text}.`, `     → ${entry.fix || 'Виконай команду встановлення ще раз.'}`); });
  }
  if (later.length) {
    lines.push('', 'Можна зробити пізніше:');
    for (const entry of later) lines.push(`  - ${entry.title}: ${entry.text}.`, `    → ${entry.fix || ''}`);
  }
  lines.push('', problems.length ? `Потребує уваги: ${problems.length}. Виправ і запусти перевірку ще раз.` : 'Усе потрібне для автопосту на місці.');
  return { text: lines.join('\n'), problems: problems.length };
}

function packageVersion() {
  try { return String(JSON.parse(readFileSync(join(runnerDir(), 'RUNNER-PACKAGE.json'), 'utf8')).version || ''); } catch { return ''; }
}

const runDirectly = Boolean(process.argv[1]) && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase();
if (runDirectly && process.argv.includes('--check')) {
  if (!IS_WINDOWS) { console.log('Ця перевірка — для Windows. На Linux: scripts/install-runner.sh --check.'); process.exit(0); }
  const env = readEnvFile();
  if (env.WORK_OS_CDP_PORT && !process.env.WORK_OS_CDP_PORT) process.env.WORK_OS_CDP_PORT = env.WORK_OS_CDP_PORT;
  if (env.WORK_OS_BROWSER && !process.env.WORK_OS_BROWSER) process.env.WORK_OS_BROWSER = env.WORK_OS_BROWSER;
  if (env.WORK_OS_VIBER_DESKTOP && !process.env.WORK_OS_VIBER_DESKTOP) process.env.WORK_OS_VIBER_DESKTOP = env.WORK_OS_VIBER_DESKTOP;
  const { text, problems } = formatReadiness(await collectReadiness({ mode: 'cli' }), packageVersion());
  console.log(text);
  process.exit(problems ? 1 : 0);
}
