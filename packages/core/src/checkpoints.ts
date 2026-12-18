import fs from 'node:fs';
import path from 'node:path';
import type { CheckpointInfo } from '@tribot/shared';
import { nowIso, uid } from './config.js';
import type { Db } from './db.js';
import { realContained } from './tools/path-guard.js';

// ===== 写前检查点 =====
// 每次 write_file 覆盖/新建文件前，把旧内容存进 SQLite；右侧「改动」面板可一键回滚。
// 只存 <= 1MB 的文本文件，避免把数据库撑爆。

const MAX_SNAPSHOT_BYTES = 1_000_000;
/** 每个会话最多保留的检查点数：以前从不清理，删会话也不级联，数据库只增不减 */
const MAX_CHECKPOINTS_PER_SESSION = 300;

/** 回滚本身也会留一份「回滚前现状」的检查点，用的就是这个名字 */
export const RESTORE_BACKUP_TOOL = 'restore_backup';

export interface CheckpointRow extends CheckpointInfo {
  content: string | null;
}

function pruneCheckpoints(db: Db, sessionId: string): void {
  try {
    db.prepare(
      `DELETE FROM checkpoints WHERE session_id = ? AND id NOT IN (
         SELECT id FROM checkpoints WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
       )`,
    ).run(sessionId, sessionId, MAX_CHECKPOINTS_PER_SESSION);
  } catch {
    /* 清理失败不影响写入 */
  }
}

export function addFileCheckpoint(
  db: Db,
  input: { sessionId: string; tool: string; root: string; filePath: string; before: string | null; existed: boolean },
): string | null {
  try {
    if (input.before !== null && Buffer.byteLength(input.before, 'utf8') > MAX_SNAPSHOT_BYTES) return null;
    const id = uid();
    db.prepare(
      'INSERT INTO checkpoints(id, session_id, tool, root, path, existed, content, created_at) VALUES(?,?,?,?,?,?,?,?)',
    ).run(
      id, input.sessionId, input.tool, input.root, input.filePath,
      input.existed ? 1 : 0, input.before, nowIso(),
    );
    pruneCheckpoints(db, input.sessionId);
    return id;
  } catch {
    return null;
  }
}

export function listCheckpoints(db: Db, sessionId: string, limit = 50): CheckpointInfo[] {
  const rows = db.prepare(
    'SELECT id, session_id, tool, path, existed, created_at FROM checkpoints WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
  ).all(sessionId, limit) as Array<Record<string, any>>;
  return rows.map((r) => ({
    id: r.id,
    sessionId: r.session_id,
    tool: r.tool,
    path: r.path,
    existed: !!r.existed,
    createdAt: r.created_at,
  }));
}

/** 删会话时级联清理（以前删会话只删 messages / tool_outputs，检查点永久残留） */
export function deleteSessionCheckpoints(db: Db, sessionId: string): number {
  return Number(db.prepare('DELETE FROM checkpoints WHERE session_id = ?').run(sessionId).changes);
}

export function restoreCheckpoint(db: Db, id: string): RestoreResult {
  const row = db.prepare('SELECT * FROM checkpoints WHERE id = ?').get(id) as Record<string, any> | undefined;
  if (!row) return { ok: false, message: '检查点不存在' };
  const root = path.resolve(row.root);
  const target = path.resolve(row.path);
  const within = (r: string, t: string) => t === r || t.startsWith(r + path.sep);
  if (!within(root, target)) {
    return { ok: false, message: '检查点路径不在原工作区内，已拒绝' };
  }
  // S2：符号链接 / junction 可能把 target（或它的某个祖先）指到工作区外，恢复前按真实路径再校验一次。
  // 与工具侧共用同一份实现：向上找到最近的存在祖先再 realpath，父目录不存在时也不会退回纯词法判断。
  try {
    if (!realContained([root], target)) {
      return { ok: false, message: '检查点指向的真实路径不在工作区内（疑似符号链接 / junction），已拒绝' };
    }
  } catch {
    return { ok: false, message: '无法解析检查点真实路径，已拒绝' };
  }

  // 回滚不可撤销是以前最大的问题：恢复 = 覆盖或删除，用户后来的修改直接没了。
  // 现在动手之前先把「现状」也存成一条检查点，回滚本身可以再回滚一次。
  const sessionId = String(row.session_id);
  const st = fs.existsSync(target) ? fs.statSync(target) : null;
  if (st?.isFile()) {
    if (st.size > MAX_SNAPSHOT_BYTES) {
      return { ok: false, message: `当前文件有 ${st.size} 字节，超过快照上限，回滚前无法留备份，已拒绝（请先手动备份）` };
    }
    let current: string | null = null;
    try { current = fs.readFileSync(target, 'utf8'); } catch { current = null; }
    if (current === null) return { ok: false, message: '读不到当前文件内容，无法在回滚前留备份，已拒绝' };
    const undoId = addFileCheckpoint(db, {
      sessionId, tool: RESTORE_BACKUP_TOOL, root, filePath: target, before: current, existed: true,
    });
    if (undoId === null) return { ok: false, message: '回滚前的备份没能写进数据库，已拒绝（避免不可撤销的覆盖）' };
    return apply(row, target, undoId);
  }
  if (st && !st.isFile()) return { ok: false, message: '目标路径现在是目录，回滚会中止' };
  return apply(row, target, undefined);
}

type RestoreResult = { ok: boolean; path?: string; message: string; undoId?: string };

function apply(row: Record<string, any>, target: string, undoId: string | undefined): RestoreResult {
  try {
    if (row.existed) {
      if (typeof row.content !== 'string') return { ok: false, message: '这个检查点没有保存文件内容' };
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, row.content, 'utf8');
    } else {
      fs.rmSync(target, { force: true });
    }
    const tail = undoId ? `（回滚前的现状已存为检查点 ${undoId.slice(0, 8)}，可以再回滚一次）` : '';
    return { ok: true, path: target, undoId, message: `${row.existed ? '已恢复文件内容' : '已删除新建的文件'}${tail}` };
  } catch (e: any) {
    return { ok: false, message: `回滚失败：${e?.message ?? e}` };
  }
}
