#!/usr/bin/env node
/**
 * 模型映射页的冒烟测试：没有浏览器时，用极简 React 桩确认页面能加载、
 * 能渲染出命名结构、映射预览和调用 ID，且不会因为缺字段抛异常。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

let hookIndex = 0;
let states = [];
let effects = [];
const React = {
  createElement(type, props, ...children) {
    return { type, props: { ...(props ?? {}), children: children.length ? children : undefined } };
  },
  useState(initial) {
    const i = hookIndex++;
    if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial;
    return [states[i], (next) => { states[i] = typeof next === 'function' ? next(states[i]) : next }];
  },
  useEffect(fn) { effects.push(fn) },
  useCallback(fn) { return fn },
};

globalThis.window = {
  __ModuleLoader__: {
    load({ factory }) {
      globalThis.__plugin = factory((name) => {
        if (name === 'react') return React;
        throw new Error(`unexpected require: ${name}`);
      });
    },
  },
  addEventListener() {}, removeEventListener() {},
};
globalThis.document = {
  head: { appendChild() {}, removeChild() {} },
  createElement: () => ({ setAttribute() {}, remove() {}, textContent: '' }),
  addEventListener() {}, removeEventListener() {},
};
globalThis.EventSource = function () { this.addEventListener = () => {}; this.close = () => {} };

new Function(source)();

const registered = [];
const ctx = {
  locale: {
    bind: () => (k) => k,
    register: () => () => {},
    getLocale: () => ({ active: 'zh-CN' }),
    subscribe: () => () => {},
  },
  effect: (fn) => { try { fn() } catch { /* 测试环境没有真实生命周期 */ } },
  slots: {
    inject: (owner, fn) => { fn() },
    register: (opts, component) => { registered.push({ opts, component }); return () => {} },
  },
};

__plugin.apply(ctx);

const entry = registered.find((item) => item.opts.name === 'settings.section'
  && item.opts.id === 'llm-gateway-models');
assert.ok(entry, '必须注册 llm-gateway-models 设置分区');
assert.ok(registered.some((item) => item.opts.name === 'settings.section.icon'
  && item.opts.id === 'llm-gateway-models'), '模型映射页必须有侧栏图标');

const SAMPLE = {
  ok: true,
  config: {
    mode: 'mapped',
    parts: ['provider', 'model', 'multiplier', 'limited', 'free', 'level'],
    separator: ' · ',
    mappings: [{
      id: 'm1',
      enabled: true,
      sourceProvider: 'workbuddy',
      sourceModel: 'deepseek-v4.1-flash',
      provider: 'WorkBuddy',
      model: 'DeepSeek V4.1 Flash',
      alias: 'buddy/v41-flash',
      multiplier: 0.5,
      limited: true,
      limitedUntil: '2099-12-31',
      free: false,
      level: 'L2',
    }],
  },
  available: [
    { id: 'deepseek/deepseek-chat', provider: 'deepseek-official', model: 'deepseek-chat', name: 'DeepSeek Chat', group: 'deepseek' },
    { id: 'buddy/deepseek-v4.1-flash', provider: 'workbuddy', model: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', group: 'buddy' },
    { id: 'buddy/hy4flash', provider: 'workbuddy', model: 'hy4flash', name: 'Hy4 Flash', group: 'buddy' },
  ],
  effective: [{
    id: 'buddy/v41-flash',
    provider: 'workbuddy',
    model: 'deepseek-v4.1-flash',
    name: 'WorkBuddy · DeepSeek V4.1 Flash · 0.5× · 限时至 2099-12-31 · L2',
    group: 'buddy',
    mapped: true,
    multiplier: 0.5,
    limited: true,
    limitedActive: true,
    free: false,
    level: 'L2',
  }],
  errors: [],
};

globalThis.fetch = async (url) => {
  if (String(url).endsWith('/models')) {
    return { ok: true, json: async () => SAMPLE };
  }
  return { ok: true, json: async () => ({ ok: true }) };
};

const root = entry.component(undefined);
assert.ok(root && typeof root.type === 'function', '映射页必须是一个组件');
const Page = root.type;

// 第一次渲染：加载中分支。
Page(root.props);
assert.equal(effects.length > 0, true, '页面应当注册加载 effect');

// 跑 effect → 等 fetch 落地 → 再渲染。
for (const fn of effects.splice(0)) fn();
await new Promise((resolve) => setTimeout(resolve, 20));
hookIndex = 0;
const loaded = Page(root.props);
assert.ok(loaded && loaded.type === 'div', '加载完成后应当返回页面主体');
assert.match(String(loaded.props.className), /lg-card/);

const textOf = (node) => {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node !== 'object') return '';
  return textOf(node.props?.children);
};

/**
 * 展开函数型子组件（MappingCard / MapSelect / MapInput / Toggle）。
 *
 * 极简桩默认只渲染页面主体；但两级选择器的 label、选项和映射卡片都在子组件里。
 * 每个子组件用一份隔离的 hook 状态渲染一次，只为了验证「真实组件树能画出来」，
 * 不参与页面级的状态更新。
 */
function expand(node) {
  if (Array.isArray(node)) return node.map(expand);
  if (node === null || typeof node !== 'object') return node;
  if (typeof node.type === 'function') {
    const saved = { hookIndex, states, effects };
    hookIndex = 0;
    states = [];
    effects = [];
    let rendered;
    try {
      rendered = node.type(node.props ?? {});
    } finally {
      hookIndex = saved.hookIndex;
      states = saved.states;
      effects = saved.effects;
    }
    return expand(rendered);
  }
  if (node.props?.children !== undefined) {
    return { ...node, props: { ...node.props, children: expand(node.props.children) } };
  }
  return node;
}

