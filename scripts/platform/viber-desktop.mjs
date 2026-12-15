// Viber Desktop на Windows (3.22.0): автопост у справжні чати через UI Automation, Win32-діалог файла й OCR шапки. Вхід і коди
// результатів спільні з диспетчером `viber-android.mjs` (`runViberAndroid`), тож runner, сервер і картки не змінюються.
//
// Принцип безпеки: UIA НЕ віддає назву відкритого чату, тому ПЕРЕД будь-яким введенням тексту чи вибором фото шапка розмови знімається (лише вікно
// Viber), розпізнається Tesseract ukr+eng (`tesseract-ocr.mjs`; запасний — OCR Windows) і нечітко порівнюється з назвою цілі (`lib/ocr-name-match.mjs`, поріг ≥ 0.8). Не збіглось
// чи не прочиталось — `target_unconfirmed` без введення. Підтвердження відправки — власне повідомлення з початком підпису в стрічці (UIA віддає текст).
//
// Фокус: дії у вікні Viber не мають забирати активне вікно в людини (Viber може бути на іншому робочому столі, і Windows перемкне екран). Помічник
// `viber-uia.ps1` повідомляє `focusStolen`; після першого такого випадку адаптер ставить Viber на довгу паузу (`viber_desktop_focus_stolen`), а не мучить людину.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { bestOcrMatch, joinDialogMatch, nameSkeleton, observedFromOcr, ocrNameConflict, wordCoverMatch } from '../../lib/ocr-name-match.mjs';
import { saveFailureSnapshot } from '../failure-snapshots.mjs';
import { ensureTesseract, recognizeFile } from './tesseract-ocr.mjs';
import { stateDir } from './paths.mjs';

/** Колишнє розташування вікна Viber, поки воно за межами екрана (пише й прибирає viber-uia.ps1 window offscreen/back). */
const OFFSCREEN_FILE = () => join(stateDir(), 'viber-window.json');
// Вікно стоїть за екраном усю партію: повертається на місце, коли нових задач Viber немає вже BACK_AFTER_MS (між чатами партії
// пауза темпу — до 12 хв при 5 на годину), а не після кожного чату.
const BACK_AFTER_MS = 15 * 60_000;
let backTimer = null;

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'windows');
const UIA = join(SCRIPTS, 'viber-uia.ps1');
const VISION = join(SCRIPTS, 'viber-vision.ps1');
const DIALOG = join(SCRIPTS, 'viber-dialog.ps1');
// Звук Viber у мікшері Windows вимкнено (рішення власника 2026-12-01: «звук Вайберу дратує»); сесія з'являється з першим звуком, тож повторюємо.
const MUTE = join(SCRIPTS, 'viber-mute.ps1');
const b64 = (text) => Buffer.from(String(text), 'utf8').toString('base64');

const POST_TIMEOUT_MS = 4 * 60_000;
const VERIFY_TIMEOUT_MS = 3 * 60_000;
const CONFIRM_TEXT_MS = 40_000;
const CONFIRM_PHOTO_MS = 90_000;
// 3.24.53: перший раз, коли повернути вікно людині не вдалось, автопост іде далі (помічник уже згортає Viber і показує його назад без
// активації); пауза 5 хв — лише коли таке повторилось за 15 хв. Раніше одна така дія ставила Viber на 30 хв.
const FOCUS_PAUSE_MS = 5 * 60_000;
const FOCUS_REPEAT_MS = 15 * 60_000;
/** Кнопки діалогів і панелей, які безпечно закривати. «Turn on», «Allow», «Enable», оплата, «Leave and delete», «Report» — ніколи. */
const SAFE_DISMISS = ['got it', 'not now', 'skip', 'maybe later', 'no thanks', 'later', 'close', 'ok', 'cancel', 'dismiss'];
const FORBIDDEN_BUTTON = /(turn on|allow|enable|pay|buy|purchase|subscribe|leave|delete|report|block|remove|clear chat)/i;
const isJoinButton = (name) => /^(join|приєднатися|вступить|присоединиться)/i.test(String(name || ''));

class DesktopStop extends Error {
  constructor(reason, severity = 'before', detail = '', observed = '') {
    super(`${reason}${detail ? `: ${detail}` : ''}`);
    this.reason = reason;
    this.severity = severity;
    this.detail = detail;
    this.observed = observed;
  }
}

let focusStolenAt = 0;
let focusStolenFirstAt = 0;
let busy = null;

/** Запуск PowerShell-помічника окремим процесом (запасний шлях, коли постійний помічник не стартував): один рядок JSON у відповідь, без вікон. */
function psSpawn(file, args, timeout) {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', file, ...args], { timeout, windowsHide: true, maxBuffer: 1 << 26 }, (error, stdout) => {
      const line = String(stdout || '').replace(/^﻿/, '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
      try { resolve(JSON.parse(line)); } catch { resolve({ ok: false, reason: 'viber_desktop_helper_error', detail: error ? String(error.message).slice(0, 160) : line.slice(0, 160) }); }
    });
  });
}
// Постійний помічник (3.24.13, `viber-host.ps1`): один PowerShell на весь час роботи runner. Новий процес на кожен крок коштував ≈ 1 с,
// а кроків на чат десятки (відправка ≈ 40 с); у постійному процесі крок ≈ 0,1 с. Виклики йдуть по одному (черга); вийшов час —
// процес убивається й наступний виклик запускає новий. Не стартував чи впав, не відповівши, — цей виклик іде окремим процесом, як раніше.
const HOST = join(SCRIPTS, 'viber-host.ps1');
let hostProc = null;
let hostBuffer = '';
let hostWaiter = null;
let hostSeq = 0;
let hostChain = Promise.resolve();

function startHost() {
  const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', HOST], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    hostBuffer += chunk;
    let index;
    while ((index = hostBuffer.indexOf('\n')) >= 0) {
      const line = hostBuffer.slice(0, index).replace(/\r$/, '').replace(/^﻿/, '');
      hostBuffer = hostBuffer.slice(index + 1);
      hostWaiter?.(line);
    }
  });
  const gone = () => { if (hostProc === child) { hostProc = null; hostBuffer = ''; hostWaiter?.(null); } };
  child.on('exit', gone);
  child.on('error', gone);
  child.stdin.on('error', () => {});
  hostProc = child;
  return child;
}

function hostCall(file, args, timeout) {
  return new Promise((resolve, reject) => {
    const child = hostProc || startHost();
    const id = ++hostSeq;
    const lines = [];
    const params = {};
    for (let i = 0; i + 1 < args.length; i += 2) params[String(args[i]).replace(/^-/, '')] = args[i + 1];
    const done = (value) => { clearTimeout(timer); hostWaiter = null; resolve(value); };
    const timer = setTimeout(() => { hostWaiter = null; try { child.kill(); } catch { /* уже немає */ } if (hostProc === child) hostProc = null; resolve({ ok: false, reason: 'viber_desktop_helper_error', detail: 'помічник не відповів вчасно' }); }, timeout);
    hostWaiter = (line) => {
      if (line === null) { clearTimeout(timer); hostWaiter = null; reject(new Error('host exited')); return; }
      if (line === `\u0001END ${id}`) {
        const last = lines.filter(Boolean).pop() || '';
        try { done(JSON.parse(last)); } catch { done({ ok: false, reason: 'viber_desktop_helper_error', detail: last.slice(0, 160) }); }
      } else lines.push(line);
    };
    try { child.stdin.write(`${JSON.stringify({ id, file, args: params })}\n`); }
    catch (error) { clearTimeout(timer); hostWaiter = null; reject(error); }
  });
}

