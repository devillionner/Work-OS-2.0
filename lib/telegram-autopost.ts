// Автопост Telegram через браузер: гілки форумів, прив'язка акаунта Telegram Web і дані для задачі. Спільна черга задач, claim і
// політика збоїв живуть у messenger-automation.ts; тут лише те, що стосується тільки Telegram.

import { readChatDupInfo, type ChatDupInfo } from './chats/duplicates.ts';
import { chatStateTokenSql } from './chats/state.ts';
import { THREAD_SUSPECT_CODES } from './telegram-thread-codes.ts';

export type TelegramTopic = { id: string; title: string; closed: boolean };
export type TelegramThread = { id: string; title: string };
/**
 * Що runner бачив у чаті: чи це форум і які в ньому гілки (закриті позначені, писати в них не можна). `restricted` — тимчасова заборона писати
 * в чат узагалі (нічний режим бота, повільний режим, права чату): true ставить позначку, false знімає, відсутнє не чіпає.
 */
export type TelegramScan = { forum: boolean; topics: TelegramTopic[]; restricted?: boolean; /** Адаптер технічно виявив заборону медіа в чаті (кнопка поля чи меню вкладень): чату ставиться «Без фото» назавжди. */ mediaForbidden?: boolean };

export class TelegramAutopostError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 409, code = 'telegram_rejected') { super(message); this.name = 'TelegramAutopostError'; this.status = status; this.code = code; }
}

const MAX_TOPICS = 200;
const THREAD_ID = /^[0-9]{1,18}$/;

function cleanTitle(value: unknown, max = 120) {
  if (typeof value !== 'string') return '';
  return value.replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim().normalize('NFC').slice(0, max);
}

/** Список гілок із відповіді runner або з бази: лише коректні записи, без повторів. */
export function parseTelegramTopics(value: unknown): TelegramTopic[] {
  let source: unknown = value;
  if (typeof value === 'string') { try { source = JSON.parse(value); } catch { return []; } }
  if (!Array.isArray(source)) return [];
  const seen = new Set<string>();
  const topics: TelegramTopic[] = [];
  for (const item of source.slice(0, MAX_TOPICS)) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as { id?: unknown; title?: unknown; closed?: unknown };
    const id = typeof raw.id === 'number' ? String(raw.id) : typeof raw.id === 'string' ? raw.id.trim() : '';
    const title = cleanTitle(raw.title);
    if (!THREAD_ID.test(id) || !title || seen.has(id)) continue;
    seen.add(id);
    topics.push({ id, title, closed: raw.closed === true });
  }
  return topics;
}

export function parseTelegramScan(value: unknown): TelegramScan | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as { forum?: unknown; topics?: unknown; restricted?: unknown; mediaForbidden?: unknown };
  if (typeof raw.forum !== 'boolean') return null;
  return { forum: raw.forum, topics: raw.forum ? parseTelegramTopics(raw.topics) : [], ...(typeof raw.restricted === 'boolean' ? { restricted: raw.restricted } : {}), ...(raw.mediaForbidden === true ? { mediaForbidden: true } : {}) };
}

type ThreadRow = { telegram_forum: number | null; telegram_thread_id: string | null; telegram_thread_title: string | null; telegram_threads_json: string | null; telegram_topics_json: string | null; telegram_topics_at: number | null };

export const MAX_CHOSEN_THREADS = 10;

/** Вибрані гілки: масив із бази, а коли його ще немає, єдина гілка зі старих полів як перший елемент (без UPDATE по таблиці). */
function chosenThreads(row: Pick<ThreadRow, 'telegram_thread_id' | 'telegram_thread_title' | 'telegram_threads_json'>): TelegramThread[] {
  const list: TelegramThread[] = [];
  const seen = new Set<string>();
  for (const item of row.telegram_threads_json ? jsonList(row.telegram_threads_json) : []) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as { id?: unknown; title?: unknown };
    const id = typeof raw.id === 'string' ? raw.id : '';
    if (!THREAD_ID.test(id) || seen.has(id)) continue;
    seen.add(id); list.push({ id, title: cleanTitle(raw.title) });
  }
  if (!list.length && row.telegram_thread_id) list.push({ id: row.telegram_thread_id, title: row.telegram_thread_title || '' });
  return list.slice(0, MAX_CHOSEN_THREADS);
}

