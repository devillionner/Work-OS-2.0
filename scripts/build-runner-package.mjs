// Пакет runner для встановлення й автооновлення з сайту: лише файли runner (без коду сайту, документації й міграцій) того самого збирання, що й сайт.
// Кладе в public/runner/: runner.tar.gz, runner.sha256 (SHA-256) і manifest.json; vinext копіює public/ у збірку, тож пакет віддає той самий воркер.
// Склад визначається самим кодом: вхідний файл runner і все, що він імпортує (відносні імпорти), плюс фіксований перелік службових файлів.
// Збірка детермінована (порядок імен, mtime=0, власник 0, gzip -n): той самий код дає ту саму суму.
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const entry = 'scripts/chat-discovery-runner.mjs';
// Службові файли, яких не видно в імпортах: запуск, трей, обробники посилань, інсталятор, діалог пароля, лікар середовища, версія.
const EXTRA = [
  'scripts/whatsapp-runner.sh', 'scripts/work-os-runner-tray.py', 'scripts/work-os-runner-launch.sh', 'scripts/work-os-waydroid-show.sh', 'scripts/work-os-hide-waydroid-icons.sh',
  'scripts/install-whatsapp-runner-autostart.sh', 'scripts/install-runner.sh', 'scripts/runner-doctor.mjs', 'scripts/work-os-runner-dialog.py',
  // Windows (3.21.0): лаунчер браузера й runner, трей і інсталятор на PowerShell 5.1 (UTF-8 з BOM).
  'scripts/platform/windows-launch.mjs', 'scripts/platform/runner-standby.mjs', 'scripts/windows/work-os-runner-tray.ps1', 'scripts/windows/install.ps1', 'scripts/windows/viber-uia.ps1', 'scripts/windows/viber-vision.ps1', 'scripts/windows/viber-dialog.ps1', 'scripts/windows/viber-host.ps1', 'scripts/windows/viber-mute.ps1',
  'lib/app-meta.ts',
];
const IMPORT_RE = /(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g;
const WINDOWS = process.platform === 'win32';
// Шляхи в пакеті й маніфесті завжди з «/», навіть коли збираємо на Windows.
const toPosix = (rel) => rel.replace(/\\/g, '/');
// На Windows GNU tar, gzip і sh лежать у Git for Windows (usr\bin), а шлях C:\… для них — /c/….
const shellPath = (path) => (WINDOWS ? toPosix(path).replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`) : path);
function shellEnv() {
  if (!WINDOWS) return process.env;
  const gitUsrBin = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'usr', 'bin');
  if (!existsSync(join(gitUsrBin, 'sh.exe'))) throw new Error('на Windows потрібен Git for Windows (sh, GNU tar і gzip у Git\\usr\\bin)');
  return { ...process.env, PATH: `${gitUsrBin};${process.env.PATH ?? process.env.Path ?? ''}` };
}

export function collectRunnerFiles() {
  const seen = new Set();
  const visit = (rel) => {
    if (seen.has(rel)) return;
    if (!existsSync(join(root, rel))) throw new Error(`немає файлу runner: ${rel}`);
    seen.add(rel);
    if (!/\.(mjs|js|ts)$/.test(rel)) return;
    const text = readFileSync(join(root, rel), 'utf8');
    for (const match of text.matchAll(IMPORT_RE)) visit(toPosix(normalize(join(dirname(rel), match[1]))));
  };
  visit(entry);
  for (const rel of EXTRA) visit(rel);
  return [...seen].sort();
}

export function buildRunnerPackage(outDir = join(root, 'public', 'runner')) {
  const files = collectRunnerFiles();
  // Windows PowerShell вважає типографські лапки й апостроф (‘ ’ ‚ ‛ “ ” „) лапками: «зв’язку» в рядку в одинарних лапках рве розбір,
  // і весь скрипт не запускається (10.12: трей 3.24.46 після оновлення не стартував). Поза коментарями вони заборонені.
  for (const rel of files.filter((name) => name.endsWith('.ps1'))) {
    readFileSync(join(root, rel), 'utf8').split('\n').forEach((line, index) => {
      const code = line.replace(/^\s*#.*/, '');
      if (/[‘-„]/.test(code)) throw new Error(`${rel}:${index + 1}: типографська лапка чи апостроф у коді PowerShell — заміни на ʼ (U+02BC) або перефразуй`);
    });
  }
  const version = /APP_VERSION\s*=\s*'([^']+)'/.exec(readFileSync(join(root, 'lib/app-meta.ts'), 'utf8'))?.[1];
  if (!version) throw new Error('не знайшов APP_VERSION у lib/app-meta.ts');
  const stage = mkdtempSync(join(tmpdir(), 'wos-runner-pack-'));
  try {
    for (const rel of files) {
      const target = join(stage, rel);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(root, rel), target);
      // На Windows режими файлів не передаються: скрипти для Linux у пакеті мусять лишитися виконуваними.
      chmodSync(target, WINDOWS && /\.(sh|py)$/.test(rel) ? 0o755 : statSync(join(root, rel)).mode & 0o755 | 0o644);
    }
    writeFileSync(join(stage, 'RUNNER-PACKAGE.json'), JSON.stringify({ version, files }));
    mkdirSync(outDir, { recursive: true });
    const archive = join(outDir, 'runner.tar.gz');
    const pack = spawnSync('sh', ['-c', `tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -cf - -C "${shellPath(stage)}" . | gzip -n -9 > "${shellPath(archive)}"`], { stdio: ['ignore', 'inherit', 'inherit'], env: shellEnv() });
    if (pack.status !== 0) throw new Error('не вдалося зібрати пакет (потрібен GNU tar і gzip)');
    const data = readFileSync(archive);
    const sha256 = createHash('sha256').update(data).digest('hex');
    writeFileSync(join(outDir, 'runner.sha256'), `${sha256}  runner.tar.gz\n`);
    writeFileSync(join(outDir, 'manifest.json'), JSON.stringify({ version, size: data.length, sha256, files: files.length }));
    return { version, size: data.length, sha256, files };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = buildRunnerPackage();
  console.log(`Пакет runner ${result.version}: ${result.files.length} файлів, ${(result.size / 1024).toFixed(0)} КБ, sha256 ${result.sha256.slice(0, 12)}…`);
}
