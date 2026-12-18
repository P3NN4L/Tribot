#!/usr/bin/env node
// 选角插件自检（零依赖，不启动 DSH）：node integrations/dsh-role-picker/check.mjs
//
// 查的是两处“写错了不报错、只是悄悄不生效”的地方：
//   1. 宿主半真的会把 tribot 技能注册进去。按 DSH 0.2.2-rc.1 的两条规则模拟 cordis 上下文：
//      模块没声明 inject 时读 ctx.skills 会抛错；定义的 source 不是字符串会被注册表拒绝。
//   2. 根 SKILL.md 第 8 节的工作流骨架能编译、meta 示例合法，并在钩子上跑通。
//      钩子按宿主 workflow 工具的文档复刻，不是宿主本身。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { pathToFileURL } from 'node:url'

const here = (rel) => new URL(rel, import.meta.url)
const skillText = fs.readFileSync(here('../../SKILL.md'), 'utf8')
const parsed = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(skillText)
assert.ok(parsed, '根 SKILL.md 缺少 frontmatter')
const [, frontmatter, body] = parsed
const field = (key) => frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'))?.[1]?.trim()

// ---------- 1. 技能注册 ----------
let registered
const registry = { register: (definition) => { registered = definition } }
const ctx = { get: (name) => (name === 'skills' ? registry : undefined) }
// cordis：没声明 inject 就读服务属性，直接抛错
Object.defineProperty(ctx, 'skills', {
  get() {
    throw new Error('cannot get property "skills" without inject')
  },
})

const warnings = []
const realWarn = console.warn
console.warn = (...args) => warnings.push(args.map(String).join(' '))
try {
  const plugin = await import(pathToFileURL(fs.realpathSync(here('./lib/index.js'))).href)
  plugin.apply(ctx)
} finally {
  console.warn = realWarn
}

assert.ok(registered, `技能没有注册：${warnings.join(' | ') || '（没有任何告警）'}`)
assert.equal(registered.name, field('name'))
assert.equal(registered.description, field('description'))
assert.equal(registered.whenToUse, field('whenToUse'))
assert.equal(registered.content, body, 'lib 里嵌入的技能正文与根 SKILL.md 不一致（先跑 build.mjs）')
assert.equal(typeof registered.source, 'string')
assert.ok(registered.source.length > 0, 'source 必须是非空字符串，否则宿主一加载就拒绝这个技能')
assert.deepEqual(registered.invocation, { modelInvocable: true, userInvocable: true })
console.log(`技能注册 OK   name=${registered.name} source=${registered.source} 正文 ${registered.content.length} 字符`)

// ---------- 2. 工作流骨架 ----------
const section = skillText.indexOf('\n## 8. ')
const open = skillText.indexOf('```js\n', section)
const close = skillText.indexOf('\n```', open + 6)
assert.ok(section >= 0 && open >= 0 && close >= 0, '第 8 节里没有 ```js 骨架')
const script = skillText.slice(open + 6, close + 1)
assert.ok(!/^\s*export\s+const\s+meta\b/m.test(script), 'meta 是独立参数，宿主拒绝脚本里的 export const meta')

