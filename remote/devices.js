import { createPublicKey, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import ssh2 from 'ssh2';
import { accountName, digest, enrollmentMessage, keyId, validSystemUser, verifySignature } from './auth.js';

const error = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const admin = 'admin';
const validLabel = (value) => typeof value === 'string' && value.trim() &&
  value.length <= 80 && !/[\x00-\x1f\x7f]/.test(value);

function identity(value) {
  if (typeof value?.publicKey !== 'string' || value.publicKey.length > 256 ||
      !/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/.test(value.publicKey)) {
    throw error('请提供 Ed25519 公钥');
  }
  let key;
  try { key = createPublicKey(value.publicKey); } catch { throw error('公钥格式不正确'); }
  if (key.asymmetricKeyType !== 'ed25519') throw error('需要 Ed25519 公钥');
  const publicKey = key.export({ type: 'spki', format: 'pem' });
  const id = keyId(publicKey);
  if (value.id !== undefined && value.id !== id) throw error('密钥 ID 与公钥不匹配');
  return { id, publicKey };
}
function label(value) {
  if (!validLabel(value)) throw error('请输入 1–80 个字符的名称');
  return value.trim();
}
async function read(path, fallback) {
  if (!path) return fallback;
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (err) { if (err.code !== 'ENOENT') throw err; return fallback; }
}
async function save(path, value) {
  if (!path) throw error('此网关未启用持久化管理', 409);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    await rename(temp, path);
  } finally { await unlink(temp).catch(() => {}); }
}