/** Виклик помічника: по одному, через постійний процес; якщо він недоступний — окремим процесом. */
function ps(file, args, timeout = 40_000) {
  const run = () => hostCall(file, args, timeout).catch(() => psSpawn(file, args, timeout));
  const result = hostChain.then(run, run);
  hostChain = result.catch(() => {});
  return result;
}

const uia = (command, extra = [], timeout) => ps(UIA, ['-Command', command, ...extra], timeout);
const vision = (command, extra = [], timeout = 60_000) => ps(VISION, ['-Command', command, ...extra], timeout);
const dialog = (command, extra = [], timeout = 30_000) => ps(DIALOG, ['-Command', command, ...extra], timeout);

/** Результат дії помічника: фокус забрано — запам'ятати для довгої паузи (дія вже виконана, тож задачу доводимо до кінця). */
function noteFocus(result, what) {
  // Журнал: яка дія на мить перехопила активне вікно (повернуто одразу) — щоб прибрати її зовсім.
  if (result?.focusRestored) console.warn(`Viber Desktop: дія «${what}» на мить стала активним вікном; повернуто людині.`);
  if (result?.focusStolen) {
    const now = Date.now();
    if (now - focusStolenFirstAt < FOCUS_REPEAT_MS) { focusStolenAt = now; console.warn(`Viber Desktop: дія «${what}» знову лишила Viber активним вікном; пауза Viber 5 хв.`); }
    else { focusStolenFirstAt = now; console.warn(`Viber Desktop: дія «${what}» лишила Viber активним вікном; працюю далі, пауза — лише якщо повториться за 15 хв.`); }
  }
  return result;
}
const act = async (command, extra, what, timeout) => noteFocus(await uia(command, extra, timeout), what || command);

/** Опитування: умова повертає значення (truthy) — готово. */
async function waitFor(read, ok, timeoutMs, stepMs = 700, guard = () => {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    guard();
    last = await read();
    if (ok(last)) return last;
    if (Date.now() >= deadline) return null;
    await sleep(stepMs);
  }
}

// ── Середовище ────────────────────────────────────────────────────────────────

/** Місце Viber.exe для запуску, коли програму закрито. */
function viberExe() {
  const roots = [process.env.LOCALAPPDATA, process.env.APPDATA, process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)']].filter(Boolean);
  for (const root of roots) {
    for (const rel of ['Viber\\Viber.exe', 'Programs\\Viber\\Viber.exe']) {
      const file = join(root, rel);
      if (existsSync(file)) return file;
    }
  }
  return '';
}

/**
 * Чи є розпізнавання кирилиці; без нього назви чатів не звіряються й нічого не надсилається.
 * Основне — Tesseract з українською (runner качає сам, `tesseract-ocr.mjs`); запасне — мова OCR Windows з кирилицею, якщо вона є.
 */
async function ocrAvailable() {
  if (await ensureTesseract({ log: (line) => console.log(line) })) return true;
  const langs = await vision('langs', [], 20_000);
  const available = Array.isArray(langs.available) ? langs.available : [];
  return available.some((tag) => /^ru/i.test(tag) || /^uk/i.test(tag));
}

/**
 * OCR смуг вікна Viber у тому ж форматі, що й `viber-vision.ps1 ocr` (`results[].texts[]`): Tesseract ukr+eng, коли він готовий
 * (смуги готує той самий помічник: знімок лише вікна Viber, збільшення, сірий і інвертований варіант), інакше OCR Windows.
 */
