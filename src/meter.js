import { requireThat } from './contracts.js';

const modelName = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(value);
const fields = (item, names) => item && typeof item === 'object' && !Array.isArray(item)
  && names.length === Object.keys(item).length && names.every(key => Object.hasOwn(item, key));
const counts = ['input_tokens', 'cached_input_tokens', 'output_tokens'];

// Decimal USD per million tokens, represented as integer picodollars per token.
// Keep exact integer accumulation until presenting a USD number.
function rate(value) {
  requireThat(typeof value === 'number' && value >= 0 && value <= 1_000_000
    && /^\d+(\.\d{1,6})?$/.test(String(value)), 'Invalid USD rate');
  return BigInt(Math.round(value * 1_000_000));
}

export function validatePrices(prices) {
  if (prices === null) return;
  requireThat(fields(prices, ['date', 'usd_per_million']) && typeof prices.date === 'string' && /^\d{4}-\d\d-\d\d$/.test(prices.date)
    && new Date(prices.date).toISOString().slice(0, 10) === prices.date, 'Invalid pricing snapshot');
  const models = prices.usd_per_million;
  requireThat(models && typeof models === 'object' && !Array.isArray(models)
    && Object.keys(models).length > 0 && Object.keys(models).length <= 128, 'Expected model rates');
  for (const [model, rates] of Object.entries(models)) {
    requireThat(modelName(model) && fields(rates, ['input', 'cached_input', 'output']), 'Invalid model pricing');
    for (const value of Object.values(rates)) rate(value);
  }
}

export function validateUsage(calls) {
  requireThat(Array.isArray(calls) && calls.length <= 256, 'Expected an array of model calls');
  for (const call of calls) {
    requireThat(fields(call, ['model', ...counts]) && modelName(call.model)
      && counts.every(name => Number.isSafeInteger(call[name]) && call[name] >= 0 && call[name] <= 1e9)
      && call.cached_input_tokens <= call.input_tokens, 'Invalid model usage');
  }
  return calls;
}

export function createMeter(prices) {
  validatePrices(prices);
  const rates = prices?.usd_per_million;
  const tokens = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
  let amount = 0n, missing = false, unpriced = false, reports = 0;
  return {
    add(calls) {
      if (calls === undefined) missing = true;
      else {
        reports++;
        for (const call of validateUsage(calls)) {
          for (const name of counts) tokens[name] += call[name];
          if (!rates || !Object.hasOwn(rates, call.model)) { unpriced = true; continue; }
          const price = rates[call.model];
          amount += BigInt(call.input_tokens - call.cached_input_tokens) * rate(price.input)
            + BigInt(call.cached_input_tokens) * rate(price.cached_input) + BigInt(call.output_tokens) * rate(price.output);
        }
      }
      return missing || unpriced ? null : Number(amount) / 1e12;
    },
    summary(pending) {
      const incomplete = missing || !reports || pending;
      return { source: 'agent-reported', ...(incomplete ? { input_tokens: null, cached_input_tokens: null, output_tokens: null } : tokens),
        api_equivalent_usd: incomplete || unpriced ? null : Number(amount) / 1e12,
        reason: incomplete ? 'Incomplete agent usage' : unpriced ? 'Missing model rate' : null };
    },
  };
}
