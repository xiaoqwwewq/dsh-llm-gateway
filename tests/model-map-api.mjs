#!/usr/bin/env node
/**
 * 模型映射 Host 侧端到端测试：真正起网关 + 假 llm / webServer，验证
 *   1. GET /api/llm-gateway/models 能列出 DSH 原始目录与生效目录；
 *   2. POST 保存映射后 /v1/models 马上返回新的调用 ID 与展示名；
 *   3. 重复 ID 会被 400 拒绝，不会写坏配置；
 *   4. 保存不重启网关（同一端口、同一实例）。
 *
 * 测试把 HOME、USERPROFILE 都指到临时目录，避免碰到用户真实的
 * ~/.dsh/dsh-llm-gateway.models.json。
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { Readable } from 'node:stream';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../index.js';

const SANDBOX_HOME = mkdtempSync(join(tmpdir(), 'gw-model-map-home-'));
process.env.HOME = SANDBOX_HOME;
process.env.USERPROFILE = SANDBOX_HOME;
process.on('exit', () => {
  try { rmSync(SANDBOX_HOME, { recursive: true, force: true }) } catch { /* 清不掉就算了 */ }
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function fakeCtx() {
  const routes = new Map();
  const cleanups = [];
  return {
    llm: {
      listProviders: () => ['workbuddy', 'deepseek-official'],
      listModels: async (provider) => (provider === 'workbuddy'
        ? [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' }]
        : [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }]),
      resolveModelInfo: async (provider, model) => ({
        name: provider === 'workbuddy' ? 'DeepSeek-V4.1-Flash' : 'DeepSeek Chat',
        defaultMaxTokens: 1024,
        context: { contextWindow: 8192 },
        reasoning: { efforts: ['low', 'high'], defaultEffort: 'high' },
      }),
      stream: async function* stream() {
        yield { type: 'text-delta', text: 'ok' };
        yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
    get: () => undefined,
    inject: (deps, callback) => {
      if (!deps.includes('webServer')) return;
      callback({
        webServer: {
          register(route) {
            routes.set(`${route.kind}:${route.path}`, route);
            return () => routes.delete(`${route.kind}:${route.path}`);
          },
        },
        effect: (fn) => { cleanups.push(fn()) },
      });
    },
    effect: (fn) => { cleanups.push(fn()) },
    on: () => () => {},
    dispose: () => {
      for (const cleanup of cleanups.reverse()) {
        try { cleanup() } catch { /* 已关闭 */ }
      }
    },
    routes,
  };
}

function request(port, { path, method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const requestObject = http.request({
      host: '127.0.0.1',
      port,
      path,
      method,
      headers: body === undefined
        ? headers
        : { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    requestObject.on('error', reject);
    if (body !== undefined) requestObject.write(body);
    requestObject.end();
  });
}

/** 不经过网络，直接调用插件注册到宿主 webServer 的同源路由。 */
function invokeApi(ctx, path, { method = 'GET', body } = {}) {
  const route = [...ctx.routes.values()].find((entry) => entry.path === path);
  if (route === undefined) throw new Error(`没有注册路由：${path}`);
  return new Promise((resolve, reject) => {
    const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    request.method = method;
    request.headers = new Map();
    let status = 200;
    const chunks = [];
    const response = {
      writeHead(code) { status = code; return this; },
      end(chunk) {
        if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        resolve({ status, text: Buffer.concat(chunks).toString('utf8') });
      },
      setHeader() {},
      getHeader() { return undefined; },
    };
    Promise.resolve(route.handler(request, response)).catch(reject);
  });
}

const port = await freePort();
const ctx = fakeCtx();
apply(ctx, {
  host: '127.0.0.1',
  port,
  apiKey: '',
  allowedHosts: [`127.0.0.1:${port}`],
});
await wait(100);

try {
  const initial = await invokeApi(ctx, '/api/llm-gateway/models');
  assert.equal(initial.status, 200, initial.text);
  const initialJson = JSON.parse(initial.text);
  assert.equal(initialJson.config.mode, 'mapped');
  assert.equal(initialJson.available.length, 2);
  assert.equal(initialJson.effective.length, 0, '没有映射时对外目录必须为空');

  const initialModels = await request(port, { path: '/v1/models' });
  assert.equal(initialModels.status, 200, initialModels.text);
  assert.equal(JSON.parse(initialModels.text).data.length, 0, '未映射的 DSH 模型不能出现在 /v1/models');

  // 故意传旧的 all 模式：Host 必须纠回 mapped，不能再导出全部模型。
  const config = {
    mode: 'all',
    parts: ['provider', 'model', 'multiplier', 'limited', 'free', 'level'],
    separator: ' · ',
    mappings: [{
      id: 'm1',
      enabled: true,
      sourceProvider: 'workbuddy',
      sourceModel: 'deepseek-v4.1-flash',
      provider: 'WorkBuddy',
      model: 'DeepSeek V4.1 Flash',
      alias: 'wb/flash-l2',
      multiplier: 0.5,
      limited: false,
      limitedUntil: '',
      free: false,
      level: 'L2',
    }],
  };
  const saved = await invokeApi(ctx, '/api/llm-gateway/models', { method: 'POST', body: { config } });
  assert.equal(saved.status, 200, saved.text);
  const savedJson = JSON.parse(saved.text);
  assert.equal(savedJson.saved, true);
  assert.equal(savedJson.config.mode, 'mapped');
  assert.equal(savedJson.config.mappings.length, 1);
  assert.equal(savedJson.effective.length, 1, '只导出启用的映射，不额外带出未映射模型');
  const mapped = savedJson.effective.find((entry) => entry.id === 'wb/flash-l2');
  assert.ok(mapped, '生效目录里应当出现自定义调用 ID');
  assert.equal(mapped.name, 'WorkBuddy · DeepSeek V4.1 Flash · 0.5× · L2');
  assert.equal(mapped.provider, 'workbuddy');
  assert.equal(mapped.model, 'deepseek-v4.1-flash');

  const models = await request(port, { path: '/v1/models' });
  assert.equal(models.status, 200, models.text);
  const modelIds = JSON.parse(models.text).data.map((entry) => entry.id);
  assert.deepEqual(modelIds, ['wb/flash-l2'], '/v1/models 只能有映射导出的模型');
  assert.ok(!modelIds.includes('deepseek/deepseek-chat'), '未映射的 deepseek 模型不应出现');
  assert.ok(!modelIds.includes('buddy/deepseek-v4.1-flash'), '未映射的原始 buddy ID 不应出现');

  // 同一个来源配两条映射都留空 alias → 对外 ID 冲突，必须 400 且不落盘。
  const conflict = await invokeApi(ctx, '/api/llm-gateway/models', {
    method: 'POST',
    body: {
      config: {
        ...config,
        mappings: [
          { ...config.mappings[0], id: 'a', alias: '' },
          { ...config.mappings[0], id: 'b', alias: '' },
        ],
      },
    },
  });
  assert.equal(conflict.status, 400, conflict.text);
  assert.equal(JSON.parse(conflict.text).errors[0].code, 'duplicate-alias');
  assert.ok(JSON.parse(conflict.text).error, '400 响应必须带 error 字段，设置页才能显示具体原因');

  const afterConflict = await request(port, { path: '/v1/models' });
  const afterIds = JSON.parse(afterConflict.text).data.map((entry) => entry.id);
  assert.deepEqual(afterIds, ['wb/flash-l2'], '冲突的保存不应破坏已经生效的映射');

  // 打开「对外 ID 使用对外名称」：/v1/models 的 id 必须与 name 完全一致。
  const followed = await invokeApi(ctx, '/api/llm-gateway/models', {
    method: 'POST',
    body: { config: { ...config, idFollowsName: true } },
  });
  assert.equal(followed.status, 200, followed.text);
  const followedJson = JSON.parse(followed.text);
  assert.equal(followedJson.saved, true);
  assert.equal(followedJson.config.idFollowsName, true);
  assert.equal(followedJson.effective.length, 1);
  const displayName = 'WorkBuddy · DeepSeek V4.1 Flash · 0.5× · L2';
  assert.equal(followedJson.effective[0].id, displayName);
  assert.equal(followedJson.effective[0].name, displayName);
  assert.equal(followedJson.effective[0].name, followedJson.effective[0].id);

  const followedModels = await request(port, { path: '/v1/models' });
  assert.equal(followedModels.status, 200, followedModels.text);
  const followedEntry = JSON.parse(followedModels.text).data[0];
  assert.equal(followedEntry.id, displayName);
  assert.equal(followedEntry.name, displayName);

  // 配置文件应当落在临时 HOME 下，而不是用户真实目录。
  const modelsFile = join(SANDBOX_HOME, '.dsh', 'dsh-llm-gateway.models.json');
  assert.ok(existsSync(modelsFile), `映射配置应写入 ${modelsFile}`);
} finally {
  ctx.dispose();
  await wait(50);
}

console.log('✓ 模型映射 Host 端到端通过：目录 API、保存生效、/v1/models 覆盖、冲突拒绝');
