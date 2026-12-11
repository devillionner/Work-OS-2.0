// Розпізнавання тексту українською для Viber Desktop (3.24.11): Tesseract 5 у WebAssembly (tesseract.js-core 6.1.2, Apache-2.0)
// з мовами ukr+eng (@tesseract.js-data/ukr і /eng 1.0.0, модель 4.0.0_best_int, MIT). Windows.Media.Ocr української не має зовсім,
// а російську мову в Windows власник ставити не хоче (2026-11-30). Залежностей npm немає: чотири файли (≈ 8 МБ) runner один раз
// качає в ocrDir() з CDN і звіряє SHA-256 (суми звірено з npm-цілісністю sha512 пакетів 2026-11-30). Файл, що не збігся, не використовується.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { ocrDir } from './paths.mjs';

const CORE = 'https://cdn.jsdelivr.net/npm/tesseract.js-core@6.1.2';
const CORE_ALT = 'https://unpkg.com/tesseract.js-core@6.1.2';
const DATA = (lang) => [`https://cdn.jsdelivr.net/npm/@tesseract.js-data/${lang}@1.0.0/4.0.0_best_int/${lang}.traineddata.gz`, `https://unpkg.com/@tesseract.js-data/${lang}@1.0.0/4.0.0_best_int/${lang}.traineddata.gz`];
const FILES = [
  { name: 'tesseract-core-simd-lstm.js', urls: [`${CORE}/tesseract-core-simd-lstm.js`, `${CORE_ALT}/tesseract-core-simd-lstm.js`], sha256: 'be3504705d7111d1d1f3f7f9dff326c26d334031ede36e31c4d3cf883027e982' },
  { name: 'tesseract-core-simd-lstm.wasm', urls: [`${CORE}/tesseract-core-simd-lstm.wasm`, `${CORE_ALT}/tesseract-core-simd-lstm.wasm`], sha256: '187d76742dfc0d8929f0b49a619f145bb6370730776c7bd0d3e20c6b2098808d' },
  { name: 'ukr.traineddata.gz', urls: DATA('ukr'), sha256: 'ea2789a0ad99ff84bfd252a7410a1e8661a7bc5acaa41573d23b54b71446aa4c' },
  { name: 'eng.traineddata.gz', urls: DATA('eng'), sha256: '45b4cb346724ac1774f1c36f42f182b887bcdb28ebe63e6fff90ac41f3fcff91' },
];
export const TESSERACT_LANGS = 'ukr+eng';

const sha256File = (file) => new Promise((resolve, reject) => {
  const hash = createHash('sha256');
  createReadStream(file).on('data', (chunk) => hash.update(chunk)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
});

let verified = false;
let installing = null;
let lastFailureAt = 0;

/** Чи всі файли на місці й з правильними сумами (перевіряється раз за життя процесу). */
async function filesReady() {
  if (verified) return true;
  const dir = ocrDir();
  for (const item of FILES) {
    const file = join(dir, item.name);
    if (!existsSync(file) || (await sha256File(file)) !== item.sha256) return false;
  }
  verified = true;
  return true;
}

/** Чи Tesseract уже на місці (для перевірки готовності; нічого не качає). */
export async function tesseractReady() { return filesReady(); }

async function download(item, dir) {
  const file = join(dir, item.name);
  if (existsSync(file) && (await sha256File(file)) === item.sha256) return;
  let lastError = '';
  for (const url of item.urls) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!response.ok) { lastError = `${url}: HTTP ${response.status}`; continue; }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (createHash('sha256').update(bytes).digest('hex') !== item.sha256) { lastError = `${url}: сума SHA-256 не збіглась`; continue; }
      writeFileSync(`${file}.part`, bytes);
      renameSync(`${file}.part`, file);
      return;
    } catch (error) { lastError = `${url}: ${error instanceof Error ? error.message : String(error)}`; }
  }
  throw new Error(`${item.name}: ${lastError}`);
}

/**
 * Качає відсутні файли Tesseract (один раз; після збою — не частіше за раз на 10 хв). Повертає true, коли все готово.
 * @param {{log?: (line: string) => void}} [options]
 */
export async function ensureTesseract({ log = () => {} } = {}) {
  if (await filesReady()) return true;
  if (installing) return installing;
  if (Date.now() - lastFailureAt < 10 * 60_000) return false;
  installing = (async () => {
    const dir = ocrDir();
    try {
      mkdirSync(dir, { recursive: true });
      log('Tesseract (розпізнавання тексту українською для Viber): завантажую ≈ 8 МБ…');
      for (const item of FILES) await download(item, dir);
      const ok = await filesReady();
      log(ok ? 'Tesseract готовий.' : 'Tesseract: файли не пройшли перевірку.');
      return ok;
    } catch (error) {
      lastFailureAt = Date.now();
      log(`Tesseract не завантажився: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    } finally { installing = null; }
  })();
  return installing;
}

let enginePromise = null;

/** Один рушій на процес runner: ядро WebAssembly й мови вантажаться раз (≈ 100 мс після першого разу). */
function engine() {
  if (!enginePromise) {
    enginePromise = (async () => {
      const dir = ocrDir();
      const require = createRequire(import.meta.url);
      const factory = require(join(dir, 'tesseract-core-simd-lstm.js'));
      const core = await factory({ locateFile: (name) => join(dir, name), print: () => {}, printErr: () => {} });
      for (const lang of TESSERACT_LANGS.split('+')) core.FS.writeFile(`/${lang}.traineddata`, gunzipSync(readFileSync(join(dir, `${lang}.traineddata.gz`))));
      const api = new core.TessBaseAPI();
      if (api.Init('/', TESSERACT_LANGS) !== 0) throw new Error('Tesseract Init не вдався');
      // Назви чатів: пробіли між словами важливі для порівняння за словами.
      api.SetVariable('preserve_interword_spaces', '1');
      return { core, api };
    })();
    enginePromise.catch(() => { enginePromise = null; });
  }
  return enginePromise;
}

/**
 * Розпізнає PNG-файл (підготовлену смугу з viber-vision.ps1 crops). Режим 6 — блок тексту (рядок назви чи кілька рядків вікна вступу).
 * @param {string} file
 * @returns {Promise<{text: string, lines: string[]}>}
 */
export async function recognizeFile(file, psm = 6) {
  const { core, api } = await engine();
  core.FS.writeFile('/input', readFileSync(file));
  api.SetPageSegMode(psm);
  api.SetImageFile(0, 0);
  const text = String(api.GetUTF8Text() || '').trim();
  try { core.FS.unlink('/input'); } catch { /* немає — нічого */ }
  return { text, lines: text.split('\n').map((line) => line.trim()).filter(Boolean) };
}

