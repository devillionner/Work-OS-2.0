// Telegram Web A automation for Discovery sources (operator decision 2026-10-02): search public Telegram
// GROUPS (never channels) for WhatsApp invites through the operator's own logged-in web.telegram.org/a tab.
// Viber links are collected in the same pass (ROADMAP 1e, 2026-12-11): they are not checked by the runner,
// the operator sorts them by hand in Viber «Для приєднання».
// Read-only: never joins a Telegram group, never sends a message. Groups that need a join request are skipped.
import { enterBackgroundMode } from './cdp-background.mjs';
import { createCdpClient, isLocalCdpWebSocketUrl, normalizeLocalCdpBaseUrl } from './whatsapp-web-cdp.mjs';

const TELEGRAM_WEB_PREFIX = 'https://web.telegram.org/a';
// Telegram Web hides the chat list below ~925px; a wide viewport keeps the list and the chat clickable.
// The override belongs to this CDP session and disappears as soon as the session closes.
const WIDE_VIEWPORT = { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false };
const RESULT_WAIT_MS = 9_000;
// Порожнє поле пошуку показує «Recent» — нещодавні чати тими самими рядками `.search-result`, але без @імені. Одразу після
// переходу за посиланням ця панель лишається, поки не прийде відповідь на запит, і runner читав її як результат («0 groups of
// 10 rows, 10 without username», 2026-12-12). Поки видно «Recent», рядків пошуку немає.
const SEARCH_ROWS_JS = `(()=>{const ls=document.querySelector('.LeftSearch');if(!ls)return [];
  const recent=[...ls.querySelectorAll('h3, .section-heading, [class*="heading"]')].some(h=>/^(recent|нещодавні|недавние)$/iu.test((h.innerText||'').trim()));
  return recent?[]:[...ls.querySelectorAll('.ListItem.search-result')];})()`;
const MAX_TRUNCATED_RESULT_OPENS = 3;
const MAX_IN_CHAT_RESULTS = 30;
// Operator decision 2026-10-06: scan several Telegram Web tabs of the SAME account at once. Telegram Web A
// is built for multitab (it counts tabs in localStorage `tt-multitab_*`), so extra tabs are legitimate — but
// the flood limit belongs to the ACCOUNT, not to the tab. Every request-shaped action therefore books a slot
// in one pacer shared by all tabs, so four tabs raise throughput ~2.5x instead of quadrupling the request
// rate Telegram sees.
// Одна вкладка. Telegram Web A ділить стан між вкладками (sharedState worker): 2026-12-12 runner відкрив ще три вкладки
// для паралельного перегляду — нові вкладки не знаходили групи, а Telegram показав «Many logins. So conflict» і стер вхід
// у браузері runner. Кілька вкладок одного акаунта не використовуються.
export const TELEGRAM_PARALLEL_TABS = 1;
export const TELEGRAM_MIN_ACTION_GAP_MS = 2_500;

const groupStatusPattern = /(?:\bmembers?\b|учасник|участник|member)/iu;
const channelStatusPattern = /(?:subscribers?|підписник|подписчик)/iu;
const joinRequestPattern = /(?:request to join|apply to join|join request|подати (?:запит|заявку)|запит на (?:вступ|приєднання)|подать заявку|заявк[ау] на вступление|запрос на вступление)/iu;
const floodPattern = /(?:too many (?:requests|attempts)|flood|please wait|try again later|забагато (?:запитів|спроб)|слишком много (?:запросов|попыток)|повторіть (?:спробу )?пізніше|повторите (?:попытку )?позже)/iu;
const inviteCodePattern = /(?:https?:\/\/)?chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9_-]{18,32})(?![A-Za-z0-9_…-]|\.\.\.)/giu;

export function classifyTelegramSearchStatus(status) {
  const text = String(status || '');
  if (channelStatusPattern.test(text)) return 'channel';
  if (groupStatusPattern.test(text)) return 'group';
  return 'other';
}

export function parseTelegramMemberCount(status) {
  const text = String(status || '');
  // "1.2K members" / "1,2 тис. учасників": decimal with a thousands suffix.
  const short = text.match(/(\d+(?:[.,]\d+)?)\s*(?:k\b|к\b|тис|тыс)/iu);
  if (short) return Math.round(Number(short[1].replace(',', '.')) * 1000);
  // "21,565 members" / "21 565 учасників": separators are thousands separators.
  const full = text.match(/\d[\d\s,. ]*/u);
  if (!full) return null;
  const value = Number(full[0].replace(/[\s,. ]/gu, ''));
  return Number.isFinite(value) ? value : null;
}

// Only complete invite codes: a search snippet cut with "…" must be opened to read the full link.
export function completeWhatsappInvites(text) {
  const invites = new Set();
  for (const match of String(text || '').matchAll(inviteCodePattern)) invites.add(`https://chat.whatsapp.com/${match[1]}`);
  return [...invites];
}

