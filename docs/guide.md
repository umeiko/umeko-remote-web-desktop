# 私人远程工作台

远程工作台通过用户名和 Ed25519 密钥登录。它作为独立服务运行，默认入口为站点的 `/remote/`。

## 日常使用

1. 在家中电脑打开 **Umeko 远程连接器**。点击“开启开机自启动”，以后开机会自动建立连接，无需显示器或登录桌面。
2. 电脑需要持续供电、联网，并避免自动休眠。连接器不能从关机状态启动电脑。
3. 在出差设备打开工作台，输入工作台用户名并选择管理员交付的 `.umeko-key` 文件。
4. 在「连接目标」选择设备。工作台显示所选设备的在线状态、系统运行时间，以及 SSH、桌面服务状态。
5. 点击“连接桌面”。工作台预填该设备的系统用户名。共享跳板固定使用同一个 Linux 登录名。填写系统密码可自动登录，留空则在目标设备的 xrdp 登录画面中验证。
6. 使用完毕后断开桌面并退出工作台。本机点击“断开”会关闭全部反向连接。开启自启动后，关闭窗口仍保持后台连接；未开启时关闭窗口会断开。

离线表示连接器不可达，可能是关机、断网、休眠或连接器未运行。页面不会把“离线”直接解释成“已关机”。网络恢复后，连接器自动重连。

浏览器内的桌面由已有的 **xrdp** 服务提供，可能是单独的图形会话，不保证与物理显示器上的桌面相同。工作台支持键盘、鼠标、触摸、全屏和文本剪贴板。远程 MATE 会话独立启动 Fcitx5 拼音输入法；点击桌面工具栏“中/英”或按 Ctrl + 空格切换，输入拼音后用空格选择候选词。网页“键盘”输入框也支持在出差设备上输入中文后发送。

## 账号与密钥

原有 `adminKeys` 对应用户名 `admin`。原有固定设备、未记录归属的历史设备和 `webSshByDevice` 保留在该账号下。原连接器无需重新登记。独立 LAN 入口仍仅供管理员使用，不读取公网用户列表。

1. 管理员登录后打开「用户与密钥」，选择「新建用户」。填写用户名和首把密钥的名称，例如“出差笔记本”。用户名不区分大小写，长度 1–32 个字符，支持英文字母、数字、下划线和短横线，以字母或数字开头。
2. 浏览器生成 Ed25519 密钥对，网关只接收登录公钥。下载的 `.umeko-key` 文件包含私钥，请通过安全渠道交付。当前管理弹窗可以再次下载刚签发的那把密钥，切换用户、再次发放或关闭弹窗后无法找回。遗失时请撤销旧密钥并补发。
3. 在左侧选择存量用户，在右侧查看密钥名称、ID、发放时间或增发密钥。每人最多保留 32 把。按行删除时，该密钥的现有会话及未使用连接票据立即失效，其他密钥不受影响。最后一把管理员密钥无法删除。更换管理员密钥时请先用备用密钥验证登录。
4. 停用普通账号会断开该用户所有跳板、会话和票据，保留其设备归属。重新启用后，运行中的跳板会自动重连。永久删除用户前，须先由本人解除所有设备授权，再由管理员停用并删除账号。普通用户无法自行注册或增发登录密钥。
5. 管理员能看到每个账号的设备数量。成员可以使用本人设备及明确共享给自己的在线设备，只有所有者可以改名、配置 SSH 或移除设备。每个账号最多登记 64 台设备。

工作台只接受密钥签名。目标 Linux 系统的登录验证由其 SSH 或 xrdp 服务负责。工作台账号没有密码登录入口。连接桌面时填写的系统密码仅用于所选设备的 RDP 登录。命令行客户端可用 `--user` 指定账号，新发的密钥也包含账号名。

## 共享现有跳板

从 v1.3.0 起，一台 Linux 服务器只运行一个跳板。每位成员仍然使用自己的工作台登录密钥。当前网关支持每台设备追加 32 个成员，同时最多建立 12 条通道，实际桌面数还受 xrdp 和主机资源限制。