const metaLine = /^\/\/ meta（独立参数）: (\{.*\})\s*$/m.exec(script)
assert.ok(metaLine, '骨架首行应是 meta 示例注释')
const meta = JSON.parse(metaLine[1])
for (const key of Object.keys(meta)) assert.ok(['name', 'description', 'whenToUse', 'phases'].includes(key), `meta 多了宿主不认的字段：${key}`)
assert.equal(typeof meta.name, 'string')
assert.ok(meta.name.length > 0, 'meta.name 不能为空')
assert.equal(typeof meta.description, 'string')
assert.ok(meta.description.length > 0, 'meta.description 不能为空')
for (const phase of meta.phases ?? []) {
  for (const key of Object.keys(phase)) assert.ok(['title', 'detail', 'provider', 'model'].includes(key), `meta.phases 多了宿主不认的字段：${key}`)
  assert.equal(typeof phase.title, 'string')
  assert.ok(phase.title.length > 0, 'meta.phases[].title 不能为空')
}
const declared = (meta.phases ?? []).map((phase) => phase.title)
for (const [, title] of script.matchAll(/^phase\('([^']+)'\)/gm)) assert.ok(declared.includes(title), `脚本进入了阶段「${title}」，但 meta.phases 里没有声明`)
// 和宿主开跑前一样：包成 async 函数编译一次，语法错误在这里就暴露
new vm.Script(`(async () => {\n${script}\n})()`)

// 下面按宿主 workflow 工具文档复刻钩子：Fatal 错误往外抛，普通失败才降级成 null
class Fatal extends Error {}
const AGENT_OPTIONS = ['label', 'phase', 'schema', 'provider', 'model']
const SCHEMA_KEYS = ['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'oneOf']
function checkSchema(schema, path, root) {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) throw new Fatal(`${path} 必须是对象`)
  for (const key of Object.keys(schema)) if (!SCHEMA_KEYS.includes(key)) throw new Fatal(`${path}.${key} 超出宿主支持的 schema 子集`)
  if (root && schema.type !== 'object') throw new Fatal('schema 必须以 object 为根')
  for (const [name, child] of Object.entries(schema.properties ?? {})) checkSchema(child, `${path}.properties.${name}`, false)
  if (schema.items !== undefined) checkSchema(schema.items, `${path}.items`, false)
}
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

function makeHooks(children, calls) {
  let currentPhase
  const agent = async (prompt, rawOpts) => {
    if (typeof prompt !== 'string' || prompt.length === 0) throw new Fatal('agent() requires a non-empty prompt string')
    if (rawOpts !== undefined && !isObject(rawOpts)) throw new Fatal('agent() options must be an object')
    const opts = rawOpts ?? {}
    for (const key of Object.keys(opts)) if (!AGENT_OPTIONS.includes(key)) throw new Fatal(`agent() option "${key}" is not recognized`)
    for (const key of ['label', 'phase', 'provider', 'model']) if (opts[key] !== undefined && typeof opts[key] !== 'string') throw new Fatal(`agent() option "${key}" must be a string`)
    if (opts.schema !== undefined) checkSchema(opts.schema, 'schema', true)
    const phase = opts.phase ?? currentPhase
    const label = opts.label ?? prompt.split('\n')[0].slice(0, 48)
    calls.push({ prompt, label, phase, schema: opts.schema })
    return children(prompt, calls.length)
  }
  const guard = async (fn) => {
    try {
      return await fn()
    } catch (error) {
      if (error instanceof Fatal) throw error
      return null
    }
  }
  return {
    agent,
    parallel: (thunks) => {
      if (!Array.isArray(thunks) || thunks.some((thunk) => typeof thunk !== 'function')) throw new Fatal('parallel() requires an array of zero-argument functions')
      return Promise.all(thunks.map((thunk) => guard(() => thunk())))
    },
    pipeline: (items, ...stages) => {
      if (!Array.isArray(items) || stages.length === 0 || stages.some((stage) => typeof stage !== 'function')) throw new Fatal('pipeline() requires an items array and stage functions')
      return Promise.all(items.map((item, index) => guard(async () => {
        let value = item
        for (const stage of stages) value = await stage(value, item, index)
        return value
      })))
    },
    phase: (title) => {
      if (typeof title !== 'string' || title.length === 0) throw new Fatal('phase() requires a non-empty title string')
      currentPhase = title
    },
    log: (message) => {
      if (typeof message !== 'string') throw new Fatal('log() requires a message string')
    },
    args: undefined,
  }
}

async function runWorkflow(scriptBody, children) {
  const calls = []
  // 和宿主开跑前一样：包成 async 函数编译一次
  const compiled = new vm.Script(`(async () => {\n${scriptBody}\n})()`)
  const value = await compiled.runInContext(vm.createContext(makeHooks(children, calls)))
  // 宿主只接受纯 JSON 返回值；往返一次同时把结果带回本 realm，方便比较
  return { calls, value: JSON.parse(JSON.stringify(value ?? null)) }
}
const DELIVERY_KEYS = ['结论', '依据', '产物', '验证', '未完成与风险', '下一步']

// 顺利路径：4 个子代理，每条 prompt 都带角色卡，上一步结果写进了下一步
{
  const { calls, value } = await runWorkflow(script, (prompt, n) => (prompt.startsWith('角色卡：你是审稿人') ? { verdict: 'pass', issues: [], fixes: [] } : `第 ${n} 步的结果`))
  assert.equal(calls.length, 4)
  assert.deepEqual(calls.map((call) => call.label), ['研究员 · 调研', '工程师 · 实现', '写手 · 文档', '审稿人 · 验收'])
  assert.deepEqual(calls.map((call) => call.phase), ['执行', '执行', '执行', '验收'])
  assert.ok(calls.every((call) => call.prompt.startsWith('角色卡：你是')), '每条委派都必须带角色卡')
  assert.ok(calls[1].prompt.includes('第 1 步的结果'), '工程师的输入里应有调研结果')
  assert.ok(calls[3].prompt.includes('第 2 步的结果'), '审稿人拿到的应是交付物')
  assert.deepEqual(calls.map((call) => call.schema !== undefined), [false, false, false, true])
  assert.deepEqual(Object.keys(value), DELIVERY_KEYS)
}

// 三次都失败：不再往下派，给出「交付未完成」
{
  const { calls, value } = await runWorkflow(script, () => null)
  assert.equal(calls.length, 3)
  assert.deepEqual(value, { 结论: '交付未完成', 未完成与风险: ['研究员 · 调研 三次未达标'] })
}

// 审稿判一次「需修改」：工程师带着审稿意见修复，复审看到的是修复后的结果；一直判「需修改」则 2 轮封顶
for (const [fixRounds, agents] of [[1, 6], [Infinity, 8]]) {
  let judges = 0
  const { calls } = await runWorkflow(script, (prompt, n) => {
    if (!prompt.startsWith('角色卡：你是审稿人')) return `第 ${n} 步的结果`
    judges += 1
    return judges <= fixRounds ? { verdict: 'fix', issues: ['缺错误处理'], fixes: ['补错误处理'] } : { verdict: 'pass', issues: [], fixes: [] }
  })
  assert.equal(calls.length, agents)
  assert.equal(calls.filter((call) => call.schema !== undefined).length, Math.min(fixRounds, 2) + 1)
  const repairs = calls.filter((call) => call.label === '工程师 · 修复')
  assert.equal(repairs.length, Math.min(fixRounds, 2))
  assert.ok(repairs.every((call) => call.prompt.includes('补错误处理') && call.prompt.startsWith('角色卡：你是工程师') && call.phase === '验收'))
  // 每次复审的输入里都有上一轮修复的结果（修复结果按序号顺延为文本）
  calls.forEach((call, index) => {
    if (index >= 4 && call.label === '审稿人 · 验收') assert.ok(call.prompt.includes(`第 ${index} 步的结果`), '复审应看到最近一次修复的产出')
  })
}

// 自检的自检：写了白名单之外的选项，这套钩子必须报错
{
  const bad = script.replace("{ label: '研究员 · 调研', phase: '执行' }", "{ label: '研究员 · 调研', phase: '执行', effort: 'high' }")
  assert.notEqual(bad, script)
  await assert.rejects(runWorkflow(bad, () => 'ok'), /effort/)
}
console.log(`工作流骨架 OK   ${script.split('\n').length} 行，meta=${JSON.stringify(meta)}`)
