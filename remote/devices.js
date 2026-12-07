import { createPublicKey } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { keyId } from './auth.js';

const error = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const maximumDevices = 64;

function publicDevice(value) {
  if (typeof value?.name !== 'string' || !value.name.trim() || value.name.length > 80 ||
      /[\x00-\x1f\x7f]/.test(value.name) || typeof value.publicKey !== 'string' ||
      !/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/.test(value.publicKey) ||
      value.publicKey.length > 256) throw error('请输入设备名称和有效的 Ed25519 公钥');
  let key;
  try { key = createPublicKey(value.publicKey); } catch { throw error('无效的 Ed25519 公钥'); }
  if (key.asymmetricKeyType !== 'ed25519') throw error('需要 Ed25519 公钥');
  const publicKey = key.export({ type: 'spki', format: 'pem' });
  const id = keyId(publicKey);
  if (value.id !== undefined && value.id !== id) throw error('设备 ID 与公钥不匹配');
  return { id, name: value.name.trim(), publicKey };
}

export async function loadDevices(config) {
  const entries = new Map();
  const staticDevice = (value) => {
    const device = publicDevice({ ...value, name: value?.name || '我的电脑' });
    if (entries.has(device.id) || config.adminKeys.some((key) => key.id === device.id)) {
      throw new Error('设备和管理员必须使用不同的密钥');
    }
    entries.set(device.id, { ...device, desktopUser: value.desktopUser || '', webSsh: value.webSsh });
  };
  if (config.lan) entries.set('local', { id: 'local', name: config.lan.name || '我的电脑',
    desktopUser: config.desktopUser || '', webSsh: config.webSsh });
  else {
    if (config.device) staticDevice({ ...config.device, desktopUser: config.desktopUser, webSsh: config.webSsh });
    for (const value of config.devices || []) staticDevice(value);
  }
  const file = !config.lan && config.stateFile ? `${config.stateFile}.devices` : null;
  if (file) {
    let saved = [];
    try { saved = JSON.parse(await readFile(file, 'utf8')); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    for (const value of saved) {
      const device = publicDevice(value);
      if (entries.has(device.id) || config.adminKeys.some((key) => key.id === device.id)) {
        throw new Error('已登记设备与网关配置中的身份重复');
      }
      entries.set(device.id, { ...device, managed: true });
    }
  }
  if (entries.size > maximumDevices) throw new Error('设备数量超过上限');
  let pending = Promise.resolve();
  function change(update, commit) {
    const result = pending.then(async () => {
      if (!file) throw error('此网关未启用网页登记设备', 409);
      const next = new Map(entries);
      const device = update(next);
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(`${file}.tmp`, JSON.stringify([...next.values()].filter((entry) => entry.managed)), { mode: 0o600 });
      await rename(`${file}.tmp`, file);
      return commit(device);
    });
    pending = result.catch(() => {});
    return result;
  }
  return {
    entries, canEnroll: !!file, done: () => pending,
    add(value) {
      if (Object.hasOwn(value || {}, 'privateKey')) throw error('请使用 device-public.json 公钥登记文件');
      const device = { ...publicDevice(value), managed: true };
      return change((next) => {
        if (next.has(device.id) || config.adminKeys.some((key) => key.id === device.id)) throw error('此密钥已登记或用于管理员登录', 409);
        if (next.size >= maximumDevices) throw error('设备数量已达上限', 409);
        next.set(device.id, device);
        return device;
      }, (added) => { entries.set(added.id, added); return added; });
    },
    remove(id, onRemove) {
      return change((next) => {
        if (!next.get(id)?.managed) throw error('此设备由网关配置管理或不存在', 404);
        next.delete(id);
        return id;
      }, () => { entries.delete(id); onRemove(id); });
    },
  };
}
