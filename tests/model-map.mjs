#!/usr/bin/env node
/**
 * 模型映射的纯函数回归：命名、模式、倍率/限时/免费/等级、ID 冲突。
 * 运行：node tests/model-map.mjs
 */

import assert from 'node:assert/strict';
import {
  normalizeModelMap,
  renderDisplayName,
  buildMappedCatalog,
  validateModelMap,
  limitedIsActive,
  missingSources,
} from '../src/model-map.js';

let failures = 0;
let passed = 0;
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const NOW = new Date(2026, 11, 20, 12, 0, 0).getTime(); // 2026-12-20 本地时间

const BASE = [
  {
    provider: 'deepseek-official',
    model: 'deepseek-chat',
    publicId: 'deepseek/deepseek-chat',
    name: 'DeepSeek Chat',
    group: 'deepseek',
    slots: ['low', 'medium', 'high'],
    slotDefault: 'high',
    slotMap: new Map([['high', 'high']]),
  },
  {
    provider: 'workbuddy',
    model: 'deepseek-v4.1-flash',
    publicId: 'buddy/deepseek-v4.1-flash',
    name: 'DeepSeek-V4.1-Flash',
    group: 'buddy',
    slots: ['low', 'medium', 'high', 'xhigh'],
    slotDefault: 'high',
    slotMap: new Map([['high', 'high']]),
  },
];

const mapping = (extra = {}) => ({
  id: 'a',
  enabled: true,
  sourceProvider: 'workbuddy',
  sourceModel: 'deepseek-v4.1-flash',
  provider: 'WorkBuddy',
  model: 'DeepSeek V4.1 Flash',
  alias: '',
  multiplier: 1,
  limited: false,
  limitedUntil: '',
  free: false,
  level: 'L2',
  ...extra,
});

const config = (extra = {}) => ({
  mode: 'mapped',
  parts: ['provider', 'model', 'multiplier', 'limited', 'free', 'level'],
  separator: ' · ',
  mappings: [],
  ...extra,
});

test('默认配置：强制 mapped 模式、全片段、中文分隔符', () => {
  const value = normalizeModelMap({});
  assert.equal(value.mode, 'mapped');
  assert.equal(value.idFollowsName, false);
  assert.deepEqual(value.parts, ['provider', 'model', 'multiplier', 'limited', 'free', 'level']);
  assert.equal(value.separator, ' · ');
  assert.deepEqual(value.mappings, []);
});

test('旧配置里的 all 模式会被强制纠正为 mapped', () => {
  assert.equal(normalizeModelMap({ mode: 'all' }).mode, 'mapped');
  assert.equal(normalizeModelMap({ mode: 'mapped' }).mode, 'mapped');
});

test('完整展示名：提供商 · 模型名 · 倍率 · 限时 · 免费 · 等级', () => {
  const name = renderDisplayName(mapping({
    provider: 'WorkBuddy', model: 'DeepSeek V4.1 Flash', multiplier: 0.5,
    limited: true, limitedUntil: '2026-12-31', level: 'L2', free: false,
  }), config(), NOW);
  assert.equal(name, 'WorkBuddy · DeepSeek V4.1 Flash · 0.5× · 限时至 2026-12-31 · L2');
});

test('免费时自动省略倍率', () => {
  const name = renderDisplayName(mapping({ multiplier: 2, free: true, level: 'L1' }), config(), NOW);
  assert.equal(name, 'WorkBuddy · DeepSeek V4.1 Flash · 免费 · L1');
});

test('限时过期后不再出现在名字里', () => {
  const expired = mapping({ limited: true, limitedUntil: '2026-12-19' });
  assert.equal(limitedIsActive(expired, NOW), false);
  assert.ok(!renderDisplayName(expired, config(), NOW).includes('限时'));
  const active = mapping({ limited: true, limitedUntil: '2026-12-20' });
  assert.equal(limitedIsActive(active, NOW), true, '截止日当天仍然有效');
});

test('片段可勾选、排序，分隔符可改', () => {
  const name = renderDisplayName(mapping({
    provider: 'WB', model: 'Flash', multiplier: 0.75, level: 'L3',
  }), config({ parts: ['level', 'model', 'multiplier'], separator: ' | ' }), NOW);
  assert.equal(name, 'L3 | Flash | 0.75×');
});

