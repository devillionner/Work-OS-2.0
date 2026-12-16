#!/usr/bin/env node
import { missingThrottleFlags } from './cdp-background.mjs';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IS_WINDOWS, statusFile as defaultStatusFile } from './platform/paths.mjs';
import process from 'node:process';
import readline from 'node:readline/promises';
import {
  inspectWhatsappTaskViaCdp,
  readWhatsappHomeHealthViaCdp,
  readOwnGroupInvitesViaCdp,
  resetWhatsappPageViaCdp,
  queryWhatsappInviteViaCdp,
  joinWhatsappInviteViaRuntime,
  leaveWhatsappGroupViaRuntime,
  leaveWhatsappTaskViaCdp,
  readWorkOsExecutorTokenViaCdp,
  sendWhatsappAutopostViaCdp,
  checkWhatsappWaitingInviteViaCdp,
  toWhatsAppWebInviteUrl,
  joinCommunitySubgroupViaCdp, joinCommunityViaInviteCdp, listCommunitySubgroupsViaCdp, listUnjoinedSubgroupsViaCdp, querySubgroupSizesViaCdp,
  subgroupNameLooksNonTarget, requestCommunitySubgroupViaCdp, readOwnGroupDescriptionsViaCdp, checkCommunitySubgroupRequestsViaCdp,
  readMemberGroupViaCdp, whatsappMemberGroupId, whatsappMemberGroupLink } from './whatsapp-web-cdp.mjs';
import { JOINED_GROUPS_PER_STEP, recordDiscoverySourceOutcome, hydrateDiscoverySourceFeedback, telegramGroupDiscoveryPlan, telegramGroupSource } from './chat-discovery-source-crawl.mjs';
import { TELEGRAM_PARALLEL_TABS, knownTelegramPeer, openTelegramWebSessions, rememberTelegramPeer, restoreTelegramPeerDirectory, restoreTelegramResolveBudget, scanTelegramGroupForInvites, searchTelegramPublicGroups, setTelegramChatListPeers, telegramChatListAge, telegramChatListGroups, telegramPeerDirectorySnapshot, telegramResolveBudgetSnapshot } from './telegram-web-cdp.mjs';
import { MAX_REVISIT_GROUPS, isGroupScanDue, parseScanMemory, productiveGroupsDue, rememberScannedGroups } from './telegram-group-memory.mjs';
import { VIBER_ENV_REASON_TEXT, cancelViberTask, runViberAndroid, viberActiveTask, viberPayloadFromTask } from './viber-android.mjs';
import { searchFacebookGroupForInvites, searchFacebookGroups, searchFacebookPostsForInvites } from './facebook-discovery-cdp.mjs';
import { readTelegramIdentityViaCdp, reloadTelegramTabViaCdp, sendTelegramAutopostViaCdp } from './telegram-autopost-cdp.mjs';
import { estimateBackup, executeBackup, formatBytes } from './runner-transfer.mjs';
import { readInstalledPackage, updateFromSite } from './runner-update.mjs';
import { createSleepInhibitor } from './sleep-inhibit.mjs';
import { createDayState, platformOfKind } from './tray-day.mjs';
import { canaryText, canaryTitle, createHealth, helpFor, NAMES as PLATFORM_NAMES, RECHECK_MS, suspectKind } from './autopost-health.mjs';
import { collectFingerprint, runCanary, snapshotBrowserTab } from './autopost-canary.mjs';
import { collectReadiness } from './platform/runner-readiness.mjs';

// Поріг учасників цільового чату — та сама цифра, що DISCOVERY_MIN_MEMBERS у lib/chat-discovery/domain.ts (300 з 2026-12-14).
const DISCOVERY_MIN_MEMBERS=300;
// Telegram-групи, менші за це, автопошук не відкриває (див. крок пошуку).
const TELEGRAM_MIN_SCAN_MEMBERS=300;
const baseUrl=(process.env.WORK_OS_URL||'').replace(/\/$/,'');
const whatsappCdp=(process.env.WORK_OS_WHATSAPP_CDP||'').replace(/\/$/,'');
let token=await resolveExecutorToken();
if(!baseUrl){console.error('Set WORK_OS_URL.');process.exit(2);}
if(!token)console.warn('No executor token yet: local WhatsApp preflight can run, but D1-backed post-confirmation tasks stay paused.');
if(!process.stdin.isTTY&&!whatsappCdp){
  console.error('Non-interactive Discovery runner requires WORK_OS_WHATSAPP_CDP; exiting before any Work OS/D1 polling.');
  process.exit(2);
}
const terminal=readline.createInterface({input:process.stdin,output:process.stdout});
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// How long a Discovery check waits for WhatsApp Web's home to finish loading before the owner DO is told
// to give the turn to a Telegram step instead.
const WHATSAPP_HOME_NOT_READY_MS=20_000;
// Commit 3e: waiting_check/autopost/discovery no longer poll D1 over HTTP on a timer — the owner
// Durable Object pushes one task per process over this WebSocket the instant the runner is ready for
// it, and an idle connection costs nothing. Only the reconnect backoff is a timer now.
const WS_RECONNECT_MIN_MS=1000;
const WS_RECONNECT_MAX_MS=30000;
// Cloudflare closes a WebSocket after 100 s without traffic, and an idle runner sends nothing — without
// a keepalive it would drop and reconnect (token check + dispatch reads in D1, an offline/online flap
// for every open browser) every couple of minutes. This exact string is the owner DO's hibernation
// auto-response pair, so a ping never wakes the DO or runs any of its code.
const WS_KEEPALIVE_MS=30000;
const WS_PING=JSON.stringify({type:'ping'});
const WS_PONG=JSON.stringify({type:'pong'});
const TASK_BLOCK_COOLDOWN_MS=300000;
let localSourcePlan=null;
let localSourcePlanRunId='';
// Maximum coverage (operator decision 2026-10-05): scan every group the search step captured instead
// of only the first few — slower per step, but a query is only ever searched once per plan, so groups
// left unscanned here are lost for good (confirmed live: a Kharkiv "барахолка" search found 5 groups,
// only 3 were ever opened).
// Doubled on 2026-10-06 together with parallel tabs: four tabs scan a step of 24 groups in roughly the
// wall-clock time one tab needed for 12, and `searchTelegramPublicGroups` reads up to 25 rows anyway.
const SEARCH_GROUPS_PER_STEP=24;
// Telegram throttles an account's global search silently: the panel keeps opening and simply returns nothing
// at all, with no flood banner. Measured 2026-10-07 on the operator's account — 96 searches in a row, exactly
// one row returned between them. A step that found nothing still advances the plan cursor, so an unnoticed
// throttle burns the whole 2 400-query plan in an hour and reports «план завершено» with zero finds (which is
// what happened on 2026-10-06). After this many consecutive searches that return no ROWS AT ALL — not merely
// no groups — the run stops on its current step instead, and «Продовжити» resumes it later.
const TELEGRAM_EMPTY_SEARCH_LIMIT=10;
let telegramEmptySearchStreak=0;
// Крок плану, з якого почалась поточна серія порожніх пошуків: якщо серія виявиться обмеженням акаунта, після його зняття
// партія повертається сюди (власник 15.12: «повернути курсор» — інакше міста, пройдені з порожнім пошуком, втрачено).
let telegramEmptyStreakStartCursor=null;
// Контрольний пошук: «Київ» у Telegram завжди повертає публічні канали й групи з @ім'ям, тож без жодного такого рядка — обмеження акаунта.
// 15.12: рахувались усі рядки, а «Київ» знаходить і власні чати акаунта (без @імені), тож обмежений пошук вважався робочим —
// з 14.12 ~17:00 до 15.12 08:00 понад 1100 кроків плану пройшли з порожнім пошуком і згоріли.
async function probeTelegramSearch(session){
  try{
    await session.paced();
    const typed=await session.typeGlobalSearch('Київ',{expand:false});
    if(typed.flood)return 'flood';
    if(typed.unavailable)return 'empty';
    const rows=await session.readSearchResults();
    return Array.isArray(rows)&&rows.some(row=>row&&row.username)?'found':'empty';
  }catch{return 'empty';}
}
const PAGE_RECOVERY_COOLDOWN_MS=15000;
const WHATSAPP_LOADING_COOLDOWN_MS=10000;
const WHATSAPP_LOADING_RELOAD_AFTER=3;
const WHATSAPP_LOADING_RELOAD_COOLDOWN_MS=120000;
const WHATSAPP_RUNTIME_COOLDOWN_MS=300000;
const TOKEN_REFRESH_MS=60000;
const IDLE_POLL_MAX_MS=5000;
const WHATSAPP_RUNTIME_TRANSIENT_REASONS=new Set(['cdp_not_configured','cdp_not_local','cdp_websocket_not_local','whatsapp_not_authenticated','page_not_ready','whatsapp_messages_loading']);
// Autopost stages that run strictly before the send control is clicked — see handleAutopostTask.
const WHATSAPP_AUTOPOST_RETRY_REASONS=new Set(['media_attach_failed','media_preview_not_ready','media_caption_not_found','media_caption_mismatch','autopost_budget_exhausted']);
const WHATSAPP_AUTOPOST_RETRY_COOLDOWN_MS=60000;
// Два збої підряд на різних чатах до натискання «Надіслати» (фото не додалось, превʼю не відкрилось) — це не чат, а WhatsApp Web
// чи браузер: черга стає на паузу з поясненням у картці, а не мотає всі чати по колу (кожне коло — читання D1).
let runnerInfoSent=false;
let browserFlagsTimer=null;
const BROWSER_FLAGS_CHECK_MS=10*60_000;
// Opera, запущена без прапорців проти гальмування прихованих вікон, стишує таймери вкладок runner: власнику лишається один раз перезапустити її
// (сам браузер без попередження не перезапускаємо). Командний рядок читається з /proc, мережі й D1 це не чіпає.
// Runner без партії й задач мовчить: не перевіряє Viber, Telegram чи браузер і нічого не шле, лише відповідає на пінг (автовідповідь
// Durable Object не будить). Є що робити, коли Durable Object сказав `activity: true` (партія чи задачі в черзі), або коли задача вже в нас.
// Перевірку «за запитом» (власник відкрив картку автопосту) запускає `check_status` з force.
let serverActive=false;
// Пауза runner (трей чи сайт): стан живе в DO і приходить повідомленням `runner_pause` (і при кожному підключенні). Поки вона стоїть, нові
// задачі автопосту й автопошуку повертаються в чергу без спроби, а захист від сну знято. Те, що вже в роботі, доходить до кінця.
let runnerPaused=null;
// «Зберегти для перенесення» триває: браузер закритий, нові задачі чекають у черзі.
let transferBusy=false;
// Поки є що виконувати (activity від Durable Object, задачі в черзі чи в роботі), система не засинає; у простої блокування знімається.
// Підсумок дня для значка в треї (число біля значка, рядок на платформу, «Потребують рішення»).
const dayState=createDayState();
// Здоров'я автопосту (3.18.0): відбиток середовища, пробна відправка, запобіжник серії збоїв.
const health=createHealth();
const jobInfo=new Map();
const sleepInhibitor=createSleepInhibitor({log:(line)=>console.warn(line),onChange:()=>{lastStatusKey='';setStatus(lastStatus.state,lastStatus.detail);}});
function syncSleepInhibit(){sleepInhibitor.sync(!runnerIdle());}
/** Чи щось виконується саме зараз (задача, перенесення входів). Черга й «активність» партії сюди не входять. */
function runnerBusyNow(){
  return transferBusy||processingTask||processingViberTask||processingTelegramTask||autopostActive.size>0||Boolean(viberActiveTask());
}
function runnerIdle(){
  return (runnerPaused!==null||!serverActive)&&!transferBusy&&!processingTask&&!processingViberTask&&!processingTelegramTask&&incomingTaskQueue.length===0&&viberTaskQueue.length===0&&telegramTaskQueue.length===0&&autopostActive.size===0&&!viberActiveTask();
}
function checkEnvironment(force=false){
  if(!force&&runnerIdle())return;
  reportBrowserFlags();
  void checkViberStatus(force);
  void checkTelegramStatus(force);
}
function reportBrowserFlags(){
  const port=Number((/:(\d+)$/.exec(whatsappCdp)||[])[1])||9222;
  const missing=whatsappCdp?missingThrottleFlags(port):null;
  if(missing===null)return;
  sendLiveStatus(liveWs,{type:'progress',process:'runner_notice',code:'browser_throttling',active:missing.length>0,
    text:missing.length?'Перезапусти Opera, щоб автопост не гальмував за іншими вікнами.':''});
}
// Готовність ПК (3.24.58, Windows): картка «Runner на цьому ПК» показує ті самі пункти, що й install.ps1 -Check. Перевірка лише при
// підключенні до Work OS і коли власник відкрив картку (check_status), не частіше за раз на 10 с; у простої за таймером нічого не перевіряється.
// Поки йде задача, входи у WhatsApp і Telegram не перечитуються: береться останній відомий результат.
const READINESS_GAP_MS=10_000;
let readinessAt=0;
let readinessRunning=false;
let readinessLogins=null;
async function publishReadiness(){
  if(!IS_WINDOWS||readinessRunning||Date.now()-readinessAt<READINESS_GAP_MS)return;
  if(!liveWs||liveWs.readyState!==WebSocket.OPEN)return;
  readinessRunning=true;
  readinessAt=Date.now();
  try{
    const report=await collectReadiness({mode:'runner',cdpBase:whatsappCdp,skipLogins:runnerBusyNow(),cachedLogins:readinessLogins});
    readinessLogins=report.logins;
    if(liveWs&&liveWs.readyState===WebSocket.OPEN)liveWs.send(JSON.stringify({type:'progress',process:'runner_readiness',at:report.at,items:report.items}));
  }catch(error){console.warn(`Перевірка готовності ПК не вдалась: ${error instanceof Error?error.message:String(error)}`);}
  finally{readinessRunning=false;}
}
function runnerVersion(){
  try{return /APP_VERSION\s*=\s*'([^']+)'/.exec(readFileSync(join(dirname(fileURLToPath(import.meta.url)),'..','lib','app-meta.ts'),'utf8'))?.[1]||'';}
  catch{return '';}
}
// Версія коду, що працює зараз (файли на диску можуть бути вже новіші, поки трей не перезапустив runner).
const RUNNING_VERSION=runnerVersion();
// --- Перенесення входів і самооновлення ---------------------------------------------------------------------------------------
const rootDir=join(dirname(fileURLToPath(import.meta.url)),'..');
// Що з оновленням (для трея): waiting — на сайті новіша версія, runner зайнятий; downloading; applied — файли замінено, трей перезапустить
// runner між задачами; failed — повтор за 30 хв.
let updateInfo=null;
function setUpdateInfo(next){
  if(JSON.stringify(next)===JSON.stringify(updateInfo))return;
  updateInfo=next;
  setStatus(lastStatus.state,lastStatus.detail);
}
let siteVersion='';
let selfUpdating=false;
let selfUpdateRetry=null;
let selfUpdateFailedAt=0;
let selfUpdateApplied=false;
// Оновлення під час партії (3.24.25): DO видає наступну задачу одразу після попередньої, тож вільної миті для оновлення не було, і runner
// цілу партію лишався на старому коді (04.12: виправлення 3.24.23 не дійшло, ≈ 13 чатів Viber хибно «не вдалося вступити»). Поки на сайті
// нова версія, нові задачі автопосту повертаються в чергу (пауза 60 с, без спроби), runner оновлюється між чатами, а трей перезапускає його.
function selfUpdatePending(){
  if(selfUpdateApplied)return true;
  if(!siteVersion||!readInstalledPackage(rootDir)||Date.now()-selfUpdateFailedAt<30*60_000)return false;
  const current=runnerVersion();
  return Boolean(current)&&current!==siteVersion;
}
// Runner, поставлений із сайту (поруч лежить RUNNER-PACKAGE.json), підтягує версію сайту сам; робоча копія репозиторію не чіпається.
async function maybeSelfUpdate(){
  if(!siteVersion||selfUpdating||!readInstalledPackage(rootDir))return;
  const current=runnerVersion();
  if(!current||current===siteVersion){if(updateInfo&&updateInfo.phase!=='applied')setUpdateInfo(null);return;}
  // Оновлюємо, щойно нічого не виконується саме зараз. Не чекаємо повного простою: партія, що стоїть на паузі (30.11: Viber без OCR,
  // 97 задач у черзі), тримала «активність» годинами, і runner не оновлювався, хоча виправлення паузи вже було на сайті. Файли міняються
  // атомарно, а трей перезапускає runner лише коли він не `working`; задачі черги DO поверне після перепідключення (`runner_state`).
  if(runnerBusyNow()){
    setUpdateInfo({to:siteVersion,phase:'waiting'});
    if(!selfUpdateRetry)selfUpdateRetry=setTimeout(()=>{selfUpdateRetry=null;void maybeSelfUpdate();},20_000);
    return;
  }
  selfUpdating=true;
  try{
    setUpdateInfo({to:siteVersion,phase:'downloading'});
    console.log(`Версія сайту ${siteVersion}, runner ${current}: завантажую оновлення.`);
    const next=await updateFromSite({baseUrl,rootDir,expectedVersion:siteVersion,log:(line)=>console.log(line)});
    selfUpdateApplied=true;
    setUpdateInfo({to:next||siteVersion,phase:'applied'});
    console.log(`Runner оновлено до ${next}; іконка в треї перезапустить його, коли він не працюватиме.`);
  }catch(error){
    selfUpdateFailedAt=Date.now();
    setUpdateInfo({to:siteVersion,phase:'failed'});
    console.warn(`Не вдалося оновити runner із сайту: ${error instanceof Error?error.message:String(error)}`);
    if(!selfUpdateRetry)selfUpdateRetry=setTimeout(()=>{selfUpdateRetry=null;void maybeSelfUpdate();},30*60_000);
  }finally{selfUpdating=false;}
}
// Версію сайту DO шле лише при підключенні, а розгортання з'єднання не рве (27.11: 3.23.3 runner пропустив зовсім, решту бачив лише після
// ручного перезапуску). Тож раз на 10 хв runner сам читає статичний /runner/manifest.json: це файл сайту, без D1 і без Durable Object.
const SITE_VERSION_CHECK_MS=10*60_000;
// Коли востаннє вдалось прочитати версію сайту (трей показує «перевірено о …» і відповідає на «Перевірити оновлення»).
let siteCheckedAt=0;
async function checkSiteVersion(){
  if(!readInstalledPackage(rootDir))return;
  try{
    const response=await fetch(`${baseUrl}/runner/manifest.json`,{cache:'no-store',signal:AbortSignal.timeout(15_000)});
    if(!response.ok)return;
    const version=String((await response.json())?.version||'').slice(0,20);
    if(version&&/^\d+\.\d+\.\d+$/.test(version)){siteVersion=version;siteCheckedAt=Date.now();setStatus(lastStatus.state,lastStatus.detail);void maybeSelfUpdate();}
  }catch{/* мережа: наступна перевірка за 10 хв */}
}
setInterval(()=>{void checkSiteVersion();},SITE_VERSION_CHECK_MS);
// «Перевірити оновлення» в треї кладе файл check-update поруч зі станом: runner читає версію сайту одразу, а не за 10 хв.
// Лише локальна перевірка файла; мережа — тільки коли файл є.
setInterval(()=>{
  const request=join(dirname(statusFile),'check-update');
  if(!existsSync(request))return;
  try{unlinkSync(request);}catch{/* трей перепише */}
  void checkSiteVersion();
},3000);

// «Пауза»/«Відновити роботу» в треї кладе файл pause-request («pause» чи «resume») поруч зі станом: runner передає команду в DO по
// live-сокету (стан паузи єдиний, у DO), а трей бачить результат у runner-status.json. Файл лишається, поки сокет не відкритий.
setInterval(()=>{
  const request=join(dirname(statusFile),'pause-request');
  if(!existsSync(request))return;
  if(!liveWs||liveWs.readyState!==WebSocket.OPEN)return;
  let command='';
  let fresh=false;
  try{command=String(readFileSync(request,'utf8')).trim();fresh=Date.now()-statSync(request).mtimeMs<10*60_000;}catch{return;}
  try{unlinkSync(request);}catch{/* трей перепише */}
  if(!fresh||(command!=='pause'&&command!=='resume'))return;
  sendLive(liveWs,{type:'runner_pause_request',paused:command==='pause'});
},2000);
// Крок автопошуку, що не почався: назад у чергу DO (не чіпає прапорець відповіді кроку, який зараз виконується).
function sendPausedRunRelease(task){
  sendLive(liveWs,{type:'release',process:'discovery_run',candidateId:task.candidateId,until:Date.now()+15_000,runtimeBlockedUntil:0});
}
// Повертає в чергу задачі, що чекають у черзі runner (до «Надіслати» вони не дійшли): без спроби й без паузи платформи.
function releaseQueuedForPause(){
  for(const queue of [incomingTaskQueue,viberTaskQueue,telegramTaskQueue]){
    for(let index=queue.length-1;index>=0;index-=1){
      const item=queue[index];
      if(item.taskProcess==='autopost'){
        queue.splice(index,1);
        releaseTask(item.ws,'autopost',item.task,0);
      }else if(item.taskProcess==='discovery_run_task'){
        queue.splice(index,1);
        sendPausedRunRelease(item.task);
      }
    }
  }
}
function applyRunnerPause(message){
  const next=message.paused===true?{at:Number(message.at)||Date.now(),by:message.by==='tray'?'tray':'site'}:null;
  const changed=(next===null)!==(runnerPaused===null);
  runnerPaused=next;
  if(next&&changed){
    console.log(`Runner на паузі (${next.by==='tray'?'з трея':'із сайту'}): нові задачі не беру, поточну доведу до кінця.`);
    releaseQueuedForPause();
  }else if(!next&&changed){
    console.log('Пауза знята: DO видає задачі далі.');
  }
  syncSleepInhibit();
  lastStatusKey='';
  setStatus(lastStatus.state,lastStatus.detail);
}

let transferAbort=null;
function transferProgress(event){
  sendLive(liveWs,{type:'progress',process:'runner_transfer',op:'backup',phase:event.phase,text:event.text,percent:event.percent??null,bytes:event.bytes??0,total:event.total??0,at:Date.now()});
}
// Вікно пароля на ПК (GTK): пароль читається лише з stdout цього процесу й нікуди більше не йде.
function askTransferSecrets(estimate){
  if(process.env.WORK_OS_TRANSFER_PASSWORD)return Promise.resolve({password:process.env.WORK_OS_TRANSFER_PASSWORD,sudo:process.env.WORK_OS_TRANSFER_SUDO});
  const args=[join(rootDir,'scripts','work-os-runner-dialog.py'),'--size',formatBytes(estimate.bytes)];
  if(estimate.needsRoot)args.push('--sudo');
  if(estimate.profile?.kind==='daily')args.push('--daily',estimate.profile.desktop?.name||estimate.profile.browser||'браузер');
  return new Promise((resolve)=>{
    execFile('python3',args,{timeout:15*60_000,maxBuffer:1<<16},(error,stdout)=>{
      if(error){resolve(null);return;}
      try{const result=JSON.parse(stdout);resolve(result.ok?result:null);}catch{resolve(null);}
    });
  });
}
async function startBackupTransfer(){
  if(transferBusy)return;
  const fail=(text)=>transferProgress({phase:'error',text,percent:null});
  if(!baseUrl||!token){fail('Runner ще не підключений до Work OS.');return;}
  if(!runnerIdle()&&!serverActive){fail('Runner зараз виконує задачу: дочекайся її завершення й повтори.');return;}
  if(serverActive){fail('Іде партія автопосту: дочекайся її завершення й повтори.');return;}
  let estimate;
  try{estimate=estimateBackup();}catch{fail('Не вдалося оцінити розмір даних.');return;}
  if(!estimate.sources.length){fail('Немає чого зберігати: не знайдено профіль браузера runner.');return;}
  transferBusy=true;
  transferAbort=new AbortController();
  setStatus('working','Зберігаю входи для перенесення…');
  try{
    transferProgress({phase:'asking',text:`Чекаю на пароль у вікні на ПК (орієнтовно ${formatBytes(estimate.bytes)})`,percent:0});
    const secrets=await askTransferSecrets(estimate);
    if(!secrets){fail('Скасовано: пароль не введено.');return;}
    const saved=await executeBackup({baseUrl,token,secrets,estimate,version:runnerVersion(),signal:transferAbort.signal,progress:transferProgress});
    if(!saved)fail('Архів не збережено.');
  }catch(error){
    console.error(`Збереження для перенесення не вдалось: ${error instanceof Error?error.message:String(error)}`);
    fail(transferAbort?.signal.aborted?'Скасовано.':`Не вдалося зберегти: ${error instanceof Error?error.message:'невідома помилка'}`);
  }finally{
    transferBusy=false;transferAbort=null;
    setStatus('ready','Готовий: підключено до Work OS');
    void pumpViberQueue();pumpTaskQueue();
  }
}

const WHATSAPP_AUTOPOST_SYSTEMIC_AFTER=2;
const WHATSAPP_AUTOPOST_SYSTEMIC_PAUSE_MS=10*60_000;
const WHATSAPP_REASON_TEXT={
  whatsapp_not_authenticated:'WhatsApp Web не залогінений. Відскануй QR-код у вкладці браузера runner.',
  page_not_ready:'Вкладка WhatsApp Web не готова. Відкрий web.whatsapp.com у браузері runner.',
  whatsapp_messages_loading:'WhatsApp Web ще завантажує повідомлення.',
  whatsapp_pending_outgoing:'У чаті WhatsApp ще є наше повідомлення без галочки (годинник). Чекаю, поки воно піде, і не залишаю чат.',
  cdp_unavailable:'Браузер runner не відповідає на порту 127.0.0.1:9222. Запусти його з відкритим портом налагодження.',
  focus_emulation_unavailable:'Браузер не дозволив режим без фокусу, а піднімати вікно автопост не буде. Онови або перезапусти Opera.',
  cdp_not_configured:'Браузер runner не підключений.',
  media_attach_failed:'WhatsApp Web не прийняв фото. Автопост на паузі.',
  media_preview_not_ready:'WhatsApp Web не показав вікно фото з кнопкою «Надіслати». Автопост на паузі.',
  media_caption_not_found:'WhatsApp Web не показав поле підпису під фото. Автопост на паузі.',
  media_caption_mismatch:'Підпис під фото в WhatsApp Web не збігся з текстом. Автопост на паузі.',
};
let whatsappAdapterFailures=[];
// Viber-автопост (Viber Desktop на Windows): пауза між відправками й очікування, коли середовище не готове.
const VIBER_PACE_MIN_MS=8000;
const VIBER_PACE_MAX_MS=16000;
const VIBER_ENV_COOLDOWN_MS=60000;
// Viber, що не відповідає, чи забране активне вікно за хвилину не минуть: одна довша пауза замість щохвилинних спроб.
const VIBER_ENV_LONG_COOLDOWN_MS=5*60000;
const VIBER_LONG_COOLDOWN_REASONS=new Set(['viber_not_responding','viber_desktop_focus_stolen','viber_ocr_unavailable','viber_unsupported_platform']);
// Скільки задач підряд обірвав сторож кроку, перш ніж це вважається проблемою Viber, а не одного чату.
const VIBER_STALL_AFTER=3;
let viberStalls=0;
let viberCurrentJobId='';
const VIBER_STATUS_EVERY_MS=60000;
// Задачі автопосту, які оператор скасував («Зупинити»), поки runner їх виконує: перед відправкою runner їх облишає.
const cancelledAutopostJobs=new Set();
// An inspect/leave sometimes has to wait out a WhatsApp message sync (30–60 s after opening an
// invite on a large account); this just bounds how long one candidate holds up the next.
const DISCOVERY_WHATSAPP_TIMEOUT_MS=80000;
// WhatsApp Web home may legitimately sync for minutes; reloading it earlier restarts that sync.
const WHATSAPP_STUCK_LOADING_MS=180000;

