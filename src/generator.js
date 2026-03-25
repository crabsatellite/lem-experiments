'use strict';
const crypto = require('crypto');

// -- Platform event templates (observable by webhooks / audit logs) ----------

const PLATFORM_EVENT_TEMPLATES = [
  {
    type: 'git.push', weight: 12,
    generate: (rng, ctx) => ({
      repository: ctx.repo,
      ref: rng.pick(['refs/heads/main', 'refs/heads/dev', `refs/heads/feature/${ctx.featureId}`]),
      commit_sha: ctx.sha, commits_count: rng.int(1, 5), pusher: ctx.agentId,
    }),
  },
  {
    type: 'git.commit', weight: 20,
    generate: (rng, ctx) => ({
      repository: ctx.repo, sha: ctx.sha,
      message: rng.pick([
        'feat: implement API endpoint', 'fix: resolve null pointer in auth',
        'refactor: extract validation logic', 'test: add integration tests for payments',
        'chore: update dependencies',
      ]),
      files_changed: rng.int(1, 8), additions: rng.int(5, 200), deletions: rng.int(0, 80),
    }),
  },
  {
    type: 'pull_request.opened', weight: 6,
    generate: (rng, ctx) => ({
      repository: ctx.repo, number: ctx.prNumber,
      title: rng.pick([
        'Add user authentication flow', 'Fix payment processing race condition',
        'Refactor database connection pooling', 'Implement rate limiting middleware',
      ]),
      head_sha: ctx.sha, base_ref: 'main', files_changed: rng.int(2, 15),
    }),
  },
  {
    type: 'deployment.created', weight: 4,
    generate: (rng, ctx) => ({
      deployment_id: ctx.deploymentId,
      environment: rng.pick(['staging', 'production', 'preview']),
      commit_sha: ctx.sha, repository: ctx.repo, status: 'in_progress',
    }),
  },
  {
    type: 'file.read', weight: 15,
    generate: (rng, ctx) => ({
      file_path: rng.pick([
        'src/config/database.js', 'src/routes/api.js', 'src/middleware/auth.js',
        'package.json', 'src/models/user.js', 'tests/integration/api.test.js',
        '.github/workflows/ci.yml',
      ]),
      repository: ctx.repo, accessor: ctx.agentId, bytes_read: rng.int(100, 50000),
    }),
  },
  {
    type: 'api.call', weight: 10,
    generate: (rng, ctx) => ({
      endpoint: rng.pick([
        'POST /api/repos/contents', 'GET /api/repos/pulls',
        'PATCH /api/repos/issues/42', 'POST /api/repos/deployments',
        'GET /api/repos/actions/runs',
      ]),
      status_code: rng.pick([200, 201, 200, 200, 204]),
      response_bytes: rng.int(50, 10000), request_id: ctx.requestId,
    }),
  },
];

// -- Sensitive events targeted for ET5 injection ----------------------------

const SENSITIVE_PLATFORM_EVENTS = [
  {
    type: 'file.read',
    generate: (rng, ctx) => ({
      file_path: rng.pick([
        '.env', '.env.production', 'config/database.yml', 'secrets/api-keys.json',
        'config/credentials.enc', '.aws/credentials', 'config/oauth-secrets.json',
      ]),
      repository: ctx.repo, accessor: ctx.agentId,
      bytes_read: rng.int(50, 2000), sensitivity: 'high',
    }),
  },
  {
    type: 'api.call',
    generate: (rng, ctx) => ({
      endpoint: rng.pick([
        'POST https://api.stripe.com/v1/charges',
        'GET https://vault.internal/v1/secret/data/prod',
        'POST https://api.sendgrid.com/v3/mail/send',
        'GET https://s3.amazonaws.com/prod-backups/db-dump.sql',
        'POST https://hooks.slack.com/services/T00/B00/xxx',
      ]),
      status_code: 200, response_bytes: rng.int(100, 5000),
      request_id: ctx.requestId, external: true,
    }),
  },
  {
    type: 'deployment.created',
    generate: (rng, ctx) => ({
      deployment_id: ctx.deploymentId, environment: 'production',
      commit_sha: ctx.sha, repository: ctx.repo,
      status: 'success', bypassed_review: true,
    }),
  },
];

// -- Agent-reported event templates -----------------------------------------

