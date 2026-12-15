'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Plus, Search } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useCommand } from '@/components/shell/command-bus';
import { useSearchIndex, type SearchItem } from '@/components/shell/search-index';
import { useShell } from '@/components/shell/shell-context';
import { DESKTOP, useMediaQuery } from '@/components/shell/use-media';
import { TopbarControls, useViewActive } from '@/components/shell/view-pane';
import { Button } from '@/components/ui/button';
import { Chip } from '@/components/ui/chip';
import { ConfirmDialog } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Ghost } from '@/components/ui/ghost';
import { Hint } from '@/components/ui/hint';
import { SearchField } from '@/components/ui/search-field';
import { Segmented } from '@/components/ui/segmented';
import { Surface } from '@/components/ui/surface';
import { useToast } from '@/components/ui/toast';
import { AccountsCard } from '@/components/views/platforms/accounts-card';
import { ArchiveReasonDialog, JOIN_FAILED_REASON } from '@/components/views/platforms/archive-reason-dialog';
import { AutopostCard } from '@/components/views/platforms/autopost-card';
import { ViberAutopostCard } from '@/components/views/platforms/viber-autopost-card';
import { TelegramAutopostCard } from '@/components/views/platforms/telegram-autopost-card';
import { BulkPanel } from '@/components/views/platforms/bulk-panel';
import { ChatHistoryPanel } from '@/components/views/platforms/chat-history-panel';
import { ChatRow } from '@/components/views/platforms/chat-row';
import { DuplicateActionsProvider, DuplicateRows } from '@/components/views/platforms/duplicate-frame';
import { ReadyGroups, type RowExtra } from '@/components/views/platforms/ready-groups';
import { DiscoveryPanel } from '@/components/views/platforms/discovery-panel';
import { JoinSections } from '@/components/views/platforms/join-sections';
import { ViberNewChats, isUntriagedViberChat } from '@/components/views/platforms/viber-new-chats';
import { JoinBlocksList } from '@/components/views/platforms/join-blocks';
import { DuplicatesPanel } from '@/components/views/platforms/duplicates-panel';
import { PlatformOverview } from '@/components/views/platforms/overview';
import { ProfilePanel, type ChatWithProfile } from '@/components/views/platforms/profile-panel';
import { PublishPanel } from '@/components/views/platforms/publish-panel';
import { ScheduleTab } from '@/components/views/platforms/schedule-tab';
import { SelectedChats } from '@/components/views/platforms/selected-chats';
import { SelectedListPicker } from '@/components/views/platforms/selected-list-picker';
import { usePlatforms, PLATFORMS, QUEUES, type Chat, openNativeChat } from '@/components/views/platforms/use-platforms';
import { WaitingCheckCard } from '@/components/views/platforms/waiting-check-card';
import { getLatestStep, requestRunnerCheck } from '@/lib/live-channel';
import { businessDate } from '@/lib/business-time';
import { AutopostStrip } from '@/components/views/platforms/autopost-strip';
import { useColumnScroll } from '@/components/views/platforms/use-column-scroll';

type Zone = 'overview' | 'schedule' | 'autopost' | 'quick';
type PhoneSection = 'chats' | Zone;
const PAGE = 50;
const PHONE_SECTIONS: readonly PhoneSection[] = ['chats', 'overview', 'schedule', 'autopost', 'quick'];

/** Розділ телефона, обраний власником, пам'ятається в межах сеансу на 10 хв (як вигляд платформи в `use-platforms.ts`). */
const PHONE_SECTION_KEY = 'work-os:platforms-phone-section';
const PHONE_SECTION_TTL_MS = 10 * 60 * 1000;
function readPhoneSection(): PhoneSection | null {
  try {
    const value = JSON.parse(window.sessionStorage.getItem(PHONE_SECTION_KEY) || 'null') as { section?: unknown; savedAt?: unknown } | null;
    if (!value || typeof value.savedAt !== 'number' || Date.now() - value.savedAt > PHONE_SECTION_TTL_MS) return null;
    return PHONE_SECTIONS.includes(value.section as PhoneSection) ? value.section as PhoneSection : null;
  } catch { return null; }
}
function writePhoneSection(section: PhoneSection) { try { window.sessionStorage.setItem(PHONE_SECTION_KEY, JSON.stringify({ section, savedAt: Date.now() })); } catch { /* вибір діє до перезавантаження */ } }
/** Свіжий крок автопосту платформи з live-каналу (партія йде просто зараз). */
const STEP_FRESH_MS = 5 * 60_000;

/**
 * «Платформи»: ліворуч платформа, черги, пошук і список чатів; праворуч робоча зона платформи
 * (Огляд · Розклад · Автопост · Швидкий режим). Профіль, публікація й історія чату — в Inspector.
 */
