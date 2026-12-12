'use client';

import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';
import { LivePaceSegment, PaceLine, PaceSegment, secondsPerChat, usePerHour } from '@/components/views/platforms/pace-control';
import { DuplicateRows } from '@/components/views/platforms/duplicate-frame';
import { useDirectionDictionary } from '@/components/views/platforms/directions-field';
import { ThreadChoiceRow } from '@/components/views/platforms/thread-choice-row';
import { PoolPanel } from '@/components/views/platforms/pool-panel';
import { usePoolPreview } from '@/components/views/platforms/use-pool-preview';
import { endingText } from '@/components/views/platforms/pool-types';
import { AutopostPanel, chatWord, type AutopostMaterialProps, type AutopostPlan, type AutopostReadiness, type TelegramThreadChoice } from '@/components/views/platforms/autopost-panel';
import type { AutopostAttentionItem, AutopostDecision, DecideOptions } from '@/components/views/platforms/autopost-attention';
import type { WhatsAppAutopostProgress } from '@/components/views/platforms/autopost-card';
import type { AutopostPlatformStatus, TelegramPace } from '@/lib/live-channel';
import { Chip } from '@/components/ui/chip';
import { AutopostSectionTitle } from '@/components/views/platforms/autopost-section';
import type { TelegramAccount } from '@/components/views/platforms/telegram-accounts';
import { humanError } from '@/components/ui/human-error';

