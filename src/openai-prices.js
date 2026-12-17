// https://developers.openai.com/api/docs/pricing (USD per million, 2026-12-17).
// Standard, then priority if published. Each row is input, cached input, output,
// followed by the same three rates above 272,000 input tokens when applicable.
const rows = {
  'gpt-6.3-astra': [[8, 0.4, 40, 16, 0.8, 60], [16, 0.8, 80, 32, 1.6, 120]],
  'gpt-6.2-sol': [[2, 0.1, 10, 4, 0.2, 15], [4, 0.2, 20, 8, 0.4, 30]],
  'gpt-6.1-terra': [[1, 0.05, 5, 2, 0.1, 7.5], [2, 0.1, 10, 4, 0.2, 15]],
  'gpt-6-luna': [[0.1, 0.01, 0.5, 0.2, 0.02, 0.75], [0.2, 0.02, 1, 0.4, 0.04, 1.5]],
  'gpt-6.2-astra': [[8, 0.4, 40, 16, 0.8, 60], [16, 0.8, 80, 32, 1.6, 120]],
  'gpt-6-astra': [[10, 1, 50, 20, 2, 75], [20, 2, 100, 40, 4, 150]],
  'gpt-6.1-sol': [[2, 0.1, 10, 4, 0.2, 15], [4, 0.2, 20, 8, 0.4, 30]],
  'gpt-6-sol': [[2, 0.2, 10, 4, 0.4, 15], [4, 0.4, 20, 8, 0.8, 30]],
  'gpt-5.6-sol': [[5, 0.5, 30, 10, 1, 45], [10, 1, 60, 20, 2, 90]],
  'gpt-5.6-terra': [[2, 0.2, 12, 4, 0.4, 18], [4, 0.4, 24, 8, 0.8, 36]],
  'gpt-5.6-luna': [[0.2, 0.02, 1.2, 0.4, 0.04, 1.8], [0.4, 0.04, 2.4, 0.8, 0.08, 3.6]],
  'gpt-5.5': [[5, 0.5, 30, 10, 1, 45]],
  'gpt-5.4': [[2.5, 0.25, 15, 5, 0.5, 22.5]],
  'gpt-5.4-mini': [[0.75, 0.075, 4.5], [1.5, 0.15, 9]],
  'gpt-5.4-nano': [[0.2, 0.02, 1.25]],
  'gpt-5.2': [[1.75, 0.175, 14], [3.5, 0.35, 28]],
  'gpt-5.1': [[1.25, 0.125, 10], [2.5, 0.25, 20]],
  'gpt-4.1': [[2, 0.5, 8], [3.5, 0.875, 14]],
  'gpt-4.1-mini': [[0.4, 0.1, 1.6], [0.7, 0.175, 2.8]],
  'gpt-4o': [[2.5, 1.25, 10], [4.25, 2.125, 17]],
  'gpt-4o-mini': [[0.15, 0.075, 0.6], [0.25, 0.125, 1]],
};

function rates([input, cached_input, output, ...long]) {
  return { input, cached_input, output, ...(long.length && { long_context: rates(long) }) };
}

export const openaiPrices = {
  date: '2026-12-17',
  usd_per_million: Object.fromEntries(Object.entries(rows).map(([name, [standard, priority]]) =>
    [name, { ...rates(standard), ...(priority && { priority: rates(priority) }) }])),
};
