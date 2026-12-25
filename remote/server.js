import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import { createWebSocketStream } from 'ws';
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import os from 'node:os';
import { createRequire } from 'node:module';
import { pipeline } from 'node:stream';
import { accountName, digest, randomToken, shareName, validSystemUser, verifySignature } from './auth.js';
import { memberLimit } from './sharing.js';
import { listDisplays as defaultListDisplays, openDisplayBridge as defaultOpenDisplay, sanitizeDisplays, validDisplayNumber } from './displays.js';
import { loadDevices } from './devices.js';
import { registerRemoteTools } from './tools.js';
import { desktopOutput, GuacParser, instruction, openDesktop } from './guacamole.js';

const root = dirname(fileURLToPath(import.meta.url));
const dependencies = createRequire(import.meta.url);
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const bounded = (number, min, max, fallback) => Number.isFinite(Number(number)) ? Math.max(min, Math.min(max, Math.round(Number(number)))) : fallback;
const privateNetworks = new net.BlockList();
privateNetworks.addSubnet('10.0.0.0', 8);
privateNetworks.addSubnet('172.16.0.0', 12);
privateNetworks.addSubnet('192.168.0.0', 16);

function connectLoopback(port) {
  return new Promise((accept, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.setTimeout(1500, () => socket.destroy(new Error('本机服务连接超时')));
    socket.once('error', reject);
    socket.once('connect', () => { socket.setTimeout(0); accept(socket); });
  });
}

