'use client';

import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ExternalLink } from 'lucide-react';
import { Panel } from '@/components/shell/panel';
import { Button } from '@/components/ui/button';
import { Checkbox, Switch } from '@/components/ui/toggle';
import { Chip } from '@/components/ui/chip';
import { Field } from '@/components/ui/field';
import { Input, Textarea } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import type { ChatProfile, ProfileCadence } from '@/lib/chats/profile';
import { PROFILE_CADENCES } from '@/lib/chats/profile';
import { createActionGate } from '@/lib/action-gate';
import { humanError } from '@/components/ui/human-error';
import { DirectionsField } from '@/components/views/platforms/directions-field';
import { PinnedAdsField } from '@/components/views/platforms/pinned-ads-field';
import { TelegramThreadField } from '@/components/views/platforms/telegram-thread-field';

export type ChatWithProfile = { id: string; name: string; link?: string; platform: string; stateToken: string; profile: ChatProfile };

const CADENCE_NAMES: Record<ProfileCadence, string> = { any: 'Будь-коли', daily: 'Щодня', several_week: 'Кілька разів на тиждень', weekly: 'Раз на тиждень', monthly: 'Раз на місяць', custom: 'Спеціальний інтервал' };
const WEEKDAYS = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Нд'];

/** Профіль і правила чату: частота, дозволені дні, напрямки. Відкривається з рядка чату. */
export function ProfilePanel({ open, chat, onClose, onSaved, onOpenChat }: { open: boolean; chat: ChatWithProfile | null; onClose: () => void; onSaved: (chatId: string, profile: ChatProfile) => void; onOpenChat?: () => void }) {
  // Кнопки живуть у липкому низі панелі (Sheet/Inspector), а стан форми — у ProfileForm: він малює їх у цей елемент порталом.
  const [footerEl, setFooterEl] = useState<HTMLElement | null>(null);
  return (
    <Panel open={open && chat !== null} onOpenChange={(next) => { if (!next) onClose(); }} footer={chat ? <div ref={setFooterEl} /> : null} title="Профіль і правила чату" subtitle="Правила публікації, частота, дозволені дні та напрямки для точного підбору оголошень.">
      {chat ? <ProfileForm key={chat.id} footerEl={footerEl} chat={chat} onClose={onClose} onSaved={onSaved} onOpenChat={onOpenChat} /> : null}
    </Panel>
  );
}

