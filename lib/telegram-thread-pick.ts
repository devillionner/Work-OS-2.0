// Вибір гілки форуму під матеріал: чиста функція без бази, щоб план, видача задачі й перевірка після відправки брали ту саму гілку.
import { canonicalDirection } from './directions.ts';

export type PickableThread = { id: string; title: string };

const fold = (value: string) => canonicalDirection(value).toLocaleLowerCase('uk-UA');

/**
 * Гілка, куди піде матеріал: перша вибрана, чия назва містить напрям матеріалу (теги оголошення), інакше перша вибрана гілка.
 * Одна гілка або матеріал без напрямів (власний текст, пул Telegram) — перша. Порядок вибраних гілок задає власник.
 */
export function pickThreadForAd<T extends PickableThread>(threads: readonly T[], adTags: readonly string[]): T | null {
  if (!threads.length) return null;
  if (threads.length === 1) return threads[0];
  const tags = adTags.map(fold).filter((tag) => tag.length >= 3);
  if (tags.length) {
    const match = threads.find((thread) => { const title = thread.title.toLocaleLowerCase('uk-UA'); return tags.some((tag) => title.includes(tag)); });
    if (match) return match;
  }
  return threads[0];
}
