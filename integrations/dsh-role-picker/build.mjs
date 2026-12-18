import { build } from 'esbuild'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// 路径一律相对本文件定位：从仓库根（node integrations/dsh-role-picker/build.mjs）
// 或包目录（npm run build）运行，结果一致，不依赖当前工作目录。
const root = fileURLToPath(new URL('.', import.meta.url))

// dsh.plugin.json 的 version 跟随 package.json，避免两处再次分叉。
// 只替换该字段的值，保留文件原有格式与换行。
const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
const pluginUrl = new URL('./dsh.plugin.json', import.meta.url)
const pluginRaw = readFileSync(pluginUrl, 'utf8')
const pluginNext = pluginRaw.replace(/("version"\s*:\s*)"[^"]*"/u, `$1"${version}"`)
if (pluginNext !== pluginRaw) writeFileSync(pluginUrl, pluginNext)

mkdirSync(new URL('./lib/', import.meta.url), { recursive: true })
// Ship the same SKILL.md next to the package for inspection; the host bundle
// inlines it at build time so runtime never depends on file layout.
copyFileSync(new URL('../../SKILL.md', import.meta.url), new URL('./SKILL.md', import.meta.url))

const dshExternal = ['@deepseek-ai/cordis', '@deepseek-ai/dsh-*']

await build({
  absWorkingDir: root,
  entryPoints: ['src/index.ts'],
  outfile: 'lib/index.js',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: ['node22'],
  loader: { '.md': 'text' },
  external: dshExternal,
  logLevel: 'info',
})

await build({
  absWorkingDir: root,
  entryPoints: ['src/client/index.ts'],
  outfile: 'lib/client.js',
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: ['es2022'],
  jsx: 'automatic',
  external: [...dshExternal, 'react', 'react-dom', 'react/jsx-runtime', 'scheduler'],
  banner: {
    js: "window.__ModuleLoader__.load({ id: 'dsh-tribot-team', factory: (require) => { var module = { exports: {} }; var exports = module.exports;",
  },
  footer: {
    js: 'return module.exports; } });',
  },
  logLevel: 'info',
})
