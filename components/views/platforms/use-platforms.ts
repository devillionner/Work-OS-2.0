'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useToast } from '@/components/ui/toast';
import { telegramAccountAction, useTelegramAccounts, loadTelegramAccounts, type TelegramAccount } from '@/components/views/platforms/telegram-accounts';
import type { PlatformLinkItem as LinkItem, PublicationPace } from '@/components/views/platforms/overview';
import type { WhatsAppAutopostImage, WhatsAppAutopostProgress } from '@/components/views/platforms/autopost-card';
import type { AutopostAttentionItem, AutopostDecision, DecideOptions } from '@/components/views/platforms/autopost-attention';
import type { ViberRunnerStatus } from '@/components/views/platforms/viber-autopost-card';
import type { AutopostPlan } from '@/components/views/platforms/autopost-panel';
import { batchSkipText, dayLabel, kyivDateAfter } from '@/components/views/platforms/autopost-reasons';
import type { WaitingCheckAction, WaitingCheckProblemAction } from '@/components/views/platforms/waiting-check-card';
import { announceDataChange } from '@/lib/client-sync';
import { createActionGate } from '@/lib/action-gate';
import { createRefreshGate } from '@/lib/refresh-gate';
import { getLatestAutopostStatus, getLatestPace, getLatestTelegramPace, getLatestViberStatus, subscribeLiveMessages, subscribeLiveStatus, type AutopostPlatformStatus, type LiveStatus, type TelegramPace } from '@/lib/live-channel';
import { pairThisBrowserExecutor } from '@/lib/chat-discovery/executor-storage';
import { CHAT_PLATFORM_NAMES, type ChatPlatform } from '@/lib/chats/bulk-input';
import type { BulkResult } from '@/lib/chats/bulk';
import type { ChatProfile } from '@/lib/chats/profile';
import type { ChatDupInfo } from '@/lib/chats/duplicates';
import { useSelectedLists } from '@/components/views/platforms/use-selected-lists';
import { EMPTY_WAITING_CHECK, parseWaitingCheckView, waitingCheckArchiveReason, type WaitingCheckView } from '@/lib/chats/whatsapp-waiting-check-copy';
import { humanError } from '@/components/ui/human-error';

export type Platform = 'telegram' | 'whatsapp' | 'viber' | 'facebook';
export type WorkflowQueue = 'to_join' | 'waiting' | 'ready' | 'archived';
export type Queue = WorkflowQueue | 'profile_review' | 'selected';
export type ProfileFilter = 'all' | 'needs_review';
export type Chat = {
  id: string; name: string; link: string; platform: Platform; status: WorkflowQueue; archiveReason: string | null; archivedAt: number | null; profileConfirmed: boolean; profile: ChatProfile;
  publishedToday: boolean; joinedAt: number | null; snoozedUntil: number | null; snoozeCount: number; leftAt: number | null; availableAt: number | null; availableNow: boolean;
  telegramAccountId: string | null; stateToken: string; discoveryDecision: 'review' | 'target' | 'rejected' | 'unavailable' | null; autopostJobId: string | null;
  /** Telegram «Для публікації»: чат стоїть у слоті розкладу. */
  inSchedule?: boolean;
  /** Telegram: час відбору в чергу приєднання; `null` — чат серед «Нових чатів». */
  candidateAt?: number | null;
  /** Пара (чи більше) дублікатів, до якої належить чат; null — дублікатів немає. */
  dup?: ChatDupInfo | null;
};
type ProfileCounts = { confirmed: number; draft: number; empty: number; needsReview: number };
type PublicationState = { chatId: string; chatPublishedToday: boolean; publishedToday: LinkItem[]; publicationPace: PublicationPace };
/** Розділи Telegram «Для приєднання»: черга вибраного акаунта (candidates) і «Нові чати» (chats зі сторінкою `limit`). */
export type JoinSections = { queue: number; pool: number };
export type ResponseData = {
  /** Ревізія синхронізації, за якою сервер зібрав відповідь: подію live-каналу з такою чи меншою ревізією перечитувати не треба. */
  revision?: number;
  chats: Chat[]; candidates?: Chat[]; sections?: JoinSections; total: number; offset: number; counts: Record<string, number>; profileCounts: Record<string, ProfileCounts>; accountId: string | null;
  joinedToday: LinkItem[]; publishedToday: LinkItem[]; publicationPace: PublicationPace; requestKey?: string;
};
export type UndoSpec = { action: 'restore' | 'unsnooze' | 'undo_published' | 'return_to_join' | 'shortlist' | 'unshortlist'; label: string; /** Додаткові поля для скасування, наприклад `toPool` для відновлення з «Нових чатів». */ extra?: Record<string, unknown> };
export type ChatActionResult = { ok: true } | { ok: false; error: string; refresh: boolean };
export type PlatformConfirmation = { kind: 'assign'; chat: Chat; nextId: string; currentName: string; nextName: string } | { kind: 'return'; chat: Chat };
type WaitingCheckResponse = Record<string, unknown> & { error?: string };

export const PLATFORMS: Array<{ key: Platform; label: string }> = [
  { key: 'telegram', label: 'Telegram' }, { key: 'whatsapp', label: 'WhatsApp' }, { key: 'viber', label: 'Viber' }, { key: 'facebook', label: 'Facebook' },
];
/** Скільки чатів черги «Для публікації» дочитуємо для груп; довша черга лишається сторінками. */
const GROUPED_QUEUE_MAX = 400;
export const QUEUES: Array<{ key: Queue; label: string }> = [
  { key: 'to_join', label: 'Для приєднання' }, { key: 'waiting', label: 'Очікування' }, { key: 'ready', label: 'Для публікації' }, { key: 'profile_review', label: 'Профіль не заповнено' }, { key: 'archived', label: 'Архів' },
];

async function readWaitingCheckResponse(response: Response): Promise<WaitingCheckResponse> {
  const raw = await response.text();
  if (!raw.trim()) throw new Error(`Сервер не повернув відповідь (HTTP ${response.status}).`);
  try { return JSON.parse(raw) as WaitingCheckResponse; } catch { throw new Error(`Сервер повернув некоректну відповідь (HTTP ${response.status}).`); }
}

type SavedPlatformView = { queue: Queue; search: string; offset: number; scrollY: number; lastChatId: string | null };
/**
 * Вигляд платформ відновлюється лише після перезавантаження чи автооновлення (хвилини), а не днями: вкладка Work OS живе
 * довго, і застарілий пошук чи платформа відкривалися щоразу. Так само скидається вигляд, коли від розділу були далеко.
 */
const RESTORE_TTL_MS = 10 * 60 * 1000;
const PLATFORM_VIEW_PREFIX = 'work-os:platform-view:';
const LAST_PLATFORM_KEY = 'work-os:last-platform';
function readPlatformView(platform: Platform): SavedPlatformView | null {
  if (typeof window === 'undefined') return null;
  try {
    const value = JSON.parse(window.sessionStorage.getItem(`${PLATFORM_VIEW_PREFIX}${platform}`) || 'null') as Partial<SavedPlatformView> | null;
    const offset = value?.offset; const scrollY = value?.scrollY;
    const savedAt = (value as { savedAt?: unknown } | null)?.savedAt;
    if (typeof savedAt !== 'number' || Date.now() - savedAt > RESTORE_TTL_MS) return null;
    if (!value || !QUEUES.some((item) => item.key === value.queue) && value.queue !== 'selected' || typeof value.search !== 'string' || typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || typeof scrollY !== 'number' || !Number.isFinite(scrollY) || scrollY < 0) return null;
    return { queue: value.queue as Queue, search: value.search.slice(0, 150), offset: Math.min(offset, 1_000_000), scrollY: Math.min(scrollY, 10_000_000), lastChatId: typeof value.lastChatId === 'string' ? value.lastChatId.slice(0, 100) : null };
  } catch { return null; }
}
function writePlatformView(platform: Platform, value: SavedPlatformView) { try { window.sessionStorage.setItem(`${PLATFORM_VIEW_PREFIX}${platform}`, JSON.stringify({ ...value, savedAt: Date.now() })); } catch { /* стан розділу діє до перезавантаження */ } }
function readLastPlatform(): string | null {
  try {
    const [value, stamp] = (window.sessionStorage.getItem(LAST_PLATFORM_KEY) ?? '').split(':');
    if (!Number.isFinite(Number(stamp)) || Date.now() - Number(stamp) > RESTORE_TTL_MS) return null;
    return PLATFORMS.some((item) => item.key === value) ? value : null;
  } catch { return null; }
}
function clearPlatformViews() { try { for (const item of PLATFORMS) window.sessionStorage.removeItem(`${PLATFORM_VIEW_PREFIX}${item.key}`); window.sessionStorage.removeItem(LAST_PLATFORM_KEY); } catch { /* ігноруємо */ } }
function writeLastPlatform(platform: Platform) { try { window.sessionStorage.setItem(LAST_PLATFORM_KEY, `${platform}:${Date.now()}`); } catch { /* ігноруємо */ } }

export function activeBreakExpired(accounts: TelegramAccount[], accountId: string | null, clock: number) {
  const account = accounts.find((item) => item.id === accountId);
  return Boolean(account?.breakUntil && account.breakUntil * 1000 <= clock);
}
export function canPublish(chat: Chat, clock: number) { return chat.status === 'ready' && (!chat.discoveryDecision || chat.discoveryDecision === 'target') && (chat.availableAt === null || chat.availableAt <= clock / 1000); }
/**
 * Подія live-каналу, після якої варто перечитати стан автопосту платформи: результат (або скасування) задачі саме цієї платформи.
 * Початок задачі, її повернення в чергу, кроки й темп стан не змінюють: кожне зайве перечитування коштує сотні рядків D1.
 */
function isAutopostResultFor(message: { type?: unknown; process?: unknown; status?: unknown; platform?: unknown }, target: string) {
  if (message.type !== 'process_state' || message.process !== 'autopost') return false;
  if (typeof message.platform === 'string' && message.platform !== target) return false;
  return message.status !== 'running' && message.status !== 'released';
}
/** hello після перепідключення (телефон приспав вкладку, мережа зникла): подій за цей час могли не дійти, тож прогрес читається один раз. */
function isResync(message: { type?: unknown; resync?: unknown }) { return message.type === 'hello' && message.resync === true; }
/** Серія подій (кілька задач підряд) дає одне перечитування. */
const AUTOPOST_REFRESH_DEBOUNCE_MS = 2_000;

/** Режим Бібліотеки: чати без підходящого оголошення в партію не потрапили (це не збій). */
const noAdNote = (count: unknown) => (Number(count) > 0 ? ` Без підходящого оголошення серед обраних: ${count} (у партію не потрапили, це не збій).` : '');

export function isSnoozed(chat: Chat, clock: number) { return chat.snoozedUntil !== null && chat.snoozedUntil > clock / 1000; }

const WHATSAPP_AUTOPOST_IMAGE_MAX_BYTES = 640 * 1024;
async function normalizeWhatsAppAutopostImage(file: File): Promise<File> {
  if (!file.type.startsWith('image/')) throw new Error('Обери зображення.');
  if (['image/jpeg', 'image/png', 'image/webp'].includes(file.type) && file.size <= WHATSAPP_AUTOPOST_IMAGE_MAX_BYTES) return file;
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => { const node = new Image(); node.onload = () => resolve(node); node.onerror = () => reject(new Error('Не вдалося прочитати зображення. Спробуй JPG або PNG.')); node.src = url; });
    for (const maxDimension of [1600, 1400, 1200, 1000, 800]) {
      const scale = Math.min(1, maxDimension / Math.max(image.naturalWidth, image.naturalHeight));
      const canvas = document.createElement('canvas'); canvas.width = Math.max(1, Math.round(image.naturalWidth * scale)); canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Браузер не може підготувати фото.');
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.84, 0.74, 0.64, 0.54]) {
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
        if (blob && blob.size <= WHATSAPP_AUTOPOST_IMAGE_MAX_BYTES) { const base = file.name.replace(/\.[^.]+$/u, '').slice(0, 120) || 'work-os-autopost'; return new File([blob], `${base}.jpg`, { type: 'image/jpeg', lastModified: Date.now() }); }
      }
    }
    throw new Error('Фото завелике навіть після стискання. Обери інше зображення.');
  } finally { URL.revokeObjectURL(url); }
}

