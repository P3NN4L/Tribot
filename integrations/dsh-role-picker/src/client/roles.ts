/**
 * 角色清单与选角逻辑的唯一来源：`#` 触发源（index.ts）与输入框胶囊（RoleDock.tsx）
 * 都从这里取同一份清单、走同一个选角入口，避免两处再次漂移。
 */
export interface Role {
  id: string
  /** 技能认的角色名，也就是写进 `/tribot <角色>` 的那一个词。 */
  canonical: string
  emoji: string
  /** 一句话职责，`#` 菜单里的说明用它；胶囊菜单用的是 locales 里的 `role.<id>.desc`。 */
  description: string
}

export const ROLES: readonly Role[] = [
  { id: 'dispatcher', canonical: '总管', emoji: '🧭', description: '拆解、分派、合并、验收' },
  { id: 'researcher', canonical: '研究员', emoji: '🔍', description: '检索、来源分级、交叉验证' },
  { id: 'engineer', canonical: '工程师', emoji: '🛠', description: '读改文件、跑命令、验证' },
  { id: 'steward', canonical: '管家', emoji: '⏰', description: '巡检、阈值判级、异常简报' },
  { id: 'reviewer', canonical: '审稿人', emoji: '🧪', description: '对抗审查：结论/引用/边界' },
  { id: 'writer', canonical: '写手', emoji: '✍️', description: '专业写作：文档 / 文案 / 报告' },
  { id: 'team', canonical: '团队', emoji: '👥', description: '总管 → 专家 → 审稿人；自动建工作流' },
]

const ROLE_KEY = 'tribot-role-picker:role'

function roleSessionKey(sessionId?: string): string {
  return sessionId ? `${ROLE_KEY}:session:${sessionId}` : ROLE_KEY
}

/** 上次选的角色：会话级优先，全局兜底（新会话沿用上一个对话的角色）。 */
export function readRole(sessionId?: string): string | null {
  try {
    if (typeof localStorage === 'undefined') return null
    if (sessionId) {
      const own = localStorage.getItem(roleSessionKey(sessionId))
      if (own) return own
    }
    return localStorage.getItem(ROLE_KEY)
  } catch {
    return null
  }
}

function writeRole(sessionId: string | undefined, canonical: string): void {
  try {
    if (sessionId) localStorage.setItem(roleSessionKey(sessionId), canonical)
    localStorage.setItem(ROLE_KEY, canonical)
  } catch {
    /* 持久化失败不致命 */
  }
}

/** 写进草稿的角色指令：`/tribot <角色> `（带尾空格，后面可以直接接任务）。 */
export function roleCommand(canonical: string): string {
  return `/tribot ${canonical} `
}

/**
 * 两处选角共用的入口：先记住角色（会话级 + 全局），再给出要落进草稿的
 * `/tribot <角色> `。胶囊菜单拿它整段重写草稿（见 applyRole）；`#` 触发源
 * 把它交给宿主，替换掉输入的 `#…` 标记。
 */
export function chooseRole(sessionId: string | undefined, canonical: string): string {
  writeRole(sessionId, canonical)
  return roleCommand(canonical)
}

// 草稿开头的旧前缀。带角色与不带角色两种都要能吃掉；但只有确实是一个角色名的
// 那个词才当成旧角色——裸 `/tribot` 后面跟的是任务文本，必须原样保留。
const PREFIX_RE = new RegExp(
  `^/tribot(?:\\s+(?:${ROLES.map((role) => role.canonical).join('|')})(?=\\s|$))?\\s*`,
  'u',
)

/**
 * 把草稿开头的旧 `/tribot [<角色>]` 前缀换成 `command`，后面的任务文本保留。
 * 旧写法只会吃「/tribot <一个词>」，草稿已是 `/tribot ` 时再点选会得到
 * `/tribot 工程师 /tribot …` 这样的重复前缀。
 */
export function applyRole(draft: string, command: string): string {
  const rest = draft.replace(PREFIX_RE, '')
  return `${command}${rest}`.trimEnd() + ' '
}
