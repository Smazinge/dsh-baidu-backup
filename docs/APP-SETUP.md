# 申请自己的百度网盘应用（AppKey / SecretKey）

本插件的授权走百度网盘的**设备码流程**，这一步需要「一个应用身份」。这一步只能在百度开放平台的网页控制台里手工完成，一次性、免费，大约 3～5 分钟。

> 本插件不内置任何人的 AppKey，也不绑定任何账号。你的 AppKey 只存在你自己的机器上。

---

## 0. 先决定：谁来申请这个应用

| 你的场景 | 谁来申请 | 应用用途选 |
|---|---|---|
| 只备份自己这一台机器 | 你自己 | 个人使用 |
| 给家人 / 小团队（≤10 人） | 你自己 | 个人使用 |
| 想公开发布给别人用 | 你（开发者） | 公开发布使用 |

两个概念别混：

- **应用归属**：应用属于创建它的那个百度账号。
- **账号授权**：任何百度账号都可以对这个应用做 OAuth 授权，不限于创建者；但授权人数受应用档位限制（见第 6 节）。

---

## 1. 登录开放平台并完成开发者认证

1. 打开 <https://pan.baidu.com/union>，右上角登录。
   **用你打算备份的那个百度账号登录** —— 应用、网盘、授权都在同一个账号下，最省事。
2. 登录后点首页的「快速接入」或直接进控制台：<https://pan.baidu.com/union/console/applist>
3. 首次进入会要求**开发者认证**：个人开发者需要
   - 已完成实名认证的百度账号
   - 已绑定邮箱
   按引导填写即可，免费。
4. 注意：**个人开发者最多只能创建 1 个应用**。需要多个应用请走企业开发者认证。

---

## 2. 创建应用

控制台 →「创建应用」/「新建应用」，逐项填写：

| 字段 | 填什么 |
|---|---|
| 应用名称 | 任意，例如 `DSH 备份` |
| 应用类别 | **软件 / 应用**（不要选小程序、硬件、媒体点播） |
| 应用分类 | 按实际就近选，如「工具 / 效率」 |
| 应用描述 | 一句话，例如「把我的 DSH 配置与工作区备份到我自己的网盘」 |
| 应用用途 | 见下，**创建时就要选**，事后可在应用详情里补录 |

### 应用用途怎么选

| 档位 | 创建后状态 | 审核 | 授权用户上限 |
|---|---|---|---|
| **个人使用** | 直接「已上线」 | **免上线审核** | 10 人 |
| **公开发布使用** | 「开发中」 | 需提交上线审核 | 不限 |

- 只给自己/家人用 → 选 **个人使用**，创建完就能用。
- 想给别人装 → 选 **公开发布使用**，自测完成后在应用详情提交上线审核。审核会按「安装 → OAuth 授权 → 核心功能 → 卸载」实机走查，并要求逐条列出你要用的每个 API 及其必要性（本插件用到的接口见第 7 节，可直接抄）。

---

## 3. 拿到凭证

创建成功后进「应用详情 / 应用管理」，页面上有四个值：

| 名称 | 别名 | 本插件是否需要 |
|---|---|---|
| Appid | 应用 ID | 不需要 |
| **Appkey** | **API Key** | **需要** |
| **Secretkey** | **Secret Key（密钥）** | **需要** |
| Signkey | 签名密钥 | 不需要（端 SDK / 小程序用） |

另外两项设置：

- **授权回调地址（redirect_uri）**：**留空**。本插件用设备码流程（device code），不接收回调，也不需要本地起服务。
- **接口权限**：基础网盘服务（上传、文件列表、容量、用户信息、OAuth）默认开放，不用单独申请。授权时使用的 scope 是 `basic,netdisk`。

> Secretkey 相当于密码：不要发到群聊、不要提交到 git。万一泄露，在同一页「重置」后，到插件的设置页点「清除凭证」再重填新的。

---

## 4. 填进插件

**DSH → 设置 → 百度网盘备份 → 应用凭证**

1. AppKey 粘贴进第一栏，SecretKey 粘贴进第二栏（输入框是密码型，不会明文回显）。
2. 点 **保存凭证**。状态徽章变成「已配置 ◍ 来源：已保存在本机文件」即成功。
3. 想换掉时，点 **清除凭证** 会同时清掉凭据库和本地文件里的两份。

读取顺序（先命中先用）：环境变量 `BAIDU_API_KEY` + `BAIDU_API_SECRET` → DSH 凭据库记录 `dsh-baidu-backup/app` → `~/.dsh-baidu-backup/app.json`。

命令行等价操作（把 `<端口>` 换成 DSH 实际监听的端口，默认窗口里地址栏那个 `http://127.0.0.1:<端口>`；不同安装/会话可能不同，别照抄固定值）：

```powershell
# 保存
curl.exe -s -X POST http://127.0.0.1:<端口>/dsh-baidu-backup/app-creds `
  -H "content-type: application/json" `
  -d '{"clientId":"你的AppKey","clientSecret":"你的SecretKey"}'
# 查看（不会回传 SecretKey）
curl.exe -s http://127.0.0.1:<端口>/dsh-baidu-backup/app-creds
```

---

## 5. 授权你自己的网盘账号

在设置页点授权，或用工具：

```
baidu_backup_auth(action="start")            → 返回 8 位验证码与验证网址
（浏览器打开 https://openapi.baidu.com/device，输入验证码，确认授权）
baidu_backup_auth(action="poll", deviceCode="…")
```

- 验证码 **5 分钟内有效**，过期就重新 `start`。
- 授权完成后回到设置页点「刷新」，应看到账号名（如 `Ronin0127`）与容量。
- 先点 **预演（不上传）** 看工作量，再 **立即备份**。

