// dsh-baidu-backup 的浏览器半：在「设置」里增加一个「百度网盘备份」分区。
//
// 这份文件是**手写**的，没有打包步骤（本机 profile 里没有 esbuild/rolldown）。
// 因此遵守 DSH 客户端插件的加载协议：
//   window.__ModuleLoader__.load({ id, factory })，factory 自己造 module/exports 并返回模块面。
// 同时遵守客户端插件纪律：
//   - 只注册 slot，不碰 document.body、不塞 iframe、不直出 HTML；
//   - 控件自己写（不 require 官方 ui-primitives），只用 --dsw-alias-* 主题 token；
//   - 可见文案全部走 Client locale（ctx.locale.register + bind）；
//   - 定时器/监听器都挂 ctx.effect，卸载时清干净。
window.__ModuleLoader__.load({
  id: 'dsh-baidu-backup',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useCallback = React.useCallback
    var useRef = React.useRef

    var NS = 'dsh-baidu-backup'

    // ---------------------------------------------------------------- 文案

    var zh = {
      'section.label': '百度网盘备份',
      'title': '百度网盘备份',
      'subtitle': '把 .dsh 与工作区增量备份到百度网盘，可手动或定时运行。',
      'provider.active': '当前网盘：百度网盘',
      'provider.workspace': '工作区备份目录',
      'workspace.hint': '「浏览」可在 Windows 本机打开文件夹选择窗口，也可直接填写完整路径。留空保存后使用默认目录。',
      'workspace.browse': '浏览…',
      'workspace.picking': '请在 Windows 窗口中选择文件夹。',
      'workspace.pickerLanguage': 'zh',
      'workspace.current': '当前生效目录',
      'workspace.unset': '未检测到默认目录',
      'workspace.saveFirst': '请先保存工作区路径，再运行备份或预演。',
      'workspace.changeHint': '保存后，定时备份也会使用新路径。网盘目标目录不变，路径和大小相同的文件仍会跳过。',

      'account.title': '账号与容量',
      'account.authorized': '已授权',
      'account.unauthorized': '未授权',
      'account.unknown': '读取中…',
      'account.name': '账号',
      'account.capacity': '已用 / 总量',
      'account.available': '可用剩余',
      'account.free': '免费容量',
      'account.refresh': '刷新',
      'account.unauthorizedHint': '还没授权。让助手执行一次 baidu_backup_auth（设备码授权）即可，之后长期有效。',
      'account.fetchError': '账号信息读取失败',
      'account.quotaError': '容量查询失败',

      'app.title': '应用凭证（AppKey）',
      'app.desc': '百度开放平台的应用身份。每位使用者填自己的，只保存在本机，不会发给任何人。没有的话先去 https://pan.baidu.com/union 创建应用，创建时勾选网盘权限，回调地址可留空。',
      'app.clientId': 'AppKey（API Key）',
      'app.clientSecret': 'SecretKey（应用密钥）',
      'app.clientIdPlaceholder': '粘贴 AppKey',
      'app.clientSecretPlaceholder': '粘贴 SecretKey（保存后不再显示）',
      'app.save': '保存凭证',
      'app.clear': '清除凭证',
      'app.configured': '已配置',
      'app.notConfigured': '未配置',
      'app.sourceEnv': '来自环境变量（BAIDU_API_KEY）',
      'app.sourceCredentials': '已保存在 DSH 凭据库',
      'app.sourceFile': '已保存在本机文件',
      'app.saved': '凭证已保存。接下来授权账号。',
      'app.cleared': '凭证已清除。',
      'app.needSetup': '先填写应用凭证，才能授权与备份。',
      'app.source': '来源',
      'app.sourceUnknown': '未知',
      'app.missingField': 'AppKey 与 SecretKey 都要填。',
      'app.secretHidden': 'SecretKey 只写入不回显；重新填写可覆盖。',
      'app.envOverride': '检测到环境变量 BAIDU_API_KEY，它的优先级高于本页填写。',
      'app.removedWarning': '应用凭证已在本机丢失：备份暂时还能跑，但当前授权一到期就无法续期，必须重新填写。',

      'guide.title': '怎么拿到 AppKey 与 SecretKey',
      'guide.summary': '一次性、免费，约 3～5 分钟。顺序：登录开放平台 → 完成开发者认证 → 创建应用 → 复制两个值。',
      'guide.expand': '查看图文教程',
      'guide.collapse': '收起教程',
      'guide.step1': '用要备份的账号登录开放平台',
      'guide.step1Body': '打开开放平台官网，用你打算备份的那个百度账号登录。应用、网盘、授权都在同一个账号下最省事。',
      'guide.step2': '进入控制台并完成开发者认证',
      'guide.step2Body': '首次进入控制台会要求认证：已完成实名的百度账号 + 绑定邮箱，免费。注意个人开发者最多只能创建 1 个应用，要多个得走企业认证。',
      'guide.step3': '创建应用',
      'guide.step3Body': '点「创建应用」。应用类别选「软件 / 应用」（别选小程序、硬件、媒体点播），名称随意，比如「DSH 备份」；应用描述一句话即可，比如「把我的 DSH 配置与工作区备份到我自己的网盘」。',
      'guide.step4': '选对「应用用途」，这步决定要不要审核',
      'guide.step4Body': '只自己或家人用 → 选「个人使用」：创建完直接可用、免审核，最多授权 10 个用户。想发布给别人用 → 选「公开发布使用」：先是「开发中」，要提交上线审核才能给他人用，但授权人数不限。',
      'guide.step5': '在应用详情页复制两个值',
      'guide.step5Body': '只复制 Appkey（API Key）和 Secretkey。Appid 与 Signkey 本插件都不用。Secretkey 等同密码，别发到群里、别提交到 git。',
      'guide.step6': '回调地址留空，权限不用额外申请',
      'guide.step6Body': '授权回调地址保持为空：本插件走设备码流程（device code），不接收回调，也不需要在本机起服务。接口权限用默认的基础网盘服务即可，授权 scope 是 basic,netdisk。',
      'guide.pasteHint': '拿到这两个值后，回到本页粘贴到下面两栏，点「保存凭证」，再去授权账号。',
      'guide.links': '常用链接（点不开就直接复制地址到浏览器）',
      'guide.tipSecret': '万一 Secretkey 泄露：在同一个页面点「重置」，然后回本页点「清除凭证」再填新的。',
      'guide.tipLost': '凭证只保存在本机，不会上传到任何地方。换机器或重装后要重新填一次；弄丢了不会立刻报错，但当前授权到期后就无法续期。',
      'guide.more': '更详细的版本（配额限制、常见错误码、提交审核要列的接口清单）在插件目录的 docs/APP-SETUP.md。',
      'guide.linkHome': '开放平台首页',
      'guide.linkConsole': '应用列表（控制台）',
      'guide.linkDoc': '网盘开放文档',

      'credential.expiresAt': '授权到期',
      'credential.daysLeft': '剩 {days} 天',
      'credential.expiring': '当前授权约 {days} 天后到期。到期后需要应用凭证才能续期 —— 请先把 AppKey/SecretKey 填好并重新授权。',
      'credential.expired': '当前授权已过期。请先填写应用凭证，再重新授权。',
      'credential.noRefresh': '当前授权没有 refresh token，到期后必须重新授权。',

      'schedule.title': '自动备份',
      'schedule.enabled': '开启定时自动备份',
      'schedule.mode': '触发方式',
      'schedule.modeEvery': '每 N 小时',
      'schedule.modeDaily': '每天定点',
      'schedule.everyHours': '间隔（小时）',
      'schedule.dailyAt': '时刻（24 小时制）',
      'schedule.targets': '备份范围',
      'schedule.targetDsh': '.dsh（配置 / 技能 / 会话 / 凭据）',
      'schedule.targetSpace': 'space（工作区）',
      'schedule.profile': '备份档位',
      'schedule.profileFull': '全量',
      'schedule.profileLight': '轻量（跳过可再生物）',
      'schedule.concurrency': '百度网盘并行上传文件数',
      'schedule.maxFileSize': '百度网盘单文件上限（MB）',
      'schedule.desc': '当前：{desc}',
      'schedule.verdict': '判定：{reason}',
      'schedule.hint': '定时器跑在 DSH 宿主进程里；DSH 关闭期间不跑，下次启动会补跑错过的轮次。',

      'action.save': '保存并生效',
      'action.backup': '立即备份',
      'action.plan': '预演（不上传）',
      'action.cancel': '停止',
      'action.saving': '保存中…',

      'state.title': '最近一次运行',
      'state.never': '还没有成功备份记录',
      'state.lastSuccess': '上次成功',
      'state.duration': '耗时',
      'state.uploaded': '上传文件',
      'state.failed': '失败',
      'state.vanished': '已变动跳过',
      'state.lastError': '上次错误',
      'state.noError': '无',

      'run.title': '正在{hint}',
      'run.backup': '备份',
      'run.plan': '预演',
      'run.phase': '当前阶段',
      'run.elapsed': '已用',
      'run.result': '完成：上传 {uploaded} 个，失败 {failed} 个',
      'run.resultPlan': '预演完成：待传 {files} 个 / {bytes}',

      'msg.saved': '设置已保存并生效',
      'msg.startedBackup': '已开始备份，可在下方看进度',
      'msg.startedPlan': '已开始预演（只扫描比对，不上传）',
      'msg.canceled': '已请求停止',
      'msg.loadFailed': '读取设置失败：{message}',

      'unit.hour': '小时',
      'unit.minute': '分钟',
      'unit.second': '秒',
      'unit.files': '个',
      'footer.paths': '配置：{config}',
    }

    var en = {
      'section.label': 'Baidu Netdisk backup',
      'title': 'Baidu Netdisk backup',
      'subtitle':
        'Back up .dsh and your workspace incrementally to Baidu Netdisk, manually or on a schedule.',
      'provider.active': 'Current drive: Baidu Netdisk',
      'provider.workspace': 'Workspace backup folder',
      'workspace.hint': 'Browse on this Windows computer or enter a full folder path. Clear and save to use the default.',
      'workspace.browse': 'Browse…',
      'workspace.picking': 'Choose a folder in the Windows dialog.',
      'workspace.pickerLanguage': 'en',
      'workspace.current': 'Current folder',
      'workspace.unset': 'No default folder detected',
      'workspace.saveFirst': 'Save the workspace path before backing up or running a dry run.',
      'workspace.changeHint': 'Scheduled backups will use the saved path. The cloud folder stays the same, and matching paths and sizes are still skipped.',

      'account.title': 'Account and capacity',
      'account.authorized': 'Authorized',
      'account.unauthorized': 'Not authorized',
      'account.unknown': 'Loading…',
      'account.name': 'Account',
      'account.capacity': 'Used / total',
      'account.available': 'Available',
      'account.free': 'Free quota',
      'account.refresh': 'Refresh',
      'account.unauthorizedHint': 'Not authorized yet. Ask the assistant to run baidu_backup_auth once (device code).',
      'account.fetchError': 'Failed to read account info',
      'account.quotaError': 'Failed to read quota',

      'app.title': 'App credentials (AppKey)',
      'app.desc': 'The application identity from Baidu Open Platform. Each user supplies their own. It is stored only on this machine and never sent anywhere else. If you do not have one, create an app at https://pan.baidu.com/union and enable netdisk permission; the callback URL can be left empty.',
      'app.clientId': 'AppKey (API Key)',
      'app.clientSecret': 'SecretKey',
      'app.clientIdPlaceholder': 'Paste your AppKey',
      'app.clientSecretPlaceholder': 'Paste your SecretKey (not shown again)',
      'app.save': 'Save credentials',
      'app.clear': 'Clear credentials',
      'app.configured': 'Configured',
      'app.notConfigured': 'Not configured',
      'app.sourceEnv': 'From environment (BAIDU_API_KEY)',
      'app.sourceCredentials': 'Stored in the DSH credential store',
      'app.sourceFile': 'Stored in a local file',
      'app.saved': 'Credentials saved. Next, authorize your account.',
      'app.cleared': 'Credentials cleared.',
      'app.needSetup': 'Fill in the app credentials before authorizing or backing up.',
      'app.source': 'Source',
      'app.sourceUnknown': 'unknown',
      'app.missingField': 'Both AppKey and SecretKey are required.',
      'app.secretHidden': 'The SecretKey is write-only; fill it again to replace it.',
      'app.envOverride': 'Environment variable BAIDU_API_KEY is set and takes precedence over this page.',
      'app.removedWarning': 'The app credentials are gone from this machine. Backups still run for now, but the current authorization cannot be renewed once it expires — fill them in again.',

      'guide.title': 'How to get an AppKey and SecretKey',
      'guide.summary': 'One-off and free, about 3–5 minutes: sign in to Open Platform → developer verification → create an app → copy the two values.',
      'guide.expand': 'Show the walkthrough',
      'guide.collapse': 'Hide the walkthrough',
      'guide.step1': 'Sign in with the account you want to back up to',
      'guide.step1Body': 'Open the Open Platform site and sign in with that very Baidu account — app, netdisk and authorization then all live under one account.',
      'guide.step2': 'Open the console and pass developer verification',
      'guide.step2Body': 'The first visit asks for verification: a real-name Baidu account plus a bound email. It is free. An individual developer can create only one app; more than that needs enterprise verification.',
      'guide.step3': 'Create an app',
      'guide.step3Body': 'Click Create app. Category must be Software / App (not mini program, hardware or media streaming). Any name works, e.g. "DSH backup"; a one-line description is enough.',
      'guide.step4': 'Pick the right app purpose — this decides whether review is needed',
      'guide.step4Body': 'Only for yourself or family → Personal use: usable immediately, no review, at most 10 authorized users. Want others to install it → Public release: starts as In development, needs a release review, unlimited users.',
      'guide.step5': 'Copy two values from the app detail page',
      'guide.step5Body': 'Copy only Appkey (API Key) and Secretkey. Appid and Signkey are unused by this plugin. The Secretkey is like a password: never paste it into a group chat or commit it to git.',
      'guide.step6': 'Leave the callback empty; no extra permission to apply for',
      'guide.step6Body': 'Keep the OAuth redirect URI empty: this plugin uses the device-code flow, never receives a callback and never listens on a local port. The default basic netdisk services are enough; the scope is basic,netdisk.',
      'guide.pasteHint': 'Once you have both values, paste them into the two fields below, click Save credentials, then authorize your account.',
      'guide.links': 'Useful links (copy into a browser if they do not open)',
      'guide.tipSecret': 'If the Secretkey leaks: reset it on the same page, then click Clear credentials here and save the new one.',
      'guide.tipLost': 'Credentials stay on this machine only. After a reinstall or a machine change, fill them in again — losing them is not an immediate error, but the current authorization cannot be renewed once it expires.',
      'guide.more': 'The longer version (quota limits, common error codes, and the API list to paste into a release review) is docs/APP-SETUP.md in the plugin folder.',
      'guide.linkHome': 'Open Platform home',
      'guide.linkConsole': 'App list (console)',
      'guide.linkDoc': 'Netdisk open docs',

      'credential.expiresAt': 'Authorization expires',
      'credential.daysLeft': '{days} days left',
      'credential.expiring': 'The current authorization expires in about {days} days. Renewing it needs app credentials — fill in the AppKey/SecretKey and authorize again first.',
      'credential.expired': 'The current authorization has expired. Fill in the app credentials, then authorize again.',
      'credential.noRefresh': 'The current authorization has no refresh token, so it must be renewed by hand when it expires.',

      'schedule.title': 'Scheduled backup',
      'schedule.enabled': 'Enable scheduled backup',
      'schedule.mode': 'Trigger',
      'schedule.modeEvery': 'Every N hours',
      'schedule.modeDaily': 'Daily at',
      'schedule.everyHours': 'Interval (hours)',
      'schedule.dailyAt': 'Time (24h)',
      'schedule.targets': 'Scope',
      'schedule.targetDsh': '.dsh (config / skills / sessions / credentials)',
      'schedule.targetSpace': 'space (workspace)',
      'schedule.profile': 'Profile',
      'schedule.profileFull': 'Full',
      'schedule.profileLight': 'Light (skip regenerables)',
      'schedule.concurrency': 'Baidu Netdisk parallel uploads',
      'schedule.maxFileSize': 'Baidu Netdisk max file size (MB)',
      'schedule.desc': 'Now: {desc}',
      'schedule.verdict': 'Verdict: {reason}',
      'schedule.hint':
        'The timer runs inside the DSH host process. It does not run while DSH is closed; missed rounds are caught up at next start.',

      'action.save': 'Save and apply',
      'action.backup': 'Back up now',
      'action.plan': 'Dry run',
      'action.cancel': 'Stop',
      'action.saving': 'Saving…',

      'state.title': 'Last run',
      'state.never': 'No successful backup recorded yet',
      'state.lastSuccess': 'Last success',
      'state.duration': 'Duration',
      'state.uploaded': 'Uploaded',
      'state.failed': 'Failed',
      'state.vanished': 'Skipped (changed)',
      'state.lastError': 'Last error',
      'state.noError': 'None',

      'run.title': '{hint} in progress',
      'run.backup': 'Backup',
      'run.plan': 'Dry run',
      'run.phase': 'Phase',
      'run.elapsed': 'Elapsed',
      'run.result': 'Done: uploaded {uploaded}, failed {failed}',
      'run.resultPlan': 'Dry run done: {files} to upload / {bytes}',

      'msg.saved': 'Settings saved and applied',
      'msg.startedBackup': 'Backup started; watch progress below',
      'msg.startedPlan': 'Dry run started (scan and compare only)',
      'msg.canceled': 'Stop requested',
      'msg.loadFailed': 'Failed to load settings: {message}',

      'unit.hour': 'h',
      'unit.minute': 'min',
      'unit.second': 's',
      'unit.files': '',
      'footer.paths': 'Config: {config}',
    }

    // ---------------------------------------------------------------- 接口

    /** 与宿主常量对齐；按 document.baseURI 解析前缀，兼容反代子路径。 */
    function resolveApiBase(baseUri) {
      var DEFAULT = '/dsh-baidu-backup'
      if (typeof baseUri !== 'string' || baseUri === '') return DEFAULT
      var pathname
      try {
        pathname = new URL(baseUri).pathname
      } catch (e) {
        return DEFAULT
      }
      if (pathname.charAt(0) !== '/') return DEFAULT
      var dir = pathname.slice(-11) === '/index.html' ? pathname.slice(0, -11) : pathname
      var prefix = dir.charAt(dir.length - 1) === '/' ? dir : dir + '/'
      return prefix === '/' ? DEFAULT : prefix + 'dsh-baidu-backup'
    }

    var API_BASE = resolveApiBase(typeof document === 'undefined' ? undefined : document.baseURI)

    function readJson(res) {
      return res.text().then(function (text) {
        var data = null
        try {
          data = text ? JSON.parse(text) : null
        } catch (e) {
          data = null
        }
        if (!res.ok || (data && data.ok === false)) {
          var msg = (data && (data.message || data.error)) || 'HTTP ' + res.status
          var err = new Error(msg)
          err.status = res.status
          throw err
        }
        return data
      })
    }

    function getJson(path) {
      return fetch(API_BASE + path, { headers: { accept: 'application/json' }, cache: 'no-store' }).then(readJson)
    }

    function postJson(path, body, extraHeaders) {
      return fetch(API_BASE + path, {
        method: 'POST',
        headers: Object.assign({ 'content-type': 'application/json', accept: 'application/json' }, extraHeaders),
        body: JSON.stringify(body || {}),
      }).then(readJson)
    }

    // 手动任务只允许临时调整运行参数，网盘始终由宿主读取已保存的配置。
    function runOptions(opts) {
      opts = opts || {}
      return {
        targets: opts.targets,
        profile: opts.profile,
        concurrency: opts.concurrency,
        maxFileSizeMb: opts.maxFileSizeMb,
      }
    }

    var api = {
      status: function () {
        return getJson('/status')
      },
      account: function () {
        return getJson('/account')
      },
      appCreds: function () {
        return getJson('/app-creds')
      },
      saveAppCreds: function (clientId, clientSecret) {
        return postJson('/app-creds', { clientId: clientId, clientSecret: clientSecret })
      },
      clearAppCreds: function () {
        return postJson('/app-creds/clear', {})
      },
      browseWorkspace: function (language) {
        return postJson('/workspace-picker', { language: language }, { 'x-dsh-backup-settings': 'workspace' })
      },
      saveConfig: function (patch) {
        return postJson('/config', patch, Object.hasOwn(patch, 'workspacePath') ? { 'x-dsh-backup-settings': 'workspace' } : undefined)
      },
      startBackup: function (opts) {
        return postJson('/run', runOptions(opts))
      },
      startPlan: function (opts) {
        return postJson('/plan', runOptions(opts))
      },
      cancel: function () {
        return postJson('/cancel', {})
      },
    }

    // ---------------------------------------------------------------- 样式
    // 只用主题 token，不引入任何外部样式表；类名统一 dbb- 前缀（这里用内联样式即可）。

    var C = {
      base: 'var(--dsw-alias-bg-base)',
      layer1: 'var(--dsw-alias-bg-layer-1)',
      layer2: 'var(--dsw-alias-bg-layer-2)',
      border: 'var(--dsw-alias-border-l2)',
      borderSoft: 'var(--dsw-alias-border-l1)',
      label: 'var(--dsw-alias-label-primary)',
      label2: 'var(--dsw-alias-label-secondary)',
      label3: 'var(--dsw-alias-label-tertiary)',
      brand: 'var(--dsw-alias-brand-primary)',
      btnFill: 'var(--dsw-alias-button-primary-fill)',
      btnHover: 'var(--dsw-alias-button-primary-hover)',
      btnText: 'var(--dsw-alias-label-primary-foreground)',
      success: 'var(--dsw-alias-state-success-primary)',
      error: 'var(--dsw-alias-state-error-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      idle: 'var(--dsw-alias-state-idle-primary)',
      hover: 'var(--dsw-alias-interactive-bg-hover)',
    }

    var S = {
      root: {
        display: 'flex',
        flexDirection: 'column',
        gap: '14px',
        padding: '4px 2px 24px',
        color: C.label,
        fontSize: '13px',
        lineHeight: 1.5,
      },
      card: {
        border: '1px solid ' + C.borderSoft,
        borderRadius: '10px',
        background: C.layer1,
        padding: '14px 16px',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
      },
      cardTitle: {
        fontSize: '12px',
        fontWeight: 600,
        color: C.label2,
        letterSpacing: '0.02em',
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
      },
      row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' },
      rowTop: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px' },
      label: { color: C.label2, fontSize: '12px', flex: '0 0 auto' },
      control: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      input: {
        width: '96px',
        padding: '5px 8px',
        fontSize: '13px',
        color: C.label,
        background: C.base,
        border: '1px solid ' + C.border,
        borderRadius: '6px',
        outline: 'none',
        fontFamily: 'inherit',
      },
      inputWide: {
        width: '132px',
        padding: '5px 8px',
        fontSize: '13px',
        color: C.label,
        background: C.base,
        border: '1px solid ' + C.border,
        borderRadius: '6px',
        outline: 'none',
        fontFamily: 'inherit',
      },
      select: {
        padding: '5px 8px',
        fontSize: '13px',
        color: C.label,
        background: C.base,
        border: '1px solid ' + C.border,
        borderRadius: '6px',
        outline: 'none',
        fontFamily: 'inherit',
      },
      button: {
        padding: '6px 14px',
        fontSize: '13px',
        fontFamily: 'inherit',
        borderRadius: '6px',
        border: '1px solid ' + C.border,
        background: 'transparent',
        color: C.label,
        cursor: 'pointer',
      },
      buttonPrimary: {
        padding: '6px 14px',
        fontSize: '13px',
        fontFamily: 'inherit',
        borderRadius: '6px',
        border: '1px solid transparent',
        background: C.btnFill,
        color: C.btnText,
        cursor: 'pointer',
      },
      buttonDanger: {
        padding: '6px 14px',
        fontSize: '13px',
        fontFamily: 'inherit',
        borderRadius: '6px',
        border: '1px solid ' + C.border,
        background: 'transparent',
        color: C.error,
        cursor: 'pointer',
      },
      buttonDisabled: { opacity: 0.45, cursor: 'not-allowed' },
      hint: { fontSize: '12px', color: C.label3, lineHeight: 1.6 },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: '12px' },
      badge: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        padding: '2px 8px',
        borderRadius: '999px',
        fontSize: '11px',
        border: '1px solid ' + C.borderSoft,
        background: C.layer2,
      },
      dot: { width: '6px', height: '6px', borderRadius: '50%', background: C.idle, flex: '0 0 auto' },
      kv: { display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '4px 12px', fontSize: '12px' },
      kvKey: { color: C.label3 },
      kvVal: { color: C.label, wordBreak: 'break-all' },
      actions: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' },
      bar: { height: '4px', borderRadius: '2px', background: C.layer2, overflow: 'hidden' },
      barFill: { height: '100%', background: C.brand, transition: 'width 0.3s ease' },
      msgOk: {
        fontSize: '12px',
        padding: '8px 10px',
        borderRadius: '6px',
        background: C.layer2,
        color: C.label2,
        border: '1px solid ' + C.borderSoft,
      },
      msgErr: {
        fontSize: '12px',
        padding: '8px 10px',
        borderRadius: '6px',
        background: C.layer2,
        color: C.error,
        border: '1px solid ' + C.borderSoft,
      },
      msgWarn: {
        fontSize: '12px',
        padding: '8px 10px',
        borderRadius: '6px',
        background: C.layer2,
        color: C.warn,
        border: '1px solid ' + C.borderSoft,
      },
      guideBox: {
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        padding: '12px',
        borderRadius: '8px',
        background: C.layer2,
        border: '1px solid ' + C.borderSoft,
      },
      guideHead: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      guideTitle: { fontSize: '12.5px', fontWeight: 600, color: C.label },
      stepList: { display: 'flex', flexDirection: 'column', gap: '10px' },
      step: { display: 'flex', gap: '8px', alignItems: 'flex-start' },
      stepNum: {
        flex: '0 0 auto',
        width: '18px',
        height: '18px',
        lineHeight: '18px',
        textAlign: 'center',
        borderRadius: '50%',
        fontSize: '11px',
        color: C.label2,
        background: C.layer1,
        border: '1px solid ' + C.borderSoft,
      },
      stepTitle: { fontSize: '12.5px', fontWeight: 600, color: C.label },
      stepBody: { fontSize: '12px', color: C.label3, lineHeight: 1.65 },
      linkRow: { display: 'flex', flexDirection: 'column', gap: '4px' },
      link: { fontSize: '12px', color: C.brand, textDecoration: 'none', overflowWrap: 'anywhere' },
    }

    // ---------------------------------------------------------------- 小组件

    function Card(props) {
      return h('div', { style: S.card }, props.children)
    }

    function CardTitle(props) {
      return h('div', { style: S.cardTitle }, props.children)
    }

    function Field(props) {
      return h(
        'div',
        { style: S.row },
        h('div', { style: S.label }, props.label),
        h('div', { style: S.control }, props.children),
      )
    }

    function Dot(props) {
      var color = props.color || C.idle
      return h('span', { style: Object.assign({}, S.dot, { background: color }) })
    }

    // 教程里要给出开放平台的真实入口；桌面端自带协议栈未必能直接打开外链，
    // 所以每条都连地址一起写出来，点不开也能复制。
    var GUIDE_LINKS = [
      { key: 'guide.linkHome', url: 'https://pan.baidu.com/union' },
      { key: 'guide.linkConsole', url: 'https://pan.baidu.com/union/console/applist' },
      { key: 'guide.linkDoc', url: 'https://pan.baidu.com/union/doc' },
    ]

    // 申请流程的六步（标题 / 说明成对），顺序与 docs/APP-SETUP.md 一致。
    var GUIDE_STEPS = [
      ['guide.step1', 'guide.step1Body'],
      ['guide.step2', 'guide.step2Body'],
      ['guide.step3', 'guide.step3Body'],
      ['guide.step4', 'guide.step4Body'],
      ['guide.step5', 'guide.step5Body'],
      ['guide.step6', 'guide.step6Body'],
    ]

    function Button(props) {
      var style = props.primary ? S.buttonPrimary : props.danger ? S.buttonDanger : S.button
      if (props.disabled) style = Object.assign({}, style, S.buttonDisabled)
      var attrs = {
        type: 'button',
        style: style,
        disabled: Boolean(props.disabled),
        onClick: props.disabled ? undefined : props.onClick,
        title: props.title,
      }
      // 折叠按钮要能被辅助技术识别状态，这里只透传 aria-*，不给任意属性开口子。
      for (var key in props) {
        if (key.indexOf('aria-') === 0) attrs[key] = props[key]
      }
      return h('button', attrs, props.children)
    }

    /** 开关：用原生 checkbox 保证键盘可达，外观用 accent-color 贴近主题。 */
    function Switch(props) {
      return h('input', {
        type: 'checkbox',
        checked: Boolean(props.checked),
        disabled: Boolean(props.disabled),
        onChange: function (e) {
          props.onChange(e.target.checked)
        },
        style: { width: '16px', height: '16px', accentColor: C.brand, cursor: props.disabled ? 'not-allowed' : 'pointer' },
      })
    }

    function fmtBytes(n) {
      var v = Number(n) || 0
      if (!v) return '0 B'
      var units = ['B', 'KB', 'MB', 'GB', 'TB']
      var i = 0
      while (v >= 1024 && i < units.length - 1) {
        v /= 1024
        i += 1
      }
      return v.toFixed(i === 0 ? 0 : 2) + ' ' + units[i]
    }

    function fmtWhen(ts) {
      if (!ts) return ''
      try {
        return new Date(ts).toLocaleString()
      } catch (e) {
        return String(ts)
      }
    }

    function fmtDuration(ms, t) {
      var s = Math.round((Number(ms) || 0) / 1000)
      if (s < 60) return s + ' ' + t('unit.second')
      var m = Math.floor(s / 60)
      if (m < 60) return m + ' ' + t('unit.minute')
      var hh = Math.floor(m / 60)
      return hh + ' ' + t('unit.hour') + ' ' + (m % 60) + ' ' + t('unit.minute')
    }

    // ---------------------------------------------------------------- 设置页

    function providerOf(cfg) {
      return cfg && cfg.provider === 'quark' ? 'quark' : 'baidu'
    }

    function makeEmptyForm() {
      return {
        workspacePath: '',
        enabled: false,
        mode: 'every',
        everyHours: '6',
        dailyAt: '03:30',
        targets: ['dsh', 'space'],
        profile: 'full',
        concurrency: '6',
        maxFileSizeMb: '3900',
      }
    }

    function formFromConfig(cfg) {
      if (!cfg) return makeEmptyForm()
      var targets = Array.isArray(cfg.targets) && cfg.targets.length ? cfg.targets.slice() : ['dsh', 'space']
      return {
        workspacePath: cfg.workspacePath || '',
        enabled: Boolean(cfg.enabled),
        mode: cfg.dailyAt ? 'daily' : 'every',
        everyHours: String(cfg.everyHours || 6),
        dailyAt: cfg.dailyAt || '03:30',
        targets: targets,
        profile: cfg.profile === 'light' ? 'light' : 'full',
        concurrency: String(cfg.concurrency || 6),
        maxFileSizeMb: String(cfg.maxFileSizeMb || 3900),
      }
    }

    function BackupSection(props) {
      var t = props.t
      var apiRef = props.api

      var [data, setData] = useState(null)
      var [accountView, setAccountView] = useState(null)
      var accountRequest = useRef(0)
      var statusRequest = useRef(0)
      var [form, setForm] = useState(makeEmptyForm)
      var dirty = useRef(false)
      var [busy, setBusy] = useState('')
      var [message, setMessage] = useState(null)
      var [loadError, setLoadError] = useState('')
      var [pickerError, setPickerError] = useState('')
      var [appForm, setAppForm] = useState({ clientId: '', clientSecret: '' })
      var [appBusy, setAppBusy] = useState('')
      var [appMsg, setAppMsg] = useState(null)
      var [guideOpen, setGuideOpen] = useState(false)

      function patch(next) {
        if (busy === 'save') return
        dirty.current = true
        setForm(function (prev) {
          return Object.assign({}, prev, next)
        })
      }

      var refresh = useCallback(
        function () {
          var request = ++statusRequest.current
          return apiRef.status().then(
            function (d) {
              if (request !== statusRequest.current) return null
              setData(d)
              setLoadError('')
              if (!dirty.current) setForm(formFromConfig(d.config))
              return d
            },
            function (err) {
              if (request === statusRequest.current) {
                setLoadError(t('msg.loadFailed', { message: err && err.message ? err.message : String(err) }))
              }
              return null
            },
          )
        },
        [apiRef, t],
      )

      var loadAccount = useCallback(function (provider) {
        var request = ++accountRequest.current
        setAccountView({ provider: provider, busy: true })
        return apiRef.account().then(
          function (a) {
            if (request !== accountRequest.current) return
            if (a && providerOf(a) !== provider) {
              setAccountView(null)
              return
            }
            setAccountView({ provider: provider, data: a })
          },
          function (err) {
            if (request !== accountRequest.current) return
            setAccountView({ provider: provider, error: err && err.message ? err.message : String(err) })
          },
        )
      }, [apiRef])

      // 首次装载
      useEffect(function () {
        refresh()
        return function () {
          statusRequest.current += 1
          accountRequest.current += 1
        }
      }, [refresh])

      // 有任务在跑就轮询；跑完立刻刷一次并停
      var jobRunning = Boolean(data && data.job && data.job.running)
      useEffect(
        function () {
          if (!jobRunning) return undefined
          var timer = setInterval(function () {
            refresh()
          }, 2500)
          return function () {
            clearInterval(timer)
          }
        },
        [jobRunning, refresh],
      )

      // 备份跑完的那一次要再拉一遍，把「上次成功」和判定更新到页面上
      var prevJobRunning = useRef(false)
      useEffect(
        function () {
          if (prevJobRunning.current && !jobRunning) refresh()
          prevJobRunning.current = jobRunning
        },
        [jobRunning, refresh],
      )

      async function browseWorkspace() {
        if (!cfg || busy || jobRunning) return
        setBusy('browse')
        setPickerError('')
        setMessage(null)
        try {
          var selection = await apiRef.browseWorkspace(t('workspace.pickerLanguage'))
          if (selection.path) patch({ workspacePath: selection.path })
        } catch (err) {
          setPickerError(err.message)
        } finally {
          setBusy('')
        }
      }

      function save() {
        if (!cfg || busy) return
        setBusy('save')
        setMessage(null)
        var payload = {
          enabled: form.enabled,
          everyHours: form.mode === 'every' ? Number(form.everyHours) : null,
          dailyAt: form.mode === 'daily' ? String(form.dailyAt).trim() : null,
          targets: form.targets,
          profile: form.profile,
        }
        if (workspaceDirty) payload.workspacePath = form.workspacePath.trim() || null
        payload.concurrency = Number(form.concurrency)
        payload.maxFileSizeMb = Number(form.maxFileSizeMb)
        apiRef.saveConfig(payload).then(
          function (r) {
            dirty.current = false
            statusRequest.current += 1
            var providerChanged = providerOf(r.config) !== activeProvider
            if (providerChanged) {
              accountRequest.current += 1
              setAccountView(null)
            }
            setData(function (prev) {
              return prev ? Object.assign({}, prev, {
                config: r.config,
                describe: r.describe,
                verdict: r.verdict,
                targets: r.targets || prev.targets,
                authorization: providerChanged ? null : prev.authorization,
                state: providerChanged ? null : prev.state,
                job: providerChanged ? null : prev.job,
              }) : prev
            })
            setForm(formFromConfig(r.config))
            setMessage({ kind: 'ok', text: t('msg.saved') })
            return refresh().then(function () { setBusy('') })
          },
          function (err) {
            setBusy('')
            setMessage({ kind: 'err', text: err && err.message ? err.message : String(err) })
          },
        )
      }

      function start(kind) {
        if (runBlocked) return
        setBusy(kind)
        setMessage(null)
        var fn = kind === 'plan' ? apiRef.startPlan : apiRef.startBackup
        var options = {
          targets: form.targets,
          profile: form.profile,
        }
        if (activeProvider === 'baidu') {
          options.concurrency = Number(form.concurrency)
          options.maxFileSizeMb = Number(form.maxFileSizeMb)
        }
        fn(options).then(
          function (r) {
            if (r && r.job) {
              setData(function (prev) { return Object.assign({}, prev, { job: r.job }) })
            }
            setMessage({ kind: 'ok', text: t(kind === 'plan' ? 'msg.startedPlan' : 'msg.startedBackup') })
            return refresh().then(function () { setBusy('') })
          },
          function (err) {
            setBusy('')
            setMessage({ kind: 'err', text: err && err.message ? err.message : String(err) })
          },
        )
      }

      function cancel() {
        apiRef.cancel().then(
          function () {
            setMessage({ kind: 'ok', text: t('msg.canceled') })
            refresh()
          },
          function (err) {
            setMessage({ kind: 'err', text: err && err.message ? err.message : String(err) })
          },
        )
      }

      var cfg = data ? data.config : null
      var state = data ? data.state || {} : {}
      var auth = data ? data.authorization || {} : {}
      var job = data ? data.job : null

      var activeProvider = providerOf(cfg)
      var currentAccount = accountView && accountView.provider === activeProvider ? accountView : null
      var account = currentAccount && currentAccount.data
      var accountBusy = Boolean(currentAccount && currentAccount.busy)
      var checkQuark = false
      var authorized = auth.authorized === true
      var appInfo = data ? data.appCredentials || null : null
      // 后端会回 appCredentials；老版本后端没这个字段时（appInfo 为 null）整张卡片隐藏、也不阻塞运行。
      var appRequired = Boolean(appInfo)
      var appConfigured = Boolean(appInfo && appInfo.configured === true)
      var tokenInfo = data ? data.token || null : null
      var warnings = data && Array.isArray(data.credentialWarnings) ? data.credentialWarnings : []
      // 应用凭证丢失但授权还在：最危险的状态。备份还能跑，一到 token 到期就再也续不上。
      var appLost = appRequired && !appConfigured && authorized
      var workspaceDirty = Boolean(cfg && form.workspacePath.trim() !== (cfg.workspacePath || ''))
      var runBlocked = !authorized || (appRequired && !appConfigured) || jobRunning || Boolean(busy) || workspaceDirty || Boolean(loadError)
      var workspace = data && Array.isArray(data.targets)
        ? data.targets.find(function (target) { return target.key === 'space' })
        : null

      useEffect(function () {
        if (auth.authorized === true || checkQuark) loadAccount(activeProvider)
        else setAccountView(null)
        return function () { accountRequest.current += 1 }
      }, [activeProvider, auth.authorized, Boolean(checkQuark), loadAccount])

      function refreshAccount() {
        refresh().then(function (d) {
          // 若授权或网盘有变化，effect 会查询新的账号。
          if (!d || !d.authorization || providerOf(d.config) !== activeProvider) return
          if (d.authorization.authorized === auth.authorized && (auth.authorized === true || checkQuark)) {
            loadAccount(activeProvider)
          }
        })
      }

      function quotaValue(quota, key) {
        return quota && quota[key] != null ? fmtBytes(quota[key]) : '—'
      }

      // 凭证告警节点：提前算好数组再展开，避免在 children 里塞嵌套数组。
      var warningNodes = []
      for (var wi = 0; wi < warnings.length; wi += 1) {
        var w = warnings[wi]
        var wtext = null
        if (w.code === 'token-expired') wtext = t('credential.expired')
        else if (w.code === 'token-expiring') wtext = t('credential.expiring', { days: w.daysLeft })
        if (!wtext) continue
        warningNodes.push(
          h('div', { key: 'warn-' + wi, role: 'alert', style: Object.assign({}, w.severity === 'error' ? S.msgErr : S.msgWarn) }, wtext),
        )
      }

      // 教程内容：按步骤拼成普通数组再一次性展开（children 里不能塞嵌套数组）。
      var stepNodes = []
      if (guideOpen) {
        for (var si = 0; si < GUIDE_STEPS.length; si += 1) {
          stepNodes.push(
            h(
              'div',
              { key: 'step-' + si, style: S.step },
              h('span', { style: S.stepNum, 'aria-hidden': 'true' }, String(si + 1)),
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
                h('div', { style: S.stepTitle }, t(GUIDE_STEPS[si][0])),
                h('div', { style: S.stepBody }, t(GUIDE_STEPS[si][1])),
              ),
            ),
          )
        }
      }
      var linkNodes = []
      for (var li = 0; li < GUIDE_LINKS.length; li += 1) {
        linkNodes.push(
          h(
            'div',
            { key: 'link-' + li },
            h('a', { href: GUIDE_LINKS[li].url, target: '_blank', rel: 'noreferrer noopener', style: S.link }, t(GUIDE_LINKS[li].key)),
            h('span', { style: S.mono }, ' ' + GUIDE_LINKS[li].url),
          ),
        )
      }

      var guideBlock = h(
        'div',
        { style: S.guideBox },
        h(
          'div',
          { style: S.guideHead },
          h('span', { style: S.guideTitle }, t('guide.title')),
          h(
            Button,
            {
              'aria-expanded': guideOpen,
              'aria-controls': 'dbb-guide-body',
              onClick: function () { setGuideOpen(!guideOpen) },
            },
            guideOpen ? t('guide.collapse') : t('guide.expand'),
          ),
        ),
        h('div', { style: S.hint }, t('guide.summary')),
        guideOpen
          ? h(
            'div',
            { id: 'dbb-guide-body', style: S.stepList },
            ...stepNodes,
            h('div', { style: S.stepBody }, t('guide.pasteHint')),
            h('div', { style: S.hint }, t('guide.links')),
            h('div', { style: S.linkRow }, ...linkNodes),
            h('div', { style: S.hint }, t('guide.tipSecret')),
            h('div', { style: S.hint }, t('guide.tipLost')),
            h('div', { style: S.hint }, t('guide.more')),
          )
          : null,
      )

      // —— 应用凭证（每人填自己的 AppKey/SecretKey）
      function patchApp(next) {
        if (appBusy) return
        setAppMsg(null)
        setAppForm(function (prev) {
          return Object.assign({}, prev, next)
        })
      }

      function saveApp() {
        if (appBusy) return
        var clientId = String(appForm.clientId || '').trim()
        var clientSecret = String(appForm.clientSecret || '').trim()
        if (!clientId || !clientSecret) {
          setAppMsg({ kind: 'err', text: t('app.missingField') })
          return
        }
        setAppBusy('save')
        setAppMsg(null)
        apiRef.saveAppCreds(clientId, clientSecret).then(
          function () {
            setAppBusy('')
            setAppForm({ clientId: '', clientSecret: '' })
            setAppMsg({ kind: 'ok', text: t('app.saved') })
            return refresh()
          },
          function (err) {
            setAppBusy('')
            setAppMsg({ kind: 'err', text: err && err.message ? err.message : String(err) })
          },
        )
      }

      function clearApp() {
        if (appBusy) return
        setAppBusy('clear')
        setAppMsg(null)
        apiRef.clearAppCreds().then(
          function () {
            setAppBusy('')
            setAppForm({ clientId: '', clientSecret: '' })
            setAppMsg({ kind: 'ok', text: t('app.cleared') })
            return refresh()
          },
          function (err) {
            setAppBusy('')
            setAppMsg({ kind: 'err', text: err && err.message ? err.message : String(err) })
          },
        )
      }

      function appSourceLabel(source) {
        if (source === 'env') return t('app.sourceEnv')
        if (source === 'credentials') return t('app.sourceCredentials')
        if (source === 'file') return t('app.sourceFile')
        return t('app.sourceUnknown')
      }

      function targetToggle(key) {
        var list = form.targets.slice()
        var at = list.indexOf(key)
        if (at >= 0) list.splice(at, 1)
        else list.push(key)
        if (list.length === 0) return
        patch({ targets: list })
      }

      return h(
        'div',
        { style: S.root },

        // —— 标题
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          h('div', { style: { fontSize: '15px', fontWeight: 600 } }, t('title')),
          h('div', { style: S.hint }, t('subtitle')),
        ),

        loadError ? h('div', { style: S.msgErr }, loadError) : null,

        // —— 凭证健康告警：应用凭证丢失 / 授权快到期，都会让备份在某个时刻静默停摆
        appLost ? h('div', { role: 'alert', style: Object.assign({}, S.msgWarn) }, t('app.removedWarning')) : null,
        ...warningNodes,

        // —— 应用凭证（每位使用者填自己的 AppKey / SecretKey）
        appRequired
          ? h(
          Card,
          null,
          h(
            CardTitle,
            null,
            t('app.title'),
            data
              ? h(
                  'span',
                  { style: S.badge },
                  h(Dot, { color: appConfigured ? C.success : C.warn }),
                  appConfigured ? t('app.configured') : t('app.notConfigured'),
                )
              : null,
          ),
          h('div', { style: S.hint }, t('app.desc')),
          guideBlock,
          appConfigured && appInfo
            ? h(
                'div',
                { style: S.kv },
                h('div', { style: S.kvKey }, t('app.clientId')),
                h('div', { style: Object.assign({}, S.kvVal, { overflowWrap: 'anywhere' }) }, appInfo.clientId || '—'),
                h('div', { style: S.kvKey }, t('app.source')),
                h('div', { style: S.kvVal }, appSourceLabel(appInfo.source)),
              )
            : null,
          appInfo && appInfo.source === 'env'
            ? h('div', { style: S.hint, role: 'status' }, t('app.envOverride'))
            : null,
          h(
            'div',
            { style: { display: 'grid', gap: 6 } },
            h('label', { htmlFor: 'dbb-app-key', style: { color: C.label, fontSize: 13 } }, t('app.clientId')),
            h('input', {
              type: 'text',
              id: 'dbb-app-key',
              'aria-label': t('app.clientId'),
              style: Object.assign({}, S.inputWide, { width: '100%', minWidth: 0, boxSizing: 'border-box' }),
              value: appForm.clientId,
              placeholder: appInfo && appInfo.clientId ? appInfo.clientId : t('app.clientIdPlaceholder'),
              disabled: !data || Boolean(appBusy) || jobRunning,
              spellCheck: false,
              autoComplete: 'off',
              onChange: function (e) { patchApp({ clientId: e.target.value }) },
            }),
            h('label', { htmlFor: 'dbb-app-secret', style: { color: C.label, fontSize: 13 } }, t('app.clientSecret')),
            h('input', {
              type: 'password',
              id: 'dbb-app-secret',
              'aria-label': t('app.clientSecret'),
              'aria-describedby': 'dbb-app-secret-hint',
              style: Object.assign({}, S.inputWide, { width: '100%', minWidth: 0, boxSizing: 'border-box' }),
              value: appForm.clientSecret,
              placeholder: t('app.clientSecretPlaceholder'),
              disabled: !data || Boolean(appBusy) || jobRunning,
              spellCheck: false,
              autoComplete: 'off',
              onChange: function (e) { patchApp({ clientSecret: e.target.value }) },
            }),
            h('div', { id: 'dbb-app-secret-hint', style: S.hint }, t('app.secretHidden')),
            appMsg ? h('div', { role: appMsg.kind === 'err' ? 'alert' : 'status', style: appMsg.kind === 'err' ? S.msgErr : S.hint }, appMsg.text) : null,
            h(
              'div',
              { style: S.actions },
              h(Button, { disabled: !data || Boolean(appBusy) || jobRunning, onClick: saveApp },
                appBusy === 'save' ? t('account.unknown') : t('app.save')),
              h(Button, { disabled: !data || Boolean(appBusy) || jobRunning || !appConfigured, onClick: clearApp },
                appBusy === 'clear' ? t('account.unknown') : t('app.clear')),
            ),
            !appConfigured ? h('div', { style: S.hint, role: 'status' }, t('app.needSetup')) : null,
          ),
        )
          : null,

        // —— 备份网盘（百度）
        h(
          Card,
          null,
          h('div', { style: { display: 'grid', gap: 6 } },
            h('label', { htmlFor: 'dbb-workspace-path', style: { color: C.label, fontSize: 13 } }, t('provider.workspace')),
            h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: 8, alignItems: 'center' } },
              h('input', {
                type: 'text',
                id: 'dbb-workspace-path',
                'aria-label': t('provider.workspace'),
                'aria-describedby': 'dbb-workspace-hint',
                style: Object.assign({}, S.inputWide, { width: '100%', minWidth: 0, boxSizing: 'border-box', outline: 'revert' }),
                value: form.workspacePath,
                placeholder: workspace?.local || '',
                disabled: !cfg || Boolean(busy) || jobRunning,
                spellCheck: false,
                onChange: function (e) { patch({ workspacePath: e.target.value }) },
              }),
              h(Button, { disabled: !cfg || Boolean(busy) || jobRunning, onClick: browseWorkspace }, t('workspace.browse')),
            ),
            busy === 'browse' ? h('div', { style: S.hint, role: 'status' }, t('workspace.picking')) : null,
            pickerError ? h('div', { style: S.msgErr, role: 'alert' }, pickerError) : null,
            h('div', { id: 'dbb-workspace-hint', style: S.hint }, t('workspace.hint')),
            h('div', { style: Object.assign({}, S.hint, { overflowWrap: 'anywhere' }) },
              t('workspace.current'), ' · ', workspace?.local || t('workspace.unset')),
            workspaceDirty ? h('div', { style: S.hint, role: 'status' }, t('workspace.changeHint')) : null,
            workspaceDirty && message?.kind === 'err'
              ? h('div', { style: S.msgErr, role: 'alert' }, message.text) : null,
          ),
        ),

        // —— 账号与容量（显示保存后的网盘）
        h(
          Card,
          null,
          h(
            CardTitle,
            null,
            t('account.title'),
            data ? h(
              'span',
              { style: S.badge },
              h(Dot, { color: authorized ? C.success : C.warn }),
              authorized ? t('account.authorized') : t('account.unauthorized'),
            ) : null,
          ),
          data
            ? h('div', { style: S.hint }, t('provider.active'))
            : null,
          authorized
            ? h(
                'div',
                { style: S.kv },
                h('div', { style: S.kvKey }, t('account.name')),
                h('div', { style: S.kvVal }, (account && account.account) || auth.account || '—'),
                h('div', { style: S.kvKey }, t('account.capacity')),
                h(
                  'div',
                  { style: S.kvVal },
                  account && account.quota
                    ? quotaValue(account.quota, 'used') + ' / ' + quotaValue(account.quota, 'total')
                    : accountBusy ? t('account.unknown') : '—',
                ),
                h('div', { style: S.kvKey }, t('account.available')),
                h('div', { style: S.kvVal }, accountBusy ? t('account.unknown') : quotaValue(account && account.quota, 'available')),
                account && account.quota && account.quota.free != null
                  ? h('div', { style: S.kvKey }, t('account.free')) : null,
                account && account.quota && account.quota.free != null
                  ? h('div', { style: S.kvVal }, quotaValue(account.quota, 'free')) : null,
                tokenInfo && tokenInfo.expiresAt
                  ? h('div', { style: S.kvKey }, t('credential.expiresAt')) : null,
                tokenInfo && tokenInfo.expiresAt
                  ? h('div', { style: S.kvVal },
                      fmtWhen(tokenInfo.expiresAt) +
                        (tokenInfo.daysLeft != null ? '（' + t('credential.daysLeft', { days: tokenInfo.daysLeft }) + '）' : ''))
                  : null,
              )
            : data && !busy
              ? h('div', { style: S.hint }, t('account.unauthorizedHint'))
              : null,
          auth.error || (currentAccount && currentAccount.error) || (account && account.accountError)
            ? h('div', { role: 'alert', style: S.msgErr },
                t('account.fetchError') + '：' + (auth.error || currentAccount?.error || account?.accountError))
            : null,
          account && account.quotaError
            ? h('div', { role: 'alert', style: S.msgErr }, t('account.quotaError') + '：' + account.quotaError)
            : null,
          h(
            'div',
            { style: S.actions },
            h(
              Button,
              {
                onClick: refreshAccount,
                disabled: Boolean(busy) || accountBusy,
                title: t('account.refresh'),
              },
              accountBusy ? t('account.unknown') : t('account.refresh'),
            ),
          ),
        ),

        // —— 自动备份
        h(
          Card,
          null,
          h(CardTitle, null, t('schedule.title')),

          h(
            Field,
            { label: t('schedule.enabled') },
            h(Switch, {
              checked: form.enabled,
              disabled: busy === 'save',
              onChange: function (v) {
                patch({ enabled: v })
              },
            }),
          ),

          h(
            Field,
            { label: t('schedule.mode') },
            h(
              'label',
              { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
              h('input', {
                type: 'radio',
                name: 'dbb-mode',
                checked: form.mode === 'every',
                onChange: function () {
                  patch({ mode: 'every' })
                },
                style: { accentColor: C.brand },
              }),
              t('schedule.modeEvery'),
            ),
            h(
              'label',
              { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
              h('input', {
                type: 'radio',
                name: 'dbb-mode',
                checked: form.mode === 'daily',
                onChange: function () {
                  patch({ mode: 'daily' })
                },
                style: { accentColor: C.brand },
              }),
              t('schedule.modeDaily'),
            ),
          ),

          form.mode === 'every'
            ? h(
                Field,
                { label: t('schedule.everyHours') },
                h('input', {
                  type: 'number',
                  min: 1,
                  max: 168,
                  step: 1,
                  value: form.everyHours,
                  style: S.input,
                  onChange: function (e) {
                    patch({ everyHours: e.target.value })
                  },
                }),
              )
            : h(
                Field,
                { label: t('schedule.dailyAt') },
                h('input', {
                  type: 'time',
                  value: form.dailyAt,
                  style: S.inputWide,
                  onChange: function (e) {
                    patch({ dailyAt: e.target.value })
                  },
                }),
              ),

          h(
            Field,
            { label: t('schedule.targets') },
            h(
              'label',
              { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: form.targets.indexOf('dsh') >= 0,
                onChange: function () {
                  targetToggle('dsh')
                },
                style: { accentColor: C.brand },
              }),
              t('schedule.targetDsh'),
            ),
            h(
              'label',
              { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: form.targets.indexOf('space') >= 0,
                onChange: function () {
                  targetToggle('space')
                },
                style: { accentColor: C.brand },
              }),
              t('schedule.targetSpace'),
            ),
          ),

          h(
            Field,
            { label: t('schedule.profile') },
            h(
              'select',
              {
                value: form.profile,
                style: S.select,
                onChange: function (e) {
                  patch({ profile: e.target.value })
                },
              },
              h('option', { value: 'full' }, t('schedule.profileFull')),
              h('option', { value: 'light' }, t('schedule.profileLight')),
            ),
          ),

          activeProvider === 'baidu'
            ? h(
                  Field,
                  { label: t('schedule.concurrency') },
                  h('input', {
                    'aria-label': t('schedule.concurrency'),
                    type: 'number',
                    min: 1,
                    max: 16,
                    step: 1,
                    value: form.concurrency,
                    style: S.input,
                    onChange: function (e) {
                      patch({ concurrency: e.target.value })
                    },
                  }),
                )
            : null,

          activeProvider === 'baidu'
            ? h(
                Field,
                { label: t('schedule.maxFileSize') },
                h('input', {
                  'aria-label': t('schedule.maxFileSize'),
                  type: 'number',
                  min: 1,
                  step: 100,
                  value: form.maxFileSizeMb,
                  style: S.inputWide,
                  onChange: function (e) {
                    patch({ maxFileSizeMb: e.target.value })
                  },
                }),
              )
            : null,

          data && data.describe ? h('div', { style: S.hint }, t('schedule.desc', { desc: data.describe })) : null,
          data && data.verdict
            ? h('div', { style: S.hint }, t('schedule.verdict', { reason: data.verdict.reason }))
            : null,
          h('div', { style: S.hint }, t('schedule.hint')),
        ),

        // —— 最近一次运行
        h(
          Card,
          null,
          h(CardTitle, null, t('state.title')),
          state.lastSuccessAt
            ? h(
                'div',
                { style: S.kv },
                h('div', { style: S.kvKey }, t('state.lastSuccess')),
                h('div', { style: S.kvVal }, fmtWhen(state.lastSuccessAt)),
                h('div', { style: S.kvKey }, t('state.duration')),
                h('div', { style: S.kvVal }, fmtDuration(state.lastDurationMs, t)),
                h('div', { style: S.kvKey }, t('state.uploaded')),
                h('div', { style: S.kvVal }, String(state.lastUploaded || 0) + ' ' + t('unit.files')),
                h('div', { style: S.kvKey }, t('state.failed')),
                h('div', { style: S.kvVal }, String(state.lastFailed || 0)),
                h('div', { style: S.kvKey }, t('state.lastError')),
                h('div', { style: S.kvVal }, state.lastError ? state.lastError : t('state.noError')),
              )
            : h('div', { style: S.hint }, t('state.never')),
          // 这个区块的数据只在页面挂载时取一次，后台跑的备份（定时器或别的窗口）
          // 结束后页面不会自己知道，所以要给一个手动刷新入口。
          h(
            'div',
            { style: S.actions },
            h(Button, { onClick: function () { refresh() }, title: t('account.refresh') }, t('account.refresh')),
          ),
        ),

        // —— 正在跑
        job && job.running
          ? h(
              Card,
              null,
              h(
                CardTitle,
                null,
                t('run.title', { hint: job.kind === 'plan' ? t('run.plan') : t('run.backup') }),
              ),
              h(
                'div',
                { style: S.kv },
                h('div', { style: S.kvKey }, t('run.phase')),
                h('div', { style: S.kvVal }, job.phase || '—'),
                h('div', { style: S.kvKey }, t('run.elapsed')),
                h('div', { style: S.kvVal }, fmtDuration(Date.now() - (job.startedAt || Date.now()), t)),
                job.total > 0
                  ? h('div', { style: S.kvKey }, t('state.uploaded'))
                  : null,
                job.total > 0
                  ? h('div', { style: S.kvVal }, String(job.done || 0) + ' / ' + String(job.total))
                  : null,
                job.failed > 0 ? h('div', { style: S.kvKey }, t('state.failed')) : null,
                job.failed > 0 ? h('div', { style: S.kvVal }, String(job.failed)) : null,
                job.vanished > 0 ? h('div', { style: S.kvKey }, t('state.vanished')) : null,
                job.vanished > 0 ? h('div', { style: S.kvVal }, String(job.vanished)) : null,
              ),
              job.total > 0
                ? h(
                    'div',
                    { style: S.bar },
                    h('div', {
                      style: Object.assign({}, S.barFill, {
                        width: Math.max(2, Math.min(100, Math.round(((job.done || 0) / job.total) * 100))) + '%',
                      }),
                    }),
                  )
                : null,
              h('div', { style: S.actions }, h(Button, { danger: true, onClick: cancel }, t('action.cancel'))),
            )
          : job && !job.running && job.finishedAt
            ? h(
                'div',
                { style: job.error ? S.msgErr : S.msgOk },
                job.error
                  ? job.error
                  : job.kind === 'plan'
                    ? t('run.resultPlan', {
                        files: String((job.result && job.result.toUploadFiles) || 0),
                        bytes: fmtBytes((job.result && job.result.toUploadBytes) || 0),
                      })
                    : t('run.result', {
                        uploaded: String((job.result && job.result.uploaded) || 0),
                        failed: String((job.result && (job.result.failed || []).length) || 0),
                      }),
              )
            : null,

        // —— 操作
        h(
          'div',
          { style: S.actions },
          h(
            Button,
            { primary: true, onClick: save, disabled: !cfg || Boolean(busy) || Boolean(loadError) },
            busy === 'save' ? t('action.saving') : t('action.save'),
          ),
          h(
            Button,
            { onClick: function () { start('backup') }, disabled: runBlocked },
            t('action.backup'),
          ),
          h(
            Button,
            { onClick: function () { start('plan') }, disabled: runBlocked },
            t('action.plan'),
          ),
        ),

        workspaceDirty ? h('div', { style: S.hint, role: 'status' }, t('workspace.saveFirst')) : null,
        message && !(workspaceDirty && message.kind === 'err')
          ? h('div', { style: message.kind === 'err' ? S.msgErr : S.msgOk }, message.text) : null,

        data && data.paths && data.paths.configFile
          ? h('div', { style: S.hint }, t('footer.paths', { config: data.paths.configFile }))
          : null,
      )
    }

    // ---------------------------------------------------------------- 挂载

    var inject = ['slots', 'locale']

    function apply(ctx) {
      ctx.effect(
        function () {
          return ctx.locale.register(NS, { zh: zh, en: en })
        },
        NS + ': dictionaries',
      )

      var t = ctx.locale.bind(NS)

      ctx.effect(
        function () {
          var dispose = ctx.slots.inject('settings.section', function () {
            return ctx.slots.register(
              {
                name: 'settings.section',
                id: 'baidu-backup',
                order: 70,
                label: function () {
                  return t('section.label')
                },
                locale: NS,
                inject: function () {
                  return { api: api }
                },
              },
              BackupSection,
            )
          })
          return function () {
            if (typeof dispose === 'function') dispose()
          }
        },
        NS + ': settings section',
      )
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})