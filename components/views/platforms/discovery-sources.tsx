import { Hint } from '@/components/ui/hint';
import { Surface } from '@/components/ui/surface';
import type { RunCandidate } from '@/lib/chat-discovery/run-state';

type SourceKey = 'telegram' | 'whatsapp' | 'subgroups' | 'facebook';
type Tally = { found: number; checked: number; targets: number };

const LABELS: Record<SourceKey, string> = {
  telegram: 'Групи Telegram',
  whatsapp: 'Твої групи WhatsApp',
  subgroups: 'Підгрупи спільнот WhatsApp',
  facebook: 'Facebook',
};
const ORDER: SourceKey[] = ['telegram', 'whatsapp', 'subgroups', 'facebook'];
const TELEGRAM_HOSTS = new Set(['t.me', 'telegram.me', 'telegram.dog']);

function hostOf(url: string) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}

/** Джерело кандидата — за першим джерелом у `sources` (адреса, яку надіслав runner). Невідоме джерело не рахується. */
function sourceOf(candidate: RunCandidate): SourceKey | null {
  const source = candidate.sources?.[0];
  if (!source) return null;
  const host = hostOf(String(source.sourceUrl || ''));
  if (host === 'facebook.com' || host.endsWith('.facebook.com')) return 'facebook';
  if (host === 'web.whatsapp.com') return source.query === 'Підгрупи спільнот WhatsApp' ? 'subgroups' : 'whatsapp';
  if (TELEGRAM_HOSTS.has(host)) return 'telegram';
  return null;
}

function tally(candidates: RunCandidate[]) {
  const result = Object.fromEntries(ORDER.map((key) => [key, { found: 0, checked: 0, targets: 0 }])) as Record<SourceKey, Tally>;
  for (const candidate of candidates) {
    const key = sourceOf(candidate);
    if (!key) continue;
    const row = result[key];
    row.found += 1;
    // «Перевірено» — так само, як «Перевірено у WhatsApp» вище в панелі.
    if (candidate.inspectionState === 'inspected') row.checked += 1;
    if (candidate.preflightState === 'target') row.targets += 1;
  }
  return result;
}

/** Звідки прийшли WhatsApp-кандидати, що зараз у списку (Viber-посилання йдуть одразу в «Для приєднання» й тут не рахуються). */
export function DiscoverySources({ candidates }: { candidates: RunCandidate[] }) {
  const counts = tally(candidates);
  const rows = ORDER.filter((key) => counts[key].found > 0);
  if (!rows.length) return null;
  return <section className="flex flex-col gap-3" aria-label="Джерела">
    <h3 className="m-0 flex items-center gap-1 text-[15px] font-medium">Джерела<Hint label="Пояснення: джерела">Рахуються WhatsApp-кандидати, які зараз у списку нижче. Підтверджені й архівовані зі списку зникають — і з цих чисел теж. Viber-посилання сюди не потрапляють: вони одразу йдуть у Viber «Для приєднання».</Hint></h3>
    <Surface variant="sunken" radius="inner" className="flex flex-col divide-y divide-line p-0">
      {rows.map((key) => <div key={key} className="flex flex-col gap-1.5 px-4 py-3">
        <span className="text-sm">{LABELS[key]}</span>
        <p className="m-0 flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-2 tabular-nums">
          <span>Знайдено <b className="font-mono font-normal text-ink">{counts[key].found}</b></span>
          <span>Перевірено <b className="font-mono font-normal text-ink">{counts[key].checked}</b></span>
          <span>Цільових <b className={counts[key].targets > 0 ? 'font-mono font-normal text-ok' : 'font-mono font-normal text-ink'}>{counts[key].targets}</b></span>
        </p>
      </div>)}
    </Surface>
  </section>;
}
