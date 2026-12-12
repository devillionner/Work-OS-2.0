// Вимір вартості «Доступно сьогодні» у D1 (rows_read) на синтетичних даних розміру staging.
// Лише локально: Miniflare D1 (той самий SQLite, що рахує rows_read у tests/d1-poll-budget.test.mjs). Жодних --remote.
// Запуск з кореня репозиторію (після npm ci):
//   node --experimental-strip-types --no-warnings docs/proposals/d1-available-today.measure.mjs [--json=out.json] [--tg-ready=40,200,600]
// Метод: кожен виклик D1 іде через проксі, що складає meta.rows_read і запам'ятовує SQL та bind-значення; для кожного SELECT
// той самий SQL з тими самими значеннями проганяється через EXPLAIN QUERY PLAN. Рядок плану з SCAN (крім json_each) — порушення.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import { availableTodayStatement } from '../../lib/chats/daily-links.ts';
import { readTelegramSchedule } from '../../lib/chats/telegram-schedule.ts';
import { isoWeekday, profilePublicationEligibilitySql } from '../../lib/chats/profile.ts';
import { businessDate } from '../../lib/business-time.ts';


// Розбір міграцій на окремі оператори: ';' поза рядками й коментарями; тригер триває до свого END;. (Помічник tests/helpers/local-d1.mjs
// не розуміє міграцію 0058, де кілька тригерів стоять в одному рядку, тому тут власний розбір.)
function splitSql(sql) {
  const out = []; let current = ''; let quote = false; let comment = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (comment) { if (ch === '\n') comment = false; continue; }
    if (!quote && ch === '-' && sql[i + 1] === '-') { comment = true; continue; }
    if (ch === "'") quote = !quote;
    current += ch;
    if (ch === ';' && !quote) {
      const text = current.trim();
      if (/^CREATE\s+TRIGGER/i.test(text)) {
        const bare = text.replace(/'[^']*'/g, "''");
        const opened = (bare.match(/\b(BEGIN|CASE)\b/gi) || []).length;
        const closed = (bare.match(/\bEND\b/gi) || []).length;
        if (opened > closed || !/\bEND\s*;$/i.test(bare)) continue;
      }
      out.push(text); current = '';
    }
  }
  if (current.trim()) out.push(current.trim());
  return out;
}
async function localDatabase(t) {
  const mf = new Miniflare({ modules: true, port: 0, script: 'export default { fetch() { return new Response("ok") } }', d1Databases: ['DB'] });
  const db = await mf.getD1Database('DB');
  t.after(() => mf.dispose());
  const folder = new URL('../../migrations/', import.meta.url);
  for (const file of readdirSync(folder).filter(name => name.endsWith('.sql')).sort()) {
    for (const sql of splitSql(readFileSync(new URL(file, folder), 'utf8'))) await db.prepare(sql).run();
  }
  await db.prepare(`INSERT INTO users(id,email,display_name,created_at,last_login_at) VALUES ('u','owner@example.test','Власник',1,1)`).run();
  return db;
}

const arg = (name, fallback) => (process.argv.find(item => item.startsWith(`--${name}=`)) || '').slice(name.length + 3) || fallback;
const TG_READY_SCENARIOS = arg('tg-ready', '40,200,600').split(',').map(Number);
const JSON_OUT = arg('json', '');
const NOW = Math.floor(Date.UTC(2026, 11, 12, 10, 0, 0) / 1000); // 12:00 за Києвом
const TODAY = businessDate(NOW);
const DAY = 86400;

let seedState = 20261212;
const rnd = () => { seedState = (seedState * 1664525 + 1013904223) >>> 0; return seedState / 4294967296; };
const pick = list => list[Math.floor(rnd() * list.length)];
const dayString = daysAgo => new Date((NOW - daysAgo * DAY) * 1000).toISOString().slice(0, 10);

async function flush(db, statements, size = 250) { while (statements.length) await db.batch(statements.splice(0, size)); }