function safeDecode(value: string) { try { return decodeURIComponent(value); } catch { return value; } }
function nativeChatLink(platform: Platform, link: string) {
  let url: URL;
  try { url = new URL(link.trim()); } catch { return ''; }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const parts = url.pathname.split('/').filter(Boolean);
  if (platform === 'telegram' && ['t.me', 'telegram.me', 'telegram.dog'].includes(host)) {
    if (parts[0]?.startsWith('+')) return `tg://join?invite=${encodeURIComponent(parts[0].slice(1))}`;
    if (parts[0]?.toLowerCase() === 'joinchat' && parts[1]) return `tg://join?invite=${encodeURIComponent(parts[1])}`;
    return parts[0] ? `tg://resolve?domain=${encodeURIComponent(parts[0])}` : '';
  }
  if (platform === 'whatsapp' && host === 'chat.whatsapp.com') { const code = parts[0]?.toLowerCase() === 'invite' ? parts[1] : parts[0]; return code ? `whatsapp://chat?code=${encodeURIComponent(safeDecode(code))}` : ''; }
  if (platform === 'viber' && ['invite.viber.com', 'chats.viber.com'].includes(host)) { const token = /[?&]g2=([^&#]+)/i.exec(link)?.[1]; return token ? `viber://community_invite?data=${encodeURIComponent(safeDecode(token))}` : ''; }
  if (platform === 'facebook' && ['facebook.com', 'm.facebook.com', 'fb.com'].includes(host)) return `fb://facewebmodal/f?href=${encodeURIComponent(url.toString())}`;
  return '';
}
export function openNativeChat(platform: Platform, link: string) {
  if (platform === 'whatsapp') {
    let url: URL;
    try { url = new URL(link.trim()); } catch { return; }
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    // Група без запрошення (web.whatsapp.com/g/<номер>): відкрити її можна лише в самому WhatsApp, за назвою.
    if (url.protocol === 'https:' && host === 'web.whatsapp.com') { window.open('https://web.whatsapp.com/', '_blank', 'noopener,noreferrer'); return; }
    if (url.protocol === 'https:' && host === 'chat.whatsapp.com') {
      const parts = url.pathname.split('/').filter(Boolean);
      const code = parts[0]?.toLowerCase() === 'invite' ? parts[1] : parts[0];
      if (code) window.open(`https://web.whatsapp.com/accept?code=${encodeURIComponent(safeDecode(code))}`, '_blank', 'noopener,noreferrer');
    }
    return;
  }
  if (platform === 'telegram') {
    // На телефоні (PWA на iPhone) нова вкладка з t.me лишала порожнє біле вікно після переходу в Telegram: там одразу
    // відкриваємо застосунок за tg://. На ПК — як раніше, сторінка t.me у новій вкладці.
    const native = window.matchMedia('(pointer: coarse)').matches ? nativeChatLink(platform, link) : '';
    if (native) window.location.assign(native); else window.open(link, '_blank', 'noopener,noreferrer');
    return;
  }
  const native = nativeChatLink(platform, link);
  if (native) window.location.assign(native); else window.open(link, '_blank', 'noopener,noreferrer');
}
export function compactChatLink(link: string) {
  try {
    const url = new URL(link);
    const token = [...url.pathname.split('/').filter(Boolean), url.searchParams.get('g2') || ''].filter(Boolean).at(-1) || '';
    const tail = token.length > 12 ? `…${token.slice(-12)}` : token;
    return tail ? `${url.hostname} · ${tail}` : url.hostname;
  } catch { return 'Посилання на чат'; }
}

/**
 * Весь стан розділу «Платформи»: черги чатів, дії над чатом з відкатом, Telegram-акаунти й перерва, перевірка
 * заявок WhatsApp, автопост, швидкий режим. Мережа: список чатів за ключем (кеш + abort), live-події каналу,
 * таймер лише як фолбек, поки канал недоступний.
 */
export function usePlatforms({ enabledPlatforms, syncRevision, businessDate, active }: { enabledPlatforms: string[]; syncRevision: number; businessDate: string; active: boolean }) {
  const toast = useToast();
  const availablePlatforms = useMemo(() => PLATFORMS.filter((item) => enabledPlatforms.includes(item.key)), [enabledPlatforms]);
  const [platform, setPlatform] = useState<Platform>('telegram');
  const [queue, setQueue] = useState<Queue>('to_join');
  const [search, setSearch] = useState('');
  const [profileFilter, setProfileFilter] = useState<ProfileFilter>('all');
  const [loadedData, setData] = useState<ResponseData | null>(null);
  const [countsByScope, setCountsByScope] = useState<Record<string, ResponseData['counts']>>({});
  const countsRef = useRef(countsByScope);
  const viewCache = useRef(new Map<string, ResponseData>());
  const [cacheState, setCacheState] = useState<Record<string, ResponseData>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [offset, setOffset] = useState(0);
  // Скільки «Нових чатів» Telegram завантажено (сторінка 50, «Показати ще» додає ще 50).
  const [poolLimit, setPoolLimit] = useState(50);
  const [lastOpenedByPlatform, setLastOpenedByPlatform] = useState<Record<string, string | null>>({});
  const [confirmation, setConfirmation] = useState<PlatformConfirmation | null>(null);
  const [deleteChat, setDeleteChat] = useState<Chat | null>(null);
  const [archiveChat, setArchiveChat] = useState<Chat | null>(null);
  const [clock, setClock] = useState(() => Date.now());
  const [liveStatus, setLiveStatus] = useState<LiveStatus>({ connected: false, runnerConnected: null });
  const [waitingCheck, setWaitingCheck] = useState<WaitingCheckView>(EMPTY_WAITING_CHECK);
  const [quickPublishMode, setQuickPublishMode] = useState(false);
  const [quickAdvertisementId, setQuickAdvertisementId] = useState<string | null>(null);
  const [whatsappImage, setWhatsappImage] = useState<WhatsAppAutopostImage | null>(null);
  const [whatsappImageLoaded, setWhatsappImageLoaded] = useState(false);
  const [whatsappCaption, setWhatsappCaption] = useState('');
  const [whatsappCaptionLoaded, setWhatsappCaptionLoaded] = useState(false);
  // Напрям власного оголошення (необов'язковий): потрібен чатам із «Лише ці напрямки». Зберігається разом із текстом.
  const [whatsappCaptionDirection, setWhatsappCaptionDirection] = useState('');
  const [telegramCaptionDirection, setTelegramCaptionDirection] = useState('');
  const [whatsappProgress, setWhatsappProgress] = useState<WhatsAppAutopostProgress | null>(null);
  const [autopostAttention, setAutopostAttention] = useState<AutopostAttentionItem[]>([]);
  const [viberProgress, setViberProgress] = useState<WhatsAppAutopostProgress | null>(null);
  const [autopostPlans, setAutopostPlans] = useState<{ whatsapp: AutopostPlan | null; viber: AutopostPlan | null; telegram: (AutopostPlan & { accountId: string }) | null }>({ whatsapp: null, viber: null, telegram: null });
  const [viberStatus, setViberStatus] = useState<ViberRunnerStatus | null>(() => {
    const known = getLatestViberStatus();
    return known ? { state: known.state === 'ready' ? 'ready' : 'blocked', reason: typeof known.reason === 'string' ? known.reason : null, text: typeof known.text === 'string' ? known.text : '' } : null;
  });
  const [viberBatchNote, setViberBatchNote] = useState<string | null>(null);
  // Пауза автопосту WhatsApp і Telegram (середовище не готове, системний збій, FloodWait) із причиною, і темп Telegram: приходять від
  // runner і DO подіями каналу.
  const [whatsappAutopostStatus, setWhatsappAutopostStatus] = useState<AutopostPlatformStatus | null>(() => getLatestAutopostStatus('whatsapp'));
  const [telegramAutopostStatus, setTelegramAutopostStatus] = useState<AutopostPlatformStatus | null>(() => getLatestAutopostStatus('telegram'));
  const [telegramPace, setTelegramPace] = useState<TelegramPace | null>(() => getLatestTelegramPace());
  const [viberPace, setViberPace] = useState<TelegramPace | null>(() => getLatestPace('viber'));
  const [whatsappPace, setWhatsappPace] = useState<TelegramPace | null>(() => getLatestPace('whatsapp'));
  // Runner живий, якщо від нього приходять події (кроки, стан, темп), навіть коли прапорець зв'язку ще не оновився.
  const [telegramRunnerSeen, setTelegramRunnerSeen] = useState(false);
  useEffect(() => {
    if (!active) return;
    return subscribeLiveMessages((message) => {
      if (message.type === 'progress' && message.process === 'autopost_status' && message.platform === 'whatsapp') setWhatsappAutopostStatus(getLatestAutopostStatus('whatsapp'));
      if (message.type === 'progress' && message.process === 'autopost_status' && message.platform === 'telegram') { setTelegramAutopostStatus(getLatestAutopostStatus('telegram')); setTelegramRunnerSeen(true); }
      if (message.type === 'progress' && message.process === 'autopost_step' && message.platform === 'telegram') setTelegramRunnerSeen(true);
      if (message.type === 'progress' && message.process === 'autopost_pace') {
        if (message.platform === 'telegram') setTelegramPace(getLatestTelegramPace());
        else if (message.platform === 'viber') setViberPace(getLatestPace('viber'));
        else if (message.platform === 'whatsapp') setWhatsappPace(getLatestPace('whatsapp'));
      }
      if (message.type === 'runner_status') setTelegramRunnerSeen(message.connected === true);
      if (message.type === 'runner_status' && message.connected === false) { setWhatsappAutopostStatus(null); setTelegramAutopostStatus(null); }
    });
  }, [active]);
  const [telegramProgress, setTelegramProgress] = useState<WhatsAppAutopostProgress | null>(null);
  // Партія, яку цей екран уже бачив: сервер не шукає найновішу партію заново на кожну подію (економить запит).
  const knownBatches = useRef<Record<string, string | undefined>>({});
  useEffect(() => {
    knownBatches.current = { whatsapp: whatsappProgress?.batch?.id, viber: viberProgress?.batch?.id, telegram: telegramProgress?.batch?.id };
  }, [whatsappProgress, viberProgress, telegramProgress]);
  const [telegramBatchNote, setTelegramBatchNote] = useState<string | null>(null);
  // Власні фото й текст Telegram: окремі від WhatsApp і Viber.
  const [telegramImage, setTelegramImage] = useState<WhatsAppAutopostImage | null>(null);
  const [telegramCaption, setTelegramCaption] = useState('');
  const [telegramMaterialLoaded, setTelegramMaterialLoaded] = useState(false);
  const [telegramAccountBinding, setTelegramAccountBinding] = useState<{ bound: boolean; webUserId: string | null } | null>(null);
  const [whatsappBatchNote, setWhatsappBatchNote] = useState<string | null>(null);
  const selected = useSelectedLists({ enabled: active && platform === 'telegram', viewing: queue === 'selected' });

  const { accounts, accountId } = useTelegramAccounts(true);
  const runAction = useRef(createActionGate());
  const refreshExpiredBreak = useRef(createRefreshGate(15_000));
  const activeLoad = useRef<AbortController | null>(null);
  const loadNumber = useRef(0);
  const reloadChats = useRef<(silent?: boolean) => Promise<void>>(async () => {});
  const hasLoadedData = useRef(false);
  const lastSyncKey = useRef(`${syncRevision}:${businessDate}`);
  const loadedRevision = useRef(0);
  // Telegram «Для приєднання» (черга й «Нові чати»): після успішної дії список не перечитується (≈650 рядків D1 за раз),
  // а оновлюється на місці; відповідь сервера несе новий статус і ревізію, тож луна власної зміни теж не перечитує.
  // Перечитування — лише коли змінив хтось інший (ревізія новіша) або закінчуються завантажені нові чати.
  const lightInFlight = useRef(0);
  const revisionDeferred = useRef(false);
  const latestSyncRevision = useRef(syncRevision);
  const previousFilter = useRef('');
  const restoredView = useRef(false);
  const restoreScroll = useRef<number | null>(null);
  const actRef = useRef<(chat: Chat, action: string, extra?: Record<string, unknown>, undoSpec?: UndoSpec) => Promise<ChatActionResult>>(async () => ({ ok: false, error: '', refresh: false }));

  const requestAccountId = platform === 'telegram' ? accountId : null;
  const requestKey = `${platform}:${queue}:${search}:${profileFilter}:${offset}:${requestAccountId || ''}`;
  // «Доступні для публікації» — окремий запит: у списку чатів їх немає (сотні читань на кожне перечитування). Вантажаться, коли
  // відкрито чергу «Для публікації», і ще раз перед копіюванням; свої дії оновлюють їх локально чи скидають.
  const [availableState, setAvailableState] = useState<{ key: string; items: LinkItem[] } | null>(null);
  const availableKey = `${platform}:${requestAccountId || ''}:${businessDate}`;
  const loadAvailable = useCallback(async (): Promise<LinkItem[]> => {
    const params = new URLSearchParams({ platform, status: 'ready', section: 'available' });
    if (requestAccountId) params.set('account', requestAccountId);
    const response = await fetch(`/api/chats?${params}`, { cache: 'no-store' });
    const body = await response.json() as { availableToday?: LinkItem[]; error?: string };
    if (!response.ok) throw new Error(body.error || 'Не вдалося завантажити доступні чати.');
    const items = body.availableToday || [];
    setAvailableState({ key: availableKey, items });
    return items;
  }, [platform, requestAccountId, availableKey]);
  useEffect(() => {
    if (!active || queue !== 'ready' || availableState?.key === availableKey) return;
    queueMicrotask(() => void loadAvailable().catch(() => { /* картка лишиться без числа; копіювання спробує ще раз */ }));
  }, [active, queue, availableKey, availableState, loadAvailable]);
  const availableToday = availableState?.key === availableKey ? availableState.items : undefined;
  const cachedData = cacheState[requestKey] || null;
  const data = loadedData?.requestKey === requestKey ? loadedData : cachedData;
  const switchingList = data === null && loadedData !== null && loadedData.requestKey !== requestKey;
  const tabCounts = data?.counts ?? countsByScope[`${platform}:${requestAccountId || ''}`];
  useEffect(() => { countsRef.current = countsByScope; });
  const filterKey = `${platform}:${queue}:${search}:${profileFilter}`;
  const selectedPlatform = PLATFORMS.find((item) => item.key === platform) ?? PLATFORMS[0];
  const activeAccount = accounts.find((item) => item.id === accountId);
  const breakSeconds = activeAccount?.breakUntil ? Math.max(0, activeAccount.breakUntil - Math.floor(clock / 1000)) : 0;

  // Серія приєднань дійшла до порогу акаунта (налаштування «Після N чатів») — перерва «На M хв» стартує сама.
  // Лише коли поріг досягнуто в цьому сеансі, щоб старий лічильник не запускав перерву при відкритті сторінки.
  const streakSeen = useRef<{ id: string; value: number } | null>(null);
  useEffect(() => {
    const account = activeAccount;
    if (!account || platform !== 'telegram') { streakSeen.current = null; return; }
    const previous = streakSeen.current;
    streakSeen.current = { id: account.id, value: account.joinStreak };
    if (!previous || previous.id !== account.id || account.breakUntil) return;
    if (previous.value < account.joinBatchSize && account.joinStreak >= account.joinBatchSize) {
      void telegramAccountAction('start_break', account.id, { minutes: account.breakMinutes }).then((ok) => {
        if (ok) toast.push({ message: `Перерва ${account.breakMinutes} хв запущена: приєднано ${account.joinStreak} чатів.`, duration: 8000, action: { label: 'Скасувати', onClick: () => { void telegramAccountAction('cancel_break', account.id).then((done) => { if (done) toast.push({ message: 'Перерву скасовано, серія починається заново.' }); }); } } });
      });
    }
  }, [activeAccount, platform, toast]);

  // Платформа за замовчуванням і перехід, якщо поточну вимкнули в налаштуваннях.
  useEffect(() => {
    if (availablePlatforms.some((item) => item.key === platform) || !availablePlatforms[0]) return;
    const next = availablePlatforms[0].key;
    const timer = setTimeout(() => { setPlatform(next); setQueue('to_join'); setSearch(''); setProfileFilter('all'); setOffset(0); setQuickPublishMode(false); setQuickAdvertisementId(null); previousFilter.current = `${next}:to_join::all`; writeLastPlatform(next); }, 0);
    return () => clearTimeout(timer);
  }, [availablePlatforms, platform]);

  useEffect(() => {
    if (platform === 'viber' && queue === 'profile_review') { queueMicrotask(() => { setQueue('ready'); setProfileFilter('all'); setOffset(0); }); return; }
    if (previousFilter.current === filterKey) return;
    previousFilter.current = filterKey;
    queueMicrotask(() => { setOffset(0); setPoolLimit(50); });
  }, [filterKey, platform, queue]);

  // Відновлення останньої платформи й черги в межах сеансу.
  useEffect(() => {
    if (restoredView.current || !availablePlatforms.length) return;
    restoredView.current = true;
    const savedPlatform = readLastPlatform();
    const target = availablePlatforms.some((item) => item.key === savedPlatform) ? savedPlatform as Platform : platform;
    const saved = readPlatformView(target);
    queueMicrotask(() => {
      if (target !== platform) setPlatform(target);
      if (saved) { setQueue(saved.queue); setSearch(saved.search); setProfileFilter('all'); setOffset(saved.offset); previousFilter.current = `${target}:${saved.queue}:${saved.search}:all`; restoreScroll.current = saved.scrollY; setLastOpenedByPlatform((current) => ({ ...current, [target]: saved.lastChatId })); }
    });
  }, [availablePlatforms, platform]);

  // Повернення до розділу після довгої відсутності починається з чистого вигляду: перша платформа, «Для приєднання», без пошуку.
  const leftAt = useRef<number | null>(null);
  const firstPlatform = availablePlatforms[0]?.key ?? 'telegram';
  useEffect(() => {
    if (!active) { leftAt.current = Date.now(); return; }
    const away = leftAt.current === null ? 0 : Date.now() - leftAt.current;
    leftAt.current = null;
    if (away <= RESTORE_TTL_MS) return;
    clearPlatformViews();
    previousFilter.current = `${firstPlatform}:to_join::all`;
    queueMicrotask(() => {
      setPlatform(firstPlatform); setQueue('to_join'); setSearch(''); setProfileFilter('all'); setOffset(0);
      setQuickPublishMode(false); setQuickAdvertisementId(null); setLastOpenedByPlatform({});
    });
  }, [active, firstPlatform]);

  useEffect(() => {
    if (loading || !data || restoreScroll.current === null) return;
    restoreScroll.current = null;
  }, [loading, data]);

  // Локальний годинник для відкладень, доступності й перерви; не звертається до мережі.
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  useEffect(() => {
    void refreshExpiredBreak.current(clock, document.visibilityState === 'visible' && navigator.onLine && activeBreakExpired(accounts, accountId, clock), () => loadTelegramAccounts(true)).catch(() => {});
  }, [accounts, accountId, clock]);

  // Viber-автопост: лічильники партії й чати, що чекають рішення, читаються при вході на платформу й після подій каналу;
  // стан самого Viber на ПК приходить від runner подіями progress (таймера опитування немає).
  const applyViberAutopost = useCallback((body: { viberAutopostProgress?: WhatsAppAutopostProgress; autopostAttention?: AutopostAttentionItem[] }) => { setViberProgress(body.viberAutopostProgress || null); setAutopostAttention(body.autopostAttention || []); }, []);
  const readViberAutopost = useCallback(async (fromEvent = false) => {
    const batch = fromEvent ? knownBatches.current.viber : undefined;
    const response = await fetch(`/api/messenger-automation?viber=1${batch ? `&batch=${batch}` : ''}`, { cache: 'no-store' });
    const body = await response.json() as { viberAutopostProgress?: WhatsAppAutopostProgress; autopostAttention?: AutopostAttentionItem[] };
    return response.ok ? body : null;
  }, []);
  useEffect(() => {
    if (!active || platform !== 'viber') return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = (fromEvent: boolean) => { void readViberAutopost(fromEvent).then((body) => { if (body && !cancelled) applyViberAutopost(body); }).catch(() => { /* наступна подія оновить */ }); };
    load(false);
    const unsubscribe = subscribeLiveMessages((message) => {
      if (isAutopostResultFor(message, 'viber') || isResync(message)) { if (timer) clearTimeout(timer); timer = setTimeout(() => load(true), AUTOPOST_REFRESH_DEBOUNCE_MS); }
      if (message.type === 'progress' && message.process === 'viber_status') {
        const state = message.state === 'ready' ? 'ready' : message.state === 'busy' ? 'busy' : 'blocked';
        setViberStatus({ state, reason: typeof message.reason === 'string' ? message.reason : null, text: typeof message.text === 'string' ? message.text : '' });
      }
    });
    return () => { cancelled = true; if (timer) clearTimeout(timer); unsubscribe(); };
  }, [active, platform, readViberAutopost, applyViberAutopost]);

  // Telegram-автопост: лічильники партії, чати, що чекають рішення, і прив'язка акаунта до браузера читаються при вході на платформу
  // й після подій каналу. Темп і стан браузера приходять подіями (таймера опитування немає).
  const planReloader = useRef<() => void>(() => {});
  const readTelegramAutopost = useCallback(async (fromEvent = false) => {
    if (!accountId) return null;
    // Після події фото й текст не перечитуються (їх змінює лише власник), а відома партія не шукається заново.
    const batch = fromEvent ? knownBatches.current.telegram : undefined;
    const response = await fetch(`/api/messenger-automation?telegram=1&account=${encodeURIComponent(accountId)}${fromEvent ? '&light=1' : ''}${batch ? `&batch=${batch}` : ''}`, { cache: 'no-store' });
    const body = await response.json() as { telegramAutopostProgress?: WhatsAppAutopostProgress; autopostAttention?: AutopostAttentionItem[]; telegramAccount?: { bound: boolean; webUserId: string | null } | null; telegramMaterial?: { image: WhatsAppAutopostImage | null; caption: string; direction?: string } };
    return response.ok ? body : null;
  }, [accountId]);
  const applyTelegramAutopost = useCallback((body: { telegramAutopostProgress?: WhatsAppAutopostProgress; autopostAttention?: AutopostAttentionItem[]; telegramAccount?: { bound: boolean; webUserId: string | null } | null; telegramMaterial?: { image: WhatsAppAutopostImage | null; caption: string; direction?: string } }) => {
    if (body.telegramMaterial) { setTelegramImage(body.telegramMaterial.image); setTelegramCaption(body.telegramMaterial.caption); setTelegramCaptionDirection(body.telegramMaterial.direction || ''); setTelegramMaterialLoaded(true); }
    setTelegramProgress(body.telegramAutopostProgress || null); setAutopostAttention(body.autopostAttention || []);
    setTelegramAccountBinding(body.telegramAccount ? { bound: body.telegramAccount.bound, webUserId: body.telegramAccount.webUserId } : null);
  }, []);
  useEffect(() => {
    if (!active || platform !== 'telegram' || !accountId) return;
    let cancelled = false;
    let scanTimer: ReturnType<typeof setTimeout> | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = (fromEvent: boolean) => { void readTelegramAutopost(fromEvent).then((body) => { if (body && !cancelled) applyTelegramAutopost(body); }).catch(() => { /* наступна подія оновить */ }); };
    load(false);
    const unsubscribe = subscribeLiveMessages((message) => {
      if (isAutopostResultFor(message, 'telegram') || isResync(message)) {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => load(true), AUTOPOST_REFRESH_DEBOUNCE_MS);
        // Закінчився прохід гілок: план (групи «Вибрати гілку», «Готові») перераховуємо раз після серії проходів, а не на кожен чат.
        if (message.status === 'scanned') { if (scanTimer) clearTimeout(scanTimer); scanTimer = setTimeout(() => planReloader.current(), 4_000); }
      }
    });
    return () => { cancelled = true; if (scanTimer) clearTimeout(scanTimer); if (timer) clearTimeout(timer); unsubscribe(); };
  }, [active, platform, accountId, readTelegramAutopost, applyTelegramAutopost]);

  // Налаштування WhatsApp-автопоста завантажуються один раз при вході на платформу.
  useEffect(() => {
    if (!active || (platform !== 'whatsapp' && platform !== 'viber')) return;
    let cancelled = false;
    void fetch('/api/messenger-automation', { cache: 'no-store' })
      .then(async (response) => {
        const body = await response.json() as { whatsappAutopostImage?: WhatsAppAutopostImage | null; whatsappAutopostCaption?: string; whatsappAutopostCaptionDirection?: string; whatsappAutopostProgress?: WhatsAppAutopostProgress; autopostAttention?: AutopostAttentionItem[] };
        if (!cancelled && response.ok) {
          setWhatsappImage(body.whatsappAutopostImage || null);
          // Фото й підпис спільні для обох платформ; прогрес і чати «Потребують рішення» тут читає лише WhatsApp.
          setWhatsappCaption(typeof body.whatsappAutopostCaption === 'string' ? body.whatsappAutopostCaption : '');
          setWhatsappCaptionDirection(typeof body.whatsappAutopostCaptionDirection === 'string' ? body.whatsappAutopostCaptionDirection : '');
          if (platform === 'whatsapp') { setAutopostAttention(body.autopostAttention || []); setWhatsappProgress(body.whatsappAutopostProgress || null); }
        }
      })
      .catch(() => {})
      .finally(() => { if (!cancelled) { setWhatsappImageLoaded(true); setWhatsappCaptionLoaded(true); } });
    return () => { cancelled = true; };
  }, [active, platform]);

  // План запуску автопосту (скільки чатів справді піде в партію) читається при відкритті вкладки й після дій, без таймера.
  // Telegram: план по вибраному акаунту; він несе й чати з гілками, з яких власник вибирає.
  const loadAutopostPlan = useCallback((): Promise<AutopostPlan | null> => {
    if (platform !== 'whatsapp' && platform !== 'viber' && platform !== 'telegram') return Promise.resolve(null);
    const target = platform;
    if (target === 'telegram' && !accountId) return Promise.resolve(null);
    const account = target === 'telegram' ? accountId : null;
    return fetch(`/api/messenger-automation?plan=${target}${account ? `&account=${encodeURIComponent(account)}` : ''}`, { cache: 'no-store' })
      .then(async (response) => {
        const body = await response.json() as { plan?: AutopostPlan };
        if (response.ok && body.plan) setAutopostPlans((current) => ({ ...current, [target]: target === 'telegram' ? { ...(body.plan as AutopostPlan), accountId: account as string } : body.plan as AutopostPlan }));
        return response.ok && body.plan ? body.plan : null;
      })
      .catch(() => null /* наступне відкриття вкладки перерахує */);
  }, [platform, accountId]);

  // Чіп черги й «Огляд» показують числа з плану, тож він потрібен одразу після відкриття платформи, а не лише на вкладці «Автопост».
  // На черзі «Для публікації» його читає сам список, тож тут лише інші черги й лише поки плану ще немає.
  useEffect(() => {
    if (!active || (platform !== 'whatsapp' && platform !== 'viber' && platform !== 'telegram') || queue === 'ready' || (platform === 'telegram' ? autopostPlans.telegram?.accountId === accountId : autopostPlans[platform])) return;
    loadAutopostPlan();
  }, [active, platform, queue, autopostPlans, accountId, loadAutopostPlan]);

  useEffect(() => { planReloader.current = loadAutopostPlan; }, [loadAutopostPlan]);

  const invalidateQueueCache = useCallback((target?: Platform) => {
    if (!target) { viewCache.current.clear(); setCacheState({}); return; }
    const prefix = `${target}:`;
    for (const key of viewCache.current.keys()) if (key.startsWith(prefix)) viewCache.current.delete(key);
    setCacheState((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !key.startsWith(prefix))));
  }, []);

  const cancelLoad = useCallback(() => { activeLoad.current?.abort(); loadNumber.current += 1; }, []);

  const load = useCallback(async (silent = false) => {
    activeLoad.current?.abort();
    const controller = new AbortController(); activeLoad.current = controller;
    if (queue === 'selected') {
      // «Відібрані» — довідковий список без запиту чатів, але лічильники черг мають бути видні завжди. Один разовий запит
      // (сторінка з одного чату + `chat_queue_counts`): лише коли лічильників цього акаунта ще немає або прийшла live-подія.
      setLoading(false);
      const scope = `${platform}:${requestAccountId || ''}`;
      if (!silent && countsRef.current[scope]) return;
      try {
        const params = new URLSearchParams({ platform, status: 'to_join', limit: '1' });
        if (requestAccountId) params.set('account', requestAccountId);
        const response = await fetch(`/api/chats?${params}`, { cache: 'no-store', signal: controller.signal });
        const body = await response.json() as { counts?: ResponseData['counts'] };
        if (response.ok && body.counts && !controller.signal.aborted) setCountsByScope((current) => ({ ...current, [scope]: body.counts as ResponseData['counts'] }));
      } catch { /* лічильники лишаться як були; наступна подія чи перемикання черги оновить */ }
      return;
    }
    const requestNumber = ++loadNumber.current;
    const cached = viewCache.current.get(requestKey) || null;
    if (!silent && !cached) setLoading(true); else if (!silent) setLoading(false);
    setError('');
    try {
      const params = new URLSearchParams({ platform, status: queue, search, offset: String(offset), profile: profileFilter });
      if (requestAccountId) params.set('account', requestAccountId);
      if (platform === 'telegram' && queue === 'to_join') params.set('limit', String(poolLimit));
      // «Показати ще» в «Нових чатах»: читається лише наступний шматок пулу, а вже показані рядки й черга акаунта беруться з кешу.
      const loadedPool = platform === 'telegram' && queue === 'to_join' && !search && !silent && cached ? cached.chats.length : 0;
      const sliceFrom = loadedPool > 0 && loadedPool < Math.min(poolLimit, Number(cached?.total) || 0) ? loadedPool : 0;
      if (sliceFrom > 0) { params.set('offset', String(sliceFrom)); params.set('limit', String(poolLimit - sliceFrom)); params.set('more', '1'); }
      const response = await fetch(`/api/chats?${params}`, { cache: 'no-store', signal: controller.signal });
      const body = await response.json() as ResponseData & { error?: string };
      if (controller.signal.aborted || requestNumber !== loadNumber.current) return;
      if (!response.ok) throw new Error(body.error || 'Не вдалося завантажити чати.');
      if (sliceFrom > 0 && cached) { body.chats = [...cached.chats, ...body.chats]; body.candidates = cached.candidates; body.offset = cached.offset; }
      // «Для приєднання» WhatsApp і Viber ділиться на блоки по 30 з усієї черги, тож її теж дочитуємо одразу.
      const wholeJoinQueue = queue === 'to_join' && offset === 0 && !search && (platform === 'viber' || platform === 'whatsapp');
      if (wholeJoinQueue || (queue === 'ready' && offset === 0 && !search && profileFilter === 'all' && (platform === 'viber' || platform === 'whatsapp' || platform === 'telegram'))) {
        // Групи «Для публікації» (готові, рішення, правила…) складаються з усіх чатів черги, тож решту сторінок дочитуємо одразу.
        const pageSize = body.chats.length;
        for (let from = pageSize; pageSize > 0 && from < body.total && from < GROUPED_QUEUE_MAX; from += pageSize) {
          const pageResponse = await fetch(`/api/chats?${new URLSearchParams({ ...Object.fromEntries(params), offset: String(from) })}`, { cache: 'no-store', signal: controller.signal });
          const page = await pageResponse.json() as ResponseData;
          if (!pageResponse.ok || !page.chats?.length) break;
          body.chats = [...body.chats, ...page.chats];
        }
        if (controller.signal.aborted || requestNumber !== loadNumber.current) return;
        if (!wholeJoinQueue) loadAutopostPlan();
      }
      const next = { ...body, requestKey };
      viewCache.current.set(requestKey, next); setCacheState((current) => ({ ...current, [requestKey]: next })); setData(next); hasLoadedData.current = true;
      if (typeof body.revision === 'number') loadedRevision.current = Math.max(loadedRevision.current, body.revision);
      setCountsByScope((current) => ({ ...current, [`${platform}:${requestAccountId || ''}`]: body.counts }));
    } catch (reason) { if (!controller.signal.aborted && requestNumber === loadNumber.current) setError(humanError(reason, 'Не вдалося завантажити чати.')); }
    finally { if (!silent && !controller.signal.aborted && requestNumber === loadNumber.current) setLoading(false); }
  }, [platform, queue, search, profileFilter, offset, requestAccountId, requestKey, poolLimit, loadAutopostPlan]);

  useEffect(() => {
    reloadChats.current = load;
    const timer = setTimeout(() => void load(false), search ? 250 : 0);
    return () => { clearTimeout(timer); cancelLoad(); };
  }, [load, search, cancelLoad]);

  // Нова ревізія / нова ділова дата: кеш черг скидається, список перечитується один раз.
  useEffect(() => {
    const next = `${syncRevision}:${businessDate}`;
    const previous = lastSyncKey.current;
    lastSyncKey.current = next;
    if (previous === next || !hasLoadedData.current || !active) return;
    invalidateQueueCache();
    // Ревізія, яку вже бачить список (наприклад, після власної дії, яка щойно перечитала його), вдруге не перечитується.
    const seenAlready = previous.endsWith(`:${businessDate}`) && syncRevision <= loadedRevision.current;
    // Під час розбору «Нових чатів» нова ревізія (від власної дії) не перечитує список одразу: це зробить відкладене перечитування.
    latestSyncRevision.current = syncRevision;
    // Поки йде легка дія, ревізія може прийти раніше за її відповідь: рішення відкладається до відповіді.
    if (!seenAlready) { if (lightInFlight.current > 0) revisionDeferred.current = true; else queueMicrotask(() => void reloadChats.current(true)); }
    if (platform === 'telegram') void loadTelegramAccounts(true);
  }, [syncRevision, businessDate, platform, invalidateQueueCache, active]);

  const poolLoaded = data?.sections ? data.chats.length : null;
  const poolOnServer = data?.sections?.pool ?? 0;
  useEffect(() => {
    if (poolLoaded === null || search.trim() || !active) return;
    if (poolLoaded < 10 && poolOnServer > poolLoaded) void reloadChats.current(true);
  }, [poolLoaded, poolOnServer, search, active]);

  const applyWaitingCheckView = useCallback((next: WaitingCheckView) => {
    setWaitingCheck((current) => {
      const progressed = next.counts.joined + next.counts.pending + next.counts.requested !== current.counts.joined + current.counts.pending + current.counts.requested;
      if ((current.active && !next.active) || (next.active && progressed)) { invalidateQueueCache('whatsapp'); queueMicrotask(() => void reloadChats.current(true)); }
      return next;
    });
  }, [invalidateQueueCache]);

  const refreshWaitingCheck = useCallback(async () => {
    try {
      const response = await fetch('/api/chat-discovery/waiting-check', { cache: 'no-store' });
      const body = await readWaitingCheckResponse(response);
      if (!response.ok) return;
      applyWaitingCheckView(parseWaitingCheckView(body));
    } catch { /* наступна подія або дія оновить стан */ }
  }, [applyWaitingCheckView]);

  useEffect(() => {
    if (!active || platform !== 'whatsapp' || queue !== 'waiting') return;
    void refreshWaitingCheck();
  }, [active, platform, queue, refreshWaitingCheck]);

  // Owner Durable Object штовхає результати перевірки заявок, старт/стоп з будь-якого пристрою й стан runner.
  useEffect(() => {
    if (!active || platform !== 'whatsapp' || queue !== 'waiting') return;
    const offMessages = subscribeLiveMessages((message) => {
      if (message.type === 'process_state' && message.process === 'waiting_check') applyWaitingCheckView(parseWaitingCheckView(message));
      else if (message.type === 'runner_status') void refreshWaitingCheck();
    });
    return () => { offMessages(); };
  }, [active, platform, queue, applyWaitingCheckView, refreshWaitingCheck]);

  // Стан зв'язку з runner потрібен і картці автопосту (WhatsApp, Viber), а не лише перевірці заявок.
  useEffect(() => {
    if (!active || (platform !== 'whatsapp' && platform !== 'viber')) return;
    return subscribeLiveStatus(setLiveStatus);
  }, [active, platform]);

  // Прогрес автопоста оновлюється подіями каналу, а не таймером.
  useEffect(() => {
    if (!active || platform !== 'whatsapp') return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refresh = async () => {
      try {
        const batch = knownBatches.current.whatsapp;
        const response = await fetch(`/api/messenger-automation?progress=1${batch ? `&batch=${batch}` : ''}`, { cache: 'no-store' });
        const body = await response.json() as { whatsappAutopostProgress?: WhatsAppAutopostProgress; autopostAttention?: AutopostAttentionItem[] };
        if (response.ok) { setWhatsappProgress(body.whatsappAutopostProgress || null); setAutopostAttention(body.autopostAttention || []); }
      } catch { /* наступна подія оновить */ }
    };
    const offMessages = subscribeLiveMessages((message) => {
      if (!isAutopostResultFor(message, 'whatsapp') && !isResync(message)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void refresh(), isResync(message) ? 0 : AUTOPOST_REFRESH_DEBOUNCE_MS);
    });
    return () => { if (timer) clearTimeout(timer); offMessages(); };
  }, [active, platform]);

  // Фолбек: поки канал недоступний, стан runner оновлюється старим способом.
  useEffect(() => {
    if (!active || platform !== 'whatsapp' || queue !== 'waiting' || liveStatus.connected) return;
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') void refreshWaitingCheck(); }, waitingCheck.active ? 15_000 : 60_000);
    return () => window.clearInterval(timer);
  }, [active, platform, queue, liveStatus.connected, waitingCheck.active, refreshWaitingCheck]);

  // Автопост-завдання, що завершились, скасувались або створились на іншому пристрої, змінюють бейджі «в черзі».
  useEffect(() => {
    if (!active || platform !== 'whatsapp') return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = subscribeLiveMessages((message) => {
      if (!isAutopostResultFor(message, 'whatsapp')) return;
      invalidateQueueCache('whatsapp');
      // Список разом із планом перечитується раз на серію подій (кожна такса задач — це сотні рядків D1).
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void reloadChats.current(true), AUTOPOST_REFRESH_DEBOUNCE_MS);
    });
    return () => { if (timer) clearTimeout(timer); off(); };
  }, [active, platform, invalidateQueueCache]);

  const waitingCheckView = liveStatus.connected && liveStatus.runnerConnected === true ? { ...waitingCheck, runnerSeenAt: Math.floor(clock / 1000) } : waitingCheck;

  async function resolveWaitingProblem(problem: WaitingCheckView['problems'][number], action: WaitingCheckProblemAction) {
    if (!problem.chat) return;
    if (action === 'open') { openNativeChat('whatsapp', problem.chat.link); return; }
    if (busy !== null) return;
    setBusy('waiting-check'); setError('');
    try {
      const response = await fetch('/api/chats', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: problem.chatId, action, stateToken: problem.chat.stateToken, ...(action === 'archive' ? { reason: waitingCheckArchiveReason(problem.reason) } : {}) }) });
      const body = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(body.error || 'Не вдалося виконати дію.');
      toast.push({ message: action === 'approved' ? `«${problem.name}» перенесено в «Для публікації».` : action === 'snooze' ? `«${problem.name}» відкладено на 3 дні.` : `«${problem.name}» перенесено в архів.` });
      invalidateQueueCache('whatsapp'); announceDataChange('platforms');
      await Promise.all([refreshWaitingCheck(), reloadChats.current(true)]);
    } catch (reason) { setError(humanError(reason, 'Не вдалося виконати дію.')); await refreshWaitingCheck(); }
    finally { setBusy(null); }
  }

  async function connectWaitingCheckRunner() {
    if (busy !== null) return;
    setBusy('waiting-check'); setError('');
    try { await pairThisBrowserExecutor(); toast.push({ message: 'Цей браузер підключено. Runner підхопить його протягом хвилини — статус оновиться сам.' }); }
    catch (reason) { setError(humanError(reason, 'Не вдалося підключити цей браузер.')); }
    finally { setBusy(null); }
  }

  async function changeWaitingCheck(action: WaitingCheckAction) {
    if (busy !== null) return;
    setBusy('waiting-check'); setError('');
    try {
      const response = await fetch('/api/chat-discovery/waiting-check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) });
      const body = await readWaitingCheckResponse(response);
      if (!response.ok) throw new Error(body.error || `Не вдалося змінити перевірку (HTTP ${response.status}).`);
      const next = parseWaitingCheckView(body);
      setWaitingCheck(next);
      if (action === 'start') toast.push({ message: next.active ? `Запущено перевірку ${next.total} WhatsApp-чатів.` : 'Немає заявок, які вже можна перевіряти (відкладені на +3 дні чекають свого часу).' });
      else if (action === 'retry_problems') toast.push({ message: next.active ? `Повторно перевіряємо ${next.total} проблемних чатів.` : 'Проблемних чатів, які ще в «Очікуванні», не лишилося.' });
      else toast.push({ message: 'Перевірку зупинено. Решту чатів не змінено.' });
      invalidateQueueCache('whatsapp');
      await reloadChats.current(true);
    } catch (reason) { setError(humanError(reason, 'Не вдалося змінити перевірку.')); }
    finally { setBusy(null); }
  }

  function addedChats(result: BulkResult) {
    invalidateQueueCache();
    const target = availablePlatforms.find((item) => (result.counts[item.key] || 0) > 0)?.key || platform;
    setQuickPublishMode(false); setQuickAdvertisementId(null);
    toast.push({ message: `Додано ${result.added} чатів: ${Object.entries(result.counts).map(([key, count]) => `${CHAT_PLATFORM_NAMES[key as ChatPlatform]} — ${count}`).join(', ')}.` });
    const changesFilter = target !== platform || queue !== 'to_join' || search !== '' || offset !== 0;
    setPlatform(target); setQueue('to_join'); setSearch(''); setProfileFilter('all'); setOffset(0);
    if (!changesFilter) void reloadChats.current(true);
  }

  function savedProfile() { invalidateQueueCache(platform); announceDataChange('platforms'); void reloadChats.current(true); }

  function importedDiscoveryChat(nextPlatform: 'whatsapp' | 'viber') {
    invalidateQueueCache(nextPlatform);
    const changesFilter = nextPlatform !== platform || queue !== 'to_join' || search !== '' || offset !== 0;
    setQuickPublishMode(false); setQuickAdvertisementId(null);
    toast.push({ message: 'Новий чат із пошуку додано в чергу «Для приєднання».' });
    setPlatform(nextPlatform); setQueue('to_join'); setSearch(''); setProfileFilter('all'); setOffset(0);
    if (!changesFilter) void reloadChats.current(true);
  }

  function selectPlatform(next: Platform) {
    if (next === platform) return;
    writePlatformView(platform, { queue, search, offset, scrollY: 0, lastChatId: lastOpenedByPlatform[platform] || null });
    const saved = readPlatformView(next);
    setQuickPublishMode(false); setQuickAdvertisementId(null);
    setPlatform(next); setQueue(saved?.queue || 'to_join'); setSearch(saved?.search || ''); setProfileFilter('all'); setOffset(saved?.offset || 0);
    previousFilter.current = `${next}:${saved?.queue || 'to_join'}:${saved?.search || ''}:all`;
    setLastOpenedByPlatform((current) => ({ ...current, [next]: saved?.lastChatId || null }));
    writeLastPlatform(next);
  }

  function selectQueue(next: Queue) {
    if (next !== 'ready') { setQuickPublishMode(false); setQuickAdvertisementId(null); }
    setQueue(next); setProfileFilter('all'); setOffset(0);
  }

  function openChat(chat: Chat) {
    setLastOpenedByPlatform((current) => ({ ...current, [chat.platform]: chat.id }));
    writePlatformView(chat.platform, { queue, search, offset, scrollY: 0, lastChatId: chat.id });
    writeLastPlatform(chat.platform);
    openNativeChat(chat.platform, chat.link);
  }

  async function act(chat: Chat, action: string, extra: Record<string, unknown> = {}, undoSpec?: UndoSpec, options: { light?: boolean } = {}): Promise<ChatActionResult> {
    let result: ChatActionResult = { ok: false, error: 'Інша дія вже виконується. Спробуй ще раз після її завершення.', refresh: false };
    if (options.light) lightInFlight.current += 1;
    const accepted = await runAction.current(async () => {
      setBusy(chat.id); setError('');
      try {
        const response = await fetch('/api/chats', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: chat.id, action, stateToken: chat.stateToken, accountId: chat.platform === 'telegram' ? (chat.telegramAccountId || accountId) : null, ...extra }) });
        const body = await response.json() as { error?: string; refresh?: boolean; availableAt?: number; stateToken?: string; status?: string; revision?: number; snoozedUntil?: number | null; leftAt?: number | null; undoExpiresAt?: number; publicationState?: PublicationState };
        if (!response.ok) {
          const failure = body.error || 'Не вдалося виконати дію.';
          if (response.status === 409) await reloadChats.current(true);
          result = { ok: false, error: failure, refresh: body.refresh === true };
          if (action !== 'published') setError(failure);
          return;
        }
        const expiresAt = typeof body.undoExpiresAt === 'number' ? body.undoExpiresAt * 1000 : Date.now() + 8000;
        const undoable = Boolean(undoSpec && typeof body.stateToken === 'string' && expiresAt > Date.now());
        if ((action === 'published' || action === 'undo_published') && body.publicationState) {
          const state = body.publicationState;
          setData((current) => {
            if (!current || current.requestKey !== requestKey) return current;
            const chats = current.chats.map((item) => (item.id === state.chatId ? { ...item, publishedToday: state.chatPublishedToday, stateToken: body.stateToken || item.stateToken } : item));
            if (queue === 'ready') chats.sort((left, right) => Number(left.publishedToday) - Number(right.publishedToday));
            return { ...current, chats, publishedToday: state.publishedToday, publicationPace: state.publicationPace };
          });
          if (action === 'published') setAvailableState((current) => (current ? { ...current, items: current.items.filter((item) => item.id !== state.chatId) } : current));
        }
        invalidateQueueCache(chat.platform); announceDataChange('platforms');
        if (action !== 'published') setAvailableState(null);
        if (options.light && typeof body.revision === 'number') {
          loadedRevision.current = Math.max(loadedRevision.current, body.revision);
          const nextStatus = (typeof body.status === 'string' ? body.status : chat.status) as Chat['status'];
          setData((current) => {
            if (!current || current.requestKey !== requestKey) return current;
            // Розбір Viber-чату з автопошуку (ROADMAP 1e): статус той самий, міняється лише рішення — рядок переходить
            // із блоку «Нові чати з пошуку» у звичайну чергу на місці, без перечитування списку.
            if (chat.platform === 'viber' && (action === 'shortlist' || action === 'unshortlist')) {
              const decided: Chat = { ...chat, discoveryDecision: action === 'shortlist' ? 'target' : 'review', stateToken: body.stateToken || chat.stateToken };
              return { ...current, chats: current.chats.map((item) => (item.id === chat.id ? decided : item)) };
            }
            const inPool = current.chats.some((item) => item.id === chat.id);
            const inQueue = (current.candidates ?? []).some((item) => item.id === chat.id);
            const toQueue = action === 'shortlist' && current.candidates !== undefined;
            const moved = { ...chat, status: nextStatus, telegramAccountId: chat.telegramAccountId || accountId, stateToken: body.stateToken || chat.stateToken };
            const counts = nextStatus !== chat.status
              ? { ...current.counts, [chat.status]: Math.max(0, (current.counts[chat.status] ?? 0) - 1), [nextStatus]: (current.counts[nextStatus] ?? 0) + 1 }
              : current.counts;
            return {
              ...current,
              chats: current.chats.filter((item) => item.id !== chat.id),
              candidates: current.candidates ? [...current.candidates.filter((item) => item.id !== chat.id), ...(toQueue ? [moved] : [])] : current.candidates,
              sections: current.sections ? { queue: Math.max(0, current.sections.queue - (inQueue ? 1 : 0) + (toQueue ? 1 : 0)), pool: Math.max(0, current.sections.pool - (inPool ? 1 : 0)) } : current.sections,
              total: inPool ? Math.max(0, current.total - 1) : current.total,
              counts,
              joinedToday: action === 'joined' ? [...current.joinedToday, { id: chat.id, name: chat.name, link: chat.link }] : current.joinedToday,
            };
          });
        } else if (action === 'published' || action === 'undo_published') void reloadChats.current(true); else await reloadChats.current(true);
        if (undoable && undoSpec) {
          const undoChat = { ...chat, stateToken: body.stateToken as string, snoozedUntil: body.snoozedUntil ?? chat.snoozedUntil };
          toast.push({ message: action === 'published' ? 'Публікацію відмічено. Якщо це помилка, скасуй її зараз.' : undoSpec.label, duration: Math.max(2000, expiresAt - Date.now()), action: { label: 'Скасувати', onClick: () => { void actRef.current(undoChat, undoSpec.action, undoSpec.extra).then((undone) => { if (undone.ok) toast.push({ message: 'Дію скасовано.' }); }); } } });
        } else if (action === 'published') {
          toast.push({ message: 'Публікацію відмічено. Чат переміщено нижче завершених на сьогодні.' });
        } else if (action === 'joined' || action === 'waiting') {
          toast.push({ message: action === 'joined' ? 'Чат приєднано.' : 'Чат перенесено в очікування.' });
        } else if (action === 'return_to_join' && chat.platform === 'telegram') {
          toast.push({ message: 'Чат повернуто в чергу приєднання.' });
        } else if (action === 'restore') {
          toast.push({ message: chat.platform === 'telegram' && !extra.toPool ? 'Чат повернуто в чергу приєднання.' : 'Чат відновлено.' });
        }
        result = { ok: true };
      } catch (reason) {
        const failure = humanError(reason, 'Не вдалося виконати дію.');
        const publicationAction = action === 'published' || action === 'undo_published';
        // Сервер міг зафіксувати дію, навіть якщо відповідь загубилась: перечитуємо стан до повторної спроби.
        if (publicationAction) { await reloadChats.current(true); announceDataChange('platforms'); }
        result = { ok: false, error: failure, refresh: publicationAction };
        if (action !== 'published') setError(failure);
      } finally {
        setBusy(null);
        if (options.light) {
          lightInFlight.current = Math.max(0, lightInFlight.current - 1);
          // Ревізія, що прийшла під час дії, чужа (новіша за ту, яку повернула дія): тоді перечитуємо один раз.
          if (lightInFlight.current === 0 && revisionDeferred.current) {
            revisionDeferred.current = false;
            if (latestSyncRevision.current > loadedRevision.current) void reloadChats.current(true);
          }
        }
      }
    });
    if (!accepted && options.light) lightInFlight.current = Math.max(0, lightInFlight.current - 1);
    return accepted ? result : { ok: false, error: 'Інша дія вже виконується. Спробуй ще раз після її завершення.', refresh: false };
  }
  useEffect(() => { actRef.current = act; });

  async function toggleWhatsAppAutopost(chat: Chat) {
    if (chat.platform !== 'whatsapp' || busy !== null) return;
    await runAction.current(async () => {
      setBusy(chat.id); setError('');
      try {
        const cancelling = Boolean(chat.autopostJobId);
        const response = await fetch('/api/messenger-automation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cancelling ? { action: 'cancel-whatsapp-autopost', jobId: chat.autopostJobId } : { action: 'whatsapp-autopost', requestKey: crypto.randomUUID(), chatId: chat.id, caption: whatsappCaption }) });
        const body = await response.json() as { error?: string; job?: { id: string } };
        if (!response.ok) throw new Error(body.error || 'Не вдалося оновити WhatsApp автопублікацію.');
        setData((current) => (!current || current.requestKey !== requestKey ? current : { ...current, chats: current.chats.map((item) => (item.id === chat.id ? { ...item, autopostJobId: cancelling ? null : (body.job?.id || item.autopostJobId) } : item)) }));
        invalidateQueueCache('whatsapp'); announceDataChange('platforms');
        toast.push({ message: cancelling ? 'WhatsApp автопублікацію скасовано до підтвердженої відправки.' : 'Чат поставлено в чергу автопублікації. Публікація зафіксується лише після підтвердженої відправки.' });
      } catch (reason) { setError(humanError(reason, 'Не вдалося оновити WhatsApp автопублікацію.')); await reloadChats.current(true); }
      finally { setBusy(null); }
    });
  }

  // Відбір у чергу приєднання вибраного акаунта (кнопка «+» у «Нових чатах») і зворотний крок; обидва скасовуються 8 с.
  const shortlistChat = (chat: Chat, light = false) => act(chat, 'shortlist', {}, { action: 'unshortlist', label: 'Додано в чергу. Можна скасувати протягом 8 секунд.' }, { light });
  const unshortlistChat = (chat: Chat) => act(chat, 'unshortlist', {}, { action: 'shortlist', label: 'Прибрано з черги. Можна скасувати протягом 8 секунд.' });
  // Повернення чату в чергу приєднання: для Telegram без підтвердження, якщо чат не стоїть у слоті розкладу.
  function returnToQueue(chat: Chat) {
    if (chat.platform === 'telegram' && !chat.inSchedule) { void act(chat, 'return_to_join'); return; }
    setConfirmation({ kind: 'return', chat });
  }
  const showMoreNewChats = () => setPoolLimit((value) => Math.min(500, value + 50));

  // Дублікати: точний збіг зливається через 8 с, якщо не натиснути «Скасувати» (копії зникають зі списку одразу); збіг за назвою — після підтвердження в рамці.
  const [hiddenDup, setHiddenDup] = useState<ReadonlySet<string>>(new Set());
  const dupTimers = useRef(new Map<string, { timer: ReturnType<typeof setTimeout>; run: () => Promise<void> }>());
  const unhideDup = useCallback((ids: string[]) => setHiddenDup((current) => { const next = new Set(current); ids.forEach((id) => next.delete(id)); return next; }), []);
  // Збіг дат: у тій самій добі публікація записана в обох копіях, після злиття лишиться одна. Питаємо на місці, а не відсилаємо в «Сервіс».
  const [dupCollision, setDupCollision] = useState<{ dup: ChatDupInfo; keepId: string; lost: number } | null>(null);
  const runDuplicateMerge = async (dup: ChatDupInfo, keepId: string, acceptLoss: boolean) => {
    const removeIds = dup.members.filter((member) => member.id !== keepId).map((member) => member.id);
    const keepName = dup.members.find((member) => member.id === keepId)?.name ?? '';
    dupTimers.current.delete(dup.key);
    try {
      const response = await fetch('/api/chats/duplicates', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'merge', keepId, removeIds, acceptLoss }) });
      const body = await response.json().catch(() => ({})) as { error?: string; code?: string; merged?: number; lostPublications?: number };
      if (!response.ok) {
        unhideDup(removeIds);
        if (body.code === 'publication_collision') { setDupCollision({ dup, keepId, lost: Number(body.lostPublications) || 0 }); return; }
        toast.push({ message: body.error || 'Не вдалося прибрати дублікати.', tone: 'hot', duration: 10000 });
        return;
      }
      invalidateQueueCache(); announceDataChange('platforms');
      // Групи «Вибрати гілку» і лічильники живуть у плані автопосту: без його перечитування стара копія повернула б рамку.
      await Promise.all([reloadChats.current(true), loadAutopostPlan()]);
      unhideDup(removeIds);
      toast.push({ message: `Прибрано ${removeIds.length === 1 ? 'дубль' : `${removeIds.length} копії`}: історія перейшла на «${keepName}».` });
    } catch (reason) {
      unhideDup(removeIds);
      toast.push({ message: humanError(reason, 'Не вдалося прибрати дублікати. Перевір з’єднання.'), tone: 'hot' });
    }
  };
  const mergeDuplicates = (dup: ChatDupInfo, keepId: string = dup.keepId) => {
    if (dupTimers.current.has(dup.key)) return;
    const removeIds = dup.members.filter((member) => member.id !== keepId).map((member) => member.id);
    const keepName = dup.members.find((member) => member.id === keepId)?.name ?? '';
    setHiddenDup((current) => new Set([...current, ...removeIds]));
    const timer = setTimeout(() => void runDuplicateMerge(dup, keepId, false), 8_000);
    dupTimers.current.set(dup.key, { timer, run: () => runDuplicateMerge(dup, keepId, false) });
    toast.push({ message: `Прибираю ${removeIds.length === 1 ? 'дубль' : 'дублікати'} «${keepName}»: історія перейде на основний чат.`, duration: 8000, action: { label: 'Скасувати', onClick: () => { clearTimeout(timer); dupTimers.current.delete(dup.key); unhideDup(removeIds); } } });
  };
  const confirmDupCollision = () => {
    const pending = dupCollision;
    setDupCollision(null);
    if (!pending) return;
    setHiddenDup((current) => new Set([...current, ...pending.dup.members.filter((member) => member.id !== pending.keepId).map((member) => member.id)]));
    void runDuplicateMerge(pending.dup, pending.keepId, true);
  };
  const apartDuplicates = async (dup: ChatDupInfo) => {
    try {
      const response = await fetch('/api/chats/duplicates', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'apart', ids: dup.members.map((member) => member.id) }) });
      const body = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(body.error || 'Не вдалося зберегти позначку.');
      invalidateQueueCache(); announceDataChange('platforms');
      await reloadChats.current(true);
      toast.push({ message: 'Позначено: це різні чати. Більше не пропонуватиму їх як дублікат.' });
    } catch (reason) { toast.push({ message: humanError(reason, 'Не вдалося зберегти позначку.'), tone: 'hot' }); }
  };
  // Згорнули чи закрили вкладку, поки злиття чекає 8 с: виконуємо одразу, а не губимо.
  useEffect(() => {
    const flush = () => { if (document.visibilityState !== 'hidden') return; for (const item of dupTimers.current.values()) { clearTimeout(item.timer); void item.run(); } };
    document.addEventListener('visibilitychange', flush);
    return () => document.removeEventListener('visibilitychange', flush);
  }, []);

  function assignAccount(chat: Chat, nextId: string) {
    if (busy !== null || nextId === chat.telegramAccountId) return;
    const currentName = accounts.find((item) => item.id === chat.telegramAccountId)?.name || 'поточного акаунта';
    const nextName = accounts.find((item) => item.id === nextId)?.name || 'іншого акаунта';
    setConfirmation({ kind: 'assign', chat, nextId, currentName, nextName });
  }

  function confirmPlatformAction() {
    const item = confirmation; if (!item) return;
    setConfirmation(null);
    if (item.kind === 'assign') void act(item.chat, 'assign_account', { accountId: item.nextId }); else void act(item.chat, 'return_to_join');
  }

  async function wa<T>(label: string, run: () => Promise<T>) {
    if (busy !== null) return;
    await runAction.current(async () => { setBusy(label); setError(''); try { await run(); } catch (reason) { setError(humanError(reason, 'Не вдалося виконати дію.')); } finally { setBusy(null); } });
  }

  const uploadWhatsAppAutopostImage = (file: File) => wa('whatsapp-autopost-image', async () => {
    const normalized = await normalizeWhatsAppAutopostImage(file);
    const form = new FormData(); form.append('file', normalized, normalized.name);
    const response = await fetch('/api/messenger-automation/media', { method: 'POST', body: form });
    const body = await response.json() as { image?: WhatsAppAutopostImage; error?: string };
    if (!response.ok || !body.image) throw new Error(body.error || 'Не вдалося зберегти фото автопоста.');
    setWhatsappImage(body.image); setWhatsappImageLoaded(true);
    toast.push({ message: 'Фото автопоста збережено. Наступний автопост відправлятиме фото з текстом як підписом.' });
  });
  const removeWhatsAppAutopostImage = () => wa('whatsapp-autopost-image-remove', async () => {
    const response = await fetch('/api/messenger-automation/media', { method: 'DELETE' });
    const body = await response.json() as { error?: string };
    if (!response.ok) throw new Error(body.error || 'Не вдалося видалити фото автопоста.');
    setWhatsappImage(null); setWhatsappImageLoaded(true); toast.push({ message: 'Фото автопоста прибрано.' });
  });
  const saveWhatsAppAutopostCaption = () => { if (!whatsappCaptionLoaded) return Promise.resolve(); return wa('whatsapp-autopost-caption', async () => {
    const response = await fetch('/api/messenger-automation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'save-whatsapp-autopost-caption', text: whatsappCaption, direction: whatsappCaptionDirection }) });
    const body = await response.json() as { caption?: string; direction?: string; error?: string };
    if (!response.ok) throw new Error(body.error || 'Не вдалося зберегти текст автопоста.');
    setWhatsappCaption(body.caption || ''); setWhatsappCaptionDirection(body.direction || ''); toast.push({ message: body.caption ? 'Текст автопоста збережено.' : 'Власний текст очищено — Work OS братиме текст із Бібліотеки.' });
  }); };
  const clearWhatsAppAutopostCaption = () => wa('whatsapp-autopost-caption-clear', async () => {
    const response = await fetch('/api/messenger-automation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'clear-whatsapp-autopost-caption' }) });
    const body = await response.json() as { error?: string };
    if (!response.ok) throw new Error(body.error || 'Не вдалося очистити текст автопоста.');
    setWhatsappCaption(''); toast.push({ message: 'Власний текст очищено — Work OS братиме текст із Бібліотеки.' });
  });
  const resetWhatsAppAutopostQueue = () => { if (platform !== 'whatsapp') return Promise.resolve(); return wa('whatsapp-autopost-reset', async () => {
    const response = await fetch('/api/messenger-automation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'reset-whatsapp-autopost' }) });
    const body = await response.json() as { removed?: number; progress?: WhatsAppAutopostProgress; error?: string };
    if (!response.ok) throw new Error(body.error || 'Не вдалося скинути чергу автопоста.');
    setWhatsappProgress(body.progress || null); invalidateQueueCache('whatsapp'); announceDataChange('platforms'); await reloadChats.current(true); loadAutopostPlan();
    toast.push({ message: `Чергу автопоста скинуто (прибрано ${Number(body.removed || 0)}). Наступний запуск почнеться з початку.` });
  }); };
  const stopWhatsAppAutopostBatch = () => { if (platform !== 'whatsapp') return Promise.resolve(); return wa('whatsapp-autopost-stop', async () => {
    const response = await fetch('/api/messenger-automation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'cancel-whatsapp-autopost-batch' }) });
    const body = await response.json() as { cancelled?: number; progress?: WhatsAppAutopostProgress; error?: string };
    if (!response.ok) throw new Error(body.error || 'Не вдалося зупинити автопост.');
    setWhatsappProgress(body.progress || null); invalidateQueueCache('whatsapp'); announceDataChange('platforms'); await reloadChats.current(true);
    const cancelled = Number(body.cancelled || 0);
    toast.push({ message: cancelled ? `Автопост зупинено, скасовано ${cancelled} чатів у черзі.` : 'Активних задач автопоста вже не було.' });
  }); };
  // У режимах «Оголошення з Бібліотеки» і «Пул оголошень» власні фото й текст не потрібні й не надсилаються (інакше запуск перезаписав би збережений власний текст).
  const startWhatsAppAutopostBatch = (limit: number | null, exclude: string[], perHour = 0, texts: Record<string, string> = {}) => { const library = Boolean(autopostPlans.whatsapp?.library) || autopostPlans.whatsapp?.source?.mode === 'pool'; if (platform !== 'whatsapp' || (!library && (!whatsappImage || !whatsappCaptionLoaded))) return Promise.resolve(); return wa('whatsapp-autopost-batch', async () => {
    setQuickPublishMode(false); setQuickAdvertisementId(null);
    const response = await fetch('/api/messenger-automation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'whatsapp-autopost-batch', ...(library ? {} : { caption: whatsappCaption }), ...(limit ? { limit } : {}), exclude, perHour, ...(Object.keys(texts).length ? { texts } : {}) }) });
    const body = await response.json() as { created?: number; skipped?: number; noad?: number; reasons?: Array<{ code: string; count: number }>; more?: boolean; error?: string };
    if (!response.ok) throw new Error(body.error || 'Не вдалося запустити автопост черги.');
    invalidateQueueCache('whatsapp'); announceDataChange('platforms'); await reloadChats.current(true); loadAutopostPlan();
    const created = Number(body.created || 0); const skipped = Number(body.skipped || 0);
    try {
      const progressResponse = await fetch('/api/messenger-automation?progress=1', { cache: 'no-store' });
      const progressBody = await progressResponse.json() as { whatsappAutopostProgress?: WhatsAppAutopostProgress; autopostAttention?: AutopostAttentionItem[] };
      if (progressResponse.ok) { setWhatsappProgress(progressBody.whatsappAutopostProgress || null); setAutopostAttention(progressBody.autopostAttention || []); }
    } catch { /* події каналу оновлять прогрес */ }
    const why = (body.reasons || []).map((item) => `${batchSkipText(item.code)}: ${item.count}`).join(', ');
    const note = created
      ? `Остання партія: поставлено ${created} чатів${skipped ? `, пропущено ${skipped} (${why})` : ''}${body.more ? '. Придатних чатів лишилось ще: запусти автопост повторно, коли партія завершиться' : ''}.`
      : `Остання партія: нових чатів для автопосту немає${skipped ? `, пропущено ${skipped} (${why})` : ''}.`;
    setWhatsappBatchNote(note + noAdNote(body.noad));
    toast.push({ message: created ? `Поставлено в автопост: ${created} чатів. Відправка йде по одному, з підтвердженням.` : 'Нових чатів для автопосту зараз немає.' });
  }); };

  const viberAction = async (action: string, extra: Record<string, unknown> = {}) => {
    const response = await fetch('/api/messenger-automation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ...extra }) });
    const body = await response.json() as { created?: number; skipped?: number; noad?: number; reasons?: Array<{ code: string; count: number }>; more?: boolean; cancelled?: number; removed?: number; progress?: WhatsAppAutopostProgress; error?: string };
    if (!response.ok) throw new Error(body.error || 'Не вдалося виконати дію автопосту Viber.');
    return body;
  };
  const startViberAutopostBatch = (limit: number | null, exclude: string[], perHour = 0, texts: Record<string, string> = {}) => { if (platform !== 'viber') return Promise.resolve(); return wa('viber-autopost-batch', async () => {
    setQuickPublishMode(false); setQuickAdvertisementId(null);
    const body = await viberAction('viber-autopost-batch', { ...(limit ? { limit } : {}), exclude, perHour, ...(Object.keys(texts).length ? { texts } : {}) });
    invalidateQueueCache('viber'); announceDataChange('platforms'); await reloadChats.current(true); loadAutopostPlan();
    const fresh = await readViberAutopost(); if (fresh) applyViberAutopost(fresh);
    const created = Number(body.created || 0); const skipped = Number(body.skipped || 0);
    const why = (body.reasons || []).map((item) => `${batchSkipText(item.code)}: ${item.count}`).join(', ');
    setViberBatchNote(created
      ? `Остання партія: поставлено ${created} чатів${skipped ? `, пропущено ${skipped} (${why})` : ''}${body.more ? '. Придатних чатів лишилось ще: запусти автопост повторно, коли партія завершиться' : ''}.`
      : `Остання партія: нових чатів для автопосту немає${skipped ? `, пропущено ${skipped} (${why})` : ''}.`);
    if (Number(body.noad) > 0) setViberBatchNote((current) => `${current ?? ''}${noAdNote(body.noad)}`);
    toast.push({ message: created ? `Поставлено в автопост Viber: ${created} чатів. Відправка йде по одному, з підтвердженням.` : 'Нових чатів для автопосту Viber зараз немає.' });
  }); };
  const stopViberAutopostBatch = () => { if (platform !== 'viber') return Promise.resolve(); return wa('viber-autopost-stop', async () => {
    const body = await viberAction('cancel-viber-autopost-batch');
    setViberProgress(body.progress || null); invalidateQueueCache('viber'); announceDataChange('platforms'); await reloadChats.current(true);
    const cancelled = Number(body.cancelled || 0);
    toast.push({ message: cancelled ? `Автопост Viber зупинено, скасовано ${cancelled} чатів у черзі.` : 'Активних задач автопосту Viber вже не було.' });
  }); };
  const resetViberAutopostQueue = () => { if (platform !== 'viber') return Promise.resolve(); return wa('viber-autopost-reset', async () => {
    const body = await viberAction('reset-viber-autopost');
    setViberProgress(body.progress || null); setViberBatchNote(null); invalidateQueueCache('viber'); announceDataChange('platforms'); await reloadChats.current(true); loadAutopostPlan();
    toast.push({ message: `Чергу автопосту Viber скинуто (прибрано ${Number(body.removed || 0)}). Наступний запуск почнеться з початку.` });
  }); };

  // Telegram: та сама черга, але лише чати вибраного акаунта; публікації розставляє DO рівномірно (5, 10 чи 20 на годину).
  const telegramAction = async (action: string, extra: Record<string, unknown> = {}) => {
    const response = await fetch('/api/messenger-automation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, accountId, ...extra }) });
    const body = await response.json() as { created?: number; scanning?: number; skipped?: number; noad?: number; reasons?: Array<{ code: string; count: number }>; more?: boolean; waiting?: number; cancelled?: number; removed?: number; progress?: WhatsAppAutopostProgress; queued?: boolean; error?: string };
    if (!response.ok) throw new Error(body.error || 'Не вдалося виконати дію автопосту Telegram.');
    return body;
  };
  const startTelegramAutopostBatch = (limit: number | null, exclude: string[], perHour: number, texts: Record<string, string> = {}) => { if (platform !== 'telegram' || !accountId) return Promise.resolve(); return wa('telegram-autopost-batch', async () => {
    const body = await telegramAction('telegram-autopost-batch', { ...(limit ? { limit } : {}), exclude, perHour, ...(Object.keys(texts).length ? { texts } : {}) });
    invalidateQueueCache('telegram'); announceDataChange('platforms'); await reloadChats.current(true); loadAutopostPlan();
    const fresh = await readTelegramAutopost(); if (fresh) applyTelegramAutopost(fresh);
    const created = Number(body.created || 0); const skipped = Number(body.skipped || 0);
    const why = (body.reasons || []).map((item) => `${batchSkipText(item.code)}: ${item.count}`).join(', ');
    setTelegramBatchNote(created
      ? `Остання партія: поставлено ${created} чатів${skipped ? `, пропущено ${skipped} (${why})` : ''}${body.more ? '. Придатних чатів лишилось ще: запусти автопост повторно, коли партія завершиться' : ''}.`
      : `Остання партія: нових чатів для автопосту немає${skipped ? `, пропущено ${skipped} (${why})` : ''}.`);
    if (Number(body.noad) > 0) setTelegramBatchNote((current) => `${current ?? ''}${noAdNote(body.noad)}`);
    const scanning = Number(body.scanning || 0);
    const waiting = Number(body.waiting || 0);
    if (waiting) setTelegramBatchNote(`Тексти на сьогодні закінчились: ${waiting} ${waiting % 10 === 1 && waiting % 100 !== 11 ? 'чат чекає' : 'чатів чекають'} на завтра. Додай нові оголошення в пул, щоб вони пішли сьогодні.`);
    toast.push({ message: created ? `Поставлено в автопост Telegram: ${created} чатів, ${perHour} на годину${scanning ? `. ${scanning} із них спершу перевірю на гілки, це не займає місць «на годину»` : ''}. Відправка йде по одному, з підтвердженням.` : 'Нових чатів для автопосту Telegram зараз немає.' });
  }); };
  const stopTelegramAutopostBatch = () => { if (platform !== 'telegram') return Promise.resolve(); return wa('telegram-autopost-stop', async () => {
    const body = await telegramAction('cancel-telegram-autopost-batch');
    setTelegramProgress(body.progress || null); invalidateQueueCache('telegram'); announceDataChange('platforms'); await reloadChats.current(true); loadAutopostPlan();
    const cancelled = Number(body.cancelled || 0);
    toast.push({ message: cancelled ? `Автопост Telegram зупинено, скасовано ${cancelled} чатів у черзі.` : 'Активних задач автопосту Telegram вже не було.' });
  }); };
  const resetTelegramAutopostQueue = () => { if (platform !== 'telegram') return Promise.resolve(); return wa('telegram-autopost-reset', async () => {
    const body = await telegramAction('reset-telegram-autopost');
    setTelegramProgress(body.progress || null); setTelegramBatchNote(null); invalidateQueueCache('telegram'); announceDataChange('platforms'); await reloadChats.current(true); loadAutopostPlan();
    toast.push({ message: `Чергу автопосту Telegram скинуто (прибрано ${Number(body.removed || 0)}). Наступний запуск почнеться з початку.` });
  }); };
  // Власні фото й текст Telegram. Помилки сервера (ліміт підпису, текст довший за ліміт) показує звичайне повідомлення про помилку дії.
  const uploadTelegramImage = (file: File) => wa('telegram-autopost-image', async () => {
    const normalized = await normalizeWhatsAppAutopostImage(file);
    const form = new FormData(); form.append('file', normalized, normalized.name);
    const response = await fetch('/api/messenger-automation/media?scope=telegram', { method: 'POST', body: form });
    const body = await response.json() as { image?: WhatsAppAutopostImage; error?: string };
    if (!response.ok || !body.image) throw new Error(body.error || 'Не вдалося зберегти фото для Telegram.');
    setTelegramImage(body.image); loadAutopostPlan();
    toast.push({ message: 'Фото для Telegram збережено. Воно піде з текстом як підпис, до 1024 символів.' });
  });
  const removeTelegramImage = () => wa('telegram-autopost-image-remove', async () => {
    const response = await fetch('/api/messenger-automation/media?scope=telegram', { method: 'DELETE' });
    const body = await response.json() as { error?: string };
    if (!response.ok) throw new Error(body.error || 'Не вдалося прибрати фото.');
    setTelegramImage(null); loadAutopostPlan(); toast.push({ message: 'Фото для Telegram прибрано: підуть лише тексти.' });
  });
  const saveTelegramCaption = () => wa('telegram-autopost-caption', async () => {
    const response = await fetch('/api/messenger-automation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'save-telegram-autopost-caption', text: telegramCaption, direction: telegramCaptionDirection }) });
    const body = await response.json() as { caption?: string; direction?: string; error?: string };
    if (!response.ok) throw new Error(body.error || 'Не вдалося зберегти текст для Telegram.');
    setTelegramCaption(body.caption || ''); setTelegramCaptionDirection(body.direction || ''); loadAutopostPlan();
    toast.push({ message: body.caption ? 'Текст для Telegram збережено.' : 'Власний текст очищено: Work OS братиме текст із Бібліотеки для кожного чату.' });
  });
  const clearTelegramCaption = () => wa('telegram-autopost-caption-clear', async () => {
    const response = await fetch('/api/messenger-automation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'clear-telegram-autopost-caption' }) });
    const body = await response.json() as { error?: string };
    if (!response.ok) throw new Error(body.error || 'Не вдалося очистити текст.');
    setTelegramCaption(''); loadAutopostPlan(); toast.push({ message: 'Власний текст очищено: Work OS братиме текст із Бібліотеки для кожного чату.' });
  });
  const copyTelegramMaterialFromShared = () => wa('telegram-material-copy', async () => {
    const response = await fetch('/api/messenger-automation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'copy-telegram-material-from-shared' }) });
    const body = await response.json() as { image?: WhatsAppAutopostImage | null; caption?: string; direction?: string; error?: string };
    if (!response.ok) throw new Error(body.error || 'Не вдалося взяти фото й текст із WhatsApp і Viber.');
    setTelegramImage(body.image || null); setTelegramCaption(body.caption || ''); setTelegramCaptionDirection(body.direction || ''); loadAutopostPlan();
    toast.push({ message: 'Фото й текст WhatsApp і Viber скопійовано в Telegram. Далі вони окремі: зміни в одному місці не чіпають інше.' });
  });
  /** «Знайти гілки»: швидкий прохід по чатах, про які невідомо, чи є в них гілки, і по чатах, що чекають вибору гілки. */
  /** `string[]` — тихий прохід для чатів блоку «Обери гілку» (без тосту: у рядку видно «Збираю гілки…»). */
  const scanTelegramThreads = (target?: string | string[]) => { if (platform !== 'telegram' || !accountId) return Promise.resolve();
    if (Array.isArray(target)) return (async () => {
      try { await telegramAction('telegram-scan-threads', { chatIds: target }); const fresh = await readTelegramAutopost(); if (fresh) applyTelegramAutopost(fresh); await loadAutopostPlan(); }
      catch { /* наступне відкриття картки спробує ще раз */ }
    })();
    const chatId = target;
    return wa('telegram-scan', async () => {
    const body = await telegramAction('telegram-scan-threads', chatId ? { chatId } : undefined) as { created?: number; skipped?: number };
    const created = Number(body.created || 0);
    const fresh = await readTelegramAutopost(); if (fresh) applyTelegramAutopost(fresh);
    toast.push({ message: created ? (chatId ? 'Перечитую гілки чату. Це не займає місць «на годину»; результат з\'явиться в блоці «Обери гілку».' : `Шукаю гілки в ${created} чатах. Це не займає місць «на годину»; результат з'явиться в блоці «Обери гілку».`) : chatId ? 'Для цього чату вже є активна задача.' : 'Усі чати вже перевірено на гілки.' });
  }); };
  // Чати зі збоєм гілки сьогодні: форум це чи ні, вирішує прохід гілок, і ставиться він сам, по разу на чат за відкриття (блок «Обери гілку» пише «Збираю гілки…»).
  const scanRequested = useRef(new Set<string>());
  const quietScan = useRef<(ids: string[]) => Promise<void>>(async () => {});
  const threadScanKey = (autopostPlans.telegram?.threadChoices ?? []).filter((choice) => choice.needsScan).map((choice) => choice.chatId).join(',');
  useEffect(() => { quietScan.current = (ids) => Promise.resolve(scanTelegramThreads(ids)); });
  useEffect(() => {
    const ids = threadScanKey ? threadScanKey.split(',').filter((id) => !scanRequested.current.has(id)) : [];
    if (!ids.length) return;
    for (const id of ids) scanRequested.current.add(id);
    void quietScan.current(ids);
  }, [threadScanKey]);
  /**
   * Власник натиснув «Додати в партію» / «Зберегти» біля вибраної гілки чату з форумом (null — прибрати вибір). Партія йде: чат додається в її кінець (id партії несе запит); партії немає: чат лишається
   * серед «Готових» і піде з наступним запуском. Вибір зберігається назавжди.
   */
  const chooseTelegramThread = async (chatId: string, threadIds: string[], directions?: string[]): Promise<string | null> => {
    // Помилку показує сам рядок блоку (вибір не губиться), тому вона не йде в загальне повідомлення; null — усе збережено.
    let failure: string | null = 'Інша дія ще виконується, спробуй за мить.';
    await wa('telegram-thread', async () => {
      failure = null;
      try { await saveTelegramThread(chatId, threadIds, directions); } catch (reason) { failure = humanError(reason, 'Не вдалося зберегти гілку. Вибір лишився в рядку, спробуй ще раз.'); }
    });
    return failure;
  };
  const saveTelegramThread = async (chatId: string, threadIds: string[], directions?: string[]) => {
    const threadId = threadIds[0] ?? null;
    const choice = autopostPlans.telegram?.threadChoices?.find((item) => item.chatId === chatId);
    const batchId = telegramProgress?.running ? telegramProgress.batch?.id : undefined;
    // Напрями (необов'язкові) зберігаються першими, наявною дією профілю, з «лише ці напрямки»: тоді чат, доданий у партію, що йде, одразу отримує текст
    // свого напряму. Решту правил профілю беремо з рядка блоку: збереження профілю замінює його цілком. Порожній вибір профіль не чіпає.
    const wanted = threadId ? (directions ?? []).filter(Boolean) : [];
    if (wanted.length) {
      const known = choice?.profile ?? null;
      const unchanged = Boolean(known?.directionsStrict && known.directions.length === wanted.length && wanted.every((name) => known.directions.includes(name)));
      if (!unchanged) {
        if (!choice?.stateToken) throw new Error('Не вдалося зберегти напрями: оновіть список і спробуйте ще раз.');
        const response = await fetch('/api/chats', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: chatId, action: 'profile', stateToken: choice.stateToken, profile: {
            name: choice.name, language: known?.language ?? null, cadence: known?.cadence ?? 'any', weekdays: known?.weekdays ?? [], customIntervalDays: known?.customIntervalDays ?? null,
            nextAllowedOn: known?.nextAllowedOn ?? null, directions: wanted, note: known?.note ?? '', reviewStatus: known?.reviewStatus ?? 'draft', directionsStrict: true, pinnedAds: known?.pinnedAds ?? [], noPhoto: known?.noPhoto ?? false,
          } }),
        });
        const saved = await response.json().catch(() => ({})) as { ok?: boolean; error?: string };
        if (!response.ok || !saved.ok) throw new Error(saved.error || 'Не вдалося зберегти напрями. Гілку не вибрано.');
      }
    }
    const body = await telegramAction('telegram-choose-thread', { chatId, threadIds, ...(batchId ? { batchId } : {}) }) as { queued?: boolean; running?: boolean; thread?: { title?: string } | null };
    invalidateQueueCache('telegram'); announceDataChange('platforms'); await reloadChats.current(true);
    const plan = await loadAutopostPlan();
    const fresh = await readTelegramAutopost(); if (fresh) applyTelegramAutopost(fresh);
    const name = choice?.name ?? 'Чат';
    const title = threadIds.length > 1 ? threadIds.map((id) => choice?.topics.find((topic) => topic.id === id)?.title).filter(Boolean).join(', ') : body.thread?.title ?? choice?.topics.find((topic) => topic.id === threadId)?.title ?? '';
    const label = title ? `${name} → ${title}` : name;
    // Для вибраних напрямів сьогодні немає вільного тексту: про це кажемо прямо, чат піде, коли текст з'явиться.
    const bucket = threadId ? plan?.buckets?.[chatId] : undefined;
    const missing = bucket === 'noad' ? (plan?.reasons?.[chatId]?.directions?.length ? plan.reasons[chatId].directions as string[] : wanted) : [];
    const suffix = wanted.length ? ` Напрями: ${wanted.join(', ')}.` : '';
    toast.push({ message: !threadId ? 'Вибір гілки прибрано.'
      : bucket === 'noad' ? (plan?.reasons?.[chatId]?.explain ? `Гілку вибрано: ${label}. Немає підходящого оголошення (${plan.reasons[chatId].explain}) — чат піде, коли воно з’явиться.` : `Гілку вибрано: ${label}. Немає вільного тексту напряму «${missing.join(', ') || 'цього чату'}» — чат піде, коли з’явиться.`)
        : bucket === 'text' && wanted.length ? `Гілку вибрано: ${label}.${suffix} Вільних текстів пулу на сьогодні немає — чат піде, коли з’являться.`
          : body.queued ? `Додано в партію: ${label}.${suffix}` : body.running ? `Гілку вибрано: ${label}.${suffix} У партію чат додати не вдалося, він серед «Готових».` : `Гілку вибрано: ${label}.${suffix} Чат серед «Готових», піде з наступним запуском.` });
  };
  /** «Пропустити сьогодні» в блоці «Обери гілку»: чат відкладається до завтра, його сьогоднішні рішення закриваються. */
  const skipThreadChoice = (chatId: string) => wa('telegram-thread-skip', async () => {
    const choice = autopostPlans.telegram?.threadChoices?.find((item) => item.chatId === chatId);
    await telegramAction('telegram-skip-thread', { chatId });
    invalidateQueueCache('telegram'); announceDataChange('platforms'); await reloadChats.current(true); loadAutopostPlan();
    const fresh = await readTelegramAutopost(); if (fresh) applyTelegramAutopost(fresh);
    toast.push({ message: `Пропущено до завтра: ${choice?.name ?? 'чат'}.` });
  });
  /** Прив'язка вибраного акаунта до того, що залогінений у Telegram Web runner (`webUserId` — зі стану runner). */
  const bindTelegramAccount = (webUserId: string | null) => wa('telegram-bind', async () => {
    await telegramAction('telegram-bind-account', webUserId ? { webUserId } : { unbind: true });
    const fresh = await readTelegramAutopost(); if (fresh) applyTelegramAutopost(fresh);
    toast.push({ message: webUserId ? 'Акаунт прив’язано до браузера runner.' : 'Прив’язку акаунта до браузера прибрано.' });
  });

  const applyDecisionResult = (body: { progress?: WhatsAppAutopostProgress; autopostAttention?: AutopostAttentionItem[] }) => {
    if (platform === 'viber') setViberProgress(body.progress || null); else if (platform === 'telegram') setTelegramProgress(body.progress || null); else setWhatsappProgress(body.progress || null);
    setAutopostAttention(body.autopostAttention || []);
    invalidateQueueCache(platform); announceDataChange('platforms'); loadAutopostPlan();
  };
  // Рішення зі списку «Потребують рішення»: архів, відкладення й повтор виконуються через 8 с, якщо не натиснути «Скасувати» (рядки зникають одразу);
  // «Перевірити» й «Оновити назву» запускають роботу runner і йдуть одразу. Масова дія — один запит (`resolve-autopost-decisions`).
  const [hiddenAttention, setHiddenAttention] = useState<ReadonlySet<string>>(new Set());
  const visibleAttention = useMemo(() => autopostAttention.filter((item) => !hiddenAttention.has(item.jobId)), [autopostAttention, hiddenAttention]);
  const pendingDecisions = useRef(new Set<{ timer: ReturnType<typeof setTimeout>; run: () => Promise<void> }>());
  const unhideAttention = useCallback((ids: string[]) => setHiddenAttention((current) => { const next = new Set(current); ids.forEach((id) => next.delete(id)); return next; }), []);
  useEffect(() => {
    // Згорнули вкладку чи пішли зі сторінки: відкладені рішення виконуються одразу, щоб не загубитись.
    const flush = () => { for (const entry of pendingDecisions.current) { clearTimeout(entry.timer); void entry.run(); } };
    const onHide = () => { if (document.visibilityState === 'hidden') flush(); };
    document.addEventListener('visibilitychange', onHide); window.addEventListener('pagehide', flush);
    return () => { document.removeEventListener('visibilitychange', onHide); window.removeEventListener('pagehide', flush); };
  }, []);
  const sendDecision = async (items: AutopostAttentionItem[], decision: AutopostDecision, bulk: boolean, options?: DecideOptions) => {
    const payload = bulk ? { action: 'resolve-autopost-decisions', jobIds: items.map((item) => item.jobId) } : { action: 'resolve-autopost-decision', jobId: items[0].jobId };
    const response = await fetch('/api/messenger-automation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...payload, decision, platform, ...(options?.days ? { days: options.days } : {}) }) });
    const body = await response.json() as { resolved?: number; failedToQueue?: number; progress?: WhatsAppAutopostProgress; autopostAttention?: AutopostAttentionItem[]; error?: string };
    if (!response.ok) throw new Error(body.error || 'Не вдалося застосувати рішення.');
    applyDecisionResult(body);
    await reloadChats.current(true);
    return body;
  };
  const DEFERRED: ReadonlySet<AutopostDecision> = new Set(['archive', 'snooze', 'retry', 'retry_nophoto']);
  const decisionMessage = (decision: AutopostDecision, count: number, options?: DecideOptions) => {
    const many = count > 1;
    switch (decision) {
      case 'archive': return many ? `В архів піде чатів: ${count}.` : 'Чат піде в архів.';
      case 'snooze': return `Відкладено до ${dayLabel(kyivDateAfter(options?.days ?? 1))}${many ? `: чатів ${count}` : ''}.`;
      case 'retry_nophoto': return many ? `Знову без фото (лише цього разу): чатів ${count}.` : 'Чат піде знову без фото (лише цього разу).';
      case 'retry': return many ? `Знову піде в чергу автопосту чатів: ${count}.` : 'Чат знову піде в чергу автопосту.';
      case 'check': return many ? `Перевіряю чати: ${count}.` : 'Перевіряю чат: runner відкриє його й подивиться, чи є повідомлення.';
      default: return many ? `Назви оновлено, у наступну партію піде чатів: ${count}.` : 'Назву чату оновлено, він піде в наступну партію.';
    }
  };
  const decide = (items: AutopostAttentionItem[], decision: AutopostDecision, bulk: boolean, options?: DecideOptions) => {
    if (!items.length) return Promise.resolve();
    if (!DEFERRED.has(decision)) {
      return wa('autopost-decision', async () => {
        const body = await sendDecision(items, decision, bulk, options);
        const count = body.resolved ?? items.length;
        toast.push({ message: decisionMessage(decision, bulk ? count : 1, options) });
      });
    }
    const ids = items.map((item) => item.jobId);
    setHiddenAttention((current) => new Set([...current, ...ids]));
    const entry: { timer: ReturnType<typeof setTimeout>; run: () => Promise<void> } = {
      timer: setTimeout(() => void entry.run(), 8_000),
      run: async () => {
        clearTimeout(entry.timer); pendingDecisions.current.delete(entry);
        try {
          const body = await sendDecision(items, decision, bulk, options);
          if (body.failedToQueue) toast.push({ message: `Не всі чати вдалося поставити в чергу: ${body.failedToQueue}. Вони лишились у «Для публікації» й підуть у наступну партію.`, tone: 'hot', duration: 10000 });
        } catch (reason) {
          toast.push({ message: humanError(reason, 'Не вдалося застосувати рішення. Спробуй ще раз.'), tone: 'hot', duration: 10000 });
          await reloadChats.current(true);
        } finally { unhideAttention(ids); }
      },
    };
    pendingDecisions.current.add(entry);
    toast.push({ message: decisionMessage(decision, items.length, options), duration: 8000, action: { label: 'Скасувати', onClick: () => { clearTimeout(entry.timer); pendingDecisions.current.delete(entry); unhideAttention(ids); } } });
    return Promise.resolve();
  };
  const decideAutopost = (item: AutopostAttentionItem, decision: AutopostDecision, options?: DecideOptions) => decide([item], decision, false, options);
  const decideAutopostMany = (items: AutopostAttentionItem[], decision: AutopostDecision, options?: DecideOptions) => decide(items, decision, true, options);

  async function accountAction(action: string, id?: string, extra: Record<string, unknown> = {}) {
    await runAction.current(async () => {
      setBusy(id || 'accounts'); setError('');
      try {
        const ok = await telegramAccountAction(action, id, extra);
        if (ok && action !== 'select') await reloadChats.current(true);
      } finally { setBusy(null); }
    });
  }

  return {
    // навігація й дані
    platform, queue, search, setSearch, profileFilter, setProfileFilter, offset, setOffset, availablePlatforms, selectedPlatform,
    data, availableToday, loadAvailable, loading, switchingList, error, setError, busy, tabCounts, selectPlatform, selectQueue, reload: () => reloadChats.current(),
    // чат
    mergeDuplicates, apartDuplicates, hiddenDup, dupCollision, confirmDupCollision, cancelDupCollision: () => setDupCollision(null),
    openChat, act, shortlistChat, unshortlistChat, returnToQueue, showMoreNewChats, poolLimit, clock, lastOpenedByPlatform, toggleWhatsAppAutopost, assignAccount, confirmation, setConfirmation, confirmPlatformAction, deleteChat, setDeleteChat, archiveChat, setArchiveChat,
    // callbacks панелей
    addedChats, savedProfile, importedDiscoveryChat, invalidateQueueCache,
    // Telegram
    accounts, accountId, activeAccount, breakSeconds, accountAction,
    selected, setCountsByScope, requestAccountId,
    // WhatsApp / Viber
    waitingCheckView, changeWaitingCheck, connectWaitingCheckRunner, resolveWaitingProblem, liveStatus,
    quickPublishMode, setQuickPublishMode, quickAdvertisementId, setQuickAdvertisementId,
    autopostPlans, loadAutopostPlan, whatsappImage, whatsappImageLoaded, whatsappCaption, setWhatsappCaption, whatsappCaptionDirection, setWhatsappCaptionDirection, telegramCaptionDirection, setTelegramCaptionDirection, whatsappCaptionLoaded, whatsappProgress, autopostAttention: visibleAttention, whatsappBatchNote, decideAutopost, decideAutopostMany,
    telegramImage, telegramCaption, telegramMaterialLoaded, setTelegramCaption, uploadTelegramImage, removeTelegramImage, saveTelegramCaption, clearTelegramCaption, copyTelegramMaterialFromShared,
    telegramRunnerSeen, scanTelegramThreads, skipThreadChoice, viberPace, whatsappPace,
    telegramProgress, telegramBatchNote, telegramAutopostStatus, telegramPace, telegramAccountBinding, startTelegramAutopostBatch, stopTelegramAutopostBatch, resetTelegramAutopostQueue, chooseTelegramThread, bindTelegramAccount,
    viberProgress, viberStatus, viberBatchNote, whatsappAutopostStatus, startViberAutopostBatch, stopViberAutopostBatch, resetViberAutopostQueue,
    uploadWhatsAppAutopostImage, removeWhatsAppAutopostImage, saveWhatsAppAutopostCaption, clearWhatsAppAutopostCaption, resetWhatsAppAutopostQueue, stopWhatsAppAutopostBatch, startWhatsAppAutopostBatch,
  };
}
