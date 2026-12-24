'use strict';

const { HOUR_MS } = require('../core/affect');

const STALE_INTEREST_MS = 30 * 24 * HOUR_MS;

function normalizeText(s) {
  return String(s || '').trim().toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function bigramSet(s) {
  const chars = Array.from(s);
  const out = new Set();
  for (let i = 0; i < chars.length - 1; i++) {
    out.add(chars[i] + chars[i + 1]);
  }
  return out;
}

function bigramSimilarity(a, b) {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.length < 6 || nb.length < 6) return 0;
  const setA = bigramSet(na);
  const setB = bigramSet(nb);
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const g of setA) {
    if (setB.has(g)) inter += 1;
  }
  return inter / (setA.size + setB.size - inter);
}

/**
 * Low-frequency self-maintenance ("soul metabolism"):
 * - Low-risk actions auto-apply (expired open threads -> deferred; well-supported trial experience -> active).
 * - Sensitive or ambiguous actions are queued into metabolism_proposals for user approval (never auto-delete protected facts).
 */
function runMetabolism(store, agentId, { now = Date.now(), autoApplyLowRisk = true } = {}) {
  const autoApplied = [];
  const proposals = [];

  // 1. Overdue open threads -> defer (low-risk)
  const openThreads = store.listThreads(agentId, { statuses: ['open'], now, includeExpired: true });
  for (const t of openThreads) {
    if (t.expires_at && t.expires_at <= now + HOUR_MS) {
      if (autoApplyLowRisk) {
        store.setThreadStatus(agentId, t.id, 'deferred', now);
        autoApplied.push({ kind: 'defer_thread', id: t.id, title: t.title });
      } else {
        proposals.push(store.addMetabolismProposal({
          agentId,
          kind: 'defer_thread',
          targetIds: [t.id],
          summary: `事项「${t.title}」已临近过期，建议暂缓归档。`,
          proposed: { threadId: t.id },
          requiresApproval: true,
          now
        }));
      }
    }
  }

  // 2. Trial experiences with support_count >= 2 -> promote (low-risk)
  const trials = store.listExperiences(agentId, { statuses: ['trial'] });
  for (const exp of trials) {
    if (exp.support_count >= 2) {
      if (autoApplyLowRisk) {
        store.promoteExperience(agentId, exp.id, '代谢整理自动升格', now);
        autoApplied.push({ kind: 'promote_experience', id: exp.id, guidance: exp.behavior_guidance });
      } else {
        proposals.push(store.addMetabolismProposal({
          agentId,
          kind: 'promote_experience',
          targetIds: [exp.id],
          summary: `经验「${exp.behavior_guidance}」已获多次印证，建议升格生效。`,
          proposed: { experienceId: exp.id },
          requiresApproval: true,
          now
        }));
      }
    }
  }

  // 3. Stale active interests (>30 days without progress) -> proposal
  const interests = store.listInterests(agentId, { statuses: ['active'] });
  for (const item of interests) {
    const lastAt = item.last_explored_at || item.updated_at || item.created_at;
    if (lastAt && now - lastAt >= STALE_INTEREST_MS) {
      proposals.push(store.addMetabolismProposal({
        agentId,
        kind: 'pause_interest',
        targetIds: [item.id],
        summary: `兴趣「${item.topic}」已超过 30 天未推进，建议先暂停以腾出名额。`,
        proposed: { interestId: item.id },
        requiresApproval: true,
        now
      }));
    }
  }

  // 4. Duplicate or highly similar active facts (same category, exact or bigram Jaccard >= 0.72) -> proposal
  const facts = store.listFacts(agentId, { now }).filter((f) => f.category !== 'boundary');
  const visitedIds = new Set();
  for (let i = 0; i < facts.length; i++) {
    const seed = facts[i];
    if (visitedIds.has(seed.id)) continue;
    const group = [seed];
    visitedIds.add(seed.id);
    for (let j = i + 1; j < facts.length; j++) {
      const other = facts[j];
      if (visitedIds.has(other.id) || other.category !== seed.category) continue;
      if (bigramSimilarity(seed.value, other.value) >= 0.72) {
        group.push(other);
        visitedIds.add(other.id);
      }
    }
    if (group.length < 2) continue;
    const sorted = group.slice().sort((a, b) => (b.protected - a.protected) || (b.updated_at - a.updated_at));
    const keep = sorted[0];
    const drop = sorted.slice(1).filter((f) => f.protected === 0);
    if (drop.length === 0) continue;
    proposals.push(store.addMetabolismProposal({
      agentId,
      kind: 'merge_fact',
      targetIds: [keep.id, ...drop.map((d) => d.id)],
      summary: `发现 ${drop.length + 1} 条内容重复或相近的认知（保留「${keep.key}」，可撤回多余项：${drop.map((d) => d.key).join('、')}）。`,
      proposed: { keepId: keep.id, revokeIds: drop.map((d) => d.id) },
      requiresApproval: true,
      now
    }));
  }

  let pruned = null;
  if (autoApplyLowRisk && typeof store.pruneStaleRecords === 'function') {
    pruned = store.pruneStaleRecords(agentId, now);
  }

  return {
    agentId,
    autoApplied,
    pruned,
    proposalsCreated: proposals.length,
    pendingProposals: store.listMetabolismProposals(agentId, { statuses: ['pending'] })
  };
}

