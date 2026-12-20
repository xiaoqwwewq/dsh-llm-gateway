/**
 * 模型映射配置的持久化：与通知设置一样单独落盘，不写 profile 的 config。
 *
 * 写 config 会触发插件 reconcile（server.close() 再 listen），正在跑的
 * Codex 任务会被掐断。映射保存只清 10 秒目录缓存，下一次请求就能看到新目录。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { normalizeModelMap } from './model-map.js';

export function createModelMapStore({ filePath, readPatchConfig, log = () => {} }) {
  let memory;

  /** 读盘上的覆盖层；不存在或读不懂就回落到 patch 里的 modelMap。 */
  function readOverride() {
    if (typeof filePath !== 'string' || filePath === '') return undefined;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('模型映射配置文件不是一个对象');
      }
      return parsed;
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        log(`模型映射配置读取失败，回落到 profile 配置：${error?.message ?? error}`);
      }
      return undefined;
    }
  }

  function read() {
    const override = readOverride();
    if (override !== undefined) return normalizeModelMap(override);
    if (memory !== undefined) return normalizeModelMap(memory);
    return normalizeModelMap(readPatchConfig?.() ?? {});
  }

  function write(next) {
    const normalized = normalizeModelMap(next);
    memory = normalized;
    if (typeof filePath !== 'string' || filePath === '') {
      return { ok: false, detail: '未配置保存路径', config: normalized };
    }
    const temp = `${filePath}.tmp-${process.pid}`;
    try {
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
      writeFileSync(temp, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
      renameSync(temp, filePath);
      return { ok: true, config: normalized };
    } catch (error) {
      log(`模型映射配置写入失败：${error?.message ?? error}`);
      return { ok: false, detail: error?.message ?? String(error), config: normalized };
    }
  }

  return { read, write, get filePath() { return filePath; } };
}