export async function createRemoteServer(config) {
  const base = config.path || '/remote';
  const url = new URL(config.origin);
  const origin = url.origin;
  const secure = origin.startsWith('https:');
  if (!secure && !['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('远程访问必须使用 HTTPS');
  const lan = config.lan;
  const getLocalDisplays = config.listDisplays || defaultListDisplays;
  const attachLocalDisplay = config.openDisplay || defaultOpenDisplay;
  const lanOrigins = new Map();
  let https, subnet;
  const loopbackPorts = { ssh: lan?.sshPort ?? 22, rdp: lan?.rdpPort ?? 3389 };
  if (lan) {
    if (!secure || !net.isIPv4(lan.address) || !privateNetworks.check(lan.address)) {
      throw new Error('局域网入口需要 HTTPS 和私有 IPv4 监听地址');
    }
    const [network, prefix, extra] = String(lan.subnet).split('/');
    if (extra !== undefined || !net.isIPv4(network) || !/^\d{1,2}$/.test(prefix) || Number(prefix) < 8 || Number(prefix) > 32) {
      throw new Error('请配置有效的局域网 IPv4 网段');
    }
    subnet = new net.BlockList();
    subnet.addSubnet(network, Number(prefix));
    if (!subnet.check(lan.address)) throw new Error('局域网监听地址必须位于指定网段');
    for (const port of Object.values(loopbackPorts)) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('无效的本机服务端口');
    }
    const [cert, key] = await Promise.all([readFile(lan.certFile), readFile(lan.keyFile)]);
    https = { cert, key, minVersion: 'TLSv1.2' };
    lanOrigins.set(url.host, origin);
    if (lan.allowAddressOrigin) {
      const addressUrl = new URL(origin);
      addressUrl.hostname = lan.address;
      lanOrigins.set(addressUrl.host, addressUrl.origin);
    }
  }
  const cookieName = secure ? '__Secure-umeko_remote' : 'umeko_remote_dev';
  const logger = config.logger === false ? false : { ...(typeof config.logger === 'object' ? config.logger : {}),
    serializers: { req: (request) => ({ method: request.method, url: request.url.split('?')[0],
      remoteAddress: request.ip, remotePort: request.socket?.remotePort }) } };
  const app = Fastify({ logger, bodyLimit: 16384, trustProxy: lan ? false : '127.0.0.1', ...(https && { https }) });
  await app.register(cookie);
  await app.register(websocket, { options: { maxPayload: 1024 * 1024, perMessageDeflate: false } });
  const challenges = new Map(), sessions = new Map(), tickets = new Map(), channels = new Map(), limits = new Map();
  let webTools;
  const registry = await loadDevices(config);
  const devices = registry.entries;
  const connected = new Map(), lastSeen = new Map();
  let persistPromise = Promise.resolve();
  if (config.stateFile) {
    try {
      const saved = JSON.parse(await readFile(config.stateFile, 'utf8'));
      for (const id of devices.keys()) {
        const seen = saved.devices?.[id] || (id === config.device?.id || lan ? saved.lastSeen : null);
        if (typeof seen === 'string' && Number.isFinite(Date.parse(seen))) lastSeen.set(id, seen);
      }
    } catch { /* First start or unavailable status history. */ }
  }
  // Device identity authenticates the local ACL on this control socket only.
  // Ownership remains solely in the registry. Old agents never publish an ACL.
  function permitted(session, device) {
    if (!device || !session || !registry.active(session.username) || !registry.active(device.owner)) return false;
    if (device.owner === session.username) return true;
    const access = connected.get(device.id)?.access;
    if (!access?.members.has(registry.shareCode(session.username))) return false;
    return !!sharedLogin(device.id);
  }
  const visibleDevices = (session) => [...devices.values()].filter((device) => permitted(session, device))
    .sort((a, b) => Number(b.owner === session.username) - Number(a.owner === session.username));
  function selectDevice(session, id) {
    if (id === undefined) {
      const mine = visibleDevices(session);
      if (mine.length !== 1) throw fail('请选择要连接的设备', 409);
      return mine[0].id;
    }
    if (typeof id !== 'string' || !permitted(session, devices.get(id))) throw fail('设备不存在或已取消授权', 404);
    return id;
  }
  function sharedLogin(id) {
    const access = connected.get(id)?.access;
    const sshUser = webTools.username(id), desktopUser = devices.get(id)?.desktopUser;
    if (!access?.members.size || (sshUser && sshUser !== access.systemUser) ||
        (desktopUser && desktopUser !== access.systemUser)) return '';
    return access.systemUser;
  }
  function ensureDesktop(session, id) {
    if (devices.get(id).owner !== session.username && !connected.get(id)?.access?.rdpReady) {
      throw fail('请核对 xrdp 端口、Xorg 和已加载的 Policy=UBI', 409);
    }
  }
  const isSuperAdmin = (session, device) => session?.username === 'admin' && (!device || device.owner === 'admin');
  function requireOnline(id) {
    if (!lan && connected.get(id)?.socket.readyState !== 1) throw fail('此设备的连接器离线', 409);
  }
  const webSsh = new Map([...devices.values()].filter((device) => device.webSsh).map((device) => [device.id, device.webSsh]));
  for (const [id, setting] of Object.entries(config.webSshByDevice || {})) {
    if (!/^[0-9a-f]{24}$/.test(id) || lan) throw new Error('无效的网页 SSH 设备 ID');
    webSsh.set(id, setting);
  }
  const sessionMs = config.sessionMs || 8 * 3600000;
  const markSeen = (id) => lastSeen.set(id, new Date().toISOString());
  function persist() {
    if (!config.stateFile) return;
    persistPromise = persistPromise.then(async () => {
      await mkdir(dirname(config.stateFile), { recursive: true, mode: 0o700 });
      await writeFile(`${config.stateFile}.tmp`, JSON.stringify({ devices: Object.fromEntries(lastSeen) }), { mode: 0o600 });
      await rename(`${config.stateFile}.tmp`, config.stateFile);
    }).catch(() => app.log.warn('Unable to persist last-seen timestamp'));
  }
  const requestOrigin = (request) => lan ? lanOrigins.get(request.headers.host?.toLowerCase()) : origin;
  const checkOrigin = (request, required = true) => {
    if ((required || request.headers.origin) && request.headers.origin !== requestOrigin(request)) throw fail('来源验证失败', 403);
  };
  function rateLimit(request, name, count, windowMs = 60000) {
    const id = `${name}:${request.ip}`;
    let entry = limits.get(id);
    if (!entry || entry.until < Date.now()) { entry = { used: 0, until: Date.now() + windowMs }; limits.set(id, entry); }
    if (++entry.used > count || limits.size > 10000) throw fail('请求过于频繁，请稍后重试', 429);
  }
  function endSession(id) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    webTools?.endSession(id);
    for (const socket of session.sockets) socket.close(1008, 'Session ended');
    for (const [key, ticket] of tickets) if (ticket.sessionId === id) tickets.delete(key);
  }
  function getSession(request) {
    const raw = request.cookies[cookieName];
    const id = raw ? digest(raw) : '';
    const session = sessions.get(id);
    if (!session || session.expires <= Date.now()) { endSession(id); throw fail('请使用密钥登录', 401); }
    return { ...session, id };
  }
  function requireAdmin(request) {
    const session = getSession(request);
    if (session.username !== 'admin' || !registry.canEnroll) throw fail('仅网关管理员可以管理用户', 403);
    return session;
  }
  function issueTicket(value, ttl = 30000) {
    if (tickets.size >= 256) throw fail('连接请求过多', 429);
    const ticket = randomToken();
    tickets.set(digest(ticket), { ...value, expires: Date.now() + ttl });
    return ticket;
  }
  function takeTicket(raw, role) {
    const id = digest(String(raw || ''));
    const ticket = tickets.get(id);
    tickets.delete(id);
    if (!ticket || ticket.role !== role || ticket.expires <= Date.now()) throw fail('连接凭据已过期', 401);
    if (ticket.sessionId && (!sessions.has(ticket.sessionId) || sessions.get(ticket.sessionId).expires <= Date.now())) throw fail('登录已过期', 401);
    if (ticket.deviceId && (!registry.active(devices.get(ticket.deviceId)?.owner) ||
        (ticket.sessionId && !permitted(sessions.get(ticket.sessionId), devices.get(ticket.deviceId))))) {
      throw fail('设备授权已失效', 401);
    }
    return ticket;
  }
  const track = (socket, sessionId) => {
    const session = sessions.get(sessionId);
    if (!session) return socket.close(1008, 'Session expired');
    if (session.sockets.size >= 12) return socket.close(1008, 'Too many connections');
    session.sockets.add(socket);
    socket.once('close', () => session.sockets.delete(socket));
  };
  function firstMessage(socket, callback) {
    const timeout = setTimeout(() => socket.close(1008, 'Authentication timeout'), 8000);
    socket.once('message', (raw, binary) => {
      clearTimeout(timeout);
      try {
        if (binary || raw.length > 8192) throw fail('Invalid handshake');
        Promise.resolve(callback(JSON.parse(raw.toString()))).catch(() => socket.close(1008, 'Connection rejected'));
      } catch { socket.close(1008, 'Connection rejected'); }
    });
    socket.once('close', () => clearTimeout(timeout));
    socket.on('error', () => {});
  }
  function disconnectDevice(state) {
    if (connected.get(state.id) !== state) return;
    connected.delete(state.id);
    for (const [key, ticket] of tickets) if (ticket.sessionId && ticket.deviceId === state.id) tickets.delete(key);
    webTools?.disconnect(state.id);
    for (const [id, channel] of channels) {
      if (channel.device !== state) continue;
      clearTimeout(channel.timeout); channel.reject?.(fail('本机连接已断开', 503)); channel.stream?.destroy(); channel.socket?.terminate(); channels.delete(id);
    }
    persist();
    app.log.info({ deviceId: state.id }, 'Remote device disconnected');
  }
  function revokeDevice(id) {
    for (const [key, ticket] of tickets) if (ticket.deviceId === id) tickets.delete(key);
    for (const [key, challenge] of challenges) if (challenge.role === 'device' && challenge.keyId === id) challenges.delete(key);
    const state = connected.get(id);
    if (state) { disconnectDevice(state); state.socket.close(1008, 'Device authorization revoked'); }
  }
  function invalidate(username, keyId) {
    for (const [id, session] of sessions) {
      if (session.username === username && (!keyId || session.keyId === keyId)) endSession(id);
    }
    for (const [id, item] of challenges) {
      if (item.username === username && (!keyId || item.keyId === keyId)) challenges.delete(id);
    }
    if (!keyId) for (const device of registry.owned(username)) revokeDevice(device.id);
  }
  function updateAccess(state, value) {
    const { members, systemUser, rdpReady } = value;
    if (!Array.isArray(members) || members.length > memberLimit || (members.length && !validSystemUser(systemUser)) ||
        (systemUser !== '' && !validSystemUser(systemUser))) throw fail('无效的共享配置');
    const device = devices.get(state.id);
    const grants = new Set(members.filter((code) => shareName(code) !== device.owner));
    const previous = state.access;
    state.access = { members: grants, systemUser, rdpReady: rdpReady === true };
    if (!previous?.members.size) return;
    for (const [sessionId, session] of sessions) {
      if (device.owner === session.username || !previous.members.has(registry.shareCode(session.username))) continue;
      const revoked = previous.systemUser !== systemUser || !permitted(session, device);
      if (!revoked && state.access.rdpReady) continue;
      if (revoked) webTools.disconnect(state.id, sessionId);
      for (const [key, ticket] of tickets) {
        if (ticket.sessionId === sessionId && ticket.deviceId === state.id && (revoked || ticket.role === 'desktop')) tickets.delete(key);
      }
      for (const [id, channel] of channels) {
        if (channel.device !== state || channel.sessionId !== sessionId || (!revoked && channel.service !== 'rdp')) continue;
        clearTimeout(channel.timeout);
        channel.reject?.(fail('设备授权已失效', 403));
        channel.stream?.destroy();
        channel.socket?.terminate();
        channels.delete(id);
      }
    }
  }
  async function openChannel(service, deviceId, sessionId, options = {}) {
    const session = sessions.get(sessionId);
    if (!session || session.expires <= Date.now()) throw fail('登录已过期', 401);
    selectDevice(session, deviceId);
    const display = options.display;
    if (display !== undefined) {
      if (service !== 'rdp' || !isSuperAdmin(session, devices.get(deviceId)) || !validDisplayNumber(display)) {
        throw fail('仅超级管理员可直接进入指定桌面实例', 403);
      }
    }
    if (service === 'rdp') ensureDesktop(session, deviceId);
    if (lan) return connectLoopback(loopbackPorts[service]);
    requireOnline(deviceId);
    const state = connected.get(deviceId);
    if (channels.size >= 96 || [...channels.values()].filter((channel) => channel.device === state).length >= 12) {
      throw fail('并发连接过多', 429);
    }
    const id = randomToken(), token = randomToken();
    return new Promise((accept, reject) => {
      const timeout = setTimeout(() => { channels.delete(id); reject(fail('本机连接超时', 504)); }, 12000);
      channels.set(id, { device: state, tokenHash: digest(token), accept, reject, timeout, sessionId, service });
      const account = devices.get(deviceId).owner === session.username ? undefined : registry.shareCode(session.username);
      state.socket.send(JSON.stringify({ type: 'open', id, token, service, account, ...(display !== undefined && { display }) }));
    });
  }
  function couple(socket, stream) {
    pipeline(socket, stream, () => socket.destroy());
    pipeline(stream, socket, () => stream.destroy());
  }
  app.addHook('onRequest', async (request, reply) => {
    if (lan) {
      const peer = request.raw.socket.remoteAddress;
      if (!net.isIPv4(peer) || !privateNetworks.check(peer) || !subnet.check(peer)) throw fail('此入口仅供局域网访问', 403);
      if (!requestOrigin(request)) throw fail('局域网入口地址不匹配', 403);
    }
    reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer').header('X-Frame-Options', 'DENY')
      .header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
      .header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    if (!['GET', 'HEAD'].includes(request.method)) checkOrigin(request);
  });
  app.setErrorHandler((error, request, reply) => {
    const status = error.statusCode || 500;
    if (status >= 500) app.log.warn({ status }, 'Remote operation failed');
    reply.code(status).send({ error: status >= 500 ? '远程服务暂不可用，请检查连接器和桌面服务' : error.message });
  });
  const assets = {
    [`${base}/`]: ['web/index.html', 'text/html; charset=utf-8'],
    [`${base}/accounts.js`]: ['web/accounts.js', 'text/javascript; charset=utf-8'],
    [`${base}/app.js`]: ['web/app.js', 'text/javascript; charset=utf-8'],
    [`${base}/desktop.js`]: ['web/desktop.js', 'text/javascript; charset=utf-8'],
    [`${base}/clipboard.js`]: ['web/clipboard.js', 'text/javascript; charset=utf-8'],
    [`${base}/workspace.js`]: ['web/workspace.js', 'text/javascript; charset=utf-8'],
    [`${base}/xterm.js`]: [dependencies.resolve('@xterm/xterm'), 'text/javascript; charset=utf-8'],
    [`${base}/xterm.css`]: [dependencies.resolve('@xterm/xterm/css/xterm.css'), 'text/css; charset=utf-8'],
    [`${base}/xterm-fit.js`]: [dependencies.resolve('@xterm/addon-fit'), 'text/javascript; charset=utf-8'],
    [`${base}/input.js`]: ['web/input.js', 'text/javascript; charset=utf-8'],
    [`${base}/style.css`]: ['web/style.css', 'text/css; charset=utf-8'],
    [`${base}/guacamole.js`]: ['vendor/guacamole-common.js', 'text/javascript; charset=utf-8'],
    [`${base}/umeko-remote.mjs`]: ['client.js', 'text/javascript; charset=utf-8'],
  };
  if (lan) app.get('/', async (request, reply) => reply.redirect(`${base}/`));
  app.get(base, async (request, reply) => reply.redirect(`${base}/`));
  for (const [url, [path, type]] of Object.entries(assets)) {
    const data = await readFile(resolve(root, path));
    app.get(url, async (request, reply) => reply.type(type).send(data));
  }
  const release = 'https://github.com/umeiko/umeko-remote-web-desktop/releases/download/v1.3.0/';
  for (const asset of ['umeko-remote-agent-linux-amd64.tar.gz', 'umeko-remote-agent-linux-arm64.tar.gz', 'SHA256SUMS']) {
    const file = resolve(root, '../downloads', asset);
    app.get(`${base}/downloads/${asset}`, async (request, reply) => {
      if (!existsSync(file)) return reply.redirect(release + asset);
      return reply.header('Content-Disposition', 'attachment; filename="' + asset + '"')
        .type(asset === 'SHA256SUMS' ? 'text/plain' : 'application/gzip').send(createReadStream(file));
    });
  }
  app.post(`${base}/api/challenge`, async (request) => {
    const { role, keyId } = request.body || {};
    if (!['admin', 'user', 'device'].includes(role) || (lan && role === 'device') ||
      Object.hasOwn(request.body || {}, 'password') || Object.hasOwn(request.body || {}, 'privateKey') ||
      typeof keyId !== 'string' || !/^[0-9a-f]{24}$/.test(keyId)) throw fail('无效的密钥');
    rateLimit(request, role === 'device' ? 'device-challenge' : 'challenge', role === 'device' ? 180 : 20);
    if (challenges.size >= 2000) throw fail('请稍后再试', 429);
    const id = randomToken();
    const site = requestOrigin(request);
    // The legacy travel client always authenticates as the configured administrator.
    const username = role === 'device' ? null : accountName(request.body.username ?? (role === 'admin' ? 'admin' : ''));
    if (role === 'admin' && username !== 'admin') throw fail('无效的身份', 400);
    const challenge = ['Umeko Remote v2', site + base, role, username || '', keyId, randomToken()].join('\n');
    challenges.set(id, { challenge, role, username, keyId, site, ip: request.ip, expires: Date.now() + 60000 });
    return { id, challenge };
  });
  app.post(`${base}/api/verify`, async (request, reply) => {
    const { id, signature } = request.body || {};
    const challenge = challenges.get(id);
    rateLimit(request, challenge?.role === 'device' ? 'device-verify' : 'verify', challenge?.role === 'device' ? 180 : 20);
    challenges.delete(id);
    if (!challenge || challenge.expires <= Date.now() || challenge.ip !== request.ip ||
      challenge.site !== requestOrigin(request)) throw fail('验证已过期，请重新选择密钥', 401);
    const device = devices.get(challenge.keyId);
    const key = challenge.role === 'device' ? (registry.active(device?.owner) && device)
      : registry.loginKey(challenge.username, challenge.keyId);
    if (Object.hasOwn(request.body || {}, 'password') || Object.hasOwn(request.body || {}, 'privateKey')) throw fail('仅支持密钥签名', 400);
    if (!key || typeof signature !== 'string' || !verifySignature(key.publicKey, challenge.challenge, signature)) throw fail('密钥验证失败', 401);
    if (challenge.role === 'device') return { ticket: issueTicket({ role: 'device', deviceId: key.id }) };
    if (sessions.size >= 512 || [...sessions.values()].filter((s) => s.username === challenge.username).length >= 32) throw fail('登录会话过多', 429);
    const token = randomToken(), expires = Date.now() + sessionMs;
    sessions.set(digest(token), { username: challenge.username, keyId: key.id, expires, sockets: new Set() });
    reply.setCookie(cookieName, token, { path: `${base}/`, httpOnly: true, secure, sameSite: 'strict', maxAge: Math.floor(sessionMs / 1000) });
    app.log.info('Remote workspace login succeeded');
    return { authenticated: true, expires };
  });
  app.get(`${base}/api/status`, async (request) => {
    const session = getSession(request);
    let localStatus, localDisplays = [];
    if (lan) {
      const probe = (port) => connectLoopback(port).then((socket) => { socket.destroy(); return true; }, () => false);
      const [ssh, rdp, displays] = await Promise.all([
        probe(loopbackPorts.ssh),
        probe(loopbackPorts.rdp),
        isSuperAdmin(session) ? Promise.resolve().then(() => getLocalDisplays()).catch(() => []) : [],
      ]);
      localStatus = { ssh, rdp, hostname: os.hostname(), platform: `${os.platform()} ${os.release()}`, uptime: Math.round(os.uptime()) };
      localDisplays = sanitizeDisplays(displays);
    }
    const list = visibleDevices(session).map((device) => {
      const state = connected.get(device.id);
      const shared = device.owner !== session.username;
      const desktopBlocked = shared && !state?.access?.rdpReady;
      const systemUser = sharedLogin(device.id);
      const status = localStatus || state?.status || null;
      const sharedWith = !shared && state?.access ? [...state.access.members].filter((code) =>
        permitted({ username: shareName(code) }, device)).map(shareName) : [];
      const displays = isSuperAdmin(session, device) ? (lan ? localDisplays : (state?.displays || [])) : undefined;
      return { id: device.id, name: device.name, online: !!(lan || state?.socket.readyState === 1),
        lastSeen: lastSeen.get(device.id) || null, connectedAt: state?.connectedAt || null,
        status: status && desktopBlocked ? { ...status, rdp: false } : status, webTools: webTools.enabled(device.id),
        shared, owner: device.owner, desktopBlocked, sharedWith, systemUser,
        sharedDesktopPending: !!sharedWith.length && !state?.access?.rdpReady,
        sharingPending: !shared && (state?.access?.members.size || 0) > sharedWith.length,
        canSetSSH: !shared && !!device.managed && !registry.hasStaticSSH(device.id),
        desktopUser: device.desktopUser || webTools.username(device.id) || state?.access?.systemUser || '',
        managed: !shared && device.managed === true,
        ...(displays !== undefined && { displays }) };
    });
    return { authenticated: true, username: session.username, keyId: session.keyId,
      isAdmin: session.username === 'admin',
      shareCode: registry.canEnroll ? registry.shareCode(session.username) : undefined,
      initialKey: !!registry.loginKey(session.username, session.keyId)?.configured,
      canManageUsers: registry.canEnroll && session.username === 'admin', expires: session.expires, local: !!lan, canEnroll: registry.canEnroll,
      devices: list, device: list[0] || null, webTools: list[0]?.webTools || false };
  });
  app.get(`${base}/api/users`, async (request) => {
    requireAdmin(request);
    return { users: registry.list() };
  });
  for (const action of ['create', 'issue', 'revoke', 'enabled', 'delete']) {
    app.post(`${base}/api/users/${action}`, async (request) => {
      requireAdmin(request);
      rateLimit(request, 'account-management', 40);
      return registry.manage(() => requireAdmin(request), action, request.body, invalidate);
    });
  }
  app.post(`${base}/api/devices/rename`, async (request) => {
    const session = getSession(request);
    rateLimit(request, 'device-management', 30);
    return registry.rename(selectDevice(session, request.body?.deviceId), request.body?.name, () => getSession(request));
  });
  app.get(`${base}/api/devices/ssh`, async (request) => {
    const session = getSession(request);
    const id = selectDevice(session, request.query?.deviceId);
    if (devices.get(id).owner !== session.username) throw fail('仅设备所有者可查看 SSH 配置', 403);
    return webTools.describe(id);
  });
  app.post(`${base}/api/devices/ssh`, async (request) => {
    const id = selectDevice(getSession(request), request.body?.deviceId);
    rateLimit(request, 'device-management', 30);
    await registry.configureSSH(id, request.body, () => {
      const session = getSession(request);
      const access = connected.get(id)?.access;
      if (devices.get(id)?.owner === session.username && access?.members.size && request.body.username !== access.systemUser) {
        throw fail('请使用该跳板的共享 Linux 账号', 409);
      }
      return session;
    }, (setting) => webTools.configure(id, setting));
    return webTools.describe(id);
  });
  app.post(`${base}/api/devices/register`, async (request, reply) => {
    getSession(request);
    rateLimit(request, 'device-management', 30);
    const { id, name } = await registry.add(request.body, () => getSession(request));
    return reply.code(201).send({ id, name });
  });
  app.post(`${base}/api/devices/remove`, async (request) => {
    getSession(request);
    rateLimit(request, 'device-management', 30);
    const deviceId = selectDevice(getSession(request), request.body?.deviceId);
    await registry.remove(deviceId, () => getSession(request), (id) => {
      revokeDevice(id);
      webTools.forget(id);
      lastSeen.delete(id);
      persist();
    });
    return { ok: true };
  });
  app.post(`${base}/api/logout`, async (request, reply) => {
    endSession(getSession(request).id);
    reply.clearCookie(cookieName, { path: `${base}/`, secure, sameSite: 'strict', httpOnly: true });
    return { ok: true };
  });
  app.post(`${base}/api/ssh-ticket`, async (request) => {
    rateLimit(request, 'ssh-ticket', 40);
    const session = getSession(request);
    const deviceId = selectDevice(session, request.body?.deviceId);
    requireOnline(deviceId);
    return { ticket: issueTicket({ role: 'ssh', sessionId: session.id, deviceId }) };
  });
  app.post(`${base}/api/desktop-ticket`, async (request) => {
    rateLimit(request, 'desktop', 10);
    const session = getSession(request);
    const deviceId = selectDevice(session, request.body?.deviceId);
    requireOnline(deviceId);
    ensureDesktop(session, deviceId);
    const login = sharedLogin(deviceId);
    const { username = login || devices.get(deviceId).desktopUser || webTools.username(deviceId) || '',
      password = '', width, height, quality = 90, display } = request.body || {};
    if (display !== undefined) {
      if (!isSuperAdmin(session, devices.get(deviceId))) throw fail('仅超级管理员可直接进入指定桌面实例', 403);
      if (!validDisplayNumber(display)) throw fail('无效的桌面实例编号', 400);
    }
    if (login && display === undefined && username !== login) throw fail('请使用该跳板的共享 Linux 账号', 409);
    if (typeof username !== 'string' || username.length > 128 || username.includes('\0') ||
        typeof password !== 'string' || password.length > 512 || password.includes('\0') ||
        (password && !username.trim())) throw fail('请检查目标电脑的系统用户名和密码格式');
    // RDP credentials belong to this device and one short-lived ticket only.
    return { ticket: issueTicket({ role: 'desktop', sessionId: session.id, deviceId, username, password,
      ...(display !== undefined && { display }),
      width: bounded(width, 640, 3840, 1440), height: bounded(height, 480, 2160, 900),
      quality: bounded(quality, 30, 90, 90) }) };
  });
  app.get(`${base}/ws/device`, { websocket: true }, (socket, request) => {
    try { checkOrigin(request, false); rateLimit(request, 'device-ws', 180); } catch { return socket.close(1008); }
    firstMessage(socket, ({ ticket }) => {
      const { deviceId: id } = takeTicket(ticket, 'device');
      if (lan || !devices.has(id)) throw fail('设备未获授权', 401);
      if (socket.readyState !== 1) return;
      const previous = connected.get(id);
      if (previous) { disconnectDevice(previous); previous.socket.close(1012, 'Replaced'); }
      const state = { id, socket, alive: true, connectedAt: new Date().toISOString(), status: null };
      connected.set(id, state); markSeen(id); persist();
      socket.on('pong', () => { if (connected.get(id) === state) { state.alive = true; markSeen(id); } });
      socket.on('message', (raw, binary) => {
        if (connected.get(id) !== state || binary || raw.length > 16384) return socket.close(1008, 'Invalid status');
        try {
          const value = JSON.parse(raw.toString());
          if (value.type === 'access') return updateAccess(state, value);
          if (value.type !== 'status') return;
          state.status = {
            hostname: String(value.hostname || '').slice(0, 128), platform: String(value.platform || '').slice(0, 64),
            uptime: bounded(value.uptime, 0, 315360000, 0),
            ssh: value.ssh === true, rdp: value.rdp === true,
          };
          state.displays = sanitizeDisplays(value.displays);
          markSeen(id);
        } catch { socket.close(1008, 'Invalid status'); }
      });
      socket.once('close', () => disconnectDevice(state));
      socket.send(JSON.stringify({ type: 'ready' }));
      app.log.info({ deviceId: id }, 'Remote device connected');
    });
  });
  app.get(`${base}/ws/channel`, { websocket: true }, (socket, request) => {
    try { checkOrigin(request, false); rateLimit(request, 'channel-ws', 360); } catch { return socket.close(1008); }
    firstMessage(socket, ({ id, token }) => {
      const channel = channels.get(id);
      if (!channel || channel.stream || channel.device !== connected.get(channel.device.id) || channel.tokenHash !== digest(String(token || ''))) throw fail('Invalid channel');
      clearTimeout(channel.timeout);
      channel.tokenHash = null;
      channel.socket = socket;
      const stream = createWebSocketStream(socket);
      stream.on('error', () => {});
      channel.stream = stream;
      // A WebSocket EOF alone can leave a half-open SSH stream cached.
      socket.once('close', () => { channels.delete(id); stream.destroy(); });
      socket.send(JSON.stringify({ type: 'ready' }));
      channel.accept(stream);
    });
  });
  app.get(`${base}/ws/ssh`, { websocket: true }, (socket, request) => {
    try { checkOrigin(request, false); rateLimit(request, 'ssh-ws', 60); } catch { return socket.close(1008); }
    firstMessage(socket, async ({ ticket }) => {
      const { sessionId, deviceId } = takeTicket(ticket, 'ssh');
      if (request.cookies[cookieName] && getSession(request).id !== sessionId) throw fail('Invalid session');
      track(socket, sessionId);
      if (socket.readyState !== 1) return;
      const channel = await openChannel('ssh', deviceId, sessionId);
      if (socket.readyState !== 1) return channel.destroy();
      socket.send(JSON.stringify({ type: 'ready' }));
      const stream = createWebSocketStream(socket);
      stream.on('error', () => {});
      couple(stream, channel);
      app.log.info('Remote SSH tunnel opened');
    });
  });
  app.get(`${base}/ws/desktop`, { websocket: true }, (socket, request) => {
    try { checkOrigin(request); getSession(request); rateLimit(request, 'desktop-ws', 15); } catch { return socket.close(1008); }
    let desktopSocket, localServer, localPeer, channel, displayBridge, opened = false;
    const output = desktopOutput(socket);
    const cleanup = () => {
      output.stop(); desktopSocket?.destroy(); localPeer?.destroy(); channel?.destroy(); displayBridge?.close?.(); localServer?.close();
    };
    socket.once('close', (code) => {
      cleanup();
      if (opened) app.log.info({ code, peakQueueBytes: output.peak() }, 'Remote desktop closed');
    });
    firstMessage(socket, async ({ ticket, telemetry }) => {
      const credentials = takeTicket(ticket, 'desktop');
      // The ticket must belong to the browser's current session.
      if (credentials.sessionId !== getSession(request).id) throw fail('Invalid session');
      track(socket, credentials.sessionId);
      if (socket.readyState !== 1) return;
      try {
        let rdpPort = loopbackPorts.rdp;
        const directDisplay = credentials.display;
        if (!lan || directDisplay !== undefined) {
          let upstream;
          if (!lan) {
            channel = await openChannel('rdp', credentials.deviceId, credentials.sessionId,
              directDisplay !== undefined ? { display: directDisplay } : undefined);
            upstream = channel;
          } else {
            displayBridge = await attachLocalDisplay(directDisplay);
            upstream = displayBridge.socket;
          }
          if (socket.readyState !== 1) return cleanup();
          localServer = net.createServer((peer) => {
            if (localPeer) return peer.destroy();
            localPeer = peer;
            localServer.close();
            couple(peer, upstream);
          });
          localServer.maxConnections = 1;
          await new Promise((resolve, reject) => { localServer.once('error', reject); localServer.listen(0, '127.0.0.1', resolve); });
          rdpPort = localServer.address().port;
        }
        if (socket.readyState !== 1) return cleanup();
        const rdpCredentials = directDisplay !== undefined
          ? { ...credentials, username: credentials.username || 'admin', password: 'x' }
          : credentials;
        desktopSocket = await openDesktop({ guacdPort: config.guacdPort || 4822, rdpPort, ...rdpCredentials,
          onData: output.send, onSocket: (value) => { desktopSocket = value; output.bind(value); },
          onCapabilities: (capabilities) => {
            if (telemetry === true) output.control({ type: 'desktop', ...capabilities });
          } });
        if (socket.readyState !== 1) return cleanup();
        let lastProbe = 0;
        const input = new GuacParser(([opcode, ...args]) => {
          if (opcode !== '') {
            desktopSocket.write(instruction(opcode, ...args));
            return;
          }
          if (args.length !== 2 || args[0] !== 'ping' || !/^\d{1,16}$/.test(args[1]) || Date.now() - lastProbe < 500) return;
          lastProbe = Date.now();
          if (telemetry === true) output.control({ type: 'pong', stamp: args[1], queued: output.buffered() });
          else output.send(instruction('', ...args));
        });
        socket.on('message', (raw, binary) => {
          if (binary || raw.length > 65536 || desktopSocket.writableLength > 1024 * 1024) return socket.close(1008, 'Invalid desktop input');
          try { input.receive(raw.toString('utf8')); } catch { socket.close(1008, 'Invalid desktop input'); }
        });
        desktopSocket.once('close', () => socket.close(1000, 'Desktop closed'));
        desktopSocket.on('error', () => socket.close(1011, 'Desktop error'));
        opened = true;
        app.log.info('Remote desktop opened');
      } catch {
        if (socket.readyState === 1) socket.send(instruction('error', '桌面连接失败，请检查本机服务或登录信息', 512));
        socket.close(1011, 'Desktop unavailable'); cleanup();
      } finally {
        credentials.password = '';
      }
    });
  });
  webTools = await registerRemoteTools({ app, base, webSsh, getSession, checkOrigin, rateLimit, selectDevice, requireOnline,
    openChannel, issueTicket, takeTicket, track, firstMessage });
  for (const item of devices.values()) {
    if (item.sshRef && !registry.hasStaticSSH(item.id)) webTools.configure(item.id, await registry.ssh(item));
  }
  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const [id, value] of challenges) if (value.expires <= now) challenges.delete(id);
    for (const [id, value] of tickets) if (value.expires <= now) tickets.delete(id);
    for (const [id, value] of limits) if (value.until <= now) limits.delete(id);
    for (const [id, value] of sessions) if (value.expires <= now) endSession(id);
    for (const state of connected.values()) {
      if (!state.alive) { state.socket.terminate(); disconnectDevice(state); }
      else { state.alive = false; state.socket.ping(); }
    }
    if (connected.size) persist();
  }, config.heartbeatMs || 15000);
  heartbeat.unref();
  app.addHook('preClose', async () => {
    clearInterval(heartbeat);
    webTools.close();
    for (const id of sessions.keys()) endSession(id);
    for (const state of connected.values()) { disconnectDevice(state); state.socket.terminate(); }
    for (const socket of app.websocketServer.clients) socket.terminate();
    await registry.done();
    await persistPromise;
  });
  return app;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const path = process.env.UMEKO_REMOTE_CONFIG || '/etc/umeko-remote/server.json';
  const config = JSON.parse(await readFile(path, 'utf8'));
  const app = await createRemoteServer(config);
  await app.listen({ port: config.port || 3101, host: config.lan?.address || '127.0.0.1' });
  for (const event of ['SIGINT', 'SIGTERM']) process.on(event, () => app.close().then(() => process.exit(0)));
}
