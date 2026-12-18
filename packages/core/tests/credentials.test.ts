import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  EMPTY_CREDENTIALS, applyCredentials, credentialView, credentialsPath, getCredential, loadCredentials,
  saveCredentials, setCredential,
} from '../src/credentials.js';
import type { EnvConfig } from '../src/config.js';

// ===== 凭证文件：独立于 .env、只回显尾号、清空后回退 .env =====

function makeEnv(): EnvConfig {
  return {
    root: 'C:/tmp/tribot', dataDir: 'C:/tmp/tribot/data', port: 1, packaged: false,
    keys: { deepseek: 'from-env-deepseek' },
  } as unknown as EnvConfig;
}

describe('凭证存储', () => {
  let tmp: string;

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tribot-cred-'));
  });
  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('读写往返，保留 baseURL 与 apiKey', () => {
    let creds = { ...EMPTY_CREDENTIALS };
    creds = setCredential(creds, 'glm', { apiKey: 'glm-key-123456789', baseURL: 'https://proxy.example.com/v1/' });
    saveCredentials(tmp, creds);
    const back = loadCredentials(tmp);
    expect(back.providers.glm?.apiKey).toBe('glm-key-123456789');
    expect(back.providers.glm?.baseURL).toBe('https://proxy.example.com/v1'); // 去掉尾部斜杠
    expect(getCredential(back, 'glm')?.apiKey).toBe('glm-key-123456789');
  });

  it('只回显尾号，绝不回传明文', () => {
    const creds = { ...EMPTY_CREDENTIALS, providers: { deepseek: { apiKey: 'sk-abcdefghijklmnop' } } };
    const v = credentialView({
      id: 'deepseek', label: 'DeepSeek', billing: 'payg', defaultBaseURL: 'https://api.deepseek.com/v1',
      cred: creds.providers.deepseek, models: 2,
    });
    expect(v.hint).toBe('…mnop');
    expect(JSON.stringify(v)).not.toContain('sk-abcdefghijklmnop');
  });

  it('清空凭证后退回 .env 的 Key', () => {
    const env = makeEnv();
    const baseKeys = { deepseek: 'from-env-deepseek' };

    applyCredentials(env, { ...EMPTY_CREDENTIALS, providers: { deepseek: { apiKey: 'from-cred-file' } } }, baseKeys);
    expect(env.keys.deepseek).toBe('from-cred-file');

    applyCredentials(env, { ...EMPTY_CREDENTIALS }, baseKeys);
    expect(env.keys.deepseek).toBe('from-env-deepseek');
  });

  it('没有凭证也没有 .env 时清空运行时 Key', () => {
    const env = makeEnv();
    applyCredentials(env, { ...EMPTY_CREDENTIALS }, {});
    expect(env.keys.deepseek).toBeUndefined();
  });

  it('tavily 作为工具凭证单独存', () => {
    let creds = setCredential({ ...EMPTY_CREDENTIALS }, 'tavily', { apiKey: 'tvly-1234567890' });
    expect(creds.tools?.tavily?.apiKey).toBe('tvly-1234567890');
    expect(creds.providers.tavily).toBeUndefined();
    const view = credentialView({
      id: 'tavily', label: 'Tavily', billing: 'tool', defaultBaseURL: 'https://api.tavily.com',
      cred: creds.tools?.tavily, models: 0,
    });
    expect(view.source).toBe('credentials');
    expect(view.baseURL).toBe('https://api.tavily.com');
  });

  it('文件不存在时返回空结构，不抛错', () => {
    const fresh = path.join(tmp, 'nope');
    expect(loadCredentials(fresh)).toEqual({ version: 1, providers: {}, tools: {} });
  });
});

describe('凭证加密（AES-256-GCM）', () => {
  let tmp: string;
  const KEY = crypto.randomBytes(32);

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tribot-cred-enc-'));
    process.env.TRIBOT_MASTER_KEY = KEY.toString('base64');
  });
  afterAll(() => {
    delete process.env.TRIBOT_MASTER_KEY;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('落盘是密文，读回是明文', () => {
    const creds = setCredential(EMPTY_CREDENTIALS, 'glm', { apiKey: 'sk-secret-123456' });
    saveCredentials(tmp, creds);
    const raw = fs.readFileSync(credentialsPath(tmp), 'utf8');
    expect(raw).toContain('enc:v1:');
    expect(raw).not.toContain('sk-secret-123456');
    expect(loadCredentials(tmp).providers.glm?.apiKey).toBe('sk-secret-123456');
  });

  it('换主密钥后解不开，按未配置处理', () => {
    process.env.TRIBOT_MASTER_KEY = crypto.randomBytes(32).toString('base64');
    expect(loadCredentials(tmp).providers.glm?.apiKey).toBe('');
  });

  it('解不开之后保存别的凭证，不会把它自己的密文抹掉；换回原密钥还能解出来', () => {
    const ciphertext = JSON.parse(fs.readFileSync(credentialsPath(tmp), 'utf8')).providers.glm.apiKey;
    expect(ciphertext).toMatch(/^enc:v1:/);

    // 用户看到「未配置」，于是（在新密钥下）填了另一家的 Key
    const next = setCredential(loadCredentials(tmp), 'deepseek', { apiKey: 'sk-deepseek-987654' });
    saveCredentials(tmp, next);
    const raw = JSON.parse(fs.readFileSync(credentialsPath(tmp), 'utf8'));
    expect(raw.providers.glm.apiKey).toBe(ciphertext); // 以前这里会被写成空串，永久丢失
    expect(raw.providers.deepseek.apiKey).toMatch(/^enc:v1:/);
    expect(fs.readFileSync(credentialsPath(tmp), 'utf8')).not.toContain('sk-deepseek-987654');
    expect(JSON.stringify(raw)).not.toContain('apiKeyEncrypted'); // 内存里的载体不落盘

    // 换回原来的主密钥：GLM 的 Key 完好如初
    process.env.TRIBOT_MASTER_KEY = KEY.toString('base64');
    const back = loadCredentials(tmp);
    expect(back.providers.glm?.apiKey).toBe('sk-secret-123456');
    expect(back.providers.deepseek?.apiKey).toBe(''); // 这一条是用另一个密钥加密的，现在解不开，密文同样保留
    saveCredentials(tmp, setCredential(back, 'glm', { apiKey: '' })); // 用户主动清除 GLM：明文与密文一起清
    const cleared = JSON.parse(fs.readFileSync(credentialsPath(tmp), 'utf8'));
    expect(cleared.providers.glm.apiKey).toBeUndefined();
    expect(cleared.providers.deepseek.apiKey).toMatch(/^enc:v1:/);
  });

  it('用户重填明文后，旧的（解不开的）密文作废', () => {
    process.env.TRIBOT_MASTER_KEY = crypto.randomBytes(32).toString('base64');
    const rekeyed = setCredential(loadCredentials(tmp), 'glm', { apiKey: 'sk-new-glm-key' });
    saveCredentials(tmp, rekeyed);
    const raw = JSON.parse(fs.readFileSync(credentialsPath(tmp), 'utf8'));
    expect(raw.providers.glm.apiKey).toMatch(/^enc:v1:/);
    expect(loadCredentials(tmp).providers.glm?.apiKey).toBe('sk-new-glm-key');
    process.env.TRIBOT_MASTER_KEY = KEY.toString('base64');
  });
});