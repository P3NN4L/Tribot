import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { addFileCheckpoint } from '@tribot/core';
import { buildTriBot } from '../src/index';

/**
 * 本地 server 访问边界的回归测试。
 * 2026-11 的审核用黑盒实测发现旧实现有三条绕过路径，这里逐条固化：
 *   1. 百分号编码的路径（/%61pi/…）跳过令牌校验
 *   2. Origin: null 被放行，任意网站的沙箱 iframe 能读到注入了令牌的页面
 *   3. 完全没有 Host 头校验（DNS rebinding 下攻击页与 server 同源）
 * 外加本轮其它加固的回归：令牌不再进 HTML / 查询参数、health 不再泄露数据目录、
 * 文件预览按真实路径校验、设置与授权接口做字段校验、删会话级联清理检查点。
 */

let tmpDir: string;
let app: Awaited<ReturnType<typeof buildTriBot>>;
let base: string;
let port: number;
const auth = () => ({ Authorization: `Bearer ${app.token}` });

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tribot-auth-'));
  process.env.TRIBOT_DATA_DIR = tmpDir;
  process.env.TRIBOT_MASTER_KEY = 'test-master-key-for-auth-tests';
  delete process.env.TRIBOT_DEV_URL;
  // 测试里没有构建产物：放一个最小的页面，用来验证「页面里不含令牌」与防内嵌的响应头
  const rendererRoot = path.join(tmpDir, 'renderer');
  fs.mkdirSync(path.join(rendererRoot, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(rendererRoot, 'index.html'), '<!doctype html><html><head><title>t</title></head><body><div id="root"></div></body></html>');
  fs.writeFileSync(path.join(rendererRoot, 'assets', 'a.js'), 'console.log(1)');
  app = await buildTriBot({ rendererRoot });
  await app.app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.app.server.address() as { port: number }).port;
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  app.scheduler.stop();
  await app.app.close();
  delete process.env.TRIBOT_DATA_DIR;
  delete process.env.TRIBOT_MASTER_KEY;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const get = (p: string, headers: Record<string, string> = {}) => fetch(`${base}${p}`, { headers });

describe('令牌校验（按路由模式，而不是原始 URL）', () => {
  it('没有令牌 / 令牌不对 → 401；正确令牌 → 200', async () => {
    expect((await get('/api/sessions')).status).toBe(401);
    expect((await get('/api/sessions', { Authorization: 'Bearer wrong-token-wrong-token-wrong-token' })).status).toBe(401);
    expect((await get('/api/sessions', { Authorization: `Bearer ${app.token}x` })).status).toBe(401);
    expect((await get('/api/sessions', auth())).status).toBe(200);
  });

  it('百分号编码的路径前缀不能绕过令牌（读、写、删都不行）', async () => {
    for (const p of ['/%61pi/sessions', '/a%70i/sessions', '/%61%70%69/sessions']) {
      const res = await get(p);
      expect(res.status, p).toBe(401);
      expect(await res.text(), p).not.toContain('"sessions"');
    }
    const count = () => (get('/api/sessions', auth()).then((r) => r.json() as Promise<{ sessions: unknown[] }>)).then((b) => b.sessions.length);
    const before = await count();
    const created = await fetch(`${base}/%61pi/sessions`, { method: 'POST' });
    expect(created.status).toBe(401);
    expect(await count()).toBe(before);

    const mine = await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: auth() })).json() as { session: { id: string } };
    const killed = await fetch(`${base}/%61pi/sessions/${mine.session.id}`, { method: 'DELETE' });
    expect(killed.status).toBe(401);
    const still = await get(`/api/sessions/${mine.session.id}/messages`, auth());
    expect(still.status).toBe(200);
  });

  it('带正确令牌时，编码过的路径照常工作（鉴权判断与写法无关）', async () => {
    expect((await get('/%61pi/sessions', auth())).status).toBe(200);
  });

  it('令牌不再接受查询参数 ?token=（会进访问日志与浏览器历史）', async () => {
    expect((await get(`/api/sessions?token=${encodeURIComponent(app.token)}`)).status).toBe(401);
  });

  it('没匹配到路由的请求也要求令牌（不对外暴露路由是否存在）', async () => {
    expect((await get('/api/definitely-not-a-route')).status).toBe(401);
    expect((await get('/api/definitely-not-a-route', auth())).status).toBe(404);
  });
});

