/**
 * 模型映射层（纯函数，无 IO）。
 *
 * 目标：不改动 DSH 的上游 provider/model 调用方式，只在网关对外目录上做一层
 * 可配置的投影：
 *   - 决定哪些模型对外可见；
 *   - 给一个来源模型配置多条映射（不同 ID / 名称 / 价格标签）；
 *   - 用「提供商 · 模型名称 · 倍率 · 限时 · 免费 · 等级」生成展示名。
 *
 * 调用 ID（publicId / alias）和展示名是两件事：
 *   - 调用 ID 必须稳定、唯一，客户端拿它发 model 字段；
 *   - 展示名只给人看，可以带倍率、限时、免费、等级等标签。
 *
 * 该模块同时被 Host 与测试引用，客户端里有一份同构的展示名渲染实现
 * （client.js 不能 import Host 模块）。改动命名规则时两边必须一起改。
 */

export const MODEL_MAP_VERSION = 1;
/**
 * 对外只有一种模式：只导出启用的映射。未映射的 DSH 模型一律不对外提供。
 * mode 字段保留在配置里只为兼容旧文件；读配置时会被强制改回 mapped。
 */
export const MODEL_MAP_MODES = ['mapped'];
export const NAME_PART_KEYS = ['provider', 'model', 'multiplier', 'limited', 'free', 'level'];
export const DEFAULT_NAME_PARTS = [...NAME_PART_KEYS];
export const DEFAULT_SEPARATOR = ' · ';
export const MAX_MULTIPLIER = 1000;

const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/u;

const cleanText = (value, maxLength) => {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLength);
};

/** 调用 ID 去掉控制字符和所有空白；斜杠保留（openai 客户端允许）。 */
export function normalizeAlias(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    .trim()
    .replace(/\s+/gu, '-')
    .replace(/^\/+|\/+$/gu, '')
    .slice(0, 240);
}

/** 一位映射的收敛。缺 sourceProvider/sourceModel 的脏条目直接丢弃。 */
function normalizeMapping(raw, index) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const sourceProvider = cleanText(raw.sourceProvider, 200);
  const sourceModel = cleanText(raw.sourceModel, 300);
  if (sourceProvider === '' || sourceModel === '') return null;

  const numericMultiplier = Number(raw.multiplier);
  const multiplier = Number.isFinite(numericMultiplier)
    ? Math.min(MAX_MULTIPLIER, Math.max(0, numericMultiplier))
    : 1;
  const rawLimitedUntil = cleanText(raw.limitedUntil, 10);
  const limited = raw.limited === true;
  const limitedUntil = DATE_SHAPE.test(rawLimitedUntil) ? rawLimitedUntil : '';

  return {
    id: cleanText(raw.id, 100) || `mapping-${index + 1}`,
    enabled: raw.enabled !== false,
    sourceProvider,
    sourceModel,
    provider: cleanText(raw.provider, 120) || sourceProvider,
    model: cleanText(raw.model, 240) || sourceModel,
    alias: normalizeAlias(raw.alias),
    multiplier,
    limited,
    limitedUntil,
    free: raw.free === true,
    level: cleanText(raw.level, 32),
  };
}

/** 整份映射配置的收敛。空/损坏配置回落到默认值，不让网关起不来。 */
export function normalizeModelMap(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  // 硬性约束：不再接受 all 模式。旧配置里的 "all" 也会被纠正成 mapped，
  // 否则用户升级后仍会把未映射的 DSH 模型全部暴露出去。
  const mode = 'mapped';

  const parts = [];
  if (Array.isArray(source.parts)) {
    for (const part of source.parts) {
      if (NAME_PART_KEYS.includes(part) && !parts.includes(part)) parts.push(part);
    }
  } else {
    parts.push(...DEFAULT_NAME_PARTS);
  }

  const separator = typeof source.separator === 'string' && source.separator.length <= 12
    ? source.separator
    : DEFAULT_SEPARATOR;

  const mappings = [];
  const seenIds = new Set();
  const list = Array.isArray(source.mappings) ? source.mappings : [];
  for (let index = 0; index < list.length; index += 1) {
    const mapping = normalizeMapping(list[index], index);
    if (mapping === null) continue;
    // React 的 key 与 API 的补丁定位都依赖 id 唯一。
    let id = mapping.id;
    let suffix = 2;
    while (seenIds.has(id)) {
      id = `${mapping.id}-${suffix}`;
      suffix += 1;
    }
    mapping.id = id;
    seenIds.add(id);
    mappings.push(mapping);
  }

  return {
    version: MODEL_MAP_VERSION,
    mode,
    // 对外调用 ID 直接使用展示名（全部映射共用）。默认关闭，沿用 alias / 原 ID。
    idFollowsName: source.idFollowsName === true,
    parts,
    separator,
    mappings,
  };
}

