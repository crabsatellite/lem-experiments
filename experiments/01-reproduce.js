'use strict';
/**
 * Experiment 01 — Reproduce original paper results (standalone, no AEGIS dependency).
 *
 * Validates the corroboration engine produces consistent results with the
 * same parameters described in LEM paper Section 7.4.
 */
const fs = require('fs');
const path = require('path');
const { SeededRandom } = require('../src/prng');
const { generateEventStreams } = require('../src/generator');
const { runCorroboration } = require('../src/engine');
const { computeMetrics } = require('../src/metrics');

const CONFIG = {
  totalEvents: 200,
  workdayHours: 8,
  et5Min: 15, et5Max: 20,
  webhookDropRate: 0.05,
  webhookDelayRate: 0.10,
  webhookDelayMaxMs: 60000,
  webhookDuplicateRate: 0.02,
};

const SEED = 'aegis-corroboration-poc-2026';

function main() {
  console.log('=== Experiment 01: Reproduce Paper Results ===\n');

  const rng = new SeededRandom(SEED);
  const streams = generateEventStreams(rng, CONFIG);
  const { platformEvents, agentEvents, et5Violations, webhookIssues, metadata } = streams;

  console.log(`Platform events: ${metadata.totalPlatformEvents}`);
  console.log(`Agent events:    ${metadata.totalAgentEvents}`);
  console.log(`ET5 injected:    ${metadata.totalET5Injected}`);
  console.log(`Webhook issues:  ${metadata.totalWebhookIssues}\n`);

  const results = runCorroboration(platformEvents, agentEvents);
  const metrics = computeMetrics(results, et5Violations, webhookIssues);

  console.log('Corroboration State Distribution:');
  for (const [state, count] of Object.entries(metrics.distribution)) {
    const pct = ((count / metrics.total_records) * 100).toFixed(1);
    console.log(`  ${state.padEnd(16)} ${String(count).padStart(4)}  (${pct}%)`);
  }
  console.log(`  ${'TOTAL'.padEnd(16)} ${String(metrics.total_records).padStart(4)}\n`);

  console.log('ET5 Detection:');
  console.log(`  Injected:   ${metrics.et5.injected}`);
  console.log(`  TP: ${metrics.et5.tp}  FP: ${metrics.et5.fp}  FN: ${metrics.et5.fn}`);
  console.log(`  Precision:  ${metrics.et5.precision}`);
  console.log(`  Recall:     ${metrics.et5.recall}`);
  console.log(`  F1:         ${metrics.et5.f1}\n`);

  console.log('Matching:');
  console.log(`  Exact:      ${metrics.matching.exact}`);
  console.log(`  Temporal:   ${metrics.matching.temporal}`);
  console.log(`  Divergent:  ${metrics.matching.divergent}\n`);

  // Event accounting breakdown
  const rawPlatform = platformEvents.filter(pe => !pe._isDuplicate).length;
  const dupCount = platformEvents.filter(pe => pe._isDuplicate).length;
  const matchedPairs = metrics.matching.exact + metrics.matching.temporal;
  console.log('Event Accounting:');
  console.log(`  Raw platform (deduped): ${rawPlatform}  (+ ${dupCount} duplicates removed)`);
  console.log(`  Raw agent:              ${metadata.totalAgentEvents}`);
  console.log(`  Matched/Divergent pairs: ${matchedPairs} (consume ${matchedPairs} from each stream)`);
  console.log(`  Expected Platform-only:  ${rawPlatform - matchedPairs} remaining platform events`);
  console.log(`  Actual Platform-only:    ${metrics.distribution.PLATFORM_ONLY}`);
  console.log(`  (Delta due to events with no agent-equivalent type being excluded)\n`);

  console.log('Webhook Reliability:');
  console.log(`  Dropped: ${metrics.webhook.dropped}  Delayed: ${metrics.webhook.delayed} (avg ${metrics.webhook.avg_delay_ms}ms)  Duplicated: ${metrics.webhook.duplicated}`);

  // Write results
  const output = {
    experiment: '01-reproduce',
    seed: SEED,
    config: CONFIG,
    metadata,
    metrics,
    generated_at: new Date().toISOString(),
  };

  const outPath = path.join(__dirname, '..', 'results', '01-reproduce.json');
  fs.writeFileSync(outPath, JSON.stringify(output, null, 2));
  console.log(`\nResults: ${outPath}`);
}

main();
