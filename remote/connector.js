import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { runAgent, validateBase } from './agent.js';
import { keyId, loadIdentity, accountName, enrollmentMessage } from './auth.js';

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
  if (existing && (existing.url !== base || existing.identity !== 'device.umeko-key')) {
    throw new Error('此目录已有不同的连接配置，请使用另一个配置目录');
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
    url: base, identity: 'device.umeko-key', sshPort: 22, rdpPort: 3389,
  }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(`请在工作台登记公钥：${outputPath}`);
}

async function main() {
  const [action, ...args] = process.argv.slice(2);
  if (action === 'init') await initialize(...args);
  else if (action === 'run' && args.length === 1) await runAgent(args[0]);
  else if (action === '--version') console.log(`Umeko Remote Agent ${process.arch}`);
  else {
    console.log('umeko-remote-agent init <配置目录> <网关 HTTPS 地址> <设备名称> [工作台用户名]\numeko-remote-agent run <agent.json>');
    if (action && action !== '--help') process.exitCode = 1;
  }
}
main().catch((error) => { console.error(error.message); process.exitCode = 1; });
