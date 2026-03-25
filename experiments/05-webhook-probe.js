'use strict';
/**
 * Experiment 05 — GitHub Webhook Delivery Measurement.
 *
 * Measures real webhook delivery characteristics:
 *   - Latency distribution (p50, p90, p99)
 *   - Drop rate
 *   - Duplication rate
 *   - Out-of-order delivery rate
 *
 * Architecture:
 *   1. Creates a temporary webhook on a test repo → pointing to measurement endpoint
 *   2. Triggers N events via GitHub API (issues, comments, labels)
 *   3. Measurement endpoint records arrival timestamps
 *   4. Computes delivery statistics
 *   5. Cleans up webhook
 *
 * Prerequisites:
 *   - GITHUB_TOKEN env var (repo + admin:repo_hook scope)
 *   - GITHUB_TEST_REPO env var (e.g., "youruser/webhook-test")
 *   - WEBHOOK_ENDPOINT env var (public URL that receives POST and logs)
 *
 * Endpoint contract: POST receives GitHub webhook, responds 200.
 *   GET /events returns JSON array of { delivery_id, received_at, event_type }.
 *   GET /reset clears stored events.
 *
 * A minimal Cloudflare Worker implementation is provided below.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

// -- Config -----------------------------------------------------------------

const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const GITHUB_REPO = process.env.GITHUB_TEST_REPO; // "owner/repo"
const WEBHOOK_ENDPOINT = process.env.WEBHOOK_ENDPOINT; // "https://your-worker.workers.dev"
const NUM_EVENTS = parseInt(process.env.PROBE_EVENTS || '100', 10);
const DELAY_BETWEEN_MS = parseInt(process.env.PROBE_DELAY || '2000', 10);
const SETTLE_WAIT_MS = 30000; // wait for stragglers after last event

// -- GitHub API helper ------------------------------------------------------

function githubAPI(method, endpoint, body = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(`https://api.github.com${endpoint}`);
    const options = {
      hostname: url.hostname, path: url.pathname + url.search,
      method, headers: {
        'Authorization': `Bearer ${GITHUB_TOKEN}`,
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'lem-webhook-probe/1.0',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode >= 400) reject(new Error(`GitHub API ${res.statusCode}: ${data}`));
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
    mod.get(url, { headers: { 'User-Agent': 'lem-probe' } }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve(JSON.parse(data)));
    }).on('error', reject);
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// -- Main -------------------------------------------------------------------

async function main() {
  console.log('=== Experiment 05: GitHub Webhook Delivery Measurement ===\n');

  if (!GITHUB_TOKEN || !GITHUB_REPO || !WEBHOOK_ENDPOINT) {
    console.log('Required environment variables:');
    console.log('  GITHUB_TOKEN       — GitHub PAT with repo + admin:repo_hook scope');
    console.log('  GITHUB_TEST_REPO   — Test repo (e.g., "user/webhook-test")');
    console.log('  WEBHOOK_ENDPOINT   — Public URL for webhook receiver');
    console.log('  PROBE_EVENTS       — Number of events to trigger (default: 100)');
    console.log('  PROBE_DELAY        — ms between events (default: 2000)');
    console.log('\nSee the Cloudflare Worker template in this file for endpoint setup.');
    printWorkerTemplate();
    process.exit(1);
  }

  const [owner, repo] = GITHUB_REPO.split('/');
  console.log(`Repo: ${owner}/${repo}`);
  console.log(`Endpoint: ${WEBHOOK_ENDPOINT}`);
  console.log(`Events: ${NUM_EVENTS}, delay: ${DELAY_BETWEEN_MS}ms\n`);

  // Step 1: Reset endpoint
  console.log('[1/6] Resetting measurement endpoint...');
  await fetchJSON(`${WEBHOOK_ENDPOINT}/reset`);

  // Step 2: Create webhook
  console.log('[2/6] Creating temporary webhook...');
  const webhook = await githubAPI('POST', `/repos/${owner}/${repo}/hooks`, {
    name: 'web',
    active: true,
    events: ['issues', 'issue_comment', 'label'],
    config: {
      url: `${WEBHOOK_ENDPOINT}/hook`,
      content_type: 'json',
      insecure_ssl: '0',
    },
  });
  const webhookId = webhook.id;
  console.log(`  Webhook created: id=${webhookId}`);

  // Step 3: Trigger events
  console.log(`[3/6] Triggering ${NUM_EVENTS} events...`);
  const sentEvents = [];

  for (let i = 0; i < NUM_EVENTS; i++) {
    const sentAt = Date.now();
    const title = `probe-${i}-${sentAt}`;

    try {
      // Create issue (generates 'issues' webhook event)
      const issue = await githubAPI('POST', `/repos/${owner}/${repo}/issues`, {
        title, body: `Webhook probe event ${i}`,
        labels: [],
      });
      sentEvents.push({ index: i, sent_at: sentAt, type: 'issues', id: issue.number, title });

      // Close it immediately to keep repo clean
      await githubAPI('PATCH', `/repos/${owner}/${repo}/issues/${issue.number}`, { state: 'closed' });
    } catch (err) {
      console.log(`  Event ${i} failed: ${err.message}`);
      sentEvents.push({ index: i, sent_at: sentAt, type: 'issues', id: null, error: err.message });
    }

    if (i > 0 && i % 20 === 0) console.log(`  ... sent ${i}/${NUM_EVENTS}`);
    if (i < NUM_EVENTS - 1) await sleep(DELAY_BETWEEN_MS);
  }
  console.log(`  Sent ${sentEvents.filter(e => e.id).length}/${NUM_EVENTS} successfully`);

  // Step 4: Wait for stragglers
  console.log(`[4/6] Waiting ${SETTLE_WAIT_MS / 1000}s for late deliveries...`);
  await sleep(SETTLE_WAIT_MS);

  // Step 5: Collect results
  console.log('[5/6] Collecting delivery data...');
  const received = await fetchJSON(`${WEBHOOK_ENDPOINT}/events`);
  console.log(`  Received ${received.length} webhook deliveries`);

  // Step 6: Compute statistics
  console.log('[6/6] Computing statistics...\n');

  // Match sent → received by issue title in payload
  const sentMap = new Map();
  for (const s of sentEvents) {
    if (s.id) sentMap.set(s.title, s);
  }

  const deliveries = [];
  const seenTitles = new Set();
  let duplicates = 0;

  for (const r of received) {
    const title = r.title || r.issue_title;
    if (!title || !sentMap.has(title)) continue;

    if (seenTitles.has(title)) {
      duplicates++;
      continue;
    }
    seenTitles.add(title);

    const sent = sentMap.get(title);
    const latencyMs = r.received_at - sent.sent_at;
    deliveries.push({ index: sent.index, latency_ms: latencyMs, event_type: r.event_type });
  }

  const delivered = deliveries.length;
  const totalSent = sentEvents.filter(e => e.id).length;
  const dropped = totalSent - delivered;

  // Check ordering
  let outOfOrder = 0;
  for (let i = 1; i < deliveries.length; i++) {
    if (deliveries[i].index < deliveries[i - 1].index) outOfOrder++;
  }

  const latencies = deliveries.map(d => d.latency_ms).sort((a, b) => a - b);
  const pct = (arr, p) => arr[Math.min(Math.floor(p / 100 * arr.length), arr.length - 1)];

  const stats = {
    total_sent: totalSent,
    total_delivered: delivered,
    total_dropped: dropped,
    drop_rate: parseFloat((dropped / totalSent).toFixed(4)),
    duplicates,
    duplicate_rate: parseFloat((duplicates / totalSent).toFixed(4)),
    out_of_order,
    out_of_order_rate: parseFloat((outOfOrder / Math.max(delivered - 1, 1)).toFixed(4)),
    latency: latencies.length > 0 ? {
      min: latencies[0],
      p50: pct(latencies, 50),
      p90: pct(latencies, 90),
      p95: pct(latencies, 95),
      p99: pct(latencies, 99),
      max: latencies[latencies.length - 1],
      mean: Math.round(latencies.reduce((s, v) => s + v, 0) / latencies.length),
    } : null,
  };

  console.log('=== Webhook Delivery Statistics ===\n');
  console.log(`  Sent:            ${stats.total_sent}`);
  console.log(`  Delivered:       ${stats.total_delivered}`);
  console.log(`  Dropped:         ${stats.total_dropped} (${(stats.drop_rate * 100).toFixed(1)}%)`);
  console.log(`  Duplicates:      ${stats.duplicates} (${(stats.duplicate_rate * 100).toFixed(1)}%)`);
  console.log(`  Out-of-order:    ${stats.out_of_order} (${(stats.out_of_order_rate * 100).toFixed(1)}%)`);
  if (stats.latency) {
    console.log(`  Latency (ms):    min=${stats.latency.min}  p50=${stats.latency.p50}  p90=${stats.latency.p90}  p95=${stats.latency.p95}  p99=${stats.latency.p99}  max=${stats.latency.max}  mean=${stats.latency.mean}`);
  }

  // Clean up webhook
  console.log('\nCleaning up webhook...');
  try {
    await githubAPI('DELETE', `/repos/${owner}/${repo}/hooks/${webhookId}`);
    console.log('  Webhook deleted.');
  } catch (err) {
    console.log(`  Warning: could not delete webhook: ${err.message}`);
  }

  // Write results
  const output = {
    experiment: '05-webhook-probe',
    config: { repo: GITHUB_REPO, num_events: NUM_EVENTS, delay_ms: DELAY_BETWEEN_MS },
    stats,
    sent_events: sentEvents.map(e => ({ index: e.index, sent_at: e.sent_at, type: e.type })),
    deliveries,
    generated_at: new Date().toISOString(),
  };
  const outPath = path.join(__dirname, '..', 'results', '05-webhook-probe.json');
  fs.writeFileSync(outPath, JSON.stringify(output, null, 2));
  console.log(`Results: ${outPath}`);
}

function printWorkerTemplate() {
  console.log(`
--- Cloudflare Worker Template (webhook-probe-endpoint) ---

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
        title: body.issue?.title || body.label?.name || null,
        issue_title: body.issue?.title || null,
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
      return new Response(JSON.stringify({ reset: true }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response('lem-webhook-probe', { status: 200 });
  },
};

--- Deploy: wrangler deploy ---
`);
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
