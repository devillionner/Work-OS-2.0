// Джерело автопошуку «Facebook» (рішення власника 2026-12-14): пошук публічних дописів за запитом про місто й читання посилань
// на WhatsApp і Viber у них. Лише читання: без вступу в групи, без вподобань, коментарів і дописів. Окрема вкладка facebook.com
// у браузері runner (власник один раз входить сам; паролі й коди runner не бачить). Перевірка входу чи «checkpoint» — зупинка,
// а не обхід.
import { enterBackgroundMode, openBackgroundTab } from './cdp-background.mjs';
import { createCdpClient, isLocalCdpWebSocketUrl, normalizeLocalCdpBaseUrl } from './whatsapp-web-cdp.mjs';
import { completeViberInvites, completeWhatsappInvites } from './telegram-web-cdp.mjs';

const FACEBOOK = 'https://www.facebook.com/';
const RECENT_POSTS_FILTER = encodeURIComponent(Buffer.from(JSON.stringify({ 'recent_posts:0': JSON.stringify({ name: 'recent_posts', args: '' }) })).toString('base64'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Лише власна вкладка runner (її id пам'ятається): 14.12 задача взяла чужу вкладку facebook.com і зіпсувала її сторінку.
let ownTabId = '';
async function findOrCreateFacebookPage(base) {
  const response = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(4_000) });
  if (!response.ok) throw new Error(`CDP list HTTP ${response.status}`);
  const own = (await response.json()).find((page) => page?.type === 'page' && page.id === ownTabId && page.webSocketDebuggerUrl);
  if (own) return own;
  const created = await openBackgroundTab(base, FACEBOOK);
  ownTabId = String(created?.id || '');
  return created;
}

// Текст допису в `div[aria-posinset]` здебільшого порожній (замір 14.12): читаємо весь `[role=main]` і всі посилання в ньому
// (l.facebook.com/l.php?u=… розгортаються).
const READ_MAIN_JS = `(()=>{
  const unwrap=href=>{try{const u=new URL(href,location.href);if(/(^|\\.)l\\.facebook\\.com$/.test(u.hostname)||u.pathname==='/l.php')return u.searchParams.get('u')||href;return href;}catch{return href;}};
  const main=document.querySelector('[role="main"]')||document.body;
  return {text:(main.innerText||'').slice(0,60000),links:[...main.querySelectorAll('a[href]')].map(a=>unwrap(a.href)).filter(h=>/whatsapp|viber/i.test(h)).slice(0,200),
    posts:main.querySelectorAll('div[aria-posinset], [role="article"]').length};
})()`;

const STATE_JS = `(()=>({url:location.href,login:Boolean(document.querySelector('input[name="email"], input[name="pass"], form[action*="login"]')),
  checkpoint:/checkpoint|two_step|captcha/i.test(location.href),title:document.title.slice(0,120)}))()`;

/**
 * Один пошуковий запит: дописи за запитом (кілька прокруток), з них — запрошення WhatsApp і посилання Viber.
 * { kind:'result', posts, invites:[{link,text,url}] } або { kind:'blocked', reason }.
 */
export async function searchFacebookPostsForInvites({ cdpBaseUrl, query, scrolls = 5 } = {}) {
  const base = cdpBaseUrl ? normalizeLocalCdpBaseUrl(cdpBaseUrl) : null;
  if (!base) return { kind: 'blocked', reason: 'cdp_not_configured' };
  let page;
  try { page = await findOrCreateFacebookPage(base); } catch { return { kind: 'blocked', reason: 'cdp_unavailable' }; }
  if (!page?.webSocketDebuggerUrl || !isLocalCdpWebSocketUrl(page.webSocketDebuggerUrl)) return { kind: 'blocked', reason: 'cdp_websocket_not_local' };
  const client = await createCdpClient(page.webSocketDebuggerUrl);
  const evaluate = async (expression) => (await client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }))?.result?.value;
  try {
    await enterBackgroundMode(client);
    // Лише свіжі дописи (фільтр recent_posts): без нього пошук повертає ті самі старі дописи для будь-якого міста (замір 14.12).
    await client.send('Page.navigate', { url: `${FACEBOOK}search/posts/?q=${encodeURIComponent(query)}&filters=${RECENT_POSTS_FILTER}` });
    await sleep(7_000);
    const state = await evaluate(STATE_JS);
    if (state?.checkpoint) return { kind: 'blocked', reason: 'facebook_checkpoint' };
    if (state?.login) return { kind: 'blocked', reason: 'facebook_not_authenticated' };
    let text = '';
    const links = new Set();
    let posts = 0;
    for (let index = 0; index <= scrolls; index++) {
      const page = (await evaluate(READ_MAIN_JS)) || { text: '', links: [], posts: 0 };
      text += '\n' + page.text;
      for (const link of page.links) links.add(link);
      posts = Math.max(posts, page.posts);
      if (index < scrolls) {
        await evaluate('window.scrollBy(0, window.innerHeight * 2)');
        await sleep(2_500 + Math.floor(Math.random() * 1_500));
      }
    }
    // Контекст запрошення — рядки довкола нього (назва групи, місто), щоб Work OS бачив, про що група.
    const lines = text.split('\n');
    const contextOf = (link) => {
      const code = link.split('/').pop().split('?')[0].slice(0, 12);
      const at = lines.findIndex((line) => line.includes(code));
      return at < 0 ? '' : lines.slice(Math.max(0, at - 8), at + 3).join('\n').slice(0, 1500);
    };
    const invites = new Map();
    for (const link of [...completeWhatsappInvites(text + '\n' + [...links].join('\n')), ...completeViberInvites(text + '\n' + [...links].join('\n'))]) {
      if (!invites.has(link)) invites.set(link, { link, text: contextOf(link), url: '' });
    }
    return { kind: 'result', posts, invites: [...invites.values()] };
  } catch (error) {
    return { kind: 'blocked', reason: 'facebook_page_failed', detail: error instanceof Error ? error.message : String(error) };
  } finally {
    try { client.close(); } catch {}
  }
}
