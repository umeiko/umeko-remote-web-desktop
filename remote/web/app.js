'use strict';
const $ = (id) => document.getElementById(id);
const base = location.pathname.replace(/\/+$/, '');
let account = null, identity = null, expires = 0, client = null, keyboard = null, noticeTimer;
let selected = null, deviceList = [], local = false, statusRequest = 0, renderedDisplaysKey = '';
// Opt-in, per-device credentials exist only for this tab and this account.
const desktopLogins = new Map();
let publicDevice = null, deviceFileRead = 0;
let pointerCleanup = [], desktop = null, attempt = null, keySelection = 0;
const textInput = $('desktop-text-input');
const focusDesktop = () => textInput.focus({ preventScroll: true });
const resetText = UmekoRemoteInput.bindText($('display'), textInput, (text) => attempt?.clipboard?.paste(text));
const show = (id, visible = true) => { $(id).hidden = !visible; };
function notice(message) { $('notice').textContent = message; show('notice'); clearTimeout(noticeTimer); noticeTimer = setTimeout(() => show('notice', false), 6500); }
async function api(path, data) {
  const response = await fetch(`${base}/api/${path}`, {
    method: data === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    ...(data === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
  });
  if (response.status === 401 && path !== 'verify') signedOut();
  const value = await response.json();
  if (!response.ok) throw Object.assign(new Error(value.error || '连接失败，请稍后再试'), { status: response.status });
  return value;
}
function signedOut() {
  UmekoAccounts.reset();
  desktopLogins.clear();
  $('desktop-form').reset();
  account = null; identity = null; ++keySelection;
  $('login-form').reset(); $('file-name').textContent = '选择 .umeko-key 密钥文件';
  $('login-button').disabled = true; $('login-button').textContent = '选择密钥后安全登录';
  $('account-name').textContent = ''; $('device-select').replaceChildren();
  for (const id of ['device-name', 'device-host', 'last-seen', 'uptime', 'desktop-name', 'desktop-target', 'share-note', 'offline-note']) $(id).textContent = '';
  $('deploy-prompt').value = '';
  $('ssh-command').textContent = ''; $('ssh-connect-command').textContent = '';
  $('admin-displays').replaceChildren(); show('admin-displays', false); renderedDisplaysKey = '';
  $('mobile-input').value = '';
  ++statusRequest; expires = 0; selected = null; deviceList = [];
  disconnectDesktop(); UmekoWorkspace.setTarget(null);
  show('loading', false); show('workspace', false); show('login');
  $('desktop-login').close(); $('clipboard-dialog').close(); $('device-dialog').close(); show('ssh-panel', false);
}
function elapsed(seconds) {
  const days = Math.floor(seconds / 86400), hours = Math.floor(seconds % 86400 / 3600), minutes = Math.floor(seconds % 3600 / 60);
  return `${days ? `${days} 天 ` : ''}${hours} 小时 ${minutes} 分钟`;
}
function renderDevices() {
  const selector = $('device-select');
  for (const id of desktopLogins.keys()) {
    if (!deviceList.some((device) => device.id === id)) desktopLogins.delete(id);
  }
  const current = [...selector.options].map((option) => [option.value, option.textContent]);
  const options = deviceList.map(({ id, name, online, shared, owner }) => [id,
    `${shared ? '来自 ' + owner + ' · ' : ''}${name} · ${online ? '在线' : '离线'}`]);
  if (JSON.stringify(current) !== JSON.stringify(options)) {
    selector.replaceChildren(...options.map(([id, label]) => new Option(label, id)));
  }
  if ((desktop && !deviceList.some((device) => device.id === desktop.device.id)) ||
      (selected && !deviceList.some((device) => device.id === selected.id))) {
    $('desktop-login').close();
    disconnectDesktop();
  }
  selected = deviceList.find((device) => device.id === selected?.id) || deviceList.find((device) => device.online) || deviceList[0] || null;
  selector.value = selected?.id || '';
  selector.disabled = !selected;
  show('device-picker', !local);
  show('remove-device', !!selected?.managed);
  show('rename-device', !!selected?.managed);
  show('setup-ssh', !!selected?.canSetSSH);
  const sharing = selected?.shared
    ? `${selected.owner} 共享给你 · Linux 账号 ${selected.systemUser} · 独立会话，共用文件`
    : selected?.sharedWith?.length ? '已共享给 ' + selected.sharedWith.join('、') : '';
  $('share-note').textContent = sharing;
  show('share-note', !!sharing);
  $('setup-ssh').textContent = selected?.webTools ? '管理网页 SSH 与文件授权' : '配置网页 SSH 与文件管理';
  $('device-name').textContent = selected?.name || '还没有设备';
  $('device-host').textContent = selected?.online
    ? `${local ? '局域网直连 · ' : ''}${selected.status?.hostname || '已建立安全连接'} · ${selected.status?.platform || '正在获取系统信息'}`
    : selected ? '连接器离线' : '添加设备后启动连接器';
  $('online-badge').textContent = selected?.online ? '● 在线' : selected ? '○ 离线' : '未登记';
  $('online-badge').classList.toggle('online', !!selected?.online);
  $('uptime').textContent = selected?.status ? elapsed(selected.status.uptime) : '—';
  for (const [service, element] of [['ssh', 'ssh-state'], ['rdp', 'rdp-state']]) {
    $(element).textContent = selected?.online ? (selected.status?.[service] ? '可连接' : '等待服务') : '—';
  }
  $('last-seen').textContent = selected?.online ? '刚刚'
    : selected?.lastSeen ? new Date(selected.lastSeen).toLocaleString('zh-CN', { hour12: false }) : '尚未连接';
  $('offline-note').textContent = local ? '此入口通过家庭局域网直连这台电脑。'
    : !selected ? '每台设备使用独立的公钥登记。'
    : !selected.online ? '离线可能是设备关机、断网或连接器未启动。'
    : selected.desktopBlocked || selected.sharedDesktopPending ? '访客桌面已暂停。请核对 xrdp 端口、Xorg 和已加载的 Policy=UBI。'
    : selected.sharingPending ? '有共享授权未生效，请检查账号状态、授权标识和 Linux 登录名。'
    : selected.shared && !selected.webTools ? '请联系设备所有者配置网页 SSH 和文件管理。'
    : selected.webTools ? '' : '请配置专用 SSH 公钥以启用网页终端和文件管理。';
  show('offline-note', !!$('offline-note').textContent);
  $('connect-desktop').disabled = !selected?.online || !selected.status?.rdp;
  renderAdminDisplays();
  $('show-ssh').disabled = !selected;
  UmekoWorkspace.setTarget(selected);
  UmekoWorkspace.setAvailable(selected?.webTools && selected.online && selected.status?.ssh);
  if (selected) {
    const filename = account.initialKey ? 'admin.umeko-key' : `${account.username}-${account.keyId.slice(0, 8)}.umeko-key`;
    $('ssh-command').textContent = `node umeko-remote.mjs --user ${account.username} --identity ./${filename} --url ${location.origin}${base} --device ${selected.id}`;
    const username = /^[a-zA-Z0-9_.-]+$/.test(selected.desktopUser) ? selected.desktopUser : 'your-user';
    $('ssh-connect-command').textContent = `ssh -p 2222 -o HostKeyAlias=umeko-${selected.id} ${username}@127.0.0.1`;
  } else show('ssh-panel', false);
}
async function refresh(preferred) {
  const request = ++statusRequest;
  try {
    const value = await api('status');
    if (request !== statusRequest) return;
    if (account && (account.username !== value.username || account.keyId !== value.keyId)) return location.reload();
    account = value;
    $('account-name').textContent = value.username;
    show('manage-users', value.canManageUsers);
    expires = value.expires;
    show('loading', false); show('login', false); show('workspace');
    deviceList = value.devices;
    local = value.local;
    if (preferred) selected = deviceList.find((device) => device.id === preferred) || selected;
    show('device-admin', value.canEnroll);
    renderDevices();
    $('session-time').textContent = `登录有效至 ${new Date(expires).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;
  } catch {
    if (request !== statusRequest) return;
    if (!expires) signedOut();
    else {
      $('online-badge').textContent = '状态暂不可用';
      $('online-badge').classList.remove('online');
      $('connect-desktop').disabled = true;
      UmekoWorkspace.setAvailable(false);
    }
  }
}
$('device-select').addEventListener('change', (event) => {
  selected = deviceList.find((device) => device.id === event.target.value);
  renderDevices();
});
$('add-device').addEventListener('click', () => {
  UmekoAccounts.deployment(account.username, account.shareCode);
  $('device-form').reset(); show('device-error', false);
  $('device-dialog').showModal();
});
$('cancel-device').addEventListener('click', () => $('device-dialog').close());
$('device-dialog').addEventListener('close', () => {
  ++deviceFileRead; publicDevice = null; $('device-form').querySelector('[type=submit]').disabled = true;
});
async function readEnrollment(file) {
  const read = ++deviceFileRead;
  const button = $('device-form').querySelector('[type=submit]');
  button.disabled = true; publicDevice = null;
  show('device-error', false);
  if (!file) return;
  try {
    if (file.size > 4096) throw new Error('公钥文件过大');
    const value = JSON.parse(await file.text());
    if (read !== deviceFileRead) return;
    if (value?.privateKey || typeof value?.publicKey !== 'string') throw new Error('请选择 device-public.json 公钥文件');
    publicDevice = { id: value.id, publicKey: value.publicKey, proof: value.proof, owner: value.owner };
    $('device-label').value = typeof value.name === 'string' ? value.name : '';
    button.disabled = false;
  } catch (error) {
    if (read !== deviceFileRead) return;
    $('device-error').textContent = error instanceof SyntaxError ? '公钥文件格式无效' : error.message;
    show('device-error');
  }
}
$('device-public-file').addEventListener('change', (event) => {
  $('device-json').value = '';
  readEnrollment(event.target.files[0]);
});
$('device-json').addEventListener('input', (event) => {
  $('device-public-file').value = '';
  readEnrollment(event.target.value ? new Blob([event.target.value]) : null);
});
$('rename-device').addEventListener('click', async () => {
  const device = selected;
  const name = prompt('设备显示名称', device.name)?.trim();
  if (!name || name === device.name) return;
  try { await api('devices/rename', { deviceId: device.id, name }); await refresh(); }
  catch (error) { notice(error.message); }
});
$('device-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.submitter;
  if (!publicDevice || !button || button.disabled) return;
  const read = deviceFileRead;
  button.disabled = true; show('device-error', false);
  try {
    const { id } = await api('devices/register', { ...publicDevice, name: $('device-label').value.trim() });
    if (read === deviceFileRead) $('device-dialog').close();
    await refresh(id);
  } catch (error) {
    if (read !== deviceFileRead) return;
    $('device-error').textContent = error.message;
    show('device-error'); button.disabled = false;
  }
});
$('remove-device').addEventListener('click', async () => {
  const device = selected;
  if (!device?.managed || !confirm(`取消「${device.name}」的授权？此设备的连接将断开。`)) return;
  try { await api('devices/remove', { deviceId: device.id }); await refresh(); }
  catch (error) { notice(error.message); }
});
$('identity').addEventListener('change', async (event) => {
  const selection = ++keySelection;
  identity = null; $('login-button').disabled = true;
  $('file-name').textContent = '选择 .umeko-key 密钥文件';
  $('login-button').textContent = '选择密钥后安全登录';
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  try {
    if (file.size > 8192) throw new Error('密钥文件过大');
    const value = JSON.parse(await file.text());
    if (value.version !== 1 || typeof value.keyId !== 'string' || typeof value.privateKey !== 'string') throw new Error('请选择有效的 .umeko-key 密钥文件');
    const bytes = Uint8Array.from(atob(value.privateKey), (character) => character.charCodeAt(0));
    const key = await crypto.subtle.importKey('pkcs8', bytes, { name: 'Ed25519' }, false, ['sign']);
    bytes.fill(0);
    if (selection !== keySelection) return;
    identity = { keyId: value.keyId, key };
    if (!$('username').value) $('username').value = typeof value.username === 'string' ? value.username : 'admin';
    $('file-name').textContent = file.name;
    $('login-button').textContent = '安全登录 ↗'; $('login-button').disabled = false;
  } catch (error) { if (selection === keySelection) notice(error.message || '无法读取密钥，请使用新版浏览器'); }
});
$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!identity) return;
  $('login-button').disabled = true; $('login-button').textContent = '正在验证签名…';
  try {
    const username = $('username').value.trim().toLowerCase();
    const { id, challenge } = await api('challenge', { role: 'user', username, keyId: identity.keyId });
    const bytes = new Uint8Array(await crypto.subtle.sign('Ed25519', identity.key, new TextEncoder().encode(challenge)));
    const signature = btoa(String.fromCharCode(...bytes));
    await api('verify', { id, signature });
    identity = null; $('file-name').textContent = '选择 .umeko-key 密钥文件';
    await refresh();
  } catch (error) { notice(error.message); }
  finally { $('login-button').disabled = !identity; $('login-button').textContent = identity ? '重新验证密钥 ↗' : '选择密钥后安全登录'; }
});
$('logout').addEventListener('click', async () => { try { await api('logout', {}); signedOut(); } catch (error) { notice(error.message); } });
$('show-ssh').addEventListener('click', () => { show('ssh-panel'); $('ssh-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); });
$('close-ssh').addEventListener('click', () => show('ssh-panel', false));
$('copy-command').addEventListener('click', async () => { try { await navigator.clipboard.writeText($('ssh-command').textContent); notice('连接命令已复制'); } catch { notice('请手动选中并复制命令'); } });
function renderAdminDisplays() {
  const container = $('admin-displays');
  const displays = account?.isAdmin && selected?.online && Array.isArray(selected.displays) ? selected.displays : [];
  const key = selected ? `${selected.id}:${JSON.stringify(displays)}` : '';
  if (key === renderedDisplaysKey) return;
  renderedDisplaysKey = key;
  container.replaceChildren();
  if (!displays.length) { show('admin-displays', false); return; }
  const head = document.createElement('div');
  head.className = 'admin-displays-head';
  head.textContent = `全部桌面实例（超级管理员 · ${displays.length} 个运行中）`;
  container.append(head);
  for (const item of displays) {
    const row = document.createElement('div');
    row.className = 'display-row';
    const meta = document.createElement('div');
    meta.className = 'display-meta';
    const top = document.createElement('div');
    top.className = 'display-top';
    const label = document.createElement('strong');
    label.textContent = `:${item.display}`;
    const tag = document.createElement('span');
    tag.className = `display-tag${item.managed ? ' managed' : ' orphan'}`;
    tag.textContent = item.managed ? '默认会话' : '保留中 / 已脱管';
    top.append(label, tag);
    if (item.startedAt) {
      const since = document.createElement('small');
      since.textContent = `启动于 ${new Date(item.startedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })}`;
      top.append(since);
    }
    const apps = document.createElement('div');
    apps.className = 'display-apps';
    apps.textContent = item.apps?.length ? item.apps.join(' · ') : '空白桌面';
    meta.append(top, apps);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary display-enter';
    button.textContent = `进入 :${item.display} ↗`;
    button.addEventListener('click', () => enterDesktopDisplay(selected, item.display));
    row.append(meta, button);
    container.append(row);
  }
  show('admin-displays', true);
}
function enterDesktopDisplay(device, display) {
  if (!device) return;
  const context = {
    device, username: device.desktopUser || '', password: '', display,
    auto: true, mode: $('desktop-quality').value, tier: 0, retries: 0,
  };
  $('desktop-login').close();
  disconnectDesktop(); show('desktop-view');
  desktop = context;
  const title = `${device.name} · :${display}`;
  $('desktop-name').textContent = title; $('desktop-name').title = title;
  document.body.classList.add('remote-open'); $('workspace').inert = true;
  context.size = desktopSize();
  openDesktop(context);
}
function showDesktopLogin() {
  const target = desktop?.device || selected;
  if (!target) return;
  $('desktop-target').textContent = target.shared ? `连接 ${target.owner} 共享的 ${target.name}` : `连接 ${target.name}`;
  if (target.systemUser && desktopLogins.get(target.id)?.username !== target.systemUser) desktopLogins.delete(target.id);
  const saved = desktopLogins.get(target.id);
  $('desktop-user').readOnly = !!target.systemUser;
  $('desktop-user').value = target.systemUser || desktop?.username || saved?.username || target.desktopUser || '';
  $('desktop-password').value = saved?.password || '';
  $('desktop-remember').checked = !!saved;
  $('desktop-login').showModal();
  if ($('desktop-user').value && !saved) $('desktop-password').focus();
}
$('connect-desktop').addEventListener('click', showDesktopLogin);
$('cancel-desktop').addEventListener('click', () => $('desktop-login').close());
$('desktop-login').addEventListener('close', () => {
  $('desktop-password').value = '';
  $('desktop-user').value = '';
});

const retryDelays = [1000, 2400, 5000, 9500, 15000];
const desktopUrl = `${location.origin.replace(/^http/, 'ws')}${base}/ws/desktop`;
const desktopState = (message) => {
  $('desktop-state').textContent = message;
  $('desktop-state').title = message;
};

function desktopStats(latency = '—', bitrate = '—') {
  $('desktop-latency').textContent = latency;
  $('desktop-bitrate').textContent = bitrate;
  $('desktop-network-brief').textContent = latency === '—' && bitrate === '—' ? '' : `${latency} · ${bitrate}`;
}

function qualityAvailable(supported) {
  $('desktop-quality').disabled = supported !== true;
  $('desktop-quality-help').textContent = '当前网关使用内置自动压缩';
  show('desktop-quality-help', supported === false);
}

function closeDesktopMenus() {
  $('desktop-settings').open = false;
  $('desktop-tools-toggle').setAttribute('aria-expanded', 'false');
}

function releaseConnection() {
  if (attempt) {
    attempt.password = '';
    attempt.clipboard?.close();
  }
  $('clipboard-text').value = '';
  attempt = null;
  for (const dispose of pointerCleanup) dispose();
  pointerCleanup = [];
  keyboard?.reset();
  resetText();
  if (client) {
    client.onrequired = null;
    client.onstatechange = null;
    client.onerror = null;
    client.disconnect();
    client = null;
  }
}

function disconnectDesktop() {
  if (desktop) {
    clearTimeout(desktop.timer);
    desktop.password = '';
    desktop = null;
  }
  releaseConnection();
  $('display').replaceChildren(textInput);
  desktopStats();
  $('desktop-resolution').textContent = '—';
  qualityAvailable();
  closeDesktopMenus();
  show('desktop-retry', false);
  show('desktop-view', false);
  document.body.classList.remove('remote-open');
  $('workspace').inert = false;
  $('mobile-input').classList.remove('open'); show('send-mobile', false);
  if (document.fullscreenElement === $('desktop-view')) document.exitFullscreen().catch(() => {});
}

function scaleDesktop() {
  if (!client) return;
  const display = client.getDisplay(), region = $('display');
  const width = display.getWidth(), height = display.getHeight();
  if (!width || !height) return;
  $('desktop-resolution').textContent = `${width} × ${height}`;
  display.scale(Math.min(region.clientWidth / width, region.clientHeight / height));
}

function desktopSize() {
  const region = $('display');
  return UmekoRemoteDesktop.dimensions($('desktop-size').value, { width: region.clientWidth, height: region.clientHeight });
}

function applyDesktopSize(current) {
  const size = current.context.size;
  if (!current.connectedAt || (current.size.width === size.width && current.size.height === size.height)) return;
  current.size = size;
  client.sendSize(size.width, size.height);
}

function applyImageQuality(current) {
  if (!current?.connectedAt || !current.adjustableQuality) return;
  const { mode, tier } = current.context;
  const quality = UmekoRemoteDesktop.imageQuality(mode, tier);
  if (current.quality === quality) return;
  current.quality = quality;
  const stream = client.createArgumentValueStream('text/plain', 'umeko-image-quality');
  const writer = new Guacamole.StringWriter(stream);
  writer.sendText(String(quality));
  writer.sendEnd();
}

function endAttempt(current, message, retryable = true) {
  if (attempt !== current) return;
  const context = current.context;
  releaseConnection();
  desktopStats();
  $('desktop-resolution').textContent = '—';
  qualityAvailable();
  if (desktop !== context) return;
  if (current.connectedAt && performance.now() - current.connectedAt > 30000) context.retries = 0;
  if (context.auto && retryable && context.retries < retryDelays.length && Date.now() < expires) {
    const delay = retryDelays[context.retries++];
    if (context.mode === 'auto') context.tier = Math.min(UmekoRemoteDesktop.maxQualityTier, context.tier + 1);
    desktopState(`${message} · ${Math.ceil(delay / 1000)} 秒后重连（${context.retries}/${retryDelays.length}）`);
    context.timer = setTimeout(() => openDesktop(context), delay);
  } else {
    context.password = '';
    desktopState(message);
    show('desktop-retry');
  }
}

async function openDesktop(context) {
  if (desktop !== context) return;
  if (context.retries && document.hidden) {
    desktopState('返回此页面后继续重连');
    context.waiting = true;
    return;
  }
  context.waiting = false;
  const current = { context, connectedAt: 0, password: context.password, size: context.size,
    quality: UmekoRemoteDesktop.imageQuality(context.mode, context.tier) };
  attempt = current;
  desktopState(context.retries ? '正在重新连接本机桌面…' : '正在连接…');
  try {
    const { ticket } = await api('desktop-ticket', {
      ...current.size, deviceId: context.device.id, quality: current.quality,
      username: context.username, password: current.password,
      ...(context.display !== undefined && { display: context.display }),
    });
    if (!context.auto) context.password = '';
    if (attempt !== current) return;
    const tunnel = UmekoRemoteDesktop.createTunnel({
      url: desktopUrl, ticket,
      onClosed: (code, hint) => endAttempt(current, hint || '桌面连接已断开', code !== 1008),
      onCapabilities: (adjustableQuality) => {
        if (attempt !== current) return;
        current.adjustableQuality = adjustableQuality;
        qualityAvailable(adjustableQuality);
        applyImageQuality(current);
      },
      onStats: (stats) => {
        if (attempt !== current) return;
        const latency = stats.rtt === null || stats.pingAge > 10000 ? '—' : `${stats.rtt} ms`;
        const bitrate = stats.bitrate >= 1000000
          ? `${(stats.bitrate / 1000000).toFixed(2)} Mb/s` : `${Math.round(stats.bitrate / 1000)} kb/s`;
        desktopStats(latency, bitrate);
        if (context.mode !== 'auto' || !current.connectedAt || !current.adjustableQuality) return;
        const tier = current.adaptive.sample(stats, performance.now());
        if (tier !== null) { context.tier = tier; applyImageQuality(current); }
      },
    });
    current.adaptive = UmekoRemoteDesktop.adaptiveState(context.tier);
    const desktopClient = new Guacamole.Client(tunnel);
    client = desktopClient;
    $('display').replaceChildren(desktopClient.getDisplay().getElement(), textInput);
    desktopClient.getDisplay().onresize = scaleDesktop;
    desktopClient.onerror = (status) => {
      const retryable = ![Guacamole.Status.Code.CLIENT_UNAUTHORIZED, Guacamole.Status.Code.CLIENT_FORBIDDEN,
        Guacamole.Status.Code.CLIENT_BAD_REQUEST].includes(status.code);
      endAttempt(current, status.message || '桌面连接失败', retryable);
    };
    desktopClient.onstatechange = (state) => {
      if (state === Guacamole.Client.State.CONNECTED) {
        current.connectedAt = performance.now();
        current.password = '';
        desktopState('已连接');
        applyDesktopSize(current);
        applyImageQuality(current);
        scaleDesktop();
        if (!$('desktop-view').inert) focusDesktop();
      } else if (state === Guacamole.Client.State.DISCONNECTED) {
        // A protocol error may report its reason immediately after this event.
        queueMicrotask(() => endAttempt(current, '桌面连接已断开'));
      }
    };
    desktopClient.onrequired = (parameters) => {
      if (attempt !== current) return;
      const password = current.password || context.password;
      desktopState(password ? '正在验证系统账号…' : '正在打开系统登录界面…');
      for (const name of parameters) {
        if (!['username', 'password', 'domain'].includes(name)) { notice('桌面网关请求了不支持的连接参数'); continue; }
        const writer = new Guacamole.StringWriter(desktopClient.createArgumentValueStream('text/plain', name));
        writer.sendText(name === 'password' ? password : name === 'username' && password ? context.username : '');
        writer.sendEnd();
      }
    };
    if (!keyboard) {
      keyboard = new Guacamole.Keyboard($('display'));
      keyboard.onkeydown = (keysym) => { client?.sendKeyEvent(1, keysym); return false; };
      keyboard.onkeyup = (keysym) => { client?.sendKeyEvent(0, keysym); };
    }
    const element = desktopClient.getDisplay().getElement();
    pointerCleanup = [new Guacamole.Mouse(element), new Guacamole.Mouse.Touchscreen(element)]
      .map((source) => UmekoRemoteInput.bindPointer(source, desktopClient, focusDesktop));
    current.clipboard = UmekoRemoteClipboard.bind({
      display: $('display'), client: desktopClient,
      ready: () => attempt === current && !!current.connectedAt && !$('desktop-view').inert,
      resetKeys: () => keyboard?.reset(),
      showText: (text) => { $('clipboard-text').value = text; },
      notice,
    });
    desktopClient.connect();
  } catch (error) {
    const retryable = !error.status || error.status === 409 || error.status >= 500;
    endAttempt(current, error.message || '无法打开远程桌面', retryable);
  }
}

$('desktop-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const device = desktop?.device || selected;
  if (!device) return;
  const username = $('desktop-user').value.trim();
  const password = $('desktop-password').value;
  if (password && !username) {
    $('desktop-user').focus();
    $('desktop-user').setCustomValidity('自动登录需要填写系统用户名');
    $('desktop-user').reportValidity();
    $('desktop-user').setCustomValidity('');
    return;
  }
  if ($('desktop-remember').checked && username) desktopLogins.set(device.id, { username, password });
  else desktopLogins.delete(device.id);
  const context = {
    device, username, password,
    auto: $('desktop-auto').checked, mode: $('desktop-quality').value, tier: 0, retries: 0,
  };
  $('desktop-password').value = '';
  $('desktop-login').close();
  disconnectDesktop(); show('desktop-view');
  desktop = context;
  $('desktop-name').textContent = device.name; $('desktop-name').title = device.name;
  document.body.classList.add('remote-open'); $('workspace').inert = true;
  context.size = desktopSize();
  openDesktop(context);
});
$('desktop-retry').addEventListener('click', () => {
  if (desktop?.display !== undefined) {
    desktop.retries = 0;
    show('desktop-retry', false);
    openDesktop(desktop);
  } else showDesktopLogin();
});
$('desktop-quality').addEventListener('change', () => {
  if (!desktop) return;
  desktop.mode = $('desktop-quality').value;
  desktop.tier = 0;
  if (attempt) attempt.adaptive = UmekoRemoteDesktop.adaptiveState();
  applyImageQuality(attempt);
});
$('desktop-size-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!desktop) return;
  desktop.size = desktopSize();
  if (attempt) applyDesktopSize(attempt);
  closeDesktopMenus();
  if (!$('desktop-view').inert) focusDesktop();
});
$('desktop-tools-toggle').addEventListener('click', (event) => {
  const expanded = event.currentTarget.getAttribute('aria-expanded') === 'true';
  closeDesktopMenus();
  event.currentTarget.setAttribute('aria-expanded', String(!expanded));
});
$('desktop-settings').addEventListener('toggle', () => {
  if ($('desktop-settings').open) $('desktop-tools-toggle').setAttribute('aria-expanded', 'false');
});
document.addEventListener('click', (event) => {
  if (!desktop || event.target.closest('.desktop-settings, .desktop-tools')) return;
  closeDesktopMenus();
});
$('desktop-tools-panel').addEventListener('click', () => {
  $('desktop-tools-toggle').setAttribute('aria-expanded', 'false');
});
$('desktop-view').addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  const trigger = $('desktop-settings').open ? $('desktop-settings').querySelector('summary')
    : $('desktop-tools-toggle').getAttribute('aria-expanded') === 'true' ? $('desktop-tools-toggle') : null;
  if (!trigger) return;
  event.stopPropagation();
  closeDesktopMenus();
  trigger.focus();
}, true);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { keyboard?.reset(); resetText(); }
  else if (desktop?.waiting) openDesktop(desktop);
});
$('desktop-disconnect').addEventListener('click', disconnectDesktop);
$('desktop-fullscreen').addEventListener('click', () => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); else $('desktop-view').requestFullscreen().catch(() => notice('浏览器不支持全屏')); });
$('desktop-ctrl-alt-del').addEventListener('click', () => { for (const code of [0xffe3, 0xffe9, 0xffff]) client?.sendKeyEvent(1, code); for (const code of [0xffff, 0xffe9, 0xffe3]) client?.sendKeyEvent(0, code); });
$('display').addEventListener('focus', () => queueMicrotask(() => {
  if (document.activeElement === $('display')) focusDesktop();
}));
$('display').addEventListener('focusout', (event) => {
  if ($('display').contains(event.relatedTarget)) return;
  keyboard?.reset();
  resetText();
});
window.addEventListener('blur', () => { keyboard?.reset(); resetText(); });
window.addEventListener('resize', scaleDesktop);
document.addEventListener('fullscreenchange', scaleDesktop);
$('desktop-ime').addEventListener('click', () => {
  keyboard?.reset();
  for (const code of [0xffe3, 0x20]) client?.sendKeyEvent(1, code);
  for (const code of [0x20, 0xffe3]) client?.sendKeyEvent(0, code);
  focusDesktop();
});
$('desktop-keyboard').addEventListener('click', () => { const open = $('mobile-input').classList.toggle('open'); show('send-mobile', open); if (open) $('mobile-input').focus(); scaleDesktop(); });
$('send-mobile').addEventListener('click', () => {
  if (!client) return;
  const field = $('mobile-input');
  if (/[^\x00-\x7f]/.test(field.value)) {
    if (!attempt?.clipboard?.paste(field.value)) return;
  } else {
    for (const character of field.value) {
      const point = character === '\n' ? 0xff0d : character.charCodeAt(0);
      client.sendKeyEvent(1, point); client.sendKeyEvent(0, point);
    }
  }
  field.value = '';
});
$('desktop-clipboard').addEventListener('click', () => $('clipboard-dialog').showModal());
$('close-clipboard').addEventListener('click', () => $('clipboard-dialog').close());
$('clipboard-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (attempt?.clipboard?.send($('clipboard-text').value)) {
    $('clipboard-dialog').close();
    focusDesktop();
  }
});
$('clipboard-copy-local').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('clipboard-text').value);
    notice('已复制到本机剪贴板');
  } catch {
    $('clipboard-text').select();
    notice('请用系统的复制快捷键复制已选中的文字');
  }
});
UmekoAccounts.init({ api, refresh, signedOut, current: () => account, selected: () => selected });
window.addEventListener('pagehide', signedOut);
window.addEventListener('pageshow', (event) => { if (event.persisted) refresh(); });
refresh();
setInterval(() => { if (expires && Date.now() >= expires) { signedOut(); notice('登录已到期，请重新使用密钥登录'); } else if (expires) refresh(); }, 10000);
