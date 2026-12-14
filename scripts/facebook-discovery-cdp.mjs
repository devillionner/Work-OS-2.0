// Джерело автопошуку «Facebook» (рішення власника 2026-12-14): пошук публічних дописів за запитом про місто й читання посилань
// на WhatsApp і Viber у них. Лише читання: без вступу в групи, без вподобань, коментарів і дописів. Окрема вкладка facebook.com
// у браузері runner (власник один раз входить сам; паролі й коди runner не бачить). Перевірка входу чи «checkpoint» — зупинка,
// а не обхід.
import { enterBackgroundMode, openBackgroundTab } from './cdp-background.mjs';
import { createCdpClient, isLocalCdpWebSocketUrl, normalizeLocalCdpBaseUrl } from './whatsapp-web-cdp.mjs';
import { completeViberInvites, completeWhatsappInvites } from './telegram-web-cdp.mjs';

const FACEBOOK = 'https://www.facebook.com/';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function findOrCreateFacebookPage(base) {
  const response = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(4_000) });
  if (!response.ok) throw new Error(`CDP list HTTP ${response.status}`);
  const pages = (await response.json()).filter((page) => page?.type === 'page' && /^https:\/\/(?:www|web|m)\.facebook\.com\//.test(String(page.url || '')) && page.webSocketDebuggerUrl);
  if (pages.length) return pages[0];
  return openBackgroundTab(base, FACEBOOK);
}

// Посилання у дописах Facebook загорнуті в l.facebook.com/l.php?u=…; текст допису інколи обрізаний («See more»), тож беремо обидва.
const READ_POSTS_JS = `(()=>{
  const unwrap=href=>{try{const u=new URL(href,location.href);if(/(^|\\.)l\\.facebook\\.com$/.test(u.hostname)||u.pathname==='/l.php')return u.searchParams.get('u')||href;return href;}catch{return href;}};
  const posts=[...document.querySelectorAll('[role="article"], div[aria-posinset]')];
  return posts.map(post=>({text:(post.innerText||'').slice(0,4000),links:[...post.querySelectorAll('a[href]')].map(a=>unwrap(a.href)).filter(h=>/whatsapp|viber/i.test(h)).slice(0,20),
    url:([...post.querySelectorAll('a[href*="/posts/"], a[href*="/permalink/"], a[href*="story_fbid"]')][0]?.href||'').split('?')[0]}));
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
    await client.send('Page.navigate', { url: `${FACEBOOK}search/posts/?q=${encodeURIComponent(query)}` });
    await sleep(7_000);
    const state = await evaluate(STATE_JS);
    if (state?.checkpoint) return { kind: 'blocked', reason: 'facebook_checkpoint' };
    if (state?.login) return { kind: 'blocked', reason: 'facebook_not_authenticated' };
    const byKey = new Map();
    for (let index = 0; index <= scrolls; index++) {
      for (const post of (await evaluate(READ_POSTS_JS)) || []) {
        const key = post.url || post.text.slice(0, 200);
        if (key && !byKey.has(key)) byKey.set(key, post);
        else if (key) byKey.get(key).links = [...new Set([...byKey.get(key).links, ...post.links])];
      }
      if (index < scrolls) {
        await evaluate('window.scrollBy(0, window.innerHeight * 2)');
        await sleep(2_500 + Math.floor(Math.random() * 1_500));
      }
    }
    const invites = new Map();
    for (const post of byKey.values()) {
      const haystack = [post.text, ...post.links].join('\n');
      for (const link of [...completeWhatsappInvites(haystack), ...completeViberInvites(haystack)]) {
        if (!invites.has(link)) invites.set(link, { link, text: post.text.slice(0, 1500), url: post.url });
      }
    }
    return { kind: 'result', posts: byKey.size, invites: [...invites.values()] };
  } catch (error) {
    return { kind: 'blocked', reason: 'facebook_page_failed', detail: error instanceof Error ? error.message : String(error) };
  } finally {
    try { client.close(); } catch {}
  }
}
