'use strict';
const { STATE } = require('./engine');

function computeMetrics(results, et5Violations, webhookIssues) {
  const dist = { MATCHED: 0, DIVERGENT: 0, AGENT_ONLY: 0, PLATFORM_ONLY: 0 };
  const matchMethods = { exact_identifier: 0, temporal_window: 0 };
  const platformOnlyEvents = [];

  for (const r of results) {
    dist[r.state]++;
    if (r.match_method) matchMethods[r.match_method] = (matchMethods[r.match_method] || 0) + 1;
    if (r.state === STATE.PLATFORM_ONLY) platformOnlyEvents.push(r);
  }

  const tp = platformOnlyEvents.filter(r => r.is_et5_ground_truth).length;
  const fp = platformOnlyEvents.filter(r => !r.is_et5_ground_truth).length;
  const totalET5 = et5Violations.length;
  const detectedIds = new Set(
    platformOnlyEvents.filter(r => r.is_et5_ground_truth).map(r => r.platform_event.id)
  );
  const fn = et5Violations.filter(v => !detectedIds.has(v.event_id)).length;

  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = totalET5 > 0 ? tp / totalET5 : 0;
  const f1 = precision + recall > 0 ? 2 * precision * recall / (precision + recall) : 0;

  const droppedWH = webhookIssues.filter(w => w.issue === 'dropped');
  const delayedWH = webhookIssues.filter(w => w.issue === 'delayed');
  const dupWH = webhookIssues.filter(w => w.issue === 'duplicated');

  return {
    total_records: results.length,
    distribution: dist,
    et5: {
      injected: totalET5, tp, fp, fn,
      precision: round4(precision), recall: round4(recall), f1: round4(f1),
    },
    matching: {
      exact: matchMethods.exact_identifier,
      temporal: matchMethods.temporal_window,
      total: matchMethods.exact_identifier + matchMethods.temporal_window,
      divergent: dist.DIVERGENT,
    },
    webhook: {
      dropped: droppedWH.length, delayed: delayedWH.length, duplicated: dupWH.length,
      avg_delay_ms: delayedWH.length > 0
        ? Math.round(delayedWH.reduce((s, w) => s + w.delay_ms, 0) / delayedWH.length) : 0,
    },
  };
}

function round4(n) { return parseFloat(n.toFixed(4)); }

// Statistical helpers for multi-run experiments
function mean(arr) { return arr.reduce((s, v) => s + v, 0) / arr.length; }
function std(arr) {
  const m = mean(arr);
  return Math.sqrt(arr.reduce((s, v) => s + (v - m) ** 2, 0) / arr.length);
}
function ci95(arr) {
  const m = mean(arr);
  const se = std(arr) / Math.sqrt(arr.length);
  return { mean: round4(m), std: round4(std(arr)), ci_low: round4(m - 1.96 * se), ci_high: round4(m + 1.96 * se) };
}

module.exports = { computeMetrics, mean, std, ci95, round4 };