export async function loadDevices(config) {
  const entries = new Map();
  const base = !config.lan && config.stateFile;
  const gateway = new URL(config.origin).origin + (config.path || '/remote');
  const usersFile = base && base + '.users', devicesFile = base && base + '.devices';
  const saved = await read(usersFile, { version: 1, users: [], revoked: [] });
  if (saved.version !== 1 || !Array.isArray(saved.users) || !Array.isArray(saved.revoked)) throw new Error('无效的账号数据库');
  const revoked = new Set(saved.revoked);
  const users = new Map([[admin, { username: admin, enabled: true, keys: [] }]]);
  const used = new Set(revoked);
  function loadKey(user, key) {
    const item = identity(key);
    if (used.has(item.id)) throw new Error('登录公钥重复或已撤销');
    used.add(item.id);
    user.keys.push({ ...item, label: label(key.label), createdAt: key.createdAt || null, configured: !!key.configured });
  }
  for (const [i, key] of config.adminKeys.entries()) {
    if (!revoked.has(identity(key).id)) loadKey(users.get(admin), { ...key, configured: true, label: key.label || '初始密钥 ' + (i + 1) });
  }
  for (const record of saved.users) {
    const username = accountName(record.username);
    if (username !== admin && users.has(username)) throw new Error('用户名重复');
    const user = username === admin ? users.get(admin) : { username, enabled: record.enabled === true, keys: [], createdAt: record.createdAt, accountId: record.accountId };
    for (const key of record.keys) loadKey(user, { ...key, configured: false });
    users.set(username, user);
  }
  if (!users.get(admin).keys.length) throw new Error('至少保留一把管理员密钥');

  function loadDevice(value, managed = false) {
    const device = identity(value);
    if (entries.has(device.id) || used.has(device.id)) throw new Error('设备身份重复或与登录身份冲突');
    const owner = managed && value.owner !== undefined ? accountName(value.owner) : admin;
    if (!users.has(owner)) throw new Error('设备所属账号不存在');
    if (owner !== admin && Object.hasOwn(config.webSshByDevice || {}, device.id)) throw new Error('网关预设的 SSH 设备仅限管理员');
    const entry = { ...device, name: label(value.name || '我的电脑'), owner, managed };
    if (!managed) Object.assign(entry, { desktopUser: value.desktopUser || '', webSsh: value.webSsh });
    if (managed && value.sshRef) {
      if (!/^[a-f0-9-]{36}$/.test(value.sshRef)) throw new Error('无效的 SSH 配置编号');
      entry.sshRef = value.sshRef;
    }
    entries.set(entry.id, entry);
  }
  if (config.lan) entries.set('local', { id: 'local', owner: admin, name: config.lan.name || '我的电脑',
    desktopUser: config.desktopUser || '', webSsh: config.webSsh });
  else {
    if (config.device) loadDevice({ ...config.device, desktopUser: config.desktopUser, webSsh: config.webSsh });
    for (const value of config.devices || []) loadDevice(value);
    for (const value of await read(devicesFile, [])) loadDevice(value, true);
  }

  // Serialize account, key and enrollment writes across all sessions. Check the
  // calling session again after queued writes, including revocation, have committed.
  let pending = Promise.resolve();
  function change(authorize, update) {
    const result = pending.then(() => {
      if (!base) throw error('此网关未启用账号和设备管理', 409);
      return update(authorize());
    });
    pending = result.catch(() => {});
    return result;
  }
  const owned = (owner) => [...entries.values()].filter((item) => item.owner === owner);
  const managedFor = (session, id) => {
    const device = entries.get(id);
    if (!device?.managed || device.owner !== session.username) throw error('设备不存在或由网关配置管理', 404);
    return device;
  };
  const saveDevices = (next) => save(devicesFile, [...next.values()].filter((item) => item.managed));
  const file = (ref) => base + '.ssh/' + ref + '.json';
  const hasStaticSSH = (id) => Object.hasOwn(config.webSshByDevice || {}, id);
  const ssh = async (device) => {
    if (!device.sshRef) return null;
    const setting = await read(file(device.sshRef), null);
    if (setting?.deviceId !== device.id || setting?.owner !== device.owner) throw error('设备 SSH 配置不匹配', 409);
    return setting;
  };
  const active = (name) => users.get(name)?.enabled === true;
  return {
    entries, canEnroll: !!base, done: () => pending, owned, active, ssh, hasStaticSSH,
    // Public account reference. Key rotation preserves it, deleting and recreating a name does not.
    shareCode(name) {
      const user = users.get(name);
      if (!user) return null;
      const ref = digest(JSON.stringify([gateway, name, user.accountId || user.createdAt || 'legacy'])).slice(0, 32);
      return name + '@' + ref;
    },
    loginKey(name, id) { return active(name) && users.get(name).keys.find((key) => key.id === id); },
    list() {
      return [...users.values()].map(({ username, enabled, keys, createdAt }) => ({
        username, enabled, createdAt, deviceCount: owned(username).length,
        keys: keys.map(({ id, label, createdAt }) => ({ id, label, createdAt })),
      }));
    },
    manage(authorize, action, data, invalidate) {
      return change(authorize, async () => {
        if (!data || typeof data !== 'object' || 'privateKey' in data || 'password' in data) throw error('仅接受公钥');
        const username = accountName(data.username);
        const current = users.get(username);
        if (action === 'create' && current) throw error('该用户名已使用', 409);
        if (action !== 'create' && !current) throw error('用户不存在', 404);
        const now = new Date().toISOString();
        const user = current ? { ...current, keys: [...current.keys] } : { username, enabled: true, createdAt: now, accountId: randomUUID(), keys: [] };
        const next = new Map(users), removed = new Set(revoked);
        next.set(username, user);
        let key;
        if (action === 'create' || action === 'issue') {
          if (action === 'create' && users.size >= 512) throw error('用户数量已达上限', 409);
          if (user.keys.length >= 32) throw error('该用户最多保留 32 把密钥', 409);
          key = { ...identity(data), label: label(data.label), createdAt: now };
          if (used.has(key.id) || entries.has(key.id) || hasStaticSSH(key.id)) throw error('请使用全新密钥', 409);
          user.keys.push(key);
        } else if (action === 'revoke') {
          key = user.keys.find((item) => item.id === data.keyId);
          if (!key) throw error('该用户没有这把密钥', 404);
          if (username === admin && user.keys.length === 1) throw error('必须保留至少一把管理员密钥', 409);
          user.keys = user.keys.filter((item) => item !== key);
          removed.add(key.id);
        } else if (action === 'enabled') {
          if (username === admin || typeof data.enabled !== 'boolean') throw error('不能修改此账户状态');
          user.enabled = data.enabled;
        } else if (action === 'delete') {
          if (username === admin || user.enabled || owned(username).length) throw error('请先移除所属设备并停用普通用户', 409);
          for (const item of user.keys) removed.add(item.id);
          next.delete(username);
        } else throw error('无效的管理操作');
        await save(usersFile, { version: 1, revoked: [...removed], users: [...next.values()].map((item) =>
          ({ ...item, keys: item.keys.filter((k) => !k.configured) })) });
        if (action === 'delete') users.delete(username);
        else users.set(username, user);
        if (key) used.add(key.id);
        for (const id of removed) revoked.add(id);
        if (action === 'revoke') invalidate(username, key.id);
        else if (!user.enabled) invalidate(username);
        return { ok: true, keyId: key?.id };
      });
    },
    add(value, authorize) {
      return change(authorize, async ({ username: owner }) => {
        if (Object.hasOwn(value || {}, 'privateKey')) throw error('请使用 device-public.json 公钥登记文件');
        const device = { ...identity(value), name: label(value.name), owner, managed: true };
        if (owner !== admin || value.owner !== undefined || value.proof !== undefined) {
          if (value.owner !== owner || typeof value.proof !== 'string' ||
            !verifySignature(device.publicKey, enrollmentMessage(gateway, owner, device.id), value.proof)) {
            throw error('设备签名不匹配，请使用当前网关地址和本人的用户名重新初始化连接器');
          }
        }
        if (entries.has(device.id) || used.has(device.id) || (hasStaticSSH(device.id) && owner !== admin)) {
          throw error('该设备密钥不可用', 409);
        }
        if (owned(owner).length >= 64) throw error('该用户设备数量已达上限', 409);
        await saveDevices(new Map(entries).set(device.id, device));
        entries.set(device.id, device);
        return device;
      });
    },
    rename(id, name, authorize) {
      return change(authorize, async (session) => {
        const device = { ...managedFor(session, id), name: label(name) };
        await saveDevices(new Map(entries).set(id, device));
        entries.set(id, device);
        return { ok: true };
      });
    },
    configureSSH(id, data, authorize, onChange) {
      return change(authorize, async (session) => {
        const device = managedFor(session, id);
        if (hasStaticSSH(id)) throw error('此 SSH 配置由网关管理', 409);
        const { username, hostKeySha256 } = data;
        if (!validSystemUser(username) ||
            typeof hostKeySha256 !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(hostKeySha256)) {
          throw error('请填写有效的系统用户名和 Ed25519 主机指纹');
        }
        const previous = await ssh(device);
        const pair = previous || ssh2.utils.generateKeyPairSync('ed25519');
        const setting = { owner: device.owner, deviceId: id, username, hostKeySha256, public: pair.public, private: pair.private };
        const updated = { ...device, sshRef: device.sshRef || randomUUID() };
        await save(file(updated.sshRef), setting);
        if (!device.sshRef) await saveDevices(new Map(entries).set(id, updated));
        entries.set(id, updated);
        onChange(setting);
        return { ok: true };
      });
    },
    remove(id, authorize, onRemove) {
      return change(authorize, async (session) => {
        const device = managedFor(session, id);
        const next = new Map(entries);
        next.delete(id);
        await saveDevices(next);
        entries.delete(id);
        onRemove(id);
        if (device.sshRef) await unlink(file(device.sshRef)).catch((err) => { if (err.code !== 'ENOENT') throw err; });
        return { ok: true };
      });
    },
  };
}
