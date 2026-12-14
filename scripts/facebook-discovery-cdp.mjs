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

// Список груп із пошуку груп: назва, адреса, учасники й публічність (текст картки; інтерфейс власника може бути російським).
const READ_GROUPS_JS = `(()=>{const seen=new Map();
  for(const a of document.querySelectorAll('[role="main"] a[href*="/groups/"]')){
    const href=a.href.split('?')[0];const title=(a.innerText||'').trim();
    if(!title||!/\\/groups\\/[^/]+\\/?$/.test(href)||seen.has(href))continue;
    let box=a;for(let i=0;i<8&&box&&!/(Участники|Members|Учасники)/.test(box.innerText||'');i++)box=box.parentElement;
    const info=box?.innerText||'';
    const m=info.match(/(?:Участники|Members|Учасники|учасників|участников)[:\\s]*([\\d.,]+)\\s*(тыс|тис|K)?/i);
    const members=m?Math.round(parseFloat(m[1].replace(',','.'))*(m[2]?1000:1)):null;
    seen.set(href,{url:href,title:title.slice(0,180),members,public:/(Общедоступн|Public|Публічн|Відкрит)/i.test(info)});
  }
  return [...seen.values()];})()`;

/** Відкрити адресу у власній вкладці й прочитати текст і посилання (кілька прокруток). */
async function readFacebookPage({ cdpBaseUrl, url, scrolls = 4, groups = false }) {
  const base = cdpBaseUrl ? normalizeLocalCdpBaseUrl(cdpBaseUrl) : null;
  if (!base) return { kind: 'blocked', reason: 'cdp_not_configured' };
  let page;
  try { page = await findOrCreateFacebookPage(base); } catch { return { kind: 'blocked', reason: 'cdp_unavailable' }; }
  if (!page?.webSocketDebuggerUrl || !isLocalCdpWebSocketUrl(page.webSocketDebuggerUrl)) return { kind: 'blocked', reason: 'cdp_websocket_not_local' };
  const client = await createCdpClient(page.webSocketDebuggerUrl);
  const evaluate = async (expression) => (await client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }))?.result?.value;
  try {
    await enterBackgroundMode(client);
    await client.send('Page.navigate', { url });
    await sleep(7_000);
    const state = await evaluate(STATE_JS);
    if (state?.checkpoint) return { kind: 'blocked', reason: 'facebook_checkpoint' };
    if (state?.login) return { kind: 'blocked', reason: 'facebook_not_authenticated' };
    let text = '';
    const links = new Set();
    let posts = 0;
    const found = new Map();
    for (let index = 0; index <= scrolls; index++) {
      const read = (await evaluate(READ_MAIN_JS)) || { text: '', links: [], posts: 0 };
      text += '\n' + read.text;
      for (const link of read.links) links.add(link);
      posts = Math.max(posts, read.posts);
      if (groups) for (const group of (await evaluate(READ_GROUPS_JS)) || []) if (!found.has(group.url)) found.set(group.url, group);
      if (index < scrolls) {
        await evaluate('window.scrollBy(0, window.innerHeight * 2)');
        await sleep(2_500 + Math.floor(Math.random() * 1_500));
      }
    }
    return { kind: 'result', text, links: [...links], posts, groups: [...found.values()] };
  } catch (error) {
    return { kind: 'blocked', reason: 'facebook_page_failed', detail: error instanceof Error ? error.message : String(error) };
  } finally {
    try { client.close(); } catch {}
    // Вкладка закривається після кожного запиту: id у пам'яті губився з перезапуском runner, і вкладки Facebook накопичувались (14.12: чотири).
    try { await fetch(`${base}/json/close/${page.id}`, { signal: AbortSignal.timeout(4_000) }); } catch {}
    if (ownTabId === page.id) ownTabId = '';
  }
}

function invitesFromPage(read) {
  // Контекст запрошення — рядки довкола нього (назва групи, місто), щоб Work OS бачив, про що група.
  const lines = read.text.split('\n');
  const contextOf = (link) => {
    const code = link.split('/').pop().split('?')[0].slice(0, 12);
    const at = lines.findIndex((line) => line.includes(code));
    return at < 0 ? '' : lines.slice(Math.max(0, at - 8), at + 3).join('\n').slice(0, 1500);
  };
  const haystack = read.text + '\n' + read.links.join('\n');
  const invites = new Map();
  for (const link of [...completeWhatsappInvites(haystack), ...completeViberInvites(haystack)]) {
    if (!invites.has(link)) invites.set(link, { link, text: contextOf(link), url: '' });
  }
  return [...invites.values()];
}

/** Свіжі дописи за запитом → запрошення WhatsApp і посилання Viber. */
export async function searchFacebookPostsForInvites({ cdpBaseUrl, query, scrolls = 5 } = {}) {
  // Лише свіжі дописи (фільтр recent_posts): без нього пошук повертає ті самі старі дописи для будь-якого міста (замір 14.12).
  const read = await readFacebookPage({ cdpBaseUrl, scrolls, url: `${FACEBOOK}search/posts/?q=${encodeURIComponent(query)}&filters=${RECENT_POSTS_FILTER}` });
  if (read.kind !== 'result') return read;
  return { kind: 'result', posts: read.posts, invites: invitesFromPage(read) };
}

/** Публічні групи за запитом (найбільші першими). */
export async function searchFacebookGroups({ cdpBaseUrl, query, scrolls = 2 } = {}) {
  const read = await readFacebookPage({ cdpBaseUrl, scrolls, groups: true, url: `${FACEBOOK}search/groups/?q=${encodeURIComponent(query)}` });
  if (read.kind !== 'result') return read;
  return { kind: 'result', groups: read.groups.sort((a, b) => (b.members || 0) - (a.members || 0)) };
}

/** Пошук усередині публічної групи (без вступу) → запрошення. */
export async function searchFacebookGroupForInvites({ cdpBaseUrl, groupUrl, query, scrolls = 3 } = {}) {
  const read = await readFacebookPage({ cdpBaseUrl, scrolls, url: `${String(groupUrl).replace(/\/$/, '')}/search/?q=${encodeURIComponent(query)}` });
  if (read.kind !== 'result') return read;
  return { kind: 'result', posts: read.posts, invites: invitesFromPage(read) };
}
