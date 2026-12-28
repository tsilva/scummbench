const contract = revision => ({
  game_edition: 'Illustrative Queen edition', start: 'Fresh start', track: 'Development example',
  progress_revision: `sample-progress-${revision}`, action_revision: 'sample-submitted-records-1',
  completion_revision: 'sample-ending-1', toolset_revision: `sample-tools-${revision}`,
});
const run = (id, date, actions, percentages, completed = true) => ({
  id, label: `Player ${id}`, date, actions, outcome: completed ? 'completed' : 'stopped',
  completion_verified: completed,
  points: percentages.map(([actions, progress], index) => ({ actions, progress, milestone: index ? `Milestone ${index}` : 'Start' })),
});

// Entirely synthetic. These are not registered playthroughs or model claims.
export const sampleResults = { schema_version: 1, games: [{
  id: 'flight-of-the-amazon-queen', label: 'Flight of the Amazon Queen', benchmarks: [{
    id: 'sample-v2', label: 'Benchmark v2', context: 'Full game · Fresh start', contract: contract('2'), runs: [
      run('r3', '2026-11-09', 380, [[0, 0], [40, 15], [100, 35], [170, 60], [260, 85], [380, 100]]),
      run('r2', '2026-11-05', 540, [[0, 0], [100, 20], [200, 40], [300, 60], [430, 80], [540, 100]]),
      run('r1', '2026-11-01', 600, [[0, 0], [120, 15], [300, 30], [600, 45]], false),
    ],
  }, {
    id: 'sample-v1', label: 'Benchmark v1', context: 'Full game · Fresh start', contract: contract('1'), runs: [
      run('r0', '2026-10-28', 760, [[0, 0], [140, 15], [320, 30], [480, 55], [620, 80], [760, 100]]),
      run('early', '2026-10-24', 800, [[0, 0], [180, 10], [420, 25], [800, 40]], false),
    ],
  }] }, {
    id: 'beneath-a-steel-sky', label: 'Beneath a Steel Sky', benchmarks: [{
      id: 'sample-empty', label: 'Benchmark v1', context: 'Full game · Fresh start', contract: contract('sky-1'), runs: [],
    }],
  }] };

// Kept separate from recorded results and the historical schema fixtures.
export function demoResults() {
  const data = structuredClone(sampleResults);
  const example = [
    ['Codex', '8e03c751', '2026-12-28', '17:04', true, [18200, 12600, 2800],
      [[0, 0, 0, 0], [65, 8, 2, 1], [120, 19, 4, 2], [235, 37, 8, 4], [336, 48, 9, 5], [393, 64, 11, 7], [505, 72, 14, 9], [562, 81, 18, 11], [635, 81, 21, 13]]],
    ['Claude', '51df70ac', '2026-12-28', '15:32', false, [20500, 14800, 3500],
      [[0, 0, 0, 0], [82, 4, 3, 2], [174, 12, 6, 3], [266, 27, 10, 5], [406, 44, 12, 7], [535, 52, 15, 10], [672, 66, 21, 12], [755, 66, 24, 16]]],
    ['Gemini', 'd1af09b2', '2026-12-27', '21:12', false, [13000, 8100, 2000],
      [[0, 0, 0, 0], [145, 6, 2, 1], [203, 15, 5, 3], [380, 24, 9, 4], [454, 32, 12, 5], [592, 40, 13, 7], [680, 40, 15, 8]]],
    ['Codex', '92a33bf6', '2026-12-27', '09:57', false, [24100, 19700, 3900],
      [[0, 0, 0, 0], [108, 3, 4, 2], [299, 11, 9, 5], [497, 14, 15, 9], [566, 21, 18, 11], [701, 29, 25, 16], [793, 29, 28, 18]]]
  ];
  const runs = example.map(([label, id, date, time, live, token_breakdown, samples]) => {
    const points = samples.map(([actions, progress, thousands, api_equivalent_usd]) =>
      ({ actions, progress, tokens: thousands * 1000, api_equivalent_usd }));
    const { actions, tokens, api_equivalent_usd } = points.at(-1);
    return { label, id, date, started_at: date + 'T' + time + ':00Z', live, actions, tokens, token_breakdown, api_equivalent_usd,
      outcome: live ? 'in_progress' : 'stopped', completion_verified: false, points };
  });
  const sky = data.games.find(game => game.id === 'beneath-a-steel-sky');
  sky.benchmarks = [{ id: 'sample-sky', label: 'Sample runs', context: 'Full game · Fresh start',
    contract: { ...contract('sky'), game_edition: 'Illustrative Steel Sky edition' }, runs }];
  return data;
}