async function resolveExecutorToken(){
  const configured=process.env.WORK_OS_EXECUTOR_TOKEN||'';
  if(configured)return configured;
  if(process.argv.includes('--token-from-work-os-page')){
    if(!baseUrl||!whatsappCdp){
      console.error('--token-from-work-os-page requires WORK_OS_URL and local WORK_OS_WHATSAPP_CDP.');
      return '';
    }
    try{
      const result=await readWorkOsExecutorTokenViaCdp(baseUrl,{cdpBaseUrl:whatsappCdp});
      if(result.kind==='result'){
        console.log('Executor token loaded from the Work OS page through local CDP.');
        return result.token;
      }
      console.error(`Could not read executor token from the Work OS page (${result.reason}).`);
      return '';
    }catch{
      console.error('Could not read executor token from the Work OS page.');
      return '';
    }
  }
  if(!process.argv.includes('--token-from-clipboard'))return '';
  if(process.platform!=='linux'){
    console.error('--token-from-clipboard is supported only on Linux.');
    return '';
  }
  try{
    const value=execFileSync('wl-paste',['--no-newline'],{
      encoding:'utf8',
      stdio:['ignore','pipe','ignore'],
      maxBuffer:4096,
    }).trim();
    if(value.length<32||value.length>512){
      console.error('Executor token was not found in the clipboard.');
      return '';
    }
    try{execFileSync('wl-copy',['--clear'],{stdio:'ignore'});}catch{}
    console.log('Executor token loaded from clipboard; clipboard cleared when supported.');
    return value;
  }catch{
    console.error('Could not read executor token from the Wayland clipboard.');
    return '';
  }
}

let nextTokenResolveAt=0;
async function refreshExecutorTokenIfNeeded(){
  if(token||!process.argv.includes('--token-from-work-os-page')||Date.now()<nextTokenResolveAt)return;
  nextTokenResolveAt=Date.now()+TOKEN_REFRESH_MS;
  const resolved=await resolveExecutorToken();
  if(resolved)token=resolved;
}

const statusFile=defaultStatusFile();
let lastStatusKey='';
// Read by the tray icon (scripts/work-os-runner-tray.py); written only when the state changes.
const lastStatus={state:'starting',detail:''};
// Хід партії автопошуку для трея (13.12: власник бачив лише поточний запит і не розумів, чи щось знаходиться). Лічильники — у файлі
// поруч зі статусом, щоб перезапуск runner для оновлення посеред партії їх не обнуляв.
const discoveryProgressFile=join(dirname(statusFile),'discovery-progress.json');
let discoveryProgress=(()=>{try{return JSON.parse(readFileSync(discoveryProgressFile,'utf8'));}catch{return null;}})();
function noteDiscoveryProgress(runId,change){
  if(!runId)return;
  const base=discoveryProgress&&discoveryProgress.runId===runId?discoveryProgress
    :{runId,step:0,total:0,groups:0,sources:0,checked:0,targets:0,joined:0,active:true};
  discoveryProgress={...base,...change(base),at:Date.now()};
  try{writeFileSync(discoveryProgressFile,JSON.stringify(discoveryProgress));}catch{}
  setStatus(lastStatus.state,lastStatus.detail);
}
function setStatus(state,detail){
  const awake=sleepInhibitor.active;
  const day=dayState.snapshot({active:!runnerIdle()});
  const healthLines=Object.fromEntries(['viber','telegram','whatsapp'].map((platform)=>[platform,health.publicState(platform).line]));
  const paused=runnerPaused?{at:runnerPaused.at,by:runnerPaused.by}:null;
  const key=`${state}|${detail}|${awake}|${JSON.stringify(paused)}|${JSON.stringify(day)}|${JSON.stringify(healthLines)}|${JSON.stringify(updateInfo)}|${siteCheckedAt}|${JSON.stringify(discoveryProgress)}`;
  if(key===lastStatusKey)return;
  lastStatusKey=key;
  lastStatus.state=state;lastStatus.detail=detail;
  try{
    mkdirSync(dirname(statusFile),{recursive:true});
    // `awake`: runner тримає блокування сну (трей показує «Не даю заснути: іде автопост»).
    writeFileSync(`${statusFile}.tmp`,JSON.stringify({state,detail,awake,paused,day,health:healthLines,version:RUNNING_VERSION,update:updateInfo,siteCheckedAt,discovery:discoveryProgress,pid:process.pid,updatedAt:Date.now()}));
    renameSync(`${statusFile}.tmp`,statusFile);
  }catch{}
}

function openUrl(url){
  const command=process.platform==='darwin'?'open':process.platform==='win32'?'cmd':'xdg-open';
  const args=process.platform==='win32'?['/c','start','',url]:[url];
  execFile(command,args,{windowsHide:true},()=>{});
}
function yes(value){return /^(y|так|т|yes)$/i.test(value.trim());}
function tri(value,yesValue,noValue){const v=value.trim().toLowerCase();if(['y','yes','так','т'].includes(v))return yesValue;if(['n','no','ні','н'].includes(v))return noValue;return null;}
function numberOrNull(value){const n=Number(value.replace(/\s/g,''));return Number.isFinite(n)&&n>=0?n:null;}
function membershipState(value){const v=value.trim().toLowerCase();return ['joined','pending','not_checked','left'].includes(v)?v:null;}

async function inspect(task){
  const manualUrl=task.runtime==='whatsapp_web'?(toWhatsAppWebInviteUrl(task.link)||task.link):task.link;
  openUrl(manualUrl);
  console.log(`\n[${task.platform}] ${task.name}\n${task.link}\nAction: ${task.action}`);
  console.log('Complete the requested messenger action manually, then record only what you actually observed.');
  const targetVerified=yes(await terminal.question(`Exact target verified as "${task.expectedTarget?.name||task.name}"? [y/N] `));
  if(!targetVerified)return {status:'failed',targetVerified:false,reason:'target_not_verified'};
  const accessible=yes(await terminal.question('Chat accessible? [y/N] '));
  const membership=membershipState(await terminal.question('Membership [joined/pending/not_checked/left]: '));
  if(!membership)return {status:'failed',targetVerified:true,reason:'membership_not_confirmed'};
  if(task.action==='join_and_inspect'&&membership!=='joined')return {status:'failed',targetVerified:true,reason:'join_not_confirmed'};
  const observedName=(await terminal.question('Observed name (blank keeps current): ')).trim()||task.name;
  const members=numberOrNull(await terminal.question('Member count (blank unknown): '));
  const topic=tri(await terminal.question('Topic matches? [y/n/blank unknown] '),'match','mismatch')||'unknown';
  const canWrite=tri(await terminal.question('Can write? [y/n/blank unknown] '),true,false);
  const ads=tri(await terminal.question('Ads allowed? [y/n/blank unknown] '),'allowed','forbidden')||'unknown';
  const active=tri(await terminal.question('Active recently? [y/n/blank unknown] '),'active','dead')||'unknown';
  return {status:'inspected',targetVerified:true,accessible,membershipState:membership,observedName,chatType:'group',memberCount:members,topicMatch:topic,canWrite,adsPolicy:ads,activityState:active};
}
async function inspectTask(task){
  if(task.runtime==='whatsapp_web'&&whatsappCdp){
    try{
      const automated=await inspectWhatsappTaskViaCdp(task,{cdpBaseUrl:whatsappCdp,timeoutMs:DISCOVERY_WHATSAPP_TIMEOUT_MS});
      if(automated.kind==='result'){
        clearWhatsappRuntimeBlock();
        console.log(`WhatsApp Web observed safely: ${automated.result.membershipState||automated.result.reason||automated.result.status}`);
        return {kind:'result',result:automated.result};
      }
      if(WHATSAPP_RUNTIME_TRANSIENT_REASONS.has(automated.reason))markWhatsappRuntimeBlocked(automated.reason);
      console.warn(`WhatsApp Web automation stopped fail-closed: ${automated.reason}`);
      if(!process.stdin.isTTY)return {kind:'blocked',reason:automated.reason};
    }catch(error){
      markWhatsappRuntimeBlocked('cdp_unavailable');
      console.warn(`WhatsApp Web CDP unavailable; no callback sent: ${error instanceof Error?error.message:String(error)}`);
      if(!process.stdin.isTTY)return {kind:'blocked',reason:'cdp_unavailable'};
    }
    console.log('Falling back to operator-confirmed inspection; no callback was sent for the ambiguous browser state.');
  }
  // 3.24.56: ручна перевірка (посилання поверх вікон + питання в терміналі) можлива лише з консоллю. Runner на Windows працює без неї:
  // Viber-кандидати (`viber_native`) та інші не-WhatsApp задачі повертаються в чергу, нічого не відкривається й не питається.
  if(!process.stdin.isTTY)return {kind:'blocked',reason:'manual_inspection_unavailable'};
  return {kind:'result',result:await inspect(task)};
}

let whatsappRuntimeBlockedUntil=0;
let whatsappLoadingSignals=0;
let whatsappLoadingSince=0;
let whatsappHomeRecoveryPending=false;
let lastWhatsappReloadAt=0;
const taskBlockedUntil=new Map();
function markTaskBlocked(task,reason,cooldownMs=TASK_BLOCK_COOLDOWN_MS){
  taskBlockedUntil.set(task.candidateId,Date.now()+cooldownMs);
  console.warn(`Discovery task paused locally after fail-closed ${reason}; another candidate may continue.`);
}
function taskIsLocallyBlocked(task){
  const until=Number(taskBlockedUntil.get(task.candidateId)||0);
  if(!until)return false;
  if(until<=Date.now()){taskBlockedUntil.delete(task.candidateId);return false;}
  return true;
}
function clearTaskBlock(task){taskBlockedUntil.delete(task.candidateId);}
function markWhatsappRuntimeBlocked(reason){
  // A message sync ends on its own within a minute or two; other runtime problems need a longer pause.
  const cooldown=reason==='whatsapp_messages_loading'?WHATSAPP_LOADING_COOLDOWN_MS:WHATSAPP_RUNTIME_COOLDOWN_MS;
  whatsappRuntimeBlockedUntil=Math.max(whatsappRuntimeBlockedUntil,Date.now()+cooldown);
  console.warn(`WhatsApp runtime temporarily blocks automated WhatsApp actions (${reason}); retry after cooldown.`);
}
function clearWhatsappRuntimeBlock(){whatsappRuntimeBlockedUntil=0;}
// Source discovery stays local-first (the browser-driven Telegram/web crawl below): this never
// becomes true again without touching this exact line, a deliberate tripwire against reintroducing
// the server-side source advance that commit 2026-10-02 retired.
function canAdvanceDiscoverySource(){
  return false;
}

function evaluateLocalPreflight(task,result){
  const reasons=[];
  const minMembers=DISCOVERY_MIN_MEMBERS;
  const maxMembers=18000;
  const topic=result.topicMatch||'unknown';
  if(result.membershipState!=='joined')reasons.push(result.reason==='approval_required'?'approval_required':'join_not_confirmed');
  // Target: a WhatsApp group (not a community) of 300–18,000 members with a Ukrainian audience where the
  // account can write. Ad rules and recent activity are not criteria (operator decision 2026-10-02).
  if(result.chatType==='community')reasons.push('community_not_supported');
  else if(result.chatType!=='group')reasons.push(result.chatType?'not_discussion_group':'unknown_chat_type');
  if(!Number.isFinite(result.memberCount))reasons.push('unknown_member_count');
  else if(result.memberCount<minMembers)reasons.push('too_few_members');
  else if(result.memberCount>maxMembers)reasons.push('too_many_members');
  if(topic!=='match')reasons.push(topic==='mismatch'?'topic_mismatch':'unknown_topic_match');
  if(result.canWrite!==true)reasons.push(result.canWrite===false?'cannot_write':'unknown_can_write');
  if(result.accessible!==true)reasons.push('access_unavailable');
  if(result.targetVerified!==true)reasons.push('target_not_verified');
  const incompleteReasons=new Set(['unknown_chat_type','unknown_member_count','unknown_topic_match','unknown_can_write']);
  const incomplete=reasons.length>0&&reasons.every(reason=>incompleteReasons.has(reason));
  return {decision:incomplete?'incomplete':reasons.length?'rejected':'target',reasonCodes:reasons,topicMatch:topic};
}

async function processLocalPreflightVisible(task){
  const checkpoint=task.checkpoint||{attempts:0,startedAt:Date.now()};
  task={...task,checkpoint:{...checkpoint,attempts:Number(checkpoint.attempts||0)+1}};
  const marked=markRunCandidate(task);
  if(marked.kind!=='result')return 'local_wait';
  return processLocalPreflight(task);
}

// Підгрупа спільноти, де runner уже учасник, а запрошення WhatsApp не дає (власник 15.12: брати в Work OS). Кандидат має
// технічне посилання web.whatsapp.com/g/<номер>; перевірка — за даними групи в WhatsApp Web, без вступу й без запрошення.
// Українську ознаку вже перевірено до вступу (fitsForJoin: назва, спільнота, сусідні групи). Нецільову — runner покидає.
async function processMemberGroupCandidate(task,groupId){
  const read=await readMemberGroupViaCdp(groupId,{cdpBaseUrl:whatsappCdp}).catch(()=>({kind:'blocked',reason:'member_group_read_failed'}));
  if(read.kind!=='result'){
    if(read.reason==='member_group_not_found')return completeLocalPreflight(task,{decision:'unavailable',reasonCodes:['membership_not_confirmed'],
      result:{status:'failed',targetVerified:false,accessible:false,membershipState:'not_checked',observedName:task.name,groupId}});
    return deferLocalPreflight(task,read.reason||'member_group_read_failed');
  }
  const value=read.value;
  if(value.member!==true)return completeLocalPreflight(task,{decision:'unavailable',reasonCodes:['membership_not_confirmed'],
    result:{status:'failed',targetVerified:true,accessible:false,membershipState:'not_checked',observedName:value.subject||task.name,groupId}});
  const desc=String(value.desc||'');
  const russian=/[ыэъё]/iu.test(desc)&&!looksUkrainianName(desc.replace(/[ыэъё]/giu,''))&&!/(україн|ukrain|🇺🇦)/iu.test(desc);
  const result={status:'inspected',targetVerified:true,accessible:true,membershipState:'joined',
    observedName:String(value.subject||task.name),chatType:value.isParentGroup?'community':'group',
    memberCount:Number(value.size)||undefined,topicMatch:subgroupNameLooksNonTarget(value.subject)||russian?'mismatch':'match',
    canWrite:value.canWrite===true,description:desc,parentCommunityTitle:String(value.parentSubject||''),groupId};
  const evaluated=evaluateLocalPreflight(task,result);
  if(evaluated.decision==='target')return completeLocalPreflight(task,{decision:'target',reasonCodes:[],result});
  const left=await leaveWhatsappGroupViaRuntime(groupId,{cdpBaseUrl:whatsappCdp}).catch(()=>({kind:'blocked',reason:'direct_leave_failed'}));
  const leftAfterCheck=left.kind==='result'&&left.result?.left===true;
  return completeLocalPreflight(task,{decision:evaluated.decision==='incomplete'?'unavailable':'rejected',reasonCodes:evaluated.reasonCodes,
    result,leftAfterCheck,...(leftAfterCheck?{}:{leaveReason:left.reason||'direct_leave_failed'})});
}

function addDiscoveryStageTime(task,key,elapsedMs){
  const checkpoint=task.checkpoint||{};
  const stageMs={...checkpoint.stageMs};
  stageMs[key]=(Number(stageMs[key])||0)+Math.max(0,Number(elapsedMs)||0);
  return {...task,checkpoint:{...checkpoint,stageMs}};
}

async function completeLocalPreflight(task,payload){
  const checkpoint=task.checkpoint||{};
  const final={...payload,runId:task.runId,completedAt:Date.now(),
    durationMs:Math.max(0,Date.now()-Number(checkpoint.startedAt||Date.now())),
    stageMs:{...checkpoint.stageMs}};
  // The factual outcome goes to the owner DO as a checkpoint first, so a lost result message retries only
  // the reporting, never the external join/leave (the next dispatch carries checkpoint.final back).
  markRunCandidate({...task,checkpoint:{...checkpoint,final}});
  const persistStartedAt=Date.now();
  const saved=writeRunResult(task,final);
  const persistMs=Math.max(0,Date.now()-persistStartedAt);
  if(saved.kind!=='result'){
    markTaskBlocked(task,saved.reason||'persist_failed',30000);
    return 'local_task';
  }
  clearTaskBlock(task);
  // Local source ranking for this runner; the DO keeps the durable source feedback from the same result.
  recordDiscoverySourceOutcome(task.sources,final.decision,final.reasonCodes,final.result);
  if(task.runId)noteDiscoveryProgress(String(task.runId),(p)=>({checked:p.checked+1,targets:p.targets+(final.decision==='target'?1:0),
    joined:p.joined+(final.result?.membershipState==='joined'&&final.decision==='target'?1:0),active:true}));
  console.log('Discovery outcome '+JSON.stringify({candidateId:task.candidateId,name:final.result?.observedName||task.name,members:Number.isFinite(final.result?.memberCount)?final.result.memberCount:null,
    decision:final.decision,reasons:final.reasonCodes,attempts:checkpoint.attempts,durationMs:final.durationMs,
    stageMs:{...final.stageMs,persistMs}}));
  return 'local_task';
}

async function deferLocalPreflight(task,reason,result){
  const checkpoint={...task.checkpoint,...(result?{result}:{}),lastReason:reason};
  if(Number(checkpoint.attempts)>=3){
    return completeLocalPreflight({...task,checkpoint},{
      decision:'unavailable',reasonCodes:['retry_exhausted',reason],
      result:result||checkpoint.result||{status:'incomplete',reason},
    });
  }
  markRunCandidate({...task,checkpoint});
  markTaskBlocked(task,reason,15000);
  releaseRunCandidate(task,Date.now()+15000);
  return 'local_task';
}

const FRESH_JOIN_MANUAL_REVIEW_REASONS=new Set(['unknown_topic_match']);
function needsFreshJoinManualReview(task,result,evaluated){
  const freshJoin=result?.joinedThisAttempt===true||task.checkpoint?.lastReason==='waiting_post_join_evidence';
  return freshJoin
    &&result?.membershipState==='joined'
    &&evaluated.reasonCodes.length>0
    &&evaluated.reasonCodes.every(reason=>FRESH_JOIN_MANUAL_REVIEW_REASONS.has(reason));
}
async function completeFreshJoinManualReview(task,result,evaluated){
  return completeLocalPreflight(task,{
    decision:'review',
    reasonCodes:['fresh_join_history_unavailable',...evaluated.reasonCodes],
    result:{...result,status:'manual_review',manualReviewReason:'fresh_join_history_unavailable'},
  });
}

// approval_required: a join request may or may not have actually reached WhatsApp — membershipState
// is 'pending' once a Request-to-join button was found and clicked, but the UI adapter's text-only
// fallback (approval-required wording with no matching button on the page) still reports
// membershipState 'not_checked' with this same reason. Operator decision 2026-10-05: score it against
// every OTHER criterion (member count, topic, chat type, write access) by pretending membership is
// 'joined' just for this one check, so "not joined yet" never counts against it on its own — a genuine
// failure on any other criterion still rejects it exactly as before a request was ever attempted.
function qualifyApprovalRequired(task,result){
  const asIfJoined=evaluateLocalPreflight(task,{...result,membershipState:'joined'});
  if(asIfJoined.decision==='rejected'){
    return completeLocalPreflight(task,{decision:'rejected',reasonCodes:asIfJoined.reasonCodes,result,leftAfterCheck:false});
  }
  // Review, not the generic 'incomplete' retry loop (which would just re-poll a few times and then
  // discard it — approval can take days, not seconds, and a missing button may work again on retry).
  // Власник 15.12: українську групу із заявкою runner сам переносить в «Очікування» (DO підтверджує її, як кнопка «Підтвердити»),
  // лише коли заявку справді подано (membershipState 'pending'), а не коли кнопки заявки не знайшлося.
  const evidence=[task.name,result.observedName,result.description].filter(Boolean).join(' ');
  const autoWaiting=result.membershipState==='pending'&&Number(result.memberCount)>=DISCOVERY_MIN_MEMBERS&&approvalLooksUkrainian(evidence);
  return completeLocalPreflight(task,{decision:'review',reasonCodes:['approval_required'],
    result:{...result,status:'inspected'},...(autoWaiting?{autoWaiting:true}:{})});
}
// «Допомога», «Посилки Варендорф» — українські, хоч і без ї/є/ґ: досить кирилиці без суто російських літер і слів.
function approvalLooksUkrainian(value){
  const text=String(value||'');
  return looksUkrainianName(text)||(/\p{Script=Cyrillic}/u.test(text)&&!/[ыэъё]/iu.test(text)&&!/(помощ|русск|росси)/iu.test(text));
}

async function qualifyLocalResult(task,result){
  if(result.reason==='approval_required'||result.membershipState==='pending'){
    return qualifyApprovalRequired(task,result);
  }
  const evaluated=evaluateLocalPreflight(task,result);
  if(needsFreshJoinManualReview(task,result,evaluated)){
    return completeFreshJoinManualReview(task,result,evaluated);
  }
  if(evaluated.decision==='incomplete'){
    if(Number(task.checkpoint?.attempts)<3){
      return deferLocalPreflight(task,'qualification_incomplete',result);
    }
    return completeLocalPreflight(task,{decision:'unavailable',
      reasonCodes:['qualification_incomplete',...evaluated.reasonCodes],
      result:{...result,status:'incomplete'}});
  }
  let leftAfterCheck=false,leaveReason=null;
  if(evaluated.decision!=='target'&&result.membershipState==='joined'){
    const left=await leaveWhatsappGroupViaRuntime(result.groupId,{cdpBaseUrl:whatsappCdp})
      .catch(()=>({kind:'blocked',reason:'direct_leave_failed'}));
    leftAfterCheck=left.kind==='result'&&left.result?.left===true;
    if(!leftAfterCheck)leaveReason=left.reason||'direct_leave_failed';
  }
  return completeLocalPreflight(task,{decision:evaluated.decision,reasonCodes:evaluated.reasonCodes,
    result:{...result,topicMatch:evaluated.topicMatch},leftAfterCheck,leaveReason});
}

// The owner DO pushes run_control on start/resume/pause and run_plan on every (re)connect; a paused or
// replaced run, or a dropped channel, stops the check before its next external WhatsApp/Telegram action.
function localRunStillActive(task){
  return Boolean(liveWs&&liveWs.readyState===WebSocket.OPEN&&runControl.active&&runControl.runId&&runControl.runId===String(task.runId||''));
}

