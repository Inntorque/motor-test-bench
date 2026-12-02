import {access, chmod, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync, spawnSync} from 'node:child_process';

if (process.platform !== 'linux') throw new Error('此安装入口仅用于 Linux');
const root = dirname(fileURLToPath(import.meta.url));
const source = resolve(root, `../artifacts/InntorqueBench-linux-${process.arch}`);
const destination = resolve(homedir(), '.local/opt/inntorque-bench');
const activeFile = resolve(destination, 'active.json');
let active;
try {
  active = JSON.parse(await readFile(activeFile, 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

if (active !== undefined) {
  if (process.argv[2] !== '--portable-lock-held') {
    const result = spawnSync('flock', ['-n', '-E', '75', resolve(destination, '.launcher.lock'),
      process.execPath, fileURLToPath(import.meta.url), '--portable-lock-held'], {stdio: 'inherit'});
    if (result.error) throw result.error;
    if (result.status === 75) throw new Error('请先退出桌面测功机，再执行本机更新');
    process.exitCode = result.status ?? 1;
  } else {
    await installPortable();
  }
} else {
  await installStandalone();
}

async function installPortable() {
  if (!/^\d+\.\d+\.\d+$/.test(active?.version) || active.pending) {
    throw new Error('便携安装的活动版本无效或尚未完成启动确认');
  }
  for (const name of ['pending.json', 'rollback.json']) {
    try {
      await access(resolve(destination, 'updates', name));
      throw new Error('存在待处理的便携更新，请先从桌面启动完成更新');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  const versionDir = resolve(destination, 'versions', active.version);
  const parent = resolve(versionDir, 'resources');
  const installedApp = resolve(parent, 'app');
  const previous = resolve(parent, '.previous-local-app');
  const builtApp = resolve(source, 'resources/app');
  const built = JSON.parse(await readFile(resolve(builtApp, 'package.json'), 'utf8'));
  const [builtRuntime, installedRuntime] = await Promise.all([source, versionDir].map(dir => readFile(resolve(dir, 'version'), 'utf8')));
  if (built.version !== active.version || builtRuntime.trim() !== installedRuntime.trim()) {
    throw new Error('本机构建与活动应用版本或 Electron 版本不同，请通过签名便携包更新');
  }
  try {
    await access(installedApp);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await rename(previous, installedApp);
  }
  const installed = JSON.parse(await readFile(resolve(installedApp, 'package.json'), 'utf8'));
  if (installed.version !== active.version) throw new Error('安装资源与活动版本不一致');

  const work = await mkdtemp(resolve(parent, '.install-'));
  const next = resolve(work, 'next');
  try {
    await cp(builtApp, next, {recursive: true});
    await rm(previous, {recursive: true, force: true});
    await rename(installedApp, previous);
    try {
      await rename(next, installedApp);
    } catch (error) {
      await rename(previous, installedApp);
      throw error;
    }
  } finally {
    await rm(work, {recursive: true, force: true});
  }
  console.log(`已更新桌面入口使用的便携版资源：${installedApp}`);
}

async function installStandalone() {
  await mkdir(destination, {recursive: true});
  await cp(source, destination, {recursive: true});
  const sandbox = resolve(destination, 'chrome-sandbox');
  execFileSync('sudo', ['-n', 'chown', 'root:root', sandbox], {stdio: 'inherit'});
  execFileSync('sudo', ['-n', 'chmod', '4755', sandbox], {stdio: 'inherit'});
  const shortcut = `[Desktop Entry]\nType=Application\nName=Inntorque 测功机\nComment=电机与制动器加载试验上位机\nExec="${destination}/启动测功机.sh"\nIcon=${destination}/resources/app/icon.png\nTerminal=false\nCategories=Science;Engineering;\nStartupNotify=true\nStartupWMClass=InntorqueBench\n`;
  const applications = resolve(homedir(), '.local/share/applications');
  const desktop = execFileSync('xdg-user-dir', ['DESKTOP'], {encoding: 'utf8'}).trim();
  await mkdir(applications, {recursive: true});
  for (const file of [resolve(applications, 'inntorque-bench.desktop'), resolve(desktop, 'Inntorque 测功机.desktop')]) {
    await writeFile(file, shortcut);
    await chmod(file, 0o755);
  }
  execFileSync('gio', ['set', resolve(desktop, 'Inntorque 测功机.desktop'), 'metadata::trusted', 'true']);
  console.log(`已安装：${destination}\n桌面快捷方式：${desktop}/Inntorque 测功机.desktop`);
}
