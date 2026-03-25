'use strict';
/**
 * Experiment 03 — Baseline comparison.
 *
 * Compares three matching strategies under identical conditions:
 *   A. Full engine (exact + temporal)  — the proposed approach
 *   B. Temporal-only (no exact identifiers)
 *   C. Exact-only (no temporal fallback)
 *
 * Quantifies the value of dual-strategy matching.
 */
const fs = require('fs');
const path = require('path');
const { SeededRandom } = require('../src/prng');
const { generateEventStreams } = require('../src/generator');
const { runCorroboration } = require('../src/engine');
const { computeMetrics, ci95 } = require('../src/metrics');

const CONFIG = {
  totalEvents: 200,
  workdayHours: 8,
  et5Min: 15, et5Max: 20,
  webhookDropRate: 0.05,
  webhookDelayRate: 0.10,
  webhookDelayMaxMs: 60000,
  webhookDuplicateRate: 0.02,
};

const STRATEGIES = [
  { name: 'full',          useExactMatch: true,  useTemporalMatch: true  },
  { name: 'temporal_only', useExactMatch: false, useTemporalMatch: true  },
  { name: 'exact_only',    useExactMatch: true,  useTemporalMatch: false },
];

const NUM_RUNS = 50;

function main() {
  console.log('=== Experiment 03: Baseline Comparison ===\n');

  const allResults = {};
  for (const s of STRATEGIES) allResults[s.name] = { precision: [], recall: [], f1: [], records: [] };

  for (let run = 0; run < NUM_RUNS; run++) {
    const rng = new SeededRandom(`baseline-run-${run}`);
    const streams = generateEventStreams(rng, CONFIG);

    for (const strategy of STRATEGIES) {
      const results = runCorroboration(streams.platformEvents, streams.agentEvents, {
        temporalWindowBeforeMs: 30000,
        temporalWindowAfterMs: 300000,
        useExactMatch: strategy.useExactMatch,
        useTemporalMatch: strategy.useTemporalMatch,
      });
      const m = computeMetrics(results, streams.et5Violations, streams.webhookIssues);
      allResults[strategy.name].precision.push(m.et5.precision);
      allResults[strategy.name].recall.push(m.et5.recall);
      allResults[strategy.name].f1.push(m.et5.f1);
      allResults[strategy.name].records.push(m.total_records);
    }
  }

  // Print comparison table
  console.log(`Strategy          | Precision (95% CI)       | Recall (95% CI)          | F1 (95% CI)`);
  console.log(`${'—'.repeat(95)}`);

  const summary = {};
  for (const s of STRATEGIES) {
    const d = allResults[s.name];
    const p = ci95(d.precision);
    const r = ci95(d.recall);
    const f = ci95(d.f1);
    summary[s.name] = { precision: p, recall: r, f1: f };

    console.log(
      `${s.name.padEnd(18)}| ` +
      `${p.mean.toFixed(4)} [${p.ci_low.toFixed(4)}, ${p.ci_high.toFixed(4)}] | ` +
      `${r.mean.toFixed(4)} [${r.ci_low.toFixed(4)}, ${r.ci_high.toFixed(4)}] | ` +
      `${f.mean.toFixed(4)} [${f.ci_low.toFixed(4)}, ${f.ci_high.toFixed(4)}]`
    );
  }

  // Write results
  const output = {
    experiment: '03-baseline',
    num_runs: NUM_RUNS,
    strategies: STRATEGIES.map(s => s.name),
    summary,
    raw: allResults,
    generated_at: new Date().toISOString(),
  };
  const outPath = path.join(__dirname, '..', 'results', '03-baseline.json');
  fs.writeFileSync(outPath, JSON.stringify(output, null, 2));
  console.log(`\nResults: ${outPath}`);
}

main();
