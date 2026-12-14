import { Surface } from '@/components/ui/surface';
import { KYIV } from '@/components/views/shared/kyiv-time';
import type { RunCandidate } from '@/lib/chat-discovery/run-state';

type SourceKey = 'telegram' | 'whatsapp' | 'facebook';
type Tally = { found: number; checked: number; targets: number };

const LABELS: Record<SourceKey, string> = { telegram: 'Групи Telegram', whatsapp: 'Твої групи WhatsApp', facebook: 'Facebook' };
const ORDER: SourceKey[] = ['telegram', 'whatsapp', 'facebook'];
const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: KYIV, year: 'numeric', month: '2-digit', day: '2-digit' });

/** Джерело кандидата за першим джерелом у його `sources`: Facebook визначається за назвою, WhatsApp і Telegram — за адресою. */
function sourceOf(candidate: RunCandidate): SourceKey | null {
  const source = candidate.sources?.[0];
  if (!source) return null;
  const title = `${source.sourceTitle || ''} ${source.query || ''}`;
  const url = String(source.sourceUrl || '');
  if (/^\s*Facebook\s·/u.test(source.sourceTitle || '') || /^\s*Facebook\s·/u.test(source.query || '') || /facebook\.com/i.test(url)) return 'facebook';
  if (/web\.whatsapp\.com/i.test(url)) return 'whatsapp';
  if (/t\.me\//i.test(url) || title.trim()) return 'telegram';
  return null;
}

function tally(candidates: RunCandidate[]) {
  const result: Record<SourceKey, Tally> = {
    telegram: { found: 0, checked: 0, targets: 0 },
    whatsapp: { found: 0, checked: 0, targets: 0 },
    facebook: { found: 0, checked: 0, targets: 0 },
  };
  for (const candidate of candidates) {
    const key = sourceOf(candidate);
    if (!key) continue;
    const row = result[key];
    row.found += 1;
    if (candidate.preflightState && candidate.preflightState !== 'queued') row.checked += 1;
    if (candidate.preflightState === 'target') row.targets += 1;
  }
  return result;
}

export function DiscoverySources({ candidates }: { candidates: RunCandidate[] }) {
  if (!candidates.length) return null;
  const today = dayKey.format(new Date());
  const batch = tally(candidates);
  const todays = tally(candidates.filter((candidate) => candidate.discoveredAt > 0 && dayKey.format(new Date(candidate.discoveredAt)) === today));
  const rows = ORDER.filter((key) => batch[key].found > 0);
  if (!rows.length) return null;
  return <section className="flex flex-col gap-3" aria-label="Джерела">
    <h3 className="m-0 text-[15px] font-medium">Джерела</h3>
    <Surface variant="sunken" radius="inner" className="flex flex-col divide-y divide-line p-0">
      {rows.map((key) => <div key={key} className="flex flex-col gap-1.5 px-4 py-3">
        <span className="text-sm">{LABELS[key]}</span>
        <p className="m-0 flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-2 tabular-nums">
          <span>Знайдено <b className="font-mono font-normal text-ink">{batch[key].found}</b></span>
          <span>Перевірено <b className="font-mono font-normal text-ink">{batch[key].checked}</b></span>
          <span>Цільових <b className={batch[key].targets > 0 ? 'font-mono font-normal text-ok' : 'font-mono font-normal text-ink'}>{batch[key].targets}</b></span>
        </p>
        <p className="m-0 text-xs text-ink-3 tabular-nums">Сьогодні за Києвом: знайдено {todays[key].found}, перевірено {todays[key].checked}, цільових {todays[key].targets}</p>
      </div>)}
    </Surface>
  </section>;
}
