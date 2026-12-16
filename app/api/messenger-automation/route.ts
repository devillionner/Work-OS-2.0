import { env } from 'cloudflare:workers';
import { getCurrentUser } from '@/lib/auth';
import { readJsonObject, sameOrigin } from '@/lib/http-json';
import { businessDate } from '@/lib/business-time';
import {
  MessengerAutomationError,
  cancelViberSafeNoteJob,
  cleanAutopostPlatform,
  cancelWhatsAppAutopostBatch,
  cancelWhatsAppAutopostJob,
  createViberSafeNoteJob,
  createAutopostVerifyJob,
  cleanKnownBatchId,
  createTelegramScanBatch,
  createTelegramScanJob,
  createWhatsAppAutopostBatch,
  addChatToRunningBatch,
  createTelegramNoPhotoJob,
  readActiveTelegramScanJobId,
  createWhatsAppAutopostJob,
  previewTelegramPool,
  previewLibraryAds,
  readAutopostPlan,
  readLatestViberSafeNoteJob,
  readLatestWhatsAppAutopostJob,
  readViberSafeNoteJob,
  readWhatsAppAutopostProgress,
  resetWhatsAppAutopostQueue,
} from '@/lib/messenger-automation';
import { SNOOZE_CHOICES, skipChatUntilTomorrow, tomorrowStart, readAutopostAttention, resolveAutopostDecision, resolveAutopostDecisions, snoozeDeadlineDays, type AutopostDecision } from '@/lib/messenger-automation-outcome';
import { readActivePool, readPoolForUi, savePool } from '@/lib/telegram-pool/store';
import { ownMaterialAvailable, saveSource } from '@/lib/telegram-pool/source';
import { readLibraryAds, saveSelectedAdIds, saveSharedSource } from '@/lib/autopost-ads';
import { TelegramAutopostError, bindTelegramWebAccount, chooseTelegramThread, countTelegramThreadChoices, readTelegramThreadState, unbindTelegramWebAccount } from '@/lib/telegram-autopost';
import { resolveTelegramAccount } from '@/lib/chats/telegram-account';
import { deleteWhatsAppAutopostImage, publicWhatsAppAutopostImage, readWhatsAppAutopostImage, saveWhatsAppAutopostImage } from '@/lib/whatsapp-autopost-media';
import {
  TELEGRAM_PHOTO_CAPTION_LIMIT,
  TELEGRAM_TEXT_LIMIT,
  textLength,
  cleanWhatsAppAutopostCaption,
  deleteWhatsAppAutopostCaption,
  readWhatsAppAutopostCaption,
  saveWhatsAppAutopostCaption,
} from '@/lib/whatsapp-autopost-caption';

function json(value:unknown,status=200){
  return Response.json(value,{status,headers:{'Cache-Control':'no-store'}});
}

// WhatsApp autopost claim/complete moved to the owner Durable Object (commit 3c): D1 still holds
// the job rows (read/created/cancelled here as before), but something has to tell the DO a new
// 'pending' row exists so it can push it to a connected runner instead of the runner polling for
// it. A failed wake is non-fatal — the job already exists in D1 and the next natural trigger (a
// runner reconnect) picks it up — so this never fails the request that created/cancelled the job.
/** Темп із запиту: 5, 10, 20 чи 30 на годину; 0 («без пауз») лише там, де це дозволено (Viber і WhatsApp). */
function cleanPerHour(value:unknown,allowNoPause:boolean):number{
  const perHour=Number(value);
  if([5,10,20,30].includes(perHour))return perHour;
  return allowNoPause&&perHour===0?0:allowNoPause?0:10;
}

async function wakeOwnerChannelAutopost(userId:string,pace?:{platform:'whatsapp'|'viber'|'telegram';perHour:number},check?:'whatsapp'|'viber'|'telegram'){
  try{
    const stub=env.OWNER_CHANNEL.get(env.OWNER_CHANNEL.idFromName(userId));
    const url=new URL('https://owner-channel/autopost-wake');
    url.searchParams.set('userId',userId);
    // Темп платформи (відправок на годину, 0 — без пауз): DO розставляє їх рівномірно (інтервал = 3600 / це число).
    if(pace)url.searchParams.set('pace',`${pace.platform}:${pace.perHour}`);
    // «Перевірити й продовжити»: runner спершу проходить пробну відправку цієї платформи, а далі черга йде далі.
    if(check)url.searchParams.set('check',check);
    await stub.fetch(new Request(url,{method:'POST'}));
  }catch(error){
    console.error('Autopost wake failed',error instanceof Error?error.name:'unknown');
  }
}