export type TelegramThreadState = { forum: boolean | null; /** Гілка за замовчуванням (перша вибрана). */ thread: TelegramThread | null; /** Усі вибрані гілки, перша — за замовчуванням. */ threads: TelegramThread[]; topics: TelegramTopic[]; scannedAt: number | null };

function threadState(row: ThreadRow | null): TelegramThreadState {
  if (!row) return { forum: null, thread: null, threads: [], topics: [], scannedAt: null };
  const threads = chosenThreads(row);
  return {
    forum: row.telegram_forum === null ? null : row.telegram_forum === 1,
    thread: threads[0] ?? null,
    threads,
    topics: parseTelegramTopics(row.telegram_topics_json),
    scannedAt: row.telegram_topics_at === null ? null : Number(row.telegram_topics_at),
  };
}

export async function readTelegramThreadState(db: D1Database, userId: string, chatId: string): Promise<TelegramThreadState> {
  const row = await db.prepare(`SELECT telegram_forum,telegram_thread_id,telegram_thread_title,telegram_threads_json,telegram_topics_json,telegram_topics_at
    FROM chats WHERE id=?1 AND user_id=?2 AND platform='telegram' LIMIT 1`).bind(chatId, userId).first<ThreadRow>();
  return threadState(row);
}

/**
 * Runner відкрив чат і побачив, форум це чи ні та які в ньому гілки. Збережена гілка, яка зникла або стала закритою, скидається:
 * публікувати в неї не можна, власник вибирає знову. `updated_at` чату не чіпаємо, щоб задачі в черзі не вважали чат зміненим.
 */
export async function applyTelegramScan(db: D1Database, userId: string, chatId: string, scan: TelegramScan, now: number) {
  const current = await readTelegramThreadState(db, userId, chatId);
  // Прохід гілок має бюджет часу й часто бачить лише частину списку: нове доповнює збережене (за id), а не затирає його.
  const merged = new Map<string, TelegramTopic>();
  if (scan.forum) {
    for (const topic of current.topics) merged.set(topic.id, topic);
    for (const topic of scan.topics) merged.set(topic.id, topic);
  }
  const topics = [...merged.values()];
  // Вибрані гілки: закриті знімаються, назви оновлюються; перша з тих, що лишились, стає гілкою за замовчуванням. Звичайний чат гілок не має.
  const threads: TelegramThread[] = [];
  if (scan.forum) {
    for (const thread of current.threads) {
      const topic = merged.get(thread.id);
      if (topic?.closed) continue;
      threads.push(topic ? { id: thread.id, title: topic.title } : thread);
    }
  }
  const threadId = threads[0]?.id ?? null;
  const threadTitle = threads[0]?.title ?? null;
  // Позначка «зараз писати не можна»: true — ставимо час першого виявлення (не перезаписуємо: за ним рахується тиждень до архіву «Забанено»),
  // false — знімаємо, не передано — лишаємо як є.
  const restricted = scan.restricted === undefined ? -1 : scan.restricted ? 1 : 0;
  await db.prepare(`UPDATE chats SET telegram_forum=?1,telegram_thread_id=?2,telegram_thread_title=?3,telegram_topics_json=?4,telegram_topics_at=?5,telegram_threads_json=?9,
      telegram_restricted_at=CASE ?8 WHEN 1 THEN COALESCE(telegram_restricted_at,?5) WHEN 0 THEN NULL ELSE telegram_restricted_at END
    WHERE id=?6 AND user_id=?7 AND platform='telegram'`)
    .bind(scan.forum ? 1 : 0, threadId, threadTitle, scan.forum ? JSON.stringify(topics) : null, now, chatId, userId, restricted, threads.length ? JSON.stringify(threads) : null).run();
  // Заборона медіа, яку адаптер побачив у самому чаті, стає правилом чату «Без фото» (з позначкою «виявлено автоматично»), щоб наступного разу не перевіряти.
  // Наявному профілю `updated_at` не змінюємо: токен стану чату не міняється посеред партії.
  if (scan.mediaForbidden) {
    await db.prepare(`INSERT INTO chat_profiles(chat_id,cadence,weekdays_json,directions_json,note,review_status,source,updated_at,no_photo,no_photo_auto)
      SELECT ?1,'any','[]','[]','','draft','auto',?2,1,1 WHERE EXISTS(SELECT 1 FROM chats WHERE id=?1 AND user_id=?3)
      ON CONFLICT(chat_id) DO UPDATE SET no_photo=1,no_photo_auto=1 WHERE chat_profiles.no_photo=0`).bind(chatId, now, userId).run();
  }
  return { threadLost: Boolean(current.thread && !threadId), threadsChanged: current.threads.length !== threads.length };
}

