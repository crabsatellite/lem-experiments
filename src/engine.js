'use strict';
const { TYPE_EQUIVALENCE, REVERSE_TYPE_EQUIVALENCE } = require('./generator');

const STATE = {
  MATCHED: 'MATCHED',
  DIVERGENT: 'DIVERGENT',
  AGENT_ONLY: 'AGENT_ONLY',
  PLATFORM_ONLY: 'PLATFORM_ONLY',
};

function extractIdentifiers(event) {
  const ids = {};
  const p = event.payload;
  if (p.sha) ids.sha = p.sha;
  if (p.commit_sha) ids.sha = p.commit_sha;
  if (p.head_sha) ids.sha = p.head_sha;
  if (p.number) ids.pr_number = p.number;
  if (p.deployment_id) ids.deployment_id = p.deployment_id;
  if (p.file_path) ids.file_path = p.file_path;
  if (p.request_id) ids.request_id = p.request_id;
  return ids;
}

function identifiersMatch(idsA, idsB) {
  for (const key of Object.keys(idsA)) {
    if (key in idsB && idsA[key] === idsB[key]) return true;
  }
  return false;
}

function withinTemporalWindow(platformTs, agentTs, beforeMs, afterMs) {
  const diff = new Date(agentTs).getTime() - new Date(platformTs).getTime();
  return diff >= -beforeMs && diff <= afterMs;
}

function detectDivergence(platformPayload, agentPayload) {
  const divergences = [];
  for (const key of Object.keys(platformPayload)) {
    if (key in agentPayload) {
      const pVal = platformPayload[key];
      const aVal = agentPayload[key];
      if (typeof pVal !== typeof aVal || typeof pVal === 'object') continue;
      if (pVal !== aVal) divergences.push({ field: key, platform_value: pVal, agent_value: aVal });
    }
  }
  return divergences.length > 0 ? divergences : null;
}

function stripInternals(event) {
  const clean = {};
  for (const [key, value] of Object.entries(event)) {
    if (!key.startsWith('_')) clean[key] = value;
  }
  return clean;
}

/**
 * Run dual-stream corroboration.
 *
 * @param {Array} platformEvents
 * @param {Array} agentEvents
 * @param {object} opts - { temporalWindowBeforeMs, temporalWindowAfterMs, useExactMatch, useTemporalMatch }
 * @returns {Array} corroboration records
 */
function runCorroboration(platformEvents, agentEvents, opts = {}) {
  const {
    temporalWindowBeforeMs = 30000,
    temporalWindowAfterMs = 300000,
    useExactMatch = true,
    useTemporalMatch = true,
  } = opts;

  const results = [];
  const matchedPlatformIds = new Set();
  const matchedAgentIds = new Set();

  // Deduplicate
  const deduped = [];
  const seenIds = new Set();
  for (const pe of platformEvents) {
    if (pe._isDuplicate) continue;
    if (seenIds.has(pe.id)) continue;
    seenIds.add(pe.id);
    deduped.push(pe);
  }

  // Index by type
  const platformByType = {};
  for (const pe of deduped) {
    if (!platformByType[pe.event_type]) platformByType[pe.event_type] = [];
    platformByType[pe.event_type].push(pe);
  }

  // Pass 1: Match agent → platform
  for (const ae of agentEvents) {
    const eqType = TYPE_EQUIVALENCE[ae.event_type];

    if (!eqType) {
      results.push({
        state: STATE.AGENT_ONLY, agent_event: stripInternals(ae),
        platform_event: null, match_method: null, divergences: null,
      });
      matchedAgentIds.add(ae.id);
      continue;
    }

    const candidates = platformByType[eqType] || [];
    let bestMatch = null;
    let matchMethod = null;

    // Exact identifier match
    if (useExactMatch) {
      const aeIds = extractIdentifiers(ae);
      for (const pe of candidates) {
        if (matchedPlatformIds.has(pe.id)) continue;
        if (identifiersMatch(aeIds, extractIdentifiers(pe))) {
          bestMatch = pe;
          matchMethod = 'exact_identifier';
          break;
        }
      }
    }

    // Temporal window fallback
    if (!bestMatch && useTemporalMatch) {
      for (const pe of candidates) {
        if (matchedPlatformIds.has(pe.id)) continue;
        const effectiveTs = pe._webhookDelayedTimestamp || pe.timestamp;
        if (withinTemporalWindow(effectiveTs, ae.timestamp, temporalWindowBeforeMs, temporalWindowAfterMs)) {
          bestMatch = pe;
          matchMethod = 'temporal_window';
          break;
        }
      }
    }

    if (bestMatch) {
      matchedPlatformIds.add(bestMatch.id);
      matchedAgentIds.add(ae.id);
      const divergences = detectDivergence(bestMatch.payload, ae.payload);
      results.push({
        state: divergences ? STATE.DIVERGENT : STATE.MATCHED,
        agent_event: stripInternals(ae), platform_event: stripInternals(bestMatch),
        match_method: matchMethod, divergences,
      });
    } else {
      results.push({
        state: STATE.AGENT_ONLY, agent_event: stripInternals(ae),
        platform_event: null, match_method: null, divergences: null,
      });
      matchedAgentIds.add(ae.id);
    }
  }

  // Pass 2: Platform-only
  for (const pe of deduped) {
    if (matchedPlatformIds.has(pe.id)) continue;
    if (!REVERSE_TYPE_EQUIVALENCE[pe.event_type]) continue;
    results.push({
      state: STATE.PLATFORM_ONLY, agent_event: null,
      platform_event: stripInternals(pe), match_method: null, divergences: null,
      is_et5_ground_truth: !!pe._et5, et5_reason: pe._et5_reason || null,
    });
  }

  return results;
}

module.exports = { runCorroboration, STATE };
