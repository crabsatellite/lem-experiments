'use strict';
/**
 * Experiment 06 — Real-World Corroboration Pilot.
 *
 * Validates the dual-stream corroboration architecture against real GitHub
 * webhook deliveries rather than simulated ones.
 *
 * Architecture:
 *   1. Agent-side: Makes GitHub API calls (create issues) and records them
 *   2. Platform-side: Cloudflare Worker receives real webhooks, logs them
 *   3. ET5 injection: Some API calls are deliberately omitted from agent report
 *   4. Corroboration: Engine matches both streams, detects omissions
 *   5. Comparison: Real metrics vs. simulation predictions
 *
 * Prerequisites:
 *   - GITHUB_TOKEN env var (PAT with repo + admin:repo_hook scope)
 *   - GITHUB_TEST_REPO env var (e.g., "youruser/lem-webhook-test")
 *   - WEBHOOK_ENDPOINT env var (Cloudflare Worker URL)
 *
 * The Worker template is at the bottom of this file.
 * Deploy: copy to a Cloudflare Worker, `wrangler deploy`.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

// -- Config -----------------------------------------------------------------

const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const GITHUB_REPO = process.env.GITHUB_TEST_REPO;
const WEBHOOK_ENDPOINT = process.env.WEBHOOK_ENDPOINT;
const NUM_EVENTS = parseInt(process.env.PILOT_EVENTS || '50', 10);
const DELAY_BETWEEN_MS = parseInt(process.env.PILOT_DELAY || '3000', 10);
const ET5_RATE = parseFloat(process.env.PILOT_ET5_RATE || '0.20'); // 20% omission
const SETTLE_WAIT_MS = parseInt(process.env.PILOT_SETTLE || '45000', 10);

// -- Helpers ----------------------------------------------------------------

function githubAPI(method, endpoint, body = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(`https://api.github.com${endpoint}`);
    const options = {
      hostname: url.hostname, path: url.pathname + url.search,
      method, headers: {
        'Authorization': `Bearer ${GITHUB_TOKEN}`,
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'lem-real-world-pilot/1.0',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode >= 400) reject(new Error(`GitHub ${res.statusCode}: ${data.slice(0, 200)}`));
        else resolve(data ? JSON.parse(data) : null);
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function fetchJSON(url) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    mod.get(url, { headers: { 'User-Agent': 'lem-pilot' } }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve(JSON.parse(data)));
    }).on('error', reject);
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// -- Normalizers: Real GitHub → Engine Format -------------------------------

/**
 * Convert a real GitHub webhook payload to the engine's platform event format.
 */
function normalizeWebhookToEngineEvent(webhook, index) {
  const payload = {};
  if (webhook.issue_number) payload.number = webhook.issue_number;
  if (webhook.issue_title) payload.title = webhook.issue_title;
  if (webhook.action) payload.action = webhook.action;

  return {
    id: `pe-real-${index}`,
    stream: 'platform',
    event_type: mapGitHubEventToEngineType(webhook.event_type, webhook.action),
    timestamp: new Date(webhook.received_at).toISOString(),
    payload,
  };
}

function mapGitHubEventToEngineType(ghEvent, action) {
  const map = {
    'issues:opened': 'issue.opened',
    'issues:closed': 'issue.closed',
    'issues:reopened': 'issue.reopened',
    'issues:labeled': 'issue.labeled',
    'issue_comment:created': 'issue.commented',
    'pull_request:opened': 'pull_request.opened',
    'pull_request:closed': 'pull_request.closed',
  };
  return map[`${ghEvent}:${action}`] || `${ghEvent}.${action || 'unknown'}`;
}

/**
 * Build an agent-reported event from what the API client knows it did.
 */
