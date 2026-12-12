/** Спільне форматування виплат для «Налаштування → Оплати» й картки «Виплати» в «Аналітиці». */
export const money = (cents: number) => new Intl.NumberFormat('uk-UA', { style: 'currency', currency: 'UAH', maximumFractionDigits: cents % 100 ? 2 : 0 }).format(cents / 100);
export const formatPayDate = (value: string) => { const [year, month, day] = value.split('-'); return `${day}.${month}.${year}`; };
export const formatPayRange = (from: string, to: string) => `${formatPayDate(from)} — ${formatPayDate(to)}`;
