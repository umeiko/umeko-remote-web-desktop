import { readFile, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { shareName, validSystemUser } from './auth.js';

const execute = promisify(execFile);
export const memberLimit = 32;
export function readSharing(config) {
  const { sharedUsers = [], systemUser = '', nextDesktop = 1 } = config;
  if (!Array.isArray(sharedUsers) || sharedUsers.length > memberLimit ||
      ((sharedUsers.length || systemUser) && !validSystemUser(systemUser)) ||
      !Number.isSafeInteger(nextDesktop) || nextDesktop < 1 || nextDesktop > 65535) {
    throw new Error('共享配置无效，请检查系统用户名和授权列表');
  }
  const names = new Set(), slots = new Set(), addresses = new Map();
  for (const { account, slot } of sharedUsers) {
    const name = shareName(account);
    if (!Number.isSafeInteger(slot) || slot < 1 || slot >= nextDesktop || slots.has(slot) || names.has(name)) {
      throw new Error('重复的用户或无效的桌面编号');
    }
    slots.add(slot);
    names.add(name);
    // Never recycle a slot. A detached xrdp session can outlive its grant.
    addresses.set(account, '127.64.' + (slot >> 8) + '.' + (slot & 255));
  }
  return { systemUser, addresses };
}

function setting(ini, group, key) {
  let section;
  const values = [];
  for (const raw of ini.split(/\r?\n/)) {
    const line = raw.replace(/[;#].*$/, '').trim();
    const eq = line.indexOf('=');
    if (line.startsWith('[')) section = line.toLowerCase();
    else if (section === group && eq > 0 && line.slice(0, eq).trim().toLowerCase() === key) {
      values.push(line.slice(eq + 1).trim().toLowerCase());
    }
  }
  return values.length === 1 ? values[0] : undefined;
}
export function supportsSeparateDesktops(ini) {
  return setting(ini, '[sessions]', 'policy') === 'ubi';
}
export function virtualXorg(ini, port) {
  const listener = setting(ini, '[globals]', 'port');
  const autorun = setting(ini, '[globals]', 'autorun');
  return !!listener?.split(/\s+/).some((value) =>
    [String(port), 'tcp://.:' + port, 'tcp://:' + port, 'tcp://127.0.0.1:' + port].includes(value)) &&
    (!autorun || autorun === 'xorg') && setting(ini, '[xorg]', 'port') === '-1' && setting(ini, '[xorg]', 'code') === '20';
}

// Only enable guest RDP when the running session manager has loaded IP-based
// matching. In particular, an edited file without a restart is insufficient.
export async function checkXrdp(port = 3389) {
  const sesman = '/etc/xrdp/sesman.ini', xrdp = '/etc/xrdp/xrdp.ini';
  try {
    if (process.platform !== 'linux' || !supportsSeparateDesktops(await readFile(sesman, 'utf8')) ||
        !virtualXorg(await readFile(xrdp, 'utf8'), port)) return false;
    const { stdout } = await execute('/usr/bin/systemctl', [
      'show', '--timestamp=unix', '--property=Id,ActiveState,ExecMainStartTimestamp', 'xrdp-sesman.service', 'xrdp.service',
    ], { timeout: 2000 });
    for (const [unit, path] of [['xrdp-sesman.service', sesman], ['xrdp.service', xrdp]]) {
      const info = stdout.split('\n\n').find((block) => block.split('\n').includes('Id=' + unit)) || '';
      const started = Number(/^ExecMainStartTimestamp=@(\d+)$/m.exec(info)?.[1]);
      if (!/^ActiveState=active$/m.test(info) || !(started * 1000 > (await stat(path)).mtimeMs)) return false;
    }
    return true;
  } catch { return false; }
}
