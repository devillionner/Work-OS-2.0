import { env } from 'cloudflare:workers';
import { getCurrentUser } from '@/lib/auth';
import { businessDate } from '@/lib/business-time';
import { canonicalDirections } from '@/lib/directions';
import { goalVersionStatement } from '@/lib/goals';
import { readJsonObject, sameOrigin } from '@/lib/http-json';
import { applyDailyGoals } from '@/lib/publication-goal';
import { JOIN_BLOCKS_MAX_BYTES, joinBlocksKey, parseJoinBlocks, parseJoinBlocksScope } from '@/lib/join-blocks';

const ALLOWED = new Set(['focus_directions', 'daily_booking_goal', 'monthly_booking_goal', 'enabled_platforms', 'target_publication_rate', 'target_response_rate', 'target_booking_rate', 'target_completion_rate']);
const RATE_KEYS = new Set(['target_publication_rate','target_response_rate','target_booking_rate','target_completion_rate']);
const PLATFORMS = new Set(['telegram', 'whatsapp', 'viber', 'facebook']);
const REQUEST_MAX_BYTES = 16 * 1024;

export async function GET(request: Request): Promise<Response> {
  const user = await getCurrentUser();
  if (!user) return Response.json({ error: 'Потрібно увійти.' }, { status: 401 });
  // Блоки черги приєднання (по 30) однієї черги: один рядок за первинним ключем (user_id, setting_key).
  const joinScope = new URL(request.url).searchParams.get('joinBlocks');
  if (joinScope !== null) {
    const scope = parseJoinBlocksScope(joinScope);
    if (!scope) return Response.json({ error: 'Невідома черга.' }, { status: 400 });
    const row = await env.DB.prepare('SELECT value_json FROM user_settings WHERE user_id=?1 AND setting_key=?2').bind(user.id, joinBlocksKey(scope)).first<{ value_json: string }>();
    let joinBlocks = null;
    try { joinBlocks = row ? parseJoinBlocks(JSON.parse(row.value_json)) : null; } catch { joinBlocks = null; }
    return Response.json({ joinBlocks }, { headers: { 'Cache-Control': 'no-store' } });
  }
  const result = await env.DB.prepare(`SELECT setting_key,value_json FROM user_settings WHERE user_id=?1 AND setting_key IN ('focus_directions','daily_booking_goal','monthly_booking_goal','enabled_platforms','target_publication_rate','target_response_rate','target_booking_rate','target_completion_rate')`).bind(user.id).all<{ setting_key: string; value_json: string }>();
  const settings: Record<string, unknown> = {};
  for (const row of result.results) { try { settings[row.setting_key] = JSON.parse(row.value_json); } catch { /* ignore malformed legacy setting */ } }
  return Response.json({ settings }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: Request): Promise<Response> {
  const user = await getCurrentUser();
  if (!user) return Response.json({ error: 'Потрібно увійти.' }, { status: 401 });
  if (!sameOrigin(request)) return Response.json({ error: 'Недійсний запит.' }, { status: 403 });
  const parsed = await readJsonObject(request, JOIN_BLOCKS_MAX_BYTES);
  if (parsed instanceof Response) return parsed;
  const body = parsed as { settings?: unknown; joinBlocks?: unknown };
  // Склад блоків черги приєднання: окремий запис без решти налаштувань (до 400 чатів черги не вміщаються в 16 КБ).
  if (body.joinBlocks !== undefined) {
    const input = body.joinBlocks as { scope?: unknown; value?: unknown } | null;
    const scope = input && typeof input === 'object' ? parseJoinBlocksScope(input.scope) : null;
    const value = input && typeof input === 'object' ? parseJoinBlocks(input.value) : null;
    if (!scope || !value) return Response.json({ error: 'Некоректні блоки черги.' }, { status: 400 });
    await env.DB.prepare(`INSERT INTO user_settings (user_id,setting_key,value_json,source_import_id,updated_at) VALUES (?1,?2,?3,NULL,?4)
      ON CONFLICT(user_id,setting_key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`)
      .bind(user.id, joinBlocksKey(scope), JSON.stringify(value), Math.floor(Date.now() / 1000)).run();
    return Response.json({ ok: true });
  }
  if (JSON.stringify(parsed).length > REQUEST_MAX_BYTES) return Response.json({ error: 'Запит завеликий.' }, { status: 413 });
  if (!body.settings || typeof body.settings !== 'object' || Array.isArray(body.settings)) return Response.json({ error: 'Некоректні налаштування.' }, { status: 400 });
  // daily_goals — денні цілі оголошень, нових чатів і відгуків; вони живуть у тому самому рядку розкладу цілей, що й раніше.
  const { daily_goals: dailyGoals, ...regular } = body.settings as Record<string, unknown>;
  let goalsToSave: Partial<Record<'ads' | 'chats' | 'responses', number>> | null = null;
  if (dailyGoals !== undefined) {
    if (!dailyGoals || typeof dailyGoals !== 'object' || Array.isArray(dailyGoals)) return Response.json({ error: 'Некоректні денні цілі.' }, { status: 400 });
    goalsToSave = {};
    for (const [key, value] of Object.entries(dailyGoals as Record<string, unknown>)) {
      const number = Number(value);
      if (!['ads', 'chats', 'responses'].includes(key) || !Number.isInteger(number) || number < 0 || number > 100000) return Response.json({ error: 'Денна ціль має бути цілим числом від 0 до 100000.' }, { status: 400 });
      goalsToSave[key as 'ads' | 'chats' | 'responses'] = number;
    }
    if (!Object.keys(goalsToSave).length) return Response.json({ error: 'Некоректні денні цілі.' }, { status: 400 });
  }
  const entries = Object.entries(regular).filter(([key]) => ALLOWED.has(key));
  if ((!entries.length && !goalsToSave) || entries.length !== Object.keys(regular).length) return Response.json({ error: 'Є невідомий параметр.' }, { status: 400 });
  const values = new Map<string, string>();
  for (const [key, value] of entries) {
    if (key === 'focus_directions' || key === 'enabled_platforms') {
      if (!Array.isArray(value) || value.some((item) => typeof item !== 'string') || value.length > 20) return Response.json({ error: 'Некоректний список напрямків.' }, { status: 400 });
      const rawList = value.map((item) => item.trim().slice(0, 80)).filter(Boolean);
      const list = key === 'focus_directions' ? canonicalDirections(rawList) : rawList;
      if (key === 'enabled_platforms' && (!list.length || list.some((item) => !PLATFORMS.has(item)))) return Response.json({ error: 'Обери хоча б одну коректну активну платформу.' }, { status: 400 });
      values.set(key, JSON.stringify([...new Set(list)]));
    } else {
      const number = Number(value);
      const max = RATE_KEYS.has(key) ? 100 : 100000;
      if (!Number.isInteger(number) || number < 0 || number > max) return Response.json({ error: RATE_KEYS.has(key) ? 'Цільова конверсія має бути цілим відсотком від 0 до 100.' : 'Ціль має бути цілим числом від 0 до 100 000.' }, { status: 400 });
      values.set(key, JSON.stringify(number));
    }
  }
  const now = Math.floor(Date.now() / 1000);
  const current = await env.DB.prepare(`SELECT setting_key,value_json FROM user_settings WHERE user_id=?1 AND setting_key IN ('daily_booking_goal','monthly_booking_goal')`).bind(user.id).all<{setting_key:string;value_json:string}>();
  const currentGoals = new Map(current.results.map((row) => [row.setting_key, row.value_json]));
  const statements = [...values].map(([key, value]) => env.DB.prepare(`INSERT INTO user_settings (user_id,setting_key,value_json,source_import_id,updated_at) VALUES (?1,?2,?3,NULL,?4) ON CONFLICT(user_id,setting_key) DO UPDATE SET value_json=excluded.value_json,source_import_id=NULL,updated_at=excluded.updated_at WHERE user_settings.user_id=excluded.user_id`).bind(user.id, key, value, now));
  const today = businessDate(now);
  for (const key of ['daily_booking_goal','monthly_booking_goal'] as const) {
    const value = values.get(key);
    if (value === undefined || currentGoals.get(key) === value) continue;
    statements.push(goalVersionStatement(env.DB,{ userId:user.id, key, value:JSON.parse(value), now, today }));
  }
  if (goalsToSave) {
    const row = await env.DB.prepare(`SELECT value_json FROM user_settings WHERE user_id=?1 AND setting_key='analytics-daily-goal-schedule-v1' LIMIT 1`).bind(user.id).first<{ value_json: string }>();
    statements.push(env.DB.prepare(`INSERT INTO user_settings (user_id,setting_key,value_json,source_import_id,updated_at) VALUES (?1,'analytics-daily-goal-schedule-v1',?2,NULL,?3) ON CONFLICT(user_id,setting_key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`).bind(user.id, applyDailyGoals(row?.value_json, businessDate(now), goalsToSave), now));
  }
  await env.DB.batch(statements);
  return Response.json({ ok: true, settings: Object.fromEntries([...values].map(([key, value]) => [key, JSON.parse(value)])) });
}
