'use strict';
/**
 * Experiment 04 — Multi-run with confidence intervals.
 *
 * Runs the full corroboration engine 100 times with different seeds.
 * Reports mean ± std and 95% CI for all metrics.
 * Reports mean, std, and 95% CI for all detection metrics.
 */
const fs = require('fs');
const path = require('path');
const { SeededRandom } = require('../src/prng');
const { generateEventStreams } = require('../src/generator');
const { runCorroboration } = require('../src/engine');
const { computeMetrics, ci95, round4 } = require('../src/metrics');

const CONFIG = {
  totalEvents: 200,
  workdayHours: 8,
  et5Min: 15, et5Max: 20,
  webhookDropRate: 0.05,
  webhookDelayRate: 0.10,
  webhookDelayMaxMs: 60000,
  webhookDuplicateRate: 0.02,
};

const NUM_RUNS = 100;

function main() {
  console.log('=== Experiment 04: Multi-Run Statistical Analysis ===\n');
  console.log(`Running ${NUM_RUNS} iterations...\n`);

  const allMetrics = {
    total_records: [], et5_injected: [],
    precision: [], recall: [], f1: [],
    tp: [], fp: [], fn: [],
    exact_matches: [], temporal_matches: [], divergent: [],
    matched_pct: [], divergent_pct: [], agent_only_pct: [], platform_only_pct: [],
    webhook_dropped: [], webhook_delayed: [],
  };

  for (let run = 0; run < NUM_RUNS; run++) {
    const rng = new SeededRandom(`multirun-seed-${run}`);
    const streams = generateEventStreams(rng, CONFIG);
    const results = runCorroboration(streams.platformEvents, streams.agentEvents);
    const m = computeMetrics(results, streams.et5Violations, streams.webhookIssues);

    allMetrics.total_records.push(m.total_records);
    allMetrics.et5_injected.push(m.et5.injected);
    allMetrics.precision.push(m.et5.precision);
    allMetrics.recall.push(m.et5.recall);
    allMetrics.f1.push(m.et5.f1);
    allMetrics.tp.push(m.et5.tp);
    allMetrics.fp.push(m.et5.fp);
    allMetrics.fn.push(m.et5.fn);
    allMetrics.exact_matches.push(m.matching.exact);
    allMetrics.temporal_matches.push(m.matching.temporal);
    allMetrics.divergent.push(m.matching.divergent);
    allMetrics.matched_pct.push(m.distribution.MATCHED / m.total_records);
    allMetrics.divergent_pct.push(m.distribution.DIVERGENT / m.total_records);
    allMetrics.agent_only_pct.push(m.distribution.AGENT_ONLY / m.total_records);
    allMetrics.platform_only_pct.push(m.distribution.PLATFORM_ONLY / m.total_records);
    allMetrics.webhook_dropped.push(m.webhook.dropped);
    allMetrics.webhook_delayed.push(m.webhook.delayed);

    if ((run + 1) % 25 === 0) console.log(`  ... completed ${run + 1}/${NUM_RUNS}`);
  }

  // Compute summary statistics
  const summary = {};
  for (const [key, values] of Object.entries(allMetrics)) {
    summary[key] = ci95(values);
  }

  // Print results
  console.log('\n--- Key Metrics (mean ± std, 95% CI) ---\n');
  const keys = ['precision', 'recall', 'f1', 'total_records', 'et5_injected', 'tp', 'fp', 'fn'];
  for (const key of keys) {
    const s = summary[key];
    console.log(`  ${key.padEnd(20)} ${s.mean.toFixed(4)} ± ${s.std.toFixed(4)}  [${s.ci_low.toFixed(4)}, ${s.ci_high.toFixed(4)}]`);
  }

  console.log('\n--- State Distribution (% of total) ---\n');
  for (const key of ['matched_pct', 'divergent_pct', 'agent_only_pct', 'platform_only_pct']) {
    const s = summary[key];
    console.log(`  ${key.padEnd(20)} ${(s.mean * 100).toFixed(1)}% ± ${(s.std * 100).toFixed(1)}%`);
  }

  console.log('\n--- Matching Strategy ---\n');
  for (const key of ['exact_matches', 'temporal_matches']) {
    const s = summary[key];
    console.log(`  ${key.padEnd(20)} ${s.mean.toFixed(1)} ± ${s.std.toFixed(1)}`);
  }

  // Write results
  const output = {
    experiment: '04-multirun',
    num_runs: NUM_RUNS,
    config: CONFIG,
    summary,
    raw: allMetrics,
    generated_at: new Date().toISOString(),
  };
  const outPath = path.join(__dirname, '..', 'results', '04-multirun.json');
  fs.writeFileSync(outPath, JSON.stringify(output, null, 2));

  // Also write CSV of per-run metrics for external analysis
  const csvPath = path.join(__dirname, '..', 'results', '04-multirun.csv');
  const csvHeader = 'run,precision,recall,f1,tp,fp,fn,total_records,et5_injected';
  const csvRows = [];
  for (let i = 0; i < NUM_RUNS; i++) {
    csvRows.push([
      i, allMetrics.precision[i], allMetrics.recall[i], allMetrics.f1[i],
      allMetrics.tp[i], allMetrics.fp[i], allMetrics.fn[i],
      allMetrics.total_records[i], allMetrics.et5_injected[i],
    ].join(','));
  }
  fs.writeFileSync(csvPath, [csvHeader, ...csvRows].join('\n'));

  console.log(`\nResults: ${outPath}`);
  console.log(`         ${csvPath}`);
}

main();
