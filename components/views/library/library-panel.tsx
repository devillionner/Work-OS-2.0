'use client';

import { useId, useMemo, useRef, useState } from 'react';
import { Panel } from '@/components/shell/panel';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Field } from '@/components/ui/field';
import { Ghost } from '@/components/ui/ghost';
import { Input, Textarea } from '@/components/ui/input';
import { MultiSelect, SearchSelect, type SearchOption } from '@/components/ui/combobox';
import { Segmented } from '@/components/ui/segmented';
import { Select } from '@/components/ui/select';
import { useToast } from '@/components/ui/toast';
import { useRemote } from '@/components/views/shared/use-remote';
import { LIBRARY_ADVERTISEMENT_PLATFORMS, canonicalLibraryPlatform, cleanLibraryPlatforms } from '@/lib/library';
import { FUNNEL_STAGES } from '@/lib/leads/domain/validation';
import { sameName, type Dictionaries } from '@/lib/library-dictionaries';
import type { ScriptFieldKey } from '@/lib/script-fields';
import { labels as leadLabels } from '@/components/views/leads/client';
import { InsertFieldMenu, ScriptTextEditor } from './script-editor';
import { compressImage } from './image-compress';
import { collectionLabel, formFromItem, formatStamp, newForm, platformLabel, type Form, type Item, type LibraryCollectionKey } from './types';
import { humanError } from '@/components/ui/human-error';

type PanelTab = 'edit' | 'history';
type Version = {
  id: string; versionNumber: number; action: 'create' | 'update' | 'archive' | 'restore'; collection: string; title: string;
  ukText: string; ruText: string; notes: string; tags: string[]; platforms: string[]; archivedAt: number | null; savedAt: number;
};
const ACTIONS: Record<string, string> = { create: 'Створено', update: 'Оновлено', archive: 'Архівовано', restore: 'Відновлено' };

function History({ item }: { item: Item }) {
  const [attempt, setAttempt] = useState(0);
  const { data, error } = useRemote<{ versions?: Version[]; usage?: { publications: number; chats: number } | null }>(`/api/library/history?id=${encodeURIComponent(item.id)}`, { refresh: attempt, fallback: 'Не вдалося завантажити історію.' });
  const versions = data?.versions ?? null;
  if (error && !versions) {
    return (
      <div className="flex flex-col items-start gap-3">
        <p role="alert" className="m-0 text-sm text-hot">{error}</p>
        <Button variant="outline" size="sm" onClick={() => setAttempt((value) => value + 1)}>Спробувати ще раз</Button>
      </div>
    );
  }
  if (!versions) return <div aria-busy="true" className="flex flex-col gap-3"><Ghost className="h-16 rounded-inner" /><Ghost className="h-16 rounded-inner" /><Ghost className="h-16 rounded-inner" /></div>;
  const usage = data?.usage ?? null;
  const usageLine = usage ? <p className="m-0 text-sm text-ink-2">{usage.publications ? <>За 30 днів: <span className="tabular-nums text-ink">{usage.publications}</span> {plural(usage.publications, 'публікація', 'публікації', 'публікацій')} у <span className="tabular-nums text-ink">{usage.chats}</span> {plural(usage.chats, 'чаті', 'чатах', 'чатах')}.</> : 'За 30 днів це оголошення не виходило.'}</p> : null;
  if (versions.length === 0) return <div className="flex flex-col gap-3">{usageLine}<EmptyState text="Історія цього матеріалу ще порожня." /></div>;
  return (
    <div className="flex flex-col gap-3">
    {usageLine}
    <ol className="m-0 flex list-none flex-col gap-3 p-0">
      {versions.map((version) => (
        <li key={version.id} className="rounded-inner border border-line">
          <details>
            <summary className="flex cursor-pointer items-center justify-between gap-3 px-4 py-3">
              <span className="min-w-0">
                <span className="block text-sm font-medium"><span className="font-mono">v{version.versionNumber}</span> · {ACTIONS[version.action] ?? version.action}</span>
                {version.title !== item.title ? <span className="block truncate text-xs text-ink-2">{version.title}</span> : null}
              </span>
              <time dateTime={new Date(version.savedAt * 1000).toISOString()} className="shrink-0 font-mono text-xs text-ink-2">{formatStamp(version.savedAt)}</time>
            </summary>
            <div className="flex flex-col gap-2 px-4 pb-4">
              {version.notes ? <p className="m-0 text-xs text-ink-2">{version.notes}</p> : null}
              {version.ukText ? <pre className="m-0 whitespace-pre-wrap rounded-field bg-sunken p-3 font-sans text-[13px]">{version.ukText}</pre> : null}
              {version.ruText ? <pre className="m-0 whitespace-pre-wrap rounded-field bg-sunken p-3 font-sans text-[13px]">{version.ruText}</pre> : null}
              <p className="m-0 text-xs text-ink-2">Теги: {version.tags.join(', ') || '—'} · Платформи: {version.platforms.join(', ') || '—'}</p>
            </div>
          </details>
        </li>
      ))}
    </ol>
    </div>
  );
}

