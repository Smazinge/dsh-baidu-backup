/**
 * 百度网盘备份 · Web 客户端半身（本地控制台样式）。
 *
 * 设置 → 百度备份。按「编号分区 + 卡片」的本地控制台布局呈现：
 * 应用凭证、授权网盘、备份目标、备份模式、备份进度。
 *
 * 所有数据经宿主路由 `/dsh-baidu-backup/rpc/<method>` 读写；
 * 客户端不碰文件系统，也不持有密钥明文。
 */
window.__ModuleLoader__.load({
  id: 'dsh-baidu-backup',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const RPC_BASE = '/dsh-baidu-backup/rpc/'
    async function rpc(method, params) {
      const res = await fetch(RPC_BASE + method, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params || {}),
      })
      const body = await res.json().catch(() => undefined)
      if (!body) throw new Error(`宿主返回 ${res.status}`)
      if (body.ok !== true) throw new Error(body.error || '未知错误')
      return body.value
    }

    function isEN() {
      const lang = (typeof document !== 'undefined' && document.documentElement.lang) || 'zh'
      return String(lang).toLowerCase().startsWith('en')
    }
    function L(zh, en) {
      return isEN() ? en : zh
    }

    function fmtBytes(n) {
      if (!Number.isFinite(n) || n <= 0) return '0 B'
      const u = ['B', 'KB', 'MB', 'GB', 'TB']
      let i = 0
      let v = n
      while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1 }
      return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${u[i]}`
    }
    function fmtEta(s) {
      if (!Number.isFinite(s) || s <= 0) return '—'
      const m = Math.floor(s / 60)
      const rem = Math.round(s % 60)
      if (m < 60) return `${m} 分 ${rem} 秒`
      return `${Math.floor(m / 60)} 时 ${m % 60} 分`
    }
    function fmtTime(ms) {
      if (!ms) return '—'
      const d = new Date(ms)
      const p = (n) => String(n).padStart(2, '0')
      return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    }

    // ------------------------------------------------------------ 样式

    const C = {
      page: { display: 'flex', flexDirection: 'column', gap: 0 },
      header: {
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        gap: 12, padding: '2px 2px 14px', flexWrap: 'wrap',
      },
      brand: { display: 'flex', alignItems: 'baseline', gap: 8 },
      brandTitle: { fontSize: 16, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      brandSub: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' },
      chips: { display: 'flex', gap: 8, flexWrap: 'wrap' },
      chip: {
        display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12,
        padding: '4px 10px', borderRadius: 999,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-secondary)',
      },
      dot: { width: 6, height: 6, borderRadius: 3, background: 'var(--dsw-alias-state-success-primary)' },
      dotOff: { width: 6, height: 6, borderRadius: 3, background: 'var(--dsw-alias-label-tertiary)' },
      card: {
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 12,
        background: 'var(--dsw-alias-bg-layer-1)',
        padding: '16px 18px',
        marginBottom: 14,
        display: 'flex', flexDirection: 'column', gap: 12,
      },
      cardHead: { display: 'flex', alignItems: 'center', gap: 10 },
      num: {
        width: 22, height: 22, borderRadius: 11, flex: 'none',
        border: '1px solid var(--dsw-alias-border-l3)',
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        fontSize: 12, color: 'var(--dsw-alias-label-secondary)',
      },
      cardTitle: { fontSize: 14, fontWeight: 600, color: 'var(--dsw-alias-label-primary)', flex: 1 },
      cardHeadAction: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' },
      desc: { fontSize: 12, lineHeight: 1.7, color: 'var(--dsw-alias-label-tertiary)', margin: 0 },
      row: { display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' },
      field: { display: 'flex', flexDirection: 'column', gap: 6, flex: '1 1 180px', minWidth: 140 },
      label: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      input: {
        width: '100%', boxSizing: 'border-box', fontSize: 13, padding: '8px 10px',
        borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)',
        outline: 'none',
      },
      inputReadOnly: {
        width: '100%', boxSizing: 'border-box', fontSize: 13, padding: '8px 10px',
        borderRadius: 8, border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-secondary)',
        outline: 'none',
      },
      btn: {
        fontSize: 13, padding: '8px 14px', borderRadius: 8, cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
      },
      btnPrimary: {
        fontSize: 13, padding: '8px 16px', borderRadius: 8, cursor: 'pointer',
        border: '1px solid var(--dsw-alias-state-business-primary)',
        background: 'var(--dsw-alias-state-business-primary)',
        color: '#fff', fontWeight: 500,
      },
      btnDanger: {
        fontSize: 12, padding: '6px 10px', borderRadius: 8, cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-color-danger)',
        background: 'transparent', color: 'var(--dsw-alias-label-error)',
      },
      btnLink: {
        fontSize: 12, padding: '8px 4px', borderRadius: 6, cursor: 'pointer',
        border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-tertiary)',
      },
      msg: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' },
      ok: { fontSize: 12, color: 'var(--dsw-alias-state-success-primary)' },
      err: { fontSize: 12, color: 'var(--dsw-alias-label-error)' },
      targetRow: {
        display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr) auto',
        gap: 12, alignItems: 'end',
      },
      wsPanel: {
        display: 'flex', flexDirection: 'column', gap: 8,
        border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 10,
        padding: 12, marginTop: 8, background: 'var(--dsw-alias-bg-layer-2)',
      },
      wsRow: {
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
        padding: '8px 10px', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 8,
      },
      wsName: { fontSize: 12, color: 'var(--dsw-alias-label-primary)', fontWeight: 600 },
      wsPath: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)', wordBreak: 'break-all', marginTop: 2 },
      optionRow: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 },
      option: (active) => ({
        textAlign: 'left', padding: '12px 14px', borderRadius: 10, cursor: 'pointer',
        border: `1px solid ${active ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-border-l2)'}`,
        background: active ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
        color: 'var(--dsw-alias-label-primary)',
      }),
      optionTitle: { fontSize: 13, fontWeight: 600, marginBottom: 4 },
      optionDesc: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)', lineHeight: 1.6 },
      stats: { display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0,1fr))', gap: 10 },
      stat: {
        border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 10,
        padding: '10px 12px', background: 'var(--dsw-alias-bg-layer-2)',
        display: 'flex', flexDirection: 'column', gap: 4,
      },
      statLabel: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' },
      statValue: { fontSize: 14, color: 'var(--dsw-alias-label-primary)', fontWeight: 600, wordBreak: 'break-all' },
      bar: { height: 8, borderRadius: 4, background: 'var(--dsw-alias-fill-tertiary)', overflow: 'hidden' },
      barFill: { height: '100%', background: 'var(--dsw-alias-state-business-primary)', transition: 'width .25s' },
      inputRow: { display: 'flex', gap: 8, alignItems: 'center' },
      overlay: {
        position: 'fixed', inset: 0, zIndex: 1000,
        background: 'rgba(0,0,0,0.45)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24,
      },
      modal: {
        width: 'min(560px, 100%)', maxHeight: '70vh', display: 'flex', flexDirection: 'column',
        background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 12, padding: 16, gap: 12,
      },
      modalHead: { display: 'flex', alignItems: 'center', gap: 8 },
      crumb: { flex: 1, fontSize: 12, color: 'var(--dsw-alias-label-secondary)', wordBreak: 'break-all' },
      dirList: {
        overflow: 'auto', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 8,
        minHeight: 160, maxHeight: '46vh', background: 'var(--dsw-alias-bg-layer-2)',
      },
      dirItem: {
        display: 'block', width: '100%', textAlign: 'left', cursor: 'pointer',
        padding: '8px 12px', fontSize: 13, border: 'none', background: 'transparent',
        color: 'var(--dsw-alias-label-primary)', borderBottom: '1px solid var(--dsw-alias-border-l1)',
      },
    }

    function Btn({ variant, children, ...rest }) {
      const style = variant === 'primary' ? C.btnPrimary : variant === 'danger' ? C.btnDanger : variant === 'link' ? C.btnLink : C.btn
      return h('button', { type: 'button', style, ...rest }, children)
    }
    function Section({ n, title, action, children }) {
      return h('section', { style: C.card },
        h('div', { style: C.cardHead },
          h('span', { style: C.num }, String(n)),
          h('span', { style: C.cardTitle }, title),
          action ? h('span', { style: C.cardHeadAction }, action) : null,
        ),
        children,
      )
    }

    // ------------------------------------------------------------ 面板

    function Panel() {
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState(null)
      const [settings, setSettings] = React.useState(null)
      const [status, setStatus] = React.useState(null)
      const [job, setJob] = React.useState(null)
      // startingSince：点了「开始备份」之后、快照还没反映出来的那段时间
      const [startingSince, setStartingSince] = React.useState(0)
      const [jobMsg, setJobMsg] = React.useState(null)
      const [busy, setBusy] = React.useState('')
      const [notice, setNotice] = React.useState(null)
      const [appKey, setAppKey] = React.useState('')
      const [appSecret, setAppSecret] = React.useState('')
      const [targets, setTargets] = React.useState([])
      const [mode, setMode] = React.useState('light')
      const [sched, setSched] = React.useState({ enabled: false, intervalHours: 72, nextAt: 0 })
      const [picker, setPicker] = React.useState(null)
      const [auth, setAuth] = React.useState(null)
      const [planResult, setPlanResult] = React.useState(null)
      const [planPhase, setPlanPhase] = React.useState('')
      const [showGuide, setShowGuide] = React.useState(false)
      const [workspaces, setWorkspaces] = React.useState([])
      const [workspaceAvailable, setWorkspaceAvailable] = React.useState(true)
      const [showWorkspacePicker, setShowWorkspacePicker] = React.useState(false)
      const [workspaceMsg, setWorkspaceMsg] = React.useState(null)

      // 在用户手势里同步开占位窗口，规避弹窗拦截；再导航到目标网址。
      function openWeb(placeholder, url) {
        try {
          if (placeholder && !placeholder.closed) {
            placeholder.opener = null
            placeholder.location.href = url
          } else {
            const w = window.open(url, '_blank')
            if (w) w.opener = null
          }
        } catch (e) {
          setNotice({ kind: 'err', text: L('打开失败，请手动复制网址：', 'Open failed; copy the URL manually: ') + url })
        }
      }
      const DEV_CONSOLE = 'https://pan.baidu.com/union/console/applist'
      const AUTH_PAGE = 'https://pan.baidu.com/union/doc/'

      const refresh = React.useCallback(async ({ fresh = false } = {}) => {
        try {
          const [cfg, st, jb] = await Promise.all([
            rpc('settings.read'),
            rpc('backup.status', { fresh }).catch(() => ({ authorized: false })),
            rpc('backup.job').catch(() => null),
          ])
          setSettings(cfg)
          setStatus(st)
          setJob(jb)
          setAppKey(cfg.config.appKey || '')
          setTargets(cfg.config.targets || [])
          setMode(cfg.config.backupMode === 'full' ? 'full' : 'light')
          setSched(cfg.config.schedule || { enabled: false, intervalHours: 72, nextAt: 0 })
          setLoading(false)
          setError(null)
        } catch (err) {
          setLoading(false)
          setError(String(err.message || err))
        }
      }, [])

      const loadWorkspaces = React.useCallback(async () => {
        try {
          const v = await rpc('workspaces.list')
          setWorkspaces(v?.workspaces || [])
          setWorkspaceAvailable(v?.available !== false)
        } catch (e) {
          setWorkspaces([])
          setWorkspaceAvailable(false)
          setWorkspaceMsg({ kind: 'err', text: L('读取工作区失败：', 'Failed to load workspaces: ') + String(e.message || e) })
        }
      }, [])

      const addWorkspace = React.useCallback(async (ws) => {
        setWorkspaceMsg({ kind: 'run', text: L('正在添加工作区…', 'Adding workspace…') })
        try {
          const v = await rpc('settings.addWorkspace', { workspaceId: ws.workspaceId })
          setTargets(v.config.targets || [])
          const added = (v.config.targets || []).find((t) => t.workspaceId === ws.workspaceId)
          setWorkspaceMsg({ kind: 'ok', text: L('已添加：', 'Added: ') + (ws.title || ws.workspaceId) + (added?.remote ? ' → ' + added.remote : '') })
          await loadWorkspaces()
        } catch (e) {
          setWorkspaceMsg({ kind: 'err', text: L('添加失败：', 'Failed: ') + String(e.message || e) })
        }
      }, [loadWorkspaces])

      React.useEffect(() => { void refresh() }, [refresh])

      React.useEffect(() => {
        // 刚点了「开始备份」时快照可能还没更新，这里继续轮询，
        // 否则第一次点击看起来像没反应，用户会再点一次。
        if (!job?.running && !startingSince) return undefined
        const timer = setInterval(async () => {
          try {
            const jb = await rpc('backup.job')
            setJob(jb)
            if (jb?.running) {
              setStartingSince(0)
            } else if (startingSince) {
              if (Date.now() - startingSince > 20_000) {
                setStartingSince(0)
                setJobMsg({ kind: 'err', text: L('备份没有启动，请看下面的错误提示', 'Backup did not start; see the error below') })
              }
            } else {
              void refresh()
            }
          } catch { /* 轮询失败下次再试 */ }
        }, 1000)
        return () => clearInterval(timer)
      }, [job?.running, startingSince, refresh])

      React.useEffect(() => {
        if (!auth?.deviceCode || auth.done) return undefined
        let cancelled = false
        const timer = setInterval(async () => {
          try {
            const r = await rpc('auth.poll', { deviceCode: auth.deviceCode })
            if (cancelled) return
            if (!r.pending) {
              setAuth({ ...auth, done: true })
              setNotice({ kind: 'ok', text: L('授权成功', 'Authorized') })
              void refresh({ fresh: true })
            }
          } catch (err) {
            if (cancelled) return
            const m = String(err.message || err)
            setAuth({ ...auth, done: true, error: m.includes('过期') ? L('设备码已过期，请重新开始授权', 'Device code expired; start again') : m })
          }
        }, Math.max(3, auth.interval || 5) * 1000)
        return () => { cancelled = true; clearInterval(timer) }
      }, [auth, refresh])

      const navPicker = async (targetPath) => {
        setPicker((cur) => ({ ...(cur || {}), loading: true, error: null }))
        try {
          const r = await rpc('fs.listDirs', { path: targetPath || '' })
          setPicker((cur) => ({ ...(cur || {}), loading: false, path: r.path, parent: r.parent, dirs: r.dirs || [] }))
        } catch (err) {
          setPicker((cur) => ({ ...(cur || {}), loading: false, error: String(err.message || err) }))
        }
      }
      const openPicker = (index) => {
        const start = targets[index]?.local || ''
        setPicker({ index, path: '', parent: null, dirs: [], loading: true, error: null })
        void navPicker(start)
      }
      const dirNameOf = (p) => {
        const parts = String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean)
        return parts.length ? parts[parts.length - 1] : ''
      }
      /** 本地目录变了：网盘目录为空或仍是按旧文件夹名自动生成的就跟着改，用户自定义的不动。 */
      const syncRemote = (target, local) => {
        const name = dirNameOf(local)
        const auto = name ? `/DSH备份/${name}` : ''
        const remote = target.remote || ''
        const wasAuto = !remote || remote === '/DSH备份/' || remote === `/DSH备份/${dirNameOf(target.local)}`
        return { ...target, local, remote: wasAuto ? auto : remote }
      }
      const chooseDir = () => {
        if (!picker) return
        const next = [...targets]
        if (picker.path) next[picker.index] = syncRemote(next[picker.index], picker.path)
        setTargets(next)
        setPicker(null)
      }

      const run = async (name, fn) => {
        setBusy(name)
        setNotice(null)
        try { await fn() } catch (err) { setNotice({ kind: 'err', text: String(err.message || err) }) } finally { setBusy('') }
      }

      if (loading) return h('div', { style: C.msg }, L('读取中…', 'Loading…'))
      if (error) return h('div', { style: C.err }, `${L('错误', 'Error')}：${error}`)

      const cfg = settings?.config || {}
      const token = settings?.token || {}
      const authorized = status?.authorized === true
      const running = job?.running === true
      const pct = job && job.planBytes > 0 ? Math.min(100, (job.uploadedBytes / job.planBytes) * 100) : 0

      return h('div', { style: C.page },
        // ---------- 顶部
        h('div', { style: C.header },
          h('div', { style: C.brand },
            h('span', { style: C.brandTitle }, L('百度网盘备份', 'Baidu Netdisk Backup')),
            h('span', { style: C.brandSub }, L('本地控制台', 'Local console')),
          ),
          h('div', { style: C.chips },
            h('span', { style: C.chip },
              h('span', { style: authorized ? C.dot : C.dotOff }),
              authorized ? L(`已授权 · ${status.name || ''}`, `Authorized · ${status.name || ''}`) : L('未授权', 'Not authorized'),
            ),
            h('span', { style: C.chip },
              L('容量', 'Quota') + ' ' + (authorized && status.total ? `${fmtBytes(status.used)} / ${fmtBytes(status.total)}` : '—'),
            ),
            h('span', { style: C.chip },
              L('授权剩余', 'Valid') + ' ' + (token.present && token.daysLeft !== null ? `${token.daysLeft} ${L('天', 'days')}` : '—'),
            ),
          ),
        ),

        notice ? h('div', { style: notice.kind === 'err' ? C.err : C.ok }, notice.text) : null,

        // ---------- 1 应用凭证
        h(Section, {
          n: 1, title: L('应用凭证', 'App credentials'),
          action: h('span', { style: { display: 'flex', gap: 8 } },
            h(Btn, {
              variant: 'link',
              onClick: () => setShowGuide(true),
            }, L('📖 配置教程', '📖 Guide')),
            h(Btn, {
              variant: 'link',
              onClick: () => openWeb(null, DEV_CONSOLE),
            }, L('打开开放平台 ↗', 'Open dev console ↗')),
          ),
        },
          h('p', { style: C.desc },
            L('填写百度网盘开放平台应用（个人开发者申请 1 个即可）的 AppKey / SecretKey。凭据只保存在本机，不上传任何服务器。',
              'Enter the AppKey / SecretKey of your Baidu Netdisk open-platform app. Credentials stay on this machine.'),
          ),
          h('div', { style: C.row },
            h('label', { style: C.field },
              h('span', { style: C.label }, 'AppKey'),
              h('input', { style: C.input, value: appKey, placeholder: 'AppKey', onChange: (e) => setAppKey(e.target.value) }),
            ),
            h('label', { style: C.field },
              h('span', { style: C.label }, 'SecretKey'),
              h('input', {
                style: C.input, type: 'password', value: appSecret,
                placeholder: cfg.appSecretSet ? L('已保存（留空则不修改）', 'Saved (leave blank to keep)') : 'SecretKey',
                onChange: (e) => setAppSecret(e.target.value),
              }),
            ),
          ),
          h('div', { style: C.row },
            h(Btn, {
              variant: 'primary', disabled: busy === 'creds',
              onClick: () => run('creds', async () => {
                await rpc('settings.setApp', { appKey, appSecret })
                setAppSecret('')
                setNotice({ kind: 'ok', text: L('凭证已保存', 'Credentials saved') })
                await refresh()
              }),
            }, busy === 'creds' ? L('保存中…', 'Saving…') : L('保存凭证', 'Save credentials')),
            h('span', { style: C.msg },
              cfg.credsSource === 'env' ? L('当前来自环境变量', 'From environment variables')
                : cfg.credsSource === 'config' ? L('当前来自配置文件', 'From config file')
                  : L('尚未配置', 'Not configured')),
          ),
        ),

        // ---------- 2 授权网盘
        h(Section, {
          n: 2, title: L('授权网盘', 'Netdisk authorization'),
          action: h(Btn, {
            variant: 'link',
            onClick: () => openWeb(null, AUTH_PAGE),
          }, L('打开授权说明 ↗', 'Open auth guide ↗')),
        },
          h('p', { style: C.desc },
            L('授权确认在百度官方页面完成，本插件不收集百度账号与密码。', 'Authorization happens on Baidu\'s official page; this plugin never collects your password.'),
          ),
          authorized
            ? h('div', { style: { ...C.stat, gap: 4 } },
              h('span', { style: C.statLabel }, L('已授权账号', 'Authorized account')),
              h('span', { style: C.statValue }, status.name || '—'),
            )
            : null,
          auth && !auth.done
            ? h('div', { style: C.stat },
              h('span', { style: C.statLabel }, L('验证码', 'Code')),
              h('span', { style: { ...C.statValue, fontSize: 20, letterSpacing: 2 } }, auth.userCode || '—'),
              h('div', { style: C.row },
                auth.verificationUrl
                  ? h('a', { href: auth.verificationUrl, target: '_blank', rel: 'noreferrer', style: { ...C.btn, textDecoration: 'none' } }, L('打开验证网址', 'Open verification URL'))
                  : null,
                h('span', { style: C.msg }, L('等待你在浏览器里确认…', 'Waiting for confirmation…')),
              ),
            )
            : null,
          auth?.error ? h('div', { style: C.err }, auth.error) : null,
          h('div', { style: C.row },
            authorized
              ? h(Btn, {
                variant: 'danger',
                onClick: () => run('revoke', async () => {
                  await rpc('auth.clear')
                  setAuth(null)
                  await refresh()
                }),
              }, L('解除授权', 'Revoke'))
              : h(Btn, {
                variant: 'primary', disabled: busy === 'auth' || cfg.credsSource === 'none',
                onClick: () => run('auth', async () => { setAuth({ ...(await rpc('auth.start')), done: false }) }),
              }, L('开始授权', 'Start')),
          ),
        ),

        // ---------- 3 备份目标
        h(Section, { n: 3, title: L('备份目标', 'Backup targets') },
          h('p', { style: C.desc },
            L('DSH 用户数据由插件自动识别，只读且全量备份到 /DSH备份/.dsh。工作区由你自行添加，可加多条，分别填写本地目录与网盘目录。',
              'The .dsh target is auto-detected, read-only, and backed up in full to /DSH备份/.dsh. Add any number of workspaces with their own local and remote folders.'),
          ),
          ...targets.map((tg, i) => {
            const isDsh = tg.kind === 'dsh' || tg.key === 'dsh'
            return h('div', { key: tg.key || i, style: C.targetRow },
              h('label', { style: C.field },
                h('span', { style: C.label }, isDsh ? L('本地目录 · DSH 用户数据', 'Local folder · DSH user data') : L('本地目录', 'Local folder')),
                isDsh
                  ? h('input', { style: C.inputReadOnly, readOnly: true, value: tg.local || '' })
                  : h('div', { style: C.inputRow },
                    h('input', {
                      style: C.input,
                      value: tg.local || '',
                      placeholder: L('选择或填写本地目录', 'Pick or type a local folder'),
                      onChange: (e) => {
                        const next = [...targets]
                        next[i] = syncRemote(tg, e.target.value)
                        setTargets(next)
                      },
                    }),
                    h(Btn, { onClick: () => openPicker(i) }, L('浏览…', 'Browse…')),
                  ),
              ),
              h('label', { style: C.field },
                h('span', { style: C.label }, L('网盘目录', 'Remote folder')),
                h('input', {
                  style: isDsh ? C.inputReadOnly : C.input,
                  readOnly: isDsh,
                  value: isDsh ? '/DSH备份/.dsh' : (tg.remote || ''),
                  placeholder: isDsh ? '' : '/DSH备份/名称',
                  onChange: isDsh ? undefined : (e) => {
                    const next = [...targets]
                    next[i] = { ...tg, remote: e.target.value }
                    setTargets(next)
                  },
                }),
              ),
              isDsh
                ? h('span', { style: C.msg }, L('自动识别 · 只读 · 全量', 'Auto · read-only · full'))
                : h(Btn, {
                  variant: 'link',
                  onClick: () => setTargets(targets.filter((_, j) => j !== i)),
                }, L('删除', 'Delete')),
            )
          }),
          h('div', { style: C.row },
            h(Btn, {
              onClick: () => setTargets([...targets, { kind: 'workspace', key: `workspace-${Date.now()}`, label: '', local: '', remote: '/DSH备份/' }]),
            }, L('+ 添加目标', '+ Add target')),
            h(Btn, {
              onClick: async () => {
                const next = !showWorkspacePicker
                setShowWorkspacePicker(next)
                if (next) { setWorkspaceMsg(null); await loadWorkspaces() }
              },
            }, showWorkspacePicker
              ? L('收起工作区列表', 'Hide workspaces')
              : L('勾选 DSH 工作区', 'Select DSH workspaces')),
            h(Btn, {
              variant: 'primary', disabled: busy === 'targets',
              onClick: () => run('targets', async () => {
                await rpc('settings.setTargets', { targets: targets.filter((t) => t.kind !== 'dsh' && t.key !== 'dsh') })
                setNotice({ kind: 'ok', text: L('备份目标已保存', 'Targets saved') })
                await refresh()
              }),
            }, busy === 'targets' ? L('保存中…', 'Saving…') : L('保存目标', 'Save targets')),
          ),
          showWorkspacePicker ? h('div', { style: C.wsPanel },
            h('p', { style: C.desc },
              L('工作区按稳定 ID 关联，路径随 DSH 注册表变化；移除关联不会删除云端文件。',
                'Workspaces link by stable ID; paths follow the DSH registry. Removing a link deletes no cloud files.')),
            h('div', { style: C.row },
              h(Btn, { onClick: () => void loadWorkspaces() }, L('刷新列表', 'Refresh list'))),
            workspaceMsg ? h('div', { style: workspaceMsg.kind === 'err' ? C.err : C.ok }, workspaceMsg.text) : null,
            workspaces.length === 0
              ? h('p', { style: C.msg }, workspaceAvailable
                ? L('当前没有可勾选的工作区（DSH 注册表为空）。', 'No workspaces available (DSH registry is empty).')
                : L('宿主工作区服务暂不可用，请点「刷新列表」重试。', 'Workspace service unavailable; click Refresh list to retry.'))
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } }, ...workspaces.map((ws) => {
                const added = targets.some((t) => t.workspaceId === ws.workspaceId)
                return h('div', { key: ws.workspaceId, style: C.wsRow },
                  h('div', { style: { minWidth: 0 } },
                    h('div', { style: C.wsName }, ws.title || ws.workspaceId),
                    h('div', { style: C.wsPath }, ws.local),
                  ),
                  h(Btn, {
                    disabled: added,
                    onClick: () => void addWorkspace(ws),
                  }, added
                    ? L('已添加', 'Added')
                    : L('添加', 'Add')),
                )
              })),
          ) : null,
        ),

        // ---------- 4 备份模式
        h(Section, { n: 4, title: L('备份模式', 'Backup mode') },
          h('p', { style: C.desc },
            L('轻量模式会跳过 node_modules、.git、锁文件等可重建内容，省时间省流量；全量模式所有文件都传，最稳妥。DSH 用户数据始终全量。',
              'Light mode skips rebuildable content such as node_modules, .git and lock files. Full mode uploads everything. DSH user data is always full.'),
          ),
          h('div', { style: C.optionRow },
            h('button', {
              type: 'button', style: C.option(mode === 'full'),
              onClick: () => setMode('full'),
            },
              h('div', { style: C.optionTitle }, L('全量', 'Full')),
              h('div', { style: C.optionDesc }, L('所有文件都传，最稳妥', 'Upload every file')),
            ),
            h('button', {
              type: 'button', style: C.option(mode === 'light'),
              onClick: () => setMode('light'),
            },
              h('div', { style: C.optionTitle }, L('轻量', 'Light')),
              h('div', { style: C.optionDesc }, L('跳过可重建内容，快很多', 'Skip rebuildable content')),
            ),
          ),
          h('div', { style: C.row },
            h(Btn, {
              variant: 'primary', disabled: busy === 'mode',
              onClick: () => run('mode', async () => {
                await rpc('settings.setOptions', { backupMode: mode })
                setNotice({ kind: 'ok', text: L('备份模式已保存', 'Mode saved') })
                await refresh()
              }),
            }, busy === 'mode' ? L('保存中…', 'Saving…') : L('保存模式', 'Save mode')),
          ),
        ),

        // ---------- 5 备份进度
        h(Section, { n: 5, title: L('备份进度', 'Progress') },
          h('p', { style: C.desc },
            L('先「预演」看要传多少、能否跳过多少；确认后「开始备份」。已传过的不重传；可暂停、继续或停止。',
              'Run Plan first to see the workload, then Start. Already-uploaded files are not re-sent. Pause, resume, or stop at any time.'),
          ),
          h('div', { style: C.stats },
            h('div', { style: C.stat },
              h('span', { style: C.statLabel }, L('运行 / 排队', 'Running / queued')),
              h('span', { style: C.statValue }, running ? L('运行中', 'Running') : L('空闲', 'Idle')),
            ),
            h('div', { style: C.stat },
              h('span', { style: C.statLabel }, L('已传容量', 'Uploaded')),
              h('span', { style: C.statValue }, job ? `${fmtBytes(job.uploadedBytes)}${job.planBytes ? ` / ${fmtBytes(job.planBytes)}` : ''}` : '0 B'),
            ),
            h('div', { style: C.stat },
              h('span', { style: C.statLabel }, L('速度', 'Speed')),
              h('span', { style: C.statValue }, job && job.rate > 0 ? `${job.rate.toFixed(2)} MB/s` : '—'),
            ),
            h('div', { style: C.stat },
              h('span', { style: C.statLabel }, L('剩余时间', 'ETA')),
              h('span', { style: C.statValue }, running ? fmtEta(job?.etaSeconds) : '—'),
            ),
          ),
          // 只要不在运行就不显示进度条：任务结束后留着满条会被误读成还没完
          running || job?.paused
            ? h('div', { style: C.bar }, h('div', { style: { ...C.barFill, width: `${pct}%` } }))
            : null,
          job
            ? h('div', { style: C.msg },
              `${L('阶段', 'Phase')}：${job.phase || '—'}` +
              (job.doneFiles || job.totalFiles ? ` · ${job.doneFiles || 0}/${job.totalFiles || 0}` : '') +
              (job.skipped ? ` · ${L('跳过', 'skipped')} ${job.skipped}` : '') +
              (job.failed ? ` · ${L('失败', 'failed')} ${job.failed}` : '') +
              (job.finishedAt ? ` · ${L('上次', 'last')} ${fmtTime(job.finishedAt)}` : ''),
            )
            : null,
          !job
            ? h('div', { style: C.msg }, L('还没有备份记录，先点「预演」看看要传多少。', 'No backup yet. Run Plan to see the workload.'))
            : null,
          job?.timing
            ? h('div', { style: C.msg },
              L('扫描', 'Scan') + ` ${(job.timing.scanMs / 1000).toFixed(1)}s · ` +
              L('列举', 'List') + ` ${(job.timing.listMs / 1000).toFixed(1)}s`)
            : null,
          job?.error ? h('div', { style: C.err }, job.error) : null,
          job?.result?.failures?.length
            ? h('div', { style: C.msg },
              L('失败文件（最多 5 条）', 'Failed files (max 5)') + '：' +
              job.result.failures.slice(0, 5).map((f) => `\n· ${f.rel || f.target}：${f.error || ''}`).join(''),
            )
            : null,
          planPhase
            ? h('div', { style: C.msg }, `${L('预演进度', 'Plan progress')}：${planPhase}`)
            : null,
          planResult
            ? h('div', { style: C.msg },
              `${L('待传', 'To upload')} ${planResult.totalFiles} ${L('个文件', 'files')} / ${fmtBytes(planResult.totalBytes)}` +
              planResult.rows.map((r) => `\n${r.label}：${r.toUploadFiles} / ${fmtBytes(r.toUploadBytes)}（${L('跳过', 'skip')} ${r.unchanged}；${r.listCacheHit ? L('复用远端列表', 'cached listing') : `${L('列举', 'listed')} ${(r.listMs / 1000).toFixed(1)}s`}）`).join(''),
            )
            : null,
          h('div', { style: C.row },
            h(Btn, {
              disabled: busy === 'plan' || running || !authorized,
              onClick: () => run('plan', async () => {
                const started = await rpc('backup.plan.start')
                if (started?.started === false) {
                  setNotice({ kind: 'ok', text: L('预演已在进行中', 'A plan run is already in progress') })
                  return
                }
                for (;;) {
                  const st = await rpc('backup.plan.result')
                  setPlanPhase(st?.phase || '')
                  if (!st?.running) {
                    if (st?.error) throw new Error(st.error)
                    setPlanResult(st?.result || null)
                    setPlanPhase('')
                    break
                  }
                  await new Promise((r) => setTimeout(r, 1000))
                }
              }),
            }, busy === 'plan' ? L('预演中…', 'Planning…') : L('预演', 'Plan')),
            h(Btn, {
              variant: 'primary', disabled: busy === 'start' || running || !authorized,
              onClick: () => run('start', async () => {
                const res = await rpc('backup.run')
                if (res?.started === false) {
                  // 宿主明确拒绝启动：把原因摆出来，别让用户以为「点了没反应」
                  setJobMsg({ kind: 'err', text: String(res.reason || L('备份未启动', 'Backup did not start')) })
                  await refresh()
                  return
                }
                setJobMsg({ kind: 'ok', text: L('已开始备份，正在上传…', 'Backup started; uploading…') })
                setStartingSince(Date.now())
                await refresh()
              }),
            }, L('开始备份', 'Start backup')),
            running
              ? h(Btn, {
                onClick: () => run('ctl', async () => {
                  await rpc('backup.control', { action: job.paused ? 'resume' : 'pause' })
                  setJobMsg({ kind: 'ok', text: job.paused ? L('已继续', 'Resumed') : L('已暂停', 'Paused') })
                }),
              }, job.paused ? L('继续', 'Resume') : L('暂停', 'Pause'))
              : null,
            running
              ? h(Btn, { variant: 'danger', onClick: () => run('ctl', async () => {
                await rpc('backup.control', { action: 'stop' })
                setJobMsg({ kind: 'ok', text: L('正在停止…', 'Stopping…') })
              }) }, L('停止', 'Stop'))
              : null,
            h(Btn, { onClick: () => void refresh() }, L('刷新', 'Refresh')),
          ),
          jobMsg ? h('div', { style: jobMsg.kind === 'err' ? C.err : C.ok }, jobMsg.text) : null,
        ),

        picker
          ? h('div', { style: C.overlay, onClick: (e) => { if (e.target === e.currentTarget) setPicker(null) } },
            h('div', { style: C.modal },
              h('div', { style: C.modalHead },
                h('span', { style: C.cardTitle }, L('选择本地文件夹', 'Choose a local folder')),
              ),
              h('div', { style: C.crumb }, picker.path || L('（选择盘符）', '(select a drive)')),
              picker.error ? h('div', { style: C.err }, picker.error) : null,
              h('div', { style: C.dirList },
                picker.loading
                  ? h('div', { style: { ...C.dirItem, cursor: 'default' } }, L('读取中…', 'Loading…'))
                  : (picker.dirs.length === 0
                    ? h('div', { style: { ...C.dirItem, cursor: 'default' } }, L('（无子文件夹）', '(no subfolders)'))
                    : picker.dirs.map((d) => h('button', {
                      key: d.path, type: 'button', style: C.dirItem,
                      onClick: () => void navPicker(d.path),
                    }, '📁 ' + d.name))),
              ),
              h('div', { style: C.row },
                h(Btn, { onClick: () => picker.parent && void navPicker(picker.parent), disabled: !picker.parent }, L('↑ 上一级', '↑ Up')),
                h(Btn, { onClick: () => void navPicker('') }, L('盘符', 'Drives')),
                h(Btn, { variant: 'primary', onClick: chooseDir, disabled: !picker.path }, L('选择此文件夹', 'Use this folder')),
                h(Btn, { variant: 'link', onClick: () => setPicker(null) }, L('取消', 'Cancel')),
              ),
            ),
          )
          : null,

        showGuide
          ? h('div', { style: C.overlay, onClick: (e) => { if (e.target === e.currentTarget) setShowGuide(false) } },
            h('div', { style: C.modal },
              h('div', { style: C.modalHead },
                h('span', { style: C.cardTitle }, L('应用凭证配置教程', 'App credentials guide')),
              ),
              h('div', { style: { ...C.desc, lineHeight: 1.9 } },
                h('div', null, L('1. 点右上角「打开开放平台」，用百度账号登录。', '1. Click "Open dev console" above and sign in with your Baidu account.')),
                h('div', null, L('2. 进入「我的应用 → 创建应用」，类型选「开放平台应用」。', '2. Go to "My apps → Create app" and choose an open-platform app.')),
                h('div', null, L('3. 个人开发者申请 1 个即可，审核通过后拿到 AppKey / SecretKey。', '3. One app is enough for personal use; after approval you get AppKey / SecretKey.')),
                h('div', null, L('4. 把 AppKey / SecretKey 填到下面两个输入框，点「保存凭证」。', '4. Paste AppKey / SecretKey below and click "Save credentials".')),
                h('div', null, L('5. 回到「授权网盘」点「开始授权」，在百度页面确认即可。', '5. Back in "Netdisk authorization", click "Start" and confirm on Baidu.')),
                h('div', { style: { marginTop: 8, color: 'var(--dsw-alias-label-tertiary)' } },
                  L('凭据只保存在本机，不上传任何服务器。', 'Credentials stay on this machine and are never uploaded.'),
                ),
              ),
              h('div', { style: C.row },
                h(Btn, {
                  variant: 'link',
                  onClick: () => openWeb(null, DEV_CONSOLE),
                }, L('打开开放平台 ↗', 'Open dev console ↗')),
                h(Btn, { variant: 'primary', onClick: () => setShowGuide(false) }, L('知道了', 'Got it')),
              ),
            ),
          )
          : null,

        // ---------- 6 定时备份
        h(Section, { n: 6, title: L('定时备份', 'Scheduled backup') },
          h('p', { style: C.desc },
            L('开启后插件在后台按间隔自动备份，关掉网页也不影响；间隔从保存时刻起算。',
              'When enabled, the plugin backs up in the background at the chosen interval; closing the page does not stop it.'),
          ),
          h('div', { style: C.row },
            h('label', { style: C.field },
              h('span', { style: C.label }, L('启用', 'Enabled')),
              h('select', {
                style: C.input,
                value: sched.enabled ? 'on' : 'off',
                onChange: (e) => setSched({ ...sched, enabled: e.target.value === 'on' }),
              },
                h('option', { value: 'off' }, L('关闭', 'Off')),
                h('option', { value: 'on' }, L('开启', 'On')),
              ),
            ),
            h('label', { style: C.field },
              h('span', { style: C.label }, L('间隔（小时）', 'Interval (hours)')),
              h('input', {
                style: C.input, type: 'number', min: 1,
                value: sched.intervalHours,
                onChange: (e) => setSched({ ...sched, intervalHours: Number(e.target.value) }),
              }),
            ),
          ),
          h('div', { style: C.row },
            h(Btn, {
              variant: 'primary', disabled: busy === 'sched',
              onClick: () => run('sched', async () => {
                await rpc('schedule.save', { enabled: sched.enabled, intervalHours: sched.intervalHours })
                setNotice({ kind: 'ok', text: L('定时设置已保存', 'Schedule saved') })
                await refresh()
              }),
            }, busy === 'sched' ? L('保存中…', 'Saving…') : L('保存定时', 'Save schedule')),
            h('span', { style: C.msg },
              sched.enabled && sched.nextAt
                ? `${L('下次', 'Next')}：${fmtTime(sched.nextAt)}`
                : L('未启用', 'Disabled'),
            ),
          ),
          sched.lastRun
            ? h('div', { style: sched.lastRun.ok ? C.ok : C.err },
              `${L('上次定时', 'Last scheduled run')}：${fmtTime(sched.lastRun.at)} · ` +
              (sched.lastRun.ok
                ? L('成功', 'Succeeded')
                : `${L('失败', 'Failed')}：${sched.lastRun.reason || L('未知原因', 'Unknown reason')}`),
            )
            : null,
        ),
      )
    }

    // ------------------------------------------------------------ 注册

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'dsh-baidu-backup',
              order: 240,
              label: () => L('百度备份', 'Baidu Backup'),
            },
            Panel,
          ),
        )
      },
    }
  },
})
