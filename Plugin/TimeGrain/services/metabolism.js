'use strict';

const { HOUR_MS } = require('../core/affect');
const { assessExperienceAdmission, hasOppositeExperiencePolarity } = require('../core/experience-policy');
const { scoreTextRelevance } = require('./memory-bridge');

const STALE_INTEREST_MS = 30 * 24 * HOUR_MS;
const PREFERENCE_PREFIX_RE = /^(?:平时|日常|非常|特别|比较|挺|很|最|喜欢吃|喜欢看|喜欢玩|喜欢听|喜欢喝|喜欢读|喜欢|爱吃|爱看|爱玩|爱听|爱喝|爱读|爱)/g;

function stripPreferenceFiller(s) {
  let out = String(s || '').trim();
  let prev = '';
  while (out !== prev) {
    prev = out;
    out = out.replace(PREFERENCE_PREFIX_RE, '').trim();
  }
  return out;
}

function hasNegationContrast(a, b) {
  return hasOppositeExperiencePolarity(a, b);
}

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
function runMetabolism(store, agentId, { now = Date.now(), autoApplyLowRisk = true, minTrialAgeMs = 24 * HOUR_MS } = {}) {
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

  // 2. Trial experiences with support_count >= 2 and min observation age (>= 24h by default) -> promote (low-risk)
  const effectiveMinTrialAgeMs = Number.isFinite(Number(minTrialAgeMs))
    ? Math.max(0, Number(minTrialAgeMs))
    : 24 * HOUR_MS;
  const trials = store.listExperiences(agentId, { statuses: ['trial'] });
  for (const exp of trials) {
    const ageMs = now - (Number(exp.created_at) || 0);
    if (exp.support_count >= 2 && ageMs >= effectiveMinTrialAgeMs) {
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

  // 4. Duplicate or highly similar active facts (same category, exact or bigram Jaccard >= 0.72; preferences strip filler prefixes first) -> proposal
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
      if ((seed.valid_until !== null) !== (other.valid_until !== null)) continue;
      const seedText = seed.category === 'preference' ? stripPreferenceFiller(seed.value) : seed.value;
      const otherText = other.category === 'preference' ? stripPreferenceFiller(other.value) : other.value;
      if (seed.category === 'preference') {
        const ns = normalizeText(seedText);
        const no = normalizeText(otherText);
        if (ns !== no && bigramSimilarity(seedText, otherText) < 0.75) continue;
      } else if (bigramSimilarity(seedText, otherText) < 0.72) {
        continue;
      }
      group.push(other);
      visitedIds.add(other.id);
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

/**
 * Strictly read-only historical experience audit & consolidation preview (P15 / R26 / A42).
 * Never mutates SQLite.
 */
function previewExperienceAudit(store, agentId, { scoreItems = null } = {}) {
  const all = store.listExperiences(agentId, { statuses: ['active', 'trial', 'retired'] });
  const activeHabits = [];
  const formingPrinciples = [];
  const operationalNoise = [];
  const retiredHistory = [];
  const cleanupCandidates = [];
  const cleanActiveOrTrial = [];

  for (const exp of all) {
    if (exp.status === 'retired') {
      retiredHistory.push(exp);
      continue;
    }
    const admission = assessExperienceAdmission({
      scene: exp.scene,
      triggerCue: exp.trigger_cue,
      guidance: exp.behavior_guidance
    });
    if (!admission.allowed) {
      operationalNoise.push(exp);
      cleanupCandidates.push({
        id: exp.id,
        scene: exp.scene,
        status: exp.status,
        triggerCue: exp.trigger_cue,
        guidance: exp.behavior_guidance,
        evidenceNote: exp.evidence_note,
        supportCount: exp.support_count,
        reason: admission.reason,
        suggestedAction: 'retire_operational'
      });
      continue;
    }
    cleanActiveOrTrial.push(exp);
    if (exp.status === 'active') activeHabits.push(exp);
    else formingPrinciples.push(exp);
  }

  const pairScore = (a, b) => {
    const aText = `${a.trigger_cue || ''} ${a.behavior_guidance || ''}`.trim();
    const bText = `${b.trigger_cue || ''} ${b.behavior_guidance || ''}`.trim();
    let best = Math.max(
      scoreTextRelevance(aText, bText, b.trigger_cue || ''),
      scoreTextRelevance(bText, aText, a.trigger_cue || '')
    );
    if (typeof scoreItems === 'function') {
      const m = scoreItems([b], (x) => ({
        text: `${x.trigger_cue || ''} ${x.behavior_guidance || ''}`,
        cue: x.trigger_cue || ''
      }), aText);
      best = Math.max(best, m.get(b) || 0);
    }
    const triggerOverlap = a.trigger_cue && b.trigger_cue
      ? Math.max(bigramSimilarity(a.trigger_cue, b.trigger_cue), scoreTextRelevance(a.trigger_cue, b.trigger_cue, b.trigger_cue))
      : 0;
    const guidanceOverlap = bigramSimilarity(a.behavior_guidance, b.behavior_guidance);
    return { best, triggerOverlap, guidanceOverlap };
  };

  const potentialConflicts = [];
  const consolidationGroups = [];
  const groupedIds = new Set();

  for (let i = 0; i < cleanActiveOrTrial.length; i++) {
    const seed = cleanActiveOrTrial[i];
    if (groupedIds.has(seed.id)) continue;
    const members = [seed];
    for (let j = i + 1; j < cleanActiveOrTrial.length; j++) {
      const other = cleanActiveOrTrial[j];
      if (groupedIds.has(other.id)) continue;
      const sceneCompatible = seed.scene === other.scene || seed.scene === 'global' || other.scene === 'global';
      if (!sceneCompatible) continue;
      const { best, triggerOverlap, guidanceOverlap } = pairScore(seed, other);
      const isSimilar = best >= 0.52 || (triggerOverlap >= 0.42 && guidanceOverlap >= 0.42);
      if (!isSimilar) continue;
      if (hasNegationContrast(seed.behavior_guidance, other.behavior_guidance)) {
        potentialConflicts.push({
          aId: seed.id,
          bId: other.id,
          aGuidance: seed.behavior_guidance,
          bGuidance: other.behavior_guidance,
          reason: '相似情境下存在方向相反的表达，需人工判断保留哪条或拆清适用条件'
        });
        continue;
      }
      members.push(other);
    }
    if (members.length < 2) continue;
    for (const m of members) groupedIds.add(m.id);
    const ranked = members.slice().sort((a, b) =>
      ((b.status === 'active' ? 1 : 0) - (a.status === 'active' ? 1 : 0)) ||
      ((b.support_count || 1) - (a.support_count || 1)) ||
      ((b.updated_at || 0) - (a.updated_at || 0))
    );
    const keep = ranked[0];
    // R26.8: when independence across sources cannot be verified, take MAX rather than summing.
    const conservativelyVerifiedSupportCount = Math.max(...members.map((m) => Number(m.support_count) || 1));
    const combinedEvidenceNotes = Array.from(new Set(
      members
        .map((m) => String(m.evidence_note || '').trim())
        .filter(Boolean)
    )).join('；');
    consolidationGroups.push({
      keepId: keep.id,
      memberIds: members.map((m) => m.id),
      members: members.map((m) => ({
        id: m.id,
        scene: m.scene,
        status: m.status,
        triggerCue: m.trigger_cue,
        guidance: m.behavior_guidance,
        evidenceNote: m.evidence_note,
        supportCount: m.support_count
      })),
      candidateGuidance: keep.behavior_guidance,
      candidateTriggerCue: keep.trigger_cue,
      combinedEvidenceNotes,
      conservativelyVerifiedSupportCount
    });
  }

  return {
    agentId,
    readOnly: true,
    total: all.length,
    counts: {
      activeHabits: activeHabits.length,
      formingPrinciples: formingPrinciples.length,
      operationalNoise: operationalNoise.length,
      retiredHistory: retiredHistory.length,
      cleanupCandidates: cleanupCandidates.length,
      consolidationGroups: consolidationGroups.length,
      potentialConflicts: potentialConflicts.length
    },
    layered: {
      activeHabits,
      formingPrinciples,
      operationalNoise,
      retiredHistory
    },
    cleanupCandidates,
    consolidationGroups,
    potentialConflicts
  };
}

/**
 * Apply a user-confirmed historical experience audit action.
 * Preserves provenance traces and keeps retired records fully reversible via restoreExperience.
 */
function applyExperienceAuditAction(store, agentId, payload = {}, now = Date.now()) {
  const kind = String(payload.kind || '').trim();
  if (kind === 'retire_operational') {
    const ids = Array.isArray(payload.targetIds)
      ? payload.targetIds.map((x) => String(x || '').trim()).filter(Boolean)
      : payload.id ? [String(payload.id).trim()] : [];
    const retired = [];
    for (const id of ids) {
      const row = store.retireExperience(
        agentId,
        id,
        payload.note || '历史经验整理：归档技术操作流水账（原记录保留，可随时恢复）',
        now
      );
      if (row) retired.push(row.id);
    }
    return { status: retired.length > 0 ? 'applied' : 'not_found', kind, retiredIds: retired };
  }

  if (kind === 'consolidate_group') {
    const keepId = String(payload.keepId || '').trim();
    const memberIds = Array.isArray(payload.memberIds)
      ? payload.memberIds.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    const all = store.listExperiences(agentId, { statuses: ['active', 'trial', 'retired'] });
    const keepRow = all.find((e) => e.id === keepId && e.status !== 'retired');
    if (!keepRow) return { status: 'not_found', kind, error: '未找到可保留的主记录' };
    const siblingRows = memberIds
      .filter((id) => id !== keepId)
      .map((id) => all.find((e) => e.id === id && e.status !== 'retired'))
      .filter(Boolean);
    if (siblingRows.length === 0) return { status: 'not_found', kind, error: '没有可归并的相近记录' };

    const nextGuidance = String(payload.candidateGuidance || keepRow.behavior_guidance).trim() || keepRow.behavior_guidance;
    const nextTrigger = payload.candidateTriggerCue !== undefined
      ? String(payload.candidateTriggerCue).trim()
      : keepRow.trigger_cue;
    const admission = assessExperienceAdmission({
      scene: keepRow.scene,
      triggerCue: nextTrigger,
      guidance: nextGuidance
    });
    if (!admission.allowed) {
      return {
        status: 'rejected_by_admission',
        kind,
        reason: admission.reason,
        error: '归并后的习惯表述包含具体命令、路径或运行参数，请提炼为行为原则后再归并'
      };
    }
    const traces = siblingRows.map((s) => `[归并自 ${s.id}: ${s.behavior_guidance}]`).join('；');
    const mergedEvidence = [keepRow.evidence_note, ...siblingRows.map((s) => s.evidence_note), traces]
      .map((s) => String(s || '').trim())
      .filter(Boolean)
      .filter((val, idx, arr) => arr.indexOf(val) === idx)
      .join('；')
      .slice(0, 600);
    const conservativeSupport = Math.max(
      Number(keepRow.support_count) || 1,
      ...siblingRows.map((s) => Number(s.support_count) || 1)
    );

    const tx = store.db.transaction(() => {
      store.db.prepare(`
        UPDATE experiences
        SET trigger_cue = ?, behavior_guidance = ?, evidence_note = ?, support_count = ?, revision = revision + 1, updated_at = ?
        WHERE id = ? AND agent_id = ?
      `).run(nextTrigger, nextGuidance, mergedEvidence, conservativeSupport, now, keepId, agentId);
      const retiredIds = [];
      for (const sib of siblingRows) {
        const r = store.retireExperience(agentId, sib.id, `历史经验整理：已归并至 ${keepId}（可恢复）`, now);
        if (r) retiredIds.push(r.id);
      }
      return retiredIds;
    });
    const retiredIds = tx();
    return {
      status: 'applied',
      kind,
      keepId,
      retiredIds,
      supportCount: conservativeSupport,
      experience: store.listExperiences(agentId, { statuses: ['active', 'trial', 'retired'] }).find((e) => e.id === keepId)
    };
  }

  return { status: 'invalid_action', error: `不支持的整理动作: ${kind}` };
}

module.exports = {
  runMetabolism,
  applyMetabolismProposal,
  previewExperienceAudit,
  applyExperienceAuditAction
};
