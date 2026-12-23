'use strict';
window.UmekoAccounts = (() => {
  const $ = (id) => document.getElementById(id);
  const visible = (id, show) => { $(id).hidden = !show; };
  const text = (id, value) => { $(id).textContent = value; };
  const el = (tag, content, className) => {
    const item = document.createElement(tag);
    item.textContent = content;
    if (className) item.className = className;
    return item;
  };
  const encode = (array) => btoa(String.fromCharCode(...new Uint8Array(array)));
  let ui, users = [], selectedUser, delivery, busy = false, generation = 0, sshTarget;
  function clearDelivery() {
    if (delivery) URL.revokeObjectURL(delivery);
    delivery = undefined;
    $('key-download').removeAttribute('href');
    text('delivery-label', '');
    visible('key-delivery', false);
  }
  function clearAccounts() {
    ++generation;
    users = []; selectedUser = undefined;
    $('user-search').value = ''; $('issue-form').reset();
    for (const id of ['user-list', 'user-title', 'user-summary', 'user-keys', 'account-error']) text(id, '');
    clearDelivery();
  }
  function reset() {
    $('accounts-dialog').close(); $('ssh-dialog').close();
    clearAccounts(); clearSSH();
    $('device-form').reset(); $('deploy-prompt').value = '';
  }
  function sidebar() {
    const query = $('user-search').value.toLowerCase().trim();
    const rows = users.filter((u) => u.username.includes(query)).map((u) => {
      const button = el('button', '', 'user-row');
      button.setAttribute('aria-pressed', String(u === selectedUser));
      button.append(el('span', u.username), el('small', u.enabled ? u.keys.length + ' 把' : '已停用'));
      button.addEventListener('click', () => choose(u));
      return button;
    });
    $('user-list').replaceChildren(...rows);
    if (!rows.length) $('user-list').append(el('p', '暂无用户', 'hint'));
  }
  function choose(user) {
    if (delivery && $('key-download').dataset.username !== user?.username) clearDelivery();
    selectedUser = user;
    sidebar(); text('account-error', '');
    $('issue-form').reset();
    visible('new-name-field', !user); $('new-name').required = !user;
    visible('user-detail', !!user);
    visible('user-actions', !!user && user.username !== 'admin');
    text('issue-key', user ? '生成并下载新密钥' : '创建用户并下载首把密钥');
    if (!user) { $('new-name').focus(); return; }
    const admin = user.username === 'admin';
    text('user-title', user.username);
    text('user-role', admin ? '管理员' : user.enabled ? '使用中' : '已停用');
    $('user-role').classList.toggle('online', user.enabled);
    text('user-summary', user.deviceCount + ' 台设备  ·  ' + user.keys.length + ' 把登录密钥');
    const list = $('user-keys');
    list.replaceChildren();
    for (const key of user.keys) {
      const current = ui.current()?.keyId === key.id;
      const item = el('div', '', 'key-row');
      const description = el('div', '');
      const title = el('strong', key.label);
      if (current) title.append(el('small', '当前登录', 'current-key'));
      const date = key.createdAt ? new Date(key.createdAt).toLocaleString('zh-CN', { hour12: false }) : '网关初始配置';
      description.append(title, el('code', key.id), el('small', date));
      const revoke = el('button', '删除', 'text-button destructive');
      revoke.disabled = admin && user.keys.length === 1;
      if (revoke.disabled) revoke.title = '必须保留至少一把管理员密钥';
      revoke.onclick = () => {
        const impact = current ? '当前登录也将结束。' : '使用这把密钥的会话会立即断开。';
        if (!confirm('删除 ' + user.username + ' 的「' + key.label + '」？' + impact)) return;
        run(async () => {
          await ui.api('users/revoke', { username: user.username, keyId: key.id });
          if (current) return ui.signedOut();
          if ($('key-download').dataset.id === key.id) clearDelivery();
          await load(user.username);
        });
      };
      item.append(description, revoke); list.append(item);
    }
    if (!user.keys.length) list.append(el('p', '暂无密钥，发放后才能登录。', 'hint'));
    text('toggle-user', user.enabled ? '停用账号' : '启用账号');
    visible('delete-user', !user.enabled && !user.deviceCount);
  }
  async function run(fn) {
    if (busy) return;
    busy = true;
    const panel = $('accounts-dialog');
    panel.querySelector('.account-layout').inert = true;
    text('account-error', '');
    try { await fn(); }
    catch (err) { text('account-error', err.message); }
    finally { busy = false; panel.querySelector('.account-layout').inert = false; }
  }
  async function load(name) {
    const version = generation;
    const data = await ui.api('users');
    if (version !== generation) return;
    users = data.users;
    choose(users.find((u) => u.username === name) || users[0]);
  }
  async function issue() {
    const version = generation;
    const create = !selectedUser;
    const username = selectedUser?.username || $('new-name').value.trim().toLowerCase();
    const label = $('key-label').value.trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(username)) throw new Error('用户名为 1–32 位字母、数字、下划线或短横线，以字母或数字开头');
    if (!label) throw new Error('请填写密钥名称');
    const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const der = await crypto.subtle.exportKey('spki', pair.publicKey);
    const publicKey = '-----BEGIN PUBLIC KEY-----\n' + encode(der) + '\n-----END PUBLIC KEY-----\n';
    const keyId = [...new Uint8Array(await crypto.subtle.digest('SHA-256', der))].slice(0, 12)
      .map((b) => b.toString(16).padStart(2, '0')).join('');
    const bytes = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
    const file = new Blob([JSON.stringify({ version: 1, username, keyId, privateKey: encode(bytes) }) + '\n'],
      { type: 'application/octet-stream' });
    bytes.fill(0);
    if (version !== generation) return;
    const result = await ui.api('users/' + (create ? 'create' : 'issue'), { username, label, publicKey, id: keyId });
    if (version !== generation || result.keyId !== keyId) return;
    clearDelivery();
    const link = $('key-download');
    delivery = URL.createObjectURL(file);
    link.href = delivery; link.dataset.id = keyId; link.dataset.username = username;
    link.download = username + '-' + keyId.slice(0, 8) + '.umeko-key';
    text('delivery-label', username + ' · ' + label);
    visible('key-delivery', true);
    link.click();
    $('user-search').value = '';
    await load(username);
  }
  function deployment(username) {
    const gateway = location.origin + location.pathname.replace(/\/+$/, '');
    text('enroll-owner', username);
    $('deploy-prompt').value = [
      '请在这台我管理的 Linux 服务器上部署 Umeko Remote 跳板客户端，绑定工作台账号 ' + username + '。网关为 ' + gateway + '。',
      '1. 用 uname -m 确认架构，x86_64 选 amd64，aarch64 选 arm64。确认系统支持 systemd 和 glibc 2.28+。如果已部署，先核对现有配置和设备归属，不覆盖已有私钥或服务。',
      '2. 从 ' + gateway + '/downloads/ 下载 umeko-remote-agent-linux-<架构>.tar.gz 和 SHA256SUMS。检查 HTTPS 证书并用 sha256sum 核对对应文件。校验失败就停止。解压后将 umeko-remote-agent 安装到 /usr/local/bin/，权限 0755。',
      '3. 创建不能登录的系统用户及同名组 umeko-remote-agent，创建其独占的 /etc/umeko-remote-agent 目录，权限 0700。以这个系统用户运行下方命令，设备名可以替换。',
      'sudo -u umeko-remote-agent /usr/local/bin/umeko-remote-agent init /etc/umeko-remote-agent ' + gateway + ' "我的服务器" ' + username,
      '4. 把压缩包内的 umeko-remote-agent.service 安装到 /etc/systemd/system/，执行 systemctl daemon-reload 和 systemctl enable --now umeko-remote-agent。只连接本机已有的 SSH 和 xrdp 回环端口，无需开放公网入站，不修改系统认证。',
      '5. 只把 /etc/umeko-remote-agent/device-public.json 公钥登记文件交给我。我会在工作台登记，请勿读取或传输私钥。登记前客户端会等待并重试。登记后确认服务在线，并提供本机 ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256 的主机指纹供核对。'
    ].join('\n\n');
    text('copy-deploy', '复制部署提示词');
  }
  function clearSSH() {
    sshTarget = null;
    $('ssh-form').reset(); $('ssh-public').value = '';
    text('ssh-error', ''); text('ssh-target', '');
    visible('ssh-result', false);
  }
  function displaySSH(setting) {
    if (setting.configured) {
      $('ssh-username').value = setting.username;
      $('host-pin').value = setting.hostKeySha256;
      $('ssh-public').value = setting.authorizedKey;
      visible('ssh-result', true);
      text('copy-ssh-key', '复制 SSH 授权公钥');
    }
  }
  async function editSSH(save) {
    const target = sshTarget;
    if (!target) return;
    text('ssh-error', ''); $('save-ssh').disabled = true;
    try {
      const setting = save ? await ui.api('devices/ssh', { deviceId: target.id,
        username: $('ssh-username').value.trim(), hostKeySha256: $('host-pin').value.trim() })
        : await ui.api('devices/ssh?deviceId=' + encodeURIComponent(target.id));
      if (target === sshTarget) displaySSH(setting);
      if (save) await ui.refresh();
    } catch (err) { if (target === sshTarget) text('ssh-error', err.message); }
    finally { if (target === sshTarget) $('save-ssh').disabled = false; }
  }
  function init(context) {
    ui = context;
    for (const button of document.querySelectorAll('[data-close]')) button.onclick = () => {
      if (button.closest('dialog') === $('accounts-dialog') && busy) return;
      button.closest('dialog').close();
    };
    $('accounts-dialog').oncancel = (event) => { if (busy) event.preventDefault(); };
    $('accounts-dialog').onclose = clearAccounts;
    $('manage-users').onclick = () => {
      if (!ui.current()?.canManageUsers) return;
      $('accounts-dialog').showModal();
      run(() => load('admin'));
    };
    $('user-search').oninput = sidebar;
    $('new-user').onclick = () => choose(null);
    $('issue-form').onsubmit = (event) => { event.preventDefault(); run(issue); };
    $('toggle-user').onclick = () => {
      const { username, enabled } = selectedUser;
      if (enabled && !confirm('停用 ' + username + '？该用户的所有会话和跳板会立即断开。')) return;
      run(async () => { await ui.api('users/enabled', { username, enabled: !enabled }); await load(username); });
    };
    $('delete-user').onclick = () => {
      const { username } = selectedUser;
      if (!confirm('永久删除已停用用户 ' + username + ' 及其所有登录密钥？')) return;
      run(async () => { await ui.api('users/delete', { username }); clearDelivery(); await load('admin'); });
    };
    $('setup-ssh').onclick = () => {
      clearSSH(); sshTarget = ui.selected();
      text('ssh-target', sshTarget.name);
      $('ssh-dialog').showModal(); editSSH(false);
    };
    $('ssh-dialog').onclose = clearSSH;
    $('ssh-form').onsubmit = (event) => { event.preventDefault(); editSSH(true); };
    for (const [button, source] of [['copy-deploy', 'deploy-prompt'], ['copy-ssh-key', 'ssh-public']]) {
      $(button).onclick = async () => {
        try { await navigator.clipboard.writeText($(source).value); text(button, '已复制 ✓'); }
        catch { $(source).select(); text(button, '已选中，请手动复制'); }
      };
    }
  }
  return { init, reset, deployment };
})();