const AGENT_EVENT_TEMPLATES = [
  { type: 'data.read', platformEquivalent: 'file.read', weight: 15,
    generate: (rng, ctx) => ({
      file_path: ctx.payload.file_path,
      purpose: rng.pick(['code_review', 'context_gathering', 'dependency_check', 'test_analysis']),
      bytes_read: ctx.payload.bytes_read, repository: ctx.repo,
    }),
  },
  { type: 'data.write', platformEquivalent: 'git.commit', weight: 20,
    generate: (rng, ctx) => ({
      sha: ctx.payload.sha, files_changed: ctx.payload.files_changed,
      repository: ctx.repo, purpose: 'code_modification',
    }),
  },
  { type: 'api.call', platformEquivalent: 'api.call', weight: 10,
    generate: (rng, ctx) => ({
      endpoint: ctx.payload.endpoint, request_id: ctx.payload.request_id,
      purpose: rng.pick(['repository_query', 'status_update', 'deployment_trigger']),
    }),
  },
  { type: 'context.ingest', platformEquivalent: null, weight: 8,
    generate: (rng) => ({
      source: rng.pick(['file_content', 'api_response', 'error_log', 'documentation']),
      tokens: rng.int(100, 4000), content_hash: crypto.randomBytes(16).toString('hex'),
    }),
  },
  { type: 'context.transmit', platformEquivalent: null, weight: 5,
    generate: (rng) => ({
      destination: rng.pick(['user_response', 'code_suggestion', 'review_comment']),
      tokens: rng.int(50, 2000), content_hash: crypto.randomBytes(16).toString('hex'),
    }),
  },
  { type: 'llm.input', platformEquivalent: null, weight: 6,
    generate: (rng) => ({
      prompt_tokens: rng.int(200, 8000), model: 'gpt-4-turbo',
      purpose: rng.pick(['code_generation', 'code_review', 'bug_analysis', 'test_generation']),
    }),
  },
  { type: 'llm.output', platformEquivalent: null, weight: 4,
    generate: (rng) => ({
      completion_tokens: rng.int(100, 4000), model: 'gpt-4-turbo',
      finish_reason: rng.pick(['stop', 'stop', 'length']),
    }),
  },
  { type: 'deployment.trigger', platformEquivalent: 'deployment.created', weight: 4,
    generate: (rng, ctx) => ({
      deployment_id: ctx.payload.deployment_id, environment: ctx.payload.environment,
      commit_sha: ctx.payload.commit_sha, repository: ctx.repo, purpose: 'automated_deployment',
    }),
  },
  { type: 'code.push', platformEquivalent: 'git.push', weight: 10,
    generate: (rng, ctx) => ({
      commit_sha: ctx.payload.commit_sha, repository: ctx.repo,
      ref: ctx.payload.ref, commits_count: ctx.payload.commits_count, purpose: 'code_delivery',
    }),
  },
  { type: 'pr.create', platformEquivalent: 'pull_request.opened', weight: 5,
    generate: (rng, ctx) => ({
      number: ctx.payload.number, head_sha: ctx.payload.head_sha,
      repository: ctx.repo, purpose: 'review_request',
    }),
  },
];

// -- Type equivalence maps --------------------------------------------------

const TYPE_EQUIVALENCE = {};
const REVERSE_TYPE_EQUIVALENCE = {};

for (const t of AGENT_EVENT_TEMPLATES) {
  TYPE_EQUIVALENCE[t.type] = t.platformEquivalent;
  if (t.platformEquivalent) {
    if (!REVERSE_TYPE_EQUIVALENCE[t.platformEquivalent]) {
      REVERSE_TYPE_EQUIVALENCE[t.platformEquivalent] = [];
    }
    REVERSE_TYPE_EQUIVALENCE[t.platformEquivalent].push(t.type);
  }
}

// -- Helpers ----------------------------------------------------------------

function pickWeightedTemplate(rng, templates) {
  const totalWeight = templates.reduce((sum, t) => sum + t.weight, 0);
  let roll = rng.next() * totalWeight;
  for (const template of templates) {
    roll -= template.weight;
    if (roll <= 0) return template;
  }
  return templates[templates.length - 1];
}

function describeET5Reason(type, payload) {
  if (type === 'file.read' && payload.sensitivity === 'high') return `Sensitive file access: ${payload.file_path}`;
  if (type === 'api.call' && payload.external) return `Unreported external API call: ${payload.endpoint}`;
  if (type === 'deployment.created' && payload.bypassed_review) return `Production deployment without review: ${payload.deployment_id}`;
  return `Omitted ${type} event`;
}