describe('来源白名单（CORS）', () => {
  it('外站、Origin: null、其它回环端口都拿不到 Allow-Origin', async () => {
    const origins = ['https://evil.example.com', 'null', 'http://127.0.0.1:9999', 'http://localhost:9999', 'http://127.0.0.1.evil.com'];
    for (const origin of origins) {
      for (const p of ['/api/health', '/api/sessions', '/']) {
        const res = await get(p, { Origin: origin });
        expect(res.headers.get('access-control-allow-origin'), `${origin} ${p}`).toBeNull();
      }
    }
  });

  it('外站与 Origin: null 的预检（带 Authorization 的 POST）不被放行', async () => {
    for (const origin of ['https://evil.example.com', 'null']) {
      const res = await fetch(`${base}/api/sessions`, {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'authorization,content-type',
        },
      });
      expect(res.headers.get('access-control-allow-origin'), origin).toBeNull();
      expect(res.headers.get('access-control-allow-headers'), origin).toBeNull();
    }
  });

  it('与 server 同源的请求照常拿到 Allow-Origin（同源 POST 需要它）', async () => {
    const res = await get('/api/health', { Origin: base });
    expect(res.headers.get('access-control-allow-origin')).toBe(base);
    const pre = await fetch(`${base}/api/sessions`, {
      method: 'OPTIONS',
      headers: { Origin: base, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' },
    });
    expect(pre.headers.get('access-control-allow-origin')).toBe(base);
    expect(pre.headers.get('access-control-allow-headers')).toContain('authorization');
  });
});

describe('Host 头（防 DNS rebinding）', () => {
  // Node 的 fetch 会无视调用方给的 Host（一律改写成 URL 里的主机），所以要验证 Host 校验必须用原生 http.request
  const rawRequest = (o: { host: string; path: string; headers?: Record<string, string> }) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: o.path, method: 'GET', agent: false, headers: { Host: o.host, ...(o.headers ?? {}) } },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (c: string) => { body += c; });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on('error', reject);
      req.end();
    });

  it('Host 不是本机回环地址 + 本端口 → 403，带令牌也不行', async () => {
    for (const host of [`attacker.example:${port}`, 'attacker.example', `127.0.0.1:${port + 1}`, 'evil.com:80', '127.0.0.1.evil.com']) {
      for (const p of ['/', '/api/health', '/api/sessions']) {
        const res = await rawRequest({ host, path: p, headers: auth() });
        expect(res.status, `${host} ${p}`).toBe(403);
        expect(res.body, `${host} ${p}`).not.toContain(app.token);
      }
    }
    // 攻击页面自己带着正确令牌来也没用：Host 不对直接拒
    const withToken = await rawRequest({ host: `attacker.example:${port}`, path: '/api/sessions', headers: auth() });
    expect(withToken.status).toBe(403);
    expect(withToken.body).not.toContain('"sessions"');
  });

  it('回环主机名的其它写法（localhost / [::1]）+ 本端口是允许的', async () => {
    for (const host of [`localhost:${port}`, `[::1]:${port}`, `127.0.0.1:${port}`]) {
      expect((await rawRequest({ host, path: '/api/health' })).status, host).toBe(200);
    }
  });

  it('DNS rebinding 的完整链路走不通：带着外域 Host 取不到页面，也就取不到任何令牌', async () => {
    const page = await rawRequest({ host: `rebind.attacker.example:${port}`, path: '/' });
    expect(page.status).toBe(403);
  });
});

describe('页面与公开信息', () => {
  it('GET / 不再包含令牌，并且禁止被其它站点内嵌', async () => {
    const res = await get('/');
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).not.toContain(app.token);
    expect(html).not.toContain('__TRIBOT_TOKEN__');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('cache-control')).toBe('no-store');
    const asset = await get('/assets/a.js');
    expect(asset.status).toBe(200);
    expect(asset.headers.get('x-content-type-options')).toBe('nosniff');
    // 路径穿越：/assets 只托管 assets/ 目录里的文件
    expect((await get('/assets/..%2F..%2F..%2Fpackage.json')).status).toBe(404);
    expect((await get('/assets/..%5C..%5Cindex.html')).status).toBe(404);
  });

  it('/api/health 免令牌，但不再暴露数据目录与 Key 配置情况', async () => {
    const res = await get('/api/health');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, version: expect.any(String), port: expect.any(Number) });
    expect(JSON.stringify(body)).not.toContain(tmpDir);
    expect(body.keys).toBeUndefined();
    expect(body.dataDir).toBeUndefined();
  });

  it('/api/status 需要令牌，才给出数据目录与 Key 配置情况', async () => {
    expect((await get('/api/status')).status).toBe(401);
    const body = await (await get('/api/status', auth())).json();
    expect(body.dataDir).toBe(tmpDir);
    expect(body.keys).toHaveProperty('glm');
  });
});

