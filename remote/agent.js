import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import net from 'node:net';
import { pipeline } from 'node:stream';
import WebSocket, { createWebSocketStream } from 'ws';
import { loadIdentity, loginWithKey } from './auth.js';
import { checkXrdp, readSharing } from './sharing.js';
import { listDisplays as defaultListDisplays, openDisplayBridge as defaultOpenDisplay, validDisplayNumber } from './displays.js';

export function validateBase(value, allowLocal = false) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash) throw new Error('连接地址不能包含凭据、参数或片段');
  if (url.protocol !== 'https:' && !(allowLocal && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))) throw new Error('连接器必须使用 HTTPS/WSS');
  return url.href.replace(/\/+$/, '');
}
const probe = (port) => new Promise((resolve) => {
  const socket = net.connect({ host: '127.0.0.1', port });
  let done = false;
  const finish = (result) => { if (!done) { done = true; socket.destroy(); resolve(result); } };
  socket.setTimeout(1500, () => finish(false));
  socket.once('connect', () => finish(true));
  socket.once('error', () => finish(false));
});

export async function startAgent(config, log = (value) => console.log(JSON.stringify(value)), {
  readConfig = async () => config, checkDesktop = checkXrdp, refreshMs = 2000,
  listDisplays = defaultListDisplays, openDisplay = defaultOpenDisplay,
} = {}) {
  const base = validateBase(config.url, config.allowLocal === true);
  const identity = await loadIdentity(config.identity);
  const wsBase = base.replace(/^http/, 'ws');
  const ports = { ssh: config.sshPort || 22, rdp: config.rdpPort || 3389 };
  for (const port of Object.values(ports)) if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('无效的本机端口');
  let stopped = false, control = null, reconnect = null, statusTimer = null, watchdog = null, attempts = 0;
  const active = new Set();
  let accessTimer, access = readSharing({}), rdpReady = false, lastCheck = 0;
  async function refreshAccess(socket) {
    if (socket.refreshing) return;
    socket.refreshing = true;
    try {
      let next;
      try {
        const fresh = await readConfig();
        if (fresh.url !== config.url || fresh.identity !== config.identity) throw new Error();
        next = readSharing(fresh);
        if (socket.invalid) report('online', '共享配置已恢复');
        socket.invalid = false;
      } catch {
        next = readSharing({});
        if (!socket.invalid) report('warning', '无法读取共享配置，已停用访客访问');
        socket.invalid = true;
      }
      const check = next.addresses.size && (!access.addresses.size || Date.now() - lastCheck > 10000);
      const ready = !!next.addresses.size && (check ? await checkDesktop(ports.rdp) : rdpReady);
      if (control !== socket || socket.readyState !== WebSocket.OPEN) return;
      if (check) lastCheck = Date.now();
      for (const channel of active) {
        if (channel.account && (access.systemUser !== next.systemUser ||
            next.addresses.get(channel.account) !== channel.address || (channel.isDesktop && !ready))) channel.terminate();
      }
      access = next;
      rdpReady = ready;
      const update = JSON.stringify({ type: 'access', systemUser: access.systemUser, members: [...access.addresses.keys()], rdpReady });
      if (update !== socket.lastAccess) { socket.send(update); socket.lastAccess = update; }
    } finally { socket.refreshing = false; }
  }
  const report = (state, message) => log({ state, message, time: new Date().toISOString() });
  const sendStatus = async (socket) => {
    const [ssh, rdp, displays] = await Promise.all([
      probe(ports.ssh),
      probe(ports.rdp),
      Promise.resolve().then(() => listDisplays()).catch(() => []),
    ]);
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({
      type: 'status', hostname: os.hostname(), platform: `${os.platform()} ${os.release()}`,
      uptime: Math.round(os.uptime()), ssh, rdp, displays,
    }));
  };
  async function openChannel(message, parent) {
    const account = message.account;
    const isDesktop = message.service === 'rdp';
    const hasDisplay = message.display !== undefined;
    if (hasDisplay && (!isDesktop || account || !validDisplayNumber(message.display))) return;
    if (account && isDesktop && (!rdpReady || !await checkDesktop(ports.rdp))) return;
    if (parent !== control || !Object.hasOwn(ports, message.service) || active.size >= 12) return;
    const address = account ? access.addresses.get(account) : '127.0.0.1';
    if (!address || (account && isDesktop && !rdpReady)) return;
    const data = new WebSocket(`${wsBase}/ws/channel`, { maxPayload: 1024 * 1024, handshakeTimeout: 12000, perMessageDeflate: false });
    Object.assign(data, { account, address, isDesktop });
    active.add(data);
    let tcp, stream, bridge;
    const timer = setTimeout(() => data.terminate(), 15000);
    const cleanup = () => { clearTimeout(timer); tcp?.destroy(); stream?.destroy(); bridge?.close?.(); active.delete(data); };
    data.on('error', () => {});
    data.once('close', cleanup);
    data.once('open', () => data.send(JSON.stringify({ id: message.id, token: message.token })));
    data.once('message', async (raw, binary) => {
      try { if (binary || JSON.parse(raw.toString()).type !== 'ready') throw new Error(); }
      catch { return data.terminate(); }
      clearTimeout(timer);
      if (hasDisplay) {
        try {
          bridge = await openDisplay(message.display);
          if (data.readyState !== WebSocket.OPEN) return cleanup();
          tcp = bridge.socket;
        } catch { return data.terminate(); }
      } else {
        // SSH authorized_keys may restrict the source to exactly 127.0.0.1.
        tcp = net.connect({ host: '127.0.0.1', port: ports[message.service], localAddress: isDesktop ? address : '127.0.0.1' });
        tcp.setTimeout(15000, () => tcp.destroy());
        tcp.once('connect', () => tcp.setTimeout(0));
      }
      stream = createWebSocketStream(data);
      stream.on('error', () => {});
      pipeline(tcp, stream, () => data.terminate());
      pipeline(stream, tcp, () => tcp.destroy());
    });
  }
  async function connect() {
    if (stopped) return;
    report('connecting', `正在安全连接 ${new URL(base).host}…`);
    try {
      const { ticket } = await loginWithKey(base, identity, 'device');
      if (stopped) return;
      const socket = new WebSocket(`${wsBase}/ws/device`, { maxPayload: 16384, handshakeTimeout: 15000, perMessageDeflate: false });
      control = socket;
      let lastPing = Date.now();
      const handshake = setTimeout(() => socket.terminate(), 20000);
      socket.once('open', () => socket.send(JSON.stringify({ ticket })));
      socket.on('error', () => {});
      socket.on('ping', () => { lastPing = Date.now(); });
      socket.on('message', (raw) => {
        let message;
        try { message = JSON.parse(raw.toString()); } catch { return socket.terminate(); }
        if (message.type === 'ready') {
          clearTimeout(handshake); attempts = 0;
          report('online', '本机已连接到私人远程工作台');
          const update = () => refreshAccess(socket).catch(() => socket.terminate());
          update();
          accessTimer = setInterval(update, refreshMs);
          sendStatus(socket).catch(() => {});
          statusTimer = setInterval(() => sendStatus(socket).catch(() => {}), 10000);
          watchdog = setInterval(() => { if (Date.now() - lastPing > 45000) socket.terminate(); }, 10000);
        } else if (message.type === 'open') openChannel(message, socket).catch(() => socket.terminate());
      });
      socket.once('close', () => {
        clearTimeout(handshake); clearInterval(statusTimer); clearInterval(watchdog); clearInterval(accessTimer);
        for (const channel of active) channel.terminate();
        control = null;
        if (!stopped) schedule();
      });
    } catch { if (!stopped) schedule(); }
  }
  function schedule() {
    const delay = Math.min(30000, 2000 * 2 ** Math.min(attempts++, 4)) + Math.random() * 1000;
    report('offline', `连接已断开，${Math.ceil(delay / 1000)} 秒后自动重连`);
    reconnect = setTimeout(connect, delay);
  }
  connect();
  return () => {
    stopped = true;
    clearTimeout(reconnect); clearInterval(statusTimer); clearInterval(watchdog); clearInterval(accessTimer);
    control?.terminate();
    for (const channel of active) channel.terminate();
    report('stopped', '远程连接已关闭');
  };
}

export async function runAgent(configPath) {
  if (!configPath) throw new Error('用法：node remote/agent.js <连接器配置文件>');
  const readConfig = async () => {
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    config.identity = resolve(dirname(configPath), config.identity);
    return config;
  };
  const config = await readConfig();
  const statusFile = process.env.UMEKO_REMOTE_STATUS_FILE;
  let statusWrite = Promise.resolve();
  const report = (value) => {
    console.log(JSON.stringify(value));
    if (statusFile) statusWrite = statusWrite.then(async () => {
      await mkdir(dirname(statusFile), { recursive: true, mode: 0o700 });
      await writeFile(`${statusFile}.tmp`, JSON.stringify({ ...value, pid: process.pid }) + '\n', { mode: 0o600 });
      await rename(`${statusFile}.tmp`, statusFile);
    }).catch(() => console.error('Cannot update local connector status'));
  };
  const stop = await startAgent(config, report, { readConfig });
  for (const event of ['SIGINT', 'SIGTERM']) process.on(event, () => { stop(); setTimeout(() => process.exit(0), 100).unref(); });
}

if (import.meta.url && process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runAgent(process.argv[2]);
}