// Склад черг: telegram — 3000 (1 000 «Для приєднання»: 900 у пулі без акаунта + 100 у черзі акаунта; 500 архів), WhatsApp — 600, Viber — 400.
function layout(tgReady) {
  return [
    { platform: 'telegram', counts: { ready: tgReady, to_join: 1000, archived: 500, waiting: 900, failed: 3000 - tgReady - 1000 - 500 - 900 } },
    { platform: 'whatsapp', counts: { ready: 150, to_join: 100, archived: 150, waiting: 150, failed: 50 } },
    { platform: 'viber', counts: { ready: 60, to_join: 80, archived: 150, waiting: 60, failed: 50 } },
  ];
}

async function seed(db, tgReady, withEvents) {
  await db.prepare(`INSERT INTO telegram_accounts(id,user_id,account_number,name,is_enabled,is_selected,created_at,updated_at)
    VALUES ('tg1','u',1,'Акаунт 1',1,1,1,1),('tg2','u',2,'Акаунт 2',1,0,1,1)`).run();
  const chats = [];
  let statements = [];
  let n = 0;
  for (const { platform, counts } of layout(tgReady)) {
    for (const [status, count] of Object.entries(counts)) {
      for (let i = 0; i < count; i += 1) {
        const id = `c${n}`; n += 1;
        const link = `https://example.test/${platform}/${id}`;
        const pool = platform === 'telegram' && status === 'to_join' && i < 900;
        const account = platform === 'telegram' ? (pool ? null : 'tg1') : null;
        const joined = status === 'to_join' ? null : NOW - Math.floor(rnd() * 80 * DAY) - 30 * 3600;
        const justJoined = platform === 'telegram' && status === 'ready' && i < 3;
        const snoozed = status === 'ready' && rnd() < 0.05 ? NOW + 3600 * (1 + Math.floor(rnd() * 48)) : null;
        const updated = NOW - Math.floor(rnd() * 90 * DAY);
        chats.push({ id, platform, status, account });
        statements.push(db.prepare(`INSERT INTO chats(id,user_id,platform,name,link,normalized_link,workflow_status,is_private,joined_at,snoozed_until,created_at,updated_at,telegram_account_id)
          VALUES (?1,'u',?2,?3,?4,?4,?5,0,?6,?7,?8,?9,?10)`).bind(id, platform, `Чат ${id}`, link, status, justJoined ? NOW - 3600 : joined, snoozed, updated - DAY, updated, account));
      }
    }
  }
  await flush(db, statements);

  // Профілі: ~50 % чатів поза «Для приєднання»; серед них 70 % підтверджені, 5 % із забороненим днем, 5 % — «наступна дата» у майбутньому.
  statements = [];
  for (const chat of chats.filter(item => item.status !== 'to_join')) {
    if (rnd() >= 0.5) continue;
    const confirmed = rnd() < 0.7;
    const weekdays = confirmed && rnd() < 0.05 ? '[1,2,3]' : '[]';
    const next = confirmed && rnd() < 0.05 ? dayString(-3) : null;
    statements.push(db.prepare(`INSERT INTO chat_profiles(chat_id,cadence,weekdays_json,review_status,source,updated_at,next_allowed_on)
      VALUES (?1,'any',?2,?3,'manual',1,?4)`).bind(chat.id, weekdays, confirmed ? 'confirmed' : 'draft', next));
  }
  await flush(db, statements);

  // Кандидати автопошуку: ~1 500, майже всі «target»; на ~3 % готових — «rejected» (виключає з «доступно»).
  statements = [];
  const withCandidate = chats.filter(item => item.status !== 'to_join').filter(() => rnd() < 0.45).slice(0, 1500);
  for (const [index, chat] of withCandidate.entries()) {
    const decision = chat.status === 'ready' && rnd() < 0.03 ? 'rejected' : 'target';
    statements.push(db.prepare(`INSERT INTO chat_discovery_candidates(id,user_id,platform,name,link,normalized_link,discovered_at,created_at,updated_at,decision,imported_chat_id)
      VALUES (?1,'u',?2,?1,?3,?3,1,1,?4,?5,?6)`).bind(`k${index}`, chat.platform, `https://example.test/cand/${index}`, NOW - index, decision, chat.id));
  }
  await flush(db, statements);

  // Публікації: сьогодні — 35 % готових; решта до 20 000 за 90 днів по чатах поза «Для приєднання» (унікально chat×день).
  statements = [];
  const used = new Set();
  let pubs = 0;
  const addPub = (chat, daysAgo) => {
    const day = dayString(daysAgo);
    if (used.has(`${chat.id}|${day}`)) return;
    used.add(`${chat.id}|${day}`);
    statements.push(db.prepare(`INSERT INTO chat_publications(id,user_id,chat_id,published_on,published_at,source,source_key,created_at,platform,telegram_account_id)
      VALUES (?1,'u',?2,?3,?4,'manual',?1,?4,?5,?6)`).bind(`p${pubs}`, chat.id, day, NOW - daysAgo * DAY, chat.platform, chat.platform === 'telegram' ? 'tg1' : null));
    pubs += 1;
  };
  for (const chat of chats.filter(item => item.status === 'ready')) if (rnd() < 0.35) addPub(chat, 0);
  const history = chats.filter(item => item.status !== 'to_join');
  while (pubs < 20000) addPub(pick(history), 1 + Math.floor(rnd() * 90));
  await flush(db, statements, 400);

  // Події: ~60 000 за 90 днів лише в першому сценарії (ці запити activity_events не читають; потрібні для реалістичного розміру БД).
  statements = [];
  const types = ['chat_joined', 'chat_published', 'chat_archived', 'lead_created', 'lesson_done', 'message_sent'];
  for (let i = 0; i < (withEvents ? 60000 : 0); i += 1) {
    const daysAgo = Math.floor(rnd() * 90);
    const chat = rnd() < 0.7 ? pick(history) : null;
    statements.push(db.prepare(`INSERT INTO activity_events(id,user_id,event_type,platform,chat_id,occurred_at,event_date,metadata_json,source_key)
      VALUES (?1,'u',?2,?3,?4,?5,?6,'{}',?1)`).bind(`e${i}`, pick(types), chat?.platform ?? 'telegram', chat?.id ?? null, NOW - daysAgo * DAY, dayString(daysAgo)));
    if (statements.length >= 400) await flush(db, statements, 400);
  }
  await flush(db, statements, 400);

  // Розклад Telegram: 12 слотів на сьогодні в очікуванні, прив'язані до придатних готових чатів tg1 (щоб healAndReflow не міняв нічого).
  const dayStart = NOW - 10 * 3600;
  const published = new Set([...used].filter(key => key.endsWith(`|${TODAY}`)).map(key => key.split('|')[0]));
  const slotChats = chats.filter(item => item.platform === 'telegram' && item.status === 'ready' && !published.has(item.id)).slice(3, 15);
  await flush(db, slotChats.map((chat, index) => db.prepare(`INSERT INTO telegram_schedule_slots(id,user_id,telegram_account_id,sequence,scheduled_at,chat_id,status,created_at,updated_at,version)
    VALUES (?1,'u','tg1',?2,?3,?4,'pending',1,1,0)`).bind(`s${index}`, index + 1, dayStart + 3600 * 10 + index * 600, chat.id)));
  return chats;
}

