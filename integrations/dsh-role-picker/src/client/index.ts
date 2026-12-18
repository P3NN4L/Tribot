/**
 * Client half: register a `#` input-trigger source in the DSH composer.
 *
 * Typing `#` opens the native floating picker with the same TriBot roles as the
 * composer pill (one shared list in ./roles). Picking one lands `/tribot <role> `
 * in the draft and remembers the role, exactly like the pill does; DSH then loads
 * the `tribot` skill and the role name is visible in the message. No RPC, no host
 * state.
 */
import type { Context } from '@deepseek-ai/cordis'
import { isPickerEnabled, RoleDock } from './RoleDock'
import { chooseRole, ROLES } from './roles'
import { NS, en, zh } from './locales'
import { adoptStyles } from './styles'

export const inject = ['inputTriggers', 'slots', 'locale']

export function apply(ctx: Context): void {
  adoptStyles()
  const locale = (ctx as unknown as {
    locale?: { register(name: string, dictionaries: { zh: unknown; en: unknown }): () => void }
  }).locale
  if (locale?.register) {
    ctx.effect(() => locale.register(NS, { zh, en }), 'tribot-role-picker: dictionaries')
  }

  const inputTriggers = ctx.get('inputTriggers') as
    | { registerSource(source: unknown): () => void }
    | undefined
  if (!inputTriggers?.registerSource) {
    console.warn('[tribot-role-picker] inputTriggers service is unavailable')
    return
  }

  ctx.effect(
    () =>
      inputTriggers.registerSource({
        trigger: '#',
        name: 'tribot-role',
        candidates(session: unknown, { query }: { query: string }) {
          // 停用开关按会话记忆：关闭的那个会话里 # 菜单不再出现
          if (!isPickerEnabled((session as any)?.sessionId)) return []
          const q = query.trim().toLowerCase()
          const rows = q
            ? ROLES.filter(
                (role) =>
                  role.id.includes(q) ||
                  role.canonical.includes(q) ||
                  role.description.includes(q),
              )
            : ROLES
          return rows.map((role) => ({
            name: role.canonical,
            value: role.id,
            description: role.description,
          }))
        },
        onPick({
          candidate,
          session,
        }: {
          candidate: { value?: string }
          session?: { sessionId?: string }
        }) {
          const role = ROLES.find((item) => item.id === candidate.value) ?? ROLES[0]
          // 与胶囊菜单走同一个入口：记住角色 + 给出 `/tribot <角色> `，由宿主替换 `#…`
          return { text: chooseRole(session?.sessionId, role.canonical) }
        },
      }),
    'tribot-role-picker: # source',
  )

  const slots = (ctx as unknown as {
    slots?: {
      inject(name: string, factory: () => unknown): unknown
      register(entry: object, component: unknown): unknown
    }
  }).slots
  if (slots?.inject) {
    slots.inject('conversation.input.dock', () =>
      slots.register(
        {
          name: 'conversation.input.dock',
          id: 'tribot-role-picker',
          order: 30,
          locale: NS,
          inject: (sessionId: string) => ({ sessionId }),
        },
        RoleDock,
      ),
    )
  } else {
    console.warn('[tribot-role-picker] slots service is unavailable')
  }
}