const plural = (count: number, one: string, few: string, many: string) => {
  const tens = count % 100;
  const last = count % 10;
  if (tens >= 11 && tens <= 14) return many;
  if (last === 1) return one;
  return last >= 2 && last <= 4 ? few : many;
};

/** «Назва · варіант 2» → «Назва · варіант 3»; без номера — «· варіант 2». */
const variantTitle = (title: string) => {
  const match = /^(.*?)s*·s*варіантs+(d+)$/u.exec(title.trim());
  return (match ? `${match[1]} · варіант ${Number(match[2]) + 1}` : `${title.trim()} · варіант 2`).slice(0, 200);
};

type DictionaryPayload = { dictionaries: Dictionaries };
const STAGE_NONE = '';
const NO_BRANCH = '__none';

const toOptions = (names: readonly string[]): SearchOption[] => names.map((name) => ({ value: name, label: name }));
const withValues = (names: readonly string[], values: readonly string[]) => [...names, ...values.filter((value) => !names.some((name) => sameName(name, value)))];

/** Inspector матеріалу: «Матеріал» (редактор) й «Історія»; збереження створює нову версію. */
export function LibraryPanel({ open, onOpenChange, collection, item, onSaved, onChanged, onMakePersonal }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  collection: LibraryCollectionKey;
  item: Item | null;
  onSaved: (item: Item) => void;
  onChanged: (closePanel: boolean) => void;
  /** Офіційний скрипт → власна копія в «Особистих скриптах». */
  onMakePersonal?: (item: Item) => void;
}) {
  const toast = useToast();
  const id = useId();
  const [tab, setTab] = useState<PanelTab>('edit');
  const [language, setLanguage] = useState<'uk' | 'ru'>('uk');
  const [form, setForm] = useState<Form>(() => (item ? formFromItem(item) : newForm(collection)));
  const [saving, setSaving] = useState(false);
  const [archiveAsk, setArchiveAsk] = useState(false);
  const insertRef = useRef<(key: ScriptFieldKey) => void>(() => {});
  const fileInput = useRef<HTMLInputElement | null>(null);
  // Фото оголошення змінюється одразу й окремо від збереження тексту: нову версію воно не створює.
  const [imageKey, setImageKey] = useState<string | null>(item?.imageKey ?? null);
  const [imageBusy, setImageBusy] = useState(false);
  const [created, setCreated] = useState<{ tags: string[]; branches: string[] }>({ tags: [], branches: [] });
  const dictionaries = useRemote<DictionaryPayload>('/api/library/dictionaries', { enabled: open, revalidateOnEnable: true, fallback: 'Не вдалося завантажити довідники.' }).data?.dictionaries ?? null;
  const ad = collection === 'advertisement';
  const script = collection === 'official_script' || collection === 'personal_script';
  const knowledge = collection === 'knowledge';
  const archived = item?.archivedAt != null;
  const locked = saving || archived;

  const directionNames = useMemo(() => withValues(dictionaries?.directions ?? [], form.tags.filter((tag) => (dictionaries?.directions ?? []).some((name) => sameName(name, tag)))), [dictionaries, form.tags]);
  const selectedDirections = form.tags.filter((tag) => directionNames.some((name) => sameName(name, tag)));
  const selectedTags = form.tags.filter((tag) => !selectedDirections.includes(tag));
  const tagNames = useMemo(() => withValues([...(dictionaries?.tags ?? []), ...created.tags], selectedTags), [dictionaries, created.tags, selectedTags]);
  const branchNames = useMemo(() => withValues([...(dictionaries?.branches ?? []), ...created.branches], form.branch ? [form.branch] : []), [dictionaries, created.branches, form.branch]);
  const platformOptions: SearchOption[] = useMemo(() => withValues([...LIBRARY_ADVERTISEMENT_PLATFORMS], form.platforms).map((value) => ({ value, label: platformLabel(value) })), [form.platforms]);
  const unsupported = ad && item ? item.platforms.filter((value) => !canonicalLibraryPlatform(value)) : [];
  const incomplete = ad && !form.ukText.trim();
  // «Лише свій напрям» без жодного напряму нікуди б не йшло, тому зберегти таке оголошення не дозволяємо.
  const exclusiveWithoutDirection = ad && form.scope === 'exclusive' && selectedDirections.length === 0;
  const canSave = Boolean(form.title.trim()) && (ad ? !incomplete && form.platforms.length > 0 && !exclusiveWithoutDirection : Boolean(form.ukText.trim() || form.ruText.trim()));
  const currentKey = language === 'uk' ? 'ukText' : 'ruText';

  const set = (patch: Partial<Form>) => setForm((current) => ({ ...current, ...patch }));

  const save = async () => {
    setSaving(true);
    try {
      const response = await fetch('/api/library', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'save', id: item?.id, version: item?.version, collection, ...form }) });
      const body = await response.json().catch(() => ({})) as { id?: string; version?: number; updatedAt?: number; error?: string };
      if (!response.ok) throw new Error(body.error || 'Не вдалося зберегти матеріал.');
      if (!body.id || !body.version || !body.updatedAt) throw new Error('Не вдалося підтвердити збереження.');
      onSaved({
        id: body.id, kind: ad ? 'advertisement' : 'script', collection, version: body.version, title: form.title.trim(), ukText: form.ukText, ruText: form.ruText, notes: form.notes,
        tags: [...form.tags], platforms: [...form.platforms], stage: script && form.stage ? form.stage : null, branch: script ? form.branch : '', originId: item?.originId ?? null, templateKey: item?.templateKey ?? null,
        usedTodayPlatforms: item?.usedTodayPlatforms ?? [], scope: ad ? form.scope : 'wide', imageKey: item?.imageKey ?? imageKey, archivedAt: null, updatedAt: body.updatedAt,
      });
      toast.push({ message: `Збережено · v${body.version}.`, tone: 'ok' });
    } catch (reason) {
      toast.push({ message: humanError(reason, 'Не вдалося зберегти матеріал.'), tone: 'hot', duration: 7000 });
      onChanged(false);
    } finally {
      setSaving(false);
    }
  };

  // «Дублювати як варіант» (варіант Б, docs/proposals/ad-variants.md): нове оголошення з тими самими напрямами, охопленням і платформами
  // та фото; власник міняє текст чи фото, а автопост роздає варіанти по чатах сам (`assignLibraryAds`).
  const duplicate = async () => {
    if (!item) return;
    setSaving(true);
    try {
      const response = await fetch('/api/library', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'save', collection, ...form, title: variantTitle(form.title) }) });
      const body = await response.json().catch(() => ({})) as { id?: string; version?: number; updatedAt?: number; error?: string };
      if (!response.ok || !body.id || !body.version || !body.updatedAt) throw new Error(body.error || 'Не вдалося створити варіант.');
      let copiedImage: string | null = null;
      if (imageKey) {
        // Фото копіюється через наявні маршрути: прочитати фото оригіналу й зберегти його для нового оголошення.
        const source = await fetch(`/api/library/image?id=${encodeURIComponent(item.id)}`);
        if (source.ok) {
          const blob = await source.blob();
          const data = new FormData();
          data.append('id', body.id);
          data.append('file', new File([blob], 'ad.jpg', { type: blob.type || 'image/jpeg' }));
          const saved = await fetch('/api/library/image', { method: 'POST', body: data });
          const savedBody = await saved.json().catch(() => ({})) as { imageKey?: string };
          copiedImage = saved.ok && savedBody.imageKey ? savedBody.imageKey : null;
        }
      }
      onSaved({
        id: body.id, kind: 'advertisement', collection, version: body.version, title: variantTitle(form.title), ukText: form.ukText, ruText: form.ruText, notes: form.notes,
        tags: [...form.tags], platforms: [...form.platforms], stage: null, branch: '', originId: null, templateKey: null,
        usedTodayPlatforms: [], scope: form.scope, imageKey: copiedImage, archivedAt: null, updatedAt: body.updatedAt,
      });
      toast.push({ message: imageKey && !copiedImage ? 'Варіант створено, але фото не скопіювалось: додай його вручну.' : 'Варіант створено: зміни текст чи фото й збережи.', tone: imageKey && !copiedImage ? 'hot' : 'ok', duration: 7000 });
    } catch (reason) {
      toast.push({ message: humanError(reason, 'Не вдалося створити варіант.'), tone: 'hot', duration: 7000 });
    } finally {
      setSaving(false);
    }
  };

  const changeArchive = async () => {
    if (!item) return;
    const action = item.archivedAt === null ? 'archive' : 'restore';
    setSaving(true);
    try {
      const response = await fetch('/api/library', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, id: item.id, version: item.version }) });
      const body = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(body.error || 'Не вдалося змінити матеріал.');
      toast.push({ message: action === 'archive' ? 'Переміщено в архів.' : 'Матеріал відновлено.', tone: 'ok' });
      setArchiveAsk(false);
      onChanged(true);
    } catch (reason) {
      toast.push({ message: humanError(reason, 'Не вдалося змінити матеріал.'), tone: 'hot' });
      onChanged(false);
    } finally {
      setSaving(false);
    }
  };

  const uploadImage = async (file: File) => {
    if (!item) return;
    setImageBusy(true);
    try {
      const blob = await compressImage(file, 600 * 1024);
      const data = new FormData();
      data.append('id', item.id);
      data.append('file', new File([blob], `${file.name.replace(/\.[^.]+$/u, '').slice(0, 100) || 'ad'}.jpg`, { type: 'image/jpeg' }));
      const response = await fetch('/api/library/image', { method: 'POST', body: data });
      const body = await response.json().catch(() => ({})) as { imageKey?: string; error?: string };
      if (!response.ok || !body.imageKey) throw new Error(body.error || 'Не вдалося зберегти фото оголошення.');
      setImageKey(body.imageKey);
      toast.push({ message: 'Фото оголошення збережено.', tone: 'ok' });
      onChanged(false);
    } catch (reason) {
      toast.push({ message: humanError(reason, 'Не вдалося зберегти фото оголошення.'), tone: 'hot', duration: 7000 });
    } finally {
      setImageBusy(false);
    }
  };

  const removeImage = async () => {
    if (!item) return;
    setImageBusy(true);
    try {
      const response = await fetch(`/api/library/image?id=${encodeURIComponent(item.id)}`, { method: 'DELETE' });
      if (!response.ok) throw new Error('Не вдалося прибрати фото оголошення.');
      setImageKey(null);
      toast.push({ message: 'Фото оголошення прибрано.' });
      onChanged(false);
    } catch (reason) {
      toast.push({ message: humanError(reason, 'Не вдалося прибрати фото оголошення.'), tone: 'hot' });
    } finally {
      setImageBusy(false);
    }
  };

  const copy = async () => {
    const text = form[currentKey];
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast.push({ message: `Скопійовано ${language === 'uk' ? 'UA' : 'RU'}.` });
    } catch {
      toast.push({ message: 'Не вдалося скопіювати текст.', tone: 'hot' });
    }
  };

  const languageLabel = (code: 'uk' | 'ru') => {
    const base = code === 'uk' ? 'Українська' : 'Російська';
    return ad && code === 'uk' && !form.ukText.trim() ? `${base} · порожньо` : base;
  };
  const placeholder = language === 'uk' ? (knowledge ? 'Інструкція або відповідь українською' : 'Текст українською') : (knowledge ? 'Російська версія, якщо потрібна' : 'Текст російською');

  return (
    <>
      <Panel<PanelTab>
        open={open}
        onOpenChange={onOpenChange}
        title={item ? item.title : 'Новий матеріал'}
        subtitle={item ? `${collectionLabel(collection)} · v${item.version}` : collectionLabel(collection)}
        tabs={item ? [{ value: 'edit', label: 'Матеріал' }, { value: 'history', label: 'Історія' }] : undefined}
        tab={item ? tab : undefined}
        onTabChange={item ? setTab : undefined}
        footer={tab === 'edit' || !item ? (
          <div className="flex items-center justify-between gap-3">
            <span className="flex items-center gap-1">
              {item ? <Button variant="ghost" size="sm" disabled={saving} onClick={() => (archived ? void changeArchive() : setArchiveAsk(true))}>{archived ? 'Відновити' : 'В архів'}</Button> : null}
              {item && ad && !archived ? <Button variant="outline" size="sm" disabled={saving || !canSave} onClick={() => void duplicate()}>Дублювати як варіант</Button> : null}
              {item && collection === 'official_script' && onMakePersonal && !archived ? <Button variant="outline" size="sm" disabled={saving} onClick={() => onMakePersonal(item)}>Зробити свою версію</Button> : null}
            </span>
            {archived ? null : <Button variant="action" size="sm" busy={saving} disabled={!canSave} onClick={() => void save()}>{saving ? 'Зберігаємо…' : 'Зберегти нову версію'}</Button>}
          </div>
        ) : undefined}
      >
        {item && tab === 'history' ? <History item={item} /> : (
          <div className="flex flex-col gap-5">
            {archived ? <p className="m-0 text-[13px] text-ink-2">Матеріал в архіві: щоб редагувати, спершу відновити його.</p> : null}
            {item?.originId ? <p className="m-0 text-[13px] text-ink-2">Власна версія офіційного скрипту: оригіналу це не змінює.</p> : null}
            <Field label="Назва" htmlFor={`${id}-title`}>
              <Input id={`${id}-title`} disabled={locked} value={form.title} onChange={(event) => set({ title: event.target.value })} placeholder={knowledge ? 'Як підготувати учня до пробного' : script ? 'Привітання після відгуку' : 'Англійська — батьки школярів'} />
            </Field>

            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Segmented<'uk' | 'ru'> label="Мова тексту" size="sm" value={language} onValueChange={setLanguage} items={[{ value: 'uk', label: languageLabel('uk') }, { value: 'ru', label: languageLabel('ru') }]} />
                <span className="flex items-center gap-1">
                  {script ? <InsertFieldMenu disabled={locked} onPick={(key) => insertRef.current(key)} /> : null}
                  {form[currentKey] ? <Button variant="ghost" size="sm" onClick={() => void copy()}>Копіювати</Button> : null}
                </span>
              </div>
              {script ? (
                <ScriptTextEditor key={language} id={`${id}-text`} value={form[currentKey]} onChange={(value) => set({ [currentKey]: value })} disabled={locked} placeholder={placeholder} inserter={(insert) => { insertRef.current = insert; }} />
              ) : (
                <Textarea id={`${id}-text`} disabled={locked} rows={8} value={form[currentKey]} onChange={(event) => set({ [currentKey]: event.target.value })} placeholder={placeholder} />
              )}
              <p className="m-0 flex items-center justify-between gap-3 text-xs text-ink-2">
                <span>{incomplete ? 'Оголошення має містити український текст.' : script ? 'Поля в дужках підставляються з даних ліда й уроку.' : ''}</span>
                <span className="font-mono">{form[currentKey].length} симв.</span>
              </p>
            </div>

            <div className="flex flex-col gap-4">
              <Field label="Платформи" hint={ad ? 'Де це оголошення можна публікувати' : 'Порожньо: для всіх платформ'}>
                <MultiSelect options={platformOptions} values={form.platforms} onChange={(values) => set({ platforms: values })} disabled={locked} placeholder="Додати платформу" searchPlaceholder="Пошук платформи" />
              </Field>
              <Field label="Напрямки" hint="Без вибраного матеріал універсальний">
                <MultiSelect options={toOptions(directionNames)} values={selectedDirections} onChange={(values) => set({ tags: [...values, ...selectedTags] })} disabled={locked} placeholder="Додати напрямок" searchPlaceholder="Пошук напрямку" />
              </Field>
              <Field label="Теги">
                <MultiSelect
                  options={toOptions(tagNames)}
                  values={selectedTags}
                  onChange={(values) => set({ tags: [...selectedDirections, ...values] })}
                  onCreate={(name) => setCreated((current) => ({ ...current, tags: [...current.tags, name] }))}
                  disabled={locked}
                  placeholder="Додати тег"
                  searchPlaceholder="Пошук або новий тег"
                />
              </Field>
              {ad ? (
                <Field label="Охоплення" hint="Куди йде оголошення в автопості">
                  <div className="flex flex-col gap-2">
                    <Segmented<'wide' | 'exclusive'> label="Охоплення оголошення" size="sm" value={form.scope} onValueChange={(scope) => set({ scope })} items={[{ value: 'wide', label: 'Широке', disabled: locked }, { value: 'exclusive', label: 'Лише свій напрям', disabled: locked }]} />
                    <p className="m-0 text-xs text-ink-2">{form.scope === 'wide' ? 'Широке — у чати свого напряму й без напряму.' : 'Лише свій напрям — тільки в чати з цим напрямом.'}</p>
                    {exclusiveWithoutDirection ? <p role="alert" className="m-0 text-xs text-hot">Для охоплення «Лише свій напрям» додай хоча б один напрямок.</p> : null}
                  </div>
                </Field>
              ) : null}
              {script ? (
                <>
                  <Field label="Етап воронки" hint="До якого етапу ліда скрипт підходить">
                    <Select value={form.stage || STAGE_NONE} disabled={locked} onChange={(event) => set({ stage: event.target.value })}>
                      <option value={STAGE_NONE}>Будь-який етап</option>
                      {FUNNEL_STAGES.map((stage) => <option key={stage} value={stage}>{leadLabels[stage] ?? stage}</option>)}
                    </Select>
                  </Field>
                  <Field label="Гілка" hint="Інтерес ліда, наприклад «екзамени»">
                    <SearchSelect
                      options={[{ value: NO_BRANCH, label: 'Без гілки' }, ...toOptions(branchNames)]}
                      value={form.branch || NO_BRANCH}
                      onChange={(value) => set({ branch: !value || value === NO_BRANCH ? '' : value })}
                      onCreate={(name) => { setCreated((current) => ({ ...current, branches: [...current.branches, name] })); set({ branch: name }); }}
                      disabled={locked}
                      placeholder="Без гілки"
                      searchPlaceholder="Пошук або нова гілка"
                    />
                  </Field>
                </>
              ) : null}
            </div>

            <Field label="Нотатка" htmlFor={`${id}-notes`} hint="Коли та де використовувати">
              <Textarea id={`${id}-notes`} disabled={locked} rows={2} value={form.notes} onChange={(event) => set({ notes: event.target.value })} />
            </Field>
            {ad ? (
              <>
                <Field label="Фото оголошення" hint="Необов’язково: без фото в чат піде лише текст">
                  {item ? (
                    <div className="flex items-center gap-3">
                      <input ref={fileInput} className="sr-only" type="file" accept="image/jpeg,image/png,image/webp" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void uploadImage(file); }} />
                      {imageKey ? <span aria-hidden="true" style={{ backgroundImage: `url(/api/library/image?id=${encodeURIComponent(item.id)}&v=${imageKey.slice(0, 16)})` }} className="size-16 shrink-0 rounded-field border border-line bg-cover bg-center" /> : null}
                      <span className="flex flex-wrap items-center gap-2">
                        <Button variant="outline" size="sm" disabled={imageBusy || archived} onClick={() => fileInput.current?.click()}>{imageBusy ? 'Зберігаємо…' : imageKey ? 'Замінити фото' : 'Додати фото'}</Button>
                        {imageKey ? <Button variant="ghost" size="sm" tone="danger" disabled={imageBusy || archived} onClick={() => void removeImage()}>Прибрати</Button> : null}
                      </span>
                    </div>
                  ) : <p className="m-0 text-xs text-ink-2">Спершу збережи оголошення, тоді можна додати фото.</p>}
                </Field>
                {item && item.usedTodayPlatforms.length ? <p className="m-0 text-[13px] text-ink-2">Сьогодні вже використано: {cleanLibraryPlatforms(item.usedTodayPlatforms).map(platformLabel).join(', ')}.</p> : null}
                {unsupported.length ? <p className="m-0 text-[13px] text-ink-2">Є старі невідомі платформи: {unsupported.join(', ')}. Обери актуальні зі списку перед збереженням.</p> : null}
              </>
            ) : null}
          </div>
        )}
      </Panel>
      {archiveAsk ? <ConfirmDialog
        open
        title="Перемістити матеріал в архів?"
        description={item ? `«${item.title}» зникне з активної бібліотеки, але його можна буде відновити з архіву.` : ''}
        confirmLabel="В архів"
        destructive
        busy={saving}
        onCancel={() => setArchiveAsk(false)}
        onConfirm={() => void changeArchive()}
      /> : null}
    </>
  );
}