async function processLocalPreflight(task){
  if(task.checkpoint?.final)return completeLocalPreflight(task,task.checkpoint.final);
  const memberGroupId=whatsappMemberGroupId(task.link);
  if(memberGroupId)return processMemberGroupCandidate(task,memberGroupId);
  const prior=task.checkpoint?.result;
  if(task.checkpoint?.lastReason==='waiting_post_join_evidence'&&prior?.membershipState==='joined'){
    return qualifyLocalResult(task,prior);
  }
  const joinedPrior=prior?.membershipState==='joined'?prior:null;
  const knownJoinedGroupId=String(joinedPrior?.groupId||task.groupId||'').trim();
  let pre=joinedPrior&&knownJoinedGroupId?{...joinedPrior,groupId:knownJoinedGroupId}:null;
  if(!pre){
    let queried;
    const metadataStartedAt=Date.now();
    try{queried=await queryWhatsappInviteViaCdp(task,{cdpBaseUrl:whatsappCdp,timeoutMs:4000});}
    catch(error){queried={kind:'blocked',reason:'metadata_query_error'};}
    task=addDiscoveryStageTime(task,'metadataMs',Date.now()-metadataStartedAt);
    if(queried.kind!=='result'){
      // Only the last bounded attempt uses the existing exact-invite UI adapter.
      if(Number(task.checkpoint?.attempts)>=3){
        if(!await localRunStillActive(task))return 'local_wait';
        const fallback=await inspectWhatsappTaskViaCdp(task,{cdpBaseUrl:whatsappCdp,timeoutMs:20000})
          .catch(()=>({kind:'blocked',reason:'ui_inspection_failed'}));
        if(fallback.kind==='result')return qualifyLocalResult(task,fallback.result);
      }
      return deferLocalPreflight(task,queried.reason||'metadata_query_unavailable');
    }
    pre=queried.result;
    if(joinedPrior){
      pre={
        ...pre,
        membershipState:'joined',
        groupId:pre.groupId||knownJoinedGroupId||task.groupId,
        ...(joinedPrior.joinedAt?{joinedAt:joinedPrior.joinedAt}:{}),
      };
    }
  }
  if(pre.reason==='invalid_whatsapp_link'){
    return completeLocalPreflight(task,{decision:'unavailable',reasonCodes:['invalid_whatsapp_link'],result:pre});
  }
  // Запрошення на спільноту: сама спільнота — не ціль, але її підгрупа може бути (3.24.124).
  if(pre.chatType==='community')return processCommunityCandidate(task,pre);
  // approvalRequired is screened against member-count/topic/community below like any other candidate —
  // only once those pass does the join attempt run, which sends the request instead of giving up
  // immediately (operator decision 2026-10-05): see qualifyLocalResult's membershipState 'pending' case.
  const minMembers=DISCOVERY_MIN_MEMBERS;
  const reasons=[];
  if(Number.isFinite(pre.memberCount)&&pre.memberCount<minMembers)reasons.push('too_few_members');
  if(Number.isFinite(pre.memberCount)&&pre.memberCount>18000)reasons.push('too_many_members');
  if(pre.topicMatch==='mismatch')reasons.push('topic_mismatch');
  if(pre.canWrite===false)reasons.push('cannot_write');
  // Назва й опис без кирилиці й без жодної української ознаки (іспанські, арабські, турецькі групи з українських Telegram-чатів):
  // після вступу історія таких майже завжди порожня, і вони лишались «на розгляд» з вступом, що вже відбувся. Не вступаємо.
  if(!reasons.length&&pre.topicMatch!=='match'&&pre.membershipState!=='joined'&&!hasUkrainianOrCyrillicSignal(`${pre.observedName||task.name||''}\n${pre.description||''}`))
    reasons.push('unknown_topic_match','foreign_language');
  // Communities are screened out from invite metadata, before any join.
  if(pre.chatType==='community')reasons.push('community_not_supported');
  if(reasons.length){
    if(pre.membershipState==='joined')return qualifyLocalResult(task,pre);
    return completeLocalPreflight(task,{decision:'rejected',reasonCodes:reasons,result:pre,leftAfterCheck:false});
  }
  task={...task,name:pre.observedName||task.name,
    membershipState:pre.membershipState==='joined'?'joined':task.membershipState,
    groupId:pre.groupId||task.groupId,preflightFacts:pre,
    expectedTarget:{...task.expectedTarget,name:pre.observedName||task.name}};
  // Do not perform a second join after a timeout if WhatsApp may have accepted it.
  if(!await localRunStillActive(task))return 'local_wait';
  // Ліміт вступів — 30 за будь-яку годину (рішення власника 2026-12-14 ввечері; було 30 на добу: «30 чатів не факт цільові, і день
  // просраний»). Рахується кожна спроба вступу; після ліміту перевірки кандидатів чекають, поки найстаріший вступ вийде з години,
  // а перегляд Telegram-груп іде далі. Якщо WhatsApp сам обмежив вступи — пауза вступів на годину.
  // Повтор для вже вступленої групи — не новий вступ: не рахується й не впирається в ліміт.
  const joinWait=joinedPrior?0:discoveryJoinWaitMs();
  if(joinWait>0){
    const until=Date.now()+joinWait;
    console.log(`WhatsApp: join limit (${DISCOVERY_JOINS_PER_HOUR}/hour or WhatsApp pause) — candidate checks wait until ${clockText(until)}.`);
    setStatus('working',`Автопошук: ліміт вступів у WhatsApp — перевірки продовжаться о ${clockText(until)}, групи Telegram переглядаються далі`);
    releaseRunCandidate(task,until,until);
    return 'local_task';
  }
  let joined;
  const joinStartedAt=Date.now();
  try{joined=await joinWhatsappInviteViaRuntime(task,{cdpBaseUrl:whatsappCdp,timeoutMs:15000});}
  catch(error){
    task=addDiscoveryStageTime(task,'joinAndInspectMs',Date.now()-joinStartedAt);
    return deferLocalPreflight(task,'direct_join_error',pre);
  }
  // Рахується лише справжній новий вступ або заявка на вступ (2026-12-14: повтори й недійсні посилання з'їли 25 із 30).
  if(!joinedPrior&&(joined.kind==='result'&&joined.result?.membershipState==='joined'||joined.groupId||joined.reason==='approval_required'))noteDiscoveryJoin(task.link||task.candidateId);
  // WhatsApp сам обмежив вступи (rate-overlimit / 429 / «too many»): година без вступів, а не наступні спроби наосліп.
  if(!joinedPrior&&/rate.?overlimit|\b429\b|too.?many|rate.?limit/i.test(JSON.stringify(joined||{})))pauseDiscoveryJoins(DISCOVERY_JOIN_WINDOW_MS,'WhatsApp limited joins');
  task=addDiscoveryStageTime(task,'joinAndInspectMs',Date.now()-joinStartedAt);
  if(joined.kind!=='result'){
    // approval_required: the direct WhatsApp API has no "request to join" call, only instant join —
    // fall back to the UI path (operator decision 2026-10-05) so a candidate that already cleared
    // member-count/topic/chat-type can still send the request and land in membershipState 'pending'
    // instead of being discarded outright.
    if(['direct_join_unavailable','joined_identity_missing','approval_required'].includes(joined.reason)){
      if(!await localRunStillActive(task))return 'local_wait';
      console.warn(joined.reason==='approval_required'?'Approval required; requesting to join through WhatsApp UI.':'Direct invite module unavailable; checking exact invite through WhatsApp UI.');
      const fallback=await inspectWhatsappTaskViaCdp(task,{cdpBaseUrl:whatsappCdp,timeoutMs:30000})
        .catch(()=>({kind:'blocked',reason:'ui_inspection_failed'}));
      if(fallback.kind==='result'){
        const result={...pre,...fallback.result};
        if(!Number.isFinite(result.memberCount)&&Number.isFinite(pre.memberCount))result.memberCount=pre.memberCount;
        return qualifyLocalResult(task,result);
      }
      // 2026-12-14: заявки в групи зі схваленням почали закінчуватись membership_not_confirmed — у журнал, що показує сторінка.
      if(fallback.diagnostic)console.warn('WhatsApp UI join state: '+JSON.stringify(fallback.diagnostic).slice(0,700));
      return deferLocalPreflight(task,fallback.reason||'ui_inspection_failed',pre);
    }
    if(joined.reason==='invalid_whatsapp_link'){
      return completeLocalPreflight(task,{decision:'unavailable',
        reasonCodes:[joined.reason],result:{...pre,status:'failed',reason:joined.reason}});
    }
    // 2026-12-12: вступ відбувся, а відповідь — direct_join_failed без пояснення в журналі. Тепер причина видна.
    console.warn(`WhatsApp join not confirmed: ${joined.reason}${joined.groupId?' (group joined)':''}`
      +`${joined.diagnostic?.message?` — ${String(joined.diagnostic.name||'')} ${String(joined.diagnostic.message).slice(0,200)}`:''}`);
    if(joined.groupId){
      return deferLocalPreflight(task,joined.reason,{...pre,groupId:joined.groupId,membershipState:'joined'});
    }
    return deferLocalPreflight(task,joined.reason||'direct_join_failed',pre);
  }
  const result={...pre,...joined.result};
  return qualifyLocalResult(task,result);
}

// ── Запрошення на спільноту WhatsApp (3.24.124) ──
// Сама спільнота не ціль (писати можна лише в її підгрупи), але підгрупа від 300 учасників — може бути. Список підгруп WhatsApp
// дає тільки учаснику спільноти (не учаснику mexFetchAllSubgroups відповідає 403 Forbidden — перевірено 2026-12-14), тому:
// до вступу — відсів за даними запрошення (тема, українська ознака, є хоч одна підгрупа, крім групи оголошень, без схвалення);
// потім вступ у спільноту → підгрупи з розмірами → найбільша відкрита підходяща (від 300, назва не нецільова й з українською
// ознакою) → вступ у неї → посилання-запрошення → у Work OS як окреме запрошення (як підгрупи спільнот власника). Підгрупа не
// підійшла чи посилання немає — вихід із неї. Зі спільноти runner не виходить: інші її підгрупи потім перебирає щоденний
// конвеєр підгруп (wa-subgroups.json). Обидва вступи рахуються в ліміт 30 на годину.
function communityReject(task,pre,reasonCodes,extra={}){
  return completeLocalPreflight(task,{decision:'rejected',reasonCodes,result:{...pre,...extra},leftAfterCheck:false});
}
function communitySubgroupFits(sub,communityName){
  const name=`${sub.subject||''} ${communityName||''}`;
  return !sub.defaultSubgroup&&!sub.hiddenSubgroup&&!sub.suspended&&!sub.approval&&!sub.error
    &&Number(sub.size)>=DISCOVERY_MIN_MEMBERS&&Number(sub.size)<=18000
    &&!subgroupNameLooksNonTarget(name)&&looksUkrainianName(name);
}
async function processCommunityCandidate(task,pre){
  const parent=String(pre.groupId||'').trim();
  const communityName=String(pre.observedName||task.name||'').trim();
  const evidence=`${communityName}\n${pre.description||''}`;
  // Відсів до вступу: лише дані запрошення (queryGroupInvite), без жодної дії в WhatsApp.
  if(pre.topicMatch==='mismatch')return communityReject(task,pre,['community_not_supported','topic_mismatch']);
  if(Number.isFinite(pre.subgroupCount)&&pre.subgroupCount<2)return communityReject(task,pre,['community_no_fit_subgroup']);
  // Учасники підгрупи — завжди учасники спільноти: спільнота менша за поріг не може мати підгрупи від 300.
  if(!pre.alreadyMember&&Number.isFinite(pre.memberCount)&&pre.memberCount<DISCOVERY_MIN_MEMBERS)return communityReject(task,pre,['community_no_fit_subgroup','too_few_members']);
  if(!pre.alreadyMember){
    if(pre.approvalRequired)return communityReject(task,pre,['community_not_supported','approval_required']);
    if(pre.topicMatch!=='match'&&!looksUkrainianName(evidence))return communityReject(task,pre,['community_not_supported','unknown_topic_match']);
  }
  if(!parent||!pre.inviteCode)return deferLocalPreflight(task,'community_identity_missing',pre);
  // Знайдену підгрупу можна передати Work OS лише разом із курсором кроку Telegram (як роблять інші джерела між кроками).
  if(!lastSourceStep||String(lastSourceStep.runId)!==String(task.runId||'')){
    releaseRunCandidate(task,Date.now()+5*60_000);
    return 'local_task';
  }
  // Чи вступив у спільноту саме runner (зараз або в попередній спробі цієї перевірки), а не власник раніше.
  let joinedByRunner=task.checkpoint?.result?.communityJoined===true;
  let joinedCommunityNow=false;
  if(!pre.alreadyMember){
    const joinWait=discoveryJoinWaitMs(2);
    if(joinWait>0){
      const until=Date.now()+joinWait;
      console.log(`WhatsApp: join limit (${DISCOVERY_JOINS_PER_HOUR}/hour or WhatsApp pause) — community check waits until ${clockText(until)}.`);
      setStatus('working',`Автопошук: ліміт вступів у WhatsApp — перевірки продовжаться о ${clockText(until)}, групи Telegram переглядаються далі`);
      releaseRunCandidate(task,until,until);
      return 'local_task';
    }
    if(!await localRunStillActive(task))return 'local_wait';
    setStatus('working',`Автопошук: вступ у спільноту WhatsApp «${communityName}», щоб побачити її підгрупи`);
    const joinStartedAt=Date.now();
    const joined=await joinCommunityViaInviteCdp({code:pre.inviteCode,parent},{cdpBaseUrl:whatsappCdp}).catch(()=>({kind:'blocked',reason:'community_join_error'}));
    task=addDiscoveryStageTime(task,'joinAndInspectMs',Date.now()-joinStartedAt);
    const value=joined.kind==='result'?joined.value||{}:{status:joined.reason||'community_join_error'};
    if(/rate.?overlimit|\b429\b|too.?many|rate.?limit/i.test(JSON.stringify(value)))pauseDiscoveryJoins(DISCOVERY_JOIN_WINDOW_MS,'WhatsApp limited community joins');
    // Як і для груп: рахується справжній вступ або відповідь, після якої вступ міг відбутися.
    if(value.status==='joined'&&!value.already||value.status==='membership_not_confirmed'||value.gid)noteDiscoveryJoin(task.link||task.candidateId);
    if(value.status!=='joined'){
      console.warn(`WhatsApp community join not confirmed: ${value.status}${value.code?' — '+value.code:''}`);
      if(/not-authorized|forbidden|\b40[13]\b|gone|not-found|\b404\b|\b410\b/i.test(String(value.code||''))){
        return completeLocalPreflight(task,{decision:'unavailable',reasonCodes:['community_not_supported','join_not_confirmed'],
          result:{...pre,status:'failed',reason:'join_not_confirmed'}});
      }
      return deferLocalPreflight(task,'community_join_not_confirmed',{...pre,communityJoined:Boolean(value.gid||value.status==='membership_not_confirmed')});
    }
    joinedCommunityNow=!value.already;
    joinedByRunner=true;
  }
  const listed=await listCommunitySubgroupsViaCdp(parent,{cdpBaseUrl:whatsappCdp}).catch(()=>({kind:'blocked',reason:'evaluate_failed'}));
  const list=listed.kind==='result'&&listed.value?.status==='ok'&&Array.isArray(listed.value.subgroups)?listed.value.subgroups:null;
  if(!list){
    console.warn(`WhatsApp community «${communityName}»: subgroups unavailable (${listed.value?.error||listed.reason||listed.value?.status||'?'}).`);
    return deferLocalPreflight(task,'community_subgroups_unavailable',{...pre,communityJoined:joinedByRunner});
  }
  const fitting=list.filter(sub=>communitySubgroupFits(sub,communityName)).sort((a,b)=>Number(b.size)-Number(a.size));
  console.log(`WhatsApp community «${communityName}»: ${list.length} subgroup(s) — `
    +list.filter(sub=>!sub.defaultSubgroup).map(sub=>`«${String(sub.subject).slice(0,40)}» ${sub.size??'?'}${sub.approval?' approval':''}${sub.joined?' joined':''}${sub.error?' '+sub.error:''}`).join(', ')
    +`; fitting: ${fitting.length}.`);
  const joinedNote=joinedByRunner?['community_joined']:[];
  const base={...pre,status:'inspected',communityJoined:joinedByRunner,joinedThisAttempt:joinedCommunityNow,
    subgroups:list.filter(sub=>!sub.defaultSubgroup).slice(0,20).map(sub=>({subject:sub.subject,size:sub.size,approval:sub.approval}))};
  // Описи підгруп спільноти: посилання з них — у Work OS (як для підгруп власних спільнот); підгрупа з власним посиланням
  // в описі вже передана — у неї не вступаємо.
  const descState=readWaSubgroups();
  for(const sub of list)if(sub.desc&&!sub.defaultSubgroup)forwardSubgroupDescription(task.runId,descState,{id:sub.id,subject:sub.subject,parentSubject:communityName},sub);
  writeStateFile(waSubgroupsFile,descState);
  const pick=fitting.find(sub=>!descState.sizes[sub.id]?.ownLinkForwarded);
  if(!pick&&fitting.length)return communityReject(task,base,['community_subgroup_forwarded',...joinedNote]);
  if(!pick)return communityReject(task,base,['community_no_fit_subgroup',...joinedNote]);
  // Підгрупа, де власник уже є (загальний чат, куди спільнота додає сама), — без нового вступу й без виходу з неї.
  if(!pick.joined){
    const joinWait=discoveryJoinWaitMs();
    if(joinWait>0){
      // Місце в годинному вікні зайняв інший вступ: спільнота вже наша, наступна спроба почне одразу з підгруп.
      markRunCandidate({...task,checkpoint:{...task.checkpoint,result:{...pre,communityJoined:joinedByRunner}}});
      releaseRunCandidate(task,Date.now()+joinWait,Date.now()+joinWait);
      return 'local_task';
    }
    if(!await localRunStillActive(task))return 'local_wait';
    noteDiscoveryJoin('subgroup:'+pick.id);
  }
  setStatus('working',`Автопошук: вступ у підгрупу «${pick.subject}» (спільнота «${communityName}»)`);
  const joinedSub=await joinCommunitySubgroupViaCdp({id:pick.id,parent,alreadyJoined:pick.joined},{cdpBaseUrl:whatsappCdp})
    .catch(()=>({kind:'blocked',reason:'evaluate_failed'}));
  const value=joinedSub.kind==='result'?joinedSub.value||{}:{status:joinedSub.reason||'failed'};
  if(/rate.?overlimit|\b429\b|too.?many|rate.?limit/i.test(JSON.stringify(value)))pauseDiscoveryJoins(DISCOVERY_JOIN_WINDOW_MS,'WhatsApp limited subgroup joins');
  let outcome=value.status||'failed';
  if(value.status==='joined'){
    const fits=Number(value.size)>=DISCOVERY_MIN_MEMBERS&&value.canWrite;
    const memberLink=fits&&!value.code?whatsappMemberGroupLink(value.gid||pick.id):null;
    if(fits&&value.code&&forwardSubgroupInvite(task.runId,{gid:value.gid||pick.id,subject:value.subject||pick.subject,size:value.size,code:value.code,parentSubject:communityName})){
      outcome='sent';
    }else if(memberLink&&forwardSubgroupInvite(task.runId,{gid:value.gid||pick.id,subject:value.subject||pick.subject,size:value.size,link:memberLink,parentSubject:communityName})){
      // Без запрошення — за номером групи (власник 15.12), runner лишається в підгрупі.
      outcome='sent_member_link';
    }else{
      outcome=!fits?(value.canWrite?'too_small':'cannot_write'):'no_invite_link';
      if(!pick.joined){
        const left=await leaveWhatsappGroupViaRuntime(value.gid||pick.id,{cdpBaseUrl:whatsappCdp}).catch(()=>({kind:'blocked'}));
        if(left.kind!=='result')outcome+='+leave_failed';
      }
    }
  }
  markWaSubgroupDone(pick.id,{at:Date.now(),result:outcome,size:value.size||pick.size||0});
  console.log(`WhatsApp community subgroup «${pick.subject}» (${value.size??pick.size} members): ${outcome}${value.code?'':value.codeError?' ('+value.codeError+')':''}.`);
  const subResult={...base,communitySubgroup:{subject:value.subject||pick.subject,size:value.size??pick.size,outcome}};
  if(outcome==='sent'||outcome==='sent_member_link')return communityReject(task,subResult,['community_subgroup_forwarded',...joinedNote]);
  return communityReject(task,subResult,['community_no_fit_subgroup',...joinedNote]);
}

function resolveRunSourcePlan(runId){
  if(localSourcePlan&&localSourcePlanRunId===runId)return localSourcePlan;
  if(!runPlan||runPlan.runId!==runId)throw new Error('source_plan_unavailable');
  const revisit=resolveRevisitGroups(runId);
  localSourcePlan=[...revisitSteps(revisit),...telegramGroupDiscoveryPlan(runPlan.seedData,runPlan.telegramGroups||[])];
  localSourcePlanRunId=runId;
  console.log(`Discovery source plan received from Work OS: ${localSourcePlan.length} Telegram steps, ${(runPlan.telegramGroups||[]).length} owner Telegram groups, ${revisit.length} groups revisited for new invites.`);
  return localSourcePlan;
}

const DISCOVERY_JOINS_PER_HOUR=30;
const DISCOVERY_JOIN_WINDOW_MS=60*60_000;
const discoveryJoinsFile=join(dirname(statusFile),'discovery-joins.json');
const kyivDay=at=>new Date(at).toLocaleDateString('en-CA',{timeZone:'Europe/Kyiv'});
// {joins:[{key,at}], pausedUntil}. Кожна група рахується один раз на добу: заявку в групу зі схваленням runner повторює кілька разів.
function readDiscoveryJoins(){
  try{
    const stored=JSON.parse(readFileSync(discoveryJoinsFile,'utf8'));
    const joins=(Array.isArray(stored.joins)?stored.joins:[]).filter(item=>Date.now()-Number(item?.at)<24*60*60_000);
    return {joins,pausedUntil:Number(stored.pausedUntil)||0};
  }catch{return {joins:[],pausedUntil:0};}
}
// slots — скільки вступів потрібно поспіль (спільнота + її підгрупа — 2): чекаємо, поки в годинному вікні звільниться стільки місць.
function discoveryJoinWaitMs(slots=1){
  const stored=readDiscoveryJoins();
  if(stored.pausedUntil>Date.now())return stored.pausedUntil-Date.now();
  const recent=stored.joins.filter(item=>Date.now()-Number(item.at)<DISCOVERY_JOIN_WINDOW_MS).map(item=>Number(item.at)).sort((x,y)=>x-y);
  const free=DISCOVERY_JOINS_PER_HOUR-Math.max(1,Math.min(DISCOVERY_JOINS_PER_HOUR,Number(slots)||1));
  if(recent.length<=free)return 0;
  return recent[recent.length-free-1]+DISCOVERY_JOIN_WINDOW_MS-Date.now()+30_000;
}
function noteDiscoveryJoin(key){
  const stored=readDiscoveryJoins();
  const id=String(key||'')||String(Date.now());
  if(stored.joins.some(item=>item.key===id))return;
  writeStateFile(discoveryJoinsFile,{joins:[...stored.joins,{key:id,at:Date.now()}],pausedUntil:stored.pausedUntil});
}
function pauseDiscoveryJoins(ms,why){
  const stored=readDiscoveryJoins();
  writeStateFile(discoveryJoinsFile,{...stored,pausedUntil:Date.now()+ms});
  console.warn(`WhatsApp: joins paused until ${clockText(Date.now()+ms)} — ${why}.`);
}
function nextKyivMidnightMs(){
  const today=kyivDay(Date.now());
  let at=Date.now();
  while(kyivDay(at)===today)at+=10*60_000;
  return at+5*60_000;
}
const scannedGroupsFile=join(dirname(statusFile),'telegram-scanned-groups.json');
function writeStateFile(path,value){
  try{
    mkdirSync(dirname(path),{recursive:true});
    writeFileSync(`${path}.tmp`,JSON.stringify(value));
    renameSync(`${path}.tmp`,path);
  }catch{}
}
function readScannedGroups(){
  try{return parseScanMemory(JSON.parse(readFileSync(scannedGroupsFile,'utf8')));}catch{return {};}
}
// How many invites the group scanned in the step currently in flight held. The DO echoes only the group
// names back in run_source_applied, so the counts wait here until that acknowledgement arrives — a step the
// DO never applied must stay unmarked and be scanned again.
const scannedInviteCounts=new Map();
function noteGroupScanned(username,invites){
  scannedInviteCounts.set(String(username).toLowerCase(),Number(invites)||0);
}
function markGroupsScanned(usernames){
  if(!usernames.length)return;
  const scans=usernames.map(username=>({username,invites:scannedInviteCounts.get(String(username).toLowerCase())||0}));
  for(const scan of scans)scannedInviteCounts.delete(String(scan.username).toLowerCase());
  writeStateFile(scannedGroupsFile,rememberScannedGroups(readScannedGroups(),scans,Date.now()));
}
function groupRecentlyScanned(scanned,username){
  return !isGroupScanDue(scanned,username,Date.now());
}

// A run starts by reopening the groups that are known to post WhatsApp invites and whose day has passed —
// the only steps that can yield something new without the search plan finding a group it has never seen.
// The list is frozen per run: the DO re-sends run_plan with the same runId after a runner restart
// (workers/owner-channel.js), and the run cursor counts steps, so a plan whose length moved with the clock
// would silently shift every step after that restart.
const revisitPlanFile=join(dirname(statusFile),'telegram-revisit-plan.json');
function resolveRevisitGroups(runId){
  try{
    const stored=JSON.parse(readFileSync(revisitPlanFile,'utf8'));
    if(stored&&stored.runId===runId&&Array.isArray(stored.groups))return stored.groups;
  }catch{}
  const groups=productiveGroupsDue(readScannedGroups(),Date.now(),MAX_REVISIT_GROUPS).map(username=>({username,title:''}));
  writeStateFile(revisitPlanFile,{runId,groups});
  return groups;
}
function revisitSteps(groups){
  const steps=[];
  for(let index=0;index<groups.length;index+=JOINED_GROUPS_PER_STEP){
    steps.push({kind:'joined',groups:groups.slice(index,index+JOINED_GROUPS_PER_STEP)});
  }
  return steps;
}