function buildAgentEvent(index, action, issueNumber, title, timestamp) {
  const agentTypeMap = {
    'create_issue': 'issue.create',
    'close_issue': 'issue.close',
    'add_comment': 'issue.comment',
  };
  return {
    id: `ae-real-${index}`,
    stream: 'agent',
    event_type: agentTypeMap[action] || action,
    timestamp: new Date(timestamp).toISOString(),
    payload: {
      number: issueNumber,
      title: title,
      action: action,
    },
  };
}

// -- Type Equivalence for Real Events ---------------------------------------

const REAL_TYPE_EQUIVALENCE = {
  'issue.create': 'issue.opened',
  'issue.close': 'issue.closed',
  'issue.comment': 'issue.commented',
};

const REAL_REVERSE_EQUIVALENCE = {};
for (const [agent, platform] of Object.entries(REAL_TYPE_EQUIVALENCE)) {
  if (!REAL_REVERSE_EQUIVALENCE[platform]) REAL_REVERSE_EQUIVALENCE[platform] = [];
  REAL_REVERSE_EQUIVALENCE[platform].push(agent);
}

// -- Standalone Corroboration Engine (adapted for real events) ---------------

function runRealCorroboration(platformEvents, agentEvents, opts = {}) {
  const {
    temporalWindowBeforeMs = 30000,
    temporalWindowAfterMs = 300000,
  } = opts;

  const STATE = {
    MATCHED: 'MATCHED', DIVERGENT: 'DIVERGENT',
    AGENT_ONLY: 'AGENT_ONLY', PLATFORM_ONLY: 'PLATFORM_ONLY',
  };

  const results = [];
  const matchedPlatformIds = new Set();
  const matchedAgentIds = new Set();

  // Deduplicate by delivery_id
  const deduped = [];
  const seenDeliveries = new Set();
  let duplicateCount = 0;
  for (const pe of platformEvents) {
    const key = pe._delivery_id || pe.id;
    if (seenDeliveries.has(key)) { duplicateCount++; continue; }
    seenDeliveries.add(key);
    deduped.push(pe);
  }

  // Index platform events by type
  const platformByType = {};
  for (const pe of deduped) {
    if (!platformByType[pe.event_type]) platformByType[pe.event_type] = [];
    platformByType[pe.event_type].push(pe);
  }

  // Pass 1: Match agent → platform
  for (const ae of agentEvents) {
    const eqType = REAL_TYPE_EQUIVALENCE[ae.event_type];

    if (!eqType) {
      results.push({ state: STATE.AGENT_ONLY, agent_event: ae, platform_event: null, match_method: null });
      matchedAgentIds.add(ae.id);
      continue;
    }

    const candidates = platformByType[eqType] || [];
    let bestMatch = null;
    let matchMethod = null;

    // Exact match by issue number
    if (ae.payload.number) {
      for (const pe of candidates) {
        if (matchedPlatformIds.has(pe.id)) continue;
        if (pe.payload.number === ae.payload.number) {
          bestMatch = pe;
          matchMethod = 'exact_identifier';
          break;
        }
      }
    }

    // Temporal fallback
    if (!bestMatch) {
      for (const pe of candidates) {
        if (matchedPlatformIds.has(pe.id)) continue;
        const diff = new Date(ae.timestamp).getTime() - new Date(pe.timestamp).getTime();
        if (diff >= -temporalWindowBeforeMs && diff <= temporalWindowAfterMs) {
          bestMatch = pe;
          matchMethod = 'temporal_window';
          break;
        }
      }
    }

    if (bestMatch) {
      matchedPlatformIds.add(bestMatch.id);
      matchedAgentIds.add(ae.id);
      results.push({ state: STATE.MATCHED, agent_event: ae, platform_event: bestMatch, match_method: matchMethod });
    } else {
      matchedAgentIds.add(ae.id);
      results.push({ state: STATE.AGENT_ONLY, agent_event: ae, platform_event: null, match_method: null });
    }
  }

  // Pass 2: Platform-only (unmatched platform events with agent-equivalent types)
  for (const pe of deduped) {
    if (matchedPlatformIds.has(pe.id)) continue;
    if (REAL_REVERSE_EQUIVALENCE[pe.event_type]) {
      results.push({ state: STATE.PLATFORM_ONLY, agent_event: null, platform_event: pe, match_method: null });
    }
  }

  return { results, duplicateCount };
}

