export const DEFAULT_CONTENT_GUARD_CONFIG = Object.freeze({
  enabled: false, stripUrls: false, forbiddenPatterns: [], requiredSuffix: '', requiredTags: [], maxTags: 0,
});

const list = (value) => Array.isArray(value)
  ? value.filter((item) => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
  : [];
const tagList = (value) => list(Array.isArray(value) ? value : String(value || '').split(/[\s,，#]+/))
  .flatMap((tag) => tag.split(/[\s,，#]+/)).filter(Boolean);

export function normalizeGuardConfig(raw = {}) {
  const config = raw && typeof raw === 'object' ? raw : {};
  const requiredTags = [...new Set(tagList(config.requiredTags))];
  const maxTags = Number.isInteger(config.maxTags) && config.maxTags > 0 ? config.maxTags : 0;
  if (maxTags && requiredTags.length > maxTags) throw new Error('必带标签数量超过标签上限');
  return {
    enabled: config.enabled === true,
    stripUrls: config.stripUrls === true,
    forbiddenPatterns: list(config.forbiddenPatterns),
    requiredSuffix: typeof config.requiredSuffix === 'string' ? config.requiredSuffix.trim() : '',
    requiredTags,
    maxTags,
  };
}

export function sanitizeContent(content, rawConfig) {
  const config = normalizeGuardConfig(rawConfig);
  if (!config.enabled) return { ...content };
  const clean = (value) => {
    let text = String(value ?? '');
    if (config.stripUrls) text = text.replace(/\b(?:https?:\/\/|www\.)[^\s<>，。！？；]+/gi, '');
    for (const pattern of config.forbiddenPatterns) text = text.split(pattern).join('');
    return text.replace(/[ \t]{2,}/g, ' ').trim();
  };
  const appendSuffix = (value) => {
    const text = clean(value);
    const suffix = clean(config.requiredSuffix);
    return !suffix || text.endsWith(suffix) ? text : [text, suffix].filter(Boolean).join(' ');
  };
  const tags = [...new Set([...config.requiredTags, ...tagList(content.tags)].flatMap((tag) => tagList(clean(tag))))];
  return {
    ...content,
    title: appendSuffix(content.title),
    description: appendSuffix(content.description),
    shortTitle: clean(content.shortTitle),
    tags: config.maxTags ? tags.slice(0, config.maxTags) : tags,
  };
}