/**
 * Власник вибрав гілки (або прибрав вибір). Гілок може бути кілька (до MAX_CHOSEN_THREADS), порядок має значення: перша — за замовчуванням
 * (її дублюють `telegram_thread_id`/`telegram_thread_title`, які читають гейти плану, злиття й runner). Закриту гілку вибрати не можна.
 * Приймає id однієї гілки (старий виклик), масив id чи порожнє значення.
 */
export async function chooseTelegramThread(db: D1Database, userId: string, chatId: string, threadIds: unknown): Promise<TelegramThreadState> {
  const state = await readTelegramThreadState(db, userId, chatId);
  const wanted: unknown[] = Array.isArray(threadIds) ? threadIds : threadIds === null || threadIds === undefined || threadIds === '' ? [] : [threadIds];
  if (!wanted.length) {
    await db.prepare(`UPDATE chats SET telegram_thread_id=NULL,telegram_thread_title=NULL,telegram_threads_json=NULL WHERE id=?1 AND user_id=?2 AND platform='telegram'`).bind(chatId, userId).run();
    return { ...state, thread: null, threads: [] };
  }
  if (wanted.length > MAX_CHOSEN_THREADS) throw new TelegramAutopostError(`Можна вибрати до ${MAX_CHOSEN_THREADS} гілок.`, 400, 'too_many_threads');
  if (state.forum !== true) throw new TelegramAutopostError('У цього чату немає гілок. Відкрий чат і дай автопосту зібрати список гілок.', 409, 'not_forum');
  const threads: TelegramThread[] = [];
  for (const id of wanted) {
    if (typeof id !== 'string' || !THREAD_ID.test(id)) throw new TelegramAutopostError('Некоректна гілка.', 400, 'bad_thread');
    if (threads.some((thread) => thread.id === id)) continue;
    const topic = state.topics.find((item) => item.id === id);
    if (!topic) throw new TelegramAutopostError('Такої гілки немає в списку. Дай автопосту зібрати гілки ще раз.', 409, 'thread_unknown');
    if (topic.closed) throw new TelegramAutopostError('Ця гілка закрита, писати в неї не можна.', 409, 'thread_closed');
    threads.push({ id: topic.id, title: topic.title });
  }
  const result = await db.prepare(`UPDATE chats SET telegram_thread_id=?1,telegram_thread_title=?2,telegram_threads_json=?3 WHERE id=?4 AND user_id=?5 AND platform='telegram' RETURNING id`)
    .bind(threads[0].id, threads[0].title, JSON.stringify(threads), chatId, userId).all<{ id: string }>();
  if (result.results.length !== 1) throw new TelegramAutopostError('Чат не знайдено.', 404, 'chat_not_found');
  return { ...state, thread: threads[0], threads };
}