export async function GET(request:Request):Promise<Response>{
  const user=await getCurrentUser();
  if(!user)return json({error:'Потрібна авторизація.'},401);
  try{
    const url=new URL(request.url);
    // Партія, яку клієнт уже бачив: так пошук найновішої партії пропускається (економія читань на кожну подію).
    const knownBatch=cleanKnownBatchId(url.searchParams.get('batch'));
    // Чати «Потребують рішення» читаються, лише коли лічильники дня кажуть, що вони є: порожній список не коштує запиту.
    const attentionFor=(progress:{settled?:{decision:number}},platform:'whatsapp'|'viber'|'telegram',date:string)=>
      (progress.settled?.decision||0)>0?readAutopostAttention(env.DB,user.id,platform,date):Promise.resolve([]);
    const viberJobId=url.searchParams.get('viberJobId')?.trim()||'';
    if(viberJobId)return json({job:await readViberSafeNoteJob(env.DB,user.id,viberJobId)});
    // The autopost dialog refreshes on every live-channel autopost event, so that path reads one grouped
    // count instead of the image row and the rest of the settings.
    if(url.searchParams.get('progress')==='1'){
      const date=businessDate(Math.floor(Date.now()/1000));
      const progress=await readWhatsAppAutopostProgress(env.DB,user.id,date,'whatsapp',knownBatch);
      return json({whatsappAutopostProgress:progress,autopostAttention:await attentionFor(progress,'whatsapp',date)});
    }
    // Підсумок дня для картки «Автопост сьогодні»: лічильники дня трьох платформ (кілька рядків autopost_day_counts на платформу) і межі останньої партії.
    if(url.searchParams.get('summary')==='1'){
      const date=businessDate(Math.floor(Date.now()/1000));
      const platforms=['whatsapp','viber','telegram'] as const;
      const progress=await Promise.all(platforms.map(platform=>readWhatsAppAutopostProgress(env.DB,user.id,date,platform)));
      // «Обери гілку · N»: чати, для яких гілку вибирає власник (форуми без гілки й чати зі збоєм гілки сьогодні).
      const chooseThread=await countTelegramThreadChoices(env.DB,user.id,date,Math.floor(Date.now()/1000));
      return json({summary:{date,platforms:platforms.map((platform,index)=>{
        const p=progress[index];
        return {platform,total:p.total,sent:p.sent,failed:p.failed,pending:p.pending,claimed:p.claimed,running:p.running,settled:p.settled,
          startedAt:p.batch?.startedAt??null,lastAt:p.batch?.entries[0]?.at??null,
          ...(platform==='telegram'?{chooseThread}:{})};
      })}});
    }
    // План запуску: скільки чатів справді піде в партію й чому решта черги не йде (за запитом, без таймера).
    const planPlatform=url.searchParams.get('plan');
    if(planPlatform==='viber'||planPlatform==='whatsapp'){
      const now=Math.floor(Date.now()/1000);
      return json({plan:await readAutopostPlan(env.DB,user.id,planPlatform,now,businessDate(now))});
    }
    // Пул текстових оголошень Telegram (картка автопосту й Бібліотека): тексти з розміткою й позначкою «вільний сьогодні».
    if(url.searchParams.get('telegramPool')==='1'){
      const now=Math.floor(Date.now()/1000);
      return json({pool:await readPoolForUi(env.DB,user.id,businessDate(now))});
    }
    // Гілка одного чату Telegram: форум чи ні, вибрана гілка й список (закриті позначені), для «Профіль і правила».
    const threadChat=url.searchParams.get('telegramThread')?.trim()||'';
    if(threadChat){
      // Якщо перевірка гілок цього чату вже стоїть у черзі чи виконується, профіль показує «Перевіряю…» і чекає саме її результат.
      const [thread,scanJobId]=await Promise.all([
        readTelegramThreadState(env.DB,user.id,threadChat),
        readActiveTelegramScanJobId(env.DB,user.id,threadChat,businessDate(Math.floor(Date.now()/1000))),
      ]);
      return json({thread:{...thread,...(scanJobId?{scanJobId}:{})}});
    }
    // Telegram: усе по вибраному акаунту (чати, гілки, прив'язка до браузера).
    if(planPlatform==='telegram'||url.searchParams.get('telegram')==='1'){
      const now=Math.floor(Date.now()/1000);
      const accountId=await resolveTelegramAccount(env.DB,user.id,url.searchParams.get('account'),now);
      if(!accountId)return json({error:'Додай або увімкни Telegram-акаунт.'},409);
      const date=businessDate(now);
      if(planPlatform==='telegram')return json({plan:await readAutopostPlan(env.DB,user.id,'telegram',now,date,accountId)});
      // `light=1` — перечитування після події: власні фото й текст змінює лише власник, їх не читаємо.
      const light=url.searchParams.get('light')==='1';
      const [telegramImage,telegramCaption]=light?[null,null]:await Promise.all([readWhatsAppAutopostImage(env.DB,user.id,false,'telegram'),readWhatsAppAutopostCaption(env.DB,user.id,'telegram')]);
      const [progress,account]=await Promise.all([
        readWhatsAppAutopostProgress(env.DB,user.id,date,'telegram',knownBatch),
        env.DB.prepare(`SELECT id,name,web_user_id FROM telegram_accounts WHERE id=?1 AND user_id=?2 LIMIT 1`).bind(accountId,user.id).first<{id:string;name:string;web_user_id:string|null}>(),
      ]);
      return json({...(light?{}:{telegramMaterial:{image:telegramImage?publicWhatsAppAutopostImage(telegramImage):null,caption:telegramCaption?.text||'',direction:telegramCaption?.direction||''}}),telegramAutopostProgress:progress,autopostAttention:await attentionFor(progress,'telegram',date),telegramAccount:account?{id:account.id,name:account.name,bound:Boolean(account.web_user_id),webUserId:account.web_user_id}:null});
    }
    // Viber-автопост: лічильники сьогоднішньої партії й чати, що чекають рішення (одна згрупована вибірка й один короткий список).
    if(url.searchParams.get('viber')==='1'){
      const date=businessDate(Math.floor(Date.now()/1000));
      const progress=await readWhatsAppAutopostProgress(env.DB,user.id,date,'viber',knownBatch);
      return json({viberAutopostProgress:progress,autopostAttention:await attentionFor(progress,'viber',date)});
    }
    const today=businessDate(Math.floor(Date.now()/1000));
    const [job,whatsappAutopost,image,caption,progress]=await Promise.all([
      readLatestViberSafeNoteJob(env.DB,user.id),
      readLatestWhatsAppAutopostJob(env.DB,user.id),
      readWhatsAppAutopostImage(env.DB,user.id),
      readWhatsAppAutopostCaption(env.DB,user.id),
      readWhatsAppAutopostProgress(env.DB,user.id,today,'whatsapp',knownBatch),
    ]);
    const attention=await attentionFor(progress,'whatsapp',today);
    return json({
      job,
      whatsappAutopost,
      whatsappAutopostImage:image?publicWhatsAppAutopostImage(image):null,
      whatsappAutopostCaption:caption?.text||'',
      whatsappAutopostCaptionDirection:caption?.direction||'',
      whatsappAutopostProgress:progress,
      autopostAttention:attention,
    });
  }
  catch(error){
    console.error('Messenger automation read failed',error instanceof Error?error.name:'unknown');
    return json({error:'Не вдалося прочитати messenger automation стан.'},500);
  }
}

