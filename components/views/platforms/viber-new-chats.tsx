'use client';

import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { playTriage } from '@/components/views/platforms/triage-flip';
import type { Chat } from '@/components/views/platforms/use-platforms';
import { DuplicateRows } from '@/components/views/platforms/duplicate-frame';

/** Viber «Для приєднання»: чат з автопошуку, який власник ще не розібрав (кандидат у стані 'review'). */
export function isUntriagedViberChat(chat: Chat) {
  return chat.platform === 'viber' && chat.status === 'to_join' && chat.discoveryDecision === 'review';
}

type Props = {
  chats: Chat[];
  renderRow: (chat: Chat, section: 'queue' | 'pool', extra?: { note?: string; triage?: boolean }) => ReactNode;
};

/**
 * ROADMAP 1e: Viber-чати, знайдені автопошуком у Telegram, розбираються вручну по одному, як Telegram «Нові чати»:
 * «+» кладе чат у звичайну чергу приєднання (автопост бере його лише після цього й після приєднання), меню — в архів.
 */
export function ViberNewChats({ chats, renderRow }: Props) {
  const ref = useRef<HTMLElement>(null);
  const key = chats.map((chat) => chat.id).join('|');
  // Після розбору чату решта рядків під'їжджає на місце прибраного.
  useLayoutEffect(() => { playTriage(ref.current); }, [key]);
  if (!chats.length) return null;
  return (
    <section ref={ref} aria-labelledby="viber-new-title" className="flex flex-col gap-2">
      <div className="flex items-baseline gap-2">
        <h3 id="viber-new-title" className="m-0 text-[15px] font-medium">Нові чати з пошуку</h3>
        <span className="font-mono text-xs tabular-nums text-ink-2">{chats.length}</span>
      </div>
      <p className="m-0 px-1 text-xs text-ink-2">Знайдені в Telegram-групах. Автопост їх не бере, поки ти не додаси чат у чергу.</p>
      <ul className="m-0 flex list-none flex-col divide-y divide-line rounded-inner border border-line bg-sunken px-3 py-0.5">
        <DuplicateRows items={chats.map((chat) => ({ value: chat, id: chat.id, dup: chat.dup }))} renderItem={(chat, note) => renderRow(chat, 'pool', { note, triage: true })} />
      </ul>
    </section>
  );
}