/** 多到毫秒的时钟参数只用于测试；生产环境传 Date.now() 即可。 */
export function todayStamp(now = Date.now()) {
  const date = new Date(now);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 限时是否仍然有效：只写了布尔值就没有过期日；写了日期就按自然日比较。 */
export function limitedIsActive(mapping, now = Date.now()) {
  if (mapping?.limited !== true) return false;
  if (typeof mapping.limitedUntil === 'string' && DATE_SHAPE.test(mapping.limitedUntil)) {
    return mapping.limitedUntil >= todayStamp(now);
  }
  return true;
}

export function multiplierText(mapping) {
  const number = Number(mapping?.multiplier);
  if (!Number.isFinite(number)) return '';
  return `${Number(number.toFixed(4))}×`;
}

/**
 * 展示名。片段由 config.parts 决定，顺序就是数组顺序；空片段会被跳过。
 * 免费时倍率片段自动省略，避免出现「免费 · 1×」这种自相矛盾的名字。
 */
export function renderDisplayName(mapping, config, now = Date.now()) {
  if (mapping === null || typeof mapping !== 'object') return '';
  const parts = Array.isArray(config?.parts) ? config.parts : DEFAULT_NAME_PARTS;
  const segments = [];
  for (const part of parts) {
    if (part === 'provider') segments.push(mapping.provider ?? '');
    else if (part === 'model') segments.push(mapping.model ?? '');
    else if (part === 'multiplier') {
      if (mapping.free !== true) segments.push(multiplierText(mapping));
    } else if (part === 'limited') {
      if (limitedIsActive(mapping, now)) {
        segments.push(mapping.limitedUntil ? `限时至 ${mapping.limitedUntil}` : '限时');
      }
    } else if (part === 'free') {
      if (mapping.free === true) segments.push('免费');
    } else if (part === 'level') {
      segments.push(mapping.level ?? '');
    }
  }
  const separator = typeof config?.separator === 'string' ? config.separator : DEFAULT_SEPARATOR;
  const composed = segments.filter((part) => typeof part === 'string' && part.trim() !== '').join(separator);
  return composed || mapping.model || mapping.sourceModel || '';
}

const sourceKey = (provider, model) => `${provider}\u0000${model}`;

/** 单条映射最终使用的对外调用 ID。 */
export function exposedIdFor(mapping, config, basePublicId, now = Date.now()) {
  if (config?.idFollowsName === true) {
    const composed = renderDisplayName(mapping, config, now);
    if (composed !== '') return composed;
  }
  return mapping.alias !== '' ? mapping.alias : basePublicId;
}

function mappedEntry(base, mapping, config, now) {
  const displayName = renderDisplayName(mapping, config, now);
  return {
    ...base,
    // 真实调用仍走 base.provider / base.model，只有对外 ID 与展示名被覆盖。
    publicId: exposedIdFor(mapping, config, base.publicId, now),
    basePublicId: base.publicId,
    name: displayName,
    rawName: base.name,
    displayName,
    mapped: true,
    mappingId: mapping.id,
    mapping: {
      id: mapping.id,
      provider: mapping.provider,
      model: mapping.model,
      multiplier: mapping.multiplier,
      limited: mapping.limited,
      limitedActive: limitedIsActive(mapping, now),
      limitedUntil: mapping.limitedUntil,
      free: mapping.free,
      level: mapping.level,
    },
  };
}

/**
 * 把 DSH 的真实目录投影成对外目录。
 *
 * **只导出启用的映射**：每个映射的来源必须在当前 DSH 目录里，否则跳过；
 * 未映射的模型不会出现在结果里。一个来源可以有多条映射，导出多个不同
 * ID / 价格 / 等级的条目。
 *
 * @param {object[]} baseEntries 网关 loadModels() 生成的内部条目
 * @param {object} rawConfig 映射配置（未收敛也可以）
 * @param {number} now 测试用时钟
 * @returns {{config: object, entries: object[], used: number, skipped: number}}
 */
export function buildMappedCatalog(baseEntries, rawConfig, now = Date.now()) {
  const config = normalizeModelMap(rawConfig);
  const bases = Array.isArray(baseEntries)
    ? baseEntries.filter((entry) => entry !== null && typeof entry === 'object')
    : [];

  const bySource = new Map();
  for (const mapping of config.mappings) {
    if (!mapping.enabled) continue;
    const key = sourceKey(mapping.sourceProvider, mapping.sourceModel);
    if (!bySource.has(key)) bySource.set(key, []);
    bySource.get(key).push(mapping);
  }

  const entries = [];
  const used = new Set();
  for (const base of bases) {
    const list = bySource.get(sourceKey(base.provider, base.model)) ?? [];
    // list 为空 = 这个 DSH 模型没有映射，不对外提供。这里没有 all 模式分支。
    for (const mapping of list) {
      entries.push(mappedEntry(base, mapping, config, now));
      used.add(mapping.id);
    }
  }

  const enabledCount = config.mappings.filter((mapping) => mapping.enabled).length;
  return {
    config,
    entries,
    used: used.size,
    // 启用了但来源不在当前 DSH 目录里：保持配置不丢，界面会提示。
    skipped: Math.max(0, enabledCount - used.size),
  };
}

/**
 * 校验映射导出的对外 ID 是否冲突。只检查会真正导出的映射；原始 DSH 目录里
 * 的重名 ID 不再参与，因为未映射的模型根本不对外。来源模型缺失只算警告，
 * 不算错误（provider 可能暂时关闭，映射配置不能因此丢）。
 *
 * @returns {{code: string, alias: string}[]}
 */
export function validateModelMap(rawConfig, baseEntries = []) {
  const config = normalizeModelMap(rawConfig);
  const bases = Array.isArray(baseEntries)
    ? baseEntries.filter((entry) => entry !== null && typeof entry === 'object')
    : [];
  const bySource = new Map();
  for (const mapping of config.mappings) {
    if (!mapping.enabled) continue;
    const key = sourceKey(mapping.sourceProvider, mapping.sourceModel);
    if (!bySource.has(key)) bySource.set(key, []);
    bySource.get(key).push(mapping);
  }

  const counts = new Map();
  for (const base of bases) {
    const list = bySource.get(sourceKey(base.provider, base.model)) ?? [];
    for (const mapping of list) {
      const id = exposedIdFor(mapping, config, base.publicId);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }

  const errors = [];
  for (const [alias, count] of counts) {
    if (count > 1) errors.push({ code: 'duplicate-alias', alias });
  }
  return errors;
}

/**
 * 映射配置中引用了但当前目录里不存在的来源。只用于界面提示，不阻止保存。
 */
export function missingSources(rawConfig, baseEntries = []) {
  const config = normalizeModelMap(rawConfig);
  const bases = Array.isArray(baseEntries) ? baseEntries : [];
  const known = new Set(bases.map((entry) => sourceKey(entry.provider, entry.model)));
  const out = [];
  for (const mapping of config.mappings) {
    if (!mapping.enabled) continue;
    if (!known.has(sourceKey(mapping.sourceProvider, mapping.sourceModel))) {
      out.push(mapping.id);
    }
  }
  return out;
}
