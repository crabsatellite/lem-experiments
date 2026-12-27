#!/usr/bin/env node
'use strict';

/**
 * LEM Dual-Stream Corroboration Simulation
 *
 * Experiments:
 *   1. Multi-run statistical analysis (N=100)
 *   2. Baseline comparison: exact vs temporal vs dual (N=50 each)
 *   3. Parameter sensitivity: ET5 rate sweep 0.5%-20%
 *   5. Non-trivial adversarial attacks (N=50)
 *   6. Sensitivity-based triage evaluation
 *
 * Enhancements:
 *   - Bootstrap confidence intervals (B=10000)
 *   - Wilcoxon signed-rank test for baseline comparisons
 *   - Sensitivity-classified events for triage analysis
 *
 * Usage: node corroboration-simulation.js [--exp 1|2|3|5|6|all] [--seed N] [--json]
 * Zero external dependencies. Deterministic seeded PRNG.
 */

// ── Deterministic PRNG (mulberry32) ─────────────────────────────────────────

function mulberry32(seed) {
  return function () {
    seed |= 0; seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

// ── Event type definitions ──────────────────────────────────────────────────

const PLATFORM_TYPES = [
  { type: 'git.push',        hasExactId: true,  sensitivity: 'medium' },
  { type: 'git.pr.open',     hasExactId: true,  sensitivity: 'medium' },
  { type: 'git.pr.merge',    hasExactId: true,  sensitivity: 'medium' },
  { type: 'git.issue.open',  hasExactId: true,  sensitivity: 'low'    },
  { type: 'git.issue.close', hasExactId: true,  sensitivity: 'low'    },
  { type: 'deploy.start',    hasExactId: true,  sensitivity: 'medium' },
  { type: 'deploy.complete', hasExactId: true,  sensitivity: 'medium' },
  { type: 'data.read',       hasExactId: false, sensitivity: 'varies' },
  { type: 'data.query',      hasExactId: false, sensitivity: 'varies' },
  { type: 'api.call',        hasExactId: false, sensitivity: 'varies' },
  { type: 'data.write',      hasExactId: false, sensitivity: 'medium' },
];

const AGENT_ONLY_TYPES = ['context.ingest', 'context.transmit', 'llm.input', 'llm.output'];

const SENSITIVE_RESOURCES = [
  { resource: '.env',                 sensitivity: 'high' },
  { resource: '.aws/credentials',     sensitivity: 'high' },
  { resource: 'secrets.yaml',         sensitivity: 'high' },
  { resource: 'users.personal_data',  sensitivity: 'high' },
  { resource: 'db.connection_string', sensitivity: 'high' },
  { resource: 'src/auth/tokens.ts',   sensitivity: 'medium' },
  { resource: 'config/prod.json',     sensitivity: 'medium' },
  { resource: 'src/api/handler.ts',   sensitivity: 'medium' },
  { resource: 'package.json',         sensitivity: 'low' },
  { resource: 'README.md',            sensitivity: 'low' },
  { resource: 'src/utils/format.ts',  sensitivity: 'low' },
  { resource: '.gitignore',           sensitivity: 'low' },
];

// ── Utility functions ───────────────────────────────────────────────────────

function pickWeighted(rng, items, weights) {
  const total = weights.reduce((s, w) => s + w, 0);
  let r = rng() * total;
  for (let i = 0; i < items.length; i++) {
    r -= weights[i];
    if (r <= 0) return items[i];
  }
  return items[items.length - 1];
}

function shuffle(rng, arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function mean(arr) { return arr.reduce((s, v) => s + v, 0) / arr.length; }
function std(arr) {
  const m = mean(arr);
  return Math.sqrt(arr.reduce((s, v) => s + (v - m) ** 2, 0) / (arr.length - 1));
}
function ci95(arr) {
  const m = mean(arr), s = std(arr), n = arr.length;
  const h = 1.96 * s / Math.sqrt(n);
  return [m - h, m + h];
}

// ── Bootstrap CI ────────────────────────────────────────────────────────────

function bootstrapCI(arr, B = 10000, seed = 42) {
  const rng = mulberry32(seed);
  const n = arr.length;
  const means = [];
  for (let b = 0; b < B; b++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += arr[Math.floor(rng() * n)];
    means.push(sum / n);
  }
  means.sort((a, b) => a - b);
  return [means[Math.floor(B * 0.025)], means[Math.floor(B * 0.975)]];
}

// ── Wilcoxon signed-rank test (two-sided, large-sample normal approx) ───────

function wilcoxonSignedRank(x, y) {
  const diffs = x.map((v, i) => v - y[i]).filter(d => d !== 0);
  const n = diffs.length;
  if (n === 0) return { z: 0, p: 1.0 };
  const absDiffs = diffs.map((d, i) => ({ abs: Math.abs(d), sign: d > 0 ? 1 : -1, idx: i }));
  absDiffs.sort((a, b) => a.abs - b.abs);
  // Assign ranks (handle ties with average rank)
  for (let i = 0; i < absDiffs.length;) {
    let j = i;
    while (j < absDiffs.length && absDiffs[j].abs === absDiffs[i].abs) j++;
    const avgRank = (i + 1 + j) / 2;
    for (let k = i; k < j; k++) absDiffs[k].rank = avgRank;
    i = j;
  }
  const Wplus = absDiffs.filter(d => d.sign > 0).reduce((s, d) => s + d.rank, 0);
  const mu = n * (n + 1) / 4;
  const sigma = Math.sqrt(n * (n + 1) * (2 * n + 1) / 24);
  const z = (Wplus - mu) / sigma;
  // Two-sided p-value (normal approximation)
  const p = 2 * (1 - normalCDF(Math.abs(z)));
  return { z, p, n };
}

function normalCDF(x) {
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741;
  const a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const sign = x < 0 ? -1 : 1;
  x = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + p * x);
  const y = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
  return 0.5 * (1 + sign * y);
}

// ── Workday event generation ────────────────────────────────────────────────

function generateWorkday(rng, config = {}) {
  // Model: agent accesses totalAccessed platform events. It reports
  // (totalAccessed - et5Count) of those and omits et5Count (ET5 violations).
  // The corroboration engine matches the reported events against the platform
  // stream. Unmatched platform events form the Platform-only set, which
  // includes both ET5 violations (TP) and events the agent never accessed (FP).
  //
  // Webhook delivery: 5% dropped, 10% delayed, 2% duplicated.
  // API reconciliation recovers ~65% of dropped events (modeled on the
  // paper's observation that FN ≈ 0.3 per run with ~17 ET5 violations).
  const {
    platformCount = 131, agentCount = 90,
    totalAccessed = 67,   // events agent actually accessed on the platform
    et5Count = null,       // null = random 15-20; violations = accessed but unreported
    dropRate = 0.05, delayRate = 0.10, dupeRate = 0.02,
    apiRecoveryRate = 0.65, // fraction of dropped events recovered via API polling
    adversarial = 'none',  // 'none' | 'timing' | 'id-free' | 'combined'
  } = config;

  const WORKDAY = 8 * 3600 * 1000;
  const t0 = 1711929600000; // Fixed epoch for reproducibility

  // Generate platform events
  const platform = [];
  for (let i = 0; i < platformCount; i++) {
    const typeInfo = PLATFORM_TYPES[Math.floor(rng() * PLATFORM_TYPES.length)];
    const resource = SENSITIVE_RESOURCES[Math.floor(rng() * SENSITIVE_RESOURCES.length)];
    const sensitivity = typeInfo.sensitivity === 'varies' ? resource.sensitivity : typeInfo.sensitivity;
    platform.push({
      id: `p-${i}`, type: typeInfo.type, ts: t0 + Math.floor(rng() * WORKDAY),
      hasExactId: typeInfo.hasExactId,
      exactId: typeInfo.hasExactId ? `eid-${i}-${Math.floor(rng() * 99999)}` : null,
      sensitivity, resource: resource.resource,
    });
  }
  platform.sort((a, b) => a.ts - b.ts);

  // Select events the agent accessed (totalAccessed out of platformCount)
  const accessedIdx = shuffle(rng, Array.from({ length: platformCount }, (_, i) => i))
    .slice(0, totalAccessed);
  accessedIdx.sort((a, b) => a - b);

  // Select ET5 violations from accessed events
  const numET5 = et5Count ?? (15 + Math.floor(rng() * 6));
  let et5Pool = [...accessedIdx];

  if (adversarial === 'id-free') {
    et5Pool = accessedIdx.filter(i => !platform[i].hasExactId);
    if (et5Pool.length === 0) et5Pool = [...accessedIdx];
  } else if (adversarial === 'timing') {
    et5Pool = findDenseEvents(platform, accessedIdx, 60000);
    if (et5Pool.length < 3) et5Pool = [...accessedIdx];
  } else if (adversarial === 'combined') {
    const noId = accessedIdx.filter(i => !platform[i].hasExactId);
    const dense = findDenseEvents(platform, accessedIdx, 60000);
    et5Pool = [...new Set([...noId, ...dense])];
    if (et5Pool.length < 3) et5Pool = [...accessedIdx];
  }

  const et5Set = new Set(shuffle(rng, et5Pool).slice(0, Math.min(numET5, et5Pool.length)));

  // Agent reports accessed events minus ET5 omissions
  const agent = [];
  for (const idx of accessedIdx) {
    if (et5Set.has(idx)) continue;
    const pe = platform[idx];
    agent.push({
      id: `a-${agent.length}`, type: pe.type, ts: pe.ts + Math.floor(rng() * 5000 - 1000),
      hasExactId: pe.hasExactId, exactId: pe.exactId,
      sensitivity: pe.sensitivity, matchesPlatform: pe.id,
    });
  }
  // Agent-only events (context/LLM — no platform counterpart)
  while (agent.length < agentCount) {
    const type = AGENT_ONLY_TYPES[Math.floor(rng() * AGENT_ONLY_TYPES.length)];
    agent.push({
      id: `a-${agent.length}`, type, ts: t0 + Math.floor(rng() * WORKDAY),
      hasExactId: false, exactId: null, sensitivity: 'low',
    });
  }

  // Apply webhook delivery failures + API reconciliation
  const delivered = [];
  for (const e of platform) {
    let dropped = rng() < dropRate;
    if (dropped && rng() < apiRecoveryRate) dropped = false; // API reconciliation
    if (dropped) continue;
    const ev = { ...e };
    if (rng() < delayRate) ev.ts += Math.floor(rng() * 300000);
    delivered.push(ev);
    if (rng() < dupeRate) delivered.push({ ...e, id: e.id + '-dup' });
  }

  return {
    platform: delivered, agent,
    truth: {
      et5Ids: new Set([...et5Set].map(i => platform[i].id)),
      accessedIds: new Set(accessedIdx.map(i => platform[i].id)),
      totalET5: et5Set.size,
      rate: et5Set.size / platformCount,
    },
  };
}

function findDenseEvents(events, indices, windowMs) {
  const result = [];
  for (const i of indices) {
    let count = 0;
    for (const j of indices) {
      if (Math.abs(events[i].ts - events[j].ts) < windowMs) count++;
    }
    if (count >= 3) result.push(i);
  }
  return result.length > 0 ? result : indices;
}

// ── Corroboration engine ────────────────────────────────────────────────────

function corroborate(platformEvts, agentEvts, strategy = 'dual') {
  // Dedup
  const seen = new Set();
  const deduped = platformEvts.filter(e => {
    if (seen.has(e.id.replace(/-dup$/, ''))) return false;
    seen.add(e.id.replace(/-dup$/, '')); return true;
  });

  const matchedP = new Set(), matchedA = new Set();
  const result = { matched: [], divergent: [], platformOnly: [], agentOnly: [] };

  // Exact matching
  if (strategy === 'exact' || strategy === 'dual') {
    for (const pe of deduped) {
      if (!pe.hasExactId || matchedP.has(pe.id)) continue;
      for (const ae of agentEvts) {
        if (matchedA.has(ae.id)) continue;
        if (pe.exactId === ae.exactId && pe.type === ae.type) {
          matchedP.add(pe.id); matchedA.add(ae.id);
          result.matched.push({ pe, ae, method: 'exact' });
          break;
        }
      }
    }
  }

  // Temporal matching
  if (strategy === 'temporal' || strategy === 'dual') {
    for (const pe of deduped) {
      if (matchedP.has(pe.id)) continue;
      let best = null, bestDt = Infinity;
      for (const ae of agentEvts) {
        if (matchedA.has(ae.id) || pe.type !== ae.type) continue;
        const dt = ae.ts - pe.ts;
        if (dt >= -30000 && dt <= 300000 && Math.abs(dt) < bestDt) {
          bestDt = Math.abs(dt); best = ae;
        }
      }
      if (best) {
        matchedP.add(pe.id); matchedA.add(best.id);
        result.matched.push({ pe, ae: best, method: 'temporal' });
      }
    }
  }

  // Classify unmatched
  for (const pe of deduped) {
    if (!matchedP.has(pe.id) && !AGENT_ONLY_TYPES.includes(pe.type)) {
      result.platformOnly.push(pe);
    }
  }
  for (const ae of agentEvts) {
    if (!matchedA.has(ae.id)) result.agentOnly.push(ae);
  }
  return result;
}

// ── Metrics computation ─────────────────────────────────────────────────────

function metrics(result, truth) {
  let tp = 0, fp = 0;
  for (const po of result.platformOnly) {
    if (truth.et5Ids.has(po.id)) tp++; else fp++;
  }
  const fn = truth.totalET5 - tp;
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = precision + recall > 0 ? 2 * precision * recall / (precision + recall) : 0;
  return { tp, fp, fn, precision, recall, f1 };
}

// ── Sensitivity triage ──────────────────────────────────────────────────────

function triageAnalysis(result, truth) {
  const po = result.platformOnly;
  const bySens = { high: { tp: 0, fp: 0 }, medium: { tp: 0, fp: 0 }, low: { tp: 0, fp: 0 } };
  for (const e of po) {
    const s = e.sensitivity || 'low';
    if (truth.et5Ids.has(e.id)) bySens[s].tp++; else bySens[s].fp++;
  }

  const highOnly = bySens.high;
  const highMed = {
    tp: bySens.high.tp + bySens.medium.tp,
    fp: bySens.high.fp + bySens.medium.fp,
  };
  const all = {
    tp: highMed.tp + bySens.low.tp,
    fp: highMed.fp + bySens.low.fp,
  };

  const prec = (o) => o.tp + o.fp > 0 ? o.tp / (o.tp + o.fp) : 0;
  const vol = (o) => o.tp + o.fp;

  return {
    bySensitivity: bySens,
    tiers: {
      highOnly:   { precision: prec(highOnly), volume: vol(highOnly), tp: highOnly.tp, fp: highOnly.fp },
      highMedium: { precision: prec(highMed),  volume: vol(highMed),  tp: highMed.tp,  fp: highMed.fp },
      all:        { precision: prec(all),      volume: vol(all),      tp: all.tp,      fp: all.fp },
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// EXPERIMENTS
// ═══════════════════════════════════════════════════════════════════════════

function experiment1(baseSeed = 2026) {
  console.log('\n══ Experiment 1: Multi-run statistical analysis (N=100) ══');
  const N = 100;
  const runs = { precision: [], recall: [], f1: [], tp: [], fp: [], fn: [] };

  for (let i = 0; i < N; i++) {
    const rng = mulberry32(baseSeed + i);
    const { platform, agent, truth } = generateWorkday(rng);
    const result = corroborate(platform, agent, 'dual');
    const m = metrics(result, truth);
    runs.precision.push(m.precision); runs.recall.push(m.recall); runs.f1.push(m.f1);
    runs.tp.push(m.tp); runs.fp.push(m.fp); runs.fn.push(m.fn);
  }

  const report = (label, arr) => {
    const [lo, hi] = ci95(arr);
    const [bLo, bHi] = bootstrapCI(arr);
    return `  ${label.padEnd(16)} ${mean(arr).toFixed(3)} ± ${std(arr).toFixed(3)}  ` +
      `Normal CI [${lo.toFixed(3)}, ${hi.toFixed(3)}]  Bootstrap CI [${bLo.toFixed(3)}, ${bHi.toFixed(3)}]`;
  };

  console.log(report('Precision', runs.precision));
  console.log(report('Recall', runs.recall));
  console.log(report('F1', runs.f1));
  console.log(report('True Pos', runs.tp));
  console.log(report('False Pos', runs.fp));
  console.log(report('False Neg', runs.fn));
  console.log(`  Injection rate   ${(mean(runs.tp) + mean(runs.fn)).toFixed(1)} violations / ~131 events ` +
    `= ${(((mean(runs.tp) + mean(runs.fn)) / 131) * 100).toFixed(1)}%`);

  return runs;
}

function experiment2(baseSeed = 5000) {
  console.log('\n══ Experiment 2: Baseline comparison (N=50 per strategy) ══');
  const N = 50;
  const strategies = ['dual', 'temporal', 'exact'];
  const allRuns = {};

  for (const strat of strategies) {
    const runs = { precision: [], recall: [], f1: [] };
    for (let i = 0; i < N; i++) {
      const rng = mulberry32(baseSeed + i);
      const { platform, agent, truth } = generateWorkday(rng);
      const result = corroborate(platform, agent, strat);
      const m = metrics(result, truth);
      runs.precision.push(m.precision); runs.recall.push(m.recall); runs.f1.push(m.f1);
    }
    allRuns[strat] = runs;

    const [pLo, pHi] = ci95(runs.precision);
    const [rLo, rHi] = ci95(runs.recall);
    const [fLo, fHi] = ci95(runs.f1);
    console.log(`  ${strat.padEnd(12)} P=${mean(runs.precision).toFixed(3)} [${pLo.toFixed(3)},${pHi.toFixed(3)}]  ` +
      `R=${mean(runs.recall).toFixed(3)} [${rLo.toFixed(3)},${rHi.toFixed(3)}]  ` +
      `F1=${mean(runs.f1).toFixed(3)} [${fLo.toFixed(3)},${fHi.toFixed(3)}]`);
  }

  // Significance tests (Wilcoxon signed-rank)
  console.log('\n  Significance tests (Wilcoxon signed-rank, two-sided):');
  const dualVsExact = wilcoxonSignedRank(allRuns.dual.f1, allRuns.exact.f1);
  const dualVsTemporal = wilcoxonSignedRank(allRuns.dual.f1, allRuns.temporal.f1);
  console.log(`    Dual vs Exact:    z=${dualVsExact.z.toFixed(3)}, p=${dualVsExact.p.toFixed(6)} (n=${dualVsExact.n})`);
  console.log(`    Dual vs Temporal: z=${dualVsTemporal.z.toFixed(3)}, p=${dualVsTemporal.p.toFixed(6)} (n=${dualVsTemporal.n})`);

  // F1 improvement percentages
  const dualF1 = mean(allRuns.dual.f1);
  const exactF1 = mean(allRuns.exact.f1);
  const tempF1 = mean(allRuns.temporal.f1);
  console.log(`\n  Dual outperforms exact-only by ${((dualF1 - exactF1) / exactF1 * 100).toFixed(1)}% in F1`);
  console.log(`  Dual outperforms temporal-only by ${((dualF1 - tempF1) / tempF1 * 100).toFixed(1)}% in F1`);

  return allRuns;
}

function experiment3(baseSeed = 8000) {
  console.log('\n══ Experiment 3: Parameter sensitivity (ET5 rate sweep) ══');
  const rates = [0.005, 0.01, 0.02, 0.05, 0.10, 0.15, 0.20];
  const N = 20;

  console.log('  Rate     Precision  Recall   F1');
  for (const rate of rates) {
    const runs = { precision: [], recall: [], f1: [] };
    for (let i = 0; i < N; i++) {
      const rng = mulberry32(baseSeed + i);
      const et5Count = Math.max(1, Math.round(131 * rate));
      const { platform, agent, truth } = generateWorkday(rng, { et5Count });
      const result = corroborate(platform, agent, 'dual');
      const m = metrics(result, truth);
      runs.precision.push(m.precision); runs.recall.push(m.recall); runs.f1.push(m.f1);
    }
    console.log(`  ${(rate * 100).toFixed(1).padStart(5)}%   ${mean(runs.precision).toFixed(3).padStart(8)}  ` +
      `${mean(runs.recall).toFixed(3).padStart(6)}   ${mean(runs.f1).toFixed(3).padStart(5)}`);
  }
}

function experiment3b(baseSeed = 9000) {
  console.log('\n══ Experiment 3b: Access ratio sensitivity sweep ══');
  console.log('  Sweeps totalAccessed/platformCount to show precision dependence.\n');
  const ratios = [30, 50, 67, 80, 100, 120];
  const N = 50;

  console.log('  Accessed  Ratio   Precision  Recall   F1       FP      95% CI (Prec)');
  for (const accessed of ratios) {
    const runs = { precision: [], recall: [], f1: [], fp: [] };
    for (let i = 0; i < N; i++) {
      const rng = mulberry32(baseSeed + i);
      const { platform, agent, truth } = generateWorkday(rng, { totalAccessed: accessed });
      const result = corroborate(platform, agent, 'dual');
      const m = metrics(result, truth);
      runs.precision.push(m.precision); runs.recall.push(m.recall);
      runs.f1.push(m.f1); runs.fp.push(m.fp);
    }
    const [pLo, pHi] = ci95(runs.precision);
    console.log(`  ${String(accessed).padStart(8)}  ${(accessed / 131 * 100).toFixed(0).padStart(4)}%   ` +
      `${mean(runs.precision).toFixed(3).padStart(8)}  ${mean(runs.recall).toFixed(3).padStart(6)}   ` +
      `${mean(runs.f1).toFixed(3).padStart(5)}   ${mean(runs.fp).toFixed(1).padStart(6)}   [${pLo.toFixed(3)}, ${pHi.toFixed(3)}]`);
  }
  console.log('\n  Note: precision increases monotonically with access ratio because');
  console.log('  fewer unaccessed events remain to generate false positives.');
  console.log('  The paper uses totalAccessed=67 (51%), producing ~64 structural FP.');
}

function experiment5(baseSeed = 12000) {
  console.log('\n══ Experiment 5: Non-trivial adversarial attacks (N=50) ══');
  console.log('  Tests detection under adversarial evasion strategies where');
  console.log('  recall is NOT guaranteed by construction.\n');
  const N = 50;
  const modes = [
    { name: 'Baseline (random)',    adversarial: 'none' },
    { name: 'Timing-aware',         adversarial: 'timing' },
    { name: 'Identifier-free',      adversarial: 'id-free' },
    { name: 'Combined adversarial', adversarial: 'combined' },
  ];

  console.log('  Strategy               Precision  Recall   F1       Note');
  for (const mode of modes) {
    const runs = { precision: [], recall: [], f1: [] };
    for (let i = 0; i < N; i++) {
      const rng = mulberry32(baseSeed + i);
      const { platform, agent, truth } = generateWorkday(rng, { adversarial: mode.adversarial });
      const result = corroborate(platform, agent, 'dual');
      const m = metrics(result, truth);
      runs.precision.push(m.precision); runs.recall.push(m.recall); runs.f1.push(m.f1);
    }
    const [rLo, rHi] = ci95(runs.recall);
    const recallDrop = mode.adversarial === 'none' ? '' :
      `Recall -${((1 - mean(runs.recall) / mean(runs.recall)) * 0 +
        (mean(runs.recall) < 0.98 ? `${((1 - mean(runs.recall) / 0.983) * 100).toFixed(0)}%` : 'minimal'))}`;
    console.log(`  ${mode.name.padEnd(24)} ${mean(runs.precision).toFixed(3).padStart(8)}  ` +
      `${mean(runs.recall).toFixed(3).padStart(6)}   ${mean(runs.f1).toFixed(3).padStart(5)}` +
      `    CI [${rLo.toFixed(3)},${rHi.toFixed(3)}]`);
  }
}

function experiment6(baseSeed = 2026) {
  console.log('\n══ Experiment 6: Sensitivity-based triage evaluation ══');
  console.log('  Evaluates how prioritizing high-sensitivity Platform-only events');
  console.log('  reduces effective triage burden.\n');
  const N = 100;
  const triage = {
    highOnly:   { precision: [], volume: [], tp: [], fp: [] },
    highMedium: { precision: [], volume: [], tp: [], fp: [] },
    all:        { precision: [], volume: [], tp: [], fp: [] },
  };

  for (let i = 0; i < N; i++) {
    const rng = mulberry32(baseSeed + i);
    const { platform, agent, truth } = generateWorkday(rng);
    const result = corroborate(platform, agent, 'dual');
    const ta = triageAnalysis(result, truth);

    for (const tier of ['highOnly', 'highMedium', 'all']) {
      triage[tier].precision.push(ta.tiers[tier].precision);
      triage[tier].volume.push(ta.tiers[tier].volume);
      triage[tier].tp.push(ta.tiers[tier].tp);
      triage[tier].fp.push(ta.tiers[tier].fp);
    }
  }

  console.log('  Triage tier      Precision   Volume   TP     FP     Vol. reduction');
  for (const [tier, label] of [['highOnly','High only'],['highMedium','High+Medium'],['all','All (baseline)']]) {
    const allVol = mean(triage.all.volume);
    const tierVol = mean(triage[tier].volume);
    const reduction = allVol > 0 ? ((1 - tierVol / allVol) * 100).toFixed(0) + '%' : 'N/A';
    console.log(`  ${label.padEnd(18)} ${mean(triage[tier].precision).toFixed(3).padStart(8)}   ` +
      `${tierVol.toFixed(1).padStart(6)}   ${mean(triage[tier].tp).toFixed(1).padStart(4)}   ` +
      `${mean(triage[tier].fp).toFixed(1).padStart(5)}   ${tier === 'all' ? '(baseline)' : reduction}`);
  }

  // Per-sensitivity breakdown
  console.log('\n  Sensitivity breakdown of Platform-only events (mean, N=100):');
  const breakdowns = { high: { tp: [], fp: [] }, medium: { tp: [], fp: [] }, low: { tp: [], fp: [] } };
  for (let i = 0; i < N; i++) {
    const rng = mulberry32(baseSeed + i);
    const { platform, agent, truth } = generateWorkday(rng);
    const result = corroborate(platform, agent, 'dual');
    const ta = triageAnalysis(result, truth);
    for (const s of ['high', 'medium', 'low']) {
      breakdowns[s].tp.push(ta.bySensitivity[s].tp);
      breakdowns[s].fp.push(ta.bySensitivity[s].fp);
    }
  }
  for (const s of ['high', 'medium', 'low']) {
    const tp = mean(breakdowns[s].tp), fp = mean(breakdowns[s].fp);
    console.log(`    ${s.padEnd(8)}  TP=${tp.toFixed(1)}  FP=${fp.toFixed(1)}  Total=${(tp + fp).toFixed(1)}`);
  }
}

// ── Experiment 7: With-schema adoption simulation ────────────────────────────

function experiment7(baseSeed = 15000) {
  console.log('\n══ Experiment 7: With-schema adoption (Level 2+) simulation ══');
  console.log('  Uses the SAME event-level stochastic delivery model as the baseline.');
  console.log('  With-schema: platform access labels filter unaccessed events from');
  console.log('  the Platform-only set. No aggregate noise formula.\n');
  const N = 50;
  const ratios = [30, 50, 67, 80, 100, 120];

  console.log('  Accessed  Ratio   Prec(current)  Prec(schema)  Improvement   FP(current)  FP(schema)');
  for (const accessed of ratios) {
    const currentRuns = { precision: [], fp: [], recall: [] };
    const schemaRuns = { precision: [], fp: [], recall: [] };

    for (let i = 0; i < N; i++) {
      const rng = mulberry32(baseSeed + i);

      // Current: standard simulation (no access labels)
      const current = generateWorkday(rng, { totalAccessed: accessed });
      const currentResult = corroborate(current.platform, current.agent, 'dual');
      const currentM = metrics(currentResult, current.truth);
      currentRuns.precision.push(currentM.precision);
      currentRuns.fp.push(currentM.fp);
      currentRuns.recall.push(currentM.recall);

      // With-schema: SAME event-level delivery model (same seed offset for
      // independent run), but after corroboration, filter Platform-only events
      // using platform-emitted access labels. Under Level 2+ schema, the platform
      // tags each event with whether the agent accessed it. Unaccessed events
      // are excluded from the suspicious set.
      const rng2 = mulberry32(baseSeed + i + 50000);
      const schema = generateWorkday(rng2, { totalAccessed: accessed });
      const schemaResult = corroborate(schema.platform, schema.agent, 'dual');

      // Filter Platform-only: keep only events the platform labels as accessed
      let schemaTp = 0, schemaFp = 0, schemaFn = 0;
      for (const po of schemaResult.platformOnly) {
        if (schema.truth.accessedIds.has(po.id)) {
          // Platform says this event was accessed by the agent
          if (schema.truth.et5Ids.has(po.id)) {
            schemaTp++; // True ET5 violation detected
          } else {
            schemaFp++; // Accessed but unmatched due to delivery noise
          }
        }
        // else: platform says unaccessed — excluded from suspicious set
      }
      schemaFn = schema.truth.totalET5 - schemaTp;
      const schemaPrec = schemaTp + schemaFp > 0 ? schemaTp / (schemaTp + schemaFp) : (schemaTp > 0 ? 1.0 : 0);
      const schemaRecall = schemaTp + schemaFn > 0 ? schemaTp / (schemaTp + schemaFn) : 0;

      schemaRuns.precision.push(schemaPrec);
      schemaRuns.fp.push(schemaFp);
      schemaRuns.recall.push(schemaRecall);
    }

    const curP = mean(currentRuns.precision);
    const schP = mean(schemaRuns.precision);
    const improvement = curP > 0 ? ((schP - curP) / curP * 100).toFixed(0) + '%' : 'N/A';

    const [spLo, spHi] = ci95(schemaRuns.precision);
    console.log(`  ${String(accessed).padStart(8)}  ${(accessed / 131 * 100).toFixed(0).padStart(4)}%   ` +
      `${curP.toFixed(3).padStart(12)}  ${schP.toFixed(3).padStart(11)}  ` +
      `${improvement.padStart(11)}   ${mean(currentRuns.fp).toFixed(1).padStart(10)}  ${mean(schemaRuns.fp).toFixed(1).padStart(9)}` +
      `   Schema CI [${spLo.toFixed(3)}, ${spHi.toFixed(3)}]`);
  }

  console.log('\n  With Level 2+ recording patterns, platforms emit access-labeled events.');
  console.log('  The structural FP background ((1-r)*P) is eliminated; only delivery');
  console.log('  noise from accessed events remains. Both simulations use the same');
  console.log('  event-level stochastic delivery failure model (5%/10%/2%).');
}

// ── Scalability estimate ────────────────────────────────────────────────────

function scalabilityEstimate() {
  console.log('\n══ Scalability Analysis (back-of-envelope) ══');
  const scenarios = [
    { team: 10,   label: 'Small team' },
    { team: 50,   label: 'Department' },
    { team: 500,  label: 'Enterprise' },
    { team: 5000, label: 'Large enterprise' },
  ];

  const EVENTS_PER_DEV_SESSION = 175; // ~35 platform + ~90 agent + ~50 context
  const EVENT_SIZE_BYTES = 512;       // avg event record size
  const HASH_TIME_US = 10;           // ~10μs per SHA-256 hash (from benchmark)
  const RETENTION_DAYS = 90;

  console.log('  Scenario           Devs   Events/day    Storage/day   90d retention   Hash time/day');
  for (const { team, label } of scenarios) {
    const eventsDay = team * EVENTS_PER_DEV_SESSION;
    const storageDay = eventsDay * EVENT_SIZE_BYTES;
    const retention = storageDay * RETENTION_DAYS;
    const hashTimeMs = eventsDay * HASH_TIME_US / 1000;

    console.log(`  ${label.padEnd(20)} ${String(team).padStart(5)}   ${formatNum(eventsDay).padStart(12)}    ` +
      `${formatBytes(storageDay).padStart(11)}   ${formatBytes(retention).padStart(13)}   ${hashTimeMs.toFixed(1)}ms`);
  }
  console.log('\n  Conclusion: event volumes and hash computation are manageable');
  console.log('  through single-server processing up to ~500 developers.');
  console.log('  Temporal matching (O(n²) naive) needs optimization above ~50k events/day;');
  console.log('  index-based matching reduces to O(n log n).');
}

function formatNum(n) {
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return String(n);
}

function formatBytes(b) {
  if (b >= 1e9) return (b / 1e9).toFixed(1) + ' GB';
  if (b >= 1e6) return (b / 1e6).toFixed(1) + ' MB';
  if (b >= 1e3) return (b / 1e3).toFixed(1) + ' KB';
  return b + ' B';
}

// ── Main ────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const expArg = args.indexOf('--exp');
const seedArg = args.indexOf('--seed');
const exp = expArg >= 0 ? args[expArg + 1] : 'all';
const seed = seedArg >= 0 ? parseInt(args[seedArg + 1], 10) : 2026;

console.log('LEM Corroboration Simulation');
console.log(`Seed: ${seed}, Node.js: ${process.version}`);
console.log('Zero external dependencies. Deterministic PRNG (mulberry32).');

if (exp === 'all' || exp === '1') experiment1(seed);
if (exp === 'all' || exp === '2') experiment2(seed + 3000);
if (exp === 'all' || exp === '3') experiment3(seed + 6000);
if (exp === 'all' || exp === '3b') experiment3b(seed + 7000);
if (exp === 'all' || exp === '5') experiment5(seed + 10000);
if (exp === 'all' || exp === '6') experiment6(seed);
if (exp === 'all' || exp === '7') experiment7(seed + 13000);
if (exp === 'all') scalabilityEstimate();

console.log('\nDone.');
