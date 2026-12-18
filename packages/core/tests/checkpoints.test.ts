import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { addFileCheckpoint, deleteSessionCheckpoints, listCheckpoints, restoreCheckpoint } from '../src/checkpoints.js';
import { openDb, type Db } from '../src/db.js';

const dirs: string[] = [];
const dbs: Db[] = [];
function dbFor(dir: string): Db { const db = openDb(dir); dbs.push(db); return db; }
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tribot-cp-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('write_file 检查点', () => {
  it('覆盖前保存旧内容，回滚恢复', () => {
    const dir = tmp();
    const db = dbFor(dir);
    const file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, 'before');
    const id = addFileCheckpoint(db, {
      sessionId: 's1', tool: 'write_file', root: dir, filePath: file, before: 'before', existed: true,
    });
    expect(id).toBeTruthy();
    fs.writeFileSync(file, 'after');
    const res = restoreCheckpoint(db, id!);
    expect(res).toMatchObject({ ok: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('before');
    // 回滚本身也留了一份「回滚前现状」的检查点，所以现在是两条，回滚可以再回滚一次
    const list = listCheckpoints(db, 's1');
    expect(list).toHaveLength(2);
    expect(list.some((c) => c.tool === 'restore_backup')).toBe(true);
    expect(res.undoId).toBeTruthy();
  });

  it('回滚可以撤销：恢复「回滚前现状」把用户后来的修改找回来', () => {
    const dir = tmp();
    const db = dbFor(dir);
    const file = path.join(dir, 'b.txt');
    fs.writeFileSync(file, 'v1');
    const id = addFileCheckpoint(db, { sessionId: 's1b', tool: 'write_file', root: dir, filePath: file, before: 'v1', existed: true });
    fs.writeFileSync(file, 'user-edit');
    const res = restoreCheckpoint(db, id!);
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('v1');
    // 撤销这次回滚
    const undo = restoreCheckpoint(db, res.undoId!);
    expect(undo.ok).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('user-edit');
  });

  it('删除「新建文件」的回滚同样先留备份', () => {
    const dir = tmp();
    const db = dbFor(dir);
    const file = path.join(dir, 'later-edit.txt');
    const id = addFileCheckpoint(db, { sessionId: 's1c', tool: 'write_file', root: dir, filePath: file, before: null, existed: false });
    fs.writeFileSync(file, 'edited after creation');
    const res = restoreCheckpoint(db, id!);
    expect(res.ok).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    const undo = restoreCheckpoint(db, res.undoId!);
    expect(undo.ok).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('edited after creation');
  });

  it('当前文件超过快照上限时不做无法撤销的覆盖', () => {
    const dir = tmp();
    const db = dbFor(dir);
    const file = path.join(dir, 'big.txt');
    fs.writeFileSync(file, 'small');
    const id = addFileCheckpoint(db, { sessionId: 's1d', tool: 'write_file', root: dir, filePath: file, before: 'small', existed: true });
    fs.writeFileSync(file, 'x'.repeat(1_100_000));
    expect(restoreCheckpoint(db, id!)).toMatchObject({ ok: false });
    expect(fs.statSync(file).size).toBe(1_100_000);
  });

  it('删除会话时级联清理检查点', () => {
    const dir = tmp();
    const db = dbFor(dir);
    for (let i = 0; i < 3; i++) {
      addFileCheckpoint(db, { sessionId: 'gone', tool: 'write_file', root: dir, filePath: path.join(dir, `f${i}.txt`), before: 'x', existed: true });
    }
    expect(listCheckpoints(db, 'gone')).toHaveLength(3);
    expect(deleteSessionCheckpoints(db, 'gone')).toBe(3);
    expect(listCheckpoints(db, 'gone')).toHaveLength(0);
  });

  it('每个会话的检查点有保留上限，不会无限增长', () => {
    const dir = tmp();
    const db = dbFor(dir);
    for (let i = 0; i < 320; i++) {
      addFileCheckpoint(db, { sessionId: 'many', tool: 'write_file', root: dir, filePath: path.join(dir, `f${i}.txt`), before: 'x', existed: true });
    }
    const n = (db.prepare("SELECT COUNT(*) AS c FROM checkpoints WHERE session_id = 'many'").get() as { c: number }).c;
    expect(n).toBe(300);
  });

  it('新建文件的检查点回滚会删除文件', () => {
    const dir = tmp();
    const db = dbFor(dir);
    const file = path.join(dir, 'new.txt');
    const id = addFileCheckpoint(db, {
      sessionId: 's2', tool: 'write_file', root: dir, filePath: file, before: null, existed: false,
    });
    fs.writeFileSync(file, 'new');
    expect(restoreCheckpoint(db, id!)).toMatchObject({ ok: true });
    expect(fs.existsSync(file)).toBe(false);
  });

  it('拒绝恢复工作区外的路径', () => {
    const dir = tmp();
    const db = dbFor(dir);
    const outside = path.join(path.dirname(dir), 'outside.txt');
    const id = addFileCheckpoint(db, {
      sessionId: 's3', tool: 'write_file', root: dir, filePath: outside, before: 'x', existed: true,
    });
    expect(restoreCheckpoint(db, id!)).toMatchObject({ ok: false });
  });
});
