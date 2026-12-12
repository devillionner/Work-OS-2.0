import { chatStateTokenSql } from './state.ts';
import { businessDate, shiftBusinessDate } from '../business-time.ts';
import { canonicalDirections } from '../directions.ts';
import { normalizeGroupLink } from './bulk-input.ts';

export const PROFILE_CADENCES = ['any', 'daily', 'several_week', 'weekly', 'monthly', 'custom'] as const;
export type ProfileCadence = (typeof PROFILE_CADENCES)[number];
export type ChatProfileInput = {
  name: unknown; language: unknown; cadence: unknown; weekdays: unknown;
  customIntervalDays: unknown; nextAllowedOn: unknown;
  directions: unknown; note: unknown; reviewStatus: unknown;
  /** Суворі правила автопосту (необов'язкові: старі клієнти їх не шлють). */
  directionsStrict?: unknown; pinnedAds?: unknown; noPhoto?: unknown;
};
export type ChatProfile = {
  name: string; language: 'uk' | 'ru' | null; cadence: ProfileCadence;
  weekdays: number[]; customIntervalDays: number | null; nextAllowedOn: string | null;
  directions: string[]; note: string; reviewStatus: 'draft' | 'confirmed';
  /** «Публікувати лише ці напрямки»: чат отримує тільки оголошення своїх напрямів, інший не підставляється. */
  directionsStrict: boolean;
  /** «Лише ці оголошення»: id оголошень Бібліотеки й текстів пулу Telegram; мають пріоритет над напрямами. */
  pinnedAds: string[];
  /** «Без фото»: для цього чату автопост надсилає лише текст. */
  noPhoto: boolean;
  /** Позначку «без фото» поставив автопост (технічна заборона медіа в чаті), а не власник. */
  noPhotoAuto: boolean;
};

export class ChatProfileError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.name = 'ChatProfileError'; this.status = status; }
}

function text(value: unknown, max: number, required = false) {
  if (typeof value !== 'string') throw new ChatProfileError('Некоректні дані профілю.');
  const result = value.replace(/\p{Cc}/gu, ' ').trim().replace(/\s+/g, ' ').normalize('NFC');
  if (required && !result) throw new ChatProfileError('Вкажіть назву чату.');
  if (Array.from(result).length > max) throw new ChatProfileError('Назва або нотатка завелика.');
  return Array.from(result).slice(0, max).join('');
}

function list(value: unknown, maxItems: number, maxLength: number) {
  if (!Array.isArray(value) || value.length > maxItems || value.some(item => typeof item !== 'string')) throw new ChatProfileError('Некоректний список профілю.');
  return [...new Set(value.map(item => text(item, maxLength)))].filter(Boolean);
}

