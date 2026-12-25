import { execFile, spawn } from 'node:child_process';
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { randomToken } from './auth.js';

const execute = promisify(execFile);
const xrdpBinary = '/usr/sbin/xrdp';
const xpropBinary = '/usr/bin/xprop';
const ignoredWindowClasses = new Set([
  'mate-panel', 'desktop_window', 'mate-screensaver',
  'polkit-mate-authentication-agent-1', 'flameshot', 'nm-applet', 'kdeconnectd',
]);

let cachedDisplays = { at: 0, value: [] };
let certReady = null;

function runtimeBaseDir(uid) {
  const root = process.env.XDG_RUNTIME_DIR || os.tmpdir();
  return join(root, `umeko-remote-attach-${uid}`);
}

export function validDisplayNumber(value) {
  return Number.isInteger(value) && value >= 0 && value <= 999;
}

export function sanitizeDisplays(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const result = [];
  for (const item of list) {
    if (!item || !validDisplayNumber(item.display) || seen.has(item.display)) continue;
    seen.add(item.display);
    const apps = Array.isArray(item.apps)
      ? item.apps.filter((name) => typeof name === 'string' && name.trim()).map((name) => name.trim().slice(0, 48)).slice(0, 6)
      : [];
    const startedAt = typeof item.startedAt === 'string' && Number.isFinite(Date.parse(item.startedAt))
      ? item.startedAt : null;
    result.push({
      display: item.display,
      managed: item.managed === true,
      startedAt,
      apps,
      hasChansrv: item.hasChansrv === true,
    });
    if (result.length >= 16) break;
  }
  return result.sort((a, b) => a.display - b.display);
}

async function scanLiveXorgProcesses(uid) {
  const byDisplay = new Map();
  let entries;
  try { entries = await readdir('/proc'); } catch { return byDisplay; }
  await Promise.all(entries.map(async (entry) => {
    if (!/^\d+$/.test(entry)) return;
    const procDir = `/proc/${entry}`;
    try {
      const info = await stat(procDir);
      if (info.uid !== uid) return;
      const rawCmd = await readFile(`${procDir}/cmdline`, 'utf8');
      const args = rawCmd.split('\0').filter(Boolean);
      if (!args.length || !/(?:^|\/)Xorg$/.test(args[0])) return;
      const displayArg = args.find((arg) => /^:\d+$/.test(arg));
      if (!displayArg) return;
      const display = Number(displayArg.slice(1));
      if (!validDisplayNumber(display)) return;
      const statusText = await readFile(`${procDir}/status`, 'utf8');
      const ppid = Number(/^PPid:\s*(\d+)$/m.exec(statusText)?.[1] || 0);
      let managed = false;
      if (ppid > 1) {
        try {
          const parentComm = (await readFile(`/proc/${ppid}/comm`, 'utf8')).trim();
          managed = parentComm.startsWith('xrdp');
        } catch { /* Parent may be owned by root or exited. */ }
      }
      byDisplay.set(display, {
        pid: Number(entry),
        ppid,
        managed,
        startedAt: new Date(info.ctimeMs).toISOString(),
      });
    } catch { /* Process exited or unreadable. */ }
  }));
  return byDisplay;
}

