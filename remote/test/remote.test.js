import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import net from 'node:net';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { createRemoteServer } from '../server.js';
import { loadDevices } from '../devices.js';
import { keyId, loadIdentity, loginWithKey } from '../auth.js';
import { startAgent } from '../agent.js';
import { readSharing, supportsSeparateDesktops, virtualXorg } from '../sharing.js';
import { openSshTunnel } from '../client.js';
import { desktopOutput, GuacParser, instruction } from '../guacamole.js';

async function listen(server) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port; }
async function until(check) { for (let n = 0; n < 100; n++) { if (await check()) return; await delay(20); } throw new Error('Condition timed out'); }
async function key(directory, role) {
  const pair = generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' });
  const id = keyId(publicKey), path = `${directory}/${role}.umeko-key`;
  await writeFile(path, JSON.stringify({ version: 1, keyId: id, privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64') }), { mode: 0o600 });
  return { id, publicKey, path, identity: await loadIdentity(path) };
}
async function fixture(t, extra = {}) {
  const directory = await mkdtemp(`${os.tmpdir()}/umeko-remote-test-`);
  const admin = await key(directory, 'admin'), device = await key(directory, 'device');
  const reservation = net.createServer(), port = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  const origin = `http://127.0.0.1:${port}`, base = `${origin}/remote`;
  const stateFile = `${directory}/state.json`;
  const app = await createRemoteServer({ origin, adminKeys: [admin], device, stateFile, logger: false, heartbeatMs: 100, ...extra });
  await app.listen({ port, host: '127.0.0.1' });
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const post = (path, data, cookie, customOrigin = origin) => fetch(`${base}/api/${path}`, {
    method: 'POST', headers: { origin: customOrigin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(data),
  });
  const status = (cookie) => fetch(`${base}/api/status`, { headers: cookie ? { cookie } : {} });
  return { directory, stateFile, app, origin, base, post, status, admin, device };
}

test('key authentication rejects cross-origin access, wrong keys, replay and role confusion', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.status()).status, 401);
  assert.equal((await f.post('challenge', { role: 'admin', keyId: f.admin.id }, null, 'https://evil.example')).status, 403);
  const challenge = await (await f.post('challenge', { role: 'admin', keyId: f.admin.id })).json();
  const signature = sign(null, Buffer.from(challenge.challenge), f.admin.identity.privateKey).toString('base64');
  const accepted = await f.post('verify', { id: challenge.id, signature });
  assert.equal(accepted.status, 200);
  assert.match(accepted.headers.getSetCookie()[0], /HttpOnly.*SameSite=Strict/i);
  assert.equal((await f.post('verify', { id: challenge.id, signature })).status, 401);
  const invalid = await (await f.post('challenge', { role: 'admin', keyId: f.admin.id })).json();
  const wrong = sign(null, Buffer.from(invalid.challenge), f.device.identity.privateKey).toString('base64');
  assert.equal((await f.post('verify', { id: invalid.id, signature: wrong })).status, 401);
  const confused = await (await f.post('challenge', { role: 'admin', keyId: f.device.id })).json();
  assert.equal((await f.post('verify', { id: confused.id, signature: sign(null, Buffer.from(confused.challenge), f.device.identity.privateKey).toString('base64') })).status, 401);
  const { cookie } = await loginWithKey(f.base, f.admin.identity);
  assert.equal((await f.status(cookie)).status, 200);
  await f.post('logout', {}, cookie);
  assert.equal((await f.status(cookie)).status, 401);
});

test('connector status, native SSH traffic and disconnect cleanup work through outbound WSS channels', async (t) => {
  const f = await fixture(t);
  const echo = net.createServer((socket) => { socket.on('error', () => {}); socket.write('SSH-2.0-test\r\n'); socket.pipe(socket); });
  const sshPort = await listen(echo);
  t.after(() => new Promise((resolve) => echo.close(resolve)));
  const stopAgent = await startAgent({ url: f.base, identity: f.device.path, allowLocal: true, sshPort, rdpPort: sshPort }, () => {});
  t.after(stopAgent);
  const { cookie } = await loginWithKey(f.base, f.admin.identity);
  await until(async () => (await (await f.status(cookie)).json()).device.status?.ssh);
  const tunnel = await openSshTunnel({ url: f.base, identity: f.admin.path, allowLocal: true, port: 0, log: () => {} });
  t.after(() => tunnel.stop());
  const client = net.connect({ port: tunnel.server.address().port, host: '127.0.0.1' });
  let received = '';
  client.on('data', (chunk) => { received += chunk.toString(); });
  client.on('error', () => {});
  t.after(() => client.destroy());
  await until(() => received.includes('SSH-2.0-test'));
  client.write('remote-echo-test\n');
  await until(() => received.includes('remote-echo-test'));
  const closed = once(client, 'close');
  stopAgent();
  await closed;
  await until(async () => !(await (await f.status(cookie)).json()).device.online);
  assert.equal((await f.post('ssh-ticket', {}, cookie)).status, 409);
});

test('registered connectors coexist, isolate tunnels and revoke only the selected device', async (t) => {
  const f = await fixture(t);
  const other = await key(f.directory, 'arm');
  const { cookie } = await loginWithKey(f.base, f.admin.identity);
  const enrollment = { id: other.id, name: 'ARM 服务器', publicKey: other.publicKey };
  await assert.rejects(loginWithKey(f.base, other.identity, 'device'), /401/);
  assert.equal((await f.post('devices/register', enrollment)).status, 401);
  assert.equal((await f.post('devices/register', { ...enrollment, privateKey: 'not-a-public-key' }, cookie)).status, 400);
  const results = await Promise.all([f.post('devices/register', enrollment, cookie), f.post('devices/register', enrollment, cookie)]);
  assert.deepEqual(results.map((response) => response.status).sort(), [201, 409]);
  const saved = await loadDevices({ origin: f.origin, adminKeys: [f.admin], device: f.device, stateFile: f.stateFile });
  assert.equal(saved.entries.get(other.id).name, enrollment.name);

  async function connectDevice(device, text) {
    const endpoint = net.createServer((socket) => socket.on('data', (bytes) => socket.write(text + bytes.toString())));
    const port = await listen(endpoint);
    const stop = await startAgent({ url: f.base, identity: device.path, allowLocal: true, sshPort: port, rdpPort: port }, () => {});
    t.after(() => { stop(); endpoint.close(); });
  }
  await connectDevice(f.device, 'home:');
  await connectDevice(other, 'arm:');
  const readStatus = async () => (await (await f.status(cookie)).json()).devices;
  await until(async () => (await readStatus()).filter((entry) => entry.online && entry.status?.ssh).length === 2);
  assert.equal((await f.post('ssh-ticket', {}, cookie)).status, 409);
  assert.equal((await f.post('desktop-ticket', { deviceId: 'unknown' }, cookie)).status, 404);
  await assert.rejects(openSshTunnel({ url: f.base, identity: f.admin.path, port: 0, allowLocal: true }), /--device/);
  async function tunnel(device, prefix) {
    const instance = await openSshTunnel({ url: f.base, identity: f.admin.path, deviceId: device.id, port: 0, allowLocal: true, log: () => {} });
    t.after(() => instance.stop());
    const peer = net.connect({ host: '127.0.0.1', port: instance.server.address().port });
    peer.write('ping');
    assert.equal((await once(peer, 'data'))[0].toString(), prefix + 'ping');
    return peer;
  }
  const [home, arm] = await Promise.all([tunnel(f.device, 'home:'), tunnel(other, 'arm:')]);
  const ticketBeforeRemoval = await loginWithKey(f.base, other.identity, 'device');
  const armClosed = once(arm, 'close');
  assert.equal((await f.post('devices/remove', { deviceId: other.id }, cookie)).status, 200);
  await armClosed;
  assert.deepEqual((await readStatus()).map((entry) => entry.id), [f.device.id]);
  home.write('again');
  assert.equal((await once(home, 'data'))[0].toString(), 'home:again');
  home.end();
  await assert.rejects(loginWithKey(f.base, other.identity, 'device'), /401/);
  const reloaded = await loadDevices({ origin: f.origin, adminKeys: [f.admin], device: f.device, stateFile: f.stateFile });
  assert.equal(reloaded.entries.has(other.id), false);
  assert.equal((await f.post('devices/register', enrollment, cookie)).status, 201);
  const ws = new WebSocket(`${f.base.replace('http', 'ws')}/ws/device`);
  t.after(() => ws.terminate());
  await once(ws, 'open'); ws.send(JSON.stringify({ ticket: ticketBeforeRemoval.ticket }));
  assert.equal((await once(ws, 'close'))[0], 1008);
});

test('connector executable initializes a key and connects in headless mode', { skip: !process.env.UMEKO_AGENT_TEST_BINARY }, async (t) => {
  const f = await fixture(t);
  const bin = process.env.UMEKO_AGENT_TEST_BINARY;
  const directory = `${f.directory}/native`;
  execFileSync(bin, ['init', directory, 'https://gateway.example/remote', 'Native connector']);
  const configPath = `${directory}/agent.json`;
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const identity = JSON.parse(await readFile(`${directory}/device-public.json`, 'utf8'));
  assert.deepEqual(Object.keys(identity).sort(), ['id', 'name', 'owner', 'proof', 'publicKey']);
  const { cookie } = await loginWithKey(f.base, f.admin.identity);
  assert.equal(identity.owner, 'admin');
  assert.equal((await f.post('devices/register', identity, cookie)).status, 400);
  const { enrollmentMessage, verifySignature } = await import('../auth.js');
  assert.ok(verifySignature(identity.publicKey, enrollmentMessage('https://gateway.example/remote', 'admin', identity.id), identity.proof));
  const deviceKey = await loadIdentity(`${directory}/device.umeko-key`);
  identity.proof = sign(null, enrollmentMessage(f.base, 'admin', identity.id), deviceKey.privateKey).toString('base64');
  assert.equal((await f.post('devices/register', identity, cookie)).status, 201);
  await writeFile(configPath, JSON.stringify({ ...config, url: f.base, allowLocal: true }));
  const agent = spawn(bin, ['run', configPath], { stdio: ['ignore', 'ignore', 'inherit'] });
  t.after(() => { if (agent.exitCode === null) { agent.kill(); return once(agent, 'exit'); } });
  await until(async () => (await (await f.status(cookie)).json()).devices.some((device) => device.id === identity.id && device.online && device.status));
});

test('one-time SSH tickets cannot be replayed and logout closes active tunnels', async (t) => {
  const f = await fixture(t);
  const echo = net.createServer((socket) => socket.pipe(socket));
  const port = await listen(echo);
  t.after(() => new Promise((resolve) => echo.close(resolve)));
  const stop = await startAgent({ url: f.base, identity: f.device.path, allowLocal: true, sshPort: port, rdpPort: port }, () => {});
  t.after(stop);
  const { cookie } = await loginWithKey(f.base, f.admin.identity);
  await until(async () => (await (await f.status(cookie)).json()).device.online);
  const { ticket } = await (await f.post('ssh-ticket', {}, cookie)).json();
  const connect = async () => { const ws = new WebSocket(`${f.base.replace('http', 'ws')}/ws/ssh`); await once(ws, 'open'); ws.send(JSON.stringify({ ticket })); return ws; };
  const first = await connect();
  t.after(() => first.terminate());
  const [message] = await once(first, 'message');
  assert.equal(JSON.parse(message).type, 'ready');
  const replay = await connect();
  const [code] = await once(replay, 'close');
  assert.equal(code, 1008);
  const closed = once(first, 'close');
  await f.post('logout', {}, cookie);
  assert.equal((await closed)[0], 1008);
});

for (const [name, login] of [['interactive', {}], ['automatic', { username: 'local-user', password: 'test,🔐;中文' }]]) {
  test(`desktop ${name} login forwards the correct guacd credentials, relays RDP and handles pings`, async (t) => {
    const peers = new Set();
    let rdpData = '', keyData = '', portFromHandshake;
    const rdp = net.createServer((peer) => { peers.add(peer); peer.on('close', () => peers.delete(peer)); peer.on('data', (data) => { rdpData += data; }); });
    const rdpPort = await listen(rdp);
    const guacd = net.createServer((socket) => {
      peers.add(socket); socket.on('close', () => peers.delete(socket));
      const parser = new GuacParser(([opcode, ...args]) => {
        if (opcode === 'select') socket.write(instruction('args', 'VERSION_1_5_0', 'hostname', 'port', 'username', 'password', 'umeko-image-quality', 'disable-auth'));
        if (opcode === 'connect') {
          assert.equal(args[0], 'VERSION_1_5_0'); assert.equal(args[1], '127.0.0.1');
          assert.equal(args[3], login.username || '');
          assert.equal(args[4], login.password || '');
          assert.equal(args[5], '52');
          assert.equal(args[6], login.password ? 'false' : 'true');
          portFromHandshake = Number(args[2]);
          const peer = net.connect({ host: '127.0.0.1', port: portFromHandshake });
          peers.add(peer); peer.on('close', () => peers.delete(peer));
          peer.once('connect', () => { peer.write('RDP-TEST'); socket.write(instruction('ready', 'test-uuid') + instruction('size', 0, 1024, 768)); });
        }
        if (opcode === 'key') keyData = args.join(',');
        assert.notEqual(opcode, '', 'internal pings must never reach guacd');
      });
      socket.on('data', (data) => parser.receive(data.toString()));
    });
    const guacdPort = await listen(guacd);
    const f = await fixture(t, { guacdPort });
    t.after(() => { for (const peer of peers) peer.destroy(); rdp.close(); guacd.close(); });
    const target = await key(f.directory, 'desktop-target');
    const { cookie } = await loginWithKey(f.base, f.admin.identity);
    assert.equal((await f.post('devices/register', { id: target.id, publicKey: target.publicKey, name: 'RDP target' }, cookie)).status, 201);
    const stop = await startAgent({ url: f.base, identity: target.path, allowLocal: true, sshPort: rdpPort, rdpPort }, () => {});
    t.after(stop);
    await until(async () => (await (await f.status(cookie)).json()).devices.find((device) => device.id === target.id)?.online);
    assert.equal((await f.post('desktop-ticket', { deviceId: f.device.id }, cookie)).status, 409);
    const result = await (await f.post('desktop-ticket', { deviceId: target.id, ...login, width: 1024, height: 768, quality: 52 }, cookie)).json();
    assert.deepEqual(Object.keys(result), ['ticket']);
    const { ticket } = result;
    for (const response of [await (await f.status(cookie)).text(), await readFile(f.stateFile + '.devices', 'utf8')]) {
      assert.ok(!response.includes('test,🔐;中文'));
    }
    const socket = new WebSocket(`${f.base.replace('http', 'ws')}/ws/desktop`, { headers: { cookie, origin: f.origin } });
    t.after(() => socket.terminate());
    let output = '';
    const controls = [];
    socket.on('message', (data, binary) => {
      if (binary) controls.push(JSON.parse(data.toString()));
      else output += data;
    });
    await once(socket, 'open'); socket.send(JSON.stringify({ ticket, telemetry: true }));
    await until(() => output.includes('test-uuid') && rdpData === 'RDP-TEST');
    assert.deepEqual(controls[0], { type: 'desktop', imageQuality: true });
    assert.ok(portFromHandshake > 0);
    socket.send(instruction('', 'ping', '12345'));
    await until(() => controls.some((control) => control.type === 'pong' && control.stamp === '12345'));
    socket.send(instruction('key', 97, 1));
    await until(() => keyData === '97,1');
  });
}

test('desktop traffic pauses under backpressure, resumes in order, and times out a sustained stall', async () => {
  const events = [];
  const browser = {
    readyState: 1, bufferedAmount: 0,
    send(value) { events.push(value); this.bufferedAmount += Buffer.byteLength(value); },
    close(code) { events.push(code); this.readyState = 3; },
  };
  const upstream = { pause() { events.push('pause'); }, resume() { events.push('resume'); } };
  const output = desktopOutput(browser, { high: 10, low: 4, timeoutMs: 100 });
  try {
    output.bind(upstream);
    output.send('1234567890');
    assert.deepEqual(events, ['1234567890', 'pause']);
    output.control({ type: 'pong' });
    assert.ok(Buffer.isBuffer(events.at(-1)));
    browser.bufferedAmount = 3;
    await until(() => events.at(-1) === 'resume');
    output.send('abcdefghij');
    assert.equal(events.at(-1), 'pause');
    await until(() => events.at(-1) === 1013);
    assert.ok(output.peak() >= 10);
  } finally { output.stop(); }
});

test('expired sessions lose HTTP access and close their active sockets', async (t) => {
  const f = await fixture(t, { sessionMs: 400 });
  const echo = net.createServer((socket) => socket.pipe(socket));
  const port = await listen(echo);
  t.after(() => new Promise((resolve) => echo.close(resolve)));
  const stop = await startAgent({ url: f.base, identity: f.device.path, allowLocal: true, sshPort: port, rdpPort: port }, () => {});
  t.after(stop);
  const { cookie } = await loginWithKey(f.base, f.admin.identity);
  assert.equal((await f.status(cookie)).status, 200);
  await until(async () => (await (await f.status(cookie)).json()).device.online);
  const { ticket } = await (await f.post('ssh-ticket', {}, cookie)).json();
  const socket = new WebSocket(`${f.base.replace('http', 'ws')}/ws/ssh`);
  t.after(() => socket.terminate());
  await once(socket, 'open'); socket.send(JSON.stringify({ ticket }));
  await once(socket, 'message');
  const [code] = await once(socket, 'close');
  assert.equal(code, 1008);
  assert.equal((await f.status(cookie)).status, 401);
});

test('Guacamole parser handles UTF-8 code points and fragmented instructions', () => {
  const actual = [];
  const parser = new GuacParser((value) => actual.push(value));
  const input = instruction('name', '电脑😀') + instruction('key', 97, 1);
  for (const character of input) parser.receive(character);
  assert.deepEqual(actual, [['name', '电脑😀'], ['key', '97', '1']]);
});

const userKey = (username, item, label = 'office') => ({ username, id: item.id, publicKey: item.publicKey, label });
const userLogin = (f, username, item) => loginWithKey(f.base, { ...item.identity, username });
async function signedDevice(f, owner, item) {
  const { enrollmentMessage } = await import('../auth.js');
  const proof = sign(null, enrollmentMessage(f.base, owner, item.id), item.identity.privateKey).toString('base64');
  return { id: item.id, publicKey: item.publicKey, owner, proof, name: 'Linux' };
}

test('admin issues multiple login keys, revokes only one active session and persists the revocation', async (t) => {
  const f = await fixture(t);
  const { cookie } = await loginWithKey(f.base, f.admin.identity);
  const first = await key(f.directory, 'office'), second = await key(f.directory, 'travel');
  const list = (cookie) => fetch(f.base + '/api/users', { headers: { cookie } });
  assert.equal((await f.post('challenge', { role: 'user', keyId: first.id })).status, 400);
  assert.equal((await f.post('challenge', { role: 'user', username: 'alice', keyId: first.id, password: 'test' })).status, 400);
  assert.equal((await f.post('users/create', userKey('alice', first))).status, 401);
  assert.equal((await f.post('users/create', userKey('alice', f.device), cookie)).status, 409);
  assert.equal((await f.post('users/create', userKey('ALICE', first), cookie)).status, 200);
  await assert.rejects(userLogin(f, 'admin', first), /401/);
  await assert.rejects(userLogin(f, 'alice', f.admin), /401/);
  await assert.rejects(loginWithKey(f.base, first.identity, 'device'), /401/);
  const a = await userLogin(f, 'alice', first);
  assert.equal((await list(a.cookie)).status, 403);
  for (const op of ['create', 'issue', 'enabled', 'revoke', 'delete']) {
    assert.equal((await f.post('users/' + op, userKey('bob', second), a.cookie)).status, 403);
  }
  assert.equal((await f.post('users/create', userKey('bob', first), cookie)).status, 409);
  assert.equal((await f.post('users/issue', userKey('alice', second, 'travel'), cookie)).status, 200);
  const b = await userLogin(f, 'alice', second);
  const result = await (await list(cookie)).json();
  assert.deepEqual(result.users[1].keys.map((k) => k.label), ['office', 'travel']);
  assert.doesNotMatch(JSON.stringify(result), /privateKey|publicKey/);
  assert.equal((await f.post('users/revoke', { username: 'admin', keyId: f.admin.id }, cookie)).status, 409);
  assert.equal((await f.post('users/revoke', { username: 'alice', keyId: first.id }, cookie)).status, 200);
  assert.equal((await f.status(a.cookie)).status, 401);
  assert.equal((await f.status(b.cookie)).status, 200);
  await assert.rejects(userLogin(f, 'alice', first), /401/);
  assert.equal((await f.post('users/issue', userKey('alice', first), cookie)).status, 409);
  const restored = await loadDevices({ origin: f.origin, stateFile: f.stateFile, adminKeys: [f.admin], device: f.device });
  assert.ok(!restored.loginKey('alice', first.id));
  assert.equal(restored.loginKey('alice', second.id).id, second.id);
  assert.equal((await f.post('users/enabled', { username: 'alice', enabled: false }, cookie)).status, 200);
  assert.equal((await f.status(b.cookie)).status, 401);
  await assert.rejects(userLogin(f, 'alice', second), /401/);
  assert.equal((await f.post('users/delete', { username: 'alice' }, cookie)).status, 200);
  assert.equal((await list(cookie)).status, 200);
});

test('device ownership covers desktop, native and web SSH, SFTP, enrollment, revocation and offline state', async (t) => {
  const f = await fixture(t);
  const admin = (await loginWithKey(f.base, f.admin.identity)).cookie;
  const users = {};
  for (const name of ['alice', 'bob']) {
    const id = await key(f.directory, name);
    await f.post('users/create', userKey(name, id), admin);
    users[name] = (await userLogin(f, name, id)).cookie;
  }
  const { alice, bob } = users;
  const target = await key(f.directory, 'agent');
  const register = await signedDevice(f, 'alice', target);
  const deviceId = target.id;
  assert.equal((await f.post('devices/register', { ...register, owner: 'bob' }, bob)).status, 400);
  assert.equal((await f.post('devices/register', { ...register, proof: undefined }, alice)).status, 400);
  assert.equal((await f.post('devices/register', register, alice)).status, 201);
  assert.equal((await f.post('devices/rename', { deviceId, name: '专属' }, alice)).status, 200);
  const devices = async (cookie) => (await (await f.status(cookie)).json()).devices;
  assert.equal((await devices(alice))[0].name, '专属');
  assert.deepEqual(await devices(bob), []);
  assert.deepEqual((await devices(admin)).map((d) => d.id), [f.device.id]);
  const endpoint = net.createServer((peer) => peer.pipe(peer));
  const port = await listen(endpoint);
  const stop = await startAgent({ url: f.base, identity: target.path, allowLocal: true, sshPort: port, rdpPort: port }, () => {});
  t.after(() => { stop(); endpoint.close(); });
  await until(async () => (await devices(alice))[0].online);
  const ssh = { deviceId, username: 'test', hostKeySha256: 'SHA256:' + 'A'.repeat(43) };
  const setup = await (await f.post('devices/ssh', ssh, alice)).json();
  assert.match(setup.authorizedKey, /^from="127.0.0.1",restrict,pty ssh-ed25519 /);
  assert.ok(!JSON.stringify(setup).includes('PRIVATE'));
  for (const foreign of [bob, admin]) {
    for (const op of ['desktop-ticket', 'ssh-ticket', 'terminal-ticket', 'devices/remove', 'devices/ssh', 'devices/rename', 'files/mkdir']) {
      assert.equal((await f.post(op, ssh, foreign)).status, 404, op);
    }
    for (const op of ['devices/ssh', 'files', 'files/download']) {
      assert.equal((await fetch(f.base + '/api/' + op + '?deviceId=' + deviceId, { headers: { cookie: foreign } })).status, 404);
    }
    assert.equal((await fetch(f.base + '/api/files/upload?deviceId=' + deviceId, {
      method: 'POST', body: Buffer.from('x'), headers: { cookie: foreign, origin: f.origin, 'content-type': 'application/octet-stream' },
    })).status, 404);
  }
  for (const login of [{ password: {} }, { username: '', password: 'test' }, { username: 'x'.repeat(129) },
    { password: 'x'.repeat(513) }, { password: 'x\0y' }]) {
    assert.equal((await f.post('desktop-ticket', { deviceId, ...login }, alice)).status, 400);
  }
  assert.equal((await f.post('desktop-ticket', { deviceId, password: 'test' }, alice)).status, 200);
  assert.equal((await f.post('desktop-ticket', { deviceId, username: 'local', password: 'test' }, bob)).status, 404);
  assert.equal((await f.post('desktop-ticket', {}, alice)).status, 200);
  assert.equal((await f.post('terminal-ticket', {}, alice)).status, 200);
  const { ticket } = await (await f.post('ssh-ticket', {}, alice)).json();
  const socket = new WebSocket(f.base.replace('http', 'ws') + '/ws/ssh');
  t.after(() => socket.terminate());
  await once(socket, 'open'); socket.send(JSON.stringify({ ticket }));
  await once(socket, 'message');
  const closed = once(socket, 'close');
  await f.post('users/enabled', { username: 'alice', enabled: false }, admin);
  await closed;
  await assert.rejects(loginWithKey(f.base, target.identity, 'device'), /401/);
  assert.equal((await f.status(alice)).status, 401);
  assert.equal((await f.status(bob)).status, 200);
  assert.equal((await f.post('users/delete', { username: 'alice' }, admin)).status, 409);
  const restored = await loadDevices({ origin: f.origin, stateFile: f.stateFile, adminKeys: [f.admin], device: f.device });
  assert.equal(restored.active('alice'), false);
  assert.equal(restored.owned('alice')[0].id, deviceId);
  assert.equal((await restored.ssh(restored.entries.get(deviceId))).username, 'test');
  assert.doesNotMatch(await readFile(f.stateFile + '.devices', 'utf8'), /PRIVATE KEY|privateKey/);
});

test('configured admin key can be retired persistently after adding a backup', async (t) => {
  const f = await fixture(t);
  const original = await loginWithKey(f.base, f.admin.identity);
  const backup = await key(f.directory, 'recovery');
  assert.equal((await f.post('users/issue', userKey('admin', backup), original.cookie)).status, 200);
  const active = await userLogin(f, 'admin', backup);
  assert.equal((await f.post('users/revoke', { username: 'admin', keyId: f.admin.id }, active.cookie)).status, 200);
  assert.equal((await f.status(original.cookie)).status, 401);
  const restored = await loadDevices({ origin: f.origin, stateFile: f.stateFile, adminKeys: [f.admin], device: f.device });
  assert.ok(!restored.loginKey('admin', f.admin.id));
  assert.ok(restored.loginKey('admin', backup.id));
  assert.equal((await f.post('users/revoke', { username: 'admin', keyId: backup.id }, active.cookie)).status, 409);
});

test('sharing commands preserve enrollment and allocate non-reusable desktop addresses', async (t) => {
  const directory = await mkdtemp(os.tmpdir() + '/umeko-share-');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = directory + '/agent.json';
  const run = (...args) => execFileSync(process.execPath, ['remote/connector.js', ...args], { stdio: 'pipe' });
  const config = async () => JSON.parse(await readFile(path));
  run('init', directory, 'https://gateway.example/remote', 'demo', 'alice');
  const initial = await config(), proof = await readFile(directory + '/device-public.json');
  const bob = 'bob@' + 'b'.repeat(32);
  run('share', path, bob);
  run('share', path, bob);
  assert.deepEqual((await config()).sharedUsers, [{ account: bob, slot: 1 }]);
  assert.throws(() => run('share', path, 'bob@' + 'c'.repeat(32)));
  assert.throws(() => run('init', directory, initial.url, 'replacement', 'bob'));
  assert.deepEqual(await readFile(directory + '/device-public.json'), proof);
  run('unshare', path, 'bob');
  run('share', path, 'carol@' + 'a'.repeat(32));
  const current = await config();
  assert.deepEqual(current.sharedUsers, [{ account: 'carol@' + 'a'.repeat(32), slot: 2 }]);
  assert.equal(current.owner, 'alice');
  assert.equal(current.identity, initial.identity);
  assert.equal(current.sshPort, initial.sshPort);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.ok(supportsSeparateDesktops('[Sessions]\r\nPolicy = UBI ; required'));
  const xorg = '[Globals]\nport=tcp://127.0.0.1:3389\n[Xorg]\nport=-1\ncode=20';
  assert.ok(virtualXorg(xorg, 3389));
  assert.ok(!virtualXorg(xorg, 3390));
  assert.ok(!virtualXorg(xorg.replace('-1', '5900'), 3389));
  for (const ini of ['[Security]\nPolicy=UBI', '[Sessions]\n;Policy=UBI', '[Sessions]\nPolicy=Default',
    '[Sessions]\nPolicy=UBI\nPolicy=Default']) assert.ok(!supportsSeparateDesktops(ini));
  assert.throws(() => readSharing({ ...current, sharedUsers: [...current.sharedUsers, { account: bob, slot: 2 }] }));
});

test('one connector assigns two members distinct and stable RDP sources for a single Linux login', async (t) => {
  const peers = new Set(), sources = [], names = [];
  const track = (socket) => { peers.add(socket); socket.on('error', () => {}); socket.on('close', () => peers.delete(socket)); };
  const rdp = net.createServer((peer) => { track(peer); peer.once('data', () => sources.push(peer.remoteAddress)); });
  const rdpPort = await listen(rdp);
  const guacd = net.createServer((socket) => {
    track(socket);
    const parser = new GuacParser(([opcode, ...args]) => {
      if (opcode === 'select') socket.write(instruction('args', 'hostname', 'port', 'username'));
      if (opcode !== 'connect') return;
      names.push(args[2]);
      const target = net.connect({ host: args[0], port: Number(args[1]) });
      track(target);
      target.on('connect', () => { target.write('RDP'); socket.write(instruction('ready', 'uuid')); });
      target.on('close', () => socket.destroy());
      socket.on('close', () => target.destroy());
    });
    socket.on('data', (data) => parser.receive(data.toString()));
  });
  const f = await fixture(t, { guacdPort: await listen(guacd) });
  t.after(() => { for (const socket of peers) socket.destroy(); rdp.close(); guacd.close(); });
  const admin = (await loginWithKey(f.base, f.admin.identity)).cookie;
  const status = async (cookie) => (await f.status(cookie)).json();
  const add = async (name, suffix = '') => {
    const item = await key(f.directory, name + suffix);
    assert.ok((await f.post('users/create', userKey(name, item), admin)).ok);
    return (await userLogin(f, name, item)).cookie;
  };
  const alice = await add('alice'), bob = await add('bob'), carol = await add('carol');
  const deviceId = f.device.id;
  const sharedUsers = [{ account: (await status(alice)).shareCode, slot: 7 }, { account: (await status(bob)).shareCode, slot: 9 }];
  const config = { url: f.base, identity: f.device.path, allowLocal: true, rdpPort, sshPort: rdpPort,
    sharedUsers, nextDesktop: 10, systemUser: 'workstation' };
  let ready = false;
  const stop = await startAgent(config, () => {}, { checkDesktop: async () => ready, refreshMs: 25 });
  t.after(stop);
  await until(async () => (await status(alice)).device?.desktopBlocked);
  assert.equal((await f.post('desktop-ticket', { deviceId }, alice)).status, 409);
  assert.equal((await f.post('ssh-ticket', { deviceId }, alice)).status, 200);
  assert.equal((await status(carol)).devices.length, 0);
  assert.equal((await f.post('ssh-ticket', { deviceId }, carol)).status, 404);
  assert.deepEqual((await status(admin)).device.sharedWith, ['alice', 'bob']);
  assert.deepEqual((await status(alice)).device.sharedWith, []);
  assert.equal((await status(alice)).device.managed, false);
  assert.equal((await fetch(f.base + '/api/devices/ssh?deviceId=' + deviceId, { headers: { cookie: alice } })).status, 403);
  for (const op of ['rename', 'remove', 'ssh']) {
    assert.equal((await f.post('devices/' + op, { deviceId, name: 'bad' }, alice)).status, 404);
  }
  // Re-read the live ACL and session policy, without restarting the agent.
  config.sharedUsers = [];
  await until(async () => !(await status(alice)).device);
  ready = true;
  config.sharedUsers = sharedUsers;
  await until(async () => (await status(alice)).device?.status?.rdp);
  assert.equal((await f.post('desktop-ticket', { deviceId, username: 'root' }, alice)).status, 409);
  async function connect(cookie) {
    const response = await f.post('desktop-ticket', { deviceId, password: 'temporary', account: sharedUsers[1].account }, cookie);
    assert.equal(response.status, 200);
    const socket = new WebSocket(f.base.replace('http', 'ws') + '/ws/desktop', { headers: { origin: f.origin, cookie } });
    t.after(() => socket.terminate());
    const count = sources.length;
    await once(socket, 'open');
    socket.send(JSON.stringify(await response.json()));
    await until(() => sources.length > count);
    return socket;
  }
  const owner = await connect(admin), first = await connect(alice), other = await connect(bob);
  first.close();
  await once(first, 'close');
  const again = await connect(alice);
  assert.deepEqual(sources, ['127.0.0.1', '127.64.0.7', '127.64.0.9', '127.64.0.7']);
  assert.deepEqual(names, Array(4).fill('workstation'));
  config.sharedUsers = sharedUsers.slice(1);
  await until(() => again.readyState === 3);
  assert.equal(other.readyState, 1);
  assert.equal(owner.readyState, 1);
  await until(async () => !(await status(alice)).device);
  assert.equal((await f.post('ssh-ticket', { deviceId }, alice)).status, 404);
  for (const action of ['enabled', 'delete']) assert.ok((await f.post('users/' + action, { username: 'bob', enabled: false }, admin)).ok);
  const replacement = await add('bob', '-new');
  assert.equal((await status(replacement)).devices.length, 0);
  assert.equal((await f.post('desktop-ticket', { deviceId }, replacement)).status, 404);
  assert.equal(owner.readyState, 1);
});

test('super admin can list and directly attach to any desktop instance while guests are forbidden', async (t) => {
  const peers = new Set(), openedDisplays = [];
  let closedBridges = 0;
  const track = (socket) => { peers.add(socket); socket.on('error', () => {}); socket.on('close', () => peers.delete(socket)); };
  const directServer = net.createServer((peer) => { track(peer); peer.once('data', (chunk) => openedDisplays.push(chunk.toString())); });
  const directPort = await listen(directServer);
  const guacd = net.createServer((socket) => {
    track(socket);
    const parser = new GuacParser(([opcode, ...args]) => {
      if (opcode === 'select') socket.write(instruction('args', 'hostname', 'port', 'username', 'password'));
      if (opcode !== 'connect') return;
      const target = net.connect({ host: args[0], port: Number(args[1]) });
      track(target);
      target.on('connect', () => { target.write(`ATTACH:${args[2]}`); socket.write(instruction('ready', 'uuid')); });
      target.on('close', () => socket.destroy());
      socket.on('close', () => target.destroy());
    });
    socket.on('data', (data) => parser.receive(data.toString()));
  });
  const f = await fixture(t, { guacdPort: await listen(guacd) });
  t.after(() => { for (const socket of peers) socket.destroy(); directServer.close(); guacd.close(); });
  const admin = (await loginWithKey(f.base, f.admin.identity)).cookie;
  const aliceKey = await key(f.directory, 'alice-display');
  assert.ok((await f.post('users/create', userKey('alice', aliceKey), admin)).ok);
  const alice = (await userLogin(f, 'alice', aliceKey)).cookie;
  const status = async (cookie) => (await f.status(cookie)).json();
  const deviceId = f.device.id;
  const mockDisplays = [
    { display: 10, managed: false, startedAt: '2026-11-15T12:00:00.000Z', apps: ['Antigravity', 'Chrome'], hasChansrv: true },
    { display: 11, managed: true, startedAt: '2026-12-25T08:39:00.000Z', apps: [], hasChansrv: true },
  ];
  const requestedDisplays = [];
  const config = {
    url: f.base, identity: f.device.path, allowLocal: true, rdpPort: directPort, sshPort: directPort,
    sharedUsers: [{ account: (await status(alice)).shareCode, slot: 1 }], nextDesktop: 2, systemUser: 'workstation',
  };
  const stop = await startAgent(config, () => {}, {
    checkDesktop: async () => true,
    refreshMs: 25,
    listDisplays: async () => mockDisplays,
    openDisplay: async (display) => {
      requestedDisplays.push(display);
      const sock = net.connect({ host: '127.0.0.1', port: directPort });
      track(sock);
      await once(sock, 'connect');
      let closed = false;
      return { socket: sock, close: () => { if (!closed) { closed = true; closedBridges++; sock.destroy(); } } };
    },
  });
  t.after(stop);
  await until(async () => (await status(admin)).device?.displays?.length === 2);
  const adminStatus = await status(admin);
  assert.equal(adminStatus.isAdmin, true);
  assert.deepEqual(adminStatus.device.displays.map((d) => d.display), [10, 11]);

  await until(async () => (await status(alice)).device?.status?.rdp);
  const aliceStatus = await status(alice);
  assert.equal(aliceStatus.isAdmin, false);
  assert.equal(aliceStatus.device.displays, undefined);
  assert.equal((await f.post('desktop-ticket', { deviceId, display: 10 }, alice)).status, 403);
  assert.equal((await f.post('desktop-ticket', { deviceId, display: -1 }, admin)).status, 400);
  assert.equal((await f.post('desktop-ticket', { deviceId, display: '10' }, admin)).status, 400);

  const ticketRes = await f.post('desktop-ticket', { deviceId, display: 10 }, admin);
  assert.equal(ticketRes.status, 200);
  const ws = new WebSocket(f.base.replace('http', 'ws') + '/ws/desktop', { headers: { origin: f.origin, cookie: admin } });
  t.after(() => ws.terminate());
  await once(ws, 'open');
  ws.send(JSON.stringify(await ticketRes.json()));
  await until(() => openedDisplays.length === 1);
  assert.deepEqual(requestedDisplays, [10]);
  assert.equal(openedDisplays[0], 'ATTACH:workstation');
  ws.close();
  await until(() => closedBridges === 1);
});
