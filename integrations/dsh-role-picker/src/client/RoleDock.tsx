import { useEffect, useState } from 'react'
import { en, zh } from './locales'
import { applyRole, chooseRole, readRole, ROLES, roleCommand } from './roles'

interface SaveTokenStats {
  totals?: { avoidedTokens?: number }
  reliefPct?: number
  cacheHitPct?: number
}

async function fetchStats(): Promise<SaveTokenStats | null> {
  try {
    if (typeof fetch === 'undefined') return null
    const res = await fetch('/save-token/api/dashboard', { credentials: 'same-origin' })
    if (!res.ok) return null
    const j = await res.json()
    if (!j || typeof j.reliefPct !== 'number') return null
    return j as SaveTokenStats
  } catch {
    return null
  }
}

function fmtTok(n: number): string {
  return n >= 10000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n))
}

const GLOBAL_KEY = 'tribot-role-picker:enabled'

function sessionKey(sessionId?: string): string {
  return sessionId ? `${GLOBAL_KEY}:session:${sessionId}` : GLOBAL_KEY
}

/** Per-session state overrides the global default; new sessions inherit the default (on). */
function readEnabled(sessionId?: string): boolean {
  try {
    if (typeof localStorage === 'undefined') return true
    if (sessionId) {
      const own = localStorage.getItem(sessionKey(sessionId))
      if (own !== null) return own !== '0'
    }
    return localStorage.getItem(GLOBAL_KEY) !== '0'
  } catch {
    return true
  }
}

function writeEnabled(sessionId: string | undefined, value: boolean): void {
  try {
    localStorage.setItem(sessionKey(sessionId), value ? '1' : '0')
  } catch {
    /* 私有模式等场景下持久化失败不致命 */
  }
}

export function isPickerEnabled(sessionId?: string): boolean {
  return readEnabled(sessionId)
}

/**
 * Visible role picker in the composer dock. The pill sits on the chatbox's
 * left edge (same clearance/max-width as the composer card), follows the DSH
 * theme tokens and locale, and writes `/tribot <role> ` into the draft.
 * The picked role is remembered per session (global last-role as fallback for
 * new sessions) — but the pill only shows a role as the current one while the
 * draft really starts with `/tribot <role>`. Without that prefix the pill reads
 * 「选择角色」 and carries the remembered role as a weak hint only: a remembered
 * role is not in the message unless the user picks (or the switch re-fills it).
 * A switch next to the pill turns the picker UI (and the `#` trigger) on/off;
 * the plugin itself stays installed and listed.
 */
export function RoleDock(props: any) {
  const [open, setOpen] = useState(false)
  const sessionId: string | undefined = props?.sessionId
  const [enabled, setEnabled] = useState(() => readEnabled(sessionId))
  // 实时省 token 统计（来自 save-token 插件的官方 dashboard API）
  const [stats, setStats] = useState<SaveTokenStats | null>(null)
  useEffect(() => {
    let stop = false
    const tick = async () => {
      const s = await fetchStats()
      if (!stop && s) setStats(s)
    }
    void tick()
    const timer = setInterval(tick, 5000)
    return () => { stop = true; clearInterval(timer) }
  }, [])
  // 会话切换时重读该会话自己的开关记忆
  useEffect(() => {
    setEnabled(readEnabled(sessionId))
  }, [sessionId])
  const draft: string = props?.input?.draft ?? ''
  const matched = draft.match(/^\/tribot\s+(\S+)/u)
  // 「当前角色」只认草稿里真实存在的 `/tribot <角色>` 前缀
  const active = ROLES.find((role) => role.canonical === matched?.[1])
  // 上次选的角色只作弱化提示。每次渲染从存储重读：新会话里它并不在草稿里，
  // 而 `#` 触发源记住的角色也要能同步到胶囊。
  const remembered = ROLES.find((role) => role.canonical === readRole(sessionId))

  const isZh = String(props?.locale ?? (typeof navigator === 'undefined' ? '' : navigator.language))
    .toLowerCase()
    .startsWith('zh')
  const fallback = isZh ? zh : en
  const t = (key: keyof typeof zh): string => props?.t?.(key) ?? fallback[key] ?? String(key)
  const roleName = (roleId: string): string => t(`role.${roleId}` as keyof typeof zh)
  const fill = (key: 'lastRoleHint' | 'lastRoleTitle', roleId: string): string =>
    t(key).replace('{role}', roleName(roleId))

  const toggleEnabled = () => {
    const next = !enabled
    setEnabled(next)
    writeEnabled(sessionId, next)
    if (next) {
      // 打开 = 把上次角色填进草稿（不自动发送，不触发模型回合/思考）。
      // 填入后这个角色才真实存在于草稿里，胶囊随之显示它；接着写任务，一次发送即可带角色+任务。
      const last = readRole(sessionId)
      if (last && !(props?.input?.draft ?? '').startsWith('/tribot')) {
        props?.inputActions?.setDraft?.(applyRole(draft, roleCommand(last)))
      }
    }
    // 插件本体常驻（始终出现在插件列表），开关只隐藏选角 UI 并停用 # 触发。
  }

  const pick = (canonical: string) => {
    // 与 `#` 触发源走同一个入口：先记住角色，再把草稿整段重写（吃掉旧前缀）
    const command = chooseRole(sessionId, canonical)
    props?.inputActions?.setDraft?.(applyRole(draft, command))
    setOpen(false)
  }

  const switchButton = (
    <button
      type="button"
      className="tribot-role-switch"
      role="switch"
      aria-checked={enabled}
      aria-label={t('switchAria')}
      title={t('switchAria')}
      onClick={toggleEnabled}
    >
      <span className="tribot-role-track" aria-hidden>
        <span className="tribot-role-knob" />
      </span>
    </button>
  )

  if (!enabled) {
    // 停用态：胶囊和菜单都隐藏，只留开关本身，方便再打开
    return <div className="tribot-role-dock">{switchButton}</div>
  }

  return (
    <div className="tribot-role-dock">
      <button
        type="button"
        className="tribot-role-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('chooseAria')}
        title={
          active ? undefined : remembered ? fill('lastRoleTitle', remembered.id) : t('chooseTitle')
        }
        onClick={() => setOpen((value) => !value)}
      >
        <span>{active ? `${active.emoji} ${roleName(active.id)}` : t('choose')}</span>
        {!active && remembered && (
          <span className="tribot-role-last">{fill('lastRoleHint', remembered.id)}</span>
        )}
        <span className="tribot-role-caret" aria-hidden>▾</span>
      </button>
      {switchButton}
      {stats && (stats.totals?.avoidedTokens ?? 0) > 0 && (
        <span className="tribot-role-stats" title={t('statsTitle')}>
          ⚡ {t('statsSaved')} ≈{fmtTok(stats.totals?.avoidedTokens ?? 0)} tok（{stats.reliefPct}%）· {t('statsCache')} {stats.cacheHitPct}%
        </span>
      )}

      {open && (
        <div className="tribot-role-menu" role="menu" aria-label={t('menuAria')}>
          {ROLES.map((role) => (
            <button
              key={role.id}
              type="button"
              role="menuitemradio"
              aria-checked={active?.id === role.id}
              className="tribot-role-item"
              onClick={() => pick(role.canonical)}
            >
              <span className="tribot-role-emoji" aria-hidden>{role.emoji}</span>
              <span className="tribot-role-copy">
                <span className="tribot-role-name">{t(`role.${role.id}` as keyof typeof zh)}</span>
                <span className="tribot-role-desc">{t(`role.${role.id}.desc` as keyof typeof zh)}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