async function readDisplayApps(display) {
  const xauth = join(os.homedir(), '.Xauthority');
  const env = { ...process.env, XAUTHORITY: xauth };
  try {
    const { stdout } = await execute(xpropBinary, ['-display', `:${display}`, '-root', '_NET_CLIENT_LIST'], {
      timeout: 500, env, maxBuffer: 65536,
    });
    const ids = [...stdout.matchAll(/0x[0-9a-f]+/gi)].map((m) => m[0]).slice(0, 16);
    if (!ids.length) return [];
    const names = [];
    const seen = new Set();
    const results = await Promise.all(ids.map(async (wid) => {
      try {
        const { stdout: prop } = await execute(xpropBinary, ['-display', `:${display}`, '-id', wid, 'WM_CLASS', '_NET_WM_NAME'], {
          timeout: 500, env, maxBuffer: 16384,
        });
        const classMatch = /WM_CLASS\(STRING\)\s*=\s*"([^"]*)"(?:,\s*"([^"]*)")?/.exec(prop);
        const cls0 = (classMatch?.[1] || '').toLowerCase();
        const cls1 = (classMatch?.[2] || '').trim();
        if (ignoredWindowClasses.has(cls0) || ignoredWindowClasses.has(cls1.toLowerCase())) return null;
        const titleMatch = /_NET_WM_NAME\([^)]*\)\s*=\s*"([^"]*)"/.exec(prop);
        const label = (cls1 || titleMatch?.[1] || cls0).trim();
        if (!label || label === 'Desktop') return null;
        return label.slice(0, 48);
      } catch { return null; }
    }));
    for (const label of results) {
      if (!label) continue;
      const key = label.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      names.push(label);
      if (names.length >= 6) break;
    }
    return names;
  } catch { return []; }
}

export async function listDisplays({ force = false } = {}) {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function') return [];
  if (!force && Date.now() - cachedDisplays.at < 5000) return cachedDisplays.value;
  const uid = process.getuid();
  const sockDir = `/run/xrdp/sockdir/${uid}`;
  let entries;
  try { entries = await readdir(sockDir); } catch { return []; }
  const xorgMap = await scanLiveXorgProcesses(uid);
  const candidates = [];
  for (const name of entries) {
    const match = /^xrdp_display_(\d+)$/.exec(name);
    if (!match) continue;
    const display = Number(match[1]);
    const proc = xorgMap.get(display);
    if (!proc) continue;
    try {
      const info = await lstat(join(sockDir, name));
      if (!info.isSocket() || info.uid !== uid) continue;
    } catch { continue; }
    candidates.push({ display, proc, hasChansrv: entries.includes(`xrdp_chansrv_socket_${display}`) });
  }
  const items = await Promise.all(candidates.map(async ({ display, proc, hasChansrv }) => ({
    display,
    managed: proc.managed,
    startedAt: proc.startedAt,
    apps: await readDisplayApps(display),
    hasChansrv,
  })));
  const result = sanitizeDisplays(items);
  cachedDisplays = { at: Date.now(), value: result };
  return result;
}

async function ensureBridgeCert(baseDir) {
  await mkdir(baseDir, { recursive: true, mode: 0o700 });
  const certPath = join(baseDir, 'cert.pem');
  const keyPath = join(baseDir, 'key.pem');
  try {
    const [c, k] = await Promise.all([lstat(certPath), lstat(keyPath)]);
    if (c.isFile() && k.isFile()) return { certPath, keyPath };
  } catch { /* Generate fresh self-signed TLS keypair for local attach helper. */ }
  if (!certReady) {
    certReady = (async () => {
      const tmpCert = `${certPath}.${randomToken().slice(0, 8)}`;
      const tmpKey = `${keyPath}.${randomToken().slice(0, 8)}`;
      await execute('/usr/bin/openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', tmpKey, '-out', tmpCert,
        '-days', '365', '-subj', '/CN=127.0.0.1',
      ], { timeout: 10000 });
      await chmod(tmpCert, 0o600);
      await chmod(tmpKey, 0o600);
      await Promise.all([rename(tmpCert, certPath), rename(tmpKey, keyPath)]);
      return { certPath, keyPath };
    })().finally(() => { certReady = null; });
  }
  return certReady;
}

function connectUnix(path) {
  return new Promise((accept, reject) => {
    const socket = net.connect(path);
    socket.setTimeout(2000, () => socket.destroy(new Error('本地桌面通道连接超时')));
    socket.once('error', reject);
    socket.once('connect', () => { socket.setTimeout(0); accept(socket); });
  });
}