1. 由管理员创建工作台用户。新成员登录后，在「部署跳板」中复制提示词，交给有权管理目标机器的人。提示词内的 `用户名@标识` 绑定网关和用户实例，只用于指定授权对象。更换登录密钥不会丢失授权，删除再新建同名用户需要重新授权。
2. 检查 `systemctl status umeko-remote-agent` 和 `systemctl --user status umeko-remote-agent`，通过服务的 ExecStart 确认实际配置路径和网关。旧版二进制先核对下载包校验值，再原位替换并重启原服务。源码版同步 `remote/agent.js`、`auth.js`、`sharing.js`、`connector.js` 后重启。不要再次执行 init、创建新服务或重新登记已有设备。
3. 以配置文件所属用户执行下方操作。将 `ACCOUNT_REF` 替换为新成员提示词中的完整授权标识。旧版系统服务常使用 `/etc/umeko-remote-agent/agent.json`，以原服务账号运行命令，最后一个参数填原有可登录的 Linux 用户名。已有的 nologin 服务账号仍负责运行跳板。
4. 跳板每两秒检查共享配置并通过已认证的连接同步给网关。设备在线时，成员可在「连接目标」看到来自所有者的共享设备。设备所有者可以看到已生效的成员列表。若原有 SSH 或桌面账号和该 Linux 登录名不一致，共享会暂停。网页终端和文件管理只需所有者配置一次 SSH 授权。

```bash
AGENT="$HOME/.local/bin/umeko-remote-agent"
CONFIG="$HOME/.config/umeko-remote/agent.json"
"$AGENT" share "$CONFIG" "$ACCOUNT_REF" "$(id -un)"
"$AGENT" list "$CONFIG"
# 需要撤销时执行下一行
# "$AGENT" unshare "$CONFIG" bob
```

使用源码版时以 `node remote/connector.js` 替换上面命令中的 `"$AGENT"`。重复授权同一账号不会重复添加，撤销会关闭该成员在此设备上的连接并取消未使用的票据。不会注销已经断开的 Linux 桌面。请保留 `agent.json` 中的 `nextDesktop` 和 `sharedUsers`，不要把旧编号分给其他人。

### 为同一个 Linux 用户分配独立桌面

使用直连本机的 xrdp 和 Xorg 虚拟会话，确保 `/etc/xrdp/xrdp.ini` 中的监听端口与跳板一致，`[Xorg]` 使用 `port=-1` 和 `code=20`。为每个桌面启动独立 D-Bus 会话，MATE 可参考 [startwm.sh](../remote/deploy/startwm.sh)。备份 `/etc/xrdp/sesman.ini` 后，在原有 `[Sessions]` 中将唯一的 `Policy` 设为 `UBI`，确认 `MaxSessions` 足够。配置写入后至少等一秒，在没有活动会话时重启 `xrdp-sesman` 并确认 `xrdp` 运行。此策略影响整机的 xrdp 会话分配。

