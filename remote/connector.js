import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, unlink, realpath, stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { runAgent, validateBase } from './agent.js';
import { keyId, loadIdentity, accountName, enrollmentMessage, shareName, validSystemUser } from './auth.js';
import { readSharing, memberLimit, checkXrdp } from './sharing.js';

async function initialize(directory, url, name, account = 'admin') {
  const owner = accountName(account);
  if (!directory || !url || !name?.trim() || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) {
    throw new Error('用法：umeko-remote-agent init <私密配置目录> <网关 HTTPS 地址> <设备名称> [工作台用户名]');
  }
  const base = validateBase(url);
  const root = resolve(directory);
  const configPath = join(root, 'agent.json'), identityPath = join(root, 'device.umeko-key');
  const outputPath = join(root, 'device-public.json');
  await mkdir(root, { recursive: true, mode: 0o700 });
  let existing;
  try { existing = JSON.parse(await readFile(configPath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (existing && (existing.url !== base || existing.identity !== 'device.umeko-key' || existing.owner !== owner)) {
    throw new Error('此目录已有跳板，请核对归属，使用 share 追加授权');
  }
  if (!existing) {
    const pair = generateKeyPairSync('ed25519');
    const id = keyId(pair.publicKey.export({ type: 'spki', format: 'pem' }));
    const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
    await writeFile(identityPath, JSON.stringify({ version: 1, keyId: id, privateKey }) + '\n',
      { flag: 'wx', mode: 0o600 }).catch((error) => { if (error.code !== 'EEXIST') throw error; });
  }
  const { keyId: id, privateKey } = await loadIdentity(identityPath);
  const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' });
  if (keyId(publicKey) !== id) throw new Error('现有设备密钥的 ID 不匹配');
  const proof = sign(null, enrollmentMessage(base, owner, id), privateKey).toString('base64');
  await writeFile(outputPath, JSON.stringify({ id, name: name.trim(), publicKey, owner, proof }, null, 2) + '\n', { mode: 0o600 });
  if (!existing) await writeFile(configPath, JSON.stringify({
    url: base, identity: 'device.umeko-key', sshPort: 22, rdpPort: 3389, owner, systemUser: userInfo().username,
  }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(`请在工作台登记公钥：${outputPath}`);
}

// Change only the local ACL, without rewriting the device identity or enrollment proof.
async function editShares(action, path, target, systemUser) {
  if (!path) throw new Error('需要提供 agent.json 路径');
  const file = await realpath(path);
  const temp = file + '.sharing.tmp';
  const write = action !== 'list';
  if (write) {
    if ((await stat(file)).uid !== process.getuid()) throw new Error('请以配置文件所属用户执行授权命令');
    await writeFile(temp, '', { flag: 'wx', mode: 0o600 });
  }
  try {
    const config = JSON.parse(await readFile(file, 'utf8'));
    readSharing(config);
    const users = config.sharedUsers ||= [];
    if (action === 'share') {
      const name = shareName(target);
      if (name === config.owner) throw new Error('该账号已是设备所有者，无需重复授权');
      if (systemUser && config.systemUser && systemUser !== config.systemUser) throw new Error('请使用原来的 Linux 账号');
      config.systemUser ||= systemUser;
      if (!validSystemUser(config.systemUser)) throw new Error('请在授权标识后指定该设备原有的 Linux 登录名');
      const existing = users.find((item) => shareName(item.account) === name);
      if (existing && existing.account !== target) throw new Error('同名账号标识已改变，请先核实并撤销旧授权');
      if (!existing) {
        if (users.length >= memberLimit) throw new Error('共享用户数量已达上限');
        config.nextDesktop ??= 1;
        users.push({ account: target, slot: config.nextDesktop++ });
      }
    } else if (action === 'unshare') {
      const name = accountName(target);
      config.sharedUsers = users.filter((item) => shareName(item.account) !== name);
    }
    const { addresses } = readSharing(config);
    if (write) {
      await writeFile(temp, JSON.stringify(config, null, 2) + '\n');
      await rename(temp, file);
    }
    console.log('Linux 账号', config.systemUser || '未设置', '· 共享用户', [...addresses.keys()].map(shareName).join(', ') || '无');
    if (addresses.size) console.log(await checkXrdp(config.rdpPort) ? 'xrdp 已启用按来源分桌' : '访客桌面已暂停，请核对 xrdp 端口、Xorg、Policy=UBI 和服务启动时间');
  } catch (err) {
    if (write) await unlink(temp).catch(() => {});
    throw err;
  }
}

async function main() {
  const [action, ...args] = process.argv.slice(2);
  if (action === 'init') await initialize(...args);
  else if (['share', 'unshare', 'list'].includes(action)) await editShares(action, ...args);
  else if (action === 'run' && args.length === 1) await runAgent(args[0]);
  else if (action === '--version') console.log(`Umeko Remote Agent ${process.arch}`);
  else {
    console.log('umeko-remote-agent init <配置目录> <网关 HTTPS 地址> <设备名称> [工作台用户名]\numeko-remote-agent run <agent.json>');
    console.log('umeko-remote-agent share <agent.json> <工作台授权标识> [Linux 登录名]\numeko-remote-agent unshare <agent.json> <工作台用户名>\numeko-remote-agent list <agent.json>');
    if (action && action !== '--help') process.exitCode = 1;
  }
}
main().catch((error) => { console.error(error.message); process.exitCode = 1; });
