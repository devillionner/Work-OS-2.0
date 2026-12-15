import { readStoredImage, saveStoredImage, type WhatsAppAutopostImage } from '../whatsapp-autopost-media.ts';
import { POOL_LANGUAGE_DIRECTIONS } from './parse.ts';

/**
 * Зображення пулу Telegram за напрямами (3.24.144): до 6 на напрям. Кожне — рядок `user_settings` `tg-pool-image:<sha256>`
 * (той самий формат, що фото оголошень Бібліотеки), а склад напрямів — один рядок `tg-pool-images-v1` {напрям: [sha256…]}.
 * Автопост бере зображення напряму тексту й чергує їх: у тому самому чаті день за днем ідуть різні.
 */
export const POOL_IMAGE_INDEX_KEY = 'tg-pool-images-v1';
export const POOL_IMAGES_PER_DIRECTION = 6;
export const poolImageKey = (sha256: string) => `tg-pool-image:${sha256}`;
export const isPoolImageSha = (value: string) => /^[a-f0-9]{64}$/u.test(value);
const FOREIGN = 'Іноземні мови';

export type PoolImageIndex = Record<string, string[]>;

export async function readPoolImageIndex(db: D1Database, userId: string): Promise<PoolImageIndex> {
  const row = await db.prepare(`SELECT value_json FROM user_settings WHERE user_id=?1 AND setting_key=?2 LIMIT 1`).bind(userId, POOL_IMAGE_INDEX_KEY).first<{ value_json: string }>();
  if (!row) return {};
  try {
    const parsed = JSON.parse(row.value_json) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const index: PoolImageIndex = {};
    for (const [direction, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!direction.trim() || !Array.isArray(list)) continue;
      const shas = list.filter((value): value is string => typeof value === 'string' && isPoolImageSha(value)).slice(0, POOL_IMAGES_PER_DIRECTION);
      if (shas.length) index[direction] = shas;
    }
    return index;
  } catch { return {}; }
}

async function writeIndex(db: D1Database, userId: string, index: PoolImageIndex, now: number) {
  await db.prepare(`INSERT INTO user_settings(user_id,setting_key,value_json,source_import_id,updated_at) VALUES (?1,?2,?3,NULL,?4)
    ON CONFLICT(user_id,setting_key) DO UPDATE SET value_json=excluded.value_json,source_import_id=NULL,updated_at=excluded.updated_at`)
    .bind(userId, POOL_IMAGE_INDEX_KEY, JSON.stringify(index), now).run();
}

async function sha256Hex(bytes: Uint8Array) {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function addPoolImage(db: D1Database, userId: string, direction: string, input: { fileName: string; contentType: string; bytes: Uint8Array }, now: number): Promise<PoolImageIndex> {
  const name = direction.trim().slice(0, 80);
  if (!name) throw new Error('Оберіть напрям для зображення.');
  const index = await readPoolImageIndex(db, userId);
  const list = index[name] ?? [];
  const sha = await sha256Hex(input.bytes);
  if (list.includes(sha)) return index;
  if (list.length >= POOL_IMAGES_PER_DIRECTION) throw new Error(`Для напряму вже ${POOL_IMAGES_PER_DIRECTION} зображень: видаліть одне, щоб додати нове.`);
  await saveStoredImage(db, userId, poolImageKey(sha), input, now);
  const next = { ...index, [name]: [...list, sha] };
  await writeIndex(db, userId, next, now);
  return next;
}

export async function removePoolImage(db: D1Database, userId: string, direction: string, sha: string, now: number): Promise<PoolImageIndex> {
  const index = await readPoolImageIndex(db, userId);
  const list = (index[direction] ?? []).filter((value) => value !== sha);
  const next: PoolImageIndex = { ...index };
  if (list.length) next[direction] = list; else delete next[direction];
  await writeIndex(db, userId, next, now);
  if (!Object.values(next).some((values) => values.includes(sha))) {
    await db.prepare(`DELETE FROM user_settings WHERE user_id=?1 AND setting_key=?2`).bind(userId, poolImageKey(sha)).run();
  }
  return next;
}

/** Зображення для напряму: власні напряму; тексту однієї мови без власних — зображення «Іноземні мови». */
export function poolImagesFor(index: PoolImageIndex, direction: string): string[] {
  const own = index[direction] ?? [];
  if (own.length) return own;
  if (POOL_LANGUAGE_DIRECTIONS.includes(direction)) return index[FOREIGN] ?? [];
  return [];
}

function hash(value: string) {
  let result = 0;
  for (const char of value) result = (result * 31 + char.charCodeAt(0)) >>> 0;
  return result;
}

/** Вибір зображення для чату й дати: зсув за чатом плюс номер дня, тож у чаті день за днем зображення не повторюється (коли їх ≥ 2). */
export function pickPoolImageSha(list: readonly string[], chatId: string, date: string): string | null {
  if (!list.length) return null;
  const day = Math.floor(Date.parse(`${date}T00:00:00Z`) / 86_400_000) || 0;
  return list[(hash(chatId) + day) % list.length] ?? null;
}

/** Зображення для задачі автопосту з текстом пулу; `null` — у напряму зображень немає. */
export async function readPoolImageForJob(db: D1Database, userId: string, direction: string, chatId: string, date: string): Promise<WhatsAppAutopostImage | null> {
  if (!direction) return null;
  const sha = pickPoolImageSha(poolImagesFor(await readPoolImageIndex(db, userId), direction), chatId, date);
  return sha ? readStoredImage(db, userId, poolImageKey(sha), true) : null;
}