[sesman.ini 手册](https://manpages.debian.org/trixie/xrdp/sesman.ini.5.en.html) 说明了用户名、色深和来源 IP 的匹配方式。所有者沿用 127.0.0.1，每个成员分配固定的 127.64.x.y 回环来源地址。断开的桌面仍存活时，重新连接可回到自己的桌面。跳板检查标准 systemd 服务、配置更新时间、端口与策略。无法确认时会停用成员桌面，终端仍可用。只使用 SSH 的机器可以不安装 xrdp。

**仅向可信成员授权。** 工作台、虚拟桌面、SSH 连接和终端输入输出各自独立。所有人仍共用同一 Linux UID、文件、进程权限、命令历史和部分软件配置。单实例应用可能复用其他桌面的进程。用户级服务的配置和设备身份也属于这个 Linux 账号，有终端权限的人可以改动它们。撤销工作台授权不会撤销其他途径取得的系统权限。原生 SSH 隧道仍由目标 SSH 服务验证登录，桌面仍由 xrdp 验证。

## 新增 Linux 设备

每台设备单独生成 Ed25519 设备密钥。登录工作台后，使用「部署跳板」选择该机器生成的 `device-public.json`。可以改显示名称，之后网关就会接受该设备的签名握手。这样登记的设备可在网页取消授权。网关会立即关闭该设备的桌面、SSH 和文件连接。原配置里的设备继续使用原来的密钥与名称。

在「部署跳板」复制带有当前网关和用户名的部署提示词，或从页面和 [GitHub Releases](https://github.com/umeiko/umeko-remote-web-desktop/releases) 下载与设备架构匹配的压缩包和同版本的 `SHA256SUMS`。Linux `aarch64` 对应 `arm64`，`x86_64` 对应 `amd64`。连接器包含 Node.js 运行时，系统需要 glibc 2.28 或更新版本和 systemd。

以下命令以 ARM64 包为例。将网关 URL、设备名称和工作台用户名 `alice` 替换为实际值。连接器 v1.2.0 起会对网关地址、账号及设备 ID 签名。普通账号须使用带签名的登记文件。

```bash
grep '  umeko-remote-agent-linux-arm64.tar.gz$' SHA256SUMS | sha256sum -c -
mkdir -p umeko-remote-install
tar -xzf umeko-remote-agent-linux-arm64.tar.gz -C umeko-remote-install
cd umeko-remote-install
install -Dm 0755 umeko-remote-agent "$HOME/.local/bin/umeko-remote-agent"
"$HOME/.local/bin/umeko-remote-agent" init "$HOME/.config/umeko-remote" https://your-domain.example/remote 'ARM 服务器' alice
install -Dm 0644 umeko-remote-agent.user.service "$HOME/.config/systemd/user/umeko-remote-agent.service"
systemctl --user daemon-reload
systemctl --user enable --now umeko-remote-agent.service
loginctl enable-linger "$(id -un)"
systemctl --user status umeko-remote-agent.service --no-pager
```

以原来可登录的 Linux 账号执行。在工作台选择 `~/.config/umeko-remote/device-public.json` 或粘贴该文件中的公钥 JSON 进行登记。私钥 `device.umeko-key` 留在本机。登记前连接器会自动重试。旧版系统级服务模板仍保留供已有部署使用。

连接器默认探测本机回环的 SSH 22 和 RDP 3389，可通过 `agent.json` 修改端口。已有 SSH 服务可用于原生 SSH 隧道。网页桌面需要目标设备运行 xrdp，并配置能在无显示器时启动的 Linux 桌面会话。SSH 和 xrdp 沿用现有账户认证，公网只需访问网关的 HTTPS。仅使用 SSH 的服务器可以省略 xrdp。升级已安装的连接器时，替换可执行文件并重启该服务即可。

## 网页终端与文件管理

使用工作台密钥登录后，点击“网页终端”即可连接所选设备的系统账号。支持交互式 Shell、终端尺寸调整、中文输入、复制粘贴和 Ctrl C。关闭终端会结束该 Shell；需要长期运行的任务请在 tmux 或 screen 中执行。

点击“管理文件”，或桌面工具栏“文件”，可在电脑的不同目录之间切换。支持输入绝对路径、返回主目录或上一级、显示隐藏文件、新建文件夹、批量选择文件上传和下载。权限与配置的系统用户相同。上传直接流式写入目标目录，使用临时文件并在成功后重命名；同名文件拒绝覆盖，取消或失败会清理临时文件。每个上传文件最多 2 GiB，页面显示上传进度并提供取消按钮。下载也直接流式传输，不保存在云端磁盘。

网页 SSH / SFTP 通过既有连接器的 SSH 通道访问本机，每台机器独立配置 SSH 凭据，并固定验证 Ed25519 SSH 主机指纹。网站登录私钥仍只在浏览器签名。退出或登录到期会关闭网页终端和文件连接。

自行登记的跳板可点击「配置网页 SSH 与文件管理」。在目标机可信终端运行 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256`，填入输出中 `SHA256` 开头的指纹和目标系统用户名。将生成的授权公钥整行追加到对应用户的 `~/.ssh/authorized_keys`，保留原有内容。授权行只允许回环地址并限制 SSH 转发。网关保管这台设备的专用 SSH 私钥。替换主机指纹前通过可信渠道核对设备身份。取消设备授权时请从目标机器移除该公钥行。

## SSH 与 VS Code

在工作台展开“原生 SSH 连接方法”，下载独立的 `umeko-remote.mjs`。出差设备需要 Node.js 22 或更高版本，不需要安装 npm 依赖。

```bash
node umeko-remote.mjs --user admin --identity /path/to/admin.umeko-key --url https://your-domain.example/remote --device DEVICE_ID
```

隧道工具只监听出差设备的 `127.0.0.1:2222`。保持窗口打开，在另一个终端连接：

```bash
ssh -p 2222 -o HostKeyAlias=umeko-DEVICE_ID your-user@127.0.0.1
```

从网页复制的命令包含所选设备 ID。多设备网关要求显式指定目标。每个设备使用独立的 SSH HostKeyAlias。工作台密钥只授权隧道，SSH 仍使用目标设备的原有认证。

VS Code Remote SSH 可使用：

```text
Host umeko-home
    HostName 127.0.0.1
    Port 2222
    User your-user
    HostKeyAlias umeko-DEVICE_ID
    # IdentityFile ~/.ssh/your-home-computer-key
```

关闭隧道工具即停止转发。会话最长 8 小时，到期后重新运行工具。关闭网页会话会终止属于该会话的桌面连接；独立启动的 CLI 隧道具有自己的密钥会话。

## 密钥与访问边界

- `admin.umeko-key`：所有者的登录私钥，应提前安全备份到出差设备。文件在浏览器中完成 Ed25519 签名，私钥不会发送给服务器，也不会存入网页本地存储。
- `device.umeko-key`：单台设备的连接器私钥，留在生成它的机器上。设备身份不能作为网页管理身份登录。
- 服务器配置保存管理员和可选的固定设备公钥。网页登记的设备公钥保存在 `stateFile` 旁的 `.devices` 文件中；可选的网页 SSH 使用独立的服务凭据。挑战 60 秒有效且只可使用一次；连接票据 30 秒有效且只可使用一次。
- 管理会话使用 Secure、HttpOnly、SameSite=Strict Cookie，最长 8 小时。退出或到期会关闭该会话的连接。
- 仅登录后申请桌面票据时可提交目标设备的系统密码。网关在内存中将凭据绑定到当前会话和所选设备的一次性票据，经 guacd 完成握手，不写入配置或日志。
- 管理界面禁止跨站嵌入，API 和浏览器 WebSocket 校验 Origin。设备与 SSH CLI 通过签名身份或一次性票据验证。
- 连接器仅转发预先配置的 `127.0.0.1` SSH / RDP 端口，不提供任意目标地址或任意命令执行接口。
- 不新增公网 SSH、RDP、VNC 或 guacd 监听端口。可选的局域网 HTTPS 入口绑定私有 IPv4，并校验来源网段和站点地址。

登录密钥遗失或泄露后，请管理员立即撤销并补发。全部管理员密钥遗失时，通过服务器管理通道向 `adminKeys` 添加新的独立公钥并重启。已撤销的密钥 ID 不可复用。

请将 `stateFile` 配置在服务用户独占、可持久写入的目录。连同 `stateFile.users`（含初始管理员密钥的撤销记录）、`stateFile.devices`、`stateFile.ssh/` 及静态配置一起受保护地备份和恢复。丢失账号记录可能恢复已撤销的初始管理员权限。切勿将凭据或生产配置提交到 Git。此网关按单进程运行。

跳板下载入口优先使用项目根目录 `downloads/` 中的两个发布压缩包与 `SHA256SUMS`，未配置镜像时跳转到对应版本的 GitHub Release。镜像文件须从同一次发布获取并校验。

## 部署

工作台是独立 Node.js 进程，配置在仓库外，不依赖数据库或其他应用。服务按单进程设计，部署到 `/opt/umeko-remote-web-desktop`。

服务器需要 Node.js 22 和 Apache Guacamole **guacd 1.6.0**，其中启用 RDP 协议。Debian 13 可从 Apache 官方源码构建，安装 `freerdp3-dev` 等构建依赖。FreeRDP 3 在该 Guacamole 版本中属于实验支持，部署后需要实际验证桌面连接。某些 FreeRDP 版本在头文件中触发弃用警告，可通过配置时设置 `CFLAGS='-O2 -Wno-error=deprecated-declarations'` 处理；保留其他编译错误检查。

若要在网页调节压缩画质，配置和构建前，在 Guacamole 1.6.0 的源码目录运行 `patch -p1 < /path/to/umeko-remote-web-desktop/remote/deploy/guacamole-image-quality.patch`。同一次构建的 `guacd`、`libguac` 和 RDP 插件需要一同部署。使用独立安装目录时，将该目录的 `lib` 加到 guacd 服务的 `LD_LIBRARY_PATH`，并将服务的 `ExecStart` 指向对应的 `sbin/guacd`。原版 guacd 仍可连接，使用 Guacamole 内置的自动压缩。

`remote/vendor/` 保留 Apache Guacamole 官方 JavaScript 客户端及许可证，不通过第三方 CDN 加载代码。

先在仓库外的私密目录生成密钥：

```bash
node remote/keys.js /private/path/umeko-remote
```

创建仅服务账号可读的 `/etc/umeko-remote/server.json`。示例中的公钥来自生成的 `public-keys.json`：

```json
{
  "origin": "https://your-domain.example",
  "path": "/remote",
  "port": 3101,
  "guacdPort": 4822,
  "stateFile": "/var/lib/umeko-remote/state.json",
  "adminKeys": [{"id": "ADMIN_KEY_ID", "publicKey": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n"}],
  "devices": [{"id": "DEVICE_KEY_ID", "publicKey": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n", "name": "家中电脑", "desktopUser": "your-user"}]
}
```

老版的单设备 `device`、`desktopUser` 和 `webSsh` 配置仍可读取。静态 `devices` 中可同时声明多台设备；配置了 `stateFile` 的公网网关也支持网页登记。

创建独立的 `umeko-remote` 系统账号、配置目录和可写状态目录。将该账号的 home 设置为 `/var/lib/umeko-remote/home`，由该账号持有且权限 700，以便 FreeRDP 写入运行配置。安装 `remote/deploy/` 中的两个 systemd unit。检查 unit 的 Node.js、guacd 和应用路径。两个进程均只监听回环地址：Node.js `127.0.0.1:3101`、guacd `127.0.0.1:4822`。

在项目根目录运行 `npm ci --no-bin-links` 安装依赖，网页静态资源无需构建。

启用网页终端和文件管理时，额外在服务器私密目录生成专用 OpenSSH Ed25519 密钥，将公钥加入家中电脑目标用户的 `~/.ssh/authorized_keys`。建议加 `from="127.0.0.1",restrict,pty` 限制，只允许现有连接器从本机回环接入，禁用端口、Agent 和 X11 转发并允许终端。云端私钥仅由工作台服务账号读取。静态设备可在 `devices` 对应条目下填 `webSsh`。原管理员账号的设备也可继续使用 `webSshByDevice` 配置。此类设备由管理员维护，例如

```json
"webSshByDevice": {
  "DEVICE_ID": {
    "username": "your-user",
    "privateKeyFile": "/etc/umeko-remote/device_ssh",
    "hostKeySha256": "SHA256:TARGET_ED25519_HOST_KEY_FINGERPRINT"
  }
}
```

在家中电脑用 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256` 获取主机指纹，通过可信方式写入配置；连接时必须匹配该主机指纹。未配置 `webSsh` 时，网页终端和文件入口禁用，已有桌面和原生 SSH 隧道继续可用。终端使用项目依赖中的 xterm.js，随服务提供，无需 CDN。

将 `remote/deploy/nginx.conf` 的 location 配置加入现有 HTTPS server，备份后运行 `nginx -t`，通过后再 reload。 文件上传需要 `client_max_body_size 2g` 与 `proxy_request_buffering off`；Node.js 对普通 API 继续使用 16 KiB 限制，上传路由单独执行 2 GiB 流量限制。

```bash
systemctl daemon-reload
systemctl enable --now umeko-guacd umeko-remote
nginx -t && systemctl reload nginx
```

本机配置放在 `~/.config/umeko-remote/agent.json`，权限 600：

```json
{
  "url": "https://your-domain.example/remote",
  "identity": "/private/path/device.umeko-key",
  "sshPort": 22,
  "rdpPort": 3389
}
```

在已安装项目 npm 依赖的家中电脑运行桌面连接器，或使用 CLI：

```bash
python3 remote/desktop.py ~/.config/umeko-remote/agent.json
node remote/agent.js ~/.config/umeko-remote/agent.json
```

桌面界面需要 Python 3 的 Tkinter，只负责控制独立的 Node.js 后台服务。点击“开启开机自启动”会注册 `umeko-remote-agent.service` 用户服务并为当前用户启用 linger，让用户服务管理器在系统启动时运行、退出登录后继续运行。系统不允许设置 linger 时，界面会显示错误，不会把“桌面登录后自启”当成真正的开机启动。

后台运行文件安装到 `~/.local/share/umeko-remote/`，配置与设备密钥留在 `~/.config/umeko-remote/`，不依赖项目所在的外置或 DATA 磁盘。服务直接启动 Node.js，清除图形显示环境变量，并会在网络暂不可用时重试连接。已有的 SSH 和 xrdp 系统服务也应设置为开机启动；xrdp 使用自己的虚拟图形会话，无需物理显示器。

开启自启动后关闭窗口不会停止服务；“断开”只停止当前连接，下次开机仍自动连接。关闭“开机自启动”只取消后续开机启动，不会修改其他用户服务所需的 linger 设置。未开启自启动时，关闭窗口会停止本次连接。该功能不会更改系统桌面自动登录、引导器、休眠或固件设置。

无图形环境下也可以使用同一控制器：

```bash
python3 remote/service.py enable --config ~/.config/umeko-remote/agent.json
python3 remote/service.py status
python3 remote/service.py stop
python3 remote/service.py start
python3 remote/service.py disable
```

桌面启动器在缺少 `DISPLAY` 和 `WAYLAND_DISPLAY` 时会直接启动后台服务，不创建窗口；也可显式传 `--headless`。开机服务自身不导入 Tkinter。

```bash
python3 remote/desktop.py --headless
systemctl --user status umeko-remote-agent.service
journalctl --user -u umeko-remote-agent.service -n 30 --no-pager
loginctl show-user "$USER" -p Linger
```

### 家庭局域网入口

在家中电脑运行一套工作台和仅监听回环地址的 guacd。LAN 模式直连本机回环上的 SSH 和 RDP，无需启动第二个连接器。将现有管理员的**公钥**填入本机配置的 `adminKeys`，在浏览器继续选择原来的 `.umeko-key`。

将下列字段加入本机配置，并按实际主机名、网段和证书路径填写：

```json
{
  "origin": "https://computer.local:8443",
  "path": "/remote",
  "port": 8443,
  "guacdPort": 4822,
  "desktopUser": "your-user",
  "lan": {
    "address": "192.168.1.10",
    "subnet": "192.168.1.0/24",
    "allowAddressOrigin": true,
    "certFile": "/private/path/server.crt",
    "keyFile": "/private/path/server.key"
  }
}
```

TLS 证书的 SAN 要包含访问的主机名。开启 `allowAddressOrigin` 时，还要包含监听 IP。若使用家庭 CA，首次使用时在访问设备上信任该 CA 的公开证书。按实际网络设置 DHCP 地址保留，以保持监听地址和证书一致。设置 `UMEKO_REMOTE_CONFIG` 后运行 `node remote/server.js`，开机运行可沿用 systemd 服务。网页 SSH 和文件管理使用单独的、仅允许从 `127.0.0.1` 验证的 SSH 密钥及本机 SSH 主机指纹。

## 验证与排障

```bash
npm test
systemctl status umeko-remote umeko-guacd
journalctl -u umeko-remote -n 50 --no-pager
```

集成测试覆盖签名认证、错误公钥、重放、角色隔离、跨域限制、在线状态、原生 SSH 流量、退出断连、设备断连及 guacd 握手，以及原网页登录会话在本机离线再上线、SSH 传输单独断开后的终端和 SFTP 重连。部署后应另外验证真实 xrdp 登录画面和 SSH 主机指纹。

无法连接桌面时，检查本机 xrdp 是否监听配置端口、连接器是否在线、guacd 服务是否运行。网页无法登录时，确认用户名与密钥匹配、浏览器支持 Ed25519 Web Crypto，并检查域名是否与配置的 origin 完全一致。

桌面顶栏的「连接」菜单显示到桌面网关的 RTT、实际桌面下行数据速率和当前分辨率。自动画质在链路拥塞或绘制积压时降低 JPEG 压缩质量上限，链路稳定后再逐步调高。也可选择「清晰」或「省流」。Guacamole 按区域决定使用 PNG 或 JPEG，因此下行速率会随画面变化。「应用分辨率」通过 RDP Display Update 通道调整桌面尺寸，短暂断线重连会沿用该尺寸。

远程桌面获得焦点时，Mac 使用 `⌘C` / `⌘V`，Windows 和 Linux 使用 `Ctrl+C` / `Ctrl+V`。粘贴时先发送本机文字再发出远程粘贴快捷键，复制时等待远程返回文字并写入本机系统剪贴板。浏览器权限限制自动读取和写入，允许读取的浏览器还会在切回桌面后同步本机文字。遇到限制时，可用「剪贴板」里的「复制到本机」和「发送到远程剪贴板」。该功能传输纯文本。

短暂断线后，工作台会在当前登录有效时重新申请一次性桌面票据。勾选自动重连后，网页在本次连接期间保留填写的系统凭据用于重连。另可勾选「本页记住这台设备的登录信息」，手动断开再连接时将自动填入。同一页面按设备分开保留，刷新、关闭页面或退出登录后清除。默认不勾选，手动断开即清除密码。直接在 xrdp 内输入的密码不会被工作台自动填入。

如果系统认证成功后马上断开，检查 `/var/log/xrdp-sesman.log` 和自己的 `~/.xorgxrdp.*.log`。MATE 在 xrdp 虚拟显示器上进行图形加速检查时，可能在 `gl_failed` 后以 139 退出；此时隧道仍然在线，真正结束的是桌面会话。对于使用 MATE 的 xrdp 会话，可以备份已有的 `~/startwm.sh` 后，采用 `remote/deploy/startwm.sh` 中的启动方式：独立 D-Bus 会话、强制 X11、软件渲染及 `--disable-acceleration-check`。这些环境变量只作用于远程桌面，不更改物理显示器上的 KDE 会话。不要在未备份用户自定义会话脚本时直接覆盖它。

本机执行关机后，电脑离线期间无法连接。重新开机联网、连接器上线后，在网页终端点击“重新连接”即可继续使用，通常无需退出工作台。云端会在设备离线、SSH 传输结束或 SFTP 子连接关闭时丢弃旧连接，避免继续复用失效的 SSH 状态。云端服务更新重启会清除网页登录会话，此时需用原工作台密钥重新登录。