// One plan step across the operator's Telegram Web tabs: public groups only, never joins, never writes D1.
// Returns the WhatsApp-invite sources plus the groups that were fully searched. Since 2026-10-06 the groups
// of a step are scanned by up to TELEGRAM_PARALLEL_TABS tabs of the same account at once; a pacer shared by
// those tabs keeps the request rate Telegram sees roughly where one tab left it.
// `onGroupSource` (optional) receives each group's invites as soon as that group is scanned, so results show
// up while the step is still running and a Stop never throws away what was already found.
// `onProgress` (optional) receives (groupsScanned, groupsTotal, invitesFoundSoFar) after every group, so the
// operator can see "3/12 групи, 2 посилання" while the step is still mid-flight, before any WhatsApp check.
async function crawlTelegramGroupStep(step,local,onGroupSource=null,onProgress=null){
  const startedAt=Date.now();
  const query=step.kind==='search'?step.query:'Приєднані Telegram-групи';
  const outcome={query,sources:[],scannedGroups:[],warnings:[],blockedReason:null,interrupted:false,tabs:0};
  // A flood or a dead tab in ANY tab has to stop the others within a fraction of a second: the Telegram
  // limit belongs to the account, not to the tab. `aborted` is that account-wide brake; it is deliberately
  // separate from the operator's Stop, so a flood is never reported as "the operator paused".
  let aborted=false;
  // Stop is checked inside every wait of the Telegram session, not only between groups (live report
  // 2026-10-04: a paused run kept scrolling Telegram for up to a minute).
  const opened=await openTelegramWebSessions({cdpBaseUrl:whatsappCdp,maxTabs:TELEGRAM_PARALLEL_TABS,shouldStop:()=>aborted||!localRunStillActive(local)});
  if(opened.kind!=='result'){outcome.blockedReason=opened.reason;return outcome;}
  const sessions=opened.sessions;
  outcome.tabs=sessions.length;
  if(sessions.length<opened.requestedTabs)console.log(`Telegram: ${sessions.length} of ${opened.openTabs} open tab(s) usable — scanning with ${sessions.length}.`);
  try{
    // Раз на добу — номери груп зі списку чатів акаунта: такі групи відкриваються без посилання (див. scanTelegramGroupForInvites).
    if(step.kind!=='search'&&telegramChatListAge()>TELEGRAM_CHAT_LIST_MAX_AGE_MS){
      try{
        const peers=await sessions[0].readChatListPeers();
        if(peers.length){setTelegramChatListPeers(peers);saveTelegramPeerDirectory();}
        console.log(`Telegram: chat list read — ${peers.length} group(s) can be opened without a link.`);
      }catch(error){if(error?.name==='TelegramStopped')throw error;console.warn(`Telegram: chat list not read (${error instanceof Error?error.message:String(error)}).`);}
    }
    const scanned=readScannedGroups();
    let groups;
    if(step.kind==='search'){
      // The group search itself stays in one tab; only the per-group scans below fan out across the pool.
      const found=await searchTelegramPublicGroups(sessions[0],step.query,{limit:25});
      if(found.kind!=='result'){outcome.blockedReason=found.reason;return outcome;}
      const rejected=found.rejected||{rows:0,channels:0,nameless:0,other:0};
      console.log(`Telegram search «${step.query}»: ${found.groups.length} groups of ${rejected.rows} rows`
        +` (${rejected.channels} channels, ${rejected.nameless} without username, ${rejected.other} other)`
        +`, Show More ${found.expanded?'clicked':'NOT clicked'}`);
      // Серію обриває лише глобальний результат (рядок з @ім'ям): власні чати без імені видно й тоді, коли пошук обмежено.
      telegramEmptySearchStreak=found.groups.length>0||rejected.rows-rejected.nameless>0?0:telegramEmptySearchStreak+1;
      if(telegramEmptySearchStreak>=TELEGRAM_EMPTY_SEARCH_LIMIT){
        telegramEmptySearchStreak=0;
        // Десять порожніх пошуків поспіль бувають і чесно: малі міста («Українці Забже», «Дечин чат») груп не мають.
        // 13.12 о 03:20 саме така серія зупинила партію на 18 годин, хоча пошук працював. Тому спершу контрольний
        // запит, що завжди щось знаходить; лише коли й він порожній — це справді обмеження акаунта.
        const probe=await probeTelegramSearch(sessions[0]);
        if(probe!=='empty'){
          console.log(`Telegram: ${TELEGRAM_EMPTY_SEARCH_LIMIT} empty searches in a row, control search ${probe} — continuing.`);
          if(probe==='flood'){outcome.blockedReason='telegram_flood_wait';return outcome;}
        }else{
          outcome.blockedReason='telegram_search_throttled';
          return outcome;
        }
      }
      // Малі Telegram-групи майже не містять запрошень (журнал 13–14.12: до 100 учасників — 4 посилання на 253 групи,
      // 100–299 — 7 на 116, 1000+ — 227 на 511), а кожна коштує ~18 с. Кількість учасників видно вже в пошуку.
      const small=found.groups.filter(group=>Number.isFinite(group.memberCount)&&group.memberCount<TELEGRAM_MIN_SCAN_MEMBERS).length;
      if(small)console.log(`Telegram: ${small} group(s) under ${TELEGRAM_MIN_SCAN_MEMBERS} members skipped without opening.`);
      groups=found.groups
        .filter(group=>!(Number.isFinite(group.memberCount)&&group.memberCount<TELEGRAM_MIN_SCAN_MEMBERS))
        .filter(group=>!groupRecentlyScanned(scanned,group.username)).slice(0,SEARCH_GROUPS_PER_STEP);
    }else{
      groups=(step.groups||[]).filter(group=>!groupRecentlyScanned(scanned,group.username));
    }
    // Приєднані групи акаунта (список чатів, ~200) відкриваються за номером — без пошуку й посилань, тож працюють і тоді, коли
    // Telegram обмежив пошук (14.12 з ~17:00 глобальний пошук не повертав жодного чату). Власник: посилань WhatsApp і Viber у них багато.
    // До кожного кроку — кілька ще не переглянутих (ключ peer:<номер>, той самий інтервал повтору).
    const joined=telegramChatListGroups()
      .filter(([peerId])=>!groupRecentlyScanned(scanned,'peer:'+peerId))
      .slice(0,step.joinedLimit||JOINED_PEERS_PER_STEP)
      .map(([peerId,title])=>({username:'',peerId,title,key:'peer:'+peerId}));
    if(joined.length)groups=[...joined,...groups];
    let invitesFound=0;
    if(onProgress)onProgress(0,groups.length,0);
    // One shared cursor rather than a fixed split: group scans differ wildly in length, so a tab that
    // finishes early takes the next group instead of idling. Single-threaded JS makes the ++ safe.
    let nextGroup=0;
    const scanWithSession=async session=>{
      for(;;){
        if(aborted)return;
        if(!localRunStillActive(local)){outcome.interrupted=true;return;}
        if(nextGroup>=groups.length)return;
        const group=groups[nextGroup++];
        await session.pause();
        const scan=await scanTelegramGroupForInvites(session,group);
        if(scan.kind!=='result'){
          if(!outcome.blockedReason)outcome.blockedReason=scan.reason;
          aborted=true;
          return;
        }
        if(scan.status==='deferred'){outcome.deferred=(outcome.deferred||0)+1;continue;}
        if(group.username)outcome.scannedGroups.push(group.username);else outcome.peersScanned=(outcome.peersScanned||0)+1;
        // A group that could not be read at all (gone, join request only) counts as holding no invites, so
        // it falls back to the long cooldown instead of a daily revisit.
        noteGroupScanned(group.key||group.username,scan.status==='scanned'?scan.invites.length:0);
        // Приєднана група без @імені не має назви, яку Work OS підтвердив би у run_source_applied, — позначаємо одразу,
        // інакше порожні групи переглядались би по колу (14.12, «важлива інформація» двічі за 5 хв).
        if(group.key&&!group.username&&!(scan.status==='scanned'&&scan.invites.length))markGroupsScanned([group.key]);
        if(scan.status!=='scanned'){
          console.log(`Telegram [${session.label}] group ${group.username?'@'+group.username:'«'+group.title+'»'}: ${scan.status}`);
          if(onProgress)onProgress(outcome.scannedGroups.length,groups.length,invitesFound);
          continue;
        }
        const viberCount=scan.invites.filter(invite=>!String(invite.link||'').includes('chat.whatsapp.com')).length;
        console.log(`Telegram [${session.label}] group ${group.username?'@'+group.username:'«'+group.title+'»'} (${scan.memberCount??'?'} members): ${scan.invites.length-viberCount} WhatsApp invites, ${viberCount} Viber links`);
        invitesFound+=scan.invites.length;
        const source=telegramGroupSource(scan,{query,place:step.place||''});
        if(source){
          if(onGroupSource){onGroupSource(source,group.username||group.key);outcome.streamedGroups=(outcome.streamedGroups||0)+1;}
          else outcome.sources.push(source);
        }
        if(onProgress)onProgress(outcome.scannedGroups.length,groups.length,invitesFound);
      }
    };
    const workers=sessions.slice(0,Math.max(1,Math.min(sessions.length,groups.length)));
    // allSettled, not all: one tab failing must not throw away what the other three already scanned.
    for(const result of await Promise.allSettled(workers.map(scanWithSession))){
      if(result.status==='fulfilled')continue;
      const error=result.reason;
      if(error?.name==='TelegramStopped'){
        // A TelegramStopped raised after a flood is our own brake, not the operator's Stop.
        if(!outcome.blockedReason){outcome.interrupted=true;console.log('Telegram step stopped mid-group: the run was paused.');}
      }
      else outcome.warnings.push({query,reason:'telegram_step_failed · '+(error instanceof Error?error.message:String(error))});
    }
  }catch(error){
    if(error?.name==='TelegramStopped'){outcome.interrupted=true;console.log('Telegram step stopped mid-group: the run was paused.');}
    else outcome.warnings.push({query,reason:'telegram_step_failed · '+(error instanceof Error?error.message:String(error))});
  }finally{
    for(const session of sessions)session.close();
    outcome.durationMs=Date.now()-startedAt;
  }
  return outcome;
}

// Скільки чекати перед повтором кроку після збою Telegram; null — повторів не буде, партія стає на паузу.
const TELEGRAM_RETRY_SCHEDULE={
  telegram_search_unavailable:[2,10,30],
  telegram_tab_unavailable:[2,10,30],
  cdp_unavailable:[2,10,30],
  telegram_search_throttled:[30,60,120,240],
  telegram_flood_wait:[30,60,120,240],
};
function telegramBlockRetryMs(reason,attempt){
  // Денний бюджет посилань автопошуку вичерпано: той самий крок — після півночі за Києвом, без паузи партії.
  if(reason==='telegram_resolve_budget')return nextKyivMidnightMs()-Date.now()+5*60_000;
  // Обмеження пошуку тримається й понад 13 годин (14–15.12): повтор кожні 4 год без паузи партії — приєднані групи тим часом переглядаються.
  if(reason==='telegram_search_throttled'&&attempt>=TELEGRAM_RETRY_SCHEDULE[reason].length)return TELEGRAM_RETRY_SCHEDULE[reason].at(-1)*60_000;
  const minutes=TELEGRAM_RETRY_SCHEDULE[reason]?.[attempt];
  return Number.isFinite(minutes)?minutes*60_000:null;
}
const TELEGRAM_RETRY_LABELS={
  telegram_search_unavailable:'пошук Telegram не відповідає',
  telegram_tab_unavailable:'вкладка Telegram не відповідає',
  cdp_unavailable:'браузер runner не відповідає',
  telegram_search_throttled:'Telegram тимчасово обмежив пошук',
  telegram_flood_wait:'Telegram просить зачекати',
  telegram_resolve_budget:'денний ліміт відкриття груп за посиланням вичерпано (решта — автопосту)',
};
const TELEGRAM_BLOCK_LABELS={
  telegram_search_throttled:'Telegram перестав повертати результати пошуку — автопошук зупинено, продовж за кілька годин',
  telegram_flood_wait:'Telegram тимчасово обмежив пошук — автопошук зупинено, продовж пізніше',
  telegram_tab_missing:'Відкрий web.telegram.org/a в Opera з портом 9222 і продовж автопошук',
  telegram_not_authenticated:'Увійди в Telegram Web (web.telegram.org/a) і продовж автопошук',
  telegram_tab_unavailable:'Вкладка Telegram стала недоступна — перевідкрий web.telegram.org/a і продовж автопошук',
  telegram_search_unavailable:'Пошук у Telegram тимчасово недоступний — продовж автопошук пізніше',
  cdp_unavailable:'Зв’язок із браузером runner-а втрачено — перевір Opera й продовж автопошук',
  cdp_not_configured:'Runner не налаштовано для з’єднання з браузером — перевір конфігурацію',
};

// --- Discovery autonomous run over the live channel (2026-10-04) -----------------------------------
// The run's state lives in the owner Durable Object (lib/chat-discovery/run-state.ts), not in the Work OS
// tab any more: the DO pushes run_plan (seeds + joined Telegram groups, once per run/connection),
// run_control (active or not), and one item at a time — run_task (check one WhatsApp invite) or
// run_source (one Telegram plan step). The runner answers with progress/result/release/source_result/
// pause. The WhatsApp/Telegram work below is unchanged; only where its state goes changed.
let runPlan=null;
let runControl={runId:'',active:false};
let runTaskAnswered=false;

function liveOpen(){return Boolean(liveWs&&liveWs.readyState===WebSocket.OPEN);}

function markRunCandidate(task){
  if(!liveOpen())return {kind:'blocked',reason:'live_channel_down'};
  sendLive(liveWs,{type:'progress',process:'discovery_run',candidateId:task.candidateId,runId:task.runId,
    name:task.name,link:task.link,checkpoint:task.checkpoint||null});
  return {kind:'result'};
}

function writeRunResult(task,final){
  if(!liveOpen())return {kind:'blocked',reason:'live_channel_down'};
  sendLive(liveWs,{type:'result',process:'discovery_run',candidateId:task.candidateId,payload:final});
  runTaskAnswered=true;
  return {kind:'result'};
}

// Keeps the candidate queued but tells the DO not to hand it out before `untilMs`; a WhatsApp-runtime
// cooldown also gives Telegram steps the turn meanwhile.
function releaseRunCandidate(task,untilMs,runtimeUntilMs=whatsappRuntimeBlockedUntil){
  runTaskAnswered=true;
  sendLive(liveWs,{type:'release',process:'discovery_run',candidateId:task.candidateId,until:untilMs,
    runtimeBlockedUntil:runtimeUntilMs>Date.now()?runtimeUntilMs:0});
}

// WhatsApp Web home must be authenticated and finished loading before a Discovery check (same rules the
// old local loop applied before every candidate, including the bounded self-heal reload).
async function whatsappHomeReady(){
  try{
    const health=await readWhatsappHomeHealthViaCdp({cdpBaseUrl:whatsappCdp});
    if(health.kind!=='result'||health.home!==true)return true;
    if(health.authenticated!==true){markWhatsappRuntimeBlocked('whatsapp_not_authenticated');return false;}
    if(health.ready!==true){
      if(health.loading===true){
        whatsappLoadingSignals+=1;
        if(!whatsappLoadingSince)whatsappLoadingSince=Date.now();
        if(whatsappLoadingSignals===1)console.warn('WhatsApp Web home is still loading; waiting before metadata qualification.');
        const canReload=whatsappLoadingSignals>=WHATSAPP_LOADING_RELOAD_AFTER
          &&Date.now()-whatsappLoadingSince>=WHATSAPP_STUCK_LOADING_MS
          &&Date.now()-lastWhatsappReloadAt>=WHATSAPP_LOADING_RELOAD_COOLDOWN_MS;
        if(canReload){
          try{
            const reset=await resetWhatsappPageViaCdp({cdpBaseUrl:whatsappCdp});
            if(reset.kind==='result'){
              lastWhatsappReloadAt=Date.now();
              whatsappLoadingSignals=0;
              whatsappLoadingSince=0;
              whatsappHomeRecoveryPending=true;
              whatsappRuntimeBlockedUntil=Math.max(whatsappRuntimeBlockedUntil,Date.now()+WHATSAPP_LOADING_COOLDOWN_MS);
              console.warn('WhatsApp Web stayed on message loading; reloaded home and will resume after cooldown.');
            }
          }catch(error){
            console.warn('WhatsApp Web recovery reload failed: '+(error instanceof Error?error.message:String(error)));
          }
        }
      }
      return false;
    }
    if(whatsappHomeRecoveryPending||whatsappLoadingSignals>0){
      whatsappHomeRecoveryPending=false;
      whatsappLoadingSignals=0;
      whatsappLoadingSince=0;
      console.log('WhatsApp Web home is ready again; resuming queued Discovery candidates.');
    }
  }catch{}
  return true;
}

async function handleRunCandidateTask(task){
  if(!localRunStillActive(task))return; // paused/replaced: the DO already abandoned this item
  runTaskAnswered=false;
  if(!whatsappCdp){releaseRunCandidate(task,Date.now()+WHATSAPP_RUNTIME_COOLDOWN_MS,Date.now()+WHATSAPP_RUNTIME_COOLDOWN_MS);return;}
  if(Date.now()<whatsappRuntimeBlockedUntil||taskIsLocallyBlocked(task)){
    releaseRunCandidate(task,Math.max(whatsappRuntimeBlockedUntil,Number(taskBlockedUntil.get(task.candidateId)||0),Date.now()+1000));
    return;
  }
  if(!await whatsappHomeReady()){
    const runtimeUntil=Math.max(whatsappRuntimeBlockedUntil,Date.now()+WHATSAPP_HOME_NOT_READY_MS);
    releaseRunCandidate(task,runtimeUntil,runtimeUntil);
    return;
  }
  setStatus('working',`WhatsApp: перевіряємо ${task.name}`);
  try{await processLocalPreflightVisible(task);}
  catch(error){console.warn('Discovery check failed: '+(error instanceof Error?error.message:String(error)));}
  // Every dispatched item gets an answer while the run is active, or the DO would wait for it forever.
  if(!runTaskAnswered&&localRunStillActive(task))releaseRunCandidate(task,Date.now()+15000);
}

function sendSourceResult(job,batch,sources=[],scannedGroups=[]){
  sendLive(liveWs,{type:'source_result',process:'discovery_run',runId:job.runId,batch,sources,scannedGroups});
}

// Запрошення з власних груп WhatsApp (рішення власника 2026-12-14: «читай»). Не частіше ніж раз на 3 год, лише те, що
// WhatsApp Web уже має в пам'яті: чати не відкриваються й не позначаються прочитаними. У Work OS іде тільки група, де є
// ще не надіслане посилання; решту (дублікати, малі групи) відсіює та сама перевірка, що й для Telegram.
const ownGroupInvitesFile=join(dirname(statusFile),'whatsapp-own-group-invites.json');
const OWN_GROUP_HARVEST_MS=60*60_000;
const OWN_GROUP_BATCH=25;
const OWN_GROUP_PAGES=8;
const WHATSAPP_HEAP_RELOAD_MB=1500;
async function harvestOwnWhatsappGroupInvites(job,cursor,total){
  let stored={at:0,codes:[],cursor:0};
  try{stored={...stored,...JSON.parse(readFileSync(ownGroupInvitesFile,'utf8'))};}catch{}
  if(Date.now()-Number(stored.at||0)<OWN_GROUP_HARVEST_MS)return;
  const read=await readOwnGroupInvitesViaCdp({cdpBaseUrl:whatsappCdp,start:Number(stored.cursor)||0,count:OWN_GROUP_BATCH,pages:OWN_GROUP_PAGES})
    .catch(()=>({kind:'blocked',reason:'cdp_unavailable'}));
  if(read.kind!=='result'){
    console.warn('WhatsApp own groups: invites not read ('+read.reason+'), next try in 30 min.');
    writeStateFile(ownGroupInvitesFile,{...stored,at:Date.now()-OWN_GROUP_HARVEST_MS+30*60_000});
    return;
  }
  const known=new Set((stored.codes||[]).map(String));
  const sources=[];
  for(const group of read.groups){
    const text=group.texts.join('\n\n');
    const codes=[...text.matchAll(/chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9]{18,24})/g)].map(match=>match[1]);
    const fresh=codes.filter(code=>!known.has(code));
    if(!fresh.length)continue;
    for(const code of fresh)known.add(code);
    const title=String(group.title||'').trim()||'Група WhatsApp';
    sources.push({
      sourceUrl:'https://web.whatsapp.com/#'+String(group.id).replace(/@g\.us$/,''),
      sourceTitle:title.slice(0,180),
      query:('WhatsApp · '+title).slice(0,500),
      seedLabel:title.slice(0,180),
      context:title.slice(0,180),
      text:text.slice(0,45000),
    });
  }
  writeStateFile(ownGroupInvitesFile,{at:Date.now(),codes:[...known].slice(-5000),cursor:read.next});
  console.log('WhatsApp own groups: history of '+read.scanned+' of '+read.total+' groups read (+'+read.loaded+' earlier messages, tab '+read.heapMb+' MB), '
    +read.groups.length+' group(s) with invites, '+sources.length+' with new links sent to Work OS.');
  // Давні повідомлення лишаються в пам'яті вкладки: коли її стає забагато, одне перезавантаження WhatsApp Web (чекає, поки піде
  // наше невідправлене).
  if(read.heapMb>WHATSAPP_HEAP_RELOAD_MB){
    const reset=await resetWhatsappPageViaCdp({cdpBaseUrl:whatsappCdp}).catch(()=>({kind:'blocked',reason:'cdp_unavailable'}));
    console.log('WhatsApp tab reloaded to free memory: '+(reset.kind==='result'?'ok':reset.reason));
  }
  if(!sources.length)return;
  for(let index=0;index<sources.length;index+=10){
    sendLive(liveWs,{type:'source_result',process:'discovery_run',runId:job.runId,partial:true,
      batch:{nextCursor:cursor,searched:0,done:false,totalTasks:total},sources:sources.slice(index,index+10),scannedGroups:[]});
  }
  noteDiscoveryProgress(String(job.runId),(p)=>({sources:p.sources+sources.length,active:true}));
}

