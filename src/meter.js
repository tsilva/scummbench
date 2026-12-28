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
  const keys = ['input', 'cached_input', 'output'];
  function checkRates(rates, allowPriority) {
    const expected = [...keys];
    if (rates?.long_context) expected.push('long_context');
    if (allowPriority && rates?.priority) expected.push('priority');
    requireThat(fields(rates, expected), 'Invalid model pricing');
    for (const key of keys) rate(rates[key]);
    if (rates.long_context) {
      requireThat(fields(rates.long_context, keys), 'Invalid long-context pricing');
      for (const key of keys) rate(rates.long_context[key]);
    }
    if (rates.priority) checkRates(rates.priority, false);
  }
  for (const [model, rates] of Object.entries(models)) {
    requireThat(modelName(model), 'Invalid model pricing');
    checkRates(rates, true);
  }
}

export function validateUsage(calls) {
  requireThat(Array.isArray(calls) && calls.length <= 256, 'Expected an array of model calls');
  for (const call of calls) {
    const tier = call?.service_tier;
    requireThat((tier === undefined || ['standard', 'priority', 'unknown'].includes(tier))
      && fields(call, ['model', ...counts, ...(tier ? ['service_tier'] : [])]) && modelName(call.model)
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
          const standard = rates[call.model];
          let price = call.service_tier === 'priority' ? standard.priority : standard;
          if (!price || call.service_tier === 'unknown') { unpriced = true; continue; }
          if (price.long_context && call.input_tokens > 272000) price = price.long_context;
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

// A new automatic start carries the previous session's final delta.
// Crashes and unexpected disconnections cannot prove final coverage.
export function interactiveSummary(meter, run, reason) {
  return meter.summary(reason !== 'session_closed' && !(run.usage_reporting && ['new_session', 'terminal'].includes(reason)));
}

// Cached inputs are already included in input_tokens.
export function totalTokens(usage) {
  const valid = n => Number.isSafeInteger(n) && n >= 0;
  if (!valid(usage?.input_tokens) || !valid(usage.output_tokens)) return null;
  const total = usage.input_tokens + usage.output_tokens;
  return valid(total) ? total : null;
}

// Same order as the sanitized replay usage triples.
export function tokenBreakdown(usage) {
  if (totalTokens(usage) == null || !Number.isSafeInteger(usage.cached_input_tokens)
    || usage.cached_input_tokens < 0 || usage.cached_input_tokens > usage.input_tokens) return null;
  return counts.map(key => usage[key]);
}