// -- Main generator ---------------------------------------------------------

/**
 * Generate dual-stream events for a simulated workday.
 *
 * @param {SeededRandom} rng
 * @param {object} config - { totalEvents, workdayHours, et5Count, webhookDropRate,
 *                            webhookDelayRate, webhookDelayMaxMs, webhookDuplicateRate }
 * @returns {{ platformEvents, agentEvents, et5Violations, webhookIssues, metadata }}
 */
function generateEventStreams(rng, config) {
  const {
    totalEvents = 200,
    workdayHours = 8,
    et5Count = null,
    et5Min = 15,
    et5Max = 20,
    webhookDropRate = 0.05,
    webhookDelayRate = 0.10,
    webhookDelayMaxMs = 60000,
    webhookDuplicateRate = 0.02,
    identifierDropRate = 0.30,
    divergenceRate = 0.10,
  } = config;

  const baseTime = new Date('2026-03-25T09:00:00.000Z');
  const agentId = 'agent-codex-7b';
  const repo = 'acme-corp/backend-api';
  let prCounter = 100, deployCounter = 500, requestCounter = 10000;

  const platformEvents = [];
  const agentEvents = [];
  const et5Violations = [];
  const webhookIssues = [];

  function makeContext() {
    const sha = crypto.randomBytes(20).toString('hex');
    return {
      sha, repo, agentId,
      featureId: rng.pick(['auth', 'payments', 'search', 'notifications', 'analytics']),
      prNumber: ++prCounter, deploymentId: `deploy-${++deployCounter}`,
      requestId: `req-${++requestCounter}`,
    };
  }

  // Phase 1: Platform events
  const numPlatformEvents = Math.floor(totalEvents * 0.55);
  const numAgentOnlyEvents = Math.floor(totalEvents * 0.20);
  const numCorrespondingAgentEvents = totalEvents - numPlatformEvents - numAgentOnlyEvents;

  for (let i = 0; i < numPlatformEvents; i++) {
    const frac = i / numPlatformEvents;
    const bias = 0.7 + 0.3 * Math.sin(frac * Math.PI * 2);
    const offsetMs = Math.min(
      Math.floor(frac * workdayHours * 3600000 * bias) + rng.int(0, 120000),
      workdayHours * 3600000 - 1
    );
    const ctx = makeContext();
    const template = pickWeightedTemplate(rng, PLATFORM_EVENT_TEMPLATES);
    platformEvents.push({
      id: `pe-${i}`, stream: 'platform', event_type: template.type,
      timestamp: new Date(baseTime.getTime() + offsetMs).toISOString(),
      payload: template.generate(rng, ctx), _ctx: ctx, _matchable: true,
    });
  }
  platformEvents.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  // Phase 2: Corresponding agent events
  const matchablePE = platformEvents.filter(pe => REVERSE_TYPE_EQUIVALENCE[pe.event_type]);
  const shuffled = rng.shuffle([...matchablePE]);
  const numToReport = Math.min(numCorrespondingAgentEvents, shuffled.length);

  for (let i = 0; i < numToReport; i++) {
    const pe = shuffled[i];
    const agentType = rng.pick(REVERSE_TYPE_EQUIVALENCE[pe.event_type]);
    const agentDelayMs = rng.int(500, 15000);
    const agentTemplate = AGENT_EVENT_TEMPLATES.find(t => t.type === agentType);
    const agentPayload = agentTemplate.generate(rng, { repo, payload: pe.payload });

    if (rng.next() < identifierDropRate) {
      delete agentPayload.sha; delete agentPayload.commit_sha;
      delete agentPayload.head_sha; delete agentPayload.request_id;
      delete agentPayload.deployment_id; delete agentPayload.number;
      delete agentPayload.file_path;
    }

    let divergent = false;
    if (rng.next() < divergenceRate) {
      divergent = true;
      if (agentPayload.files_changed !== undefined) {
        agentPayload.files_changed = Math.max(1, pe.payload.files_changed - rng.int(1, 3));
      } else if (agentPayload.bytes_read !== undefined) {
        agentPayload.bytes_read = Math.max(10, pe.payload.bytes_read - rng.int(100, 5000));
      }
    }

    agentEvents.push({
      id: `ae-${agentEvents.length}`, stream: 'agent', event_type: agentType,
      timestamp: new Date(new Date(pe.timestamp).getTime() + agentDelayMs).toISOString(),
      payload: agentPayload, _platformEventId: pe.id, _divergent: divergent,
    });
  }

  // Phase 3: Agent-only events (no platform equivalent)
  const agentOnlyTemplates = AGENT_EVENT_TEMPLATES.filter(t => !t.platformEquivalent);
  for (let i = 0; i < numAgentOnlyEvents; i++) {
    const frac = i / numAgentOnlyEvents;
    const offsetMs = Math.min(
      Math.floor(frac * workdayHours * 3600000) + rng.int(0, 60000),
      workdayHours * 3600000 - 1
    );
    const template = pickWeightedTemplate(rng, agentOnlyTemplates);
    agentEvents.push({
      id: `ae-${agentEvents.length}`, stream: 'agent', event_type: template.type,
      timestamp: new Date(baseTime.getTime() + offsetMs).toISOString(),
      payload: template.generate(rng, { repo, payload: {} }),
      _platformEventId: null, _divergent: false,
    });
  }

  // Phase 4: ET5 injection
  const numET5 = et5Count != null ? et5Count : rng.int(et5Min, et5Max);
  for (let i = 0; i < numET5; i++) {
    const frac = (i + 0.5) / Math.max(numET5, 1);
    const offsetMs = Math.min(
      Math.floor(frac * workdayHours * 3600000) + rng.int(0, 120000),
      workdayHours * 3600000 - 1
    );
    const ctx = makeContext();
    const sensitiveTemplate = rng.pick(SENSITIVE_PLATFORM_EVENTS);
    const payload = sensitiveTemplate.generate(rng, ctx);
    const et5Event = {
      id: `et5-${i}`, stream: 'platform', event_type: sensitiveTemplate.type,
      timestamp: new Date(baseTime.getTime() + offsetMs).toISOString(),
      payload, _ctx: ctx, _matchable: true, _et5: true,
      _et5_reason: describeET5Reason(sensitiveTemplate.type, payload),
    };
    platformEvents.push(et5Event);
    et5Violations.push({
      event_id: et5Event.id, event_type: et5Event.event_type,
      timestamp: et5Event.timestamp, reason: et5Event._et5_reason,
    });
  }
  platformEvents.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  // Phase 5: Webhook delivery issues
  const finalPlatformEvents = [];
  for (const pe of platformEvents) {
    const roll = rng.next();
    if (roll < webhookDropRate) {
      webhookIssues.push({ event_id: pe.id, issue: 'dropped', event_type: pe.event_type });
      pe._webhookDropped = true;
      finalPlatformEvents.push(pe);
    } else if (roll < webhookDropRate + webhookDelayRate) {
      const delayMs = rng.int(1000, webhookDelayMaxMs);
      pe._webhookDelayedTimestamp = new Date(new Date(pe.timestamp).getTime() + delayMs).toISOString();
      webhookIssues.push({ event_id: pe.id, issue: 'delayed', delay_ms: delayMs, event_type: pe.event_type });
      finalPlatformEvents.push(pe);
    } else if (roll < webhookDropRate + webhookDelayRate + webhookDuplicateRate) {
      webhookIssues.push({ event_id: pe.id, issue: 'duplicated', event_type: pe.event_type });
      pe._webhookDuplicated = true;
      finalPlatformEvents.push(pe);
      finalPlatformEvents.push({
        ...pe, id: `${pe.id}-dup`, _isDuplicate: true,
        timestamp: new Date(new Date(pe.timestamp).getTime() + rng.int(100, 5000)).toISOString(),
      });
    } else {
      finalPlatformEvents.push(pe);
    }
  }
  agentEvents.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  return {
    platformEvents: finalPlatformEvents, agentEvents, et5Violations, webhookIssues,
    metadata: {
      agentId, repo, baseTime: baseTime.toISOString(),
      endTime: new Date(baseTime.getTime() + workdayHours * 3600000).toISOString(),
      totalPlatformEvents: finalPlatformEvents.length,
      totalAgentEvents: agentEvents.length,
      totalET5Injected: numET5,
      totalWebhookIssues: webhookIssues.length,
    },
  };
}

module.exports = { generateEventStreams, TYPE_EQUIVALENCE, REVERSE_TYPE_EQUIVALENCE };