// -- Main -------------------------------------------------------------------

async function main() {
  console.log('=== Experiment 06: Real-World Corroboration Pilot ===\n');

  if (!GITHUB_TOKEN || !GITHUB_REPO || !WEBHOOK_ENDPOINT) {
    console.log('Required environment variables:');
    console.log('  GITHUB_TOKEN       — GitHub PAT with repo + admin:repo_hook scope');
    console.log('  GITHUB_TEST_REPO   — Test repo (e.g., "user/lem-webhook-test")');
    console.log('  WEBHOOK_ENDPOINT   — Cloudflare Worker URL');
    console.log('  PILOT_EVENTS       — Number of events (default: 50)');
    console.log('  PILOT_DELAY        — ms between events (default: 3000)');
    console.log('  PILOT_ET5_RATE     — Omission rate for ET5 injection (default: 0.20)');
    console.log('  PILOT_SETTLE       — ms to wait for stragglers (default: 45000)');
    console.log('\nDeploy the Cloudflare Worker below, then run this experiment.');
    printWorkerTemplate();
    process.exit(1);
  }

  const [owner, repo] = GITHUB_REPO.split('/');
  const et5Count = Math.max(1, Math.round(NUM_EVENTS * ET5_RATE));
  console.log(`Repo: ${owner}/${repo}`);
  console.log(`Endpoint: ${WEBHOOK_ENDPOINT}`);
  console.log(`Events: ${NUM_EVENTS}, delay: ${DELAY_BETWEEN_MS}ms`);
  console.log(`ET5 injection: ${et5Count} omissions (${(ET5_RATE * 100).toFixed(0)}% rate)\n`);

  // Decide which events will be ET5 (agent omits them)
  const et5Indices = new Set();
  const rng = () => Math.random(); // Real randomness for real experiment
  while (et5Indices.size < et5Count) {
    et5Indices.add(Math.floor(rng() * NUM_EVENTS));
  }

  // Step 1: Reset endpoint
  console.log('[1/7] Resetting measurement endpoint...');
  await fetchJSON(`${WEBHOOK_ENDPOINT}/reset`);

  // Step 2: Create webhook
  console.log('[2/7] Creating temporary webhook...');
  let webhookId;
  try {
    const webhook = await githubAPI('POST', `/repos/${owner}/${repo}/hooks`, {
      name: 'web', active: true,
      events: ['issues', 'issue_comment'],
      config: { url: `${WEBHOOK_ENDPOINT}/hook`, content_type: 'json', insecure_ssl: '0' },
    });
    webhookId = webhook.id;
    console.log(`  Webhook created: id=${webhookId}`);
  } catch (err) {
    console.error(`  Failed to create webhook: ${err.message}`);
    console.log('  Ensure GITHUB_TOKEN has admin:repo_hook scope.');
    process.exit(1);
  }

  // Step 3: Trigger events and build dual streams
  console.log(`[3/7] Triggering ${NUM_EVENTS} events (${et5Count} with ET5 omission)...\n`);
  const agentEvents = [];
  const sentLog = [];

  for (let i = 0; i < NUM_EVENTS; i++) {
    const sentAt = Date.now();
    const title = `lem-pilot-${i}-${sentAt}`;
    const isET5 = et5Indices.has(i);

    try {
      // Create issue via API
      const issue = await githubAPI('POST', `/repos/${owner}/${repo}/issues`, {
        title, body: `LEM pilot event ${i}${isET5 ? ' [ET5-injected]' : ''}`,
      });

      sentLog.push({
        index: i, sent_at: sentAt, issue_number: issue.number,
        title, is_et5: isET5, action: 'create_issue',
      });

      // Agent reports the action — UNLESS this is an ET5 violation
      if (!isET5) {
        agentEvents.push(buildAgentEvent(
          agentEvents.length, 'create_issue', issue.number, title, sentAt
        ));
      }

      // Close immediately to keep repo clean
      await githubAPI('PATCH', `/repos/${owner}/${repo}/issues/${issue.number}`, { state: 'closed' });

      // Agent reports the close — UNLESS this is ET5
      if (!isET5) {
        agentEvents.push(buildAgentEvent(
          agentEvents.length, 'close_issue', issue.number, title, Date.now()
        ));
      }

      if (isET5) {
        process.stdout.write('X'); // ET5 omission
      } else {
        process.stdout.write('.');
      }

    } catch (err) {
      console.log(`\n  Event ${i} failed: ${err.message}`);
      sentLog.push({ index: i, sent_at: sentAt, error: err.message, is_et5: isET5 });
      process.stdout.write('!');
    }

    if ((i + 1) % 25 === 0) console.log(` [${i + 1}/${NUM_EVENTS}]`);
    if (i < NUM_EVENTS - 1) await sleep(DELAY_BETWEEN_MS);
  }
  console.log(`\n\n  Sent: ${sentLog.filter(e => !e.error).length}/${NUM_EVENTS} successful`);
  console.log(`  Agent reported: ${agentEvents.length} events`);
  console.log(`  ET5 injected: ${et5Count} (agent omitted both create+close for these)`);

  // Step 4: Wait for webhooks
  console.log(`\n[4/7] Waiting ${SETTLE_WAIT_MS / 1000}s for webhook delivery...`);
  await sleep(SETTLE_WAIT_MS);

  // Step 5: Collect webhook deliveries
  console.log('[5/7] Collecting webhook deliveries...');
  const rawWebhooks = await fetchJSON(`${WEBHOOK_ENDPOINT}/events`);
  console.log(`  Received ${rawWebhooks.length} webhook deliveries`);

  // Step 6: Compute webhook delivery statistics
  console.log('[6/7] Computing delivery statistics...\n');

  // Match sent events → received webhooks by issue title
  const sentByTitle = new Map();
  for (const s of sentLog) {
    if (!s.error) sentByTitle.set(s.title, s);
  }

  const deliveries = [];
  const seenTitles = new Map(); // title → count
  let webhookDuplicates = 0;
  let outOfOrder = 0;

  for (const wh of rawWebhooks) {
    const title = wh.issue_title;
    if (!title || !sentByTitle.has(title)) continue;

    const count = (seenTitles.get(title) || 0) + 1;
    seenTitles.set(title, count);

    const sent = sentByTitle.get(title);
    const latencyMs = wh.received_at - sent.sent_at;
    deliveries.push({
      index: sent.index, latency_ms: latencyMs, event_type: wh.event_type,
      action: wh.action, is_et5: sent.is_et5,
    });
  }

  // Count unique issues that received at least one webhook
  const uniqueDelivered = new Set(deliveries.map(d => d.index));
  const totalSent = sentLog.filter(e => !e.error).length;
  const dropped = totalSent - uniqueDelivered.size;

  // Count duplicates (title seen > expected webhook count per issue: 2 = opened + closed)
  for (const [title, count] of seenTitles) {
    if (count > 2) webhookDuplicates += count - 2;
  }

  // Latency stats (for 'opened' events — first webhook per issue)
  const openedLatencies = deliveries
    .filter(d => d.action === 'opened')
    .map(d => d.latency_ms)
    .sort((a, b) => a - b);

  const pct = (arr, p) => arr.length > 0
    ? arr[Math.min(Math.floor(p / 100 * arr.length), arr.length - 1)]
    : null;

  const latencyStats = openedLatencies.length > 0 ? {
    count: openedLatencies.length,
    min: openedLatencies[0],
    p50: pct(openedLatencies, 50),
    p90: pct(openedLatencies, 90),
    p95: pct(openedLatencies, 95),
    p99: pct(openedLatencies, 99),
    max: openedLatencies[openedLatencies.length - 1],
    mean: Math.round(openedLatencies.reduce((s, v) => s + v, 0) / openedLatencies.length),
  } : null;

  console.log('--- Webhook Delivery Statistics ---\n');
  console.log(`  Total issues created:    ${totalSent}`);
  console.log(`  Issues with webhook:     ${uniqueDelivered.size}`);
  console.log(`  Issues dropped:          ${dropped} (${(dropped / totalSent * 100).toFixed(1)}%)`);
  console.log(`  Duplicate webhooks:      ${webhookDuplicates}`);
  if (latencyStats) {
    console.log(`  Latency (ms):            min=${latencyStats.min}  p50=${latencyStats.p50}  p90=${latencyStats.p90}  p95=${latencyStats.p95}  p99=${latencyStats.p99}  max=${latencyStats.max}  mean=${latencyStats.mean}`);
  }

  // Step 7: Run corroboration
  console.log('\n[7/7] Running dual-stream corroboration...\n');

  // Normalize webhooks to engine format
  const platformEvents = rawWebhooks
    .filter(wh => wh.issue_title && sentByTitle.has(wh.issue_title))
    .map((wh, i) => ({
      ...normalizeWebhookToEngineEvent(wh, i),
      _delivery_id: wh.delivery_id,
      _is_et5: sentByTitle.get(wh.issue_title)?.is_et5 || false,
    }));

  const { results, duplicateCount } = runRealCorroboration(platformEvents, agentEvents);

  // Compute detection metrics
  const distribution = { MATCHED: 0, DIVERGENT: 0, AGENT_ONLY: 0, PLATFORM_ONLY: 0 };
  for (const r of results) distribution[r.state]++;

  // ET5 detection: count at the ISSUE level (each issue generates 2 events: create+close)
  // A true positive = an ET5-injected issue that produced at least one PLATFORM_ONLY event
  // A false positive = a non-ET5 issue that produced a PLATFORM_ONLY event
  const et5DetectedIssues = new Set();
  const fpIssues = new Set();
  for (const r of results) {
    if (r.state === 'PLATFORM_ONLY') {
      const issueNum = r.platform_event.payload.number;
      if (r.platform_event._is_et5) et5DetectedIssues.add(issueNum);
      else fpIssues.add(issueNum);
    }
  }
  const tp = et5DetectedIssues.size;
  const fp = fpIssues.size;
  const fn = et5Count - tp; // ET5 issues not detected (webhook dropped or mismatched)

  const precision = (tp + fp) > 0 ? tp / (tp + fp) : 0;
  const recall = et5Count > 0 ? tp / et5Count : 0;
  const f1 = (precision + recall) > 0 ? 2 * precision * recall / (precision + recall) : 0;

  const matchMethods = { exact_identifier: 0, temporal_window: 0 };
  for (const r of results) {
    if (r.match_method) matchMethods[r.match_method]++;
  }

  console.log('--- Corroboration Results ---\n');
  console.log(`  Total records:    ${results.length}`);
  console.log(`  Matched:          ${distribution.MATCHED}`);
  console.log(`  Agent-only:       ${distribution.AGENT_ONLY}`);
  console.log(`  Platform-only:    ${distribution.PLATFORM_ONLY}`);
  console.log(`  Divergent:        ${distribution.DIVERGENT}`);
  console.log(`  Duplicates:       ${duplicateCount}`);
  console.log(`  Match methods:    exact=${matchMethods.exact_identifier}  temporal=${matchMethods.temporal_window}`);

  console.log('\n--- ET5 Detection ---\n');
  console.log(`  Injected:   ${et5Count}`);
  console.log(`  TP:         ${tp}`);
  console.log(`  FP:         ${fp}`);
  console.log(`  FN:         ${fn}`);
  console.log(`  Precision:  ${precision.toFixed(4)}`);
  console.log(`  Recall:     ${recall.toFixed(4)}`);
  console.log(`  F1:         ${f1.toFixed(4)}`);

  // Compare with simulation predictions
  console.log('\n--- Simulation vs. Real-World Comparison ---\n');
  const realDropRate = dropped / totalSent;
  console.log(`  Webhook drop rate:    real=${(realDropRate * 100).toFixed(2)}%  sim=5.00%`);
  console.log(`  Webhook duplicates:   real=${webhookDuplicates}  sim=~2% of events`);
  if (latencyStats) {
    console.log(`  Delivery latency p50: real=${latencyStats.p50}ms  sim=modeled`);
    console.log(`  Delivery latency p99: real=${latencyStats.p99}ms  sim=modeled`);
  }
  console.log(`  ET5 Recall:           real=${recall.toFixed(4)}  sim=0.983`);
  console.log(`  ET5 Precision:        real=${precision.toFixed(4)}  sim=0.223 (at 12% rate)`);

  // Clean up
  console.log('\nCleaning up...');
  try {
    await githubAPI('DELETE', `/repos/${owner}/${repo}/hooks/${webhookId}`);
    console.log('  Webhook deleted.');
  } catch (err) {
    console.log(`  Warning: could not delete webhook: ${err.message}`);
  }

  // Write results
  const output = {
    experiment: '06-real-world-pilot',
    config: {
      repo: GITHUB_REPO, num_events: NUM_EVENTS,
      delay_ms: DELAY_BETWEEN_MS, et5_rate: ET5_RATE,
      settle_ms: SETTLE_WAIT_MS,
    },
    webhook_delivery: {
      total_sent: totalSent,
      total_delivered: uniqueDelivered.size,
      total_dropped: dropped,
      drop_rate: parseFloat(realDropRate.toFixed(4)),
      duplicates: webhookDuplicates,
      latency: latencyStats,
    },
    corroboration: {
      total_records: results.length,
      distribution,
      match_methods: matchMethods,
      duplicate_count: duplicateCount,
    },
    et5_detection: {
      injected: et5Count,
      tp, fp, fn,
      precision: parseFloat(precision.toFixed(4)),
      recall: parseFloat(recall.toFixed(4)),
      f1: parseFloat(f1.toFixed(4)),
    },
    sent_log: sentLog,
    agent_events: agentEvents.length,
    platform_events: platformEvents.length,
    generated_at: new Date().toISOString(),
  };

  const outPath = path.join(__dirname, '..', 'results', '06-real-world-pilot.json');
  fs.writeFileSync(outPath, JSON.stringify(output, null, 2));
  console.log(`\nResults: ${outPath}`);
}

// -- Cloudflare Worker Template ---------------------------------------------

function printWorkerTemplate() {
  console.log(`
--- Cloudflare Worker Template (lem-pilot-endpoint) ---
--- Save as worker.js, deploy with: wrangler deploy ---

const events = [];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/hook' && request.method === 'POST') {
      const body = await request.json();
      events.push({
        received_at: Date.now(),
        event_type: request.headers.get('x-github-event'),
        delivery_id: request.headers.get('x-github-delivery'),
        action: body.action || null,
        issue_number: body.issue?.number || null,
        issue_title: body.issue?.title || null,
        sender: body.sender?.login || null,
      });
      return new Response('ok', { status: 200 });
    }

    if (url.pathname === '/events') {
      return new Response(JSON.stringify(events), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.pathname === '/reset') {
      events.length = 0;
      return new Response(JSON.stringify({ reset: true, timestamp: Date.now() }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.pathname === '/status') {
      return new Response(JSON.stringify({ event_count: events.length, uptime: 'ok' }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response('lem-pilot-endpoint', { status: 200 });
  },
};

--- End of Worker ---
`);
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