const find = (node, predicate, acc = []) => {
  if (node === null || node === undefined) return acc;
  if (Array.isArray(node)) { node.forEach((child) => find(child, predicate, acc)); return acc; }
  if (typeof node !== 'object') return acc;
  if (predicate(node)) acc.push(node);
  find(node.props?.children, predicate, acc);
  return acc;
};

const collapsed = expand(loaded);
const initialText = textOf(collapsed);
for (const expected of [
  '模型映射',
  '对外展示名结构',
  '导出方式',
  '只导出启用的映射',
  '对外 ID 使用对外名称',
  '映射列表',
  '快捷目录',
  '全部展开',
  '全部收起',
  '提供商',
  '模型',
  '调用 ID',
  'WorkBuddy · DeepSeek V4.1 Flash · 0.5× · 限时至 2099-12-31 · L2',
  'buddy/v41-flash',
  '保存映射',
]) {
  assert.ok(initialText.includes(expected), `模型映射页缺少文案：${expected}`);
}

// 只导出映射的模型：旧的「全部模型 + 映射覆盖」开关必须消失。
assert.ok(!initialText.includes('全部模型 + 映射覆盖'), '不应再提供导出全部模型的开关');

// 已添加的卡片默认收起：只露出紧凑标题 + 摘要，不能把整张表单都铺开。
assert.ok(!initialText.includes('对外模型 ID'), '默认收起的卡片不应渲染完整表单');
const nav = find(collapsed, (node) => node.type === 'nav'
  && String(node.props?.className ?? '').includes('lg-map-nav'))[0];
assert.ok(nav, '映射列表必须有左侧快捷目录');
const displayName = 'WorkBuddy · DeepSeek V4.1 Flash · 0.5× · 限时至 2099-12-31 · L2';
const navButton = find(nav, (node) => node.type === 'button'
  && textOf(node) === displayName)[0];
assert.ok(navButton, '快捷目录的条目名称必须是对外名称');

// 点目录：展开对应卡片。这里直接调用 React 元素上的 onClick，走页面真实的
// setExpandedIds 更新路径，然后按同样的 props 重新渲染一次。
navButton.props.onClick();
hookIndex = 0;
const afterNav = expand(Page(root.props));
const afterNavText = textOf(afterNav);
assert.ok(afterNavText.includes('对外模型 ID'), '点快捷目录后目标卡片必须展开');
assert.ok(afterNavText.includes('收起'), '展开后的卡片要有收起按钮');
assert.ok(afterNavText.includes('提供商标识'), '展开后才显示完整的映射字段');

const selects = [];
find(afterNav, (node) => node.type === 'select', selects);
const flatten = (value) => {
  if (Array.isArray(value)) return value.flatMap(flatten);
  return value === null || value === undefined ? [] : [value];
};
const selectInfo = selects.map((select) => ({
  value: select.props.value,
  disabled: select.props.disabled,
  options: flatten(select.props.children)
    .filter((child) => child && typeof child === 'object' && child.type === 'option')
    .map((option) => option.props.value),
}));

// 添加区：提供商 → 模型的两级下拉。
const addProviderSelect = selectInfo.find((select) => select.value === 'deepseek-official');
assert.ok(addProviderSelect, '添加区应当默认选中第一个提供商');
assert.ok(addProviderSelect.options.includes('deepseek-official'));
assert.ok(addProviderSelect.options.includes('workbuddy'));
const addModelSelect = selectInfo.find((select) => select.value === 'deepseek-chat');
assert.ok(addModelSelect, '添加区的模型下拉应当默认选中该提供商下的第一个模型');
assert.deepEqual(
  addModelSelect.options.filter(Boolean),
  ['deepseek-chat'],
  '添加区的模型下拉只能出现当前提供商下的模型',
);

// 展开后的映射卡片：来源提供商 / 模型也是两级联动，且当前取值正确。
const cardProviderSelect = selectInfo.find((select) => select.value === 'workbuddy');
assert.ok(cardProviderSelect, '映射卡片应当有提供商下拉');
assert.ok(cardProviderSelect.options.includes('deepseek-official'));
const cardModelSelect = selectInfo.find((select) => select.value === 'deepseek-v4.1-flash');
assert.ok(cardModelSelect, '映射卡片应当有模型下拉');
assert.deepEqual(
  cardModelSelect.options.filter(Boolean).sort(),
  ['deepseek-v4.1-flash', 'hy4flash'].sort(),
  '映射卡片的模型下拉只能出现当前提供商下的模型',
);

// 收起按钮 → 卡片回到紧凑态。
const collapseButton = find(afterNav, (node) => node.type === 'button'
  && textOf(node) === '收起')[0];
assert.ok(collapseButton, '展开后的卡片必须有收起按钮');
collapseButton.props.onClick();
hookIndex = 0;
const recollapsed = expand(Page(root.props));
assert.ok(!textOf(recollapsed).includes('对外模型 ID'), '点收起后不该再渲染完整表单');

// 卡片标题上的展开按钮也能重新打开。
const expandButton = find(recollapsed, (node) => node.type === 'button'
  && textOf(node) === '展开')[0];
assert.ok(expandButton, '收起的卡片必须有展开按钮');
expandButton.props.onClick();
hookIndex = 0;
const reopened = expand(Page(root.props));
assert.ok(textOf(reopened).includes('对外模型 ID'), '点展开后应重新显示完整表单');

console.log('✓ 模型映射页加载、折叠/展开、快捷目录、提供商→模型两级选择渲染通过');
