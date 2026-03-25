'use strict';
/**
 * Experiment 02 — Parameter sweep: precision-recall curves + sensitivity analysis.
 *
 * Sweeps across:
 *   - ET5 injection rate: [0.5%, 1%, 2%, 5%, 10%, 15%, 20%]
 *   - Temporal window: [±10s, ±30s, ±60s, ±120s, ±300s]
 *   - Webhook drop rate: [1%, 3%, 5%, 10%, 15%]
 *
 * Produces CSV for plotting PR curves and sensitivity heatmaps.
 */
const fs = require('fs');
const path = require('path');
const { SeededRandom } = require('../src/prng');
const { generateEventStreams } = require('../src/generator');
const { runCorroboration } = require('../src/engine');
const { computeMetrics } = require('../src/metrics');

const BASE_CONFIG = {
  totalEvents: 200,
  workdayHours: 8,
  webhookDelayMaxMs: 60000,
  webhookDelayRate: 0.10,
  webhookDuplicateRate: 0.02,
  webhookDropRate: 0.05,
};

const ET5_RATES = [0.005, 0.01, 0.02, 0.05, 0.10, 0.15, 0.20];
const TEMPORAL_WINDOWS = [10000, 30000, 60000, 120000, 300000]; // ms
const DROP_RATES = [0.01, 0.03, 0.05, 0.10, 0.15];
const RUNS_PER_CONFIG = 20; // average over 20 seeds for stability

function runOneConfig(config, windowBefore, windowAfter, seedBase) {
  const precisions = [], recalls = [], f1s = [];

  for (let run = 0; run < RUNS_PER_CONFIG; run++) {
    const rng = new SeededRandom(`${seedBase}-run${run}`);
    const streams = generateEventStreams(rng, config);
    const results = runCorroboration(streams.platformEvents, streams.agentEvents, {
      temporalWindowBeforeMs: windowBefore,
      temporalWindowAfterMs: windowAfter,
    });
    const m = computeMetrics(results, streams.et5Violations, streams.webhookIssues);
    precisions.push(m.et5.precision);
    recalls.push(m.et5.recall);
    f1s.push(m.et5.f1);
  }

  const avg = arr => arr.reduce((s, v) => s + v, 0) / arr.length;
  return {
    precision: parseFloat(avg(precisions).toFixed(4)),
    recall: parseFloat(avg(recalls).toFixed(4)),
    f1: parseFloat(avg(f1s).toFixed(4)),
  };
}

function main() {
  console.log('=== Experiment 02: Parameter Sweep ===\n');
  const rows = [];

  // Sweep 1: ET5 rate × temporal window (fixed drop rate = 5%)
  console.log('Sweep 1: ET5 injection rate × temporal window');
  console.log('et5_rate,window_ms,precision,recall,f1');

  for (const et5Rate of ET5_RATES) {
    for (const window of TEMPORAL_WINDOWS) {
      const et5Count = Math.max(1, Math.round(BASE_CONFIG.totalEvents * et5Rate));
      const config = { ...BASE_CONFIG, et5Count };
      const r = runOneConfig(config, window, window * 10, `sweep1-${et5Rate}-${window}`);
      const row = { sweep: 'et5_x_window', et5_rate: et5Rate, window_ms: window,
        drop_rate: BASE_CONFIG.webhookDropRate, ...r };
      rows.push(row);
      console.log(`${et5Rate},${window},${r.precision},${r.recall},${r.f1}`);
    }
  }

  // Sweep 2: ET5 rate × webhook drop rate (fixed window = 300s)
  console.log('\nSweep 2: ET5 injection rate × webhook drop rate');
  console.log('et5_rate,drop_rate,precision,recall,f1');

  for (const et5Rate of ET5_RATES) {
    for (const dropRate of DROP_RATES) {
      const et5Count = Math.max(1, Math.round(BASE_CONFIG.totalEvents * et5Rate));
      const config = { ...BASE_CONFIG, et5Count, webhookDropRate: dropRate };
      const r = runOneConfig(config, 30000, 300000, `sweep2-${et5Rate}-${dropRate}`);
      const row = { sweep: 'et5_x_drop', et5_rate: et5Rate, window_ms: 300000,
        drop_rate: dropRate, ...r };
      rows.push(row);
      console.log(`${et5Rate},${dropRate},${r.precision},${r.recall},${r.f1}`);
    }
  }

  // Write CSV
  const csvPath = path.join(__dirname, '..', 'results', '02-sweep.csv');
  const header = 'sweep,et5_rate,window_ms,drop_rate,precision,recall,f1';
  const csvRows = rows.map(r =>
    `${r.sweep},${r.et5_rate},${r.window_ms},${r.drop_rate},${r.precision},${r.recall},${r.f1}`
  );
  fs.writeFileSync(csvPath, [header, ...csvRows].join('\n'));

  // Write JSON
  const jsonPath = path.join(__dirname, '..', 'results', '02-sweep.json');
  fs.writeFileSync(jsonPath, JSON.stringify({
    experiment: '02-sweep', runs_per_config: RUNS_PER_CONFIG,
    sweeps: { et5_rates: ET5_RATES, temporal_windows: TEMPORAL_WINDOWS, drop_rates: DROP_RATES },
    results: rows, generated_at: new Date().toISOString(),
  }, null, 2));

  console.log(`\nResults: ${csvPath}`);
  console.log(`         ${jsonPath}`);
}

main();