function optionalDate(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new ChatProfileError('Некоректна дата наступної публікації.');
  const parsed = new Date(`${value}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) throw new ChatProfileError('Некоректна дата наступної публікації.');
  return value;
}
function customInterval(value: unknown, cadence: ProfileCadence): number | null {
  if (cadence !== 'custom') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3650) throw new ChatProfileError('Власний інтервал має бути від 1 до 3650 днів.');
  return parsed;
}
export function isoWeekday(date: string): number {
  const day = new Date(`${date}T12:00:00Z`).getUTCDay();
  return day === 0 ? 7 : day;
}
export function nextProfilePublicationDate(date: string, cadence: ProfileCadence, interval: number | null): string | null {
  if (cadence === 'any') return null;
  if (cadence === 'daily' || cadence === 'several_week') return shiftBusinessDate(date, 1);
  if (cadence === 'weekly') return shiftBusinessDate(date, 7);
  if (cadence === 'custom') return shiftBusinessDate(date, interval || 1);
  const [year, month, day] = date.split('-').map(Number);
  const target = new Date(Date.UTC(year, month, 1));
  const targetYear = target.getUTCFullYear(); const targetMonth = target.getUTCMonth() + 1;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  return `${targetYear}-${String(targetMonth).padStart(2, '0')}-${String(Math.min(day, lastDay)).padStart(2, '0')}`;
}
export function profilePublicationEligibilitySql(dateParam:string, weekdayParam:string) {
  if (!/^\?\d+$/.test(dateParam) || !/^\?\d+$/.test(weekdayParam)) throw new Error('Invalid SQL parameter marker.');
  return `EXISTS(SELECT 1 FROM chat_profiles pr WHERE pr.chat_id=c.id AND pr.review_status='confirmed' AND NOT (
    (pr.next_allowed_on IS NOT NULL AND pr.next_allowed_on>${dateParam}) OR
    (COALESCE(pr.cadence,'any')='custom' AND (pr.custom_interval_days IS NULL OR pr.custom_interval_days<1)) OR
    (COALESCE(pr.weekdays_json,'[]')!='[]' AND NOT EXISTS(SELECT 1 FROM json_each(pr.weekdays_json) wd WHERE CAST(wd.value AS INTEGER)=${weekdayParam}))
  ))`;
}

export function profilePublicationRule(profile: Pick<ChatProfile, 'reviewStatus'|'cadence'|'weekdays'|'customIntervalDays'|'nextAllowedOn'>, date: string) {
  if (profile.reviewStatus !== 'confirmed') return { allowed: true as const, reason: null };
  if (profile.cadence === 'custom' && !profile.customIntervalDays) return { allowed: false as const, reason: 'У профілі треба уточнити власний інтервал публікацій.' };
  if (profile.nextAllowedOn && profile.nextAllowedOn > date) return { allowed: false as const, reason: `Наступна публікація дозволена з ${profile.nextAllowedOn}.` };
  if (profile.weekdays.length && !profile.weekdays.includes(isoWeekday(date))) return { allowed: false as const, reason: 'Сьогодні не дозволений день публікації для цього чату.' };
  return { allowed: true as const, reason: null };
}

export function validateChatProfile(input: ChatProfileInput): ChatProfile {
  const name = text(input.name, 180, true);
  const language = input.language === null || input.language === '' ? null : input.language;
  if (language !== null && language !== 'uk' && language !== 'ru') throw new ChatProfileError('Оберіть мову публікації.');
  if (typeof input.cadence !== 'string' || !PROFILE_CADENCES.includes(input.cadence as ProfileCadence)) throw new ChatProfileError('Оберіть частоту публікацій.');
  const weekdays = Array.isArray(input.weekdays) && input.weekdays.every(item => Number.isInteger(item) && item >= 1 && item <= 7)
    ? [...new Set(input.weekdays as number[])].sort((a, b) => a - b) : (() => { throw new ChatProfileError('Оберіть коректні дні.'); })();
  const customIntervalDays = customInterval(input.customIntervalDays, input.cadence as ProfileCadence);
  const nextAllowedOn = optionalDate(input.nextAllowedOn);
  const directions = canonicalDirections(list(input.directions, 12, 80));
  const note = text(input.note, 1000);
  const directionsStrict = input.directionsStrict === true;
  if (directionsStrict && !directions.length) throw new ChatProfileError('Щоб публікувати лише свої напрямки, обери хоча б один напрям.');
  const pinnedAds = input.pinnedAds === undefined ? [] : list(input.pinnedAds, 30, 100);
  const noPhoto = input.noPhoto === true;
  const reviewStatus = input.reviewStatus === 'confirmed' ? 'confirmed' : input.reviewStatus === 'draft' ? 'draft' : (() => { throw new ChatProfileError('Некоректний стан профілю.'); })();
  return { name, language: language as 'uk' | 'ru' | null, cadence: input.cadence as ProfileCadence, weekdays, customIntervalDays, nextAllowedOn, directions, note, reviewStatus, directionsStrict, pinnedAds, noPhoto, noPhotoAuto: false };
}

/**
 * Нове посилання чату з профілю (адміни перенесли username на інший чат чи канал). Порожнє чи те саме — null (без змін).
 * Посилання іншої платформи чи вже зайняте іншим чатом власника — помилка: дублікати об'єднуються злиттям, а не тут.
 */
async function resolveLinkChange(db: D1Database, input: { userId: string; chatId: string; link?: unknown }): Promise<{ link: string; private: boolean; from: string } | null> {
  const raw = typeof input.link === 'string' ? input.link.trim() : '';
  if (!raw) return null;
  const current = await db.prepare('SELECT platform,link,normalized_link FROM chats WHERE id=?1 AND user_id=?2')
    .bind(input.chatId, input.userId).first<{ platform: string; link: string; normalized_link: string }>();
  if (!current) throw new ChatProfileError('Чат не знайдено. Оновіть список.');
  const parsed = normalizeGroupLink(raw);
  if (!parsed || parsed.platform !== current.platform) throw new ChatProfileError('Посилання некоректне або веде на іншу платформу.');
  if (parsed.link === current.normalized_link || parsed.link === current.link) return null;
  // Пошук за унікальним ключем (user_id, platform, normalized_link), без обходу чатів власника.
  const taken = await db.prepare('SELECT id FROM chats INDEXED BY sqlite_autoindex_chats_2 WHERE user_id=?1 AND platform=?2 AND normalized_link=?3 LIMIT 1')
    .bind(input.userId, current.platform, parsed.link).first<{ id: string }>();
  if (taken) throw new ChatProfileError('Чат із цим посиланням уже є в Work OS: об’єднай дублікати замість зміни посилання.');
  return { link: parsed.link, private: parsed.private, from: current.link };
}

export async function saveChatProfile(db: D1Database, input: {
  userId: string; chatId: string; stateToken: string; now: number; profile: ChatProfileInput; link?: unknown;
}): Promise<{ ok: boolean; profile?: ChatProfile; error?: string }> {
  let profile: ChatProfile;
  let linkChange: Awaited<ReturnType<typeof resolveLinkChange>>;
  try { profile = validateChatProfile(input.profile); linkChange = await resolveLinkChange(db, input); } catch (error) {
    if (error instanceof ChatProfileError) return { ok: false, error: error.message };
    throw error;
  }
  const eventId = crypto.randomUUID();
  const sourceKey = `chat-profile:${input.chatId}:${eventId}`;
  // Нове посилання — це, по суті, інший чат у Telegram: відомості про форум, гілки й обмеження старого скидаються (наступний автопост прочитає їх заново).
  const chatUpdate = linkChange
    ? db.prepare(`UPDATE chats SET name=?1,updated_at=?2,link=?6,normalized_link=?6,is_private=?7,telegram_forum=NULL,telegram_thread_id=NULL,telegram_thread_title=NULL,
        telegram_topics_json=NULL,telegram_topics_at=NULL,telegram_threads_json=NULL,telegram_restricted_at=NULL
        WHERE id=?3 AND user_id=?4 AND ${chatStateTokenSql('chats')}=?5`)
      .bind(profile.name, input.now, input.chatId, input.userId, input.stateToken, linkChange.link, linkChange.private ? 1 : 0)
    : db.prepare(`UPDATE chats SET name=?1,updated_at=?2 WHERE id=?3 AND user_id=?4 AND ${chatStateTokenSql('chats')}=?5`)
      .bind(profile.name, input.now, input.chatId, input.userId, input.stateToken);
  let results: D1Result[];
  try {
    results = await db.batch([
    chatUpdate,
    // `no_photo_auto` лишається, поки «без фото» увімкнене: позначка «виявлено автоматично» зникає, коли власник вимикає правило.
    db.prepare(`INSERT INTO chat_profiles(chat_id,language,cadence,weekdays_json,custom_interval_days,next_allowed_on,directions_json,note,review_status,source,updated_at,directions_strict,pinned_ads_json,no_photo,no_photo_auto)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,'manual',?10,?11,?12,?13,0 WHERE changes()=1
      ON CONFLICT(chat_id) DO UPDATE SET language=excluded.language,cadence=excluded.cadence,
        weekdays_json=excluded.weekdays_json,custom_interval_days=excluded.custom_interval_days,next_allowed_on=excluded.next_allowed_on,directions_json=excluded.directions_json,note=excluded.note,
        review_status=excluded.review_status,source='manual',updated_at=excluded.updated_at,
        directions_strict=excluded.directions_strict,pinned_ads_json=excluded.pinned_ads_json,no_photo=excluded.no_photo,
        no_photo_auto=CASE WHEN excluded.no_photo=1 THEN chat_profiles.no_photo_auto ELSE 0 END`)
      .bind(input.chatId, profile.language, profile.cadence, JSON.stringify(profile.weekdays), profile.customIntervalDays, profile.nextAllowedOn, JSON.stringify(profile.directions), profile.note, profile.reviewStatus, input.now, profile.directionsStrict ? 1 : 0, JSON.stringify(profile.pinnedAds), profile.noPhoto ? 1 : 0),
    db.prepare(`INSERT INTO activity_events(id,user_id,event_type,platform,chat_id,occurred_at,event_date,metadata_json,source_key)
      SELECT ?1,c.user_id,'chat_profile_changed',c.platform,c.id,?2,?3,?4,?5 FROM chats c
      WHERE c.id=?6 AND c.user_id=?7 AND changes()=1`)
      .bind(eventId, input.now, businessDate(input.now), JSON.stringify(linkChange ? { profile, link: { from: linkChange.from, to: linkChange.link } } : { profile }), sourceKey, input.chatId, input.userId),
  ]);
  } catch (error) {
    // Між перевіркою й записом інший чат міг зайняти це посилання (унікальний ключ).
    if (linkChange && /UNIQUE/i.test(String(error))) return { ok: false, error: 'Чат із цим посиланням уже є в Work OS: об’єднай дублікати замість зміни посилання.' };
    throw error;
  }
  if (!results[0].meta.changes) return { ok: false, error: 'Чат уже змінено. Оновіть список.' };
  return { ok: true, profile };
}