---

## 6. 配额与限流（先看一眼，能省很多排查时间）

官方「权限与配额」口径：

| 应用状态 | 接口频率 | 最大授权用户数 |
|---|---|---|
| 未提交 / 未通过上线审核 | **10 次/小时** | **10 个** |
| 已通过上线审核 | 按需分配（白名单） | 不限 |

对应错误码：

| 错误码 | 含义 |
|---|---|
| `20011` | 授权用户数已达上限，新用户可完成 OAuth 但无接口权限 |
| `20012` | 调用次数已达上限，触发限流（常见于未审核应用） |
| `31034` | 命中接口频控（列表接口最常见） |
| `-11015` | 请求过于频繁 |

插件本身对 `31034` / `-11015` 会退避重试，但**配额它变不出来**。

实测备注：本插件在公开应用档下跑过 4.6 万文件的远端列举、2.4 万文件的上传，没撞到 `20012`；所以「10 次/小时」更像是对未审核应用/受限接口的兜底。真实额度以**控制台 → 应用详情 → 配额**显示为准。如果你的应用刚建就频繁 `20012`，把「并行上传文件数」降到 1～2、把定时间隔拉长，或去提交上线审核。

---

## 7. 本插件用到的接口清单（提审时可整段复制）

| 能力 | 接口 |
|---|---|
| 设备码 / 换令牌 / 刷新 | `GET openapi.baidu.com/oauth/2.0/device/code`、`GET /oauth/2.0/token` |
| 账号信息 | `GET pan.baidu.com/rest/2.0/xpan/nas?method=uinfo` |
| 容量 | `GET pan.baidu.com/api/quota` |
| 列目录 | `GET pan.baidu.com/rest/2.0/xpan/file?method=list`（`recursion=0` 逐层翻页） |
| 建目录 | `POST pan.baidu.com/rest/2.0/xpan/file?method=create`（`isdir=1`） |
| 上传三步 | `POST /rest/2.0/xpan/file?method=precreate` → `POST d.pcs.baidu.com/rest/2.0/pcs/superfile2?method=upload`（4 MB/片）→ `POST /rest/2.0/xpan/file?method=create` |
| 校验已传 | `GET /rest/2.0/xpan/file?method=list`（比对路径与字节数） |

用途说明一句话版本：把用户本机的 DSH 配置目录与用户指定的一个工作区文件夹，按 4 MB 分片增量上传到用户自己的网盘固定目录，并用文件列表做增量比对。

---

## 8. 常见问题

**Q：换电脑还要重新申请应用吗？**
不用。AppKey / SecretKey 是应用级的，可以一直用。新机器上重填凭证、重新授权即可；想省一步可以把旧的 `~/.dsh-baidu-backup/token.json` 拷过去（同一百度账号的前提下）。

**Q：我能把应用分享给朋友用吗？**
能授权，但受「最大授权用户数」限制；想让很多人用就必须走「公开发布使用 + 上线审核」。注意：审核通过的是**你的**应用，配额和责任也在你这边。

**Q：为什么插件不直接内置作者的 AppKey，让用户只扫码？**
那需要作者自己申请应用并提交上线审核、公开承担配额与合规责任。当前版本选择「每人用自己的应用」，你填一次就好；两种模式不能同时成立。

**Q：保存凭证后提示「应用无效 / 应用不存在」？**
依次检查：① AppKey 是否复制完整（不要带空格）；② 应用是否属于**当前这个百度账号**；③ 是否把 Secretkey 误贴到了 AppKey 栏。

**Q：授权时报 `invalid_grant` / 验证码过期？**
设备码 5 分钟过期，重新 `start` 拿新码。已经确认过授权却仍报错，先 `logout` 再重新授权。

**Q：备份到一半报 `31034` / `-11015` 就慢下来了？**
是频控在退避重试，属正常保护；把并行数降到 1～2、定时间隔拉长即可。

**Q：一个百度账号能建几个应用？**
个人开发者 **1 个**；企业开发者可多个。

**Q：应用凭证丢了（`app.json` 不见了、换了机器、重装过），备份会立刻坏吗？**
不会立刻坏，但会**在授权到期那天静默停摆**，所以别拖：

- 现在之所以还能备份，是因为 `~/.dsh-baidu-backup/token.json` 里的 access token 还没到期（百度给 30 天）。
- 但刷新 token 时必须带 AppKey / SecretKey。凭证不在，到期后就再也换不出新的 access token，定时任务会一直失败。
- 设置页「账号与容量」里现在会显示 **授权到期** 与剩余天数；凭证缺失而授权仍在时，页面顶部会有红色告警。看到告警就去把 AppKey / SecretKey 重新填一遍（开放平台控制台里能查到，SecretKey 若已看不到就重置一次）。

---

## TL;DR（English）

1. Sign in at <https://pan.baidu.com/union> **with the account you want to back up to**.
2. Complete the (free) individual developer verification in the console: <https://pan.baidu.com/union/console/applist>.
3. Create an app → type **Software/App**; purpose **Personal use** (no review, ≤10 authorized users) or **Public release** (needs review, unlimited users).
4. Copy **Appkey** (API Key) and **Secretkey** — that is all this plugin needs. Leave the OAuth redirect URI **empty**: the plugin uses the device-code flow. Scope is `basic,netdisk`.
5. Paste both into **Settings → Baidu Netdisk backup → App credentials** and save.
6. Authorize your own account with the 8-character device code, then dry-run before the first real backup.

Rate limits: an app that has not passed release review is listed as **10 calls/hour, 10 authorized users**; error `20012` / `31034` / `-11015` mean throttling. The plugin backs off and retries, but cannot raise your quota — check *Console → app detail → Quota* for the real numbers.