test('不勾任何片段时回落到模型名称', () => {
  assert.equal(renderDisplayName(mapping({ model: 'Fallback' }), config({ parts: [] }), NOW), 'Fallback');
});

test('只导出启用的映射：未映射的 DSH 模型不出现', () => {
  const result = buildMappedCatalog(BASE, config({
    mappings: [mapping({ provider: 'WorkBuddy', model: 'V4.1', multiplier: 0.5, limited: true })],
  }), NOW);
  assert.equal(result.entries.length, 1, '没有映射的 deepseek/deepseek-chat 不该出现');
  assert.ok(!result.entries.some((entry) => entry.provider === 'deepseek-official'));
  const mapped = result.entries.find((entry) => entry.provider === 'workbuddy');
  assert.equal(mapped.publicId, 'buddy/deepseek-v4.1-flash');
  assert.equal(mapped.name, 'WorkBuddy · V4.1 · 0.5× · 限时 · L2');
  assert.equal(mapped.provider, 'workbuddy');
  assert.equal(mapped.model, 'deepseek-v4.1-flash');
});

test('自定义对外 ID：只改调用 ID，不改变上游 provider/model', () => {
  const result = buildMappedCatalog(BASE, config({
    mappings: [mapping({ alias: 'wb-v41-l2' })],
  }), NOW);
  const mapped = result.entries.find((entry) => entry.mapped === true);
  assert.equal(mapped.publicId, 'wb-v41-l2');
  assert.equal(mapped.provider, 'workbuddy');
  assert.equal(mapped.model, 'deepseek-v4.1-flash');
  assert.equal(mapped.basePublicId, 'buddy/deepseek-v4.1-flash');
});

test('同一来源可以映射成多个对外 ID', () => {
  const result = buildMappedCatalog(BASE, config({
    mappings: [
      mapping({ id: 'a', alias: 'wb/cheap', multiplier: 0.5, level: 'L1' }),
      mapping({ id: 'b', alias: 'wb/pro', multiplier: 2, level: 'L5' }),
    ],
  }), NOW);
  const ids = result.entries.filter((entry) => entry.provider === 'workbuddy').map((entry) => entry.publicId);
  assert.deepEqual(ids, ['wb/cheap', 'wb/pro']);
  // 原条目被两条映射替换，不再残留一个未带映射的 buddy/... 条目。
  assert.ok(!result.entries.some((entry) => entry.publicId === 'buddy/deepseek-v4.1-flash'));
});

test('停用的映射不导出', () => {
  const result = buildMappedCatalog(BASE, config({
    mappings: [
      mapping({ id: 'a', alias: 'only/one' }),
      mapping({ id: 'b', sourceProvider: 'deepseek-official', sourceModel: 'deepseek-chat', enabled: false }),
    ],
  }), NOW);
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].publicId, 'only/one');
});

test('没有任何映射时对外目录为空', () => {
  const result = buildMappedCatalog(BASE, config(), NOW);
  assert.equal(result.entries.length, 0);
});

test('对外 ID 可以完全等于对外名称（忽略手填 alias）', () => {
  const result = buildMappedCatalog(BASE, config({
    idFollowsName: true,
    mappings: [mapping({
      provider: 'WorkBuddy', model: 'DeepSeek V4.1 Flash', alias: 'ignored-id',
      multiplier: 0.5, limited: true, limitedUntil: '2026-12-31', level: 'L2',
    })],
  }), NOW);
  assert.equal(result.config.idFollowsName, true);
  assert.equal(result.entries.length, 1);
  assert.equal(
    result.entries[0].publicId,
    'WorkBuddy · DeepSeek V4.1 Flash · 0.5× · 限时至 2026-12-31 · L2',
  );
  assert.equal(result.entries[0].publicId, result.entries[0].name);
});

test('ID 跟随名称时，两条映射的展示名相同会冲突', () => {
  const raw = config({
    idFollowsName: true,
    mappings: [
      mapping({ id: 'a', sourceProvider: 'deepseek-official', sourceModel: 'deepseek-chat', provider: 'Same', model: 'Same' }),
      mapping({ id: 'b', sourceProvider: 'workbuddy', sourceModel: 'deepseek-v4.1-flash', provider: 'Same', model: 'Same' }),
    ],
  });
  assert.deepEqual(validateModelMap(raw, BASE), [
    { code: 'duplicate-alias', alias: 'Same · Same · 1× · L2' },
  ]);
});