async function ocrRects(rects, scale, timeout = 60_000) {
  if (!(await ensureTesseract())) return vision('ocr', ['-Rects', rects, '-Scale', String(scale)], timeout);
  const dir = await mkdtemp(join(tmpdir(), 'workos-ocr-'));
  try {
    const out = await vision('crops', ['-Rects', rects, '-Scale', String(scale), '-Out', dir], timeout);
    if (!out.ok) return out;
    const results = [];
    for (const item of out.results || []) {
      const texts = [];
      for (const entry of item.files || []) {
        const read = await recognizeFile(entry.file);
        texts.push({ lang: 'tesseract', inverted: Boolean(entry.inverted), text: read.text, lines: read.lines });
      }
      results.push({ rect: item.rect, texts });
    }
    return { ok: true, scale, results };
  } catch (error) {
    return { ok: false, reason: 'tesseract_failed', detail: error instanceof Error ? error.message : String(error) };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

/** Стан Viber Desktop без жодних змін у вікні (для картки й перевірки середовища). */
export async function viberDesktopStatus() {
  const status = await uia('status');
  if (!status.ok) return status;
  return status;
}

export async function viberDesktopDismiss(button = 'OK') { return act('dismiss', ['-Button', button], 'dismiss'); }

/** Закриває відомі безпечні діалоги; невідомий — зупинка зі знімком вікна. */
async function clearDialogs(status) {
  let current = status;
  for (let round = 0; round < 4 && current.popups?.length; round += 1) {
    const popup = current.popups[0];
    // Перегляд фото, що лишився від минулої задачі (2026-12-01: «MARMARIS BUS» — непідтверджена відправка, вікно з фото висіло, і наступний
    // чат зупинився як «невідоме вікно»). Закриваємо «×» без відправки: нове фото для нового чату додається з нуля.
    if (current.previewOpen) {
      await act('preview-close', [], 'preview-close').catch(() => {});
      await sleep(700);
      current = await uia('status');
      continue;
    }
    // Вікно вступу в спільноту, що лишилось від минулої спроби: закриваємо «×» (ніколи не вступаємо тут).
    if ((popup.buttons || []).some(isJoinButton)) {
      await act('close-popup', [], 'close-popup');
      await sleep(700);
      current = await uia('status');
      continue;
    }
    // Спливна панель без заголовка й кнопок — панель смайликів і реакцій над повідомленням (27.11 вона 12 разів підряд зупиняла Viber
    // як «невідоме вікно»). Escape її закриває й нічого не надсилає; не закрилась — далі звичайний шлях невідомого вікна.
    if (!popup.title && !(popup.buttons || []).length && round < 2) {
      await act('leave-search', [], 'leave-search');
      await sleep(500);
      current = await uia('status');
      continue;
    }
    const safe =(popup.buttons || []).find((name) => SAFE_DISMISS.includes(String(name).toLowerCase()) && !FORBIDDEN_BUTTON.test(String(name)));
    if (!safe) {
      await snapshot('viber_unknown_window', `діалог «${popup.title || ''}» з кнопками: ${(popup.buttons || []).join(', ') || 'без кнопок'}`);
      throw new DesktopStop('viber_unknown_window', 'env', `Viber показує невідоме вікно: «${popup.title || ''}» (кнопки: ${(popup.buttons || []).join(', ') || 'немає'})`);
    }
    await act('dismiss', ['-Button', safe], 'dismiss');
    await sleep(700);
    current = await uia('status');
  }
  if (current.popups?.length) throw new DesktopStop('viber_unknown_window', 'env', 'діалог Viber не закривається');
  return current;
}

/** Знімок вікна Viber у теку збоїв (лише вікно Viber, не весь екран). */
async function snapshot(code, detail) {
  try {
    const dir = await mkdtemp(join(tmpdir(), 'workos-viber-shot-'));
    try {
      const file = join(dir, 'screen.png');
      const shot = await vision('shot', ['-Out', file], 40_000);
      const png = shot.ok ? await readFile(file).catch(() => null) : null;
      saveFailureSnapshot({ platform: 'viber', code, png, tree: '', detail });
    } finally { await rm(dir, { recursive: true, force: true }); }
  } catch { /* діагностика не має ламати відповідь */ }
}

/**
 * Людина в грі чи відео на весь екран — Viber не чіпаємо (рішення власника 2026-12-01: «без забору фокусу мого екрана в грі»).
 * Навіть коротка активація чужого вікна згортає повноекранну гру. Платформа чекає й перевіряє знову; Telegram і WhatsApp працюють.
 */
async function notWhileFullscreen() {
  const fg = await uia('foreground').catch(() => null);
  // Лише ексклюзивний повний екран (SHQueryUserNotificationState = 3): там гру згортає навіть мить чужого вікна. Гра у вікні без рамки
  // не згортається, а вікно Viber стоїть під усіма вікнами, тож автопост іде й під час гри.
  if (fg?.ok && fg.exclusive) throw new DesktopStop('viber_desktop_user_fullscreen', 'env', `гра в повноекранному режимі: ${fg.app || 'гра'}`);
}

const LAUNCH_GAP_MS = 10 * 60_000;
const WINDOW_WAIT_MS = 60_000;
let lastLaunchAt = 0;
let recovering = null;

/**
 * Запускає Viber Desktop сам, у фоні: згорнутим і без активації (`launch` у viber-uia.ps1), людині лишається її вікно (гра, браузер).
 * `force` — процес Viber є, але головного вікна немає навіть після спроби показати сховане: запуск Viber.exe передає керування наявному
 * екземпляру (Viber одновіконний) і той показує вікно; без `force` наявний процес не чіпаємо. Не частіше за раз на 10 хв.
 * Чекає, поки з'явиться головне вікно (до хвилини). Повертає свіжий `status` або кидає DesktopStop із кодом `code`.
 */
async function launchInBackground(code = 'viber_desktop_not_running', force = false) {
  const exe = viberExe();
  if (!exe) throw new DesktopStop(code, 'env', 'Viber Desktop не знайдено, відкрий його вручну');
  if (Date.now() - lastLaunchAt < LAUNCH_GAP_MS) throw new DesktopStop(code, 'env', 'Viber Desktop запускали менше 10 хв тому, повторю пізніше; можна відкрити його вручну');
  lastLaunchAt = Date.now();
  const out = await uia('launch', ['-TextBase64', b64(exe), ...(force ? ['-Button', 'force'] : [])], 90_000);
  if (!out.ok) throw new DesktopStop(code, 'env', out.detail || 'Viber Desktop не запустився');
  const status = await waitFor(() => uia('status'), (value) => value.ok, WINDOW_WAIT_MS, 2000);
  if (!status) throw new DesktopStop(code, 'env', 'Viber Desktop не показав головне вікно за хвилину після запуску');
  await sleep(3000);
  return uia('status');
}

/**
 * Приводить Viber до стану «є головне вікно». Не запущений — запускає; процес є без вікна — спершу чекає (`status` сам показує вікно, сховане
 * в трей, без активації), і лише потім один раз перезапускає Viber.exe. Одночасні виклики ділять одну спробу.
 */
function ensureViberWindow(status) {
  if (status.ok || (status.reason !== 'viber_desktop_not_running' && status.reason !== 'viber_desktop_window_missing')) return Promise.resolve(status);
  if (!recovering) {
    recovering = (async () => {
      if (status.reason === 'viber_desktop_not_running') return launchInBackground('viber_desktop_not_running');
      const shown = await waitFor(() => uia('status'), (value) => value.ok, 20_000, 2000);
      return shown || launchInBackground('viber_desktop_window_missing', true);
    })().finally(() => { recovering = null; });
  }
  return recovering;
}

/** Готує Viber до задачі: запущено, вікно не згорнуте (відновлюється без активації), без модальних діалогів, OCR є. Повертає те, що треба повернути в `finally`. */
async function prepare(onStep) {
  if (Date.now() - focusStolenAt < FOCUS_PAUSE_MS) {
    throw new DesktopStop('viber_desktop_focus_stolen', 'env', 'дії у Viber забирали активне вікно; пауза, щоб не заважати. Перенеси вікно Viber на робочий стіл, де ти працюєш, чи поверни автопост кнопкою');
  }
  await notWhileFullscreen();
  if (!(await ocrAvailable())) throw new DesktopStop('viber_ocr_unavailable', 'env', 'немає розпізнавання тексту з кирилицею');
  let status = await uia('status');
  if (status.reason === 'viber_desktop_not_running' || status.reason === 'viber_desktop_window_missing') {
    onStep?.('env', status.reason === 'viber_desktop_not_running' ? 'запускаю Viber Desktop у фоні' : 'показую вікно Viber Desktop');
    status = await ensureViberWindow(status);
  }
  if (!status.ok) throw new DesktopStop(status.reason === 'viber_desktop_window_missing' ? 'viber_desktop_window_missing' : 'viber_desktop_helper_error', 'env', status.detail || '');
  // Viber на час партії завжди стоїть на екрані під усіма вікнами (не за межами: там Qt не оновлює стрічку), його не видно ні поверх гри, ні під нею; після партії
  // повертається на своє місце згорнутим. Відкрите вікно теж ховаємо (рішення власника 2026-11-30: з клієнтами він переписується з телефону).
  if (backTimer) { clearTimeout(backTimer); backTimer = null; }
  let restored = false;
  {
    await uia('window', ['-Button', 'offscreen']);
    restored = true;
    await sleep(600);
  }
  status = await clearDialogs(await uia('status'));
  // Viber лишився в режимі пошуку (поле у фокусі): розмови в дереві UIA немає, поки не вийти Escape.
  if (status.ok && !status.stackOpen && !status.popups?.length) { await act('leave-search', [], 'leave-search').catch(() => {}); status = await uia('status'); }
  return { restored };
}

async function finish(context) {
  await ps(MUTE, [], 20_000).catch(() => {});
  if (!context?.restored && !existsSync(OFFSCREEN_FILE())) return;
  if (backTimer) clearTimeout(backTimer);
  backTimer = setTimeout(() => { backTimer = null; if (!busy) void uia('window', ['-Button', 'back']).catch(() => {}); }, BACK_AFTER_MS);
  backTimer.unref?.();
}

// ── Геометрія, шапка, OCR ─────────────────────────────────────────────────────

const rectArg = (r) => `${r.x},${r.y},${r.w},${r.h}`;

/** Геометрія вікна (стрічка, шапка, поле, рядки списку); чекає, поки дерево UIA віддасть розмову. */
async function geometry({ needConversation = false, timeoutMs = 20_000, guard } = {}) {
  const found = await waitFor(() => uia('geometry'), (g) => g.ok && (!needConversation || (g.conversationOpen && g.header)), timeoutMs, 900, guard);
  if (!found) throw new DesktopStop('viber_unknown_window', needConversation ? 'before' : 'env', needConversation ? 'розмова не з\'явилась у вікні Viber' : 'вікно Viber не віддає геометрію');
  return found;
}

/** Назва відкритої розмови за OCR шапки. */
async function readHeader(expected, guard, timeoutMs = 20_000) {
  const g = await geometry({ needConversation: true, guard, timeoutMs });
  if (g.window?.iconic) throw new DesktopStop('viber_desktop_minimized', 'env', 'вікно Viber згорнуте');
  const out = await ocrRects(rectArg(g.header), 3);
  if (!out.ok) {
    if (out.reason === 'viber_ocr_unavailable') throw new DesktopStop('viber_ocr_unavailable', 'env', out.detail || '');
    throw new DesktopStop('viber_desktop_helper_error', 'env', `OCR шапки: ${out.reason || out.detail || ''}`);
  }
  const texts = out.results?.[0]?.texts || [];
  const match = bestOcrMatch(expected, texts, { lines: 1 });
  // Повна назва (≥ 0.8) або збіг за словами (ru-OCR губить слова з «і», `wordCoverMatch`). `full` — лише повна: нею підтверджується «чат уже відкритий».
  const words = wordCoverMatch(expected, texts);
  // `conflict`: у шапці явно інша назва (два чужі надійно прочитані слова чи слово замість слова назви) — вето для приблизного збігу.
  return { ...match, full: match.matched, byWords: !match.matched && words.matched, matched: match.matched || words.matched, coverage: words.coverage, prefix: Boolean(words.prefix), conflict: ocrNameConflict(expected, texts), observed: match.observed || observedFromOcr(texts, 1), geometry: g };
}

/** Шапка мусить збігатися з ціллю, інакше нічого не вводимо. */
/** Приблизний збіг для чату, відкритого за власним запрошенням (див. openByInvite), якщо назва в шапці не явно інша. */
const looseMatch = (header) => Boolean(header && !header.conflict && (header.score >= 0.6 || (header.coverage ?? 0) >= 0.4 || header.prefix));

/** До запрошення розмови у вікні не було: будь-яка розмова після нього — та, яку відкрило посилання. */
const NO_CONVERSATION = Symbol('no-conversation');

async function verifyHeader(expected, guard, opened = null) {
  const header = await readHeader(expected, guard);
  // Чат, відкритий за запрошенням із приблизною назвою: та сама шапка, що й після відкриття, або знову приблизний збіг.
  if (!header.matched && opened?.byLink && (looseMatch(header) || nameSkeleton(header.observed) === nameSkeleton(opened.observed))) return header;
  if (!header.matched) {
    await snapshot('target_unconfirmed', `очікувалось «${expected}», OCR шапки: «${header.observed}» (схожість ${header.score})`);
    throw new DesktopStop('target_unconfirmed', 'before', `шапка розмови «${header.observed || '?'}» не збіглась із «${expected}» (схожість ${header.score}, слова ${header.coverage ?? 0})`);
  }
  return header;
}

/** Рядок пошуку з назви чату: без емодзі й прапорів, хвостів «в Viber», коротше за 40 символів. */
function searchQuery(name) {
  const clean = String(name || '')
    .replace(/[\s\-–—([]*(?:(?:в|у|in)\s+)?viber[)\]]*\s*$/iu, '')
    .replace(/[^\p{L}\p{N}\s'’\-.&+]/gu, ' ')
    .replace(/\s+/g, ' ').trim();
  return clean.slice(0, 40).trim();
}

/** Код запрошення спільноти (`g2`) з посилання invite.viber.com; інші види посилань Desktop так не відкриває. */
function inviteData(url) {
  try {
    const parsed = new URL(String(url || '').trim());
    if (parsed.hostname.toLowerCase() !== 'invite.viber.com') return '';
    const data = parsed.searchParams.get('g2') || '';
    return /^[/+A-Za-z0-9=_-]{6,}$/.test(data) ? data : '';
  } catch { return ''; }
}

/** Рядки тексту в середині вікна (діалог Viber): тіло діалогу UIA не віддає, тож читаємо OCR; кожен рядок окремо. */
async function centerLines() {
  const g = await uia('geometry');
  const w = g.window;
  if (!g.ok || !w) return [];
  const box = { x: w.clientX + Math.max(0, Math.floor(w.clientW / 2) - 320), y: w.clientY + Math.max(0, Math.floor(w.clientH / 2) - 220), w: Math.min(640, w.clientW), h: 440 };
  const out = await ocrRects(rectArg(box), 2);
  return (out.ok ? out.results?.[0]?.texts || [] : []).flatMap((t) => String(t?.text || '').split(/\r?\n/).filter(Boolean).map((line) => ({ ...t, text: line })));
}
const centerText = async () => (await centerLines()).map((t) => t.text).join(' ');

/**
 * Відкриття чату — ЛИШЕ за запрошенням, як на Android (3.22.4, рішення власника: пошук у списку не знаходить тихих груп, забанених і ще не
 * приєднаних чатів і лише плутає). Повертає шапку, що збіглась; інакше зупинка з причиною. Відмови Viber — це стан чату:
 * «Unable to join … blocked» — бан, «Inactive link» — чату немає. Ще не приєднаний чат Viber Desktop показує діалогом (назва, учасники, опис,
 * «Join Community»; назву UIA не віддає): тиснемо «Join Community», коли назва в діалозі за OCR збіглась із ціллю — повністю або, бо вікно відкрило
 * наше унікальне запрошення, приблизно й без ознак явно іншої назви (`joinDialogMatch`, 3.24.4); інакше закриваємо «×».
 * `before` — назва розмови до запрошення, '' — не прочиталась, `NO_CONVERSATION` — розмови не було.
 */
async function openByInvite(name, url, guard, onStep, before = '') {
  const data = inviteData(url);
  if (!data) {
    if (/^https:\/\/invite\.viber\.com\//i.test(String(url || '').trim())) throw new DesktopStop('viber_not_joined', 'before', 'старе посилання (g=) Viber Desktop не відкриває: потрібне посилання-запрошення з g2=');
    throw new DesktopStop('invalid_viber_link', 'before', 'у чату немає посилання-запрошення invite.viber.com');
  }
  onStep?.('open', 'відкриваю чат за запрошенням');
  const opened = await act('open-link', ['-TextBase64', b64(`viber://community_invite?data=${encodeURIComponent(data)}`)], 'open-link');
  if (!opened.ok) throw new DesktopStop('viber_invite_not_opened', 'before', `запрошення не передалось у Viber: ${opened.reason || ''}`);
  let joinTried = false;
  let mismatched = 0;
  let observed = '';
  let openedAt = Date.now();
  let deadline = openedAt + 25_000;
  while (Date.now() < deadline) {
    guard();
    const status = await uia('status');
    const popup = status.popups?.[0];
    if (popup) {
      const title = String(popup.title || '');
      const buttons = popup.buttons || [];
      const join = buttons.find(isJoinButton);
      if (join) {
        if (joinTried) { await sleep(1200); continue; }
        // Довга назва у вікні вступу переноситься на 2–3 рядки («Отдам-Продам-Куплю. Сдам-» / «Сниму_жильё»): `joinDialogMatch` пробує й склеєні
        // сусідні рядки; приблизний збіг — лише по рядках над «N members» (назва), не по опису й не по тлу за вікном.
        const match = joinDialogMatch(name, await centerLines());
        if (!match.matched) {
          await snapshot('target_unconfirmed', `вікно вступу: «${match.observed}», очікувалось «${name}» (схожість ${match.score}, слова ${match.coverage}${match.conflict ? ', інша назва' : ''})`);
          await act('close-popup', [], 'close-popup').catch(() => {});
          throw new DesktopStop('target_unconfirmed', 'before', `вікно вступу показує «${match.observed || '?'}», а не «${name}»`);
        }
        onStep?.('open', match.how === 'strict' ? 'вступаю в спільноту' : 'вступаю в спільноту (назва за запрошенням)');
        joinTried = true;
        const clicked = await act('dismiss', ['-Button', join], 'join');
        if (!clicked.ok) throw new DesktopStop('viber_not_joined', 'before', 'кнопка «Join Community» не натиснулась');
        // Після вступу розмова відкривається не одразу: даємо ще 25 с від натискання, і попередній чат у шапці вже не рахується.
        openedAt = Date.now();
        deadline = openedAt + 25_000;
        mismatched = 0;
        await sleep(2500);
        continue;
      }
      if (/unable to join|не вдалося приєднатися|не удалось присоединиться/i.test(title)) {
        const body = await centerText();
        await act('dismiss', ['-Button', buttons.find((b) => /close|ok/i.test(b)) || 'Close'], 'dismiss').catch(() => {});
        if (/block|заблок/i.test(body)) throw new DesktopStop('viber_banned', 'before', 'Viber: «Unable to join» — вас заблоковано в цій спільноті');
        throw new DesktopStop('viber_not_joined', 'before', `Viber: «${title}»${body ? ` — ${body.slice(0, 120)}` : ''}`);
      }
      if (/inactive link|invalid link|неактивн|недійсн/i.test(title)) {
        await act('dismiss', ['-Button', buttons[0] || 'OK'], 'dismiss').catch(() => {});
        throw new DesktopStop('viber_chat_missing', 'before', `Viber: «${title}» — запрошення більше не діє`);
      }
      await snapshot('viber_not_joined', `після запрошення діалог «${title}» (кнопки: ${buttons.join(', ')})`);
      const safe = buttons.find((b) => SAFE_DISMISS.includes(String(b).toLowerCase()) && !FORBIDDEN_BUTTON.test(String(b)));
      if (safe) await act('dismiss', ['-Button', safe], 'dismiss').catch(() => {});
      else await act('close-popup', [], 'close-popup').catch(() => {});
      throw new DesktopStop('viber_not_joined', 'before', `після запрошення Viber показав «${title}» (кнопки: ${buttons.join(', ') || 'немає'})`);
    }
    if (status.conversationOpen) {
      const header = await readHeader(name, guard, 4_000).catch(() => null);
      // Збіг за словами — лише коли шапка вже інша, ніж до запрошення (інакше це попередній чат зі схожими словами). Розмови до запрошення не було
      // зовсім (попередня задача лишила Viber без відкритого чату) — будь-яка розмова тепер відкрита посиланням: 27.11 «Камінь-Каширський р-н» і
      // «Українські фахівці у Кишиневі» падали саме так (до запрошення шапки не було, `changed` хибне, приблизний збіг не діяв).
      const changed = Boolean(header?.observed && (before === NO_CONVERSATION || (before && nameSkeleton(header.observed) !== nameSkeleton(before))));
      if (header?.matched && (header.full || changed)) return header;
      // Чат відкрито за його унікальним запрошенням, і шапка змінилась: це він. OCR без української (Windows не має uk-UA) губить слова з «і»
      // і емодзі-літери, тож назва лише приблизна (схожість ≥ 0.6 або ≥ 40 % слів). Шапка не змінилась — лише сувора перевірка вище.
      if (changed && looseMatch(header)) return { ...header, matched: true, byLink: true };
      // Перші секунди ще видно попередній чат; стійко інша назва після цього — запрошення веде в чат з іншою назвою (дія «оновити назву»).
      if (header && Date.now() - openedAt > 6_000) { mismatched += 1; observed = header.observed || observed; }
      if (mismatched >= 3) {
        await snapshot('target_unconfirmed', `за запрошенням відкрився «${observed}», очікувався «${name}»`);
        throw new DesktopStop('target_unconfirmed', 'before', `за запрошенням відкрився чат «${observed || '?'}», а не «${name}»`);
      }
    }
    await sleep(1200);
  }
  if (joinTried) throw new DesktopStop('viber_not_joined', 'before', 'після «Join Community» чат не відкрився');
  throw new DesktopStop('viber_invite_not_opened', 'before', 'за 25 с після запрошення Viber не показав ні чат, ні відмову');
}

/** Відкриває потрібний чат: уже відкритий (шапка збіглась) → лише за запрошенням. Пошук у списку — тільки для пробної відправки в «My Notes». */
async function openChat(name, guard, onStep, url = '', { search = false } = {}) {
  const current = await readHeader(name, guard, 6_000).catch(() => null);
  if (current?.full) return current;
  if (!search) {
    // Шапка не прочиталась: розрізняємо «розмови немає» (тоді будь-яка розмова після запрошення — його) і «є, але не прочиталась» (лише сувора перевірка).
    let before = current?.observed || '';
    if (!before) {
      const g = await uia('geometry').catch(() => null);
      if (g?.ok && !g.conversationOpen) before = NO_CONVERSATION;
    }
    return openByInvite(name, url, guard, onStep, before);
  }
  if (name === 'My Notes') {
    // «My Notes» — кругла кнопка над списком чатів; пошук у Viber Desktop ненадійний (режим пошуку ховає розмову з дерева UIA).
    onStep?.('open', 'відкриваю My Notes');
    // У режимі пошуку (ліворуч «Recent searches») кнопки «My Notes» немає: спершу Escape (розмову не закриває).
    await act('leave-search', [], 'leave-search').catch(() => {});
    const notes = await act('open-notes', [], 'open-notes');
    if (notes.ok) {
      const header = await waitFor(() => readHeader(name, guard, 4_000).catch(() => null), (h) => h?.full, 8_000, 900, guard);
      if (header) return header;
    }
  }
  const query = searchQuery(name);
  if (query.length < 3) throw new DesktopStop('target_unconfirmed', 'before', 'назва чату надто коротка для пошуку', current?.observed || '');
  onStep?.('open', 'шукаю чат у списку Viber Desktop');
  const set = await act('search', ['-TextBase64', b64(query)], 'search');
  if (!set.ok) throw new DesktopStop('viber_unknown_window', 'before', `пошук у Viber: ${set.reason || 'поле пошуку недоступне'}`);
  try {
    await sleep(1200);
    let found = await waitFor(() => uia('geometry'), (g) => g.ok && g.searchValue === query && g.rows?.length > 0, 14_000, 900, guard);
    if (!found) {
      // Пробна відправка 2026-11-26 11:48: перший пошук «My Notes» не дав результатів (текст не ліг у поле), повтор одразу після — дав. Ще одна спроба з чистого поля.
      await act('search-clear', [], 'search-clear').catch(() => {});
      await sleep(800);
      await act('search', ['-TextBase64', b64(query)], 'search');
      await sleep(1500);
      found = await waitFor(() => uia('geometry'), (g) => g.ok && g.searchValue === query && g.rows?.length > 0, 14_000, 900, guard);
    }
    if (!found) { const g = await uia('geometry'); throw new DesktopStop('viber_not_joined', 'before', `чату «${name}» немає у списку Viber Desktop (пошук «${query}»; у полі «${g.searchValue ?? g.reason ?? '?'}», рядків ${g.rows?.length ?? 0})`); }
    const rects = found.rows.map((r) => `${r.x + 66},${r.y + 4},${Math.max(40, r.w - 66 - 62)},56`).join(';');
    const ocr = await ocrRects(rects, 3);
    if (!ocr.ok) throw new DesktopStop('viber_desktop_helper_error', 'env', `OCR списку: ${ocr.reason || ocr.detail || ''}`);
    const scored = ocr.results.map((entry, index) => ({ index, y: found.rows[index].y, ...bestOcrMatch(name, entry.texts, { lines: 1 }) })).sort((a, b) => b.score - a.score);
    const best = scored[0];
    const second = scored[1];
    if (!best?.matched) throw new DesktopStop('viber_not_joined', 'before', `серед результатів пошуку «${query}» немає чату з назвою «${name}» (найближчий: «${best?.observed || '—'}», схожість ${best?.score ?? 0})`, best?.observed || '');
    if (second && second.score >= 0.8 && best.score - second.score < 0.1) throw new DesktopStop('target_unconfirmed', 'before', `серед результатів пошуку «${query}» два схожих чати: «${best.observed}» і «${second.observed}»`, best.observed);
    onStep?.('open', 'відкриваю чат');
    const opened = await act('open-row', ['-Index', String(best.index), '-Y', String(best.y)], 'open-row');
    if (!opened.ok) throw new DesktopStop('viber_unknown_window', 'before', `відкриття чату: ${opened.reason || ''}`);
  } finally {
    await act('search-clear', [], 'search-clear').catch(() => {});
    // Поле пошуку у фокусі ховає розмову з дерева UIA (лишаються лише рядки списку): виходимо з режиму пошуку.
    await act('leave-search', [], 'leave-search').catch(() => {});
  }
  await sleep(1500);
  return verifyHeader(name, guard);
}

// ── Повідомлення в стрічці ────────────────────────────────────────────────────


/** Тексти повідомлень, видимих у стрічці (нижній край: спершу «до кінця»). */
async function feed({ bottom = true } = {}) {
  if (bottom) await act('scroll-bottom', [], 'scroll-bottom').catch(() => {});
  const out = await uia('messages');
  return out.ok ? out.messages || [] : [];
}


// Порівняння за повним текстом (скелет перших 120 символів), а не за першими словами: однакові початки («Work OS: пробна відправка…»,
// те саме оголошення вчора) давали хибне «не підтверджено» (3.22.2, 2026-11-26: фото пішло, а лічильник копій у видимій стрічці не зріс).
const fullKey = (text) => nameSkeleton(String(text || '').slice(0, 400)).slice(0, 120);
/** Стан стрічки щодо підпису: чи найновіше (найнижче) повідомлення — наше, і скільки повних збігів видно. */
function feedState(messages, caption) {
  const key = fullKey(caption);
  const last = messages.reduce((best, m) => (!best || m.y > best.y ? m : best), null);
  return { lastMatch: Boolean(last && fullKey(last.text) === key), count: messages.filter((m) => fullKey(m.text) === key).length };
}

/**
 * Підтвердження: у стрічці з'явилась нова копія нашого підпису — або вона найновіша (до відправки найновішим був інший текст), або копій
 * повних збігів стало більше, ніж до відправки. Друге — для активних чатів (перевізники, барахолки): хтось пише одразу після нас, наше вже не
 * найнижче, і без цього підтвердження чекало 111 с і давало хибне send_not_confirmed (2026-12-11, 3 з 74). Стрічка щоразу прокручується
 * донизу, тож старі копії з неї лише виходять, а не входять: зростання лічильника дає тільки нове повідомлення.
 */
async function confirmOwn(caption, before, timeoutMs) {
  if (fullKey(caption).length < 6) throw new DesktopStop('send_not_confirmed', 'after', 'підпис надто короткий, щоб знайти його в стрічці');
  const found = await waitFor(async () => feedState(await feed(), caption), (s) => s.count > before.count || (s.lastMatch && !before.lastMatch), timeoutMs, 2500);
  if (!found) throw new DesktopStop('send_not_confirmed', 'after', `найновіше повідомлення в чаті не стало нашим «${String(caption).slice(0, 30)}»`);
}

// ── Відправка ─────────────────────────────────────────────────────────────────

async function writeImage(media) {
  if (!media?.base64) throw new DesktopStop('image_missing', 'before');
  const dir = await mkdtemp(join(tmpdir(), 'workos-viber-'));
  const file = join(dir, `workos-autopost-${String(media.sha256 || 'image').slice(0, 12)}.jpg`);
  await writeFile(file, Buffer.from(media.base64, 'base64'));
  return { dir, file };
}

const VIBER_CHROME = /viber\s*out|chat\s*gpt?|new\s+update(\s+is\s+ready)?|is\s+ready|need\s+a\s+reminder\??|right-click\s+any\s+note.*$/giu;
/** Рядок OCR без кнопок і банерів Viber; лишається порожній, якщо в ньому немає жодного слова з 3+ літер. */
function stripViberChrome(line) {
  const rest = String(line || '').replace(VIBER_CHROME, ' ').replace(/\s+/g, ' ').trim();
  return /\p{L}{3,}/u.test(rest) ? rest : '';
}

/** Перегляд фото: назва отримувача видна на екрані (UIA її не віддає). Читається — звіряємо; не читається — покладаємось на перевірку шапки до вибору файла. */
async function verifyPreviewTarget(name) {
  const g = await uia('geometry');
  const w = g.window;
  if (!g.ok || !w) return;
  // Смуга лише над розмовою (від лівого краю стрічки), без лівої панелі: там Viber показує банер «New update is ready!», і 2026-12-10
  // OCR склеював його з рядком шапки («Ва моє is ready! … Viber Out ChatGP») — пробна відправка в «My Notes» падала target_unconfirmed.
  // 3.24.50: і без верхньої панелі кнопок («Viber Out», «ChatGPT»: OCR читав «chatcpT», чорний список її не ловив) та правої панелі
  // ChatGPT — лише зона шапки розмови (верх стрічки, її ширина). Немає меж стрічки — як раніше, верх вікна.
  const strip = g.stack && g.stack.w > 100
    ? { x: g.stack.x, y: g.stack.y, w: g.stack.w, h: 90 }
    : { x: w.clientX, y: w.clientY, w: Math.min(900, w.clientW), h: 110 };
  const out = await ocrRects(rectArg(strip), 3);
  // Кнопки самого Viber у смузі («Viber Out», «ChatGPT», «×» перегляду, банер «New update is ready!») — не назва отримувача. Перегляд фото
  // закриває шапку, і 2026-12-10 у смузі лишались лише вони («Viber Out 5) ChatGPT X»): це «не прочитано», а не «інша назва».
  const texts = (out.ok ? out.results?.[0]?.texts || [] : []).map((t) => {
    const lines = (t.lines || String(t.text || '').split('\n')).map(stripViberChrome).filter(Boolean);
    return { ...t, lines, text: lines.join('\n') };
  });
  const match = bestOcrMatch(name, texts, { lines: 1 });
  // Прочитано впевнено інше ім'я — це не наш чат: закриваємо перегляд без відправки. Нечитабельно — довіряємо шапці, перевіреній секунди тому.
  const words = wordCoverMatch(name, texts);
  // Смуга вгорі вікна в невеликому вікні (за екраном воно 1100 px) захоплює й кнопки Viber («Viber Out», «ChatGPT»): рядок OCR
  // «My Notes Viber Out 5 ChatGP» містить назву цілком, але повна схожість низька. Назва (від 4 літер скелета) всередині рядка — збіг.
  const target = nameSkeleton(name);
  const contained = target.length >= 4 && texts.some((t) => [t.text, ...(t.lines || [])].some((line) => nameSkeleton(String(line || '')).includes(target)));
  // 3.24.51: лише запис у журнал, без зупинки. 2026-12-10 перевірка тричі поспіль зупинила пробну відправку в «My Notes» хибно: у смузі
  // були банер оновлення, кнопки Viber, а в зоні шапки — сам перегляд фото (OCR «ІЕЕ ЕЕ: НЕТ КегА»); назви отримувача там немає.
  // Захист від відправки не туди лишається: шапка звіряється перед вибором файла (`verifyHeader`), залишені перегляди закриваються наперед.
  if (!contained && !match.matched && !words.matched && match.observed.length >= 4 && match.score < 0.5 && words.coverage < 0.3) {
    console.warn(`Viber Desktop: у перегляді фото OCR прочитав «${match.observed.slice(0, 60)}» (очікувався «${name}»); шапку перевірено перед вибором файла, відправляю.`);
  }
}

async function sendPhoto(name, caption, media, guard, step) {
  const image = await writeImage(media);
  try {
    // 3.24.110: фото — вставкою з буфера обміну, а не через «+» і вікно вибору файла. У Windows власника це вікно підміняє rustyfiles
    // (2026-12-14): воно стає поверх усього, забирає фокус і не має полів Win32, тож пробні відправки падали `send_ui_unavailable`.
    // Вставка відкриває той самий перегляд фото з підписом (перевірено в «My Notes»), буфер людини повертається.
    step('photo', 'вставляю фото');
    guard();
    const pasted = await actInConversation('paste-image', ['-TextBase64', b64(image.file)], 30_000);
    if (!pasted.ok) throw new DesktopStop('send_ui_unavailable', 'before', `вставка фото: ${pasted.reason || ''}`);
    const preview = await waitFor(() => uia('preview'), (p) => p.ok && p.previewOpen, 20_000, 700, guard);
    if (!preview) {
      await dialog('cancel', [], 10_000).catch(() => {});
      throw new DesktopStop('send_ui_unavailable', 'before', 'перегляд фото не відкрився');
    }
    step('caption', 'вписую підпис');
    const set = await actInConversation('preview-caption', ['-TextBase64', b64(caption)], 60_000);
    if (!set.ok) {
      await act('preview-close', [], 'preview-close').catch(() => {});
      throw new DesktopStop('send_ui_unavailable', 'before', 'підпис у перегляді не записався');
    }
    await verifyPreviewTarget(name);
    guard();
    step('send', 'надсилаю');
    return { sentAt: Date.now(), send: await act('preview-send', ['-ExpectBase64', b64(caption)], 'preview-send', 40_000) };
  } finally { await rm(image.dir, { recursive: true, force: true }).catch(() => {}); }
}

/** Дія, що чекає відкриту розмову: дерево UIA інколи на мить не віддає її після попередньої дії, тож ще дві спроби з паузою. */
async function actInConversation(command, extra, timeout) {
  let out = await act(command, extra, command, timeout);
  for (let i = 0; i < 2 && !out.ok && (out.reason === 'viber_desktop_no_conversation' || out.reason === 'viber_desktop_no_preview'); i += 1) {
    await sleep(1500);
    out = await act(command, extra, command, timeout);
  }
  return out;
}

async function sendText(caption) {
  const set = await actInConversation('set-text', ['-TextBase64', b64(caption)], 60_000);
  if (!set.ok) throw new DesktopStop('send_ui_unavailable', 'before', `поле повідомлення: ${set.reason || 'текст не записався'}`);
  return { sentAt: Date.now(), send: await act('send', ['-ExpectBase64', b64(caption)], 'send', 40_000) };
}

async function post(payload, guard, step, state) {
  const name = String(payload.expectedName || (payload.testTarget === 'my_notes' ? 'My Notes' : ''));
  const caption = String(payload.message || '');
  if (!name) throw new DesktopStop('target_unconfirmed', 'before', 'немає назви чату');
  step('env', 'перевіряю Viber Desktop');
  state.context = await prepare(step);
  guard();
  step('open', 'відкриваю чат');
  const opened = await openChat(name, guard, step, payload.testTarget ? '' : payload.url, { search: Boolean(payload.testTarget) });
  guard();
  if (payload.openOnly) return { ok: true, status: 'checked', reason: null, severity: 'before', observedTarget: name };
  // Остання перевірка шапки безпосередньо перед введенням (поки відкривали, чат міг змінитись).
  await verifyHeader(name, guard, opened);
  const before = feedState(await feed(), caption);
  guard();
  const textOnly = payload.textOnly === true || !payload.media;
  const result = textOnly ? await sendText(caption) : await sendPhoto(name, caption, payload.media, guard, step);
  state.sentAt = result.sentAt;
  state.sendPressed = true;
  if (!result.send.ok) {
    // Помічник не підтвердив очищення поля: повідомлення могло піти. Далі вирішує підтвердження за стрічкою.
    if (result.send.reason === 'composer_mismatch' || result.send.reason === 'caption_mismatch') { state.sendPressed = false; throw new DesktopStop('send_ui_unavailable', 'before', `поле змінилось: ${result.send.reason}`); }
  }
  step('confirm', 'чекаю повідомлення в стрічці');
  await confirmOwn(caption, before, textOnly ? CONFIRM_TEXT_MS : CONFIRM_PHOTO_MS);
  return { ok: true, status: 'sent', reason: null, severity: 'after', observedTarget: name, sentAt: Math.floor(result.sentAt / 1000) };
}

/** Режим перевірки: нічого не надсилає. Часу повідомлень UIA не віддає, а те саме оголошення могло вийти тут учора, тому «відправлено» —
 *  лише коли наш текст — найновіше повідомлення чату; інакше «не вдалося визначити» (а не «немає», щоб не було повторної відправки й дубля). */
async function verify(payload, guard, step, state) {
  const name = String(payload.expectedName || '');
  const caption = String(payload.message || '');
  step('env', 'перевіряю Viber Desktop');
  state.context = await prepare(step);
  step('open', 'відкриваю чат');
  const opened = await openChat(name, guard, step, payload.testTarget ? '' : payload.url, { search: Boolean(payload.testTarget) });
  if (fullKey(caption).length < 6) throw new DesktopStop('message_not_found', 'before', 'підпис порожній');
  step('confirm', 'шукаю повідомлення в чаті');
  guard();
  const now = feedState(await feed(), caption);
  if (now.lastMatch) return { ok: true, status: 'sent', reason: null, severity: 'after', observedTarget: name, timings: 'перевірено, повідомлення є в чаті' };
  throw new DesktopStop('verify_inconclusive', 'before', now.count ? 'такий текст є в стрічці, але не найновішим повідомленням: не видно, чи він сьогоднішній' : 'наш текст не найновіше повідомлення в чаті');
}

/**
 * @param {'status'|'post'|'verify'} action
 * @param {Record<string, unknown>} payload
 */
export async function runViberDesktop(action, payload = {}, { shouldAbort = () => false, onStep = () => {} } = {}) {
  if (action === 'status') {
    if (busy) return { ok: true, status: 'busy', reason: null, severity: 'env', detail: `надсилаю в «${busy}»` };
    if (Date.now() - focusStolenAt < FOCUS_PAUSE_MS) return { ok: false, status: 'blocked', reason: 'viber_desktop_focus_stolen', severity: 'env', detail: 'дії у Viber забирали активне вікно у людини' };
    // Вікно лишилось за межами екрана (runner упав посеред задачі): повертаємо його на місце, щоб людина бачила Viber, коли відкриє.
    if (!backTimer && existsSync(OFFSCREEN_FILE())) await uia('window', ['-Button', 'back']).catch(() => {});
    const fg = await uia('foreground').catch(() => null);
    if (fg?.ok && fg.exclusive) return { ok: false, status: 'blocked', reason: 'viber_desktop_user_fullscreen', severity: 'env', detail: `гра в повноекранному режимі: ${fg.app || 'гра'}` };
    let status = await uia('status');
    // Viber не запущено: запускаємо сам у фоні, людині нічого запускати не треба (status кличеться лише поки автопост активний чи відкрита картка).
    if (status.reason === 'viber_desktop_not_running' || status.reason === 'viber_desktop_window_missing') {
      try { status = await ensureViberWindow(status); }
      catch (error) { return { ok: false, status: 'blocked', reason: error instanceof DesktopStop ? error.reason : status.reason, severity: 'env', detail: error instanceof DesktopStop ? error.detail : '' }; }
    }
    if (!status.ok) return { ok: false, status: 'blocked', reason: 'viber_desktop_window_missing', severity: 'env', detail: status.detail || status.reason || '' };
    if (!(await ocrAvailable())) return { ok: false, status: 'blocked', reason: 'viber_ocr_unavailable', severity: 'env', detail: 'немає мови OCR для кирилиці' };
    if (status.popups?.length) return { ok: false, status: 'blocked', reason: 'viber_desktop_dialog', severity: 'env', detail: `діалог: ${status.popups[0].title || ''}` };
    return { ok: true, status: 'ready', reason: null, severity: 'env', detail: '' };
  }
  if (busy) return { ok: false, status: 'blocked', reason: 'helper_busy', severity: 'env', detail: `адаптер зайнятий: ${busy}` };
  busy = String(payload.expectedName || 'чат');
  const state = { context: null, sendPressed: false, sentAt: 0 };
  const startedAt = Date.now();
  const guard = () => { if (!state.sendPressed && shouldAbort()) throw new DesktopStop('cancelled', 'before'); };
  const step = (id, text) => onStep(id, text);
  let timer;
  try {
    const work = action === 'verify' ? verify(payload, guard, step, state) : post(payload, guard, step, state);
    work.catch(() => {});
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(state.sendPressed
          ? new DesktopStop('helper_timeout', 'after', `задача не вклалась у ${Math.round(POST_TIMEOUT_MS / 1000)} с`)
          : new DesktopStop('viber_task_timeout', 'before', `задача не вклалась у ${Math.round((action === 'verify' ? VERIFY_TIMEOUT_MS : POST_TIMEOUT_MS) / 1000)} с`));
      }, action === 'verify' ? VERIFY_TIMEOUT_MS : POST_TIMEOUT_MS);
    });
    const result = await Promise.race([work, limit]);
    return { ...result, timings: result.timings || `${Math.round((Date.now() - startedAt) / 1000)} с` };
  } catch (error) {
    if (error instanceof DesktopStop) {
      const spent = Math.round((Date.now() - startedAt) / 1000);
      return {
        ok: false,
        status: error.severity === 'env' ? 'blocked' : error.severity === 'after' ? 'failed' : 'skipped',
        reason: error.reason,
        severity: error.severity,
        detail: `${error.detail}${error.reason === 'cancelled' ? '' : ` | пройшло ${spent} с`}`.trim(),
        // Назва, прочитана OCR, ніколи не йде в observedTarget: сервер і кнопка «оновити назву» перейменували б чат на сміття розпізнавання
        // (2026-11-26: «Чехия Работа / Чехія Робота» стала «Чехия Работа / Робота»). Прочитане видно в detail; `noRename` каже runner не брати назву з detail.
        noRename: true,
        ...(state.sentAt ? { sentAt: Math.floor(state.sentAt / 1000) } : {}),
      };
    }
    return { ok: false, status: 'failed', reason: 'helper_error', severity: state.sendPressed ? 'after' : 'before', detail: String(error?.message || error).slice(0, 160) };
  } finally {
    clearTimeout(timer);
    await finish(state.context).catch(() => {});
    busy = null;
  }
}

/** Відбиток середовища для перевірки «що змінилось»: версія Viber Desktop, мова OCR, збірка Windows. Нічого не чіпає у вікні. */
export async function viberDesktopFingerprint() {
  if (busy) return null;
  const info = await uia('info');
  if (!info.ok) return null;
  const langs = await vision('langs', [], 20_000);
  return { os: info.windows || 'Windows', viber: info.version || 'невідомо', ocr: (langs.available || []).filter((tag) => /^(ru|uk)/i.test(tag)).join(',') || 'немає' };
}