export async function POST(request:Request):Promise<Response>{
  const user=await getCurrentUser();
  if(!user)return json({error:'Потрібна авторизація.'},401);
  if(!sameOrigin(request))return json({error:'Недійсне джерело запиту.'},403);
  // Список оголошень пулу (до 500 текстів) більший за звичайний запит.
  const body=await readJsonObject(request,768*1024);
  if(body instanceof Response)return body;
  const now=Math.floor(Date.now()/1000);
  try{
    // «Пауза»/«Відновити роботу» runner: автопост усіх платформ і автопошук. Єдиний стан живе в Durable Object (без D1).
    if(body.action==='runner-pause'||body.action==='runner-resume'){
      const stub=env.OWNER_CHANNEL.get(env.OWNER_CHANNEL.idFromName(user.id));
      const response=await stub.fetch(new Request(`https://owner-channel/runner-pause?userId=${encodeURIComponent(user.id)}&action=${body.action==='runner-pause'?'pause':'resume'}`,{method:'POST'}));
      if(!response.ok)return json({error:'Не вдалося змінити стан runner. Спробуй ще раз.'},502);
      const result=await response.json().catch(()=>({})) as {runnerPaused?:{at:number;by:string}|null};
      return json({runnerPaused:result.runnerPaused??null});
    }
    if(body.action==='viber-safe-note'){
      return json({job:await createViberSafeNoteJob(env.DB,user.id,{
        requestKey:body.requestKey,advertisementId:body.advertisementId,language:body.language,
      },now)});
    }
    if(body.action==='cancel-viber-safe-note'){
      if(typeof body.jobId!=='string'||!body.jobId)throw new MessengerAutomationError('Viber safe-mode задача не вказана.');
      return json(await cancelViberSafeNoteJob(env.DB,user.id,body.jobId,now));
    }
    if(body.action==='save-whatsapp-autopost-caption'){
      let text:string;
      try{text=cleanWhatsAppAutopostCaption(body.text);}
      catch(error){throw new MessengerAutomationError(error instanceof Error?error.message:'Некоректний текст автопоста.');}
      const caption=text
        ? await saveWhatsAppAutopostCaption(env.DB,user.id,text,now,'shared',body.direction)
        : (await deleteWhatsAppAutopostCaption(env.DB,user.id),null);
      return json({caption:caption?.text||'',direction:caption?.direction||''});
    }
    if(body.action==='clear-whatsapp-autopost-caption'){
      await deleteWhatsAppAutopostCaption(env.DB,user.id);
      return json({caption:''});
    }
    if(body.action==='whatsapp-autopost'){
      const job=await createWhatsAppAutopostJob(env.DB,user.id,{
        requestKey:body.requestKey,chatId:body.chatId,advertisementId:body.advertisementId,language:body.language,caption:body.caption,
      },now,businessDate(now));
      await wakeOwnerChannelAutopost(user.id);
      return json({job});
    }
    if(body.action==='whatsapp-autopost-batch'){
      let caption:unknown=body.caption;
      if(body.caption!==undefined){
        let cleaned:string;
        try{cleaned=cleanWhatsAppAutopostCaption(body.caption);}
        catch(error){throw new MessengerAutomationError(error instanceof Error?error.message:'Некоректний текст автопоста.');}
        if(cleaned)await saveWhatsAppAutopostCaption(env.DB,user.id,cleaned,now);
        else await deleteWhatsAppAutopostCaption(env.DB,user.id);
        caption=cleaned;
      }
      const batch=await createWhatsAppAutopostBatch(env.DB,user.id,{limit:body.limit,caption,exclude:body.exclude,texts:body.texts},now,businessDate(now));
      if(batch.created>0)await wakeOwnerChannelAutopost(user.id,{platform:'whatsapp',perHour:cleanPerHour(body.perHour,true)});
      return json(batch);
    }
    // Viber-автопост: та сама черга задач, що й у WhatsApp, але чати Viber, без власного тексту й фото (їх дає нотатка
    // в «Мої нотатки»), виконує помічник на ПК оператора через runner.
    if(body.action==='autopost-recheck'){
      const platform=body.platform==='viber'||body.platform==='telegram'||body.platform==='whatsapp'?body.platform:null;
      if(!platform)throw new MessengerAutomationError('Невідома платформа.');
      await wakeOwnerChannelAutopost(user.id,undefined,platform);
      return json({ok:true});
    }
    // Темп посеред партії: DO одразу переставляє інтервал і час наступної відправки (без D1, лише будильник черги).
    if(body.action==='autopost-pace'){
      const platform=body.platform==='viber'||body.platform==='telegram'||body.platform==='whatsapp'?body.platform:null;
      if(!platform)throw new MessengerAutomationError('Невідома платформа.');
      await wakeOwnerChannelAutopost(user.id,{platform,perHour:cleanPerHour(body.perHour,platform!=='telegram')});
      return json({ok:true});
    }
    if(body.action==='viber-autopost-batch'){
      const batch=await createWhatsAppAutopostBatch(env.DB,user.id,{limit:body.limit,platform:'viber',exclude:body.exclude,texts:body.texts},now,businessDate(now));
      if(batch.created>0)await wakeOwnerChannelAutopost(user.id,{platform:'viber',perHour:cleanPerHour(body.perHour,true)});
      return json(batch);
    }
    // Telegram-автопост: та сама черга, але лише чати вибраного акаунта, публікації розставляє DO рівномірно (5, 10 чи 20 на годину).
    if(body.action==='telegram-autopost-batch'){
      const accountId=await resolveTelegramAccount(env.DB,user.id,typeof body.accountId==='string'?body.accountId:null,now);
      if(!accountId)throw new MessengerAutomationError('Додай або увімкни Telegram-акаунт.',409,'account_missing');
      const perHour=cleanPerHour(body.perHour,false);
      const batch=await createWhatsAppAutopostBatch(env.DB,user.id,{limit:body.limit,platform:'telegram',exclude:body.exclude,texts:body.texts,telegramAccountId:accountId},now,businessDate(now));
      if(batch.created>0)await wakeOwnerChannelAutopost(user.id,{platform:'telegram',perHour});
      return json(batch);
    }
    // Пул текстових оголошень: зберегти розібраний у браузері список («Замінити» архівує попередній, «Додати» дописує).
    if(body.action==='telegram-pool-save'){
      const mode=body.mode==='add'?'add':'replace';
      const result=await savePool(env.DB,user.id,{mode,items:body.items},now,businessDate(now));
      if(result.saved===0&&mode==='replace')throw new MessengerAutomationError('У списку немає жодного оголошення, яке можна зберегти. Попередній пул лишився без змін.',409,'pool_empty_input');
      return json({result,pool:await readPoolForUi(env.DB,user.id,businessDate(now))});
    }
    // Що публікувати в Telegram: пул оголошень чи власне фото й текст. Режим один для всіх акаунтів; недоступний, коли в обраного режиму немає матеріалу.
    if(body.action==='telegram-source'){
      const mode=body.mode==='own'?'own':body.mode==='pool'?'pool':body.mode==='library'?'library':null;
      if(!mode)throw new MessengerAutomationError('Невідомий режим.');
      if(mode==='pool'&&(await readActivePool(env.DB,user.id)).length===0)throw new MessengerAutomationError('Пул оголошень порожній: спершу встав список.',409,'pool_empty');
      if(mode==='own'&&!await ownMaterialAvailable(env.DB,user.id,Boolean((await readWhatsAppAutopostCaption(env.DB,user.id,'telegram'))?.text)))throw new MessengerAutomationError('Немає власного тексту й оголошень у Бібліотеці: спершу додай текст.',409,'own_empty');
      await saveSource(env.DB,user.id,mode,now);
      return json({ok:true,mode});
    }
    // Що публікувати у Viber і WhatsApp: оголошення Бібліотеки чи власне фото й текст (режим спільний для двох платформ). Порожній вибір режиму не забороняє: запуск партії пояснить.
    if(body.action==='autopost-source'){
      const mode=body.mode==='library'?'library':body.mode==='own'?'own':body.mode==='pool'?'pool':null;
      if(!mode)throw new MessengerAutomationError('Невідомий режим.');
      if(mode==='pool'&&(await readActivePool(env.DB,user.id)).length===0)throw new MessengerAutomationError('Пул оголошень порожній: спершу встав список.',409,'pool_empty');
      await saveSharedSource(env.DB,user.id,mode,now);
      return json({ok:true,mode});
    }
    // Спільний вибір оголошень Бібліотеки для Viber, WhatsApp і Telegram: лише наявні неархівні оголошення, до 100.
    if(body.action==='autopost-ads-save'){
      const wanted=Array.isArray(body.ids)?body.ids.filter((id:unknown):id is string=>typeof id==='string'&&id.length>0&&id.length<=100):[];
      const known=new Set<string>();
      for(const platform of ['whatsapp','viber','telegram'] as const)for(const ad of await readLibraryAds(env.DB,user.id,platform))known.add(ad.id);
      const ids=[...new Set(wanted)].filter(id=>known.has(id)).slice(0,100);
      await saveSelectedAdIds(env.DB,user.id,ids,now);
      return json({ok:true,ids});
    }
    // Що піде в чати партії в режимі Бібліотеки (будь-яка платформа): те саме відбір і розподіл, що в запуску; нічого не створює.
    if(body.action==='autopost-library-preview'){
      const platform=cleanAutopostPlatform(body.platform);
      const accountId=platform==='telegram'?await resolveTelegramAccount(env.DB,user.id,typeof body.accountId==='string'?body.accountId:null,now):null;
      if(platform==='telegram'&&!accountId)throw new MessengerAutomationError('Додай або увімкни Telegram-акаунт.',409,'account_missing');
      return json({preview:await previewLibraryAds(env.DB,user.id,{platform,limit:body.limit,exclude:body.exclude,telegramAccountId:accountId},now,businessDate(now))});
    }
    // Що піде в чати партії Telegram і який текст кожному підібрано: перегляд до запуску, нічого не створює.
    if(body.action==='telegram-pool-preview'){
      // Пул оголошень з 3.24.148 і для WhatsApp та Viber: `platform` у тілі, без нього — Telegram.
      const platform=body.platform===undefined?'telegram':cleanAutopostPlatform(body.platform);
      const accountId=platform==='telegram'?await resolveTelegramAccount(env.DB,user.id,typeof body.accountId==='string'?body.accountId:null,now):null;
      if(platform==='telegram'&&!accountId)throw new MessengerAutomationError('Додай або увімкни Telegram-акаунт.',409,'account_missing');
      return json({preview:await previewTelegramPool(env.DB,user.id,{limit:body.limit,exclude:body.exclude,texts:body.texts,telegramAccountId:accountId,platform},now,businessDate(now))});
    }
    if(body.action==='cancel-telegram-autopost-batch'){
      const result=await cancelWhatsAppAutopostBatch(env.DB,user.id,businessDate(now),now,'telegram');
      await wakeOwnerChannelAutopost(user.id);
      return json({...result,progress:await readWhatsAppAutopostProgress(env.DB,user.id,businessDate(now),'telegram')});
    }
    if(body.action==='reset-telegram-autopost'){
      const result=await resetWhatsAppAutopostQueue(env.DB,user.id,businessDate(now),'telegram');
      await wakeOwnerChannelAutopost(user.id);
      return json({...result,progress:await readWhatsAppAutopostProgress(env.DB,user.id,businessDate(now),'telegram')});
    }
    // Власні фото й текст Telegram (окремі від WhatsApp і Viber). З фото підпис до 1024 символів, без фото текст до 4096; довший не зберігається.
    if(body.action==='save-telegram-autopost-caption'){
      let text:string;
      try{text=cleanWhatsAppAutopostCaption(body.text);}
      catch(error){throw new MessengerAutomationError(error instanceof Error?error.message:'Некоректний текст автопоста.');}
      const hasPhoto=Boolean(await readWhatsAppAutopostImage(env.DB,user.id,false,'telegram'));
      const limit=hasPhoto?TELEGRAM_PHOTO_CAPTION_LIMIT:TELEGRAM_TEXT_LIMIT;
      if(textLength(text)>limit)throw new MessengerAutomationError(hasPhoto?`Підпис до фото в Telegram — до ${limit} символів, а в тексті ${textLength(text)}. Скороти текст або прибери фото.`:`Текст у Telegram — до ${limit} символів, а в тексті ${textLength(text)}.`,409,'too_long');
      const caption=text?await saveWhatsAppAutopostCaption(env.DB,user.id,text,now,'telegram',body.direction):(await deleteWhatsAppAutopostCaption(env.DB,user.id,'telegram'),null);
      return json({caption:caption?.text||'',direction:caption?.direction||''});
    }
    if(body.action==='clear-telegram-autopost-caption'){
      await deleteWhatsAppAutopostCaption(env.DB,user.id,'telegram');
      return json({caption:''});
    }
    // «Взяти з WhatsApp/Viber»: копія їхніх фото й тексту в Telegram. Вихід за ліміт підпису до фото не обрізаємо, а пояснюємо.
    if(body.action==='copy-telegram-material-from-shared'){
      const [image,caption]=await Promise.all([readWhatsAppAutopostImage(env.DB,user.id,true,'shared'),readWhatsAppAutopostCaption(env.DB,user.id,'shared')]);
      if(!image&&!caption)throw new MessengerAutomationError('У WhatsApp і Viber ще немає ні фото, ні власного тексту.',409,'nothing_to_copy');
      const text=caption?.text||'';
      if(image&&textLength(text)>TELEGRAM_PHOTO_CAPTION_LIMIT)throw new MessengerAutomationError(`Текст WhatsApp і Viber (${textLength(text)} символів) задовгий для підпису до фото в Telegram (до ${TELEGRAM_PHOTO_CAPTION_LIMIT}). Скороти його там або напиши окремий текст тут.`,409,'too_long');
      if(!image&&textLength(text)>TELEGRAM_TEXT_LIMIT)throw new MessengerAutomationError(`Текст довший за ліміт Telegram (${TELEGRAM_TEXT_LIMIT}).`,409,'too_long');
      let savedImage=null;
      if(image){
        const binary=atob(image.base64);
        const bytes=new Uint8Array(binary.length);
        for(let index=0;index<binary.length;index+=1)bytes[index]=binary.charCodeAt(index);
        savedImage=await saveWhatsAppAutopostImage(env.DB,user.id,{fileName:image.fileName,contentType:image.contentType,bytes},now,'telegram');
      }else await deleteWhatsAppAutopostImage(env.DB,user.id,'telegram');
      if(text)await saveWhatsAppAutopostCaption(env.DB,user.id,text,now,'telegram',caption?.direction??'');
      else await deleteWhatsAppAutopostCaption(env.DB,user.id,'telegram');
      return json({image:savedImage,caption:text,direction:caption?.direction||''});
    }
    // Кнопка «Знайти гілки»: прохід по чатах, про які невідомо, чи є в них гілки, і по чатах, що чекають вибору гілки (оновити список).
    // Проходи не займають вікон «N на годину» й не рахуються спробами.
    if(body.action==='telegram-scan-threads'){
      // «Перевірити гілки ще раз» у профілі чату: перевіряє той акаунт, до якого чат належить (профіль не знає вибраного зверху).
      const ownerAccount=typeof body.chatId==='string'&&body.chatId.trim()
        ? (await env.DB.prepare(`SELECT telegram_account_id AS id FROM chats WHERE id=?1 AND user_id=?2 AND platform='telegram' LIMIT 1`).bind(body.chatId.trim(),user.id).first<{id:string|null}>())?.id||null
        : null;
      const accountId=await resolveTelegramAccount(env.DB,user.id,ownerAccount||(typeof body.accountId==='string'?body.accountId:null),now);
      if(!accountId)throw new MessengerAutomationError('Додай або увімкни Telegram-акаунт.',409,'account_missing');
      // «Перевірити гілки ще раз» у рядку чату: прохід лише для цього чату (разом із форумами, де вибрано гілку).
      const oneChat=typeof body.chatId==='string'?body.chatId.trim():'';
      let result:{created:number;skipped:number};
      let scanJobId='';
      let reason='';
      if(Array.isArray(body.chatIds)){
        // Блок «Обери гілку»: прохід для кількох чатів одним запитом (збій гілки сьогодні, форум без списку). Лише чати вибраного акаунта.
        result={created:0,skipped:0};
        for(const id of body.chatIds.filter((value):value is string=>typeof value==='string'&&value.length>0).slice(0,50)){
          try{await createTelegramScanJob(env.DB,user.id,id,accountId,now,businessDate(now),null);result.created+=1;}
          catch(error){
            if(!(error instanceof MessengerAutomationError&&[404,409].includes(error.status)))throw error;
            result.skipped+=1;
          }
        }
      }else if(oneChat){
        try{scanJobId=(await createTelegramScanJob(env.DB,user.id,oneChat,accountId,now,businessDate(now),null)).id;result={created:1,skipped:0};}
        catch(error){
          if(!(error instanceof MessengerAutomationError&&[404,409].includes(error.status)))throw error;
          result={created:0,skipped:1};
          reason=error.message;
          // Перевірка цього чату вже поставлена: це не відмова, а та сама задача, результат якої чекає профіль.
          if(error.code==='already_queued')scanJobId=await readActiveTelegramScanJobId(env.DB,user.id,oneChat,businessDate(now))||'';
        }
      }else result=await createTelegramScanBatch(env.DB,user.id,accountId,now,businessDate(now));
      if(result.created>0)await wakeOwnerChannelAutopost(user.id);
      return json({...result,...(scanJobId?{jobId:scanJobId}:{}),...(reason?{reason}:{})});
    }
    // Власник вибрав гілку форуму (або прибрав вибір). Якщо чат сьогодні чекав саме гілки, він одразу стає в чергу.
    if(body.action==='telegram-choose-thread'){
      const chatId=typeof body.chatId==='string'?body.chatId:'';
      if(!chatId)throw new MessengerAutomationError('Чат не вказано.');
      const state=await chooseTelegramThread(env.DB,user.id,chatId,body.threadIds??body.threadId);
      let queued=false;
      let running=false;
      if(state.thread){
        const date=businessDate(now);
        // Рішення за цим чатом, що чекали на гілку (форум без гілки, збій вікна фото чи поля), закриваються: нову задачу ставить сам вибір, а не «Спробувати ще».
        const waiting=await env.DB.prepare(`SELECT id FROM whatsapp_autopost_jobs
          WHERE user_id=?1 AND chat_id=?2 AND outcome IN ('needs_decision','needs_thread') AND published_on=?3`).bind(user.id,chatId,date).all<{id:string}>();
        for(const job of waiting.results||[])await resolveAutopostDecision(env.DB,user.id,{jobId:job.id,decision:'retry'},now);
        // Партія йде: чат додається в її кінець. Партії немає: він просто «Готовий» і піде з наступним запуском.
        const added=await addChatToRunningBatch(env.DB,user.id,chatId,body.batchId,now,date);
        queued=added.queued;
        running=added.reason!=='no_batch';
        if(queued)await wakeOwnerChannelAutopost(user.id);
      }
      return json({ok:true,thread:state.thread,threads:state.threads,queued,running});
    }
    // «Пропустити сьогодні» в блоці «Обери гілку»: чат відкладається до завтра, а його сьогоднішні рішення закриваються (в «Потребують рішення» він не повертається).
    if(body.action==='telegram-skip-thread'){
      const chatId=typeof body.chatId==='string'?body.chatId.trim():'';
      if(!chatId)throw new MessengerAutomationError('Чат не вказано.');
      const date=businessDate(now);
      const skipped=await skipChatUntilTomorrow(env.DB,user.id,chatId,now);
      if(!skipped)throw new MessengerAutomationError('Чат уже не в черзі публікації. Оновіть список.',409,'not_available');
      await env.DB.prepare(`UPDATE whatsapp_autopost_jobs SET outcome='resolved',updated_at=?1 WHERE user_id=?2 AND chat_id=?3 AND published_on=?4 AND outcome IN ('needs_decision','needs_thread')`).bind(now,user.id,chatId,date).run();
      return json({ok:true,snoozedUntil:tomorrowStart(now)});
    }
    // Прив'язка акаунта Work OS до акаунта, залогіненого в Telegram Web runner: id приходить зі стану runner, оператор підтверджує кнопкою.
    if(body.action==='telegram-bind-account'){
      const accountId=await resolveTelegramAccount(env.DB,user.id,typeof body.accountId==='string'?body.accountId:null,now);
      if(!accountId)throw new MessengerAutomationError('Додай або увімкни Telegram-акаунт.',409,'account_missing');
      if(body.unbind===true){await unbindTelegramWebAccount(env.DB,user.id,accountId,now);await wakeOwnerChannelAutopost(user.id);return json({ok:true,bound:false});}
      await bindTelegramWebAccount(env.DB,user.id,accountId,body.webUserId,now);
      await wakeOwnerChannelAutopost(user.id);
      return json({ok:true,bound:true});
    }
    if(body.action==='cancel-viber-autopost-batch'){
      const result=await cancelWhatsAppAutopostBatch(env.DB,user.id,businessDate(now),now,'viber');
      await wakeOwnerChannelAutopost(user.id);
      return json({...result,progress:await readWhatsAppAutopostProgress(env.DB,user.id,businessDate(now),'viber')});
    }
    if(body.action==='reset-viber-autopost'){
      const result=await resetWhatsAppAutopostQueue(env.DB,user.id,businessDate(now),'viber');
      await wakeOwnerChannelAutopost(user.id);
      return json({...result,progress:await readWhatsAppAutopostProgress(env.DB,user.id,businessDate(now),'viber')});
    }
    // Рішення власника зі списку «Потребують рішення»: в архів, відкласти на завтра, спробувати ще раз або «перевірити» (лише
    // відкрити чат і подивитись, чи повідомлення вже є). Те саме для групи чатів одним запитом (`jobIds`).
    if(body.action==='resolve-autopost-decision'||body.action==='resolve-autopost-decisions'){
      const decision=['archive','snooze','retry','retry_nophoto','check','rename'].includes(String(body.decision))?body.decision as AutopostDecision:null;
      const bulk=body.action==='resolve-autopost-decisions';
      const jobIds=bulk?(Array.isArray(body.jobIds)?body.jobIds.filter((id):id is string=>typeof id==='string'&&id.length>0):[]):(typeof body.jobId==='string'&&body.jobId?[body.jobId]:[]);
      if(!jobIds.length||!decision)throw new MessengerAutomationError('Не вказано чат або рішення.');
      const date=businessDate(now);
      const days=(SNOOZE_CHOICES as readonly number[]).includes(Number(body.days))?Number(body.days):1;
      let resolved:Array<{jobId:string;chatId:string}>;
      const single=!bulk;
      if(bulk)// Масовий повтор лише там, де дубля бути не може: збій до «Надіслати» або перевірка показала, що повідомлення немає.
        resolved=(await resolveAutopostDecisions(env.DB,user.id,{jobIds,decision,requireSimilar:decision==='rename',requireSafe:decision==='retry'||decision==='retry_nophoto',days},now)).resolved;
      else{
        const one=await resolveAutopostDecision(env.DB,user.id,{jobId:jobIds[0],decision,days},now);
        if(!one.ok)throw new MessengerAutomationError(one.error,409);
        resolved=[{jobId:jobIds[0],chatId:one.chatId}];
      }
      // Чат, для якого нову задачу не вдалося поставити (немає вільного тексту пулу, чат уже змінився), лишається в «Для публікації» і піде в наступну партію.
      let failedToQueue=0;
      const queue=async(make:()=>Promise<unknown>)=>{
        try{await make();}
        catch(error){if(error instanceof MessengerAutomationError&&!single)failedToQueue+=1;else throw error;}
      };
      if(decision==='retry'||decision==='rename'){
        for(const item of resolved){
          const platformRow=await env.DB.prepare(`SELECT platform FROM chats WHERE id=?1 AND user_id=?2 LIMIT 1`).bind(item.chatId,user.id).first<{platform:string}>();
          await queue(()=>createWhatsAppAutopostJob(env.DB,user.id,{requestKey:`retry_${crypto.randomUUID()}`,chatId:item.chatId,platform:platformRow?.platform},now,date));
        }
      }
      // Той самий текст, але без фото (лише на цей раз; налаштування фото не змінюються).
      if(decision==='retry_nophoto')for(const item of resolved)await queue(()=>createTelegramNoPhotoJob(env.DB,user.id,item.jobId,now,date));
      if(decision==='check'){
        for(const item of resolved)await createAutopostVerifyJob(env.DB,user.id,item.jobId,now,date);
      }
      if(decision==='retry'||decision==='retry_nophoto'||decision==='check'||decision==='rename')await wakeOwnerChannelAutopost(user.id);
      const platform=cleanAutopostPlatform(body.platform);
      const [progress,attention]=await Promise.all([
        readWhatsAppAutopostProgress(env.DB,user.id,date,platform),
        readAutopostAttention(env.DB,user.id,platform,date),
      ]);
      return json({ok:true,resolved:resolved.length,...(failedToQueue?{failedToQueue}:{}),progress,autopostAttention:attention,...(decision==='snooze'?{snoozedUntil:snoozeDeadlineDays(now,days)}:{})});
    }
    if(body.action==='cancel-whatsapp-autopost'){
      if(typeof body.jobId!=='string'||!body.jobId)throw new MessengerAutomationError('WhatsApp autopost задача не вказана.');
      const result=await cancelWhatsAppAutopostJob(env.DB,user.id,body.jobId,now);
      await wakeOwnerChannelAutopost(user.id);
      return json(result);
    }
    // «Зупинити» в діалозі автопоста: усе, що ще не відправлено, скасовується одним запитом. Задача, яку
    // runner уже тримає в роботі, теж переходить у cancelled — підтверджена відправка дійде, але нових
    // задач він більше не отримає.
    if(body.action==='cancel-whatsapp-autopost-batch'){
      const result=await cancelWhatsAppAutopostBatch(env.DB,user.id,businessDate(now),now);
      await wakeOwnerChannelAutopost(user.id);
      return json({...result,progress:await readWhatsAppAutopostProgress(env.DB,user.id,businessDate(now))});
    }
    // «Скинути»: прибрати сьогоднішню чергу повністю, щоб наступний запуск почався з початку.
    if(body.action==='reset-whatsapp-autopost'){
      const result=await resetWhatsAppAutopostQueue(env.DB,user.id,businessDate(now));
      await wakeOwnerChannelAutopost(user.id);
      return json({...result,progress:await readWhatsAppAutopostProgress(env.DB,user.id,businessDate(now))});
    }
    throw new MessengerAutomationError('Невідома messenger automation дія.');
  }catch(error){
    if(error instanceof MessengerAutomationError||error instanceof TelegramAutopostError)return json({error:error.message},error.status);
    console.error('Messenger automation action failed',error instanceof Error?error.name:'unknown');
    return json({error:'Messenger automation операцію не завершено.'},500);
  }
}