test('来源不在当前目录：映射不导出，但配置仍保留', () => {
  const raw = config({
    mappings: [mapping({ provider: 'Gone', model: 'gone', sourceProvider: 'gone', sourceModel: 'gone' })],
  });
  const result = buildMappedCatalog(BASE, raw, NOW);
  assert.equal(result.entries.length, 0);
  assert.equal(result.skipped, 1);
  assert.deepEqual(missingSources(raw, BASE), ['a']);
});

test('自定义 ID 与未导出的 DSH 原始 ID 相同不冲突', () => {
  const raw = config({
    mappings: [mapping({ alias: 'deepseek/deepseek-chat' })],
  });
  // deepseek-official 没有映射，不对外；这个 ID 只有一条启用映射在使用。
  assert.deepEqual(validateModelMap(raw, BASE), []);
});

test('两条启用的映射导出同一个 ID 会冲突', () => {
  const raw = config({
    mappings: [
      mapping({ id: 'a', sourceProvider: 'deepseek-official', sourceModel: 'deepseek-chat', alias: 'shared/id' }),
      mapping({ id: 'b', sourceProvider: 'workbuddy', sourceModel: 'deepseek-v4.1-flash', alias: 'shared/id' }),
    ],
  });
  assert.deepEqual(validateModelMap(raw, BASE), [
    { code: 'duplicate-alias', alias: 'shared/id' },
  ]);
});

test('同一来源多条映射但没有自定义 ID 时会冲突', () => {
  const raw = config({ mappings: [mapping({ id: 'a' }), mapping({ id: 'b' })] });
  assert.deepEqual(validateModelMap(raw, BASE), [
    { code: 'duplicate-alias', alias: 'buddy/deepseek-v4.1-flash' },
  ]);
});

test('原始目录里的重名 ID 不影响映射校验（未映射条目不导出）', () => {
  const duplicated = [
    ...BASE,
    {
      provider: 'other-free',
      model: 'deepseek-v4.1-flash',
      publicId: 'buddy/deepseek-v4.1-flash',
      name: 'Another Flash',
      group: 'free',
    },
  ];
  assert.deepEqual(validateModelMap(config(), duplicated), []);
  assert.deepEqual(validateModelMap(config({ mappings: [mapping({ id: 'a' })] }), duplicated), []);
});

test('对外 ID 脏字符收敛：空白变连字符、控制字符删除', () => {
  const raw = normalizeModelMap({
    mappings: [mapping({ alias: '  wb /  v4.1\tpro\u0000  ' })],
  });
  assert.equal(raw.mappings[0].alias, 'wb-/-v4.1-pro');
});

test('倍率边界与坏值：非法回落 1，越界夹到 0..1000', () => {
  assert.equal(normalizeModelMap({ mappings: [mapping({ multiplier: 'oops' })] }).mappings[0].multiplier, 1);
  assert.equal(normalizeModelMap({ mappings: [mapping({ multiplier: -5 })] }).mappings[0].multiplier, 0);
  assert.equal(normalizeModelMap({ mappings: [mapping({ multiplier: 9999 })] }).mappings[0].multiplier, 1000);
});

test('非法/缺失来源的映射被丢弃，重复 id 自动去重', () => {
  const raw = normalizeModelMap({
    mappings: [
      { id: 'same', sourceProvider: 'p', sourceModel: 'm' },
      { id: 'same', sourceProvider: 'p', sourceModel: 'm2' },
      { id: 'bad' },
    ],
  });
  assert.equal(raw.mappings.length, 2);
  assert.notEqual(raw.mappings[0].id, raw.mappings[1].id);
});

for (const { name, fn } of tests) {
  try {
    fn();
    passed += 1;
    console.log(`✓ ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`✗ ${name}`);
    console.error(`  ${error?.stack ?? error}`);
  }
}

console.log(`\n${failures === 0 ? '全部通过' : `${failures} 项失败`}（通过 ${passed}/${tests.length}）`);
if (failures > 0) process.exit(1);