// Viber: invite.viber.com/?g2=…, chats.viber.com/<name>, vb.me/<code> and the app scheme viber://…invite?g2=….
// The scheme becomes the same https invite (Work OS keeps one link form per chat). A link cut with "…" is
// incomplete and is skipped, exactly as for WhatsApp; a literal "+" in the code is kept as %2B (in a query
// string it would read as a space).
const viberInvitePattern = /(?:https?:\/\/)?invite\.viber\.com\/?\?(?:[^\s"'<>]*?&)?(g2?)=([A-Za-z0-9%+/=_-]{8,})(?![A-Za-z0-9%+/=_…-]|\.\.\.)/giu;
const viberSchemePattern = /viber:\/\/[a-z_]*invite[a-z_]*\/?\?(?:[^\s"'<>]*?&)?(g2?)=([A-Za-z0-9%+/=_-]{8,})(?![A-Za-z0-9%+/=_…-]|\.\.\.)/giu;
const viberNamePattern = /(?:https?:\/\/)?(chats\.viber\.com|vb\.me)\/([A-Za-z0-9._-]{2,64})(?![A-Za-z0-9._/…-]|\.\.\.)/giu;
export const VIBER_TEXT_PATTERN = /(?:invite\.viber\.com|chats\.viber\.com|vb\.me\/|viber:\/\/)/iu;

export function completeViberInvites(text) {
  const invites = new Set();
  const value = String(text || '');
  for (const pattern of [viberInvitePattern, viberSchemePattern]) {
    for (const match of value.matchAll(pattern)) invites.add(`https://invite.viber.com/?${match[1].toLowerCase()}=${match[2].replace(/\+/gu, '%2B')}`);
  }
  for (const match of value.matchAll(viberNamePattern)) {
    // "vb.me/abc..." is a cut link; a single trailing dot is the end of the sentence.
    if (match[2].endsWith('..')) continue;
    invites.add(`https://${match[1].toLowerCase()}/${match[2].replace(/\.$/u, '')}`);
  }
  return [...invites];
}

// A snippet that also shows a cut Viber link ("vb.me/abc…") must not let that fragment become a second,
// broken candidate on the Work OS side: only the complete link travels.
function withoutCutViberLinks(text) {
  return String(text || '').replace(/(?:https?:\/\/)?(?:invite\.viber\.com|chats\.viber\.com|vb\.me)\/\S*(?:…|\.\.\.)/giu, '');
}

export function isTelegramFloodText(text) {
  return floodPattern.test(String(text || ''));
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

// Thrown from any wait inside a Telegram step once the operator stopped the run, so a long group scan
// ends within a fraction of a second instead of finishing the group (live report 2026-10-04).
export class TelegramStopped extends Error {
  constructor() { super('telegram_stopped'); this.name = 'TelegramStopped'; }
}
// Human-like pause between Telegram actions so the account is not rate limited. 2–4 с (було 4–8 с, 2026-12-12: на групу
// припадало 4–5 пауз, тобто 25–30 с чистого очікування); частоту запитів і далі тримає спільний обмежувач (TELEGRAM_MIN_ACTION_GAP_MS).
export function telegramActionPauseMs(random = Math.random) { return 2_000 + Math.floor(random() * 2_000); }

// Account-wide pacer shared by every parallel tab: a caller books the next free moment and is told how long
// to wait for it. Pure arithmetic, so it needs no lock and a test can drive it without real timers.
export function createTelegramPacer(minGapMs = TELEGRAM_MIN_ACTION_GAP_MS, now = Date.now) {
  let nextFreeAt = 0;
  return () => {
    const current = now();
    const slot = Math.max(current, nextFreeAt);
    nextFreeAt = slot + Math.max(0, Number(minGapMs) || 0);
    return slot - current;
  };
}

async function listTelegramPages(base) {
  let pages;
  try {
    const response = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(4_000) });
    pages = await response.json();
  } catch { return null; }
  return (Array.isArray(pages) ? pages : []).filter(item => item?.type === 'page'
    && String(item.url || '').startsWith(TELEGRAM_WEB_PREFIX)
    && item.webSocketDebuggerUrl && isLocalCdpWebSocketUrl(item.webSocketDebuggerUrl));
}

async function attachTelegramSession(page, { pauseMs, shouldStop, reserveSlot, label }) {
  const client = await createCdpClient(page.webSocketDebuggerUrl);
  // Page.bringToFront не викликається ніде: вкладка у фоні вважає, що вона у фокусі (емуляція), і німа; без емуляції — збій середовища.
  const focusEmulated = true;
  try {
    await enterBackgroundMode(client);
    await client.send('Emulation.setDeviceMetricsOverride', WIDE_VIEWPORT);
    const session = new TelegramWebSession(client, pauseMs, shouldStop, { reserveSlot, focusEmulated, label });
    await sleep(800);
    const ready = await session.evaluate(`Boolean(document.getElementById('telegram-search-input'))`);
    if (!ready) { client.close(); return { kind: 'blocked', reason: 'telegram_not_authenticated' }; }
    return { kind: 'result', session };
  } catch (error) {
    client.close();
    return { kind: 'blocked', reason: 'telegram_tab_unavailable', detail: error instanceof Error ? error.message : String(error) };
  }
}

// Leases up to `maxTabs` logged-in web.telegram.org/a tabs, all sharing one account-wide pacer. Fewer ready
// tabs than asked for is not a failure: the step simply runs with what the operator has open.
export async function openTelegramWebSessions({
  cdpBaseUrl,
  maxTabs = TELEGRAM_PARALLEL_TABS,
  pauseMs = telegramActionPauseMs,
  shouldStop = () => false,
  minActionGapMs = TELEGRAM_MIN_ACTION_GAP_MS,
} = {}) {
  const base = cdpBaseUrl ? normalizeLocalCdpBaseUrl(cdpBaseUrl) : null;
  if (!base) return { kind: 'blocked', reason: 'cdp_not_configured' };
  const pages = await listTelegramPages(base);
  if (!pages) return { kind: 'blocked', reason: 'cdp_unavailable' };
  if (!pages.length) return { kind: 'blocked', reason: 'telegram_tab_missing' };
  const reserveSlot = createTelegramPacer(minActionGapMs);
  const wanted = pages.slice(0, Math.max(1, Number(maxTabs) || 1));
  // Attaching in parallel, not one tab after another: each attach costs a settle delay plus a few CDP
  // round trips, and paying that four times in a row made every step ~2.5 s slower — including the many
  // steps whose search finds no new group to scan at all (measured on the operator's machine 2026-10-06).
  const attached = await Promise.all(wanted.map((page, index) =>
    attachTelegramSession(page, { pauseMs, shouldStop, reserveSlot, label: `tab${index + 1}` })));
  const sessions = attached.filter(item => item.kind === 'result').map(item => item.session);
  if (!sessions.length) return { kind: 'blocked', reason: attached.find(item => item.reason)?.reason || 'telegram_tab_unavailable' };
  // Without focus emulation a tab only works in the foreground, and several of them would fight over it:
  // fall back to exactly one tab, which is how the runner behaved before parallel scanning.
  if (!sessions[0].focusEmulated) {
    for (const extra of sessions.slice(1)) extra.close();
    sessions.length = 1;
  }
  return { kind: 'result', sessions, requestedTabs: wanted.length, openTabs: pages.length };
}

// One tab, for callers that do not parallelise.
export async function openTelegramWebSession(options = {}) {
  const opened = await openTelegramWebSessions({ ...options, maxTabs: 1 });
  if (opened.kind !== 'result') return opened;
  return { kind: 'result', session: opened.sessions[0] };
}

export class TelegramWebSession {
  constructor(client, pauseMs, shouldStop = () => false, { reserveSlot = () => 0, focusEmulated = true, label = 'tab1' } = {}) {
    this.client = client;
    this.pauseMs = pauseMs;
    this.shouldStop = shouldStop;
    // Booking in the account-wide pacer: every tab of the same account shares one of these.
    this.reserveSlot = reserveSlot;
    this.focusEmulated = focusEmulated;
    this.label = label;
  }

  checkStop() { if (this.shouldStop()) throw new TelegramStopped(); }

  // Every wait in a step goes through here and re-checks the stop flag four times a second.
  async wait(ms) {
    const end = Date.now() + Math.max(0, ms);
    this.checkStop();
    while (Date.now() < end) {
      await sleep(Math.min(250, end - Date.now()));
      this.checkStop();
    }
  }

  close() { try { this.client.close(); } catch {} }

  async evaluate(expression) {
    const response = await this.client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (response?.exceptionDetails) throw new Error('telegram_page_script_failed');
    return response?.result?.value;
  }

  async pause() { await this.wait(Math.max(0, Number(this.pauseMs()) || 0)); }

  // Books this tab's slot in the account-wide pacer and waits for it, stop-aware like every other wait.
  // Called immediately before each action Telegram sees as a request.
  async paced() { await this.wait(Math.max(0, Number(this.reserveSlot()) || 0)); }

  async key(key, code, keyCode, modifiers = 0) {
    for (const type of ['keyDown', 'keyUp']) {
      await this.client.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: keyCode, modifiers });
    }
  }

  // Real mouse events: Telegram Web ignores synthetic element.click() on list items.
  async click(selectorExpression) {
    const box = await this.evaluate(`(()=>{const el=${selectorExpression};if(!el)return null;
      el.scrollIntoView({block:'center'});const r=el.getBoundingClientRect();
      if(r.width<=0||r.height<=0||r.x<0||r.y<0)return null;return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    if (!box) return false;
    await this.client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
    for (const type of ['mousePressed', 'mouseReleased']) {
      await this.client.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
    }
    return true;
  }

  // Вікно помилки Telegram («Something went wrong — This channel is private», після спроби відкрити приватну групу) лягає поверх
  // усього й не дає ввести пошук: 14.12 о 05:30 партія двічі стала на «telegram_search_unavailable». Закривається лише кнопкою
  // OK і лише вікно з заголовком помилки, де немає тексту про FloodWait (той має побачити floodVisible).
  async dismissErrorDialogs() {
    let closed = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      const clicked = await this.click(`[...document.querySelectorAll('.modal-dialog')].filter(d=>{const t=(d.innerText||'').trim();
        return /^(Something went wrong|Щось пішло не так|Что-то пошло не так)/iu.test(t)&&!/(wait|зачекайте|подождите|too many|забагато|слишком много)/iu.test(t);})
        .map(d=>[...d.querySelectorAll('button')].find(b=>/^\\s*(OK|ОК)\\s*$/iu.test(b.innerText||'')))
        .find(Boolean)`);
      if (!clicked) break;
      closed += 1;
      await this.wait(500);
    }
    return closed;
  }

  async floodVisible() {
    const text = await this.evaluate(`[...document.querySelectorAll('.Notification, .Notification-container, [class*="Notification"], .modal-dialog')]
      .map(el=>el.innerText||'').join('\\n').slice(0,2000)`);
    return isTelegramFloodText(text);
  }

  async typeGlobalSearch(query, { expand = true } = {}) {
    // Only the degraded single-tab fallback needs the foreground; an emulated-focus tab searches in place.
    // Opening a forum group replaces the global search with its topic list; close that panel first.
    if (await this.dismissErrorDialogs()) console.log('Telegram: error dialog closed with OK before searching.');
    for (let attempt = 0; attempt < 3; attempt++) {
      const hidden = await this.evaluate(`Boolean(document.getElementById('telegram-search-input')?.closest('.SearchInput--hidden'))`);
      if (!hidden) break;
      await this.click(`[...document.querySelectorAll('#LeftColumn .left-header button')]
        .find(b=>/close|закрити|закрыть/iu.test(b.getAttribute('aria-label')||b.title||''))`);
      await this.wait(700);
    }
    const focused = await this.evaluate(`(()=>{const input=document.getElementById('telegram-search-input');
      if(!input||input.closest('.SearchInput--hidden'))return false;input.focus();input.select();return document.activeElement===input;})()`);
    if (!focused) return { flood: false, unavailable: true };
    await this.paced();
    // Перше введення перемикає ліву колонку зі списку чатів у режим пошуку, і за ~0,5 с Telegram скидає поле (2026-12-12:
    // після скану групи поле порожнє, панель «Recent», «0 groups of 0 rows»). Поле перевіряється через секунду; скинуте —
    // запит вводиться ще раз (до трьох спроб).
    const typedValue = `(document.getElementById('telegram-search-input')?.value||'')`;
    let typed = false;
    for (let attempt = 0; attempt < 3 && !typed; attempt++) {
      if (attempt) {
        const refocused = await this.evaluate(`(()=>{const input=document.getElementById('telegram-search-input');
          if(!input||input.closest('.SearchInput--hidden'))return false;input.focus();input.select();return document.activeElement===input;})()`);
        if (!refocused) return { flood: false, unavailable: true };
      }
      await this.client.send('Input.insertText', { text: String(query) });
      await this.wait(1_000);
      typed = await this.evaluate(typedValue) === String(query);
    }
    if (!typed) return { flood: false, unavailable: true };
    const result = await this.waitForSearchResults();
    if (result.flood) return result;
    // Пошук «@ім'я» шукає одну групу: «Show More» і друге очікування для нього зайві (≈ 3 с на групу).
    if (!expand) return { ...result, expanded: false };
    // Maximum coverage (operator decision 2026-10-05): the quick combined panel truncates each
    // category to a handful of rows behind a "Show More"/"Показати більше" link. Best-effort: a
    // missing/renamed link just means click() no-ops and we keep whatever the quick panel already
    // has, never a hard failure.
    await this.paced();
    const expanded = await this.click(`[...document.querySelectorAll('.LeftSearch [role="button"], .LeftSearch .ListItem-button, .LeftSearch span, .LeftSearch a')]
      .find(el=>/^(show more|показати (більше|ще)|показать (больше|ещё))$/iu.test((el.innerText||'').trim()))`);
    if (expanded) { const after = await this.waitForSearchResults(); return { ...after, expanded: true }; }
    return { ...result, expanded: false };
  }

  async waitForSearchResults() {
    const startedAt = Date.now();
    let previous = -1;
    let stableSince = Date.now();
    while (Date.now() - startedAt < RESULT_WAIT_MS) {
      await this.wait(500);
      if (await this.floodVisible()) return { flood: true };
      const count = await this.evaluate(`${SEARCH_ROWS_JS}.length`);
      if (count !== previous) { previous = count; stableSince = Date.now(); }
      // Порожній список чекає довше (5 с): глобальні результати приходять із сервера (вручну — за 1,6 с). Не всі 9 с: порожніх
      // пошуків більшість, і на повному плані це додало б години (3.24.85).
      else if (Date.now() - stableSince >= 1_500 && Date.now() - startedAt >= (count > 0 ? 2_500 : 5_000)) break;
    }
    return { flood: false };
  }

  readSearchResults() {
    return this.evaluate(`${SEARCH_ROWS_JS}.map((item,index)=>({
      index,
      title:(item.querySelector('.fullName')?.innerText||'').trim().slice(0,180),
      username:(item.querySelector('.handle')?.innerText||'').trim().replace(/^@/,''),
      status:(item.querySelector('.group-status, .status')?.innerText||'').trim().slice(0,80),
      peerId:item.querySelector('[data-peer-id]')?.getAttribute('data-peer-id')||'',
    }))`);
  }

  async openSearchResult(username) {
    const results = await this.readSearchResults();
    const wanted = String(username).toLowerCase();
    const match = (results || []).find(item => item.username.toLowerCase() === wanted);
    if (!match) return null;
    await this.paced();
    const clicked = await this.click(`document.querySelectorAll('.LeftSearch .ListItem.search-result')[${match.index}]`);
    if (!clicked) return null;
    await this.wait(2_500);
    return match;
  }

  // Групу, в якій акаунт уже є, глобальний пошук показує в «Chats and Contacts» без @імені (живий розбір 2026-12-12),
  // тож openSearchResult її не знаходить. Відкриваємо глибоким посиланням, як автопост: повне перезавантаження вкладки
  // (лише читання, без вступу; емуляція фокуса й розміру вікна лишаються на цьому CDP-сеансі).
  async openByUsername(username) {
    const opened = await this.openByHash(`?tgaddr=${encodeURIComponent(`tg://resolve?domain=${username}`)}`, username);
    // Номер чату з адреси — щоб наступного разу відкрити групу без посилання (див. openByPeer).
    if (opened?.peerId) rememberTelegramPeer(username, opened.peerId, opened.title);
    return opened;
  }

  // Групу, в якій акаунт уже є, Telegram Web відкриває за її номером (`#-100…`) з власного списку чатів — без resolveUsername,
  // тобто без денного ліміту посилань (живий розбір 14.12: «Харків Немишлянський» відкрилась одразу, коли посилання вже не працювали).
  async openByPeer(peerId, username = '') {
    const opened = await this.openByHash(String(peerId), username);
    return opened && opened.peerId === String(peerId) ? opened : null;
  }

  async openByHash(hash, username) {
    await this.paced();
    await this.client.send('Page.navigate', { url: 'about:blank' });
    await this.wait(300);
    await this.client.send('Page.navigate', { url: `https://web.telegram.org/a/#${hash}` });
    const startedAt = Date.now();
    while (Date.now() - startedAt < 25_000) {
      await this.wait(700);
      let state = null;
      try {
        state = await this.evaluate(`(()=>{const h=document.querySelector('#MiddleColumn .MiddleHeader');
          return {url:location.href,ready:Boolean(document.getElementById('telegram-search-input')),
            title:(h?.querySelector('.fullName, h3')?.innerText||'').trim().slice(0,180),
            status:(h?.querySelector('.status, .group-status')?.innerText||'').trim().slice(0,80)};})()`);
      } catch { continue; }
      if (!state || /tgaddr/.test(state.url)) continue;
      const peerId = (/#(-?[1-9]\d*)/.exec(state.url) || [])[1] || '';
      // Шапка з'являється раніше за її кнопки (пошук у чаті): коротка пауза, як після кліку в результатах пошуку.
      if (state.title && state.status) {
        // Кнопка пошуку в чаті з'являється пізніше за шапку, іноді й за 2,5 с (тоді скан давав search_unavailable).
        for (let waited = 0; waited < 8_000; waited += 500) {
          await this.wait(500);
          const ready = await this.evaluate(`[...document.querySelectorAll('#MiddleColumn .MiddleHeader button')]
            .some(b=>/search|пошук|поиск/iu.test(b.getAttribute('aria-label')||b.title||''))`).catch(() => false);
          if (ready && waited >= 1_000) break;
        }
        return { username, title: state.title, status: state.status, peerId };
      }
      // Посилання оброблено, а чат не відкрився (адреса без номера чату): такого username немає.
      if (state.ready && !peerId && Date.now() - startedAt > 10_000) return null;
    }
    return null;
  }

  // Список чатів акаунта (основний і «Архів»): номер і назва кожної групи. Прокрутка без кліків по чатах — лише читання.
  async readChatListPeers() {
    const peers = new Map();
    const collect = async () => {
      let lastHeight = -1;
      for (let index = 0; index < 400; index++) {
        this.checkStop();
        const page = await this.evaluate(`(()=>{const list=[...document.querySelectorAll('#LeftColumn .chat-list')].find(l=>l.offsetParent);
          if(!list)return null;
          const rows=[...list.querySelectorAll('.ListItem.Chat')].map(row=>[row.querySelector('[data-peer-id]')?.getAttribute('data-peer-id')||'',
            (row.querySelector('.fullName')?.innerText||'').trim().slice(0,180)]);
          const before=list.scrollTop;list.scrollTop+=list.clientHeight*0.9;
          return {rows,end:list.scrollTop===before,height:list.scrollHeight};})()`);
        if (!page) return;
        for (const [peerId, title] of page.rows) if (/^-\d+$/.test(peerId) && title) peers.set(peerId, title);
        if (page.end) {
          if (page.height === lastHeight) return;
          lastHeight = page.height;
          await this.wait(1_200);
        } else await this.wait(250);
      }
    };
    await this.client.send('Page.navigate', { url: 'https://web.telegram.org/a/' });
    await this.wait(6_000);
    await collect();
    const archive = await this.click(`document.querySelector('#LeftColumn .chat-item-archive')`);
    if (archive) { await this.wait(1_500); await collect(); }
    await this.client.send('Page.navigate', { url: 'https://web.telegram.org/a/' });
    await this.wait(3_000);
    return [...peers.entries()];
  }

  readOpenChat() {
    return this.evaluate(`(()=>{
      const middle=document.querySelector('#MiddleColumn');
      const header=middle?.querySelector('.MiddleHeader');
      const visible=el=>{const r=el.getBoundingClientRect();return r.width>0&&r.height>0;};
      const buttons=[...(middle?.querySelectorAll('button')||[])].filter(visible).map(b=>(b.innerText||'').trim()).filter(Boolean);
      return {
        title:(header?.querySelector('.fullName, h3')?.innerText||'').trim().slice(0,180),
        status:(header?.querySelector('.status, .group-status')?.innerText||'').trim().slice(0,80),
        footer:buttons.slice(-3).join(' | ').slice(0,200),
        composer:Boolean(middle?.querySelector('#editable-message-text, .Composer')),
      };
    })()`);
  }

  focusInChatSearchInput() {
    return this.evaluate(`(()=>{const input=[...document.querySelectorAll('#MiddleColumn input')]
      .find(el=>{const r=el.getBoundingClientRect();return r.width>0&&r.height>0;});
      if(!input)return false;input.focus();input.select();return document.activeElement===input;})()`);
  }

  async searchInOpenChat(text) {
    // Each group is opened fresh from the chat list, so its in-chat search starts closed. (The header keeps
    // a transparent search input, so "is an input visible" cannot tell whether search is open.)
    // Пошук, уже відкритий попереднім запитом (Escape його не закриває), не відкривається вдруге: друге натискання кнопки
    // відкриває вибір «From:», і пошук Viber після WhatsApp не виконувався в жодній групі (виявлено 14.12, 3.24.118).
    const active = await this.evaluate(`Boolean(document.querySelector('#MiddleColumn .MiddleHeader.search-active'))`);
    const opened = active || await this.click(`[...document.querySelectorAll('#MiddleColumn .MiddleHeader button')]
      .find(b=>/search|пошук|поиск/iu.test(b.getAttribute('aria-label')||b.title||''))`);
    if (!opened) return { opened: false };
    // Поле з'являється за 0,3–0,8 с, а після переходу за посиланням і пізніше; фіксовані 800 мс давали search_unavailable
    // на третині сканів (2026-12-12, 14 з 39). Чекаємо до 4 с.
    let focused = false;
    for (let waited = 0; waited < 4_000 && !focused; waited += 250) {
      await this.wait(250);
      focused = await this.focusInChatSearchInput();
    }
    if (!focused) return { opened: false };
    // Лише власний текст поля (фільтр «від:» — чіп у полі), без списку результатів: він теж усередині .SearchInput, і повідомлення
    // з «від:» у тексті вимикало пошук (14.12: «БАЗАР ПІДГОРОДНЕ ОТГ» — telegram_search_filtered на другому пошуку, Viber не шукався).
    const filtered = await this.evaluate(`/(?:^|\\s)(?:from|від|от):/iu.test([...document.querySelectorAll('#MiddleColumn .SearchInput')]
      .map(el=>{let text=el.innerText||'';for(const r of el.querySelectorAll('.MiddleSearchResult, [class*="results"], [class*="Results"]'))text=text.replace(r.innerText||'','');return text.slice(0,200);}).join(' '))`);
    if (filtered) return { opened: false, reason: 'telegram_search_filtered' };
    await this.paced();
    await this.client.send('Input.insertText', { text });
    await this.key('Enter', 'Enter', 13);
    const startedAt = Date.now();
    let previous = -1;
    let stableSince = Date.now();
    while (Date.now() - startedAt < RESULT_WAIT_MS) {
      await this.wait(500);
      if (await this.floodVisible()) return { opened: true, flood: true };
      const count = await this.evaluate(`document.querySelectorAll('.MiddleSearchResult').length`);
      if (count !== previous) { previous = count; stableSince = Date.now(); }
      else if (Date.now() - stableSince >= 1_500 && Date.now() - startedAt >= 3_000) break;
    }
    return { opened: true, flood: false };
  }

  readInChatResults() {
    return this.evaluate(`[...document.querySelectorAll('.MiddleSearchResult')].slice(0,${MAX_IN_CHAT_RESULTS})
      .map((item,index)=>({index,text:(item.innerText||'').replace(/\\s+/g,' ').trim().slice(0,600)}))`);
  }

  readVisibleInviteMessages() {
    return this.evaluate(`[...document.querySelectorAll('#MiddleColumn .Message')].map(message=>{
      const invite=/chat\\.whatsapp\\.com\\/|invite\\.viber\\.com|chats\\.viber\\.com|vb\\.me\\/|viber:\\/\\//i;
      const links=[...message.querySelectorAll('a')].map(a=>a.href||'').filter(href=>invite.test(href));
      const text=(message.querySelector('.text-content')?.innerText||message.innerText||'').replace(/\\s+/g,' ').trim();
      return links.length||invite.test(text)?{text:text.slice(0,900),links}:null;
    }).filter(Boolean).slice(0,40)`);
  }

  async closeInChatSearch() {
    await this.key('Escape', 'Escape', 27);
    await this.wait(300);
  }
}

// Global Telegram search for one plan query; returns public groups only (channels are not sources).
export async function searchTelegramPublicGroups(session, query, { limit = 6 } = {}) {
  const typed = await session.typeGlobalSearch(query);
  if (typed.flood) return { kind: 'blocked', reason: 'telegram_flood_wait' };
  if (typed.unavailable) return { kind: 'blocked', reason: 'telegram_search_unavailable' };
  const results = await session.readSearchResults();
  const groups = [];
  const seen = new Set();
  // Why a query found nothing is not visible from the group count alone: Telegram may have returned no rows
  // at all, or only channels, or only chats without a public username. 95% of the searches in the operator's
  // 2026-10-06 log returned zero groups, and these counters are what tells those three cases apart.
  const rejected = { rows: 0, channels: 0, nameless: 0, other: 0 };
  for (const item of Array.isArray(results) ? results : []) {
    rejected.rows += 1;
    const kind = classifyTelegramSearchStatus(item.status);
    if (!item.username) { rejected.nameless += 1; continue; }
    if (kind !== 'group') { rejected[kind === 'channel' ? 'channels' : 'other'] += 1; continue; }
    const key = item.username.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    groups.push({ username: item.username, title: item.title, memberCount: parseTelegramMemberCount(item.status) });
    if (groups.length >= limit) break;
  }
  return { kind: 'result', groups, expanded: Boolean(typed.expanded), rejected };
}

const RESOLVE_FAIL_LIMIT = 5;
const RESOLVE_COOLDOWN_MS = 60 * 60_000;
let resolveCooldownUntil = 0;
let resolveFailStreak = 0;
// Тим самим посиланням (resolveUsername) автопост Telegram відкриває чати власника, а ліміт у Telegram один на акаунт: автопошук
// вичерпав його за ніч сотнями вступлених груп, і автопост теж не відкрив би чатів. Автопошуку — не більше 150 посилань на добу (Київ);
// далі крок чекає півночі (`telegram_resolve_budget`), решта ліміту лишається автопосту.
const RESOLVE_DAILY_BUDGET = 150;
const resolveBudget = { day: '', used: 0 };
const kyivDayNow = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Kyiv' });
export function telegramResolveBudgetSnapshot() { return { ...resolveBudget }; }
export function restoreTelegramResolveBudget(saved) {
  if (saved && typeof saved.day === 'string' && Number.isFinite(saved.used)) { resolveBudget.day = saved.day; resolveBudget.used = saved.used; }
}

// Номери груп акаунта: за @іменем (записується після кожного відкриття посиланням) і за назвою (зі списку чатів).
const peerDirectory = { byUsername: new Map(), byTitle: new Map(), titles: new Map(), titlesAt: 0 };
export function normalizeTelegramTitle(title) {
  return String(title || '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
export function rememberTelegramPeer(username, peerId, title = '') {
  if (!username || !/^-\d+$/.test(String(peerId))) return;
  peerDirectory.byUsername.set(String(username).toLowerCase(), String(peerId));
  if (title) peerDirectory.byTitle.set(normalizeTelegramTitle(title), String(peerId));
}
export function setTelegramChatListPeers(entries, at = Date.now()) {
  const counts = new Map();
  for (const [, title] of entries) { const key = normalizeTelegramTitle(title); counts.set(key, (counts.get(key) || 0) + 1); }
  // Дві групи з однаковою назвою — жодну не відкриваємо за назвою (можна потрапити не туди).
  for (const [peerId, title] of entries) {
    const key = normalizeTelegramTitle(title);
    peerDirectory.titles.set(String(peerId), String(title));
    if (key && counts.get(key) === 1) peerDirectory.byTitle.set(key, String(peerId));
  }
  peerDirectory.titlesAt = at;
}
export function telegramPeerDirectorySnapshot() {
  return { byUsername: [...peerDirectory.byUsername], byTitle: [...peerDirectory.byTitle], titles: [...peerDirectory.titles], titlesAt: peerDirectory.titlesAt };
}
export function restoreTelegramPeerDirectory(saved) {
  if (!saved) return;
  for (const [key, value] of Array.isArray(saved.byUsername) ? saved.byUsername : []) peerDirectory.byUsername.set(String(key), String(value));
  for (const [key, value] of Array.isArray(saved.byTitle) ? saved.byTitle : []) peerDirectory.byTitle.set(String(key), String(value));
  for (const [key, value] of Array.isArray(saved.titles) ? saved.titles : []) peerDirectory.titles.set(String(key), String(value));
  peerDirectory.titlesAt = Number(saved.titlesAt) || 0;
}
export function telegramChatListAge(now = Date.now()) { return now - peerDirectory.titlesAt; }
/** Усі групи зі списку чатів акаунта: [номер, назва]. */
export function telegramChatListGroups() {
  return [...peerDirectory.byTitle].map(([key, peerId]) => [peerId, peerDirectory.titles.get(peerId) || key]);
}
export function knownTelegramPeer(username, title) {
  return peerDirectory.byUsername.get(String(username).toLowerCase()) || (title ? peerDirectory.byTitle.get(normalizeTelegramTitle(title)) : '') || '';
}

// Opens one public group WITHOUT joining and collects the WhatsApp invites (and Viber links) posted in it.
export async function scanTelegramGroupForInvites(session, { username = '', title = '', peerId: directPeer = '' }) {
  // Група зі списку чатів акаунта — за номером, без пошуку й без посилання (ліміт resolveUsername не витрачається).
  // Приєднана група без @імені (3.24.118) приходить одразу з номером; відкрити її інакше неможливо.
  const peerId = directPeer || knownTelegramPeer(username, title);
  let opened = peerId ? await session.openByPeer(peerId, username) : null;
  if (opened && username) rememberTelegramPeer(username, peerId);
  if (!opened && !username) return { kind: 'result', status: 'deferred', username, title, invites: [] };
  if (!opened) opened = await session.openSearchResult(username);
  // Nothing in the panel yet (a «joined»/revisit step searches nothing of its own), so look the chat up.
  // Telegram's global search matches a bare word against chat TITLES; only «@handle» resolves the username
  // itself. Searching the bare handle is why every joined-group step came back not_found (167 of 177 in the
  // operator's log, 2026-10-07) — the title is tried too, since a chat already in the list matches by name.
  // Спершу пошук «@ім'я» (contacts.search), і лише потім глибоке посилання (resolveUsername). 3.24.88 пропускав пошук, і за ніч
  // runner відкрив посиланнями сотні груп: Telegram перестав їх відкривати (13.12 ~01:00, «not_found» на кожній, 13 с очікування),
  // а пошук «@ім'я» далі знаходив ті самі групи за 8–10 с. Для вступлених груп пошук марний (Telegram ховає їхні @імена) — там
  // посилання; інтервал між запитами тримає обмежувач (paced).
  if (!opened) {
    await session.paced();
    const typed = await session.typeGlobalSearch(`@${username}`, { expand: false });
    if (typed.flood) return { kind: 'blocked', reason: 'telegram_flood_wait' };
    if (typed.unavailable) return { kind: 'blocked', reason: 'telegram_search_unavailable' };
    opened = await session.openSearchResult(username);
  }
  // Посилання на паузі (Telegram щойно обмежив resolveUsername): група — наступного разу, крок іде далі (пошук нових груп не чекає).
  if (!opened && Date.now() < resolveCooldownUntil) return { kind: 'result', status: 'deferred', username, title, invites: [] };
  if (!opened) {
    if (resolveBudget.day !== kyivDayNow()) { resolveBudget.day = kyivDayNow(); resolveBudget.used = 0; }
    // Бюджет вичерпано: цю групу — наступного разу (не позначається переглянутою), а крок іде далі групами зі списку чатів.
    if (resolveBudget.used >= RESOLVE_DAILY_BUDGET) return { kind: 'result', status: 'deferred', username, title, invites: [] };
    resolveBudget.used += 1;
    await session.paced();
    opened = await session.openByUsername(username);
    if (opened && await session.floodVisible()) return { kind: 'blocked', reason: 'telegram_flood_wait' };
    // 14.12: після сотень посилань Telegram знову мовчки перестав їх відкривати (адреса повертається на головну), і 1082 справжні
    // групи (t.me: 700–9700 учасників) отримали тижневу паузу як «not_found». П'ять невдач посилання поспіль — це ліміт, а не зниклі
    // групи: крок зупиняється (runner сам повторить за 30/60/120/240 хв), ці групи не позначаються переглянутими.
    if (opened) resolveFailStreak = 0;
    else if (++resolveFailStreak >= RESOLVE_FAIL_LIMIT) {
      // 14.12 (3.24.116): замість зупинки всього кроку на 30–240 хв — година без посилань; групи, що потребують посилання, відкладаються.
      resolveFailStreak = 0;
      resolveCooldownUntil = Date.now() + RESOLVE_COOLDOWN_MS;
      return { kind: 'result', status: 'deferred', username, title, invites: [] };
    }
  }
  // Посилання не відкрило групу: це майже завжди ліміт Telegram, а не зникла група (14.12: 1082 справжні групи стали «not_found»).
  // Група не позначається переглянутою — наступна партія спробує знову.
  if (!opened) return { kind: 'result', status: 'deferred', username, title, invites: [] };
  if (classifyTelegramSearchStatus(opened.status) !== 'group') return { kind: 'result', status: 'not_group', username, title: opened.title, invites: [] };
  const chat = await session.readOpenChat();
  // «Apply to join group» обмежує лише писання: історію такої групи часто видно й без вступу (2026-12-12: «Українці в Чехії»,
  // «Студенческий чат Прага» — 20–25 повідомлень). Шукаємо як завжди; join_request — лише коли пошук у чаті недоступний.
  const joinRequest = !chat.composer && joinRequestPattern.test(chat.footer);
  await session.pause();
  const search = await session.searchInOpenChat('chat.whatsapp.com');
  if (search.flood) return { kind: 'blocked', reason: 'telegram_flood_wait' };
  if (!search.opened) return { kind: 'result', status: joinRequest ? 'join_request' : 'search_unavailable', username, title: chat.title || opened.title, invites: [] };
  const results = (await session.readInChatResults()) || [];
  const snippets = new Map();
  const truncated = [];
  for (const result of results) {
    const invites = completeWhatsappInvites(result.text);
    for (const invite of invites) if (!snippets.has(invite)) snippets.set(invite, result.text);
    if (!invites.length && /chat\.whatsapp\.com/iu.test(result.text)) truncated.push(result.index);
  }
  // A cut snippet only shows "chat.whatsapp.com/…": open that message and read the real link.
  for (const index of truncated.slice(0, MAX_TRUNCATED_RESULT_OPENS)) {
    session.checkStop();
    await session.paced();
    const clicked = await session.click(`document.querySelectorAll('.MiddleSearchResult')[${index}]`);
    if (!clicked) continue;
    await session.wait(2_000);
    if (await session.floodVisible()) return { kind: 'blocked', reason: 'telegram_flood_wait' };
    for (const message of (await session.readVisibleInviteMessages()) || []) {
      for (const invite of completeWhatsappInvites([message.text, ...message.links].join('\n'))) {
        if (!snippets.has(invite)) snippets.set(invite, message.text);
      }
    }
  }
  await session.closeInChatSearch();
  // Viber links in the same group (ROADMAP 1e). A failed or unavailable second search never spoils the
  // WhatsApp result above: the group is still «scanned», just without Viber links this time.
  // 2026-12-14: у 1280 закордонних групах із пошуку — жодного посилання Viber, і пошук вимикали. Власник: у його приєднаних
  // чатах (переважно в Україні) посилань Viber багато, а окремого джерела Viber немає — увімкнено знову (3.24.118).
  const viber = TELEGRAM_SCAN_VIBER ? await scanOpenChatForViber(session) : { flood: false, links: new Map() };
  if (viber.flood) return { kind: 'blocked', reason: 'telegram_flood_wait' };
  for (const [link, text] of viber.links) if (!snippets.has(link)) snippets.set(link, text);
  return {
    kind: 'result', status: 'scanned', username, peerId: peerId || opened.peerId || '', title: chat.title || opened.title,
    memberCount: parseTelegramMemberCount(chat.status || opened.status),
    invites: [...snippets.entries()].map(([link, text]) => ({ link, text })),
  };
}

const TELEGRAM_SCAN_VIBER = true;

async function scanOpenChatForViber(session) {
  const links = new Map();
  session.checkStop();
  // Другий пошук у тому самому відкритому чаті: людська пауза тут зайва, досить обмежувача (2026-12-12: у 348 групах — жодного
  // посилання Viber, а пауза коштувала 2–4 с на кожну).
  await session.paced();
  const search = await session.searchInOpenChat('viber');
  if (search.flood) return { flood: true, links };
  if (!search.opened) return { flood: false, links };
  const truncated = [];
  for (const result of (await session.readInChatResults()) || []) {
    const found = completeViberInvites(result.text);
    for (const link of found) if (!links.has(link)) links.set(link, withoutCutViberLinks(result.text));
    if (!found.length && VIBER_TEXT_PATTERN.test(result.text)) truncated.push(result.index);
  }
  for (const index of truncated.slice(0, MAX_TRUNCATED_RESULT_OPENS)) {
    session.checkStop();
    await session.paced();
    const clicked = await session.click(`document.querySelectorAll('.MiddleSearchResult')[${index}]`);
    if (!clicked) continue;
    await session.wait(2_000);
    if (await session.floodVisible()) return { flood: true, links };
    for (const message of (await session.readVisibleInviteMessages()) || []) {
      for (const link of completeViberInvites([message.text, ...message.links].join('\n'))) {
        if (!links.has(link)) links.set(link, withoutCutViberLinks(message.text));
      }
    }
  }
  await session.closeInChatSearch();
  return { flood: false, links };
}