export async function openDisplayBridge(display) {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function') {
    throw new Error('当前系统不支持按实例直连桌面');
  }
  if (!validDisplayNumber(display)) throw new Error('无效的桌面编号');
  const uid = process.getuid();
  const sockDir = `/run/xrdp/sockdir/${uid}`;
  const displaySock = join(sockDir, `xrdp_display_${display}`);
  const chansrvSock = join(sockDir, `xrdp_chansrv_socket_${display}`);
  const xorgMap = await scanLiveXorgProcesses(uid);
  if (!xorgMap.has(display)) throw new Error(`桌面实例 :${display} 未运行`);
  const sockInfo = await lstat(displaySock).catch(() => null);
  if (!sockInfo?.isSocket() || sockInfo.uid !== uid) throw new Error(`桌面实例 :${display} 不可连接`);
  const chansrvInfo = await lstat(chansrvSock).catch(() => null);
  const useChansrv = !!(chansrvInfo?.isSocket() && chansrvInfo.uid === uid);

  const baseDir = runtimeBaseDir(uid);
  const { certPath, keyPath } = await ensureBridgeCert(baseDir);
  const sessionDir = join(baseDir, `s-${display}-${randomToken().slice(0, 12)}`);
  await mkdir(sessionDir, { recursive: true, mode: 0o700 });
  const listenSock = join(sessionDir, 'xrdp.sock');
  const iniPath = join(sessionDir, 'xrdp.ini');
  const logPath = join(sessionDir, 'xrdp.log');
  const ini = [
    '[Globals]',
    'ini_version=1',
    'fork=true',
    `port=unix://.${listenSock}`,
    'use_vsock=false',
    'tcp_nodelay=true',
    'tcp_keepalive=true',
    'security_layer=tls',
    'crypt_level=high',
    `certificate=${certPath}`,
    `key_file=${keyPath}`,
    'max_bpp=32',
    'new_cursors=true',
    'allow_channels=true',
    'allow_multimon=true',
    'bitmap_cache=true',
    'bitmap_compression=true',
    'bulk_compression=true',
    'autorun=Xorg',
    '',
    '[Logging]',
    `LogFile=${logPath}`,
    'LogLevel=WARNING',
    'EnableSyslog=false',
    'EnableConsole=false',
    '',
    '[Channels]',
    'rdpdr=true',
    'rdpsnd=true',
    'drdynvc=true',
    'cliprdr=true',
    'rail=true',
    'xrdpvr=true',
    '',
    '[Xorg]',
    'name=Xorg',
    'lib=libxup.so',
    'username=na',
    'password=na',
    `port=${displaySock}`,
    ...(useChansrv ? [`chansrvport=${chansrvSock}`] : []),
    'code=20',
    '',
  ].join('\n');
  await writeFile(iniPath, ini, { mode: 0o600 });

  const child = spawn(xrdpBinary, ['-n', '-c', iniPath], {
    detached: true,
    stdio: 'ignore',
  });
  let exited = false;
  child.once('exit', () => { exited = true; });

  let cleaned = false;
  const close = () => {
    if (cleaned) return;
    cleaned = true;
    if (child.pid && !exited) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* Already exited. */ }
      const killer = setTimeout(() => {
        if (!exited) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ }
        }
      }, 1500);
      killer.unref();
    }
    rm(sessionDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    const deadline = Date.now() + 4000;
    let socket = null;
    while (Date.now() < deadline) {
      if (exited) throw new Error(`桌面直连桥接器启动失败 (:${display})`);
      try {
        const st = await lstat(listenSock);
        if (st.isSocket()) {
          socket = await connectUnix(listenSock);
          break;
        }
      } catch { /* Wait for xrdp listener socket. */ }
      await new Promise((r) => setTimeout(r, 40));
    }
    if (!socket) throw new Error(`等待桌面实例 :${display} 响应超时`);
    socket.once('close', close);
    return { socket, close };
  } catch (error) {
    close();
    throw error;
  }
}