// Джерело «Facebook» (рішення власника 2026-12-14): раз на 10 хв один запит про місто з таблиці (найбільші міста першими), лише
// читання дописів. Окрема задача черги за таймером — не чекає кроку Telegram (той може стояти годинами через ліміт посилань).
// Знайдене йде в Work OS тим самим partial source_result, що й групи WhatsApp власника (курсор кроку Telegram не змінюється).
let lastSourceStep=null;
const facebookStateFile=join(dirname(statusFile),'facebook-discovery.json');
// 3 хв (було 5): 51 запит за ніч 14→15.12 дав 101 посилання, найбільше — пошук усередині великих груп «Українці в …». Перевірка
// Facebook (checkpoint) і далі ставить джерело на паузу на добу.
const FACEBOOK_EVERY_MS=3*60_000;
// Для кожного міста: свіжі дописи «chat.whatsapp.com {місто}», потім пошук груп «Українці {місто}» і пошук усередині 4 найбільших
// публічних груп (від 5 тис.) за «chat.whatsapp.com» та «invite.viber.com» (замір 14.12: Прага — 8 публічних груп 100–357 тис.).
const FACEBOOK_GROUPS_PER_PLACE=4;
const FACEBOOK_GROUP_MIN_MEMBERS=5000;
const FACEBOOK_GROUP_REVISIT_MS=7*24*60*60_000;
const FACEBOOK_IN_GROUP_QUERIES=['chat.whatsapp.com','invite.viber.com'];
function facebookCountryOf(place){
  const city=(runPlan?.seedData?.cities||[]).find(item=>String(item?.uk||item?.name||'').trim()===String(place||''));
  return String(city?.country||'');
}
function facebookPlaces(seedData){
  const cities=[...(seedData?.cities||[])].filter(city=>String(city?.uk||city?.name||'').trim())
    .sort((a,b)=>Number(b.population||0)-Number(a.population||0));
  return [...new Set(cities.map(city=>String(city.uk||city.name).trim()))];
}
function readFacebookState(){const empty={cursor:0,phase:0,pending:[],groupsSeen:{},at:0,until:0};try{return {...empty,...JSON.parse(readFileSync(facebookStateFile,'utf8'))};}catch{return empty;}}
const FACEBOOK_BLOCK_MS={facebook_not_authenticated:60*60_000,facebook_checkpoint:24*60*60_000};
function facebookDue(){
  if(!runControl.active||!runPlan||runPlan.runId!==runControl.runId||!lastSourceStep||lastSourceStep.runId!==runControl.runId)return false;
  const state=readFacebookState();
  return Date.now()>=Math.max(Number(state.until)||0,(Number(state.at)||0)+FACEBOOK_EVERY_MS);
}
setInterval(()=>{
  if(!facebookDue()||incomingTaskQueue.some(item=>item.taskProcess==='discovery_facebook'))return;
  if(liveWs&&liveWs.readyState===WebSocket.OPEN)enqueueTask(liveWs,'discovery_facebook',{runId:runControl.runId});
},60_000).unref?.();
// ── Підгрупи спільнот WhatsApp (3.24.123) ──
// У ~50 спільнотах власника ~265 невступлених підгруп; розмір видно без вступу. Раз на добу — список і розміри (порціями по 30),
// потім по одній: відкрита, від 300, назва не нецільова → вступ (рахується в ліміт 30/год) → посилання-запрошення, якщо WhatsApp
// дає його учаснику → у Work OS як звичайне запрошення (далі — звичайна перевірка). Без посилання чи замала / писати не можна — вихід.
// Коли відкриті скінчились — заявки в підгрупи зі схваленням адміна (той самий ліміт); раз на 30 хв runner дивиться,
// чи заявку схвалили, і схвалену веде далі як відкриту; заявку старшу за 7 днів більше не перевіряє.
const waSubgroupsFile=join(dirname(statusFile),'wa-subgroups.json');
const WA_SUBGROUPS_EVERY_MS=2*60_000;
const WA_SUBGROUPS_RELIST_MS=24*60*60_000;
const WA_SUBGROUP_REQUEST_CHECK_MS=30*60_000;
const WA_SUBGROUP_REQUEST_TTL_MS=7*24*60*60_000;
// Та сама ознака, що в Work OS (isLikelyUkrainianCommunity): без неї запрошення там відкинеться, і вступ пропаде марно.
function looksUkrainianName(value){
  const text=String(value||'').toLocaleLowerCase('uk-UA').normalize('NFKC');
  return /[їєґ]/u.test(text)||(/і/u.test(text)&&!/[ыэъё]/u.test(text))||/(україн|украин|ukrain|🇺🇦)/u.test(text);
}
function hasUkrainianOrCyrillicSignal(value){
  const text=String(value||'');
  return /\p{Script=Cyrillic}/u.test(text)||/(ukrain|україн|украин|🇺🇦|(?<![\p{L}\p{N}])ua(?![\p{L}\p{N}]))/iu.test(text);
}
function readWaSubgroups(){const empty={listedAt:0,items:[],sizes:{},done:{},at:0};try{return {...empty,...JSON.parse(readFileSync(waSubgroupsFile,'utf8'))};}catch{return empty;}}
// Підгрупу, уже розібрану перевіркою запрошення на спільноту, щоденний конвеєр не бере вдруге.
function markWaSubgroupDone(id,record){
  const state=readWaSubgroups();
  state.done={...state.done,[id]:record};
  writeStateFile(waSubgroupsFile,state);
}
// Посилання на підгрупу йде в Work OS як звичайне запрошення (partial source_result: курсор кроку Telegram той самий).
function forwardSubgroupInvite(runId,{gid,subject,size,code,link:givenLink,parentSubject}){
  if(!lastSourceStep||!liveOpen())return false;
  const link=givenLink||'https://chat.whatsapp.com/'+code;
  const community=String(parentSubject||'WhatsApp');
  sendLive(liveWs,{type:'source_result',process:'discovery_run',runId,partial:true,
    batch:{nextCursor:lastSourceStep.cursor,searched:0,done:false,totalTasks:lastSourceStep.total},scannedGroups:[],
    sources:[{sourceUrl:'https://web.whatsapp.com/#'+encodeURIComponent(gid),sourceTitle:`Спільнота «${community}»`.slice(0,180),
      query:'Підгрупи спільнот WhatsApp',seedLabel:String(parentSubject||subject).slice(0,180),context:`${subject} · спільнота «${community}»`.slice(0,700),
      text:`${subject} (${size} учасників, підгрупа спільноти «${community}»)\n${link}`}]});
  noteDiscoveryProgress(String(runId),(p)=>({sources:p.sources+1,active:true}));
  return true;
}
// Посилання з опису підгрупи → у Work OS як звичайне джерело (далі звичайна перевірка кандидата). Якщо серед них є власне
// посилання підгрупи (його код у квадратних дужках не перевіряємо — Work OS сама відкине дублікати), вступ для отримання
// посилання не потрібен: підгрупа позначається ownLinkForwarded і в чергу вступу не йде.
function forwardSubgroupDescription(runId,state,item,row){
  const desc=String(row.desc||'');
  const info=state.sizes[row.id]||(state.sizes[row.id]={});
  if(/[ыэъё]/iu.test(desc)&&!looksUkrainianName(desc.replace(/[ыэъё]/giu,''))&&!/(україн|ukrain|🇺🇦)/iu.test(desc))info.russianDesc=true;
  const codes=[...new Set([...desc.matchAll(/chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9]{18,24})/giu)].map(m=>m[1]))];
  const viber=/invite\.viber\.com|viber\.com\/[^\s]*invite|chats\.viber\.com/iu.test(desc);
  if(!codes.length&&!viber)return;
  // Чи посилання саме цієї групи: опис групи з одним посиланням, підписаним «посилання/ссылка/link» на вступ/приєднання/запрошення.
  const own=codes.length>0&&/(посиланн[яі]\s+на\s+(?:приєднання|вступ)|ссылк[аи]\s+на\s+(?:вступлени|присоединени|приглашени)|посилання[- ]запрошення|invite\s+link|link\s+to\s+join|join\s+link)/iu.test(desc);
  if(own)info.ownLinkForwarded=true;
  info.descLinks=codes.length;
  const subject=String(row.subject||item.subject||'').slice(0,180);
  const community=String(item.parentSubject||'WhatsApp');
  if(!lastSourceStep||!liveOpen())return;
  sendLive(liveWs,{type:'source_result',process:'discovery_run',runId,partial:true,
    batch:{nextCursor:lastSourceStep.cursor,searched:0,done:false,totalTasks:lastSourceStep.total},scannedGroups:[],
    sources:[{sourceUrl:'https://web.whatsapp.com/#'+encodeURIComponent(row.id),sourceTitle:`Спільнота «${community}»`.slice(0,180),
      query:'Підгрупи спільнот WhatsApp',seedLabel:community.slice(0,180),context:`${subject} · ${community}`.slice(0,700),
      text:`${subject} (${row.size} учасників, спільнота «${community}»)\n${desc}`.slice(0,4000)}]});
  noteDiscoveryProgress(String(runId),(p)=>({sources:p.sources+1,active:true}));
  console.log(`WhatsApp subgroup description «${subject}» (${row.size}): ${codes.length} WhatsApp link(s)${viber?' + Viber':''}${own?' (own link)':''} sent to Work OS.`);
}
function waSubgroupsDue(){
  if(!runControl.active||!lastSourceStep||lastSourceStep.runId!==runControl.runId)return false;
  return Date.now()>=(Number(readWaSubgroups().at)||0)+WA_SUBGROUPS_EVERY_MS;
}
setInterval(()=>{
  if(!waSubgroupsDue()||incomingTaskQueue.some(item=>item.taskProcess==='discovery_wa_subgroups'))return;
  if(liveWs&&liveWs.readyState===WebSocket.OPEN)enqueueTask(liveWs,'discovery_wa_subgroups',{runId:runControl.runId});
},60_000).unref?.();
async function handleWaSubgroupsTask(task){
  if(!waSubgroupsDue()||task.runId!==runControl.runId)return;
  const state=readWaSubgroups();
  state.at=Date.now();
  if(await checkWaSubgroupRequests(task,state)){writeStateFile(waSubgroupsFile,state);return;}
  // 3.24.140 слав технічне посилання з описами сусідніх груп спільноти в контексті, а там траплялися слова спаму
  // («Знакомства…») — Work OS відкидала знахідку. Такі підгрупи (runner у них лишився) надсилаються ще раз, один раз.
  for(const [id,entry] of Object.entries(state.done)){
    if(entry?.result!=='sent_member_link'||entry.resent||Number(entry.at)>=Date.UTC(2026,11,15,9,30)||!lastSourceStep||!liveOpen())continue;
    const link=whatsappMemberGroupLink(id);
    if(link&&forwardSubgroupInvite(task.runId,{gid:id,subject:entry.subject||id,size:entry.size||0,link,parentSubject:entry.parentSubject||''})){
      state.done[id]={...entry,resent:Date.now()};
      console.log(`WhatsApp subgroup «${entry.subject||id}» (${entry.size||0} members): member link sent again.`);
    }
  }
  // Описи груп власника з посиланнями (72 із 400 станом на 15.12): раз на добу — у Work OS; змінений опис — ще раз.
  if(Date.now()-(Number(state.ownDescAt)||0)>WA_SUBGROUPS_RELIST_MS&&lastSourceStep&&liveOpen()){
    const read=await readOwnGroupDescriptionsViaCdp({cdpBaseUrl:whatsappCdp});
    if(read.kind==='result'&&Array.isArray(read.value)){
      const seen=state.ownDescSeen||{};
      const fresh=read.value.filter(g=>seen[g.id]!==g.desc.length+':'+g.desc.slice(0,40));
      const sources=fresh.map(g=>({sourceUrl:'https://web.whatsapp.com/#'+encodeURIComponent(g.id),sourceTitle:`WhatsApp · ${g.title}`.slice(0,180),
        query:'WhatsApp · описи груп',seedLabel:g.title,context:g.title,text:`${g.title} (${g.size} учасників)\n${g.desc}`.slice(0,4000)}));
      for(let i=0;i<sources.length;i+=10)sendLive(liveWs,{type:'source_result',process:'discovery_run',runId:task.runId,partial:true,
        batch:{nextCursor:lastSourceStep.cursor,searched:0,done:false,totalTasks:lastSourceStep.total},scannedGroups:[],sources:sources.slice(i,i+10)});
      for(const g of read.value)seen[g.id]=g.desc.length+':'+g.desc.slice(0,40);
      state.ownDescSeen=seen;state.ownDescAt=Date.now();
      if(sources.length)noteDiscoveryProgress(String(task.runId),(p)=>({sources:p.sources+sources.length,active:true}));
      console.log(`WhatsApp own group descriptions: ${read.value.length} with links, ${sources.length} new/changed sent to Work OS.`);
      writeStateFile(waSubgroupsFile,state);
      return;
    }
  }
  // Список до 3.24.130 без parentEvidence — перечитати (розміри зберігаються).
  if(!state.listedAt||Date.now()-state.listedAt>WA_SUBGROUPS_RELIST_MS||(state.items.length&&!state.items.some(item=>'parentEvidence' in item))){
    const listed=await listUnjoinedSubgroupsViaCdp({cdpBaseUrl:whatsappCdp});
    if(listed.kind!=='result'||!Array.isArray(listed.value)){writeStateFile(waSubgroupsFile,state);console.warn(`WhatsApp subgroups: list failed (${listed.reason||'?'}).`);return;}
    // Розміри зберігаються для тих, хто лишився в списку, і доміряються лише для нових; раз на добу міряються заново.
    const keepSizes=state.listedAt&&Date.now()-state.listedAt<WA_SUBGROUPS_RELIST_MS;
    const ids=new Set(listed.value.map(item=>item.id));
    state.sizes=keepSizes?Object.fromEntries(Object.entries(state.sizes).filter(([id])=>ids.has(id))):{};
    state.items=listed.value;state.listedAt=keepSizes?state.listedAt:Date.now();
    console.log(`WhatsApp subgroups: ${state.items.length} unjoined subgroup(s) in owner communities.`);
    writeStateFile(waSubgroupsFile,state);
    return;
  }
  const unsized=state.items.filter(item=>!state.sizes[item.id]);
  if(unsized.length){
    setStatus('working',`Автопошук: розміри підгруп спільнот WhatsApp (${state.items.length-unsized.length}/${state.items.length})`);
    const sized=await querySubgroupSizesViaCdp(unsized,{cdpBaseUrl:whatsappCdp});
    if(sized.kind==='result')for(const row of sized.value||[]){
      state.sizes[row.id]={size:row.size||0,approval:row.approval,error:row.error||'',subject:row.subject||'',descRead:true};
      forwardSubgroupDescription(task.runId,state,unsized.find(item=>item.id===row.id)||{id:row.id},row);
    }
    writeStateFile(waSubgroupsFile,state);
    if(!unsized.slice(30).length){
      const big=state.items.filter(item=>Number(state.sizes[item.id]?.size)>=DISCOVERY_MIN_MEMBERS);
      console.log(`WhatsApp subgroups: sizes known — ${big.length} with ${DISCOVERY_MIN_MEMBERS}+ members (${big.filter(item=>!state.sizes[item.id]?.approval).length} open).`);
    }
    return;
  }
  // Описи підгруп (видно без вступу): там часто власне посилання групи й посилання на сусідні групи. Розміри, виміряні до
  // 3.24.131, — без опису: один раз доміряються порціями по 30.
  const undescribed=state.items.filter(item=>state.sizes[item.id]&&!state.sizes[item.id].descRead);
  if(undescribed.length){
    setStatus('working',`Автопошук: описи підгруп спільнот WhatsApp (${state.items.length-undescribed.length}/${state.items.length})`);
    const read=await querySubgroupSizesViaCdp(undescribed,{cdpBaseUrl:whatsappCdp});
    if(read.kind==='result')for(const row of read.value||[]){
      if(row.error)continue;
      state.sizes[row.id]={...state.sizes[row.id],size:row.size||state.sizes[row.id].size,descRead:true};
      forwardSubgroupDescription(task.runId,state,undescribed.find(item=>item.id===row.id)||{id:row.id},row);
    }
    writeStateFile(waSubgroupsFile,state);
    return;
  }
  // Спершу відкриті (вступ одразу), потім зі схваленням адміна (заявка). Підгрупи, куди власник сам подав заявку
  // (item.requested), не чіпаються: після схвалення runner міг би з них вийти.
  const fitsForJoin=item=>{
    const info=state.sizes[item.id]||{};
    return !state.done[item.id]&&!item.requested&&!info.ownLinkForwarded&&!info.russianDesc&&Number(info.size)>=DISCOVERY_MIN_MEMBERS
      &&!subgroupNameLooksNonTarget(`${info.subject||item.subject} ${item.parentSubject}`)
      &&looksUkrainianName(`${info.subject||item.subject} ${item.parentSubject}\n${item.parentEvidence||''}`);
  };
  const needsApproval=item=>Boolean(state.sizes[item.id]?.approval||item.approval);
  const next=state.items.find(item=>fitsForJoin(item)&&!needsApproval(item))||state.items.find(item=>fitsForJoin(item)&&needsApproval(item));
  if(!next){writeStateFile(waSubgroupsFile,state);return;}
  if(discoveryJoinWaitMs()>0){writeStateFile(waSubgroupsFile,state);return;}
  const title=state.sizes[next.id]?.subject||next.subject;
  const request=needsApproval(next);
  setStatus('working',`Автопошук: ${request?'заявка в підгрупу':'вступ у підгрупу'} «${title}» (спільнота «${next.parentSubject}»)`);
  // Заявка рахується в ліміт вступів так само, як вступ (30 на годину).
  noteDiscoveryJoin('subgroup:'+next.id);
  const joined=request?await requestCommunitySubgroupViaCdp(next,{cdpBaseUrl:whatsappCdp}):await joinCommunitySubgroupViaCdp(next,{cdpBaseUrl:whatsappCdp});
  const value=joined.kind==='result'?joined.value||{}:{status:joined.reason||'failed'};
  if(/rate.?overlimit|\b429\b|too.?many|rate.?limit/i.test(JSON.stringify(value)))pauseDiscoveryJoins(DISCOVERY_JOIN_WINDOW_MS,'WhatsApp limited subgroup joins');
  let result=value.status;
  if(value.status==='joined')result=(value.unexpectedMode?'open_':'')+await finishJoinedSubgroup(task,next,title,value);
  state.done[next.id]=value.status==='requested'
    ?{at:Date.now(),result:'requested',size:Number(state.sizes[next.id]?.size)||0,parent:next.parent,parentSubject:next.parentSubject,subject:title}
    :{at:Date.now(),result,size:value.size||Number(state.sizes[next.id]?.size)||0,subject:title,parentSubject:next.parentSubject,...(value.code&&value.status!=='joined'?{code:value.code}:{})};
  writeStateFile(waSubgroupsFile,state);
  console.log(`WhatsApp subgroup «${title}» (${value.size??state.sizes[next.id]?.size} members): ${result}${value.code?'':value.codeError?' ('+value.codeError+')':''}${value.status==='unexpected_mode'?` (approval mode ${value.approvalMode})`:''}${value.status!=='joined'&&value.code?` (${value.code})`:''}.`);
}

// Після вступу (відкрита підгрупа, схвалена заявка чи сервер впустив без заявки): підходить і є посилання — у Work OS як
// запрошення, інакше вихід. Повертає підсумок для state.done.
async function finishJoinedSubgroup(task,item,title,value){
  const fits=Number(value.size)>=DISCOVERY_MIN_MEMBERS&&value.canWrite;
  if(fits&&value.code&&forwardSubgroupInvite(task.runId,{gid:value.gid||item.id,subject:value.subject||title,size:value.size,code:value.code,parentSubject:item.parentSubject}))return 'sent';
  // Власник 15.12: запрошення немає (звичайному учаснику WhatsApp його не дає) — група однаково йде в Work OS за номером, runner лишається в ній.
  const memberLink=fits&&!value.code?whatsappMemberGroupLink(value.gid||item.id):null;
  if(memberLink&&forwardSubgroupInvite(task.runId,{gid:value.gid||item.id,subject:value.subject||title,size:value.size,link:memberLink,
    parentSubject:item.parentSubject}))return 'sent_member_link';
  let result=!fits?(value.canWrite?'too_small':'cannot_write'):'no_invite_link';
  const left=await leaveWhatsappGroupViaRuntime(value.gid||item.id,{cdpBaseUrl:whatsappCdp}).catch(()=>({kind:'blocked'}));
  if(left.kind!=='result')result+='+leave_failed';
  return result;
}

// Заявки в підгрупи: раз на 30 хв — чи адмін уже схвалив. Схвалена → далі як відкрита (finishJoinedSubgroup).
// Заявка старша за 7 днів більше не перевіряється. Повертає true, якщо перевірка відбулась (крок витрачено).
async function checkWaSubgroupRequests(task,state){
  const now=Date.now();
  const requested=Object.entries(state.done).filter(([,entry])=>entry?.result==='requested');
  for(const [id,entry] of requested){
    if(now-Number(entry.at)>WA_SUBGROUP_REQUEST_TTL_MS)state.done[id]={...entry,result:'request_expired',checkedAt:now};
  }
  const pending=requested.filter(([id])=>state.done[id].result==='requested');
  if(!pending.length||now-(Number(state.requestsCheckedAt)||0)<WA_SUBGROUP_REQUEST_CHECK_MS)return false;
  state.requestsCheckedAt=now;
  const checked=await checkCommunitySubgroupRequestsViaCdp(pending.map(([id])=>({id})),{cdpBaseUrl:whatsappCdp});
  if(checked.kind!=='result'||!Array.isArray(checked.value)){console.warn(`WhatsApp subgroup requests: check failed (${checked.reason||'?'}).`);return true;}
  const counts={};
  for(const row of checked.value){
    const entry=state.done[row.id];
    if(!entry)continue;
    counts[row.status]=(counts[row.status]||0)+1;
    if(row.status!=='approved'){state.done[row.id]={...entry,lastCheck:row.status,checkedAt:now};continue;}
    const item={id:row.id,parent:entry.parent,parentSubject:entry.parentSubject||'',subject:entry.subject||''};
    const result=await finishJoinedSubgroup(task,item,entry.subject||row.subject||row.id,row);
    state.done[row.id]={...entry,result:'approved_'+result,size:row.size||entry.size||0,approvedAt:now};
    console.log(`WhatsApp subgroup request approved «${row.subject||entry.subject}» (${row.size} members): ${result}${row.code?'':row.codeError?' ('+row.codeError+')':''}.`);
  }
  console.log(`WhatsApp subgroup requests checked: ${JSON.stringify(counts)}.`);
  return true;
}

async function handleFacebookSourceTask(task){
  if(!facebookDue()||task.runId!==runControl.runId)return;
  const state=readFacebookState();
  const places=facebookPlaces(runPlan.seedData);
  if(!places.length)return;
  const place=places[(Number(state.cursor)||0)%places.length];
  let label='';
  let found;
  const next={...state,at:Date.now(),until:0,reason:''};
  if(state.pending.length){
    const item=state.pending[0];
    label=`група «${item.title}» · ${item.query}`;
    setStatus('working',`Автопошук: Facebook, ${label}`);
    found=await searchFacebookGroupForInvites({cdpBaseUrl:whatsappCdp,groupUrl:item.url,query:item.query});
    if(found.kind==='result'){next.pending=state.pending.slice(1);found.place=item.place;found.query=`Facebook-група «${item.title}»`;found.sourceUrl=item.url;}
  }else if((Number(state.phase)||0)<2){
    // Фаза 0 — дописи із запрошеннями WhatsApp, фаза 1 — Viber (окремого джерела Viber, крім Facebook, немає).
    const query=`${state.phase?'invite.viber.com':'chat.whatsapp.com'} ${place}`;
    label=`«${query}»`;
    setStatus('working',`Автопошук: Facebook ${label}`);
    found=await searchFacebookPostsForInvites({cdpBaseUrl:whatsappCdp,query});
    if(found.kind==='result'){next.phase=(Number(state.phase)||0)+1;found.place=place;found.query=`Facebook · ${query}`;}
  }else{
    const query=`Українці ${place}`;
    label=`групи «${query}»`;
    setStatus('working',`Автопошук: Facebook, ${label}`);
    const groups=await searchFacebookGroups({cdpBaseUrl:whatsappCdp,query});
    if(groups.kind!=='result')found=groups;
    else{
      const seen=Object.fromEntries(Object.entries(state.groupsSeen||{}).filter(([,at])=>Date.now()-Number(at)<FACEBOOK_GROUP_REVISIT_MS));
      const picked=groups.groups.filter(group=>group.public&&Number(group.members)>=FACEBOOK_GROUP_MIN_MEMBERS&&!seen[group.url]).slice(0,FACEBOOK_GROUPS_PER_PLACE);
      for(const group of picked)seen[group.url]=Date.now();
      next.groupsSeen=seen;
      next.pending=picked.flatMap(group=>FACEBOOK_IN_GROUP_QUERIES.map(query=>({url:group.url,title:group.title,query,place})));
      next.phase=0;next.cursor=(Number(state.cursor)||0)+1;
      console.log(`Facebook groups «${query}»: ${groups.groups.length} found, ${picked.length} to search inside.`);
      writeStateFile(facebookStateFile,next);
      return;
    }
  }
  if(found.kind!=='result'){
    const waitMs=FACEBOOK_BLOCK_MS[found.reason]||30*60_000;
    writeStateFile(facebookStateFile,{...state,at:Date.now(),until:Date.now()+waitMs,reason:found.reason});
    console.warn(`Facebook source: ${found.reason}${found.detail?' ('+found.detail+')':''}, next try at ${clockText(Date.now()+waitMs)}.`);
    return;
  }
  writeStateFile(facebookStateFile,next);
  console.log(`Facebook source ${label}: ${found.posts} post(s), ${found.invites.length} invite link(s).`);
  if(!found.invites.length||!lastSourceStep)return;
  const sources=found.invites.map(invite=>({
    sourceUrl:found.sourceUrl||('https://www.facebook.com/search/posts/?q='+encodeURIComponent(found.query)),
    sourceTitle:String(found.query).slice(0,180),
    query:String(found.query).slice(0,500),
    seedLabel:String(found.place).slice(0,180),
    // Місто з країною («Київ, Україна»): Work OS приймає запрошення лише з ознакою української спільноти, а для міст України це факт.
    context:[found.place,facebookCountryOf(found.place)].filter(Boolean).join(', ').slice(0,180),
    text:(invite.text+'\n'+invite.link).slice(0,45000),
  }));
  for(let start=0;start<sources.length;start+=10){
    sendLive(liveWs,{type:'source_result',process:'discovery_run',runId:task.runId,partial:true,
      batch:{nextCursor:lastSourceStep.cursor,searched:0,done:false,totalTasks:lastSourceStep.total},sources:sources.slice(start,start+10),scannedGroups:[]});
  }
  noteDiscoveryProgress(String(task.runId),(p)=>({sources:p.sources+sources.length,active:true}));
}

// Відкладений крок Telegram (див. handleRunSourceStep): час повтору — у файлі, сам повтор — таймер, що повертає крок у чергу.
const telegramHoldFile=join(dirname(statusFile),'telegram-discovery-hold.json');
let telegramRetryTimer=null;
function readTelegramHold(){
  try{const hold=JSON.parse(readFileSync(telegramHoldFile,'utf8'));return Number.isFinite(hold?.until)?hold:null;}catch{return null;}
}
function clearTelegramHold(){try{unlinkSync(telegramHoldFile);}catch{}}
// Денний бюджет посилань (telegram-web-cdp.mjs) живе у файлі: без цього кожен перезапуск runner (оновлення) давав ще 150.
const telegramResolveBudgetFile=join(dirname(statusFile),'telegram-resolve-budget.json');
try{restoreTelegramResolveBudget(JSON.parse(readFileSync(telegramResolveBudgetFile,'utf8')));}catch{}
function saveTelegramResolveBudget(){writeStateFile(telegramResolveBudgetFile,telegramResolveBudgetSnapshot());saveTelegramPeerDirectory();}
const telegramPeersFile=join(dirname(statusFile),'telegram-peers.json');
const JOINED_PEERS_PER_STEP=4;
const TELEGRAM_CHAT_LIST_MAX_AGE_MS=24*60*60_000;
try{restoreTelegramPeerDirectory(JSON.parse(readFileSync(telegramPeersFile,'utf8')));}catch{}
function saveTelegramPeerDirectory(){writeStateFile(telegramPeersFile,telegramPeerDirectorySnapshot());}
async function scanJoinedDuringHold(job,cursor,total){
  const scanned=readScannedGroups();
  if(!telegramChatListGroups().some(([peerId])=>!groupRecentlyScanned(scanned,'peer:'+peerId)))return false;
  setStatus('working','Telegram: перевіряємо приєднані групи (пошук Telegram обмежено)');
  sendLive(liveWs,{type:'source_progress',process:'discovery_run',runId:job.runId,activity:'Пошук Telegram обмежено — переглядаю приєднані групи'});
  const crawled=await crawlTelegramGroupStep({kind:'joined',groups:[],joinedLimit:10},{runId:job.runId},(source)=>{
    sendLive(liveWs,{type:'source_result',process:'discovery_run',runId:job.runId,partial:true,
      batch:{nextCursor:cursor,searched:0,done:false,totalTasks:total},sources:[source],scannedGroups:[]});
  });
  console.log(`Telegram joined groups during hold: ${crawled.peersScanned||0} read, ${crawled.streamedGroups||0} with links, ${crawled.deferred||0} not opened${crawled.blockedReason?', '+crawled.blockedReason:''}.`);
  // Жодної не відкрито — не крутимося кожні 20 с, а чекаємо звичайного повтору кроку.
  if(crawled.blockedReason||crawled.interrupted||!crawled.peersScanned)return false;
  if(telegramRetryTimer)clearTimeout(telegramRetryTimer);
  telegramRetryTimer=setTimeout(()=>{
    telegramRetryTimer=null;
    if(runControl.active&&runControl.runId===job.runId&&liveWs&&liveWs.readyState===WebSocket.OPEN)enqueueTask(liveWs,'discovery_run_source',job);
  },20_000);
  return true;
}

function deferTelegramStep(job,hold,fresh=false){
  const at=new Date(hold.until).toLocaleTimeString('uk-UA',{timeZone:'Europe/Kyiv',hour:'2-digit',minute:'2-digit'});
  if(fresh)console.warn(`Telegram source: ${hold.reason}, retry ${hold.attempt+1} of the same step at ${at} (Kyiv); the queue stays free meanwhile.`);
  const short=TELEGRAM_RETRY_LABELS[hold.reason]||'Telegram тимчасово не відповідає';
  sendLive(liveWs,{type:'source_progress',process:'discovery_run',runId:job.runId,activity:`${short} — продовжу сам о ${at}`});
  if(telegramRetryTimer)clearTimeout(telegramRetryTimer);
  telegramRetryTimer=setTimeout(()=>{
    telegramRetryTimer=null;
    if(runControl.active&&runControl.runId===job.runId&&liveWs&&liveWs.readyState===WebSocket.OPEN)enqueueTask(liveWs,'discovery_run_source',job);
  },Math.max(1_000,hold.until-Date.now()+1_000));
}