// Проксі D1: складає rows_read і запам'ятовує (sql, bind, rows_read, results) кожного виклику.
function meter(db) {
  const log = [];
  const wrap = (sql, statement, values = []) => {
    const record = async result => { log.push({ sql, values, rowsRead: result?.meta?.rows_read ?? 0, rowsReturned: result?.results?.length ?? 0 }); return result; };
    const wrapped = Object.create(statement);
    wrapped.bind = (...next) => wrap(sql, statement.bind(...next), next);
    wrapped.all = async () => record(await statement.all());
    wrapped.run = async () => record(await statement.run());
    wrapped.first = async column => { const row = (await record(await statement.all())).results[0] ?? null; return column && row ? row[column] : row; };
    return wrapped;
  };
  const proxy = new Proxy(db, { get(target, property) {
    if (property === 'prepare') return sql => wrap(sql, target.prepare(sql));
    if (property === 'batch') return async statements => (await target.batch(statements));
    const value = target[property];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  return { proxy, log };
}

async function plan(db, entry) {
  if (!/^\s*SELECT/i.test(entry.sql)) return [];
  const result = await db.prepare(`EXPLAIN QUERY PLAN ${entry.sql}`).bind(...entry.values).all();
  return result.results.map(row => row.detail);
}
const violations = lines => lines.filter(line => /^SCAN /.test(line) && !/VIRTUAL TABLE|json_each/.test(line));

async function measure(db, name, run) {
  const { proxy, log } = meter(db);
  const output = await run(proxy);
  const statements = [];
  for (const entry of log) {
    const lines = await plan(db, entry);
    statements.push({ sql: entry.sql.replace(/\s+/g, ' ').trim().slice(0, 110), rowsRead: entry.rowsRead, rowsReturned: entry.rowsReturned, plan: lines, scan: violations(lines) });
  }
  const total = statements.reduce((sum, item) => sum + item.rowsRead, 0);
  return { name, total, returned: Array.isArray(output) ? output.length : undefined, statements };
}

const report = [];
const cleanups = [];
for (const [scenarioIndex, tgReady] of TG_READY_SCENARIOS.entries()) {
  const db = await localDatabase({ after: fn => cleanups.push(fn) });
  const started = Date.now();
  const chats = await seed(db, tgReady, scenarioIndex === 0);
  const counts = await db.prepare(`SELECT (SELECT COUNT(*) FROM chats) chats,(SELECT COUNT(*) FROM chat_publications) pubs,(SELECT COUNT(*) FROM activity_events) events,
    (SELECT COUNT(*) FROM chat_publications WHERE published_on=?1) pubs_today,(SELECT COUNT(*) FROM chat_discovery_candidates) candidates`).bind(TODAY).first();
  const scenario = { tgReady, seeded: counts, seedSeconds: Math.round((Date.now() - started) / 1000), runs: [] };
  const available = (platform, accountId) => proxy => availableTodayStatement(proxy, { userId: 'u', platform, date: TODAY, accountId, now: NOW }).all().then(result => result.results);
  scenario.runs.push(await measure(db, 'availableToday telegram (/api/chats?section=available)', available('telegram', 'tg1')));
  scenario.runs.push(await measure(db, 'availableToday whatsapp', available('whatsapp', null)));
  scenario.runs.push(await measure(db, 'availableToday viber', available('viber', null)));
  scenario.runs.push(await measure(db, 'readTelegramSchedule (GET /api/telegram-schedule, 12 слотів у черзі)', async proxy => { await readTelegramSchedule(proxy, { userId: 'u', accountId: 'tg1', now: NOW, date: TODAY }); return []; }));
  // --- Прототипи варіантів (лише в scratch-БД; код застосунку не змінюється) ---
  const slotIds = (await db.prepare(`SELECT chat_id FROM telegram_schedule_slots WHERE status='pending'`).all()).results.map(row => row.chat_id);
  const sqlRun = (sql, ...values) => proxy => proxy.prepare(sql).bind(...values).all().then(result => result.results);
  // Варіант A: розклад для «Сьогодні» не читає всю чергу, а перевіряє лише чати своїх слотів за id (INDEXED BY, як вимагає CLAUDE.md).
  scenario.runs.push(await measure(db, 'ПРОТОТИП A: перевірка лише чатів слотів (12 id) замість eligibleTelegramChats', sqlRun(`SELECT c.id FROM json_each(?3) j CROSS JOIN chats c INDEXED BY sqlite_autoindex_chats_1
    WHERE c.id=j.value AND c.user_id=?1 AND c.platform='telegram' AND c.telegram_account_id=?2 AND c.workflow_status='ready'
      AND (c.snoozed_until IS NULL OR c.snoozed_until<=?4) AND (c.joined_at IS NULL OR c.joined_at+21600<=?4)
      AND NOT EXISTS(SELECT 1 FROM chat_publications p WHERE p.user_id=c.user_id AND p.chat_id=c.id AND p.published_on=?5)
      AND (${profilePublicationEligibilitySql('?5', '?6')} OR NOT EXISTS(SELECT 1 FROM chat_profiles pu WHERE pu.chat_id=c.id AND pu.review_status='confirmed'))`,
    'u', 'tg1', JSON.stringify(slotIds), NOW, TODAY, isoWeekday(TODAY))));
  // Варіант B: покривний індекс під сканування черги «Готові» (прибирає читання рядка chats на кожен чат).
  const writeCost = async label => {
    const result = await db.prepare(`UPDATE chats SET updated_at=updated_at+1 WHERE id=(SELECT id FROM chats WHERE user_id='u' AND platform='whatsapp' AND workflow_status='ready' LIMIT 1)`).run();
    return { label, rowsWritten: result.meta.rows_written };
  };
  scenario.writeBefore = await writeCost('UPDATE одного чату без прототипного індексу');
  await db.prepare(`CREATE INDEX proto_chats_ready_cover ON chats(user_id,platform,workflow_status,updated_at DESC,id,telegram_account_id,snoozed_until,joined_at,created_at,name,link)`).run();
  scenario.writeAfter = await writeCost('UPDATE одного чату з прототипним індексом');
  scenario.runs.push(await measure(db, 'ПРОТОТИП B: availableToday telegram з покривним індексом', available('telegram', 'tg1')));
  scenario.runs.push(await measure(db, 'ПРОТОТИП B: availableToday whatsapp з покривним індексом', available('whatsapp', null)));
  scenario.runs.push(await measure(db, 'ПРОТОТИП B: readTelegramSchedule (12 слотів) з покривним індексом', async proxy => { await readTelegramSchedule(proxy, { userId: 'u', accountId: 'tg1', now: NOW, date: TODAY }); return []; }));
  await db.prepare(`DROP INDEX proto_chats_ready_cover`).run();
  await db.prepare(`DELETE FROM telegram_schedule_slots`).run();
  scenario.runs.push(await measure(db, 'readTelegramSchedule без слотів у черзі', async proxy => { await readTelegramSchedule(proxy, { userId: 'u', accountId: 'tg1', now: NOW, date: TODAY }); return []; }));
  scenario.dist = (await db.prepare(`SELECT platform,workflow_status,COUNT(*) n FROM chats GROUP BY 1,2 ORDER BY 1,2`).all()).results;
  report.push(scenario);
  void chats;
}

for (const scenario of report) {
  console.log(`\nзапис: ${JSON.stringify([scenario.writeBefore, scenario.writeAfter])}`);
  console.log(`\n=== telegram ready=${scenario.tgReady} · ${JSON.stringify(scenario.seeded)} · засів ${scenario.seedSeconds} с ===`);
  for (const run of scenario.runs) {
    console.log(`\n${run.name}: rows_read=${run.total}${run.returned === undefined ? '' : ` · повернуто ${run.returned}`}`);
    for (const item of run.statements) {
      console.log(`  - ${item.rowsRead} rows · ${item.sql}${item.scan.length ? '  !!! SCAN' : ''}`);
      for (const line of item.plan) console.log(`      ${line}`);
    }
  }
}
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(report, null, 2));
for (const fn of cleanups) await fn();
process.exit(0);