type ChoiceRow = {
  id: string; name: string; link: string; telegram_topics_json: string | null; telegram_restricted_at: number | null; dup_flag: number; state_token: string;
  p_chat: string | null; p_language: string | null; p_cadence: string | null; p_weekdays: string | null; p_interval: number | null; p_next: string | null; p_directions: string | null;
  p_note: string | null; p_review: string | null; p_strict: number | null; p_pinned: string | null; p_no_photo: number | null;
};
/** Профіль чату для рядка «Обери гілку»: щоб зберегти напрями, не втративши решту правил (збереження профілю замінює його цілком). Профілю немає — null. */
export type ThreadChoiceProfile = {
  language: 'uk' | 'ru' | null; cadence: string; weekdays: number[]; customIntervalDays: number | null; nextAllowedOn: string | null; directions: string[]; note: string;
  reviewStatus: 'draft' | 'confirmed'; directionsStrict: boolean; pinnedAds: string[]; noPhoto: boolean;
};
function jsonList(value: string | null): unknown[] { try { const parsed = JSON.parse(value || '[]'); return Array.isArray(parsed) ? parsed : []; } catch { return []; } }
function choiceProfile(row: ChoiceRow): ThreadChoiceProfile | null {
  if (!row.p_chat) return null;
  return {
    language: row.p_language === 'uk' || row.p_language === 'ru' ? row.p_language : null, cadence: row.p_cadence || 'any',
    weekdays: jsonList(row.p_weekdays).filter((item): item is number => Number.isInteger(item)), customIntervalDays: row.p_interval === null ? null : Number(row.p_interval),
    nextAllowedOn: row.p_next || null, directions: jsonList(row.p_directions).filter((item): item is string => typeof item === 'string'), note: row.p_note || '',
    reviewStatus: row.p_review === 'confirmed' ? 'confirmed' : 'draft', directionsStrict: Number(row.p_strict) === 1,
    pinnedAds: jsonList(row.p_pinned).filter((item): item is string => typeof item === 'string'), noPhoto: Number(row.p_no_photo) === 1,
  };
}

const suspectList = THREAD_SUSPECT_CODES.map((code) => `'${code}'`).join(',');

/**
 * «Обери гілку»: чати акаунта, для яких гілку вибирає власник, (1) форуми (`telegram_forum=1`) без вибраної гілки (частковий індекс) і
 * (2) чати, які сьогодні закінчились збоєм гілки (вікно фото, поле, гілка не відкрились), поки прохід гілок не вирішить, форум це чи ні.
 * Другі показуються як «Збираю гілки…»: `needsScan` каже клієнтові поставити прохід (`telegram-scan-threads` із `chatIds`). Чат, який прохід
 * визнав звичайним, зі списку зникає. Відкладені чати («Пропустити сьогодні») сюди не входять.
 */
