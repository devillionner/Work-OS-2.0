import { evaluateDiscoveryCandidate } from '../chat-discovery/domain.ts';
import { chatStateEvent, chatStateTokenSql, type ChatState } from './state.ts';

// Причини «не розібрано» — ті самі, з якими кандидат з'являється з пошуку (confirmLocalDiscoveryPreview): «Скасувати»
// після «У чергу» повертає чат у блок розбору таким, яким він був.
const UNTRIAGED_REASONS = JSON.stringify(evaluateDiscoveryCandidate({
  chatType: 'unknown', memberCount: null, topicMatch: 'match', canWrite: null, adsPolicy: 'unknown',
  activityState: 'unknown', membershipState: 'not_checked', inspectionState: 'not_checked', accessState: 'unknown', linkState: 'valid',
}).reasonCodes);

/**
 * ROADMAP 1e: розбір Viber-чатів, знайдених автопошуком. «У чергу» — рішення власника, що чат цільовий (кандидат 'target'),
 * «Скасувати» — назад у «не розібрано» ('review'). Статус чату лишається «Для приєднання»; автопост бере чат, лише коли
 * він приєднаний і кандидат 'target'.
 * Один batch: охоронний UPDATE чату (оновлює updated_at, а з ним токен стану й ревізію списку) → подія стану → кандидат.
 * Пошук кандидата — за (user_id, imported_chat_id) явно через chat_discovery_candidates_owner_imported_updated_idx;
 * кількість змін — через RETURNING (на chats є тригери).
 */
export async function triageViberDiscoveryChat(db: D1Database, input: { userId: string; chat: ChatState; qualify: boolean; now: number }) {
  const { userId, chat, qualify, now } = input;
  if (chat.platform !== 'viber' || chat.workflow_status !== 'to_join') return { ok: false, error: 'Стан чату вже змінився. Оновіть список.' };
  const from = qualify ? 'review' : 'target';
  const eventId = crypto.randomUUID();
  const [updated] = await db.batch([
    db.prepare(`UPDATE chats SET updated_at=MAX(updated_at+1,?1)
      WHERE id=?2 AND user_id=?3 AND platform='viber' AND workflow_status='to_join' AND ${chatStateTokenSql('chats')}=?4
        AND EXISTS(SELECT 1 FROM chat_discovery_candidates dc INDEXED BY chat_discovery_candidates_owner_imported_updated_idx
          WHERE dc.user_id=?3 AND dc.imported_chat_id=?2 AND dc.decision=?5)
      RETURNING id`).bind(now, chat.id, userId, chat.state_token, from),
    chatStateEvent(db, { id: eventId, userId, chatId: chat.id, action: qualify ? 'shortlist' : 'unshortlist', now, previous: chat.state_token }),
    db.prepare(`UPDATE chat_discovery_candidates INDEXED BY chat_discovery_candidates_owner_imported_updated_idx
      SET decision=?1,reason_codes_json=?2,updated_at=?3,version=version+1
      WHERE user_id=?4 AND imported_chat_id=?5 AND decision=?6
        AND EXISTS(SELECT 1 FROM activity_events e WHERE e.id=?7 AND e.user_id=?4)`)
      .bind(qualify ? 'target' : 'review', qualify ? '["operator_qualified"]' : UNTRIAGED_REASONS, now, userId, chat.id, from, eventId),
  ]);
  return updated.results.length ? { ok: true } : { ok: false, error: 'Стан чату вже змінився. Оновіть список.' };
}
