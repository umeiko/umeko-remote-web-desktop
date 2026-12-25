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
  function deployment(username, shareCode) {
    const gateway = location.origin + location.pathname.replace(/\/+$/, '');
    text('enroll-owner', username);
    $('deploy-prompt').value = [
      '请在我管理的 Linux 服务器上为工作台用户 ' + username + ' 接入 Umeko Remote。网关为 ' + gateway + '。此人将获得同一个 Linux 账号的终端和文件权限，仅限可信成员。',
      '1. 先检查已有跳板。检查 systemctl 和 systemctl --user 中的 umeko-remote-agent.service、实际 ExecStart、进程及 /etc/umeko-remote-agent/agent.json 和 ~/.config/umeko-remote/agent.json。只核对网关、设备归属和原 Linux 登录名，禁止输出密钥。若有多个实例、网关不匹配或归属不明，先报告，不要另起实例。',
      '2. 有同网关跳板就复用。保留服务、配置、设备密钥、现有授权和 SSH 设置，禁止重新 init 或登记。若是原所有者无需追加。非本人设备须由设备管理者授权。通过 --help 确认支持 share，旧版按第 4 步校验并原位升级，只重启原服务。若已有桌面或终端在用，先协调重启时间。原服务为 nologin 时沿用已配置的 SSH 和桌面登录名。',
      '3. 以 agent.json 文件所属用户执行下面命令。先把 AGENT、CONFIG、LOGIN 分别设为已核对的跳板程序路径、agent.json 路径和原 Linux 登录名。授权会自动生效，执行后跳到第 6 步。使用源码版时可换成 node remote/connector.js。',
      '"$AGENT" share "$CONFIG" ' + shareCode + ' "$LOGIN"',
      '4. 只有首次安装或升级才下载。用 uname -m 判断架构，x86_64 选 amd64，aarch64 选 arm64，要求 glibc 2.28+。从 ' + gateway + '/downloads/ 下载 umeko-remote-agent-linux-<架构>.tar.gz 和 SHA256SUMS。保留 HTTPS 验证，用 sha256sum 核对对应文件，失败即停。源码版升级需同步 agent.js、auth.js、sharing.js 和 connector.js。',
      '5. 仅当没有现有跳板时，以当前可登录的 Linux 账号安装，不新建系统用户。把二进制安装至 ~/.local/bin/umeko-remote-agent，权限 0755。执行下方初始化命令。把包内 umeko-remote-agent.user.service 安装为 ~/.config/systemd/user/umeko-remote-agent.service，运行 systemctl --user daemon-reload 和 systemctl --user enable --now umeko-remote-agent，再为当前账号启用 loginctl enable-linger。只交付 device-public.json 供我登记，以及 ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256 的主机指纹供核对。',
      '~/.local/bin/umeko-remote-agent init ~/.config/umeko-remote ' + gateway + ' "我的服务器" ' + username,
      '6. SSH 和桌面使用同一个原有 Linux 登录名。共享桌面须直连本机 xrdp 的 Xorg 虚拟会话，核对 /etc/xrdp/xrdp.ini 的端口和 [Xorg]，检查 /etc/xrdp/sesman.ini 的 [Sessions]，确保 Policy=UBI，MaxSessions 足够，每个 DISPLAY 有独立 dbus-run-session。已有合适配置就不动。有必要时备份后只调整对应项，保存至少 1 秒后在无活动会话时重启 xrdp-sesman 并确认 xrdp 运行。不能安全生效时保留 SSH 并报告原因。不要开放公网端口、修改密码或关闭认证。',
      '7. 用原程序的 list 命令加上实际配置文件路径，核对成员和分桌状态，检查单实例在线。只报告结果，不传输私钥。撤销本次追加授权可执行 "$AGENT" unshare "$CONFIG" ' + username + '。'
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
      $('ssh-username').value = sshTarget.systemUser || sshTarget.desktopUser || '';
      $('ssh-username').readOnly = !!sshTarget.systemUser;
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