export async function readTelegramThreadChoices(db: D1Database, userId: string, accountId: string | null, date = '', now = Math.floor(Date.now() / 1000)) {
  if (!accountId) return [];
  // Профіль і токен стану потрібні рядку «Обери гілку», щоб зберегти напрями разом із гілкою наявною дією профілю (вона замінює профіль цілком): це читання по первинному ключу.
  const rows = await db.prepare(`SELECT chats.id AS id,chats.name AS name,chats.link AS link,chats.telegram_topics_json AS telegram_topics_json,chats.telegram_restricted_at AS telegram_restricted_at,
      EXISTS(SELECT 1 FROM chat_dup_flags f WHERE f.chat_id=chats.id) AS dup_flag,${chatStateTokenSql('chats')} AS state_token,
      p.chat_id AS p_chat,p.language AS p_language,p.cadence AS p_cadence,p.weekdays_json AS p_weekdays,p.custom_interval_days AS p_interval,p.next_allowed_on AS p_next,
      p.directions_json AS p_directions,p.note AS p_note,p.review_status AS p_review,p.directions_strict AS p_strict,p.pinned_ads_json AS p_pinned,p.no_photo AS p_no_photo
    FROM chats INDEXED BY chats_telegram_thread_choice_idx LEFT JOIN chat_profiles p ON p.chat_id=chats.id
    WHERE chats.user_id=?1 AND chats.platform='telegram' AND chats.telegram_account_id=?2 AND chats.telegram_forum=1 AND chats.telegram_thread_id IS NULL AND chats.workflow_status='ready'
      AND (chats.snoozed_until IS NULL OR chats.snoozed_until<=?3)
    ORDER BY chats.name LIMIT 200`).bind(userId, accountId, now).all<ChoiceRow>();
  // Пари дублікатів видно й тут: той самий форум двічі в «Вибрати гілку» — це копія, а не два чати.
  const dup = await readChatDupInfo(db, userId, (rows.results || []).filter((row) => Number(row.dup_flag)).map((row) => row.id)).catch(() => new Map<string, ChatDupInfo>());
  type Choice = { chatId: string; name: string; link: string; topics: TelegramTopic[]; restrictedAt: number | null; dup: ChatDupInfo | null; collecting: boolean; needsScan: boolean; stateToken: string | null; profile: ThreadChoiceProfile | null };
  const choices: Choice[] = (rows.results || []).map((row) => ({ chatId: row.id, name: row.name, link: row.link, topics: parseTelegramTopics(row.telegram_topics_json), restrictedAt: row.telegram_restricted_at === null ? null : Number(row.telegram_restricted_at), dup: dup.get(row.id) ?? null, collecting: false, needsScan: false, stateToken: row.state_token, profile: choiceProfile(row) }));
  const known = new Set(choices.map((choice) => choice.chatId));
  if (date) {
    const suspects = await db.prepare(`SELECT c.id AS id,c.name AS name,c.link AS link,c.telegram_topics_at AS topics_at,MAX(j.updated_at) AS failed_at
      FROM whatsapp_autopost_jobs j INDEXED BY whatsapp_autopost_jobs_decision_day_idx JOIN chats c ON c.id=j.chat_id AND c.user_id=j.user_id
      WHERE j.user_id=?1 AND j.outcome='needs_decision' AND j.published_on=?2 AND j.platform='telegram'
        AND json_extract(j.result_json,'$.errorCode') IN (${suspectList})
        AND c.platform='telegram' AND c.telegram_account_id=?3 AND c.workflow_status='ready' AND c.telegram_forum IS NOT 1
        AND (c.snoozed_until IS NULL OR c.snoozed_until<=?4)
      GROUP BY c.id LIMIT 100`).bind(userId, date, accountId, now).all<{ id: string; name: string; link: string; topics_at: number | null; failed_at: number }>();
    for (const row of suspects.results || []) {
      // Прохід гілок уже був після збою і форуму не знайшов: це звичайний чат, його рішення лишається в «Потребують рішення».
      if (row.topics_at !== null && Number(row.topics_at) >= Number(row.failed_at) || known.has(row.id)) continue;
      choices.push({ chatId: row.id, name: row.name, link: row.link, topics: [], restrictedAt: null, dup: null, collecting: false, needsScan: true, stateToken: null, profile: null });
    }
    // Чи прохід цього чату вже стоїть у черзі чи виконується (за унікальним active_key, лише для чатів, у яких списку гілок ще немає).
    const waiting = choices.filter((choice) => !choice.topics.length);
    if (waiting.length) {
      const keys = waiting.map((choice) => `${userId}:telegram:autopost:${choice.chatId}:${date}`);
      const active = await db.prepare(`SELECT j.chat_id AS chat_id FROM json_each(?1) e CROSS JOIN whatsapp_autopost_jobs j ON j.active_key=e.value
        WHERE substr(j.request_key,1,5)='scan_' AND j.status IN ('pending','claimed')`).bind(JSON.stringify(keys)).all<{ chat_id: string }>();
      const running = new Set((active.results || []).map((row) => row.chat_id));
      for (const choice of waiting) {
        choice.collecting = running.has(choice.chatId);
        choice.needsScan = choice.needsScan && !choice.collecting;
      }
    }
  }
  return choices;
}
export type TelegramThreadChoice = Awaited<ReturnType<typeof readTelegramThreadChoices>>[number];

