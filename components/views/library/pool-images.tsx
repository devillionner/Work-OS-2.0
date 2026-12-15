'use client';

import { useRef, useState } from 'react';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { useToast } from '@/components/ui/toast';
import { humanError } from '@/components/ui/human-error';
import { compressImage } from '@/components/views/library/image-compress';
import { POOL_LANGUAGE_DIRECTIONS, type PoolAudience } from '@/lib/telegram-pool/parse';
import type { PoolImageView } from '@/components/views/platforms/pool-types';

const LIMIT = 6;
type Images = Record<string, PoolImageView[]>;
const AUDIENCE_OPTIONS: Array<[PoolAudience, string]> = [['any', 'Для всіх'], ['kids', 'Для дітей'], ['adults', 'Для дорослих']];

/**
 * Зображення одного напряму пулу Telegram: до 6, автопост додає одне з них до тексту цього напряму й чергує їх між днями.
 * Зберігаються одразу (кожне — окремий запит), видалення теж одразу: це не текст, який можна втратити.
 * Аудиторія зображення: дитячі не підуть із текстом для дорослих і навпаки («Для всіх» — з будь-яким).
 */
export function PoolImages({ direction, images, onChange }: { direction: string; images: Images; onChange: (images: Images) => void }) {
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const list = images[direction] ?? [];
  const borrowed = !list.length && POOL_LANGUAGE_DIRECTIONS.includes(direction) && (images['Іноземні мови'] ?? []).length > 0;

  const upload = async (files: File[]) => {
    setBusy(true);
    let added = 0;
    try {
      for (const file of files.slice(0, Math.max(0, LIMIT - list.length))) {
        const blob = await compressImage(file, 600 * 1024);
        const data = new FormData();
        data.append('poolDirection', direction);
        data.append('file', new File([blob], `${file.name.replace(/\.[^.]+$/u, '').slice(0, 100) || 'pool'}.jpg`, { type: 'image/jpeg' }));
        const response = await fetch('/api/library/image', { method: 'POST', body: data });
        const body = await response.json().catch(() => ({})) as { images?: Images; error?: string };
        if (!response.ok || !body.images) throw new Error(body.error || 'Не вдалося зберегти зображення.');
        onChange(body.images);
        added += 1;
      }
      if (files.length > LIMIT - list.length) toast.push({ message: `Додано ${added}: на напрям не більше ${LIMIT} зображень.`, duration: 7000 });
      else toast.push({ message: added === 1 ? 'Зображення додано.' : `Додано зображень: ${added}.`, tone: 'ok' });
    } catch (reason) {
      toast.push({ message: humanError(reason, 'Не вдалося зберегти зображення.'), tone: 'hot', duration: 7000 });
    } finally {
      setBusy(false);
    }
  };

  const setAudience = async (sha: string, audience: PoolAudience) => {
    setBusy(true);
    try {
      const data = new FormData();
      data.append('poolDirection', direction);
      data.append('pool', sha);
      data.append('poolAudience', audience);
      const response = await fetch('/api/library/image', { method: 'POST', body: data });
      const body = await response.json().catch(() => ({})) as { images?: Images; error?: string };
      if (!response.ok || !body.images) throw new Error(body.error || 'Не вдалося змінити аудиторію зображення.');
      onChange(body.images);
    } catch (reason) {
      toast.push({ message: humanError(reason, 'Не вдалося змінити аудиторію зображення.'), tone: 'hot' });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (sha: string) => {
    setBusy(true);
    try {
      const response = await fetch(`/api/library/image?pool=${sha}&direction=${encodeURIComponent(direction)}`, { method: 'DELETE' });
      const body = await response.json().catch(() => ({})) as { images?: Images; error?: string };
      if (!response.ok || !body.images) throw new Error(body.error || 'Не вдалося видалити зображення.');
      onChange(body.images);
    } catch (reason) {
      toast.push({ message: humanError(reason, 'Не вдалося видалити зображення.'), tone: 'hot' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label={`Зображення напряму «${direction}»`} className="flex flex-col gap-3 rounded-inner border border-line p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="m-0 text-sm font-medium">Зображення «{direction}» <span className="font-mono text-xs font-normal tabular-nums text-ink-2">{list.length}/{LIMIT}</span></p>
        <Button variant="outline" size="sm" disabled={busy || list.length >= LIMIT} onClick={() => input.current?.click()}>{busy ? 'Зберігаю…' : 'Додати зображення'}</Button>
        <input ref={input} type="file" accept="image/jpeg,image/png,image/webp" multiple hidden onChange={(event) => { const files = [...(event.target.files ?? [])]; event.target.value = ''; if (files.length) void upload(files); }} />
      </div>
      {list.length ? (
        <ul className="m-0 flex list-none flex-wrap gap-3 p-0">
          {list.map(({ sha, audience }, index) => (
            <li key={sha} className="flex w-36 flex-col gap-1.5">
              <div className="relative aspect-square overflow-hidden rounded-field border border-line bg-cover bg-center" style={{ backgroundImage: `url(/api/library/image?pool=${sha})` }}>
                <span className="sr-only">Зображення {index + 1}</span>
                <Button variant="ghost" size="sm" className="absolute right-1 top-1 size-7 p-0" disabled={busy} aria-label={`Видалити зображення ${index + 1}`} onClick={() => void remove(sha)}><X aria-hidden="true" className="size-3.5" strokeWidth={1.5} /></Button>
              </div>
              <Select aria-label={`Для кого зображення ${index + 1}`} value={audience} disabled={busy} onChange={(event) => void setAudience(sha, event.target.value as PoolAudience)}>
                {AUDIENCE_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </Select>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="m-0 text-xs text-ink-2">
        {borrowed ? 'Поки своїх немає, тексти цього напряму беруть зображення «Іноземні мови». ' : ''}
        Автопост додає до тексту цього напряму одне із зображень і чергує їх: у тому самому чаті день за днем ідуть різні. Зображення «Для дітей» не йде з текстом для дорослих і навпаки; текст для всіх бере аудиторію чату за назвою. Текст понад 1024 символи йде без зображення.
      </p>
    </section>
  );
}