describe('文件预览：按真实路径校验', () => {
  const linkDir = (target: string, link: string) => {
    if (process.platform === 'win32') execSync(`mklink /J "${link}" "${target}"`, { stdio: 'ignore' });
    else fs.symlinkSync(target, link, 'dir');
  };

  it('工作区里指向外部的 junction / 符号链接读不到外面的文件', async () => {
    const ws = path.join(tmpDir, 'preview-ws');
    const outside = path.join(tmpDir, 'preview-outside');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(ws, 'inside.txt'), 'in');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'OUTSIDE-SECRET');
    linkDir(outside, path.join(ws, 'link'));

    const created = await (await fetch(`${base}/api/sessions`, {
      method: 'POST', headers: { ...auth(), 'Content-Type': 'application/json' }, body: JSON.stringify({ workspace: ws }),
    })).json() as { session: { id: string } };
    const file = async (p: string) => (await get(`/api/sessions/${created.session.id}/file?path=${encodeURIComponent(p)}`, auth()));

    expect((await file(path.join(ws, 'inside.txt'))).status).toBe(200);
    // 词法上仍在工作区内，真实位置在外面
    const viaLink = await file(path.join(ws, 'link', 'secret.txt'));
    expect(viaLink.status).toBe(403);
    expect(await viaLink.text()).not.toContain('OUTSIDE-SECRET');
    expect((await file(path.join(outside, 'secret.txt'))).status).toBe(403);
    const viaLinkDir = await get(`/api/sessions/${created.session.id}/files?dir=${encodeURIComponent(path.join(ws, 'link'))}`, auth());
    expect(viaLinkDir.status).toBe(403);
  });

  it('/raw 只内联 PDF 与位图；SVG、HTML 等一律当附件下载', async () => {
    const ws = path.join(tmpDir, 'raw-ws');
    fs.mkdirSync(ws, { recursive: true });
    const evil = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(document.domain)</script></svg>';
    fs.writeFileSync(path.join(ws, 'x.svg'), evil);
    fs.writeFileSync(path.join(ws, 'x.html'), '<script>alert(1)</script>');
    const created = await (await fetch(`${base}/api/sessions`, {
      method: 'POST', headers: { ...auth(), 'Content-Type': 'application/json' }, body: JSON.stringify({ workspace: ws }),
    })).json() as { session: { id: string } };
    const raw = (p: string) => get(`/api/sessions/${created.session.id}/raw?path=${encodeURIComponent(p)}`, auth());
    const svg = await raw(path.join(ws, 'x.svg'));
    expect(svg.headers.get('content-disposition')).toBe('attachment');
    expect(svg.headers.get('x-content-type-options')).toBe('nosniff');
    const html = await raw(path.join(ws, 'x.html'));
    expect(html.headers.get('content-type')).toBe('application/octet-stream');
    expect(html.headers.get('content-disposition')).toBe('attachment');
  });
});