/** Скільки чатів чекає вибору гілки (усі акаунти): лічильник «Обери гілку» в картці «Автопост сьогодні». Форуми без гілки — за частковим індексом.
 * Підозрілі збої — за індексом рішень дня `whatsapp_autopost_jobs_decision_day_idx (user_id, published_on)`: індекс рішень за чатом перебирав
 * «Потребують рішення» за всю історію (≈ 150 рядків на виклик і далі росло). */
export async function countTelegramThreadChoices(db: D1Database, userId: string, date: string, now: number): Promise<number> {
  const forums = await db.prepare(`SELECT COUNT(*) AS n FROM chats INDEXED BY chats_telegram_thread_choice_idx WHERE user_id=?1 AND platform='telegram' AND telegram_forum=1 AND telegram_thread_id IS NULL AND workflow_status='ready'
    AND (snoozed_until IS NULL OR snoozed_until<=?2)`).bind(userId, now).first<{ n: number }>();
  const suspects = await db.prepare(`SELECT COUNT(*) AS n FROM (SELECT c.id FROM whatsapp_autopost_jobs j INDEXED BY whatsapp_autopost_jobs_decision_day_idx JOIN chats c ON c.id=j.chat_id AND c.user_id=j.user_id
      WHERE j.user_id=?1 AND j.outcome='needs_decision' AND j.published_on=?2 AND j.platform='telegram' AND json_extract(j.result_json,'$.errorCode') IN (${suspectList})
        AND c.platform='telegram' AND c.workflow_status='ready' AND c.telegram_forum IS NOT 1 AND (c.snoozed_until IS NULL OR c.snoozed_until<=?3)
        AND (c.telegram_topics_at IS NULL OR c.telegram_topics_at<j.updated_at) GROUP BY c.id)`).bind(userId, date, now).first<{ n: number }>();
  return Number(forums?.n ?? 0) + Number(suspects?.n ?? 0);
}

/** Telegram-акаунт, що публікує: id користувача в Telegram Web (прив'язує оператор) і чи ввімкнений. */
export async function readTelegramAutopostAccount(db: D1Database, userId: string, accountId: string) {
  return db.prepare(`SELECT id,name,web_user_id,is_enabled FROM telegram_accounts WHERE id=?1 AND user_id=?2 LIMIT 1`)
    .bind(accountId, userId).first<{ id: string; name: string; web_user_id: string | null; is_enabled: number }>();
}

/** Оператор прив'язує акаунт Work OS до того, що зараз залогінений у Telegram Web runner. */
export async function bindTelegramWebAccount(db: D1Database, userId: string, accountId: string, webUserId: unknown, now: number) {
  const id = typeof webUserId === 'string' ? webUserId.trim() : '';
  if (!/^[0-9]{3,20}$/.test(id)) throw new TelegramAutopostError('Не вдалося визначити акаунт у браузері. Відкрий Telegram Web і спробуй ще раз.', 400, 'bad_identity');
  const taken = await db.prepare(`SELECT name FROM telegram_accounts WHERE user_id=?1 AND web_user_id=?2 AND id<>?3 LIMIT 1`).bind(userId, id, accountId).first<{ name: string }>();
  if (taken) throw new TelegramAutopostError(`Цей акаунт Telegram уже прив'язано до «${taken.name}».`, 409, 'identity_taken');
  const result = await db.prepare(`UPDATE telegram_accounts SET web_user_id=?1,updated_at=?2 WHERE id=?3 AND user_id=?4 RETURNING id`)
    .bind(id, now, accountId, userId).all<{ id: string }>();
  if (result.results.length !== 1) throw new TelegramAutopostError('Акаунт не знайдено.', 404, 'account_not_found');
  return { webUserId: id };
}

export async function unbindTelegramWebAccount(db: D1Database, userId: string, accountId: string, now: number) {
  await db.prepare(`UPDATE telegram_accounts SET web_user_id=NULL,updated_at=?1 WHERE id=?2 AND user_id=?3`).bind(now, accountId, userId).run();
}