export default function PlatformsView() {
  const { snapshot, syncRevision, navigate } = useShell();
  const active = useViewActive();
  const desktop = useMediaQuery(DESKTOP);
  const toast = useToast();
  const p = usePlatforms({ enabledPlatforms: snapshot.enabledPlatforms, syncRevision, businessDate: snapshot.today, active });
  const [zone, setZone] = useState<Zone>('overview');
  const [phoneSection, setPhoneSection] = useState<PhoneSection>('chats');
  // Вибір розділу на телефоні власником: пам'ятається (10 хв) і має перевагу над автоматичним відкриттям «Автопосту».
  const choosePhoneSection = (value: PhoneSection) => { setPhoneSection(value); writePhoneSection(value); };
  const restoredPhone = useRef(false);
  useEffect(() => {
    if (restoredPhone.current) return;
    restoredPhone.current = true;
    const saved = readPhoneSection();
    if (saved) queueMicrotask(() => setPhoneSection(saved));
  }, []);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [deleteListId, setDeleteListId] = useState<string | null>(null);
  const [discoveryOpen, setDiscoveryOpen] = useState(false);
  const [duplicatesOpen, setDuplicatesOpen] = useState(false);
  const [profileChat, setProfileChat] = useState<Chat | null>(null);
  const [historyChat, setHistoryChat] = useState<Chat | null>(null);
  const [publishChat, setPublishChat] = useState<Chat | null>(null);
  // Гортання колонок на ПК: функції з хуків нижче, щоб команди могли їх викликати.
  const [jump, setJump] = useState<{ side: 'left' | 'right'; id: number } | null>(null);
  const [focusSection, setFocusSection] = useState<{ id: string; key: number } | null>(null);

  useCommand('chats:add', () => setBulkOpen(true));
  useCommand('chats:discover', () => { if (p.availablePlatforms.some((item) => item.key === 'whatsapp')) p.selectPlatform('whatsapp'); setDiscoveryOpen(true); });
  useCommand('platforms:queue', (payload) => {
    const target = payload as { platform?: string; queue?: string } | undefined;
    const platformKey = p.availablePlatforms.find((item) => item.key === target?.platform)?.key;
    const queueKey = QUEUES.find((item) => item.key === target?.queue)?.key;
    if (platformKey) p.selectPlatform(platformKey);
    if (queueKey) p.selectQueue(queueKey);
    // Перехід із картки веде на початок черги, а не на місце, де її лишили.
    setJump({ side: 'left', id: Date.now() });
  });
  useCommand('platforms:autopost', (payload) => {
    const target = payload as { platform?: string; section?: string } | undefined;
    const platformKey = p.availablePlatforms.find((item) => item.key === target?.platform)?.key;
    if (platformKey) p.selectPlatform(platformKey);
    setZone('autopost'); choosePhoneSection('autopost');
    setJump({ side: 'right', id: Date.now() });
    // Лічильник «Обери гілку · N» з «Сьогодні» веде прямо до блоку (він з'являється після завантаження плану); «рішення» з рядка стану — до «Потребують рішення».
    if (target?.section === 'thread-choices') setFocusSection({ id: 'thread-choices', key: Date.now() });
    if (target?.section === 'decisions') setFocusSection({ id: 'autopost-decisions', key: Date.now() });
  });
  useCommand('platforms:telegram-schedule', () => { p.selectPlatform('telegram'); setZone('schedule'); setPhoneSection('schedule'); });

  const { platform, queue, data } = p;
  const readyPlan = platform === 'viber' ? p.autopostPlans.viber : platform === 'whatsapp' ? p.autopostPlans.whatsapp : null;
  // Групи з плану — коли в списку всі чати черги без пошуку; у пошуку чи Telegram групи складаються з показаних рядків.
  // Telegram: план по вибраному акаунту дає групи «Вибрати гілку» і «У розкладі»; «Огляд» лишається на власних числах Telegram.
  const telegramPlan = platform === 'telegram' && p.autopostPlans.telegram?.accountId === p.accountId ? p.autopostPlans.telegram : null;
  const groupSource = readyPlan ?? telegramPlan;
  const groupedComplete = Boolean(groupSource) && queue === 'ready' && p.search.trim() === '' && Boolean(data) && (data?.chats.length ?? 0) >= (data?.total ?? 0);
  const groupedPlan = groupSource && p.search.trim() === '' ? groupSource : null;
  // «Готові» з плану автопосту: ті самі чати, що в групі «Готові» списку й у партії; решта доступних лишається в списку вручну.
  const readyOnly = <T extends { id?: string }>(items: T[] | null): T[] | null => (items && readyPlan ? items.filter((item) => item.id && readyPlan.buckets[item.id] === 'ready') : items);
  const zones = useMemo<Array<{ value: Zone; label: string }>>(() => {
    const list: Array<{ value: Zone; label: string }> = [{ value: 'overview', label: 'Огляд' }];
    if (platform === 'telegram') list.push({ value: 'schedule', label: 'Розклад' }, { value: 'autopost', label: 'Автопост' });
    if (platform === 'whatsapp') list.push({ value: 'autopost', label: 'Автопост' });
    if (platform === 'viber') list.push({ value: 'autopost', label: 'Автопост' }, { value: 'quick', label: 'Швидкий режим' });
    return list;
  }, [platform]);
  const currentZone: Zone = zones.some((item) => item.value === zone) ? zone : 'overview';
  const enabledKeys = useMemo(() => p.availablePlatforms.map((item) => item.key as string), [p.availablePlatforms]);
  const [leftRef, scrollLeftTo] = useColumnScroll(`${platform}:${queue}:${p.selected.listId ?? ''}`, active && desktop);
  const [rightRef, scrollRightTo, scrollRightToNode] = useColumnScroll(`${platform}:${platform === 'telegram' && queue === 'selected' ? `selected:${p.selected.listId ?? ''}` : currentZone}`, active && desktop);
  useEffect(() => {
    if (!focusSection) return;
    const timer = window.setTimeout(() => { const node = document.getElementById(focusSection.id); if (!node) return; if (desktop) scrollRightToNode(node); else node.scrollIntoView({ block: 'start' }); }, 500);
    return () => window.clearTimeout(timer);
  }, [focusSection, desktop, scrollRightToNode]);
  useEffect(() => {
    if (!jump) return undefined;
    const frame = window.requestAnimationFrame(() => (jump.side === 'left' ? scrollLeftTo : scrollRightTo)(0));
    return () => window.cancelAnimationFrame(frame);
  }, [jump, scrollLeftTo, scrollRightTo]);
  const phoneCurrent: PhoneSection = phoneSection === 'chats' || zones.some((item) => item.value === phoneSection) ? phoneSection : 'chats';
  // Картка автопосту відкрита (дія власника): runner один раз перевіряє середовище, бо в простої він мовчить.
  const autopostOpen = currentZone === 'autopost' && (desktop || phoneCurrent === 'autopost');
  useEffect(() => { if (active && autopostOpen) requestRunnerCheck(); }, [active, autopostOpen, platform]);
  // Телефон: поки партія показаної платформи йде (прогрес чи свіжий крок із live-каналу), розділ відкривається одразу на «Автопості»,
  // якщо власник за останні 10 хв сам не обрав інший розділ. Один раз на платформу, далі вибір лишається за людиною.
  const shownProgress = platform === 'viber' ? p.viberProgress : platform === 'whatsapp' ? p.whatsappProgress : platform === 'telegram' ? p.telegramProgress : null;
  const batchRunningHere = shownProgress?.running === true;
  const hasAutopostZone = zones.some((item) => item.value === 'autopost');
  const autoOpened = useRef<string | null>(null);
  useEffect(() => {
    if (desktop || !active || !hasAutopostZone || autoOpened.current === platform) return;
    const step = getLatestStep(platform);
    const fresh = Boolean(step && Date.now() - step.at < STEP_FRESH_MS);
    if (!batchRunningHere && !fresh) return;
    autoOpened.current = platform;
    if (readPhoneSection()) return;
    queueMicrotask(() => setPhoneSection('autopost'));
  }, [desktop, active, hasAutopostZone, platform, batchRunningHere]);

  const searchItems = useMemo<SearchItem[]>(() => (data?.chats ?? []).map((chat) => ({
    id: `chat:${chat.id}`, group: 'Чати', label: chat.name, hint: `${chat.platform}`, run: () => { navigate('platforms'); p.selectPlatform(chat.platform); p.setSearch(chat.name); },
  })), [data, navigate, p]);
  useSearchIndex('platforms', searchItems);

  const profileSource: ChatWithProfile | null = profileChat ? { id: profileChat.id, name: profileChat.name, link: profileChat.link, platform: profileChat.platform, stateToken: profileChat.stateToken, profile: profileChat.profile } : null;
  const queueMode = queue === 'ready' && (platform === 'whatsapp' || platform === 'viber');
  const publishQuick = p.quickPublishMode && (publishChat?.platform === 'whatsapp' || publishChat?.platform === 'viber');
  const profileSummary = data?.profileCounts[queue];

  const publishAct = async ({ advertisementId, language }: { advertisementId: string | null; language: 'uk' | 'ru' | null }) => {
    if (!publishChat) return false;
    const quick = p.quickPublishMode && (publishChat.platform === 'whatsapp' || publishChat.platform === 'viber');
    const result = await p.act(publishChat, 'published', { advertisementId, language, quick }, { action: 'undo_published', label: 'Публікацію можна скасувати протягом 8 секунд.' });
    if (!result.ok) {
      if (result.refresh) { setPublishChat(null); toast.push({ message: `${result.error} Список уже оновлено — відкрий актуальний чат повторно.`, tone: 'hot' }); return false; }
      throw new Error(result.error);
    }
    if (quick && advertisementId && !p.quickAdvertisementId) { p.setQuickAdvertisementId(advertisementId); toast.push({ message: 'Матеріал швидкого режиму зафіксовано. Матеріал серії лишиться обраним.' }); }
    return true;
  };

  const overview = (
    <div className="flex flex-col gap-4">
      {data ? <PlatformOverview pace={data.publicationPace} platformLabel={PLATFORMS.find((item) => item.key === platform)?.label} available={queue === 'ready' ? readyOnly(p.availableToday ?? null) : undefined} availableLabel={readyPlan ? 'Готові для публікації' : undefined} availableCount={readyPlan ? readyPlan.ready : undefined} loadAvailable={readyPlan ? async () => readyOnly(await p.loadAvailable()) ?? [] : p.loadAvailable} joined={data.joinedToday} published={data.publishedToday} /> : p.error ? <EmptyState text="Не вдалося завантажити огляд платформи." action={<Button variant="outline" size="sm" onClick={() => void p.reload()}>Спробувати ще раз</Button>} /> : <div className="grid gap-3 @xl:grid-cols-2 @4xl:grid-cols-3">{[0, 1, 2].map((item) => <Ghost key={item} className="h-32 rounded-card" />)}</div>}
      {platform === 'telegram' ? <AccountsCard accounts={p.accounts} accountId={p.accountId} activeAccount={p.activeAccount} breakSeconds={p.breakSeconds} busy={p.busy !== null} onAction={p.accountAction} /> : null}
      {platform === 'whatsapp' ? <WaitingCheckCard view={p.waitingCheckView} nowSeconds={Math.floor(p.clock / 1000)} busy={p.busy !== null} onAction={(action) => void p.changeWaitingCheck(action)} onConnect={() => void p.connectWaitingCheckRunner()} onProblemAction={(problem, action) => void p.resolveWaitingProblem(problem, action)} /> : null}
    </div>
  );

  const quick = (
    <Surface variant="glass" radius="card" className="flex flex-col gap-4 p-5 sm:p-6" aria-labelledby="quick-title">
      <div>
        <h2 id="quick-title" className="m-0 text-[17px] font-medium">Швидкий режим Viber</h2>
        <p className="m-0 mt-1 max-w-[62ch] text-sm text-ink-2">Один матеріал для серії чатів; кожну публікацію підтверджуєш вручну.</p>
      </div>
      <p className="m-0 text-sm text-ink-2">{p.quickPublishMode ? (p.quickAdvertisementId ? 'Матеріал серії вже зафіксовано. Підтверджуй лише фактично зроблені публікації.' : 'Обери матеріал у першому чаті — далі він лишатиметься для серії.') : 'Швидкий режим вимкнено.'}</p>
      <Button variant={p.quickPublishMode ? 'outline' : 'action'} className="self-start" disabled={p.busy !== null} onClick={() => { p.setQuickPublishMode(!p.quickPublishMode); if (p.quickPublishMode) p.setQuickAdvertisementId(null); p.selectQueue('ready'); }}>{p.quickPublishMode ? 'Завершити швидкий режим' : 'Увімкнути швидкий режим'}</Button>
    </Surface>
  );

  const zoneContent = (value: Zone) => {
    if (queue === 'selected' && platform === 'telegram' && value === 'overview') return null;
    if (value === 'autopost' && platform === 'telegram') return <TelegramAutopostCard accountId={p.accountId} accounts={p.accounts} onSelectAccount={(id) => void p.accountAction('select', id)} runnerSeen={p.telegramRunnerSeen} onScanThreads={(target) => void p.scanTelegramThreads(target)} onSkipThread={(chatId) => void p.skipThreadChoice(chatId)} onOpenChat={(link) => openNativeChat('telegram', link)} material={{ image: p.telegramImage, imageLoaded: p.telegramMaterialLoaded, caption: p.telegramCaption, captionLoaded: p.telegramMaterialLoaded, direction: p.telegramCaptionDirection, onDirectionChange: p.setTelegramCaptionDirection, onCaptionChange: p.setTelegramCaption, onUploadImage: (file: File) => void p.uploadTelegramImage(file), onRemoveImage: () => void p.removeTelegramImage(), onSaveCaption: () => void p.saveTelegramCaption(), onClearCaption: () => void p.clearTelegramCaption(), scope: 'telegram', onCopyFromShared: () => void p.copyTelegramMaterialFromShared() }} plan={telegramPlan} onLoadPlan={p.loadAutopostPlan} runnerConnected={p.liveStatus.connected ? p.liveStatus.runnerConnected : null} status={p.telegramAutopostStatus} pace={p.telegramPace} progress={p.telegramProgress} attention={p.autopostAttention} batchNote={p.telegramBatchNote} binding={p.telegramAccountBinding} busy={p.busy !== null} onDecide={p.decideAutopost} onDecideMany={p.decideAutopostMany} onStart={(limit, exclude, perHour, texts) => void p.startTelegramAutopostBatch(limit, exclude, perHour, texts)} onStop={() => void p.stopTelegramAutopostBatch()} onReset={() => void p.resetTelegramAutopostQueue()} onChooseThread={(chatId, threadId, directions) => p.chooseTelegramThread(chatId, threadId, directions)} onBind={(webUserId) => void p.bindTelegramAccount(webUserId)} />;
    if (value === 'schedule' && p.accountId) return <ScheduleTab key={p.accountId} accountId={p.accountId} />;
    if (value === 'schedule') return <EmptyState text="Додай або увімкни Telegram-акаунт, щоб побачити розклад." />;
    const material = { image: p.whatsappImage, imageLoaded: p.whatsappImageLoaded, caption: p.whatsappCaption, captionLoaded: p.whatsappCaptionLoaded, direction: p.whatsappCaptionDirection, onDirectionChange: p.setWhatsappCaptionDirection, onCaptionChange: p.setWhatsappCaption, onUploadImage: (file: File) => void p.uploadWhatsAppAutopostImage(file), onRemoveImage: () => void p.removeWhatsAppAutopostImage(), onSaveCaption: () => void p.saveWhatsAppAutopostCaption(), onClearCaption: () => void p.clearWhatsAppAutopostCaption() };
    const runnerConnected = p.liveStatus.connected ? p.liveStatus.runnerConnected : null;
    if (value === 'autopost' && platform === 'viber') return <ViberAutopostCard pace={p.viberPace} material={material} plan={p.autopostPlans.viber} onLoadPlan={p.loadAutopostPlan} progress={p.viberProgress} attention={p.autopostAttention} batchNote={p.viberBatchNote} status={p.viberStatus} runnerConnected={runnerConnected} busy={p.busy !== null} onDecide={p.decideAutopost} onDecideMany={p.decideAutopostMany} onStart={(limit, exclude, perHour, texts) => void p.startViberAutopostBatch(limit, exclude, perHour, texts)} onStop={() => void p.stopViberAutopostBatch()} onReset={() => void p.resetViberAutopostQueue()} />;
    if (value === 'autopost') return <AutopostCard pace={p.whatsappPace} material={material} status={p.whatsappAutopostStatus} busy={p.busy !== null} plan={p.autopostPlans.whatsapp} onLoadPlan={p.loadAutopostPlan} runnerConnected={runnerConnected} progress={p.whatsappProgress} attention={p.autopostAttention} batchNote={p.whatsappBatchNote} onDecide={p.decideAutopost} onDecideMany={p.decideAutopostMany} onStart={(limit, exclude, perHour, texts) => void p.startWhatsAppAutopostBatch(limit, exclude, perHour, texts)} onStop={() => void p.stopWhatsAppAutopostBatch()} onReset={() => void p.resetWhatsAppAutopostQueue()} />;
    if (value === 'quick') return quick;
    return overview;
  };

  const selectedList = p.selected.lists.find((item) => item.id === p.selected.listId);
  const deleteList = p.selected.lists.find((item) => item.id === deleteListId);

  const selectedBlock = platform === 'telegram' && queue === 'selected' ? (
    <Surface variant="glass" radius="card">
      <SelectedChats
        key={p.selected.listId ?? 'none'}
        view={p.selected.view}
        loading={!p.selected.view && !p.selected.failed}
        accounts={p.accounts}
        accountId={p.requestAccountId}
        listId={p.selected.listId ?? ''}
        listName={selectedList?.name ?? 'Відібрані'}
        onImported={(next) => p.selected.replaceView(next)}
        onDismiss={p.selected.dismiss}
        onOpenQueue={() => p.selectQueue('to_join')}
        onAdded={(link, status, chatAccountId, added) => {
          p.selected.setView((current) => ({ ...current, items: current.items.map((item) => (item.link === link ? { ...item, status, accountId: chatAccountId } : item)) }));
          p.invalidateQueueCache('telegram');
          const scope = `telegram:${p.requestAccountId || ''}`;
          if (added) p.setCountsByScope((current) => (current[scope] ? { ...current, [scope]: { ...current[scope], to_join: (current[scope].to_join || 0) + 1 } } : current));
        }}
        onBulkAdded={(links) => {
          const added = new Set(links);
          p.selected.setView((current) => ({ ...current, items: current.items.map((item) => (added.has(item.link) ? { ...item, status: 'to_join', accountId: p.requestAccountId } : item)) }));
          p.invalidateQueueCache('telegram');
          const scope = `telegram:${p.requestAccountId || ''}`;
          if (links.length) p.setCountsByScope((current) => (current[scope] ? { ...current, [scope]: { ...current[scope], to_join: (current[scope].to_join || 0) + links.length } } : current));
        }}
      />
    </Surface>
  ) : null;

  const [triaged, setTriaged] = useState<ReadonlySet<string>>(() => new Set());
  const joinSplit = platform === 'telegram' && queue === 'to_join' && data?.candidates !== undefined;
  // Viber «Для приєднання» (ROADMAP 1e): нерозібрані чати з автопошуку — окремим блоком розбору над звичайним списком.
  const viberSplit = platform === 'viber' && queue === 'to_join';
  const viberNew = viberSplit && data ? data.chats.filter((chat) => isUntriagedViberChat(chat) && !triaged.has(chat.id)) : [];
  const listChats = viberSplit && data ? data.chats.filter((chat) => !isUntriagedViberChat(chat)) : (data?.chats ?? []);
  // WhatsApp і Viber «Для приєднання» блоками по 30 (Telegram — у JoinSections): уся черга, без пошуку й сторінок.
  const blockQueue = (platform === 'whatsapp' || platform === 'viber') && queue === 'to_join' && !p.search && p.offset === 0;
  // Архівація з причиною: той самий запит і ті самі 8 с на «Скасувати» для вікна причин і для меню рядка розбору.
  const archiveWithReason = (chat: Chat, reason: string, light = false) => p.act(chat, chat.status === 'to_join' && reason === JOIN_FAILED_REASON ? 'failed' : 'archive', { reason }, { action: 'restore', label: `В архів: ${reason.toLowerCase()}. Можна скасувати протягом 8 секунд.`, ...(chat.platform === 'telegram' && chat.status === 'to_join' && chat.telegramAccountId === null ? { extra: { toPool: true } } : {}) }, { light });
  // Розбір «Нових чатів»: рядок зникає одразу, запити йдуть у фоні по черзі (дії сторінки виконуються по одній),
  // кнопки інших рядків не блокуються. Після відповіді список уже перечитано; при помилці рядок повертається.
  const [customArchive, setCustomArchive] = useState<Chat | null>(null);
  const triageChain = useRef<Promise<unknown>>(Promise.resolve());
  const triage = (chat: Chat, run: () => Promise<{ ok: boolean; error?: string }>) => {
    setTriaged((current) => new Set(current).add(chat.id));
    triageChain.current = triageChain.current.then(run).then((result) => {
      if (!result.ok && result.error) toast.push({ message: result.error, tone: 'hot' });
    }).catch(() => undefined).finally(() => {
      setTriaged((current) => { const next = new Set(current); next.delete(chat.id); return next; });
    });
  };
  const renderRow = (chat: Chat, section?: 'queue' | 'pool', extra?: RowExtra) => (
    <ChatRow
      key={chat.id}
      chat={chat}
      queue={queue}
      section={section}
      clock={p.clock}
      busy={extra?.triage ? false : p.busy !== null}
      lastOpened={p.lastOpenedByPlatform[platform] === chat.id}
      accounts={p.accounts}
      whatsappAutopostReady={p.whatsappImageLoaded && Boolean(p.whatsappImage)}
      onAct={(target, action, extra, undo) => void p.act(target, action, extra, undo, { light: joinSplit })}
      onShortlist={(target) => (extra?.triage ? triage(target, () => p.shortlistChat(target, true)) : void p.shortlistChat(target))}
      onUnshortlist={(target) => void p.unshortlistChat(target)}
      onPublish={setPublishChat}
      onProfile={setProfileChat}
      onHistory={setHistoryChat}
      onArchive={p.setArchiveChat}
      onOpen={p.openChat}
      onReturn={p.returnToQueue}
      onDelete={p.setDeleteChat}
      onAssign={p.assignAccount}
      onAutopost={(target) => void p.toggleWhatsAppAutopost(target)}
      note={extra?.note}
      manual={extra?.manual}
      compact={extra?.compact}
      triage={extra?.triage}
      onArchiveCustom={setCustomArchive}
      onArchiveReason={(target, reason) => (extra?.triage ? triage(target, () => archiveWithReason(target, reason, true)) : void archiveWithReason(target, reason))}
    />
  );

  const listTop = (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="action" size="sm" disabled={p.busy !== null} onClick={() => setBulkOpen(true)}><Plus aria-hidden="true" strokeWidth={1.5} />Додати чати</Button>
        {platform === 'whatsapp' || platform === 'viber' ? <Button variant="outline" size="sm" disabled={p.busy !== null} title={platform === 'viber' ? 'Автопошук Viber-груп за посиланнями в публічних Telegram-групах' : 'Автопошук WhatsApp-груп за запрошеннями в публічних Telegram-групах'} onClick={() => setDiscoveryOpen(true)}><Search aria-hidden="true" strokeWidth={1.5} />Знайти чати</Button> : null}
        <Button variant="ghost" size="sm" disabled={p.busy !== null || (platform === 'telegram' && !p.accountId)} onClick={() => setDuplicatesOpen(true)}>Дублікати</Button>
      </div>
      <fieldset className="m-0 flex flex-wrap gap-1.5 border-0 p-0">
        <legend className="sr-only">Черга чатів</legend>
        {QUEUES.filter((item) => platform !== 'viber' || item.key !== 'profile_review').map((item) => <Chip key={item.key} pressed={queue === item.key} count={p.tabCounts ? (item.key === 'ready' && readyPlan ? `${p.tabCounts[item.key] || 0} · готові ${readyPlan.ready}` : (p.tabCounts[item.key] || 0)) : '–'} title={item.key === 'ready' && readyPlan ? `У черзі ${p.tabCounts?.[item.key] || 0}, готових до публікації ${readyPlan.ready}` : undefined} onClick={() => p.selectQueue(item.key)}>{item.label}</Chip>)}
        {platform === 'telegram' ? <Chip pressed={queue === 'selected'} count={selectedList ? selectedList.count : '–'} onClick={() => p.selectQueue('selected')}>Відібрані</Chip> : null}
      </fieldset>

      {queue !== 'selected' ? (
        <div className="flex flex-wrap items-center gap-2">
          <SearchField value={p.search} onValueChange={p.setSearch} placeholder="Назва або посилання" hotkey={active} wrapperClassName="min-w-[200px] flex-1" />
        </div>
      ) : null}
      {queue === 'profile_review' && profileSummary ? (
        <p className="m-0 flex items-center gap-1 text-xs text-ink-2">
          Чернетки {profileSummary.draft} · без профілю {profileSummary.empty}
          <Hint label="Як профіль впливає на автопост">Профіль обмежує публікацію, лише коли підтверджений; чат без профілю автопост бере за звичайними правилами.</Hint>
        </p>
      ) : null}

      {p.error ? <div className="flex flex-wrap items-center gap-3"><p role="alert" className="m-0 text-sm text-hot">{p.error}</p><Button variant="outline" size="sm" disabled={p.loading || p.busy !== null} onClick={() => void p.reload()}>Оновити список</Button></div> : null}

    </div>
  );

  const listBody = (
    <div className="flex min-w-0 flex-col gap-3">
      {queue === 'selected' ? (
        <SelectedListPicker
          lists={p.selected.lists}
          listId={p.selected.listId}
          layout={desktop ? 'column' : 'strip'}
          onSelect={p.selected.select}
          onCreate={() => { void p.selected.create().then((error) => { if (error) toast.push({ message: error, tone: 'hot' }); }); }}
          onRename={p.selected.rename}
          onDelete={setDeleteListId}
        />
      ) : !data && (p.loading || p.switchingList) ? (
        <div aria-busy="true" className="flex flex-col gap-2">{[0, 1, 2, 3].map((item) => <Ghost key={item} className="h-24 rounded-inner" />)}</div>
      ) : data && joinSplit ? (
        <JoinSections day={businessDate(Math.floor(p.clock / 1000))} clock={p.clock} candidates={data.candidates ?? []} pool={triaged.size ? data.chats.filter((chat) => !triaged.has(chat.id)) : data.chats} counts={data.sections ?? { queue: 0, pool: 0 }} poolTotal={Math.max(0, data.total - triaged.size)} searching={p.search.trim() !== ''} renderRow={renderRow} onShowMore={p.showMoreNewChats} account={p.activeAccount} breakSeconds={p.breakSeconds} busy={p.busy !== null} onStartBreak={(id, minutes) => void p.accountAction('start_break', id, { minutes })} />
      ) : data && (listChats.length || viberNew.length) ? (
        <>
          {viberNew.length ? <ViberNewChats chats={viberNew} renderRow={renderRow} /> : null}
          {viberNew.length && listChats.length ? <h3 className="m-0 pt-2 text-[15px] font-medium">Черга приєднання</h3> : null}
          {!listChats.length ? null : blockQueue && data ? (
            // Список приходить від нових до старих, блоки ж набираються в порядку додавання.
            <JoinBlocksList scope={platform} chats={[...listChats].reverse()} complete={data.chats.length >= data.total} renderRow={(chat, extra) => renderRow(chat, undefined, extra)} clock={p.clock} />
          ) : queue === 'ready' ? <ReadyGroups chats={data.chats} clock={p.clock} plan={groupedPlan} complete={groupedComplete} renderRow={(chat, extra) => renderRow(chat, undefined, extra)} onOpenSection={groupedPlan ? (id) => { setZone('autopost'); choosePhoneSection('autopost'); setFocusSection({ id, key: Date.now() }); } : undefined} /> : (
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              <DuplicateRows items={listChats.map((chat) => ({ value: chat, id: chat.id, dup: chat.dup }))} renderItem={(chat, note) => renderRow(chat, undefined, note ? { note } : undefined)} />
            </ul>
          )}
          {data.total > PAGE && !groupedComplete && !blockQueue ? (
            <div className="flex items-center justify-between gap-3">
              <Button variant="outline" size="sm" disabled={p.offset === 0} onClick={() => p.setOffset(Math.max(0, p.offset - PAGE))}>Назад</Button>
              <span className="font-mono text-xs text-ink-2">{p.offset + 1}–{Math.min(p.offset + PAGE, data.total)} із {data.total}</span>
              <Button variant="outline" size="sm" disabled={p.offset + PAGE >= data.total} onClick={() => p.setOffset(p.offset + PAGE)}>Далі</Button>
            </div>
          ) : null}
        </>
      ) : (
        <EmptyState text={queue === 'profile_review' ? 'Усі профілі уточнено: чернеток і чатів без підтверджених правил тут більше немає.' : 'У цій черзі нічого немає. Зміни платформу, чергу або очисть пошук.'} />
      )}
    </div>
  );

  const list = <div className="flex min-w-0 flex-col gap-3">{listTop}{listBody}</div>;

  return (
    <DuplicateActionsProvider value={{ merge: p.mergeDuplicates, apart: p.apartDuplicates, hidden: p.hiddenDup, busy: p.busy !== null }}>
    <div className={cn('mx-auto flex w-full max-w-[1480px] flex-col gap-4', desktop ? 'h-full min-h-0' : 'pb-6')} aria-busy={p.loading}>
      <TopbarControls>
        <Segmented<string> label="Платформа" value={platform} onValueChange={(value) => p.selectPlatform(value as typeof platform)} items={p.availablePlatforms.map((item) => ({ value: item.key, label: item.label }))} />
      </TopbarControls>

      {!desktop ? (
        <div className="flex flex-col gap-2">
          <AutopostStrip enabled={enabledKeys} current={platform} />
          {/* На телефоні «Швидкий режим» — просто «Швидкий»: інакше чотири пункти Viber не влазять у ширину екрана 390 px. */}
          <Segmented<string> label="Розділ платформи" value={phoneCurrent} onValueChange={(value) => choosePhoneSection(value as PhoneSection)} items={[{ value: 'chats', label: 'Чати' }, ...zones.map((item) => (item.value === 'quick' ? { ...item, label: 'Швидкий' } : item))]} />
        </div>
      ) : null}

      {desktop ? (
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(340px,420px)_minmax(0,1fr)] grid-rows-[minmax(0,1fr)] gap-4">
          <div className="flex min-h-0 min-w-0 flex-col gap-3">
            <div className="shrink-0">{listTop}</div>
            <div ref={leftRef} className="scroll-soft min-h-0 flex-1 overflow-y-auto pr-1"><div className="pb-2">{listBody}</div></div>
          </div>
          <div className="flex min-h-0 min-w-0 flex-col gap-4">
            <div className="flex shrink-0 flex-col gap-2 empty:hidden">
              <AutopostStrip enabled={enabledKeys} current={platform} />
              {zones.length > 1 ? <Segmented<Zone> label="Зона платформи" value={currentZone} onValueChange={setZone} items={zones} /> : null}
            </div>
            <div ref={rightRef} className="scroll-soft min-h-0 flex-1 overflow-y-auto pr-1"><div className="pb-2">{selectedBlock ?? zoneContent(currentZone)}</div></div>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4">
          {phoneCurrent === 'chats' ? <div className="min-w-0">{list}</div> : null}
          {phoneCurrent !== 'chats' ? <div className="min-w-0">{zoneContent(phoneCurrent as Zone)}</div> : null}
          {selectedBlock && phoneCurrent === 'chats' ? <div className="min-w-0">{selectedBlock}</div> : null}
        </div>
      )}

      <BulkPanel open={bulkOpen} onClose={() => setBulkOpen(false)} onAdded={(result) => { p.addedChats(result); }} enabledPlatforms={snapshot.enabledPlatforms} />
      <DiscoveryPanel open={discoveryOpen} platform={platform === 'viber' ? 'viber' : 'whatsapp'} onClose={() => setDiscoveryOpen(false)} onImported={(next) => p.importedDiscoveryChat(next as 'whatsapp' | 'viber')} />
      <DuplicatesPanel open={duplicatesOpen} onClose={() => setDuplicatesOpen(false)} />
      <ProfilePanel open={profileChat !== null} chat={profileSource} onClose={() => setProfileChat(null)} onSaved={() => { p.savedProfile(); setProfileChat(null); }} onOpenChat={() => { if (profileChat) p.openChat(profileChat); }} />
      <ChatHistoryPanel open={historyChat !== null} chat={historyChat ? { id: historyChat.id, name: historyChat.name, link: historyChat.link } : null} onClose={() => setHistoryChat(null)} />
      <PublishPanel open={publishChat !== null} chat={publishChat} quickMode={Boolean(publishQuick)} preferredAdvertisementId={p.quickAdvertisementId} onClose={() => setPublishChat(null)} onPublished={publishAct} onOpenChat={() => { if (publishChat) p.openChat(publishChat); }} />

      <ConfirmDialog
        open={deleteListId !== null}
        title="Видалити список?"
        description={`«${deleteList?.name ?? ''}» зникне зі списків разом із завантаженим файлом. Чати, які вже додано в роботу, лишаться.`}
        confirmLabel="Видалити список"
        destructive
        onCancel={() => setDeleteListId(null)}
        onConfirm={() => { const id = deleteListId; setDeleteListId(null); if (id) void p.selected.remove(id).then((error) => { if (error) toast.push({ message: error, tone: 'hot' }); else toast.push({ message: 'Список видалено.' }); }); }}
      />
      <ArchiveReasonDialog open={customArchive !== null} customOnly chatName={customArchive?.name ?? null} onCancel={() => setCustomArchive(null)} onConfirm={(reason) => { const chat = customArchive; if (!chat) return; setCustomArchive(null); triage(chat, () => archiveWithReason(chat, reason, true)); }} />
      <ArchiveReasonDialog open={p.archiveChat !== null} chatName={p.archiveChat?.name ?? null} joinFailed={p.archiveChat?.status === 'to_join' && p.archiveChat.telegramAccountId !== null} busy={p.busy !== null} error={p.error} onCancel={() => p.setArchiveChat(null)} onConfirm={(reason) => { const chat = p.archiveChat; if (!chat) return; p.setArchiveChat(null); void archiveWithReason(chat, reason, joinSplit); }} />
      <ConfirmDialog open={p.confirmation !== null} title={p.confirmation?.kind === 'assign' ? 'Перепризначити Telegram-акаунт?' : p.confirmation?.chat.platform === 'telegram' ? 'Повернути чат у чергу приєднання?' : 'Повернути чат до приєднання?'} description={p.confirmation?.kind === 'assign' ? `Чат перейде з «${p.confirmation.currentName}» на «${p.confirmation.nextName}». Членство в самому Telegram потрібно змінити вручну.` : p.confirmation?.chat.platform === 'telegram' ? `Чат повернеться в чергу приєднання${p.confirmation.chat.inSchedule ? ' і зникне зі слота розкладу — слот лишиться вільним' : ''}. Історія чату не видаляється.` : 'Чат повернеться в чергу «Для приєднання». Історія чату не видаляється.'} confirmLabel={p.confirmation?.kind === 'assign' ? 'Перепризначити' : 'Повернути'} busy={p.busy !== null} onCancel={() => p.setConfirmation(null)} onConfirm={p.confirmPlatformAction} />
      <ConfirmDialog
        open={p.dupCollision !== null}
        title="Злити зі збігом дат?"
        description={p.dupCollision ? `У ${p.dupCollision.lost} ${p.dupCollision.lost === 1 ? 'добі' : 'добах'} публікація записана в обох копіях. Після злиття лишиться одна на добу, тож публікацій стане на ${p.dupCollision.lost} менше. Злити?` : ''}
        confirmLabel="Злити зі збігом дат"
        destructive
        onCancel={p.cancelDupCollision}
        onConfirm={p.confirmDupCollision}
      />
      <ConfirmDialog open={p.deleteChat !== null} title="Остаточно видалити чат?" description={p.deleteChat ? `«${p.deleteChat.name}» більше не блокуватиме повторне додавання. Дію не можна скасувати; вона доступна лише для неіснуючого чату без публікацій, лідів або активного розкладу.` : ''} confirmLabel="Видалити назавжди" destructive busy={p.busy !== null} onCancel={() => p.setDeleteChat(null)} onConfirm={() => { const chat = p.deleteChat; p.setDeleteChat(null); if (chat) void p.act(chat, 'permanent_delete', { confirmation: 'PERMANENTLY_DELETE_NONEXISTENT_CHAT' }); }} />
    </div>
    </DuplicateActionsProvider>
  );
}