/** Вибір робочого акаунта прямо в картці автопосту (ті самі чіпи, що в «Огляді»): з одним акаунтом нічого не показуємо. */
function AccountChips({ accounts, accountId, busy, onSelect }: { accounts: TelegramAccount[]; accountId: string | null; busy: boolean; onSelect: (id: string) => void }) {
  const enabled = accounts.filter((item) => item.enabled);
  if (enabled.length < 2) return null;
  return (
    <fieldset className="m-0 flex flex-wrap gap-2 border-0 p-0">
      <legend className="sr-only">Акаунт, з якого публікує автопост</legend>
      {enabled.map((account) => <Chip key={account.id} pressed={account.id === accountId} disabled={busy} onClick={() => onSelect(account.id)}>{account.name}<span className="font-mono text-[11px] opacity-70">#{account.number}</span></Chip>)}
    </fieldset>
  );
}

/** Прив'язка Telegram-акаунта Work OS до акаунта, залогіненого в браузері runner: автопост публікує лише з нього. */
function AccountBinding({ binding, status, busy, runnerOffline, onBind }: { binding: { bound: boolean; webUserId: string | null } | null; status: AutopostPlatformStatus | null; busy: boolean; /** Runner вимкнений: акаунт у браузері прочитати нікому. */ runnerOffline: boolean; onBind: (webUserId: string | null) => void }) {
  const identity = runnerOffline ? null : status?.identity ?? null;
  if (!binding) return null;
  if (!binding.bound) {
    // Кнопка недоступна, поки не відомо, який акаунт відкрито в браузері runner; поруч завжди видно чому.
    const why = runnerOffline
      ? 'Runner вимкнений: прив’язати акаунт можна, коли його запущено (кнопка «Запустити runner» вище).'
      : 'Чекаю, поки runner прочитає акаунт у Telegram Web: відкрий web.telegram.org у браузері runner, увійди й зачекай хвилину.';
    return (
      <div className="flex flex-col gap-2 rounded-inner border border-line p-4">
        <p className="m-0 text-sm font-medium">Акаунт Telegram у браузері ще не прив’язано</p>
        <p className="m-0 text-sm text-ink-2">Автопост перевіряє, що в Telegram Web відкрито саме цей акаунт Work OS. Увійди в нього у вкладці браузера runner і прив’яжи.</p>
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="outline" size="sm" disabled={busy || !identity} aria-describedby={identity ? undefined : 'telegram-bind-why'} onClick={() => onBind(identity)}>Прив’язати цей акаунт</Button>
          {identity ? <span className="text-xs tabular-nums text-ink-2">id {identity}</span> : <span id="telegram-bind-why" className="min-w-0 flex-1 basis-56 text-xs text-ink-2">{why}</span>}
        </div>
      </div>
    );
  }
  const other = identity !== null && identity !== binding.webUserId;
  return (
    <div className="flex flex-wrap items-center gap-3 text-sm">
      <span className={other ? 'text-hot' : 'text-ink-2'}>{other ? 'У браузері відкрито інший акаунт Telegram, не той, що прив’язано.' : 'Акаунт прив’язано до браузера runner.'}</span>
      <Button variant="ghost" size="sm" disabled={busy} onClick={() => onBind(null)}>Прибрати прив’язку</Button>
    </div>
  );
}

/** Рядок пулу текстових оголошень: скільки їх, скільки вільних сьогодні, які напрями закінчуються; «Вставити список» відкриває розбір списку. */
function PoolRow({ plan, onOpen }: { plan: AutopostPlan | null; onOpen: () => void }) {
  const pool = plan?.pool;
  const waiting = plan?.textWaiting ?? 0;
  const ending = pool ? endingText(pool) : '';
  return (
    <div className="flex flex-col gap-1.5 rounded-inner border border-line px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p className="m-0 min-w-0 flex-1 basis-52 text-sm">
          <span className="text-ink-2">Оголошення: </span>
          {pool ? (
            <>пул <span className="tabular-nums text-ink">{pool.total}</span> · вільних сьогодні <span className="tabular-nums text-ink">{pool.free}</span>{ending ? <span className="text-ink-2"> · {ending}</span> : null}</>
          ) : plan ? <span className="text-ink-2">пулу немає, працює власний текст або Бібліотека</span> : <span className="text-ink-2">рахую…</span>}
        </p>
        <Button variant="outline" size="sm" onClick={onOpen}>{pool ? 'Оновити список' : 'Вставити список'}</Button>
      </div>
      {pool && pool.free === 0 ? <p className="m-0 text-sm text-warn">Тексти на сьогодні закінчились{waiting ? ` · ${waiting} ${chatWord(waiting)} ${waiting % 10 === 1 && waiting % 100 !== 11 ? 'чекає' : 'чекають'}` : ''}</p> : waiting > 0 ? <p className="m-0 text-xs text-ink-2">Вільних текстів на сьогодні менше, ніж чатів: {waiting} {chatWord(waiting)} {waiting % 10 === 1 && waiting % 100 !== 11 ? 'чекає' : 'чекають'} на завтра.</p> : null}
    </div>
  );
}

/** Чати, чий текст із Бібліотеки не влізе в підпис до фото (понад 1024 символи): вони не входять у партію, нічого не надсилається обрізаним. */
function TooLongChats({ chats, total }: { chats: Array<{ id: string; name: string; length: number }>; total: number }) {
  if (!total) return null;
  return (
    <details className="group overflow-hidden rounded-inner border border-line">
      <summary className="flex min-h-12 cursor-pointer list-none items-center gap-3 px-4 py-2.5 text-sm hover:bg-raised [&::-webkit-details-marker]:hidden">
        <ChevronDown aria-hidden="true" strokeWidth={1.5} className="size-4 shrink-0 text-ink-2 transition-transform group-open:rotate-180" />
        <span className="min-w-0 flex-1">{total} {total % 10 === 1 && total % 100 !== 11 ? 'чат' : total % 10 >= 2 && total % 10 <= 4 && (total % 100 < 12 || total % 100 > 14) ? 'чати' : 'чатів'}: текст задовгий для підпису до фото</span>
        <span className="text-xs text-ink-3 group-open:hidden">розгорнути</span>
      </summary>
      <div className="flex flex-col gap-2 border-t border-line px-4 py-3">
        <p className="m-0 text-xs text-ink-2">Текст із Бібліотеки для цих чатів довший за 1024 символи. З фото вони не підуть, а без фото підуть; можна скоротити оголошення або прибрати фото.</p>
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {chats.map((chat) => <li key={chat.id} className="flex items-center gap-2 text-sm"><span className="min-w-0 flex-1 truncate" title={chat.name}>{chat.name}</span><span className="text-xs tabular-nums text-ink-2">{chat.length}</span></li>)}
        </ul>
      </div>
    </details>
  );
}

/**
 * «Обери гілку · N»: усі чати, для яких гілку вибирає власник, в одному місці над ходом партії (видно й під час партії, і без неї): форуми без вибраної
 * гілки й чати, що сьогодні закінчились збоєм гілки (поки прохід гілок збирає список, рядок пише «Збираю гілки…»). Гілку обирає людина, автоматично нічого
 * не вибирається; вибір гілки лише запам'ятовується в рядку, кнопка «Додати в партію» («Зберегти», коли партії немає) зберігає його назавжди й ставить чат у партію (чи лишає серед «Готових»). «Пропустити сьогодні» відкладає чат до завтра.
 */
function ThreadChoices({ choices, busy, running, onChoose, onScan, onSkip, onOpen }: {
  choices: TelegramThreadChoice[];
  busy: boolean;
  running: boolean;
  onChoose: (chatId: string, threadId: string | null, directions?: string[]) => Promise<string | null>;
  onScan: (target?: string | string[]) => void;
  onSkip: (chatId: string) => void;
  onOpen: (link: string) => void;
}) {
  // Довідник напрямків читається один раз на весь блок, а не в кожному рядку.
  const dictionary = useDirectionDictionary(choices.length > 0);
  if (!choices.length) return null;
  return (
    <section id="thread-choices" className="flex flex-col gap-3 scroll-mt-20" aria-label="Чати, для яких треба вибрати гілку">
      <AutopostSectionTitle count={choices.length} action={<Button variant="ghost" size="sm" disabled={busy} title="Відкриє ці чати й ще не перевірені чати акаунта та оновить списки гілок; місць «на годину» не займає. Поки runner вимкнений, перевірки чекають у черзі" onClick={() => onScan()}>Знайти гілки</Button>}>Обери гілку</AutopostSectionTitle>
      <p className="m-0 -mt-1 max-w-[62ch] text-xs leading-relaxed text-ink-2">У цих чатах є гілки (чи вони могли бути). Обери гілку й, за бажанням, напрямки, потім натисни «Додати в партію». Вибір зберігається назавжди. Поки гілку не збережено, чат у партію не входить.</p>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        <DuplicateRows items={choices.map((choice) => ({ value: choice, id: choice.chatId, dup: choice.dup ?? null }))} renderItem={(choice, dupNote) => (
          <ThreadChoiceRow key={choice.chatId} choice={choice} dupNote={dupNote} dictionary={dictionary} busy={busy} batchRunning={running} onChoose={onChoose} onScan={onScan} onSkip={onSkip} onOpen={onOpen} />
        )} />
      </ul>
    </section>
  );
}

/**
 * Автопублікація у Telegram через браузер: спільна картка автопосту, текст оголошення з Бібліотеки для кожного чату (як при ручній
 * публікації), темп «5 · 10 · 20 на годину», прив'язка акаунта до браузера й вибір гілок форумів.
 */
export function TelegramAutopostCard({ accountId, accounts, onSelectAccount, runnerSeen, onScanThreads, onSkipThread, onOpenChat, material, plan, onLoadPlan, runnerConnected, status, pace, progress, attention, batchNote, binding, busy, onDecide, onDecideMany, onStart, onStop, onReset, onChooseThread, onBind }: {
  /** Вибраний акаунт Telegram: для нього рахується підбір текстів пулу. */
  accountId: string | null;
  /** Акаунти Telegram: чіпи вибору робочого акаунта вгорі картки. */
  accounts: TelegramAccount[];
  onSelectAccount: (id: string) => void;
  /** Від runner приходять події (кроки, стан): він на зв'язку, навіть коли прапорець каналу ще не оновився. */
  runnerSeen: boolean;
  onScanThreads: (target?: string | string[]) => void;
  /** «Пропустити сьогодні» в блоці «Обери гілку». */
  onSkipThread: (chatId: string) => void;
  /** Відкрити чат у Telegram. */
  onOpenChat: (link: string) => void;
  /** Власні фото й текст Telegram (не спільні з WhatsApp і Viber). */
  material: AutopostMaterialProps;
  plan: AutopostPlan | null;
  onLoadPlan: () => void;
  runnerConnected: boolean | null;
  status: AutopostPlatformStatus | null;
  pace: TelegramPace | null;
  progress: WhatsAppAutopostProgress | null;
  attention: AutopostAttentionItem[];
  batchNote: string | null;
  binding: { bound: boolean; webUserId: string | null } | null;
  busy: boolean;
  onDecide: (item: AutopostAttentionItem, decision: AutopostDecision, options?: DecideOptions) => void;
  onDecideMany: (items: AutopostAttentionItem[], decision: AutopostDecision, options?: DecideOptions) => void;
  onStart: (limit: number | null, exclude: string[], perHour: number, texts: Record<string, string>) => void;
  onStop: () => void;
  onReset: () => void;
  onChooseThread: (chatId: string, threadId: string | null, directions?: string[]) => Promise<string | null>;
  onBind: (webUserId: string | null) => void;
}) {
  const [perHour, setPerHour] = usePerHour('telegram');
  const toast = useToast();
  const [poolOpen, setPoolOpen] = useState(false);
  const [sourceBusy, setSourceBusy] = useState(false);
  const preview = usePoolPreview(accountId, plan?.library ? 'telegram' : null);
  const running = progress?.running === true;
  const unbound = binding !== null && !binding.bound;
  const online = runnerConnected === true || runnerSeen;
  const runnerOffline = runnerConnected === false && !runnerSeen;
  const hasChoices = (plan?.threadChoices?.length ?? 0) > 0;
  const readiness: AutopostReadiness = runnerOffline
    ?{ tone: 'hot', text: 'Runner вимкнений. Автопост не працює, поки його не запущено.' }
    : online && status?.state === 'blocked'
      ? { tone: 'warn', text: status.text || 'Автопост Telegram на паузі.' }
      : unbound
        ? { tone: 'warn', text: 'Прив’яжи акаунт Telegram до браузера runner, щоб запустити автопост.' }
        : online
          ? { tone: 'ok', text: 'Runner підключений.' }
          : { tone: 'idle', text: 'Чекаю на зв’язок із runner на ПК…' };
  const source = plan?.source;
  // Режим публікації зберігається на сервері (один для всіх акаунтів): план і партія беруть його звідти, тож після зміни план перечитується.
  const changeSource = (mode: 'pool' | 'own' | 'library') => {
    setSourceBusy(true);
    void fetch('/api/messenger-automation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'telegram-source', mode }) })
      .then(async (response) => { if (!response.ok) { const body = await response.json().catch(() => ({})) as { error?: string }; throw new Error(body.error || 'Не вдалося змінити режим.'); } onLoadPlan(); toast.push({ message: mode === 'pool' ? 'Публікуємо тексти з пулу: кожен чат отримає свій текст.' : mode === 'library' ? 'Публікуємо оголошення Бібліотеки: кожен чат отримає підходяще з обраних.' : 'Публікуємо власне фото й текст: усі чати отримають однаковий матеріал.' }); })
      .catch((error: unknown) => toast.push({ message: humanError(error, 'Не вдалося змінити режим.') }))
      .finally(() => setSourceBusy(false));
  };

  return (
    <>
    <AutopostPanel
      platform="telegram"
      title="Автопублікація у Telegram"
      description={<><p className="m-0">Чати з черги «Для публікації» вибраного акаунта по одному: Work OS відкриває чат у Telegram Web (у чаті з гілками — вибрану гілку), вставляє текст оголошення, надсилає й перевіряє, що повідомлення з’явилось.</p><p className="m-0">Вкладка Telegram Web у браузері runner має бути відкрита й залогінена в акаунт Work OS, вибраний угорі.</p></>}
      plan={plan}
      onLoadPlan={onLoadPlan}
      secondsPerChat={secondsPerChat('telegram', perHour)}
      startNote={`${perHour} на годину, з підтвердженням`}
      readiness={readiness}
      settingsTitle="Як підготувати автопост Telegram"
      // Неприв’язаний акаунт пояснює власний блок із кнопкою нижче: довга інструкція тоді лише заважає.
      settingsOpen={!unbound && readiness.tone === 'warn'}
      settingsHelp={(
        <ol className="m-0 flex flex-col gap-1.5 pl-5">
          <li>У браузері runner відкрий web.telegram.org/a і залогінься в акаунт, який вибрано вгорі в Work OS.</li>
          <li>Прив’яжи акаунт кнопкою «Прив’язати цей акаунт» у блоці нижче (він видний, поки акаунт не прив’язано): перед кожним чатом автопост перевіряє, що відкрито саме його.</li>
          <li>Фото й текст у Telegram власні, окремі від WhatsApp і Viber (кнопка «Взяти з WhatsApp/Viber» копіює їх). У блоці «Що піде в чати» обери, що публікувати: «Пул текстів» (кожен чат отримує окремий текст за напрямом, мовою й аудиторією, за добу жоден текст не йде вдруге), «Оголошення Бібліотеки» (обрані оголошення з їхніми фото, кожен чат отримує підходяще за напрямом; вибір спільний із Viber і WhatsApp) або «Власне фото й текст» (усі чати отримують однаковий матеріал; без власного тексту береться оголошення з Бібліотеки). Вибір зберігається для всіх акаунтів Telegram і діє на нові партії. Фото необов’язкове: підпис до фото — до 1024 символів, текст без фото — до 4096.</li>
          <li>Чат у розкладі на сьогодні автопост не бере. Якщо Telegram просить зачекати, вся черга Telegram стає на паузу на вказаний час.</li>
        </ol>
      )}
      material={{ ...material, poolActive: Boolean(plan?.pool), source: source ? { mode: source.mode, poolAvailable: source.poolAvailable, ownAvailable: source.ownAvailable, busy: sourceBusy, onChange: changeSource, onOpenPool: () => setPoolOpen(true), library: plan?.library ?? null, onSelectionSaved: onLoadPlan } : undefined }}
      progress={progress}
      attention={attention}
      batchNote={batchNote}
      busy={busy}
      runnerBlocked={runnerOffline || unbound || status?.state === 'blocked' && status.reason === 'telegram_account_mismatch'}
      topSlot={(
        <div className="flex flex-col gap-3">
          {source?.mode === 'pool' ? <PoolRow plan={plan} onOpen={() => setPoolOpen(true)} /> : null}
          {unbound ? null : <AccountBinding binding={binding} status={status} busy={busy} runnerOffline={runnerOffline} onBind={onBind} />}
          {(plan?.unscanned ?? 0) > 0 && !running ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <p className="m-0 min-w-0 flex-1 basis-64 text-xs text-ink-2">{plan?.unscanned} {chatWord(plan?.unscanned ?? 0)} ще не перевірено на гілки: перед публікацією їх швидко відкриє прохід, він не займає місць «на годину». {hasChoices ? 'Можна зробити це наперед кнопкою «Знайти гілки» в блоці «Обери гілку» вище.' : 'Можна зробити це наперед.'}{runnerOffline ? ' Поки runner вимкнений, перевірки чекають у черзі.' : ''}</p>
              {hasChoices ? null : <Button variant="outline" size="sm" disabled={busy} onClick={() => onScanThreads()}>Знайти гілки</Button>}
            </div>
          ) : null}
        </div>
      )}
      // Неприв’язаний акаунт блокує автопост, тож кнопка прив’язки стоїть одразу під вибором акаунта, а не внизу картки.
      headSlot={<><AccountChips accounts={accounts} accountId={accountId} busy={busy} onSelect={onSelectAccount} />{unbound ? <AccountBinding binding={binding} status={status} busy={busy} runnerOffline={runnerOffline} onBind={onBind} /> : null}</>}
      paceSlot={<><PaceLine pace={pace} progress={progress} running={running} status={status} noun="публікація" /><LivePaceSegment platform="telegram" value={perHour} onChange={setPerHour} running={running} /></>}
      choicesSlot={<ThreadChoices choices={plan?.threadChoices ?? []} busy={busy} running={running} onChoose={onChooseThread} onScan={onScanThreads} onSkip={onSkipThread} onOpen={onOpenChat} />}
      startSlot={<PaceSegment platform="telegram" value={perHour} onChange={setPerHour} />}
      midSlot={(
        <>
          <TooLongChats chats={plan?.tooLongChats ?? []} total={plan?.tooLong ?? 0} />
        </>
      )}
      onDecide={onDecide}
      onDecideMany={onDecideMany}
      poolPreview={plan?.pool || plan?.library ? preview : undefined}
      onStart={(limit, exclude) => { onStart(limit, exclude, perHour, preview.overrides); preview.clear(); }}
      onStop={onStop}
      onReset={onReset}
    />
    <PoolPanel open={poolOpen} onOpenChange={setPoolOpen} total={source?.poolTotal ?? 0} onSaved={onLoadPlan} />
    </>
  );
}