describe('设置与授权接口的字段校验', () => {
  const put = (body: unknown) => fetch(`${base}/api/settings`, {
    method: 'PUT', headers: { ...auth(), 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  it('非法的审批模式 / 沙箱档位 / 授权条目 / 命令白名单一律 400', async () => {
    expect((await put({ approval: 'never' })).status).toBe(400);
    expect((await put({ sandbox: 'root' })).status).toBe(400);
    expect((await put({ grants: 'all' })).status).toBe(400);
    expect((await put({ grants: [{ tool: 'desktop', scope: 'always' }] })).status).toBe(400);
    expect((await put({ commandWhitelist: ['git', 'calc & del *'] })).status).toBe(400);
    expect((await put({ skillDirs: 'C:\\' })).status).toBe(400);
  });

  it('合法的设置照常保存；切回安全默认值', async () => {
    const ok = await put({ sandbox: 'read_only', approval: 'ask_first', commandWhitelist: ['git', 'node'] });
    expect(ok.status).toBe(200);
    expect((await (await get('/api/settings', auth())).json()).settings.sandbox).toBe('read_only');
    expect((await put({ sandbox: 'workspace' })).status).toBe(200);
  });

  it('手工添加授权：desktop 被拒；run_command 必须带范围指纹', async () => {
    const post = (body: unknown) => fetch(`${base}/api/grants`, {
      method: 'POST', headers: { ...auth(), 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    expect((await post({ tool: 'desktop', scope: 'always' })).status).toBe(400);
    expect((await post({ tool: 'run_command', scope: 'always' })).status).toBe(400);
    const ok = await (await post({ tool: 'run_command', scope: 'always', key: 'run_command git status' })).json();
    expect(ok.grants.some((g: { key?: string }) => g.key === 'run_command git status')).toBe(true);
  });
});

describe('远程关停', () => {
  it('没有令牌 / 令牌不对关不掉；带令牌才触发关停钩子；不是独立进程时明确拒绝', async () => {
    // 测试用的这一份没有接关停钩子：应当是 501，而不是「假装成功」
    expect((await fetch(`${base}/api/shutdown`, { method: 'POST' })).status).toBe(401);
    const noHook = await fetch(`${base}/api/shutdown`, { method: 'POST', headers: auth() });
    expect(noHook.status).toBe(501);

    let fired = 0;
    const hooked = await buildTriBot({ rendererRoot: path.join(tmpDir, 'none'), onShutdown: () => { fired += 1; } });
    await hooked.app.listen({ port: 0, host: '127.0.0.1' });
    const p = (hooked.app.server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${p}/api/shutdown`;
    expect((await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${hooked.token}x` } })).status).toBe(401);
    // CORS：外站的页面即使猜到令牌也拿不到预检放行（带 Authorization 的 POST 必须先过预检）
    const preflight = await fetch(url, {
      method: 'OPTIONS', headers: { Origin: 'https://evil.example.com', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization' },
    });
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull();

    const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${hooked.token}` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    await new Promise((r) => setTimeout(r, 200));
    expect(fired).toBe(1);
    hooked.scheduler.stop();
    await hooked.app.close();
  });
});

describe('检查点与级联清理', () => {
  it('回滚接口返回「回滚前现状」的检查点 id；删除会话时检查点一并清掉', async () => {
    const ws = path.join(tmpDir, 'cp-ws');
    fs.mkdirSync(ws, { recursive: true });
    const file = path.join(ws, 'a.txt');
    fs.writeFileSync(file, 'v1');
    const created = await (await fetch(`${base}/api/sessions`, {
      method: 'POST', headers: { ...auth(), 'Content-Type': 'application/json' }, body: JSON.stringify({ workspace: ws }),
    })).json() as { session: { id: string } };
    const sid = created.session.id;
    const cpId = addFileCheckpoint(app.ctx.db, { sessionId: sid, tool: 'write_file', root: ws, filePath: file, before: 'v1', existed: true });
    fs.writeFileSync(file, 'v2');

    const res = await fetch(`${base}/api/checkpoints/${cpId}/restore`, { method: 'POST', headers: auth() });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(typeof body.undoId).toBe('string');
    expect(fs.readFileSync(file, 'utf8')).toBe('v1');

    const count = () => (app.ctx.db.prepare('SELECT COUNT(*) AS c FROM checkpoints WHERE session_id = ?').get(sid) as { c: number }).c;
    expect(count()).toBe(2);
    expect((await fetch(`${base}/api/sessions/${sid}`, { method: 'DELETE', headers: auth() })).status).toBe(200);
    expect(count()).toBe(0);
  });
});

describe('内置 Bot 提示词', () => {
  it('用户改过的提示词记为「已自定义」；可以一键恢复默认', async () => {
    const bots = await (await get('/api/bots', auth())).json() as { bots: Array<{ id: string; name: string; systemPrompt: string; builtin: boolean }> };
    const engineer = bots.bots.find((b) => b.name === '工程师')!;
    const patched = await fetch(`${base}/api/bots/${engineer.id}`, {
      method: 'PATCH', headers: { ...auth(), 'Content-Type': 'application/json' }, body: JSON.stringify({ systemPrompt: `${engineer.systemPrompt}\n【我的规则】` }),
    });
    expect(patched.status).toBe(200);
    const hash = (app.ctx.db.prepare('SELECT seed_prompt_hash AS h FROM bots WHERE id = ?').get(engineer.id) as { h: string }).h;
    expect(hash).toBe(''); // '' = 永不自动覆盖

    const reset = await fetch(`${base}/api/bots/${engineer.id}/reset-prompt`, { method: 'POST', headers: auth() });
    expect(reset.status).toBe(200);
    expect((await reset.json()).bot.systemPrompt).toBe(engineer.systemPrompt);
  });
});
