// Frozen Vivic Core cli/src/pricing.ts (2026-11-16), USD per million tokens.
// providers/openai.ts selects these providers by the actual endpoint hostname.
const openaiMini = { input: 0.15, output: 0.6, cached_input: 0.075 };
const openai41Mini = { input: 0.4, output: 1.6, cached_input: 0.1 };
const defaults = new Map([
  ['api.openai.com', new Map([
    ['gpt-4o-mini', openaiMini], ['gpt-4o-mini-2024-07-18', openaiMini],
    ['gpt-4.1-mini', openai41Mini], ['gpt-4.1-mini-2025-04-14', openai41Mini],
  ])],
  ['api.deepseek.com', new Map([
    ['deepseek-flash', { input: 0.3, output: 1.2, cached_input: 0.006 }],
    ['deepseek-v4-pro', { input: 1.32, output: 3.96, cached_input: 0.044 }],
  ])],
]);

export function legacyPrice(model, configured = {}) {
  // Even an unusable override shadows the old built-in price.
  const custom = Object.hasOwn(configured, model.model);
  const price = custom ? configured[model.model] : defaults.get(new URL(model.baseUrl).hostname)?.get(model.model);
  if (!price) return {};
  const { input, output, currency = 'USD' } = price;
  const cacheRead = price.cached_input ?? input;
  if (![input, output, cacheRead].every((n) => Number.isFinite(n) && n >= 0) || !['CNY', 'USD'].includes(currency))
    return { reason: '旧版没有有效单价，仅备份价格设置' };
  if (currency === 'CNY') return { currency, reason: '人民币单价无法用于新系统的美元估算，请核对计价后手动配置' };
  return { cost: { input, output, cacheRead, cacheWrite: input }, custom };
}