function ProfileForm({ footerEl, chat, onClose, onSaved, onOpenChat }: { footerEl: HTMLElement | null; chat: ChatWithProfile; onClose: () => void; onSaved: (chatId: string, profile: ChatProfile) => void; onOpenChat?: () => void }) {
  const [name, setName] = useState(chat.name);
  const [link, setLink] = useState(chat.link || '');
  const [language, setLanguage] = useState<'uk' | 'ru' | ''>(chat.profile.language || '');
  const [cadence, setCadence] = useState<ProfileCadence>(chat.profile.cadence || 'any');
  const [weekdays, setWeekdays] = useState<number[]>(chat.profile.weekdays || []);
  const [customIntervalDays, setCustomIntervalDays] = useState(chat.profile.customIntervalDays ? String(chat.profile.customIntervalDays) : '');
  const [nextAllowedOn, setNextAllowedOn] = useState(chat.profile.nextAllowedOn || '');
  const [directions, setDirections] = useState<string[]>(chat.profile.directions);
  // Суворі правила автопосту (3.17.0).
  const [strict, setStrict] = useState(Boolean(chat.profile.directionsStrict));
  const [pinned, setPinned] = useState<string[]>(chat.profile.pinnedAds ?? []);
  const [noPhoto, setNoPhoto] = useState(Boolean(chat.profile.noPhoto));
  const [note, setNote] = useState(chat.profile.note || '');
  const [reviewStatus, setReviewStatus] = useState<'draft' | 'confirmed'>(chat.profile.reviewStatus || 'draft');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const gate = useRef(createActionGate());

  async function save() {
    await gate.current(async () => {
      setBusy(true); setError('');
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 30_000);
      try {
        const response = await fetch('/api/chats', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
          body: JSON.stringify({
            id: chat.id, action: 'profile', stateToken: chat.stateToken,
            ...(link.trim() && link.trim() !== (chat.link || '') ? { link: link.trim() } : {}),
            profile: { name, language: language || null, cadence, weekdays, customIntervalDays: cadence === 'custom' ? Number(customIntervalDays) : null, nextAllowedOn: nextAllowedOn || null, directions, note, reviewStatus, directionsStrict: strict && directions.length > 0, pinnedAds: pinned, noPhoto },
          }),
        });
        const value: unknown = await response.json();
        if (!response.ok || !value || typeof value !== 'object' || !('profile' in value)) {
          throw new Error(value && typeof value === 'object' && 'error' in value && typeof value.error === 'string' ? value.error : 'Не вдалося зберегти профіль. Онови список і спробуй ще раз.');
        }
        // `noPhotoAuto` лишається, поки «без фото» увімкнене: позначку автоматичного виявлення сервер знімає, лише коли власник вимикає правило.
        const saved = (value as { profile: ChatProfile }).profile;
        onSaved(chat.id, { ...saved, noPhotoAuto: noPhoto && Boolean(chat.profile.noPhotoAuto) });
        onClose();
      } catch (reason) {
        setError(humanError(reason, 'Не вдалося зберегти профіль. Перевір з’єднання та спробуй ще раз.'));
      } finally { clearTimeout(timeout); setBusy(false); }
    });
  }

  const toggleDay = (day: number) => { if (!busy) setWeekdays((current) => (current.includes(day) ? current.filter((value) => value !== day) : [...current, day].sort())); };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-start justify-between gap-3 rounded-inner border border-line bg-sunken px-4 py-3">
        <div className="min-w-0">
          <p className="m-0 truncate text-sm font-medium">{chat.name}</p>
          <p className="m-0 break-all font-mono text-[11px] text-ink-2">{chat.link}</p>
        </div>
        <Button variant="outline" size="sm" disabled={busy} onClick={onOpenChat}><ExternalLink aria-hidden="true" strokeWidth={1.5} />Відкрити</Button>
      </div>
      {error ? <p role="alert" className="m-0 text-sm text-hot">{error}</p> : null}
      <Field label="Назва чату" htmlFor="chat-profile-name"><Input id="chat-profile-name" value={name} maxLength={180} disabled={busy} placeholder="Актуальна назва чату" onChange={(event) => setName(event.target.value)} /></Field>
      <Field label="Посилання" htmlFor="chat-profile-link">
        <Input id="chat-profile-link" value={link} maxLength={300} disabled={busy} inputMode="url" placeholder="https://t.me/…" onChange={(event) => setLink(event.target.value)} />
        <span className="mt-1 block text-xs text-ink-2">Міняй, лише коли адміни перенесли адресу: історія чату лишається, а форум і гілки автопост прочитає заново.</span>
      </Field>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label="Мова публікації" htmlFor="chat-profile-language">
          <Select id="chat-profile-language" value={language} disabled={busy} onChange={(event) => setLanguage(event.target.value as 'uk' | 'ru' | '')}>
            <option value="">Не визначено</option><option value="uk">Українська</option><option value="ru">Російська</option>
          </Select>
        </Field>
        <Field label="Частота публікації" htmlFor="chat-profile-cadence">
          <Select id="chat-profile-cadence" value={cadence} disabled={busy} onChange={(event) => setCadence(event.target.value as ProfileCadence)}>
            {PROFILE_CADENCES.map((value) => <option key={value} value={value}>{CADENCE_NAMES[value]}</option>)}
          </Select>
        </Field>
        {cadence === 'custom' ? <Field label="Інтервал, днів" htmlFor="chat-profile-custom-interval"><Input id="chat-profile-custom-interval" type="number" min={1} max={3650} value={customIntervalDays} disabled={busy} placeholder="Наприклад, 14" onChange={(event) => setCustomIntervalDays(event.target.value)} /></Field> : null}
        <Field label="Наступна дозволена дата" htmlFor="chat-profile-next-allowed"><Input id="chat-profile-next-allowed" type="date" value={nextAllowedOn} disabled={busy} onChange={(event) => setNextAllowedOn(event.target.value)} /></Field>
      </div>
      {chat.platform === 'telegram' ? <TelegramThreadField chatId={chat.id} disabled={busy} /> : null}
      <fieldset disabled={busy} className="m-0 flex flex-col gap-2 border-0 p-0">
        <legend className="mb-2 p-0 text-xs font-medium text-ink-2">Дозволені дні тижня</legend>
        <div className="flex flex-wrap gap-2">{WEEKDAYS.map((day, index) => <Chip key={day} pressed={weekdays.includes(index + 1)} onClick={() => toggleDay(index + 1)}>{day}</Chip>)}</div>
      </fieldset>
      <Field label="Цільові напрямки" htmlFor="chat-profile-directions"><DirectionsField id="chat-profile-directions" values={directions} onChange={setDirections} disabled={busy} /></Field>
      <label className="flex items-start gap-3 rounded-inner border border-line px-4 py-3">
        <Switch checked={strict && directions.length > 0} disabled={busy || directions.length === 0} onCheckedChange={setStrict} aria-label="Публікувати лише ці напрямки" />
        <span className="min-w-0"><strong className="block text-sm font-medium">Публікувати лише ці напрямки</strong><span className="block text-xs text-ink-2">{directions.length ? 'Чат отримує тільки оголошення цих напрямів; інший не підставляється. Нічого підходящого немає: чат не публікується сьогодні й стоїть у групі «Немає оголошення свого напряму».' : 'Спершу обери «Цільові напрямки».'}</span></span>
      </label>
      <Field label="Лише ці оголошення" htmlFor="chat-profile-pinned">
        <PinnedAdsField id="chat-profile-pinned" platform={chat.platform} values={pinned} onChange={setPinned} disabled={busy} />
        <span className="mt-1 block text-xs text-ink-2">{pinned.length ? 'Чат отримує лише ці оголошення по черзі; це сильніше за напрямки.' : 'Необов’язково: закріпи конкретні оголошення Бібліотеки (у Telegram і тексти пулу).'}</span>
      </Field>
      <label className="flex items-start gap-3 rounded-inner border border-line px-4 py-3">
        <Switch checked={noPhoto} disabled={busy} onCheckedChange={setNoPhoto} aria-label="Без фото (лише текст)" />
        <span className="min-w-0"><strong className="block text-sm font-medium">Без фото (лише текст)</strong><span className="block text-xs text-ink-2">Для цього чату автопост завжди надсилає лише текст, на всіх платформах.{chat.profile.noPhotoAuto && noPhoto ? ' Виявлено автоматично: Telegram не дозволяє медіа в цьому чаті.' : ''}</span></span>
      </label>
      <Field label="Нотатка про правила" htmlFor="chat-profile-note"><Textarea id="chat-profile-note" rows={3} maxLength={1000} value={note} disabled={busy} placeholder="Коли краще публікувати, суворість адмінів, додаткові вимоги…" onChange={(event) => setNote(event.target.value)} /></Field>
      <label className="flex items-start gap-3 rounded-inner border border-line px-4 py-3">
        <Checkbox checked={reviewStatus === 'confirmed'} disabled={busy} onCheckedChange={(checked) => setReviewStatus(checked ? 'confirmed' : 'draft')} aria-label="Правила чату перевірені" />
        <span className="min-w-0"><strong className="block text-sm font-medium">Правила чату перевірені</strong><span className="block text-xs text-ink-2">Чат перейде з «Уточнити профіль» у повноцінний робочий статус.</span></span>
      </label>
      {footerEl ? createPortal(
        <div className="grid grid-cols-2 gap-2">
          <Button variant="ghost" className="w-full" disabled={busy} onClick={onClose}>Скасувати</Button>
          <Button variant="action" className="w-full" busy={busy} disabled={!name.trim()} onClick={() => void save()}><Check aria-hidden="true" strokeWidth={1.5} />{busy ? 'Зберігаємо…' : 'Зберегти профіль'}</Button>
        </div>,
        footerEl,
      ) : null}
    </div>
  );
}