function applyMetabolismProposal(store, agentId, proposalId, decision, now = Date.now()) {
  const pending = store.listMetabolismProposals(agentId, { statuses: ['pending'] });
  const prop = pending.find((p) => p.id === proposalId);
  if (!prop) return { status: 'not_found' };

  const dec = String(decision || '').trim().toLowerCase();
  if (dec === 'dismiss' || dec === 'reject') {
    store.resolveMetabolismProposal(agentId, proposalId, 'dismissed', now);
    return { status: 'dismissed', id: proposalId };
  }
  if (dec !== 'approve') {
    return { status: 'invalid_decision', error: 'decision 必须为 approve / dismiss / reject' };
  }

  let data = {};
  try {
    data = JSON.parse(prop.proposed_json || '{}');
  } catch {
    data = {};
  }

  let appliedOk = false;
  if (prop.kind === 'pause_interest' && data.interestId) {
    const res = store.updateInterest(agentId, data.interestId, { status: 'paused' }, now);
    appliedOk = Boolean(res && res.status === 'updated');
  } else if (prop.kind === 'defer_thread' && data.threadId) {
    appliedOk = Boolean(store.setThreadStatus(agentId, data.threadId, 'deferred', now));
  } else if (prop.kind === 'promote_experience' && data.experienceId) {
    appliedOk = Boolean(store.promoteExperience(agentId, data.experienceId, '人工批准升格', now));
  } else if (prop.kind === 'merge_fact' && Array.isArray(data.revokeIds)) {
    let changed = false;
    if (data.keepId && data.mergedValue) {
      const keepRow = store.listFacts(agentId, { now }).find((f) => f.id === data.keepId);
      if (keepRow) {
        const up = store.setFact({
          agentId,
          category: keepRow.category,
          key: keepRow.key,
          value: String(data.mergedValue).trim(),
          scope: keepRow.scope,
          source: 'metabolism_merge',
          isProtected: keepRow.protected === 1,
          userConfirmed: true,
          now
        });
        if (up?.fact) changed = true;
      }
    }
    for (const rid of data.revokeIds) {
      const rev = store.revokeFact(agentId, { id: rid, userConfirmed: true, now });
      if (rev?.status === 'revoked') changed = true;
    }
    appliedOk = changed;
  } else if (prop.kind === 'reflector_protected_revoke' && data.factId) {
    const rev = store.revokeFact(agentId, { id: data.factId, userConfirmed: true, now });
    appliedOk = rev?.status === 'revoked';
  } else if (prop.kind === 'reflector_interest_idea' && data.topic) {
    const res = store.addInterest({
      agentId,
      topic: data.topic,
      question: data.question || '',
      origin: 'reflector',
      progressNote: data.reason || '',
      now
    });
    if (res.status === 'limit_reached') {
      return {
        status: 'limit_reached',
        error: `活跃兴趣已达上限（${res.max || 3} 条），请先暂停一条后再批准。`
      };
    }
    appliedOk = res.status === 'created';
  } else if (prop.kind === 'reflector_protected_change' && data.key && data.value) {
    const res = store.setFact({
      agentId,
      category: data.category || 'boundary',
      key: data.key,
      value: data.value,
      scope: data.scope || 'global',
      source: 'reflector_approved',
      isProtected: true,
      userConfirmed: true,
      now
    });
    appliedOk = Boolean(res?.fact);
  }

  if (!appliedOk) {
    return { status: 'target_not_found', id: proposalId, kind: prop.kind };
  }

  store.resolveMetabolismProposal(agentId, proposalId, 'approved', now);
  return { status: 'approved', id: proposalId, kind: prop.kind };
}

module.exports = { runMetabolism, applyMetabolismProposal };
