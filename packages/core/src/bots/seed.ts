import crypto from 'node:crypto';
import { nowIso, uid } from '../config.js';
import type { Db } from '../db.js';
import { ROLE_LIST } from './roles.js';

// ===== 内置 Bot 团队 =====
// 角色画像（身份/方法/质量门槛/输出契约）统一定义在 roles.ts，
// 这里只负责落库与老库迁移。

/** 提示词指纹：记录「我们最后一次写进去的提示词」长什么样，用来判断用户后来改没改 */
function promptHash(prompt: string): string {
  return crypto.createHash('sha256').update(prompt.trim()).digest('hex');
}

/**
 * 这条内置 Bot 的提示词能不能被新版角色画像覆盖？
 *  - seed_prompt_hash === ''        → 用户改过（或老库里已经和当前种子不一样、无法判断），永不自动覆盖
 *  - seed_prompt_hash 有值           → 当前提示词的指纹仍等于我们写入时的指纹才覆盖
 *  - seed_prompt_hash 为 NULL（老库）→ 提示词与当前种子逐字相同就认领（记下指纹），否则当作用户改过
 * 以前只看开头是不是「【身份】」：用户保留开头、在后面加自己的规则，重启就被还原。
 */
function shouldUpdatePrompt(row: { system_prompt: string; seed_prompt_hash?: string | null }, seedPrompt: string): boolean {
  const stored = row.seed_prompt_hash;
  if (stored === '') return false;
  if (stored) return promptHash(row.system_prompt) === stored;
  return row.system_prompt.trim() === seedPrompt.trim();
}

export function seedBots(db: Db): void {
  const count = (db.prepare('SELECT COUNT(*) AS c FROM bots').get() as { c: number }).c;

  if (count === 0) {
    const stmt = db.prepare(
      'INSERT INTO bots(id, name, emoji, role, system_prompt, tools, model_pref, thinking, builtin, created_at, seed_prompt_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    );
    for (const r of ROLE_LIST) {
      stmt.run(uid(), r.name, r.emoji, r.role, r.prompt, JSON.stringify(r.tools), null, r.thinking, 1, nowIso(), promptHash(r.prompt));
    }
    return;
  }

  const rows = db.prepare('SELECT id, name, system_prompt, thinking, seed_prompt_hash FROM bots WHERE builtin = 1').all() as Array<{
    id: string; name: string; system_prompt: string; thinking?: string | null; seed_prompt_hash?: string | null;
  }>;
  const update = db.prepare('UPDATE bots SET system_prompt = ?, role = ?, emoji = ?, seed_prompt_hash = ? WHERE id = ?');
  const insert = db.prepare(
    'INSERT INTO bots(id, name, emoji, role, system_prompt, tools, model_pref, thinking, builtin, created_at, seed_prompt_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
  );
  const markCustomized = db.prepare("UPDATE bots SET seed_prompt_hash = '' WHERE id = ?");

  for (const r of ROLE_LIST) {
    const row = rows.find((x) => x.name === r.name);
    const nextHash = promptHash(r.prompt);
    if (!row) {
      // 新增角色：直接补一个内置 Bot
      insert.run(uid(), r.name, r.emoji, r.role, r.prompt, JSON.stringify(r.tools), null, r.thinking, 1, nowIso(), nextHash);
      continue;
    }
    if (shouldUpdatePrompt(row, r.prompt)) {
      update.run(r.prompt, r.role, r.emoji, nextHash, row.id);
    } else if (row.seed_prompt_hash == null) {
      // 老库里已经和当前种子不一样、又说不清是谁改的：保守起见当作用户改过，从此不再自动覆盖
      markCustomized.run(row.id);
    }
    // thinking 只补空，不覆盖用户显式设置
    if (!row.thinking) db.prepare('UPDATE bots SET thinking = ? WHERE id = ?').run(r.thinking, row.id);
  }

  // 注意：这里不再把所有 Bot 的 tools 重置成全量。工具名单是用户给自建 Bot 做裁剪用的，
  // 引擎在执行工具时会按它校验（见 engine 的 allowedTools），所以必须原样保留。
}

/** 把一个内置 Bot 的提示词恢复成当前角色画像（用户在界面上点「恢复默认」时用） */
export function resetBotPrompt(db: Db, id: string): boolean {
  const row = db.prepare('SELECT id, name, builtin FROM bots WHERE id = ?').get(id) as { id: string; name: string; builtin: number } | undefined;
  if (!row || !row.builtin) return false;
  const role = ROLE_LIST.find((r) => r.name === row.name);
  if (!role) return false;
  db.prepare('UPDATE bots SET system_prompt = ?, role = ?, seed_prompt_hash = ? WHERE id = ?')
    .run(role.prompt, role.role, promptHash(role.prompt), id);
  return true;
}