async function handleRunSourceStep(job){
  if(!runControl.active||runControl.runId!==job.runId)return;
  hydrateDiscoverySourceFeedback(job.feedback||{});
  const cursor=Number(job.cursor)||0;
  let plan;
  try{plan=resolveRunSourcePlan(job.runId);}
  catch(error){
    sendSourceResult(job,{nextCursor:cursor,searched:0,done:false,totalTasks:0,
      errors:[{query:'План пошуку Work OS',reason:error instanceof Error?error.message:String(error)}]});
    return;
  }
  if(cursor>=plan.length){sendSourceResult(job,{nextCursor:cursor,searched:0,done:true,totalTasks:plan.length});return;}
  lastSourceStep={runId:job.runId,cursor,total:plan.length};
  await harvestOwnWhatsappGroupInvites(job,cursor,plan.length);
  if(!runControl.active||runControl.runId!==job.runId)return;
  const step=plan[cursor];
  setStatus('working',step.kind==='search'?`Telegram: шукаємо групи «${step.query}»`:'Telegram: перевіряємо приєднані групи');
  const stepLabel=step.kind==='search'?`Шукаємо «${step.query}»`:'Перевіряємо вступлені групи';
  sendLive(liveWs,{type:'source_progress',process:'discovery_run',runId:job.runId,activity:stepLabel});
  // Group-by-group progress within this one step — visible before any of it reaches a WhatsApp check.
  const sendStepProgress=(scanned,total,invites)=>{
    if(!total)return;
    sendLive(liveWs,{type:'source_progress',process:'discovery_run',runId:job.runId,
      activity:`${stepLabel}: ${scanned}/${total} груп${invites?`, знайдено ${invites}`:''}`});
  };
  // Each group's invites go to the DO right away (partial: cursor unchanged, the step stays in flight).
  const streamed=new Set();
  // Збій Telegram, який минає сам (пошук не відповідає, обмеження акаунта, вкладка зависла), більше не ставить партію на
  // паузу до ручного «Продовжити»: runner сам повторює той самий крок (13.12 партія простояла так 18 годин).
  // Пауза лишається лише там, де потрібна людина (вхід у Telegram, немає вкладки), або коли повтори вичерпано.
  // 14.12: очікування повтору всередині задачі тримало чергу runner до 4 годин — автопост Telegram стояв, Viber і оновлення
  // runner чекали (17:18–17:40). Тепер крок відкладається таймером, задача відпускає чергу, а час повтору лежить у файлі
  // (перезапуск runner не скидає очікування і не б'є Telegram одразу знову).
  const hold=readTelegramHold();
  if(hold&&hold.until>Date.now()){
    // Поки пошук і посилання Telegram обмежені, приєднані групи (за номером) переглядаються далі — без пошуку й без зсуву кроку.
    if(await scanJoinedDuringHold(job,cursor,plan.length))return;
    deferTelegramStep(job,hold);return;
  }
  // Повтор після обмеження пошуку: серія порожніх пошуків почалась би з нуля, і кожен повтор спалював би ще 10 кроків плану
  // (15.12 08:46: повтор пройшов 10 міст впусту і став на «retry 1» знову). Перший же порожній пошук одразу перевіряє контрольним.
  if(hold&&hold.reason==='telegram_search_throttled'&&step.kind==='search')telegramEmptySearchStreak=TELEGRAM_EMPTY_SEARCH_LIMIT-1;
  if(step.kind==='search'&&telegramEmptySearchStreak===0)telegramEmptyStreakStartCursor=null;
  const crawled=await crawlTelegramGroupStep(step,{runId:job.runId},(source,username)=>{
    streamed.add(String(username).toLowerCase());
    sendLive(liveWs,{type:'source_result',process:'discovery_run',runId:job.runId,partial:true,
      batch:{nextCursor:cursor,searched:1,done:false,totalTasks:plan.length},sources:[source],scannedGroups:[username]});
  },sendStepProgress);
  saveTelegramResolveBudget();
  if(step.kind==='search'&&!crawled.blockedReason){
    if(telegramEmptySearchStreak===0)telegramEmptyStreakStartCursor=null;
    else if(telegramEmptyStreakStartCursor===null)telegramEmptyStreakStartCursor=cursor;
  }
  if(crawled.blockedReason){
    const attempt=hold&&hold.reason===crawled.blockedReason&&hold.cursor===cursor?hold.attempt+1:0;
    const waitMs=telegramBlockRetryMs(crawled.blockedReason,attempt);
    if(waitMs!==null){
      const next={until:Date.now()+waitMs,reason:crawled.blockedReason,attempt,cursor};
      if(crawled.blockedReason==='telegram_search_throttled'){
        const start=Math.min(...[hold?.rewindTo,telegramEmptyStreakStartCursor,cursor].filter(Number.isFinite));
        if(start<cursor)next.rewindTo=start;
      }else if(Number.isFinite(hold?.rewindTo))next.rewindTo=hold.rewindTo;
      writeStateFile(telegramHoldFile,next);
      // Групи, переглянуті до збою без запрошень, позначаються одразу — інакше повтор кроку відкривав би їх знову.
      const quiet=crawled.scannedGroups.filter(username=>!streamed.has(String(username).toLowerCase()));
      if(quiet.length)sendLive(liveWs,{type:'source_result',process:'discovery_run',runId:job.runId,partial:true,
        batch:{nextCursor:cursor,searched:quiet.length,done:false,totalTasks:plan.length},sources:[],scannedGroups:quiet});
      deferTelegramStep(job,next,true);
      return;
    }
    clearTelegramHold();
  }else if(hold)clearTelegramHold();
  const unstreamedGroups=crawled.scannedGroups.filter(username=>!streamed.has(String(username).toLowerCase()));
  if(crawled.blockedReason){
    // Stop instead of hammering Telegram; the cursor stays on this step, so «Продовжити» resumes it.
    console.warn(`Telegram source stopped: ${crawled.blockedReason}`);
    setStatus('attention',TELEGRAM_BLOCK_LABELS[crawled.blockedReason]||`Telegram: ${crawled.blockedReason}`);
    if(unstreamedGroups.length||crawled.sources.length){
      sendSourceResult(job,{nextCursor:cursor,searched:unstreamedGroups.length,done:false,totalTasks:plan.length},crawled.sources,unstreamedGroups);
    }
    sendLive(liveWs,{type:'pause',process:'discovery_run',runId:job.runId,reason:crawled.blockedReason,query:crawled.query});
    return;
  }
  // Paused mid-step: what was found is already in the DO (streamed); the step resumes from its start.
  if(crawled.interrupted)return;
  // Пошук знову працює: партія повертається на крок, з якого почались порожні пошуки (вже переглянуті групи не відкриваються вдруге).
  const rewindTo=hold&&Number.isFinite(hold.rewindTo)&&hold.rewindTo<cursor?hold.rewindTo:null;
  if(rewindTo!==null){console.log(`Telegram search works again — run cursor goes back from ${cursor} to ${rewindTo}.`);telegramEmptyStreakStartCursor=null;}
  const batch={
    nextCursor:rewindTo??cursor+1,
    searched:unstreamedGroups.length,
    done:cursor+1>=plan.length,
    totalTasks:plan.length,
    errors:[],
    warnings:crawled.warnings,
  };
  for(const warning of batch.warnings.slice(0,4))console.warn('Discovery source warning: '+String(warning?.query||'source')+' · '+String(warning?.reason||'unavailable'));
  sendSourceResult(job,batch,crawled.sources,unstreamedGroups);
  // Проміжні результати інших джерел (підгрупи, Facebook, спільноти) шлють lastSourceStep.cursor як nextCursor — DO ставить
  // його курсором Telegram; після завершеного кроку це вже наступний крок, а не початок щойно пройденого.
  if(lastSourceStep&&lastSourceStep.runId===job.runId)lastSourceStep.cursor=rewindTo!==null?batch.nextCursor:Math.max(Number(lastSourceStep.cursor)||0,batch.nextCursor);
  noteDiscoveryProgress(String(job.runId),(p)=>({step:batch.nextCursor,total:plan.length,groups:p.groups+crawled.scannedGroups.length,
    sources:p.sources+crawled.sources.length+streamed.size,active:true}));
  console.log('Telegram source step: cursor '+batch.nextCursor+'/'+plan.length+', tabs '+(crawled.tabs||1)+', groups '+crawled.scannedGroups.length+', sources '+(crawled.sources.length+streamed.size)+', sourceMs '+(crawled.durationMs||0));
}

// --- Live channel (commit 3e): one WebSocket to the owner Durable Object replaces the three HTTP
// executor endpoints above. The DO pushes at most one task per process (waiting_check/autopost/
// discovery) the instant this runner is ready for it; the runner answers with 'result' (applies and
// advances), 'release' (a technical problem unrelated to this one item — the DO will not redispatch
// until an explicit 'ready') or implicitly does nothing but 'release' for anything it cannot act on.
// A lost connection is itself the DO's signal that whatever was in flight needs to be retried; there
// is nothing here to reconcile on reconnect beyond reopening the socket.

let liveWs=null;
let wsReconnectDelayMs=WS_RECONNECT_MIN_MS;

function sendLive(ws,message){
  if(ws&&ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify(message));
}
// Кожне повідомлення в live-канал будить Durable Object (а запит до нього йде в ліміт безкоштовного плану, 100 тис. на добу), тож статуси
// шлемо лише при зміні й раз на 15 хв як підтвердження. Після (пере)підключення пам'ять скидається: новий DO отримає стан одразу.
const STATUS_CONFIRM_MS=15*60_000;
const lastStatusSent=new Map();
function sendLiveStatus(ws,message){
  if(!ws||ws.readyState!==WebSocket.OPEN)return;
  const key=`${message.process}:${message.platform||''}`;
  const {at:_at,...rest}=message;
  const signature=JSON.stringify(rest);
  const previous=lastStatusSent.get(key);
  if(previous&&previous.signature===signature&&Date.now()-previous.at<STATUS_CONFIRM_MS)return;
  ws.send(JSON.stringify(message));
  lastStatusSent.set(key,{signature,at:Date.now()});
}
// Кроки однієї задачі, що йдуть частіше за раз на 2 с, зливаються в останній: сайт показує лише поточний крок, а кожен крок — повідомлення.
const STEP_MERGE_MS=2000;
const stepStates=new Map();
function sendStepMerged(jobId,message){
  let state=stepStates.get(jobId);
  if(!state){state={sentAt:0,signature:'',timer:null,pending:null};stepStates.set(jobId,state);}
  const {at:_at,...rest}=message;
  const signature=JSON.stringify(rest);
  const elapsed=Date.now()-state.sentAt;
  if(elapsed>=STEP_MERGE_MS){
    if(state.timer){clearTimeout(state.timer);state.timer=null;}
    state.pending=null;
    if(signature!==state.signature){sendLive(liveWs,message);state.signature=signature;state.sentAt=Date.now();}
    return;
  }
  state.pending={message,signature};
  if(state.timer)return;
  state.timer=setTimeout(()=>{
    state.timer=null;
    const next=state.pending;state.pending=null;
    if(!next||next.signature===state.signature)return;
    sendLive(liveWs,{...next.message,at:Date.now()});state.signature=next.signature;state.sentAt=Date.now();
  },STEP_MERGE_MS-elapsed);
}
function dropStepState(jobId){
  const state=stepStates.get(jobId);
  if(state?.timer)clearTimeout(state.timer);
  stepStates.delete(jobId);
}

// Результат автопосту не можна губити: публікація вже могла відбутись. Тому він іде через актуальне з'єднання (те, що було
// під час отримання задачі, могло обірватись), а коли зв'язку немає, чекає на перепідключення. Останні результати
// пам'ятаємо, щоб задачу, яку DO видав удруге, не виконувати знову, а лише повторити її результат.
const AUTOPOST_RESULT_KEEP_MS=30*60_000;
const pendingLive=[];
const autopostResults=new Map();
// Підпис виконання задачі: режим, момент відправки для перевірки й номер спроби. Та сама задача, повернена в чергу (повтор, перевірка після
// відправки без підтвердження, повторна відправка), має інший підпис і виконується заново; лише точний повтор тієї самої видачі (DO повторив
// її після обриву зв'язку) отримує збережений результат. Без цього повтор «verify» віддавав кешований збій, не виконуючись.
const autopostTaskSig=new Map();
const autopostUncounted=new Set();
const taskSignature=(task)=>`${task?.mode||''}|${task?.verify?.sinceEpoch||''}|${task?.attempt??''}`;
const autopostActive=new Set();
function sendReliable(message){
  if(liveWs&&liveWs.readyState===WebSocket.OPEN){liveWs.send(JSON.stringify(message));return;}
  pendingLive.push(message);
  console.warn(`Work OS live channel недоступний: результат ${message.jobId||''} чекає на перепідключення.`);
}
// --- Здоров'я автопосту (3.18.0). Пробна відправка перед першою партією платформи за день, після перезапуску й зміни відбитка середовища;
// запобіжник серії: однаковий збій на двох різних чатах поспіль = збій середовища, платформа на паузу, задачі в чергу без спроб.
const FINGERPRINT_TTL_MS=2*60_000;
// Чат Viber, у якому сьогодні вже була підтверджена відправка: лише на ньому пробна відправка перевіряє відкриття запрошення (`openOnly`).
// Чат, що вже провалився сьогодні, середовище не міряє (19.11: один мертвий чат тримав платформу на паузі з 17:11 до 17:48). Немає такого чату —
// `openOnly` пропускається, досить пробної відправки в My Notes.
const kyivDayOf=(at)=>new Date(at).toLocaleDateString('en-CA',{timeZone:'Europe/Kyiv'});
let viberOpenedToday=null;
function rememberViberOpened(job){
  const link=String(job?.target?.expectedLink||'');
  if(!/^https:\/\/invite\.viber\.com\//i.test(link))return;
  viberOpenedToday={day:kyivDayOf(Date.now()),link,name:String(job.target?.expectedName||'')};
}
const viberOpenedChat=()=>viberOpenedToday&&viberOpenedToday.day===kyivDayOf(Date.now())?viberOpenedToday:null;

const fingerprintCache=new Map();
async function currentFingerprint(platform){
  const cached=fingerprintCache.get(platform);
  if(cached&&Date.now()-cached.at<FINGERPRINT_TTL_MS)return cached.value;
  const value=await collectFingerprint(platform,{cdp:whatsappCdp||''}).catch(()=>null);
  if(value)fingerprintCache.set(platform,{value,at:Date.now()});
  return value||cached?.value||null;
}

function publishHealth(platform){
  const state=health.publicState(platform);
  sendLiveStatus(liveWs,{type:'progress',process:'autopost_health',platform,status:state.status,line:state.line,checkedAt:state.checkedAt,until:state.until,at:Date.now()});
  setStatus(lastStatus.state,lastStatus.detail);
}

/** Платформа на паузі через середовище: картка показує причину, трей теж; DO не видає задач до `until`. */
function reportEnvironmentPause(platform,text,until){
  if(platform==='viber')reportViberStatus(liveWs,'blocked','environment_check',text);
  else reportAutopostStatus(platform,'blocked','environment_check',text,until);
  setStatus('working',`${PLATFORM_NAMES[platform]} автопост на паузі: ${text}`);
}

function pauseForHealth(ws,job,platform,text,until){
  reportEnvironmentPause(platform,text,until);
  releaseTask(ws,'autopost',job,until,'',until);
}

/** true — задачу можна виконувати; false — її вже повернуто в чергу (платформа на паузі) або скасовано. */
async function healthGate(ws,job,platform){
  try{return await healthGateNow(ws,job,platform);}
  catch(error){
    // Збій самої перевірки не блокує партію й не лишає рядок «Перевіряю…» назавжди.
    console.warn(`Перевірка середовища ${platform} перервалась: ${error instanceof Error?error.message:String(error)}`);
    health.clearChecking(platform);publishHealth(platform);
    return true;
  }
}

async function healthGateNow(ws,job,platform){
  if(!platform||job.mode==='verify'||job.mode==='scan'||process.env.WORK_OS_SKIP_CANARY==='1')return true;
  const current=health.publicState(platform);
  if(current.status==='paused'&&current.until>Date.now()&&!health.isForced(platform)){pauseForHealth(ws,job,platform,current.text,current.until);return false;}
  const fingerprint=await currentFingerprint(platform);
  const need=health.needCheck(platform,fingerprint);
  if(!need.need)return true;
  health.markChecking(platform,need.why,health.changeText(platform,fingerprint));
  publishHealth(platform);
  // «Зараз» у картці, трей і «Автопост сьогодні» пишуть, що відбувається, а не «чекаю»: пробна відправка триває до ≈30 с.
  const title=canaryTitle(platform);
  const startedAt=Date.now();
  const canaryStep=(step,text)=>{
    sendStepMerged(job.jobId,{type:'progress',process:'autopost_step',platform,jobId:job.jobId,name:title,step,text,startedAt,at:Date.now(),done:0,total:0,verify:false});
    setStatus('working',`${title} (${text})`);
  };
  canaryStep('canary',canaryText(platform));
  const canary=await runCanary(platform,{
    inviteLink:platform==='viber'?(viberOpenedChat()?.link||''):'',inviteName:platform==='viber'?(viberOpenedChat()?.name||''):'',
    cdp:whatsappCdp||'',shouldAbort:()=>cancelledAutopostJobs.has(job.jobId),
    onStep:(_step,text)=>{if(!String(text).startsWith('пробна'))canaryStep('canary',`${canaryText(platform).split(' · ')[0]} · ${text}`);},
  });
  dropStepState(job.jobId);
  fingerprintCache.delete(platform);
  if(canary.code==='cancelled'){health.clearChecking(platform);publishHealth(platform);abandonCancelledAutopost(ws,job);return false;}
  if(canary.ok){
    canaryFails.delete(platform);
    health.markOk(platform,fingerprint);
    publishHealth(platform);
    if(platform==='viber')reportViberStatus(ws,'ready');else reportAutopostStatus(platform,'ready');
    console.log(`Пробна відправка ${PLATFORM_NAMES[platform]} пройшла за ${Math.round(canary.ms/1000)} с.`);
    return true;
  }
  // Повторна проба: 2 хв після першого збою, 5 хв після другого поспіль, далі 10 хв (власник 2026-12-10: «10 хв чекати — довго»).
  const fails=(canaryFails.get(platform)||0)+1;
  canaryFails.set(platform,fails);
  const until=Date.now()+(fails===1?2*60_000:fails===2?5*60_000:RECHECK_MS);
  const text=`${helpFor(canary.code,canary.detail)}. Партія не стартувала, чати не постраждали. Наступна перевірка о ${clockText(until)}`;
  console.warn(`Пробна відправка ${PLATFORM_NAMES[platform]} не пройшла: ${canary.code}${canary.detail?` (${canary.detail})`:''}`);
  health.markPaused(platform,{reason:canary.code,text,until});
  publishHealth(platform);
  pauseForHealth(ws,job,platform,text,until);
  return false;
}

/** Скільки пробних відправок платформи поспіль не пройшли (для паузи до наступної проби). */
const canaryFails=new Map();

/** Результат реальної задачі для запобіжника. true — серія збоїв: задачу повернено в чергу, результат не віддається. */
function guardSeries(message){
  if(message.type!=='result'||message.process!=='autopost')return false;
  const jobId=String(message.jobId||'');
  const info=jobInfo.get(jobId);
  if(!info||autopostUncounted.has(jobId))return false;
  const ok=message.status==='sent';
  const code=String(message.errorCode||'');
  if(ok&&info.platform==='viber')rememberViberOpened(info.job);
  if(!ok&&info.platform!=='viber'&&suspectKind(info.platform,code)&&whatsappCdp)void snapshotBrowserTab(whatsappCdp,info.platform==='telegram'?'web.telegram.org':'web.whatsapp.com',info.platform,code,String(info.chat||''));
  const verdict=health.noteResult(info.platform,{ok,code,chat:info.chat});
  // Запрошення лишило Viber на списку чатів, але серії немає (попередній чат відкрився або це перший збій): це властивість чату,
  // а не середовища. Два різні чати поспіль уже дають запобіжник нижче.
  if(!verdict.trip&&info.platform==='viber'&&code==='viber_invite_not_opened'){message.errorCode='viber_invite_dead';return false;}
  if(!verdict.trip)return false;
  const until=Date.now()+RECHECK_MS;
  const text=`Однаковий збій (${code}) на двох чатах поспіль: схоже на збій середовища, а не чатів. ${helpFor(code)}. Чати не постраждали. Наступна перевірка о ${clockText(until)}`;
  console.warn(`Запобіжник серії: ${PLATFORM_NAMES[info.platform]} ${code} на двох чатах поспіль, платформа на паузі.`);
  health.markPaused(info.platform,{reason:code,text,until});
  publishHealth(info.platform);
  reportEnvironmentPause(info.platform,text,until);
  if(verdict.release){releaseTask(liveWs,'autopost',info.job,until,'',until);return true;}
  return false;
}

function sendAutopostResult(message){
  if(guardSeries(message)){dropStepState(message.jobId);return;}
  dropStepState(message.jobId);
  // Значок у треї: відправлено — +1 одразу, решту уточнить наступна видача чи підсумок партії.
  dayState.onResult(message.jobId,message.status,{counts:!autopostUncounted.has(String(message.jobId))});
  autopostUncounted.delete(String(message.jobId));
  setStatus(lastStatus.state,lastStatus.detail);
  for(const [jobId,item] of autopostResults)if(Date.now()-item.at>AUTOPOST_RESULT_KEEP_MS)autopostResults.delete(jobId);
  autopostResults.set(message.jobId,{message,at:Date.now(),sig:autopostTaskSig.get(message.jobId)||''});
  sendReliable(message);
}

// The per-process backoff before asking the DO for the next task after a release: at least as long as
// any global WhatsApp-runtime cooldown just set, and at least as long as a given candidate's own local
// cooldown (Discovery only) — otherwise the DO would immediately redispatch the same blocked item.
function scheduleReady(taskProcess,candidateUntilMs=0){
  const delay=Math.max(0,whatsappRuntimeBlockedUntil-Date.now(),candidateUntilMs-Date.now());
  setTimeout(()=>sendLive(liveWs,{type:'ready',process:taskProcess}),delay);
}

// errorCode (лише autopost): тимчасова помилка самої задачі, сервер рахує спробу. Без коду це проблема середовища, не задачі.
// pauseUntilMs (лише autopost): черга автопосту стоїть до цього моменту, DO не видає задач і не будить себе раніше (без цього він
// щоразу брав би задачу, а runner повертав її, кожні кілька хвилин, і кожне коло було читанням D1).
function releaseTask(ws,taskProcess,task,candidateUntilMs=0,errorCode='',pauseUntilMs=0){
  if(taskProcess==='waiting_check')sendLive(ws,{type:'release',process:taskProcess,batchId:task.batchId,chatId:task.chatId});
  else if(taskProcess==='autopost')sendLive(liveWs,{type:'release',process:taskProcess,jobId:task.jobId,platform:task.kind==='viber_android'?'viber':task.kind==='telegram_autopost'?'telegram':'whatsapp',...(errorCode?{errorCode}:{}),...(pauseUntilMs>Date.now()?{until:pauseUntilMs}:{})});
  else if(taskProcess==='discovery')sendLive(ws,{type:'release',process:taskProcess,candidateId:task.candidateId});
  scheduleReady(taskProcess,candidateUntilMs);
}

// The Waiting check in progress, so the operator's Stop (a 'cancel' pushed by the owner DO) can abort
// it before anything is pressed in WhatsApp instead of letting it run to the end.
let currentWaitingCheck=null;
function cancelWaitingCheck(batchId){
  for(let index=incomingTaskQueue.length-1;index>=0;index-=1){
    const queued=incomingTaskQueue[index];
    if(queued.taskProcess==='waiting_check'&&queued.task?.batchId===batchId)incomingTaskQueue.splice(index,1);
  }
  if(currentWaitingCheck&&currentWaitingCheck.batchId===batchId){
    console.log(`WhatsApp waiting check cancelled by the operator: ${currentWaitingCheck.name}`);
    currentWaitingCheck.controller.abort();
  }
}

async function handleWaitingCheckTask(ws,task){
  if(!whatsappCdp||Date.now()<whatsappRuntimeBlockedUntil){releaseTask(ws,'waiting_check',task);return;}
  console.log(`WhatsApp waiting check: ${task.name}`);
  setStatus('working',`Перевірка «Очікування»: ${task.name}`);
  const controller=new AbortController();
  currentWaitingCheck={batchId:task.batchId,name:task.name,controller};
  let outcome;
  try{outcome=await checkWhatsappWaitingInviteViaCdp(task,{cdpBaseUrl:whatsappCdp,signal:controller.signal});}
  catch(error){
    console.warn(`WhatsApp waiting check CDP unavailable: ${error instanceof Error?error.message:String(error)}`);
    outcome={kind:'blocked',reason:'cdp_unavailable'};
  }finally{
    if(currentWaitingCheck?.controller===controller)currentWaitingCheck=null;
  }
  // Stopped by the operator: the DO already fenced this batch, so there is nothing to report or release,
  // and it is not a WhatsApp runtime problem (no cooldown).
  if(controller.signal.aborted)return;
  if(outcome.kind==='blocked'){
    if(outcome.reason==='whatsapp_messages_loading'){
      whatsappRuntimeBlockedUntil=Math.max(whatsappRuntimeBlockedUntil,Date.now()+WHATSAPP_LOADING_COOLDOWN_MS);
      console.warn('WhatsApp Web is still loading; waiting check will retry the same chat shortly.');
    }else{
      markWhatsappRuntimeBlocked(outcome.reason);
    }
    releaseTask(ws,'waiting_check',task);
    return;
  }
  clearWhatsappRuntimeBlock();
  sendLive(ws,{type:'result',process:'waiting_check',batchId:task.batchId,chatId:task.chatId,
    status:outcome.status,reason:outcome.reason,observedName:outcome.observedName});
  console.log(`WhatsApp waiting check result: ${outcome.status}${outcome.reason?` (${outcome.reason})`:''}`);
  if(outcome.diagnostic)console.log('WhatsApp waiting check diagnostic: '+JSON.stringify(outcome.diagnostic));
}

// --- Viber-автопост через Viber Desktop на Windows (на Linux Viber не публікується з 3.24.77). Runner перевіряє, що Viber
// готовий, і віддає завдання адаптеру `viber-android.mjs` (диспетчер до `platform/viber-desktop.mjs`); Viber він не запускає
// й не перезапускає. Помилка середовища повертає завдання в чергу (воно нічого не
// надсилало), помилка самого завдання стає «пропущено» без повтору, а будь-який збій після натискання «Send» ніколи
// не повторюється: дубль у чужій групі гірший за пропуск.
let lastViberFinishedAt=0;

function clockText(ms){return new Date(ms).toLocaleTimeString('uk-UA',{hour:'2-digit',minute:'2-digit'});}
// Стан автопосту платформи (WhatsApp, Telegram) для картки: сайт показує причину паузи й час наступної спроби. Лише повідомлення в
// live-канал, без D1.
function reportAutopostStatus(platform,state,reason,text,untilMs=0,extra={}){
  sendLiveStatus(liveWs,{type:'progress',process:'autopost_status',platform,state,reason:reason||null,text:text||(state==='ready'?'':'Автопост на паузі'),until:untilMs>Date.now()?untilMs:null,at:Date.now(),...extra});
}

function reportViberStatus(ws,state,reason,detail){
  // Стан шлеться лише при зміні й раз на 15 хв (див. sendLiveStatus): DO запам'ятовує його для сторінки, відкритої пізніше.
  sendLiveStatus(ws,{type:'progress',process:'viber_status',state,reason:reason||null,text:state==='busy'?`Зайнятий: ${detail||'надсилаю'}`:reason?(VIBER_ENV_REASON_TEXT[reason]||String(detail||'').split(' | пройшло')[0]||reason):'Viber готовий',at:Date.now()});
}

async function checkViberStatus(force=false){
  if(!force&&runnerIdle())return;
  if(!liveWs||liveWs.readyState!==WebSocket.OPEN)return;
  // Поки Viber виконує задачу, перевірку не запускаємо: картка показує «зайнятий», а не хибне «Viber не відповів».
  const busy=viberActiveTask();
  if(busy){reportViberStatus(liveWs,'busy',null,`надсилаю в «${busy.name}»: ${busy.step}`);return;}
  if(processingViberTask)return;
  const result=await runViberAndroid('status');
  reportViberStatus(liveWs,result.status==='ready'?'ready':result.status==='busy'?'busy':'blocked',result.reason,result.detail);
}

// Задачу скасовано, поки вона чекала в runner: нічого не надсилаємо, DO просто йде до наступної (скасовані D1 не віддає).
function abandonCancelledAutopost(ws,job){
  cancelledAutopostJobs.delete(job.jobId);
  console.log(`Autopost job for ${job.target?.expectedName||'chat'} was cancelled before it started.`);
  sendAutopostResult({type:'result',process:'autopost',jobId:job.jobId,status:'failed',
    observedTarget:job.target?.expectedName,targetVerified:false,sendConfirmed:false,errorCode:'cancelled'});
}

// Крок поточної задачі автопосту: подія live-каналу (картка партії на сайті показує «Зараз») і рядок у треї.
function createStepReporter(job,platformLabel){
  const startedAt=Date.now();
  const progress=job.progress&&Number(job.progress.total)>0?`${Math.min(Number(job.progress.done)+1,Number(job.progress.total))}/${Number(job.progress.total)} · `:'';
  const name=job.target?.expectedName||'чат';
  const platformId=platformLabel==='Viber'?'viber':platformLabel==='Telegram'?'telegram':'whatsapp';
  return (step,text)=>{
    if(job.mode!=='scan'){dayState.setCurrent(platformId);}
    sendStepMerged(job.jobId,{type:'progress',process:'autopost_step',platform:platformLabel==='Viber'?'viber':platformLabel==='Telegram'?'telegram':'whatsapp',jobId:job.jobId,name,step,text,startedAt,at:Date.now(),
      done:Number(job.progress?.done)||0,total:Number(job.progress?.total)||0,verify:job.mode==='verify'});
    setStatus('working',`${platformLabel}: ${progress}${name} · ${text}`);
  };
}

async function handleViberAutopostTask(ws,job){
  const progress=job.progress&&Number(job.progress.total)>0
    ? `${Math.min(Number(job.progress.done)+1,Number(job.progress.total))}/${Number(job.progress.total)} · `
    : '';
  const onStep=createStepReporter(job,'Viber');
  const wait=lastViberFinishedAt+VIBER_PACE_MIN_MS+Math.random()*(VIBER_PACE_MAX_MS-VIBER_PACE_MIN_MS)-Date.now();
  // Пауза між чатами (8–16 с) теж крок: чат уже в роботі, і «Зараз» у картці пише це, а не «runner ще не повідомив крок» (знайдено живою перевіркою 16.11: ≈ 36 % часу партії).
  if(lastViberFinishedAt>0&&wait>0){onStep('pace',`пауза між чатами · ~${Math.ceil(wait/1000)} с`);await sleep(wait);}
  if(cancelledAutopostJobs.has(job.jobId)){abandonCancelledAutopost(ws,job);return;}
  setStatus('working',`Viber: ${progress}${job.target?.expectedName||'чат'}`);
  const overrides=process.env.WORK_OS_VIBER_TEST_TARGET==='my_notes'?{testTarget:'my_notes'}:{};
  onStep('start',job.mode==='verify'?'починаю перевірку':'починаю');
  viberCurrentJobId=job.jobId;
  let result;
  try{result=await runViberAndroid(job.mode==='verify'?'verify':'post',{...viberPayloadFromTask(job,overrides),sinceEpoch:job.verify?.sinceEpoch},{shouldAbort:()=>cancelledAutopostJobs.has(job.jobId),onStep});}
  finally{viberCurrentJobId='';}
  cancelledAutopostJobs.delete(job.jobId);
  lastViberFinishedAt=Date.now();
  const reason=String(result.reason||'');
  if(result.status==='sent'){
    viberStalls=0;
    reportViberStatus(ws,'ready');
    sendAutopostResult({type:'result',process:'autopost',jobId:job.jobId,status:'sent',
      observedTarget:result.observedTarget||job.target?.expectedName,targetVerified:true,sendConfirmed:true});
    console.log(`Confirmed Viber autopost accepted by Work OS for ${job.target?.expectedName}${result.timings?` (${result.timings})`:''}.`);
    return;
  }
  console.warn(`Viber autopost ${result.status}: ${reason}${result.detail?` (${result.detail})`:''}`);
  // Сторож кроку (до «Send» чат не зачеплено): задача йде на повтор пізніше, а наступний чат береться одразу. Три такі збої підряд —
  // це вже Viber, а не чат: одна пауза черги з поясненням.
  if(reason==='viber_step_timeout'||reason==='viber_task_timeout'){
    viberStalls+=1;
    if(viberStalls>=VIBER_STALL_AFTER){
      viberStalls=0;
      reportViberStatus(ws,'blocked','viber_not_responding',result.detail);
      setStatus('working',`Viber автопост на паузі: ${VIBER_ENV_REASON_TEXT.viber_not_responding}`);
      releaseTask(ws,'autopost',job,Date.now()+VIBER_ENV_LONG_COOLDOWN_MS,'',Date.now()+VIBER_ENV_LONG_COOLDOWN_MS);
      return;
    }
  }else if(result.status!=='blocked')viberStalls=0;
  if(result.severity==='env'){
    // Нічого не надсилалось: завдання лишається в черзі, runner чекає й пробує знову, оператор бачить причину на сайті.
    const cooldown=VIBER_LONG_COOLDOWN_REASONS.has(reason)?VIBER_ENV_LONG_COOLDOWN_MS:VIBER_ENV_COOLDOWN_MS;
    reportViberStatus(ws,'blocked',reason,result.detail);
    setStatus('working',`Viber автопост на паузі: ${VIBER_ENV_REASON_TEXT[reason]||reason}`);
    releaseTask(ws,'autopost',job,Date.now()+cooldown,'',Date.now()+cooldown);
    return;
  }
  // Запрошення лишило Viber на списку чатів. Якщо це вже другий такий чат поспіль, запобіжник серії поставив би платформу на паузу, але пауза
  // потрібна лише коли справне й середовище: пробна відправка в My Notes проходить — обидва чати мертві (`viber_invite_dead`), паузи немає.
  if(reason==='viber_invite_not_opened'&&health.seriesPending('viber',reason,job.target?.chatId||job.target?.expectedName||job.jobId)){
    onStep('canary','перевіряю, чи справне середовище: пробна відправка в My Notes · ~30 с');
    let env=null;
    try{env=await runCanary('viber',{inviteLink:'',inviteName:'',shouldAbort:()=>cancelledAutopostJobs.has(job.jobId),onStep:()=>{}});}
    catch(error){console.warn(`Перевірка середовища Viber перервалась: ${error instanceof Error?error.message:String(error)}`);}
    if(env?.ok){
      console.log('Viber: пробна відправка в My Notes пройшла, тож запрошення не відкрилось через сам чат (viber_invite_dead), паузи немає.');
      reportViberStatus(ws,'ready');
      sendAutopostResult({type:'result',process:'autopost',jobId:job.jobId,status:'failed',
        observedTarget:job.target?.expectedName,targetVerified:false,sendConfirmed:false,errorCode:'viber_invite_dead'});
      return;
    }
  }
  reportViberStatus(ws,'ready');
  // «Не той чат»: Viber показав чат з іншою назвою; її (до « | screen:») зберігаємо, щоб власник міг оновити назву в Work OS.
  // Назву чату з Viber віддає адаптер (`observedTarget`: заголовок розмови чи сторінки вступу); для старих відповідей без неї — заголовок із detail.
  const observedTitle=reason==='target_unconfirmed'&&!result.noRename?(String(result.observedTarget||'').trim()||(!String(result.detail||'').startsWith('join page:')?String(result.detail||'').split(' | screen:')[0].trim():'')):'';
  sendAutopostResult({type:'result',process:'autopost',jobId:job.jobId,status:'failed',
    observedTarget:observedTitle||job.target?.expectedName,targetVerified:result.severity==='after',sendConfirmed:false,errorCode:reason||'adapter_failed',...(result.sentAt?{sentAt:result.sentAt}:{})});
}

// --- Telegram-автопост через Telegram Web (та сама вкладка браузера, що й автопошук). Інтервал між публікаціями, паузи й гілки
// веде Durable Object; runner відповідає за те, що відбувається в браузері. Збій до «Надіслати» повертає задачу в чергу, помилка
// самого чату стає рішенням політики за кодом, а після натискання «Надіслати» нічого не повторюється.
const TELEGRAM_ENV_REASONS=new Set(['cdp_not_configured','cdp_unavailable','cdp_websocket_not_local','telegram_not_authenticated','telegram_account_unbound','telegram_account_mismatch','telegram_identity_unknown']);
const TELEGRAM_ADAPTER_RETRY_REASONS=new Set(['telegram_page_not_ready','telegram_chat_not_opened','telegram_composer_not_found','telegram_text_mismatch','telegram_thread_not_opened','telegram_attachment_not_opened','telegram_send_not_clicked']);
// Три різні чати підряд: Telegram Web інколи не відкриває окремий чат із першого разу, це ще не системний збій.
const TELEGRAM_SYSTEMIC_AFTER=3;
const TELEGRAM_SYSTEMIC_PAUSE_MS=10*60_000;
const TELEGRAM_ENV_PAUSE_MS=3*60_000;
const TELEGRAM_REASON_TEXT={
  cdp_not_configured:'Браузер runner не підключений.',
  cdp_unavailable:'Браузер runner не відповідає на порту 127.0.0.1:9222. Запусти його з відкритим портом налагодження.',
  focus_emulation_unavailable:'Браузер не дозволив режим без фокусу, а піднімати вікно автопост не буде. Онови або перезапусти Opera.',
  telegram_not_authenticated:'Telegram Web не залогінений. Увійди в акаунт у вкладці браузера runner.',
  telegram_account_unbound:'Акаунт Telegram ще не прив’язано до браузера. Натисни «Прив’язати цей акаунт» у картці автопосту.',
  telegram_account_mismatch:'У браузері відкрито інший акаунт Telegram, не той, що вибрано у Work OS.',
  telegram_identity_unknown:'Не вдалося визначити, який акаунт відкрито в Telegram Web.',
  telegram_page_not_ready:'Telegram Web не відкривається: сторінка порожня, самовідновлення не допомогло. Автопост на паузі.',
  telegram_chat_not_opened:'Telegram Web не відкрив чат. Автопост на паузі.',
  telegram_composer_not_found:'Telegram Web не показав поле повідомлення. Автопост на паузі.',
  telegram_text_mismatch:'Текст у полі повідомлення Telegram не збігся з оголошенням. Автопост на паузі.',
  telegram_thread_not_opened:'Telegram Web не відкрив гілку чату. Автопост на паузі.',
  telegram_attachment_not_opened:'Telegram Web не відкрив вікно вкладення з фото. Автопост на паузі.',
  telegram_send_not_clicked:'Telegram Web не прийняв відправку фото (вікно лишилось відкритим). Автопост на паузі.',
  telegram_flood_wait:'Telegram просить зачекати (забагато запитів).',
  telegram_paid_messages:'Чат бере зірки за повідомлення. Нічого не надіслано й не сплачено, чат іде в архів.',
};
let telegramFloodUntil=0;
let telegramAdapterFailures=[];

// Пояснення для картки: порожня вкладка, яку самовідновлення не вилікувало, називається прямо («Telegram Web не відкривається: …»), а не голим кодом.
function telegramReasonText(reason,detail=''){
  if(reason==='telegram_page_not_ready'&&detail)return `Telegram Web не відкривається: ${String(detail).slice(0,200)}. Автопост на паузі.`;
  return TELEGRAM_REASON_TEXT[reason]||`Telegram Web не готовий (${reason}).`;
}

function pauseTelegramAutopost(ws,job,untilMs,reason,extra={},detail=''){
  const until=Math.max(untilMs,Date.now()+20_000);
  const reasonText=telegramReasonText(reason,detail);
  const text=`${reasonText} Наступна спроба о ${clockText(until)}.`;
  reportAutopostStatus('telegram','blocked',reason,text,until,extra);
  setStatus('working',`Telegram автопост на паузі до ${clockText(until)}: ${reasonText}`);
  releaseTask(ws,'autopost',job,until,'',until);
}

async function checkTelegramStatus(force=false){
  if(!force&&runnerIdle())return;
  if(!liveWs||liveWs.readyState!==WebSocket.OPEN||processingTask||processingTelegramTask||!whatsappCdp)return;
  let result;
  try{result=await readTelegramIdentityViaCdp({cdpBaseUrl:whatsappCdp});}catch{return;}
  if(result.kind==='result')reportAutopostStatus('telegram','ready',null,'Telegram Web готовий.',0,{identity:result.identity});
  else if(result.reason!=='telegram_tab_missing')reportAutopostStatus('telegram','blocked',result.reason,telegramReasonText(result.reason,result.detail));
}

// Самолікування вкладок: Telegram Web чи WhatsApp Web, що не готові, спершу перезавантажуються (не частіше за раз на 3 хв на сайт), і лише
// потім черга стає на паузу з одним рядком пояснення.
const lastTabHealAt={telegram:0,whatsapp:0};
const TAB_HEAL_GAP_MS=3*60_000;
async function healBrowserTab(site){
  if(Date.now()-lastTabHealAt[site]<TAB_HEAL_GAP_MS)return false;
  lastTabHealAt[site]=Date.now();
  try{
    const result=site==='telegram'?await reloadTelegramTabViaCdp({cdpBaseUrl:whatsappCdp}):await resetWhatsappPageViaCdp({cdpBaseUrl:whatsappCdp});
    if(site==='whatsapp')await sleep(15_000);
    console.log(`Вкладку ${site==='telegram'?'Telegram':'WhatsApp'} Web перезавантажено для самолікування (${result.kind}).`);
    return result.kind==='result';
  }catch(error){console.warn(`Самолікування вкладки ${site} не вдалось: ${error instanceof Error?error.message:String(error)}`);return false;}
}

async function handleTelegramAutopostTask(ws,job){
  if(!whatsappCdp){pauseTelegramAutopost(ws,job,Date.now()+WHATSAPP_RUNTIME_COOLDOWN_MS,'cdp_not_configured');return;}
  if(Date.now()<telegramFloodUntil){pauseTelegramAutopost(ws,job,telegramFloodUntil,'telegram_flood_wait');return;}
  const progress=job.progress&&Number(job.progress.total)>0
    ? `${Math.min(Number(job.progress.done)+1,Number(job.progress.total))}/${Number(job.progress.total)} · `
    : '';
  setStatus('working',`Telegram: ${progress}${job.target?.expectedName||'чат'}`);
  const onStep=createStepReporter(job,'Telegram');
  onStep('start',job.mode==='verify'?'починаю перевірку':job.mode==='scan'?'шукаю гілки':'починаю');
  let automated;
  try{automated=await sendTelegramAutopostViaCdp(job,{cdpBaseUrl:whatsappCdp,shouldAbort:()=>cancelledAutopostJobs.has(job.jobId),onStep,
    peerFor:username=>knownTelegramPeer(username,job.target?.expectedName||''),onPeer:(username,peerId)=>{rememberTelegramPeer(username,peerId);saveTelegramPeerDirectory();},verifyOnly:job.mode==='verify',scanOnly:job.mode==='scan',sinceEpoch:job.verify?.sinceEpoch});}
  catch(error){
    console.warn(`Telegram autopost CDP unavailable; no callback sent: ${error instanceof Error?error.message:String(error)}`);
    pauseTelegramAutopost(ws,job,Date.now()+TELEGRAM_ENV_PAUSE_MS,error?.code==='focus_emulation_unavailable'?'focus_emulation_unavailable':'cdp_unavailable');
    return;
  }
  cancelledAutopostJobs.delete(job.jobId);
  // Прохід «знайти гілки»: нічого не публікується, у D1 йде лише що побачили в чаті (форум чи ні, гілки). Вікно інтервалу він не займає.
  if(job.mode==='scan'&&automated.kind==='blocked'&&automated.reason==='scan_only'){
    telegramAdapterFailures=[];
    sendAutopostResult({type:'result',process:'autopost',jobId:job.jobId,status:'scanned',observedTarget:automated.observedTarget||job.target?.expectedName,targetVerified:true,sendConfirmed:false,sendAttempted:false,scan:automated.scan});
    console.log(`Telegram scan: ${automated.observedTarget||job.target?.expectedName} — ${automated.scan?.forum?`форум, гілок ${automated.scan.topics.length}`:automated.scan?.forum===false?'без гілок':'не вдалося визначити (шапка чату не завантажилась), нічого не записано'}.`);
    return;
  }
  if(automated.kind==='result'&&automated.result.sendConfirmed===true){
    telegramAdapterFailures=[];
    reportAutopostStatus('telegram','ready',null,'Telegram Web готовий.');
    sendAutopostResult({type:'result',process:'autopost',jobId:job.jobId,status:'sent',
      observedTarget:automated.result.observedTarget||job.target?.expectedName,targetVerified:true,sendConfirmed:true,sendAttempted:automated.result.sendAttempted===true,scan:automated.result.scan});
    console.log(`Confirmed Telegram autopost accepted by Work OS for ${automated.result.observedTarget||job.target?.expectedName}.`);
    return;
  }
  const reason=String(automated.reason||'adapter_failed');
  console.warn(`Telegram autopost stopped fail-closed: ${reason}${automated.detail?` (${String(automated.detail).slice(0,300)})`:''}`);
  // Проблема середовища чи акаунта: черга стоїть, задача лишається, спроба чату не рахується.
  if(TELEGRAM_ENV_REASONS.has(reason)){
    pauseTelegramAutopost(ws,job,Date.now()+TELEGRAM_ENV_PAUSE_MS,reason,automated.identity?{identity:automated.identity}:{});
    return;
  }
  // FloodWait: пауза всієї черги Telegram на вказаний час. До відправки це не спроба чату; після натискання — чат іде на рішення власника.
  if(reason==='telegram_flood_wait'){
    const until=Date.now()+(Math.max(30,Number(automated.floodSeconds)||300)+30)*1000;
    telegramFloodUntil=Math.max(telegramFloodUntil,until);
    reportAutopostStatus('telegram','blocked',reason,`${TELEGRAM_REASON_TEXT[reason]} Наступна спроба о ${clockText(telegramFloodUntil)}.`,telegramFloodUntil);
    if(automated.afterSend){
      sendAutopostResult({type:'result',process:'autopost',jobId:job.jobId,status:'failed',observedTarget:automated.observedTarget||job.target?.expectedName,targetVerified:true,sendConfirmed:false,sendAttempted:true,errorCode:'send_not_confirmed',scan:automated.scan});
      return;
    }
    releaseTask(ws,'autopost',job,telegramFloodUntil,'',telegramFloodUntil);
    return;
  }
  // Порожня вкладка, яку адаптер уже намагався вилікувати (перезавантаження, очищення кешу tt-data): далі це не чат, а середовище, пауза з поясненням одразу.
  if(automated.unrecoverable&&reason==='telegram_page_not_ready'){
    pauseTelegramAutopost(ws,job,Date.now()+TELEGRAM_ENV_PAUSE_MS,reason,{},automated.detail);
    return;
  }
  // Збій до «Надіслати», що повторюється на різних чатах, — це браузер чи Telegram Web, а не чат: пауза з поясненням.
  if(TELEGRAM_ADAPTER_RETRY_REASONS.has(reason)){
    // Вікно фото не відкрилось чи кнопка не подіяла — властивість саме цього чату (права, ліміти), а не браузера: рахуємо спробу чату (до трьох,
    // далі пропуск), без системної паузи всієї черги.
    if(reason==='telegram_attachment_not_opened'||reason==='telegram_send_not_clicked'){releaseTask(ws,'autopost',job,0,reason);return;}
    // Вкладка не готова: один раз перезавантажуємо її й повторюємо через кілька секунд, а не рахуємо це збоєм чату.
    if((reason==='telegram_page_not_ready'||reason==='telegram_chat_not_opened')&&await healBrowserTab('telegram')){releaseTask(ws,'autopost',job,Date.now()+8_000,'',Date.now()+8_000);return;}
    const now=Date.now();
    telegramAdapterFailures=telegramAdapterFailures.filter(item=>now-item.at<TELEGRAM_SYSTEMIC_PAUSE_MS*2);
    telegramAdapterFailures.push({at:now,chatId:job.target?.chatId||job.jobId,reason});
    if(new Set(telegramAdapterFailures.map(item=>item.chatId)).size>=TELEGRAM_SYSTEMIC_AFTER){
      pauseTelegramAutopost(ws,job,now+TELEGRAM_SYSTEMIC_PAUSE_MS,reason);
      return;
    }
    releaseTask(ws,'autopost',job,0,reason);
    return;
  }
  sendAutopostResult({type:'result',process:'autopost',jobId:job.jobId,status:'failed',
    observedTarget:automated.observedTarget||job.target?.expectedName,targetVerified:reason!=='target_unconfirmed'&&reason!=='telegram_chat_missing',sendConfirmed:false,sendAttempted:automated.sendAttempted===true,errorCode:reason,scan:automated.scan,...(Number.isInteger(automated.restrictedUntil)?{restrictedUntil:automated.restrictedUntil}:{}),...(Number.isInteger(automated.resumeHour)?{resumeHour:automated.resumeHour,resumeMinute:automated.resumeMinute}:{})});
}

// Проблема середовища чи системний збій WhatsApp Web: задача лишається в черзі без витраченої спроби, DO не видає нічого до `untilMs`,
// у картці автопосту видно причину й час наступної спроби.
function pauseWhatsappAutopost(ws,job,untilMs,reason){
  const until=Math.max(untilMs,Date.now()+WHATSAPP_HOME_NOT_READY_MS);
  const text=`${WHATSAPP_REASON_TEXT[reason]||`WhatsApp Web не готовий (${reason}).`} Наступна спроба о ${clockText(until)}.`;
  reportAutopostStatus('whatsapp','blocked',reason,text,until);
  setStatus('working',`WhatsApp автопост на паузі до ${clockText(until)}: ${WHATSAPP_REASON_TEXT[reason]||reason}`);
  releaseTask(ws,'autopost',job,until,'',until);
}

async function handleAutopostTask(ws,job){
  autopostActive.add(job.jobId);
  try{await handleAutopostTaskNow(ws,job);}
  finally{autopostActive.delete(job.jobId);}
}

async function handleAutopostTaskNow(ws,job){
  if(cancelledAutopostJobs.has(job.jobId)){abandonCancelledAutopost(ws,job);return;}
  const gatePlatform=platformOfKind(job.kind);
  if(!await healthGate(ws,job,gatePlatform))return;
  if(job.kind==='viber_android')return handleViberAutopostTask(ws,job);
  if(job.kind==='telegram_autopost')return handleTelegramAutopostTask(ws,job);
  if(!whatsappCdp){
    console.warn('WhatsApp autopost requires WORK_OS_WHATSAPP_CDP; releasing until the browser adapter is available.');
    pauseWhatsappAutopost(ws,job,Date.now()+WHATSAPP_RUNTIME_COOLDOWN_MS,'cdp_not_configured');
    return;
  }
  if(Date.now()<whatsappRuntimeBlockedUntil){pauseWhatsappAutopost(ws,job,whatsappRuntimeBlockedUntil,'page_not_ready');return;}
  // Live report 2026-10-06: a queue started right after the runner reconnected burned eight jobs in seconds —
  // every one of them hit a WhatsApp Web that was still on its loading screen, and a fail-closed autopost
  // marks the job failed for good. The Discovery candidate handler already waits for a healthy home; autopost
  // never did. Nothing has been sent at this point, so releasing the job is safe and it simply retries.
  if(!await whatsappHomeReady()){
    const until=Math.max(whatsappRuntimeBlockedUntil,Date.now()+WHATSAPP_HOME_NOT_READY_MS);
    console.warn('WhatsApp autopost postponed: WhatsApp Web is not ready yet.');
    pauseWhatsappAutopost(ws,job,until,'page_not_ready');
    return;
  }
  // The tray showed nothing at all while autopost drove the browser, so WhatsApp chats opened on their own
  // with no sign of which process was doing it (operator report 2026-10-06). Discovery and the Waiting check
  // both report themselves; autopost now does the same, with the batch position the DO sent along.
  const progress=job.progress&&Number(job.progress.total)>0
    ? `${Math.min(Number(job.progress.done)+1,Number(job.progress.total))}/${Number(job.progress.total)} · `
    : '';
  setStatus('working',`WhatsApp: ${progress}${job.target?.expectedName||'чат'}`);
  let automated;
  const onWhatsappStep=createStepReporter(job,'WhatsApp');
  onWhatsappStep('start','починаю');
  try{automated=await sendWhatsappAutopostViaCdp(job,{cdpBaseUrl:whatsappCdp,shouldAbort:()=>cancelledAutopostJobs.has(job.jobId),onStep:onWhatsappStep,verifyOnly:job.mode==='verify',sinceEpoch:job.verify?.sinceEpoch});}
  catch(error){
    // Браузер не дав режим без фокусу: вікно не піднімаємо, чергу ставимо на паузу з поясненням.
    const reason=error?.code==='focus_emulation_unavailable'?'focus_emulation_unavailable':'cdp_unavailable';
    markWhatsappRuntimeBlocked(reason);
    console.warn(`WhatsApp autopost CDP unavailable; no callback sent: ${error instanceof Error?error.message:String(error)}`);
    pauseWhatsappAutopost(ws,job,whatsappRuntimeBlockedUntil,reason);
    return;
  }
  cancelledAutopostJobs.delete(job.jobId);
  if(automated.kind==='result'&&automated.result.sendConfirmed===true){
    clearWhatsappRuntimeBlock();
    whatsappAdapterFailures=[];
    reportAutopostStatus('whatsapp','ready');
    const observedTarget=automated.result.observedTarget||job.target?.expectedName;
    sendAutopostResult({type:'result',process:'autopost',jobId:job.jobId,status:'sent',
      observedTarget,targetVerified:true,sendConfirmed:true});
    console.log(`Confirmed WhatsApp autopost accepted by Work OS for ${observedTarget}.`);
    return;
  }
  console.warn(`WhatsApp autopost stopped fail-closed: ${automated.reason}${automated.detail?` (${String(automated.detail).slice(0,300)})`:''}`);
  // Попереднє повідомлення ще з годинником: у чаті нічого не чіпаємо (ні перезавантаження, ні переходу), коротка пауза й знову.
  if(automated.reason==='whatsapp_pending_outgoing'){pauseWhatsappAutopost(ws,job,Date.now()+60_000,automated.reason);return;}
  if(WHATSAPP_RUNTIME_TRANSIENT_REASONS.has(automated.reason)){
    // WhatsApp Web не готовий: один раз перезавантажуємо вкладку й повторюємо за кілька секунд, і лише потім довга пауза.
    if((automated.reason==='page_not_ready'||automated.reason==='whatsapp_messages_loading')&&await healBrowserTab('whatsapp')){pauseWhatsappAutopost(ws,job,Date.now()+10_000,automated.reason);return;}
    markWhatsappRuntimeBlocked(automated.reason);
    pauseWhatsappAutopost(ws,job,whatsappRuntimeBlockedUntil,automated.reason);
    return;
  }
  // Everything up to and including the attached photo's preview happens BEFORE the send control is clicked,
  // so a timeout there cannot have sent anything: the job goes back to the queue instead of being marked
  // failed. Only a failure at or after the send click stays fail-closed, where a retry could double-post.
  if(WHATSAPP_AUTOPOST_RETRY_REASONS.has(automated.reason)){
    const now=Date.now();
    whatsappAdapterFailures=whatsappAdapterFailures.filter(item=>now-item.at<WHATSAPP_AUTOPOST_SYSTEMIC_PAUSE_MS*2);
    whatsappAdapterFailures.push({at:now,chatId:job.target?.chatId||job.jobId,reason:automated.reason});
    const chats=new Set(whatsappAdapterFailures.map(item=>item.chatId));
    if(chats.size>=WHATSAPP_AUTOPOST_SYSTEMIC_AFTER){
      // Системний збій: не чат, а WhatsApp Web. Спроба чату не рахується (release без коду), черга чекає.
      pauseWhatsappAutopost(ws,job,now+WHATSAPP_AUTOPOST_SYSTEMIC_PAUSE_MS,automated.reason);
      return;
    }
    releaseTask(ws,'autopost',job,now+WHATSAPP_AUTOPOST_RETRY_COOLDOWN_MS,automated.reason,now+WHATSAPP_AUTOPOST_RETRY_COOLDOWN_MS);
    return;
  }
  // «Не той чат»: назву, яку показав WhatsApp Web (заголовок відкритого чату чи сторінки запрошення), віддаємо серверу, щоб власник міг оновити назву.
  sendAutopostResult({type:'result',process:'autopost',jobId:job.jobId,status:'failed',
    observedTarget:String(automated.observedTarget||'').trim()||job.target?.expectedName,targetVerified:false,sendConfirmed:false,errorCode:automated.reason});
}

async function handleDiscoveryTask(ws,task){
  if(taskIsLocallyBlocked(task)){
    // This exact candidate failed ambiguously a moment ago (see markTaskBlocked below); D1 never
    // learned that, so without this local cooldown the DO would just hand it straight back on the
    // very next 'ready'. Nothing else is queued behind it in the push model, so this is a real pause
    // on Discovery dispatch, not merely a skip to another candidate — an accepted, narrow tradeoff of
    // the single-task push protocol for a fail-closed safety path that should be rare in practice.
    releaseTask(ws,'discovery',task,Number(taskBlockedUntil.get(task.candidateId)||0));
    return;
  }
  if(Date.now()<whatsappRuntimeBlockedUntil){releaseTask(ws,'discovery',task);return;}
  if(task.action==='leave'){
    if(task.runtime==='whatsapp_web'&&whatsappCdp){
      try{
        const automated=await leaveWhatsappTaskViaCdp(task,{cdpBaseUrl:whatsappCdp,timeoutMs:DISCOVERY_WHATSAPP_TIMEOUT_MS});
        if(automated.kind==='result'&&automated.result.left===true){
          clearWhatsappRuntimeBlock();
          clearTaskBlock(task);
          sendLive(ws,{type:'result',process:'discovery',candidateId:task.candidateId,chatStateToken:task.chatStateToken,targetVerified:true});
          console.log('Verified WhatsApp leave accepted by Work OS.');
          return;
        }
        if(WHATSAPP_RUNTIME_TRANSIENT_REASONS.has(automated.reason))markWhatsappRuntimeBlocked(automated.reason);
        console.warn(`WhatsApp leave automation stopped fail-closed: ${automated.reason}`);
        markTaskBlocked(task,automated.reason);
      }catch(error){
        markWhatsappRuntimeBlocked('cdp_unavailable');
        console.warn(`WhatsApp leave CDP unavailable; no callback sent: ${error instanceof Error?error.message:String(error)}`);
      }
      if(!process.stdin.isTTY){releaseTask(ws,'discovery',task,Number(taskBlockedUntil.get(task.candidateId)||0));return;}
      console.log('Falling back to operator-confirmed leave; no callback was sent for the ambiguous browser state.');
    }
    if(!process.stdin.isTTY){markTaskBlocked(task,'manual_leave_unavailable');releaseTask(ws,'discovery',task,Number(taskBlockedUntil.get(task.candidateId)||0));return;}
    openUrl(task.link);
    console.log(`\nLeave requested: ${task.name}`);
    const targetVerified=yes(await terminal.question(`Exact target verified as "${task.expectedTarget?.name||task.name}"? [y/N] `));
    if(!targetVerified){console.log('Target was not verified; leave skipped fail-closed.');releaseTask(ws,'discovery',task);return;}
    if(!yes(await terminal.question('Confirm only AFTER you actually left the chat [y/N]: '))){releaseTask(ws,'discovery',task);return;}
    sendLive(ws,{type:'result',process:'discovery',candidateId:task.candidateId,chatStateToken:task.chatStateToken,targetVerified:true});
  }else{
    const inspection=await inspectTask(task);
    if(inspection.kind==='blocked'){
      markTaskBlocked(task,inspection.reason);
      releaseTask(ws,'discovery',task,Number(taskBlockedUntil.get(task.candidateId)||0));
      return;
    }
    sendLive(ws,{type:'result',process:'discovery',candidateId:task.candidateId,result:inspection.result});
  }
  clearTaskBlock(task);
  console.log('Result accepted by Work OS.');
}

// Waiting_check/autopost/discovery drive the runner browser through whatsappCdp. `withTabs` (further down) serializes them per tab:
// WhatsApp autopost holds only the WhatsApp tab, Telegram autopost (own queue below) only the Telegram tab, everything else both.
const incomingTaskQueue=[];
let processingTask=false;
// Viber Desktop не торкається вкладки браузера, тож його задачі йдуть власною чергою паралельно з WhatsApp і Telegram
// (кожна під замком своєї вкладки, `withTabs`): поки браузерна платформа чекає свого інтервалу, Viber працює, і навпаки.
const viberTaskQueue=[];
let processingViberTask=false;
// Telegram (3.24.150): власна черга, як у Viber. Його вкладка браузера окрема від WhatsApp, тож автопост Telegram іде одночасно з
// автопостом WhatsApp (кожен під замком своєї вкладки, `withTabs`), а не чекає, поки WhatsApp пройде всю партію. Решта задач браузера
// (автопошук, перевірка заявок, локальна перевірка) бере замки обох вкладок, тож з автопостом одночасно не йде, як і раніше.
const telegramTaskQueue=[];
let processingTelegramTask=false;
function enqueueTask(ws,taskProcess,task){
  if(taskProcess==='autopost'&&task?.kind==='viber_android'){
    viberTaskQueue.push({ws,taskProcess,task});
    void pumpViberQueue();
    return;
  }
  if(taskProcess==='autopost'&&task?.kind==='telegram_autopost'){
    telegramTaskQueue.push({ws,taskProcess,task});
    void pumpTelegramQueue();
    return;
  }
  incomingTaskQueue.push({ws,taskProcess,task});
  pumpTaskQueue();
}
async function pumpViberQueue(){
  if(processingViberTask||transferBusy)return;
  const next=viberTaskQueue.shift();
  if(!next)return;
  processingViberTask=true;
  try{await handleAutopostTask(next.ws,next.task);}
  catch(error){console.error(`Viber task handler failed: ${error instanceof Error?error.message:String(error)}`);}
  finally{
    processingViberTask=false;
    // Черга Viber спорожніла (наприклад, оператор натиснув «Зупинити» і DO більше нічого не шле): трей не повинен лишати останню
    // задачу як таку, що ще виконується.
    if(queuesIdle()&&liveWs&&liveWs.readyState===WebSocket.OPEN)setStatus('ready','Готовий: підключено до Work OS');
    void pumpViberQueue();
  }
}
async function pumpTelegramQueue(){
  if(processingTelegramTask||transferBusy)return;
  const next=telegramTaskQueue.shift();
  if(!next)return;
  processingTelegramTask=true;
  try{await withTabs(['telegram'],()=>handleAutopostTask(next.ws,next.task));}
  catch(error){console.error(`Telegram task handler failed: ${error instanceof Error?error.message:String(error)}`);}
  finally{
    processingTelegramTask=false;
    if(queuesIdle()&&liveWs&&liveWs.readyState===WebSocket.OPEN)setStatus('ready','Готовий: підключено до Work OS');
    void pumpTelegramQueue();
  }
}
function queuesIdle(){
  return !processingTask&&!processingViberTask&&!processingTelegramTask&&!incomingTaskQueue.length&&!viberTaskQueue.length&&!telegramTaskQueue.length;
}
// Процеси чергуються: після задачі перевірки заявок WhatsApp першою йде задача автопосту (якщо вона вже чекає), і навпаки.
// Інакше довга перевірка тримає автопост, поки не закінчиться вся.
let lastPumpedProcess='';
function takeNextTask(){
  if(!incomingTaskQueue.length)return null;
  const other=lastPumpedProcess==='waiting_check'?'autopost':lastPumpedProcess==='autopost'?'waiting_check':'';
  const index=other?incomingTaskQueue.findIndex((item)=>item.taskProcess===other):-1;
  return incomingTaskQueue.splice(index>=0?index:0,1)[0];
}
// Партія автопошуку не дає runner вільної миті: DO видає наступний крок одразу після попереднього, статус весь час «working»,
// і трей не перезапускає runner (12.12: 3.24.89 чекала б до кінця партії, а власник не бачив, чи чекати). Тому між кроками
// автопошуку оновлення ставиться саме, а крок повертається в чергу: runner стає «ready», трей перезапускає його на новій
// версії, DO після перепідключення продовжує партію з того самого кроку.
let updateGateUntil=0;
async function updateBeforeDiscoveryStep(next){
  if(!String(next.taskProcess).startsWith('discovery_run')||!selfUpdatePending())return false;
  if(!selfUpdateApplied)await maybeSelfUpdate();
  if(!selfUpdateApplied)return false;
  incomingTaskQueue.unshift(next);
  if(Date.now()>=updateGateUntil){
    updateGateUntil=Date.now()+60_000;
    console.log(`Автопошук чекає перезапуску runner на версії ${siteVersion}: крок повернуто в чергу.`);
  }
  setStatus('ready',`Оновлення ${siteVersion} готове — перезапуск, потім автопошук продовжиться`);
  return true;
}
async function pumpTaskQueue(){
  if(processingTask||transferBusy)return;
  const next=takeNextTask();
  if(!next)return;
  if(await updateBeforeDiscoveryStep(next))return;
  lastPumpedProcess=next.taskProcess;
  processingTask=true;
  try{
    // Автопост WhatsApp займає лише свою вкладку (Telegram тим часом працює у своїй); усе інше — обидві.
    const tabs=next.taskProcess==='autopost'&&next.task?.kind!=='telegram_autopost'?['whatsapp']:['whatsapp','telegram'];
    await withTabs(tabs,()=>{
      if(next.taskProcess==='waiting_check')return handleWaitingCheckTask(next.ws,next.task);
      if(next.taskProcess==='autopost')return handleAutopostTask(next.ws,next.task);
      if(next.taskProcess==='discovery')return handleDiscoveryTask(next.ws,next.task);
      if(next.taskProcess==='discovery_run_task')return handleRunCandidateTask(next.task);
      if(next.taskProcess==='discovery_run_source')return handleRunSourceStep(next.task);
      if(next.taskProcess==='discovery_facebook')return handleFacebookSourceTask(next.task);
      if(next.taskProcess==='discovery_wa_subgroups')return handleWaSubgroupsTask(next.task);
    });
  }catch(error){
    console.error(`Live channel task handler (${next.taskProcess}) failed: ${error instanceof Error?error.message:String(error)}`);
  }finally{
    processingTask=false;
    // Once the pushed queue is drained (e.g. the operator pressed Stop and the DO sends nothing more),
    // the tray must not keep showing the last task as if it were still running.
    if(queuesIdle()&&liveWs&&liveWs.readyState===WebSocket.OPEN)setStatus('ready','Готовий: підключено до Work OS');
    pumpTaskQueue();
  }
}

function onLiveMessage(ws,raw){
  let message;
  try{message=JSON.parse(raw);}catch{return;}
  // DO каже, чи є що виконувати (партія, задачі в черзі): на початок партії одразу перевіряємо середовище, у простої — тиша.
  if(message.type==='autopost_pace'||(message.type==='progress'&&message.process==='autopost_pace')){
    dayState.onPace(String(message.platform||''),Number(message.nextAt),Number(message.intervalSeconds)||0);
    setStatus(lastStatus.state,lastStatus.detail);
    return;
  }
  if(message.type==='canary_force'){
    if(['viber','telegram','whatsapp'].includes(String(message.platform))){health.force(String(message.platform));console.log(`Власник просить перевірити й продовжити: ${message.platform}`);}
    return;
  }
  if(message.type==='autopost_summary'){
    dayState.onSummary(message);
    setStatus(lastStatus.state,lastStatus.detail);
    return;
  }
  if(message.type==='runner_pause'){applyRunnerPause(message);return;}
  if(message.type==='activity'){
    const next=message.active===true;
    const changed=next!==serverActive;
    serverActive=next;
    syncSleepInhibit();
    setStatus(lastStatus.state,lastStatus.detail);
    if(next&&changed)checkEnvironment();
    if(!next)void maybeSelfUpdate();
    return;
  }
  // Власник відкрив картку автопосту: одна перевірка навіть у простої (готовність, прив'язка акаунта Telegram).
  if(message.type==='check_status'){checkEnvironment(true);void publishReadiness();return;}
  // Версія сайту: runner, встановлений із сайту, оновлює себе, коли вона інша (і лише коли простоює).
  if(message.type==='site_info'){siteVersion=String(message.version||'').slice(0,20);void maybeSelfUpdate();return;}
  // Картка «Runner на цьому ПК»: «Зберегти для перенесення» чи «Скасувати».
  if(message.type==='transfer'){
    if(message.action==='cancel'){transferAbort?.abort();return;}
    // Перенесення входів (tar, sudo, GTK-діалог пароля) — лише Linux; на Windows входи в WhatsApp і Telegram робляться свіжим QR.
    if(IS_WINDOWS){transferProgress({phase:'error',text:'На Windows перенесення входів недоступне: увійди в WhatsApp і Telegram у браузері runner заново (QR).',percent:null});return;}
    void startBackupTransfer();
    return;
  }
  // Рішення Durable Object про видачу автопосту: без цього журналу не видно, чи задача взагалі дійшла до runner.
  if(message.type==='trace'){
    console.log(`[Work OS ${new Date(Number(message.at)||Date.now()).toLocaleTimeString('uk-UA')}${message.replay?' · раніше':''}] ${String(message.text||'')}`);
    return;
  }
  if(message.type==='task'&&['waiting_check','autopost','discovery'].includes(message.process)){
    const task=message.task||{};
    if(message.process==='autopost'&&task.jobId){
      const jobId=String(task.jobId);
      const sig=taskSignature(task);
      let finished=autopostResults.get(jobId);
      if(finished&&finished.sig!==sig){autopostResults.delete(jobId);finished=undefined;}
      autopostTaskSig.set(jobId,sig);
      // Проходи гілок і перевірки не відправляють нового повідомлення: у значок вони нічого не додають.
      if(task.mode==='scan'||task.mode==='verify')autopostUncounted.add(jobId);
      jobInfo.set(jobId,{platform:platformOfKind(task.kind),job:task,chat:task.target?.chatId||task.target?.expectedName||jobId});
      if(jobInfo.size>200)jobInfo.delete(jobInfo.keys().next().value);
      if(task.mode!=='scan'){dayState.onClaim(task.kind,task);setStatus(lastStatus.state,lastStatus.detail);}
      if(autopostActive.has(jobId)||incomingTaskQueue.some((item)=>item.taskProcess==='autopost'&&item.task?.jobId===jobId)||viberTaskQueue.some((item)=>item.task?.jobId===jobId)||telegramTaskQueue.some((item)=>item.task?.jobId===jobId)){
        console.log(`Задача ${jobId} уже виконується або чекає в черзі: дубль проігноровано.`);
        return;
      }
      if(finished){
        console.log(`Задача ${jobId} уже виконана (${finished.message.status}): повторюю результат, а не виконую знову.`);
        sendReliable(finished.message);
        return;
      }
    }
    if(message.process==='autopost'&&runnerPaused){
      console.log(`Задача ${task.jobId||''} повернута в чергу: runner на паузі.`);
      releaseTask(ws,'autopost',task,0);
      return;
    }
    if(message.process==='autopost'&&selfUpdatePending()){
      console.log(`Задача ${task.jobId||''} повернута в чергу: спершу оновлення runner до ${siteVersion||'нової версії'}.`);
      releaseTask(ws,'autopost',task,0,'',Date.now()+60_000);
      void maybeSelfUpdate();
      return;
    }
    console.log(`Отримано задачу ${message.process}${task.kind?` (${task.kind})`:''} ${task.jobId||task.batchId||task.candidateId||''}; у черзі ${incomingTaskQueue.length}, зайнятий: ${processingTask?'так':'ні'}.`);
    enqueueTask(ws,message.process,message.task);
    return;
  }
  if(message.type==='cancel'&&message.process==='waiting_check'){
    cancelWaitingCheck(message.batchId);
    return;
  }
  if(message.type==='cancel'&&message.process==='autopost'){
    cancelledAutopostJobs.add(String(message.jobId||''));
    // Viber: адаптер сам перевіряє скасування між кроками (до «Send»).
    if(viberCurrentJobId===String(message.jobId||''))cancelViberTask();
    console.log('Autopost job cancelled by the operator; the runner will stop before sending.');
    return;
  }
  if(message.process==='discovery_run'){
    if(message.type==='run_plan'){
      runPlan={runId:String(message.runId||''),seedData:message.seedData,telegramGroups:Array.isArray(message.telegramGroups)?message.telegramGroups:[]};
      localSourcePlan=null;localSourcePlanRunId='';
      runControl={runId:runPlan.runId,active:true};
    }else if(message.type==='run_control'){
      runControl={runId:String(message.runId||''),active:message.active===true};
      if(!runControl.active){
        for(let index=incomingTaskQueue.length-1;index>=0;index-=1){
          if(String(incomingTaskQueue[index].taskProcess).startsWith('discovery_run'))incomingTaskQueue.splice(index,1);
        }
        console.log('Discovery autonomous run paused from Work OS.');
        if(discoveryProgress&&discoveryProgress.runId===runControl.runId)noteDiscoveryProgress(runControl.runId,()=>({active:false}));
      }
    }else if(message.type==='run_task'&&message.task&&runnerPaused){
      sendPausedRunRelease(message.task);
    }else if(message.type==='run_task'&&message.task){
      enqueueTask(ws,'discovery_run_task',message.task);
    }else if(message.type==='run_source'){
      enqueueTask(ws,'discovery_run_source',{runId:String(message.runId||''),cursor:Number(message.cursor)||0,feedback:message.feedback||{}});
    }else if(message.type==='run_source_applied'){
      markGroupsScanned(Array.isArray(message.scannedGroups)?message.scannedGroups.map(String):[]);
      console.log('Discovery source applied: extracted '+(Number(message.extracted)||0)+', added '+(Number(message.added)||0)+', duplicates '+(Number(message.duplicates)||0)
        +(Number(message.errors)?', errors '+Number(message.errors)+' ('+String(message.error||'unknown')+')':''));
    }
    return;
  }
  // 'pong'/'hello' need no action; 'command'/'progress'/'process_state'/'runner_status' are either
  // browser-facing broadcasts the runner never receives or not-yet-used generic relay (the Discovery
  // autonomous run) — ignore anything else instead of crashing on it.
}

function liveChannelUrl(){
  const url=new URL(baseUrl);
  url.protocol=url.protocol==='https:'?'wss:':'ws:';
  url.pathname='/api/live';
  url.search='';
  url.searchParams.set('kind','runner');
  url.searchParams.set('token',token);
  return url.toString();
}

function connectLiveChannel(){
  if(!token){setTimeout(connectLiveChannel,2000);return;}
  let ws;
  try{ws=new WebSocket(liveChannelUrl());}
  catch(error){console.error(`Live channel connect failed: ${error instanceof Error?error.message:String(error)}`);scheduleReconnect();return;}
  liveWs=ws;
  // A rejected handshake (wrong/expired token, unreachable host) fires only 'error' on this runtime's
  // WebSocket, never 'close' — readyState is left stuck at CONNECTING. A later drop of an
  // already-open connection fires 'close' (sometimes preceded by 'error'). Reconnecting from both,
  // guarded so a connection that fires both only reconnects once, covers both cases.
  let settled=false;
  let keepalive=null;
  let awaitingPong=false;
  const onDown=()=>{
    if(settled)return;
    settled=true;
    if(keepalive)clearInterval(keepalive);
    if(liveWs===ws)liveWs=null;
    serverActive=false;
    syncSleepInhibit();
    try{ws.close();}catch{}
    console.warn('Work OS live channel disconnected; reconnecting…');
    setStatus('reconnecting','З’єднання з Work OS перервано — перепідключення…');
    // A revoked or rotated token is re-read from the Work OS page instead of retrying it forever; a
    // fixed env/clipboard token is left as-is (nothing here could refresh it).
    if(process.argv.includes('--token-from-work-os-page')){token='';nextTokenResolveAt=0;}
    scheduleReconnect();
  };
  ws.addEventListener('open',()=>{
    wsReconnectDelayMs=WS_RECONNECT_MIN_MS;
    lastStatusSent.clear();
    console.log('Connected to the Work OS live channel.');
    setStatus('ready','Готовий: підключено до Work OS');
    while(pendingLive.length)ws.send(JSON.stringify(pendingLive.shift()));
    // Версія застосунку, з якою запущено runner; `updated` — його щойно перезапустила іконка в треї після зміни коду (раз на процес).
    ws.send(JSON.stringify({type:'runner_info',version:runnerVersion(),os:process.platform==='win32'?'windows':'linux',updated:!runnerInfoSent&&process.env.WORK_OS_RUNNER_UPDATED==='1'}));
    runnerInfoSent=true;
    void publishReadiness();
    if(browserFlagsTimer)clearInterval(browserFlagsTimer);
    browserFlagsTimer=setInterval(()=>{if(!runnerIdle())reportBrowserFlags();},BROWSER_FLAGS_CHECK_MS);
    // Які задачі автопосту в цього runner справді в роботі: DO повертає в чергу видані раніше й невідомі нам (пішли в мертвий сокет).
    ws.send(JSON.stringify({type:'runner_state',active:[...autopostActive,...incomingTaskQueue.filter((item)=>item.taskProcess==='autopost').map((item)=>String(item.task?.jobId||'')),...viberTaskQueue.map((item)=>String(item.task?.jobId||'')),...telegramTaskQueue.map((item)=>String(item.task?.jobId||'')),...autopostResults.keys()],
      // Чи є в цього процесу крок автопошуку (у роботі чи в черзі): новий процес після перезапуску — ні, і DO видає крок знову.
      discovery:(processingTask&&String(lastPumpedProcess).startsWith('discovery_run'))||incomingTaskQueue.some((item)=>String(item.taskProcess).startsWith('discovery_run'))}));
    keepalive=setInterval(()=>{
      // A ping still unanswered a whole interval later means a half-open socket (sleep, network
      // switch) that would otherwise look connected forever while no task can arrive.
      if(awaitingPong){console.warn('Work OS live channel stopped answering pings.');onDown();return;}
      awaitingPong=true;
      try{ws.send(WS_PING);}catch{onDown();}
    },WS_KEEPALIVE_MS);
  });
  ws.addEventListener('message',(event)=>{
    if(event.data===WS_PONG){awaitingPong=false;return;}
    onLiveMessage(ws,event.data);
  });
  ws.addEventListener('close',onDown);
  ws.addEventListener('error',onDown);
}
function scheduleReconnect(){
  const delay=wsReconnectDelayMs;
  wsReconnectDelayMs=Math.min(WS_RECONNECT_MAX_MS,wsReconnectDelayMs*2);
  setTimeout(async()=>{await refreshExecutorTokenIfNeeded();connectLiveChannel();},delay);
}

// Замки вкладок браузера runner: задача бере всі потрібні вкладки одразу (у фіксованому порядку, тож без взаємного блокування) і
// чекає, поки їх звільнять попередні. Автопост WhatsApp — лише 'whatsapp', автопост Telegram — лише 'telegram', тож вони йдуть
// одночасно; решта задач — обидві вкладки, як раніше один спільний замок.
const tabLocks={whatsapp:Promise.resolve(),telegram:Promise.resolve()};
function withTabs(tabs,fn){
  const previous=tabs.map((tab)=>tabLocks[tab]);
  let release;
  const held=new Promise((resolve)=>{release=resolve;});
  for(const tab of tabs)tabLocks[tab]=held;
  return Promise.all(previous).then(()=>fn()).finally(()=>release());
}

console.log('Work OS Discovery runner started. Ctrl+C to stop.');
// Місцева перевірка Viber (процес, доступність, вікно): ніякої мережі й D1, лише `pgrep` і шина доступності.
setInterval(()=>{void checkViberStatus();void checkTelegramStatus();},VIBER_STATUS_EVERY_MS);
// Усі перевірки вище самі нічого не роблять у простої (див. runnerIdle).
setStatus('starting','Запускається…');
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>{sleepInhibitor.release();setStatus('stopped','Runner зупинено');process.exit(0);});
// Локальні задачі стартують і закінчуються без повідомлень Durable Object, тож стан блокування звіряється раз на 15 с (без мережі й D1).
setInterval(syncSleepInhibit,15_000).unref?.();
connectLiveChannel();
// Everything (Waiting check, autopost, Discovery executor and the autonomous run) now arrives pushed over
// the live channel; this loop only keeps the executor token available until the channel can connect.
while(true){
  if(!token){
    await refreshExecutorTokenIfNeeded();
    if(!token)setStatus('no_token','Немає підключення: на сайті натисніть «Підключити цей браузер»');
  }
  await sleep(IDLE_POLL_MAX_MS);
}
