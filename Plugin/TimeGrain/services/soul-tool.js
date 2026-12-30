'use strict';

const { projectAffects, intensityAt, getMultimodalMoodSnapshot, HOUR_MS } = require('../core/affect');
const { cleanName } = require('../core/identity');
const { runMetabolism, applyMetabolismProposal, previewExperienceAudit } = require('./metabolism');
const { assessExperienceAdmission } = require('../core/experience-policy');
const { writeWorkDrawerFile, readWorkDrawerFile } = require('../store/work-drawer');

function ok(payload) {
  return { status: 'success', result: payload };
}

function fail(message, extra = {}) {
  return { status: 'error', error: message, ...extra };
}

function parseBool(value) {
  return value === true || value === 'true' || value === '1';
}

function localDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function normShareTitleKey(title) {
  return String(title || '').trim().toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 40) || 'untitled';
}

function resolveAgent(args, directContext) {
  const fromContext = cleanName(directContext?.agentName) || cleanName(directContext?.maid);
  const fromArgs = cleanName(args?.agentName) || cleanName(args?.maid);
  if (fromContext && fromArgs && fromContext !== fromArgs) {
    return { error: `成员身份不一致：宿主为 ${fromContext}，参数为 ${fromArgs}` };
  }
  const agentId = fromContext || fromArgs;
  if (!agentId) return { error: '缺少 agentName（或 maid）参数' };
  return { agentId };
}

function createSoulToolHandler({
  store,
  scheduler = null,
  eventHooks = null,
  reflector = null,
  leisure = null,
  proactiveDeliverer = null,
  onManagedShareReceipt = null,
  worksRoot = null,
  clock = Date.now
} = {}) {
  if (!store) throw new TypeError('store is required');

  function shouldEmitWorkCompleted(work, agentId) {
    if (!work || work.status !== 'active') return false;
    if (work.stage !== 'completed' || work.origin_kind !== 'original') return false;
    if (work.verified !== 1 || work.shared_at !== null) return false;
    const meta = store.getMeta(agentId);
    if (meta && meta.leisure_share_enabled === 0) return false;
    return true;
  }

  function handleAffect(agentId, args, now) {
    const action = String(args.action || 'set').trim().toLowerCase();
    const conversationId = cleanName(args.conversationId || args.topicId) || 'default';

    if (action === 'list') {
      const proj = projectAffects(store.listAffects(agentId), now);
      return ok({
        command: 'affect',
        active: proj.active.map((x) => ({ ...x, intensity: Number(x.intensity.toFixed(2)) })),
        echo: proj.echo.map((x) => ({ ...x, intensity: Number(x.intensity.toFixed(2)) })),
        mixed: proj.mixed
      });
    }

    if (action === 'resolve' || action === 'reappraise') {
      const affectId = String(args.id || args.affectId || '').trim();
      if (!affectId) return fail('resolve 需要提供 id 或 affectId');
      const mode = action === 'reappraise' ? 'reappraised' : 'resolved';
      const updated = store.resolveAffect(agentId, affectId, { mode, now });
      if (!updated) return fail(`未找到属于 ${agentId} 的情绪记录: ${affectId}`);
      store.markSoulWrite(agentId, now);
      return ok({ command: 'affect', action: mode, id: updated.id, mood: updated.mood_label });
    }

    const mood = String(args.mood || args.emotion || args.label || '').trim();
    if (!mood) return fail('记录情绪需要提供 mood 参数');
    const reason = String(args.reason || args.note || args.summary || args.trigger || args.cause || args.text || '').trim();
    const row = store.addAffect({
      agentId,
      conversationId,
      mood,
      intensity: args.intensity ?? 0.55,
      reason,
      threadId: args.threadId ? String(args.threadId).trim() : null,
      halfLifeHours: args.halfLifeHours,
      valence: args.valence,
      arousal: args.arousal,
      now
    });
    store.markSoulWrite(agentId, now);
    return ok({
      command: 'affect',
      action: 'set',
      id: row.id,
      mood: row.mood_label,
      reason: row.reason,
      intensity: row.initial_strength,
      threadId: row.thread_id
    });
  }

  function handleRemember(agentId, args, now) {
    const action = String(args.action || 'set').trim().toLowerCase();
    const userConfirmed = parseBool(args.userConfirmed);

    if (action === 'list') {
      const items = store.listFacts(agentId, {
        category: args.category ? String(args.category).trim() : undefined,
        includeInactive: parseBool(args.includeInactive),
        now
      });
      return ok({
        command: 'remember',
        count: items.length,
        items: items.map((f) => ({
          id: f.id,
          category: f.category,
          key: f.key,
          value: f.value,
          scope: f.scope,
          protected: f.protected === 1,
          status: f.status,
          validUntil: f.valid_until ? new Date(f.valid_until).toISOString() : null
        }))
      });
    }

    if (action === 'revoke' || action === 'delete') {
      const res = store.revokeFact(agentId, {
        id: args.id ? String(args.id).trim() : undefined,
        category: args.category ? String(args.category).trim() : undefined,
        key: args.key ? String(args.key).trim() : undefined,
        value: args.value !== undefined ? String(args.value).trim() : undefined,
        scope: args.scope ? String(args.scope).trim() : undefined,
        userConfirmed,
        now
      });
      if (res.status === 'pending_confirmation') {
        return ok({
          command: 'remember',
          action: 'pending_confirmation',
          message: '该条属于受保护项，请先获得用户明确确认后传 userConfirmed=true 再撤销。',
          key: res.existing?.key
        });
      }
      if (res.status === 'not_found') return fail('未找到可撤销的匹配记录');
      store.markSoulWrite(agentId, now);
      return ok({ command: 'remember', action: 'revoked', id: res.fact.id, key: res.fact.key, value: res.fact.value });
    }

    const key = String(args.key || '').trim();
    const value = String(args.value || '').trim();
    if (!key || !value) return fail('remember 需要提供 key 和 value');

    const category = String(args.category || 'fact').trim();
    const scope = String(args.scope || 'global').trim() || 'global';
    const mode = args.mode ? String(args.mode).trim().toLowerCase() : 'auto';
    const tempHours = Number(args.temporaryHours);
    const validUntil = Number.isFinite(tempHours) && tempHours > 0 ? now + Math.round(tempHours * HOUR_MS) : null;

    const res = store.setFact({
      id: args.id ? String(args.id).trim() : null,
      agentId,
      category,
      key,
      value,
      scope,
      mode,
      source: String(args.source || 'conversation').trim(),
      isProtected: parseBool(args.protected),
      validUntil,
      userConfirmed,
      now
    });

    if (res.status === 'pending_confirmation') {
      return ok({
        command: 'remember',
        action: 'pending_confirmation',
        message: '涉及核心身份或受保护项，已挂起等待用户明确确认（确认后传 userConfirmed=true）。',
        key,
        proposedValue: res.proposedValue
      });
    }
    if (res.status !== 'unchanged') store.markSoulWrite(agentId, now);
    return ok({
      command: 'remember',
      action: res.status,
      id: res.fact.id,
      category: res.fact.category,
      key: res.fact.key,
      value: res.fact.value,
      scope: res.fact.scope,
      supersededId: res.supersededId
    });
  }

  function handleThread(agentId, args, now) {
    const action = String(args.action || 'open').trim().toLowerCase();
    const conversationId = cleanName(args.conversationId || args.topicId) || 'default';

    if (action === 'list') {
      const statuses = args.includeClosed ? ['open', 'deferred', 'resolved', 'no_follow_up', 'dismissed'] : ['open', 'deferred'];
      const items = store.listThreads(agentId, { statuses, now });
      return ok({
        command: 'thread',
        count: items.length,
        items: items.map((t) => ({
          id: t.id,
          title: t.title,
          summary: t.summary,
          kind: t.kind,
          status: t.status,
          followUpAfter: t.follow_up_after ? new Date(t.follow_up_after).toISOString() : null,
          mentionCount: t.mention_count
        }))
      });
    }

    if (action === 'open' || action === 'create') {
      const title = String(args.title || args.topic || '').trim();
      if (!title) return fail('open thread 需要提供 title');
      const row = store.openThread({
        agentId,
        conversationId,
        title,
        summary: args.summary || args.note || args.reason || args.text || '',
        kind: args.kind || 'follow_up',
        followUpAfterHours: args.followUpAfterHours,
        expireDays: Number(args.expireDays) > 0 ? Number(args.expireDays) : 30,
        now
      });
      leisure?.recordActiveRunEvent?.(agentId, {
        kind: 'thread',
        action: 'created',
        id: row.id,
        title: row.title,
        threadKind: row.kind,
        at: now
      });
      store.markSoulWrite(agentId, now);
      return ok({ command: 'thread', action: 'open', id: row.id, title: row.title, kind: row.kind });
    }

    const threadId = String(args.id || args.threadId || '').trim();
    if (!threadId) return fail(`thread ${action} 需要提供 id 或 threadId`);

    if (action === 'update') {
      const row = store.updateThread(agentId, threadId, {
        title: args.title,
        summary: args.summary ?? args.note ?? args.text,
        followUpAfterHours: args.followUpAfterHours
      }, now);
      if (!row) return fail(`未找到属于 ${agentId} 的事项: ${threadId}`);
      store.markSoulWrite(agentId, now);
      return ok({ command: 'thread', action: 'updated', id: row.id, title: row.title });
    }

    if (['resolve', 'no_follow_up', 'deferred', 'dismiss', 'dismissed', 'reopen'].includes(action)) {
      const statusMap = { resolve: 'resolved', dismiss: 'dismissed', reopen: 'open' };
      const targetStatus = statusMap[action] || action;
      const res = store.setThreadStatus(agentId, threadId, targetStatus, now);
      if (!res) return fail(`未找到属于 ${agentId} 的事项: ${threadId}`);
      store.markSoulWrite(agentId, now);
      return ok({
        command: 'thread',
        action: targetStatus,
        id: res.thread.id,
        title: res.thread.title,
        resolvedAffects: res.resolvedAffects
      });
    }

    return fail(`不支持的 thread action: ${action}`);
  }

  function handlePill(agentId, args, now) {
    const action = String(args.action || 'add').trim().toLowerCase();
    if (action === 'list') {
      const items = store.listPendingPills(agentId);
      return ok({ command: 'pill', count: items.length, items: items.map((p) => ({ id: p.id, text: p.text, source: p.source })) });
    }
    const text = String(args.text || args.note || args.summary || args.contentText || args.value || '').trim();
    if (!text) return fail('pill 需要提供 text（单轮提醒内容）');
    const source = args.source === 'self' ? 'self' : 'user';
    const row = store.addPill(agentId, text, source, now);
    return ok({ command: 'pill', action: 'queued', id: row.id, text: row.text, source: row.source, note: '将于下一次回复注入一次后自动清除。' });
  }

  function handleExperience(agentId, args, now, directContext = {}) {
    const action = String(args.action || 'add').trim().toLowerCase();
    if (action === 'list') {
      const items = store.listExperiences(agentId, { statuses: args.includeRetired ? ['active', 'trial', 'retired'] : ['active', 'trial'] });
      return ok({ command: 'experience', count: items.length, items });
    }
    if (action === 'preview_audit') {
      const preview = previewExperienceAudit(store, agentId);
      return ok({ command: 'experience', action: 'preview_audit', ...preview });
    }
    if (action === 'support') {
      const id = String(args.id || '').trim();
      if (!id) return fail('support 需要提供 id');
      const skipInterval = args.respectInterval === false || args.respectInterval === 'false';
      const sourceKey = args.sourceKey
        ? String(args.sourceKey).trim()
        : (directContext?.conversationId ? `conv:${directContext.conversationId}` : '');
      const res = store.supportExperience(agentId, id, {
        evidenceNote: args.note || args.evidenceNote || args.counterNote || args.reason || args.summary || '',
        sourceKey,
        minIntervalMs: skipInterval ? 0 : undefined,
        now
      });
      if (!res) return fail(`未找到可印证的经验记录: ${id}`);
      if (res.incremented) store.markSoulWrite(agentId, now);
      return ok({
        command: 'experience',
        action: 'supported',
        id: res.experience.id,
        status: res.experience.status,
        supportCount: res.experience.support_count,
        incremented: res.incremented,
        reason: res.reason || null
      });
    }
    if (action === 'promote') {
      const id = String(args.id || '').trim();
      if (!id) return fail('promote 需要提供 id');
      const row = store.promoteExperience(agentId, id, args.note || args.evidenceNote || args.counterNote || args.reason || args.summary || '', now);
      if (!row) return fail(`未找到经验记录: ${id}`);
      store.markSoulWrite(agentId, now);
      return ok({ command: 'experience', action: 'promoted', id: row.id, status: row.status, supportCount: row.support_count });
    }
    if (action === 'retire') {
      const id = String(args.id || '').trim();
      if (!id) return fail('retire 需要提供 id');
      const row = store.retireExperience(agentId, id, args.note || args.evidenceNote || args.counterNote || args.reason || args.summary || '', now);
      if (!row) return fail(`未找到经验记录: ${id}`);
      store.markSoulWrite(agentId, now);
      return ok({ command: 'experience', action: 'retired', id: row.id, status: row.status });
    }
    if (action === 'restore') {
      const id = String(args.id || '').trim();
      if (!id) return fail('restore 需要提供 id');
      const row = store.restoreExperience(agentId, id, args.note || '恢复历史经验', now);
      if (!row) return fail(`未找到可恢复的已撤回经验: ${id}`);
      store.markSoulWrite(agentId, now);
      return ok({ command: 'experience', action: 'restored', id: row.id, status: row.status, supportCount: row.support_count });
    }
    const guidance = String(args.guidance || args.behavior || args.value || args.text || '').trim();
    if (!guidance) return fail('experience add 需要提供 guidance');
    const scene = String(args.scene || 'global').trim();
    const triggerCue = args.trigger || args.triggerCue || '';
    const admission = assessExperienceAdmission({ scene, triggerCue, guidance });
    if (!admission.allowed) {
      return fail('习惯库仅收录影响人格、相处方式或长期处事取舍的行为原则；具体开发命令、文件路径、参数或一次性操作请记入文档或知识日记，无需写入习惯库。', { reason: admission.reason });
    }
    const sourceKey = args.sourceKey
      ? String(args.sourceKey).trim()
      : (directContext?.conversationId ? `conv:${directContext.conversationId}` : '');
    const row = store.addExperience({
      agentId,
      scene,
      triggerCue,
      guidance,
      evidenceNote: args.note || args.evidenceNote || args.reason || args.summary || '',
      sourceKey,
      status: 'trial',
      now
    });
    if (row?.rejected) {
      if (row.reason === 'retired_conflict') {
        return fail('已存在相似的已撤回经验，默认禁止自动复活；如确认重新适用，请使用 action="restore" 显式恢复。', {
          reason: row.reason,
          retiredId: row.retiredId
        });
      }
      return fail('经验未通过准入检查。', { reason: row.reason });
    }
    store.markSoulWrite(agentId, now);
    return ok({ command: 'experience', action: 'added', id: row.id, status: row.status, scene: row.scene });
  }

  function handleInterest(agentId, args, now) {
    const action = String(args.action || 'list').trim().toLowerCase();
    if (action === 'list') {
      const interests = store.listInterests(agentId, { statuses: args.includeAll ? ['active', 'paused', 'archived'] : ['active', 'paused'] });
      const works = store.listWorks(agentId, { includeWithdrawn: parseBool(args.includeAll) });
      return ok({ command: 'interest', interests, works });
    }
    if (action === 'add') {
      const topic = String(args.topic || args.title || '').trim();
      if (!topic) return fail('interest add 需要提供 topic');
      const res = store.addInterest({
        agentId,
        topic,
        question: args.question || '',
        origin: args.origin || 'self',
        progressNote: args.progressNote || args.progress || args.note || args.summary || '',
        nextStep: args.nextStep || '',
        now
      });
      if (res.status === 'limit_reached') {
        return fail(`活跃兴趣已达上限（${res.max} 条），请先暂停或归档一条再新增。`, { max: res.max });
      }
      leisure?.recordActiveRunEvent?.(agentId, {
        kind: 'interest',
        action: 'created',
        id: res.interest.id,
        title: res.interest.topic,
        summary: res.interest.question || res.interest.progress_note || '',
        at: now
      });
      store.markSoulWrite(agentId, now);
      return ok({ command: 'interest', action: 'added', interest: res.interest });
    }
    if (['progress', 'update', 'pause', 'archive', 'activate'].includes(action)) {
      const id = String(args.id || args.interestId || '').trim();
      if (!id) return fail(`interest ${action} 需要提供 id`);
      const statusMap = { pause: 'paused', archive: 'archived', activate: 'active' };
      const res = store.updateInterest(agentId, id, {
        ...(statusMap[action] ? { status: statusMap[action] } : {}),
        progressNote: args.progressNote ?? args.progress ?? args.note ?? args.summary,
        nextStep: args.nextStep,
        question: args.question
      }, now);
      if (!res) return fail(`未找到兴趣记录: ${id}`);
      if (res.status === 'limit_reached') return fail(`活跃兴趣已达上限（${res.max} 条）`);
      leisure?.recordActiveRunEvent?.(agentId, {
        kind: 'interest',
        action: action === 'pause' ? 'paused' : action === 'archive' ? 'archived' : action === 'activate' ? 'activated' : 'updated',
        id: res.interest.id,
        title: res.interest.topic,
        summary: res.interest.progress_note || '',
        at: now
      });
      store.markSoulWrite(agentId, now);
      return ok({ command: 'interest', action: 'updated', interest: res.interest });
    }
    if (action === 'add_work') {
      const title = String(args.title || '').trim();
      if (!title) return fail('add_work 需要提供 title');
      const contentText = args.contentText || args.content || '';
      let artifactPath = args.artifactPath || args.path || '';
      let verified;
      if (args.fileName && worksRoot) {
        const saved = writeWorkDrawerFile({ worksRoot, agentId, fileName: args.fileName, content: contentText });
        artifactPath = saved.fullPath;
        verified = typeof args.verified === 'boolean' ? args.verified : undefined;
      }
      const row = store.addWork({
        agentId,
        interestId: args.interestId || null,
        title,
        kind: args.kind || 'note',
        artifactPath,
        summary: args.summary || args.note || args.reason || '',
        stage: args.stage || 'completed',
        originKind: args.originKind || 'original',
        contentText,
        sharePolicy: args.sharePolicy || 'normal',
        verified,
        version: args.version || 1,
        now
      });
      if (shouldEmitWorkCompleted(row, agentId)) {
        eventHooks?.onWorkCreated?.({ agentId, title: row.title });
      }
      leisure?.recordActiveRunEvent?.(agentId, {
        kind: 'work',
        action: 'created',
        id: row.id,
        title: row.title,
        stage: row.stage,
        originKind: row.origin_kind,
        verified: row.verified === 1,
        at: now
      });
      store.markSoulWrite(agentId, now);
      return ok({ command: 'interest', action: 'work_added', work: row });
    }
    if (action === 'update_work') {
      const workId = String(args.workId || args.id || '').trim();
      if (!workId) return fail('update_work 需要提供 workId');
      const prevWork = store.listWorks(agentId, { includeWithdrawn: true }).find((w) => w.id === workId) || null;
      const contentText = args.contentText ?? args.content;
      let artifactPath = args.artifactPath ?? args.path;
      let verified;
      if (args.fileName && worksRoot) {
        const existingDrawerContent = (contentText === undefined && prevWork?.artifact_path)
          ? readWorkDrawerFile({ worksRoot, agentId, targetPath: prevWork.artifact_path })?.content
          : undefined;
        const fileBody = contentText ?? existingDrawerContent ?? prevWork?.content_text ?? '';
        const saved = writeWorkDrawerFile({ worksRoot, agentId, fileName: args.fileName, content: fileBody });
        artifactPath = saved.fullPath;
        verified = typeof args.verified === 'boolean' ? args.verified : undefined;
      }
      const row = store.updateWork(agentId, workId, {
        title: args.title,
        kind: args.kind,
        artifactPath,
        summary: args.summary,
        stage: args.stage,
        originKind: args.originKind,
        contentText,
        sharePolicy: args.sharePolicy,
        resetShareOnNewVersion: parseBool(args.resetShareOnNewVersion),
        verified,
        version: args.version
      }, now);
      if (!row) return fail(`未找到作品记录: ${workId}`);
      if (!shouldEmitWorkCompleted(prevWork, agentId) && shouldEmitWorkCompleted(row, agentId)) {
        eventHooks?.onWorkCreated?.({ agentId, title: row.title });
      }
      leisure?.recordActiveRunEvent?.(agentId, {
        kind: 'work',
        action: 'updated',
        id: row.id,
        title: row.title,
        stage: row.stage,
        originKind: row.origin_kind,
        verified: row.verified === 1,
        at: now
      });
      store.markSoulWrite(agentId, now);
      return ok({ command: 'interest', action: 'work_updated', work: row });
    }
    if (action === 'read_work') {
      const workId = String(args.workId || args.id || '').trim();
      if (!workId) return fail('read_work 需要提供 workId');
      const work = store.listWorks(agentId, { includeWithdrawn: true }).find((w) => w.id === workId);
      if (!work) return fail(`未找到作品记录: ${workId}`);
      const drawerFile = worksRoot && work.artifact_path
        ? readWorkDrawerFile({ worksRoot, agentId, targetPath: work.artifact_path })
        : null;
      return ok({ command: 'interest', action: 'work_read', work, drawerFile });
    }
    if (action === 'withdraw_work') {
      const workId = String(args.workId || args.id || '').trim();
      if (!workId) return fail('withdraw_work 需要提供 workId');
      const row = store.withdrawWork(agentId, workId, now);
      if (!row) return fail(`未找到作品记录: ${workId}`);
      leisure?.recordActiveRunEvent?.(agentId, {
        kind: 'work',
        action: 'withdrawn',
        id: row.id,
        title: row.title,
        at: now
      });
      store.markSoulWrite(agentId, now);
      return ok({ command: 'interest', action: 'work_withdrawn', work: row });
    }
    return fail(`不支持的 interest action: ${action}`);
  }

  function handleMilestone(agentId, args, now) {
    const action = String(args.action || 'add').trim().toLowerCase();
    if (action === 'list') {
      return ok({ command: 'milestone', items: store.listMilestones(agentId), upcoming: store.getUpcomingMilestones(agentId, now) });
    }
    if (action === 'delete') {
      const id = String(args.id || '').trim();
      if (!id) return fail('milestone delete 需要提供 id');
      const deleted = store.deleteMilestone(agentId, id);
      if (deleted) store.markSoulWrite(agentId, now);
      return deleted
        ? ok({ command: 'milestone', action: 'deleted', id })
        : fail(`未找到纪念点: ${id}`);
    }
    const row = store.addMilestone({
      agentId,
      title: args.title,
      note: args.note || '',
      eventDate: args.eventDate || args.date,
      remindBeforeDays: args.remindBeforeDays ?? 3,
      annual: parseBool(args.annual),
      now
    });
    store.markSoulWrite(agentId, now);
    return ok({ command: 'milestone', action: 'added', milestone: row });
  }

  function handleMetabolism(agentId, args, now) {
    const action = String(args.action || 'list').trim().toLowerCase();
    if (action === 'run') {
      const report = runMetabolism(store, agentId, { now, autoApplyLowRisk: args.autoApply !== false && args.autoApply !== 'false' });
      return ok({ command: 'metabolism', ...report });
    }
    if (action === 'approve' || action === 'dismiss' || action === 'reject') {
      const id = String(args.id || '').trim();
      if (!id) return fail(`metabolism ${action} 需要提供 id`);
      const res = applyMetabolismProposal(store, agentId, id, action, now);
      if (res.status === 'not_found') return fail(`未找到待审建议: ${id}`);
      return ok({ command: 'metabolism', ...res });
    }
    return ok({
      command: 'metabolism',
      pendingProposals: store.listMetabolismProposals(agentId, { statuses: ['pending'] })
    });
  }

  function handleLeisure(agentId, args, now) {
    const action = String(args.action || 'status').trim().toLowerCase();
    if (action === 'status') {
      const status = leisure ? leisure.getStatus(agentId, now) : { enabled: false };
      return ok({
        command: 'leisure',
        status,
        pendingContinuations: store.listPendingContinuations(agentId),
        recentLogs: store.listLeisureLogs(agentId, 10)
      });
    }
    if (action === 'record') {
      const modeRaw = String(args.mode || 'explore').trim().toLowerCase();
      const mode = ['explore', 'create', 'share', 'rest'].includes(modeRaw) ? modeRaw : 'explore';
      const summary = String(args.summary || args.note || '').trim();
      if (!summary) return fail('leisure record 需要提供 summary');
      const status = mode === 'rest'
        ? 'rest'
        : mode === 'create'
          ? 'created'
          : mode === 'share'
            ? 'shared'
            : 'explored';
      const activeRun = leisure?.getActiveRun?.(agentId) || null;
      const log = store.recordLeisureRun({
        agentId,
        triggerKind: String(args.triggerKind || 'autonomous').trim(),
        mode,
        summary,
        toolUsed: String(args.toolUsed || '').trim(),
        evidence: {
          source: 'agent_tool',
          ...(activeRun?.activityId ? { parentActivityId: activeRun.activityId } : {})
        },
        status,
        now
      });
      if (mode !== 'rest') {
        store.markLeisureActivity(agentId, now);
      }
      leisure?.recordActiveRunEvent?.(agentId, {
        kind: 'self_report',
        action: mode,
        id: log.id,
        title: summary,
        at: now
      });
      store.markSoulWrite(agentId, now);
      return ok({ command: 'leisure', action: 'recorded', log });
    }
    if (action === 'continue') {
      const topic = String(args.topic || args.title || '').trim();
      if (!topic) return fail('leisure continue 需要提供 topic');
      const hasExplicitDepth = args.chainDepth !== undefined && args.chainDepth !== null && String(args.chainDepth).trim() !== '';
      const explicitDepth = hasExplicitDepth && Number.isFinite(Number(args.chainDepth)) && Number(args.chainDepth) > 0
        ? Math.floor(Number(args.chainDepth))
        : null;
      const activeCont = leisure?.getActiveContinuation?.(agentId) || null;
      const activeRunDepth = activeCont?.chainDepth ?? (leisure?.getActiveContinuationDepth?.(agentId) || 0);
      const res = store.scheduleLeisureContinuation({
        agentId,
        topic,
        note: args.note || args.summary || '',
        afterHours: args.afterHours ?? 0.5,
        chainDepth: explicitDepth,
        activeRunDepth,
        activeContinuationId: activeCont?.id || null,
        now
      });
      if (res.status === 'max_depth_reached') {
        return fail(`续约深度已达上限（最多 ${res.maxDepth} 次），请先沉淀或自然放下。`, { maxDepth: res.maxDepth });
      }
      if (res.status === 'queue_full') {
        const listText = (res.pending || []).map((p) => p.topic).join('、');
        return fail(`待续小书签已满（最多并存 ${res.maxPending} 条：${listText}），请先完成或取消其中一条再新增。`, { maxPending: res.maxPending });
      }
      leisure?.notifyContinuationScheduled?.(res.continuation);
      leisure?.recordActiveRunEvent?.(agentId, {
        kind: 'continuation',
        action: res.updatedExisting ? 'updated' : 'scheduled',
        id: res.continuation.id,
        title: res.continuation.topic,
        summary: res.continuation.note || '',
        at: now
      });
      store.markSoulWrite(agentId, now);
      return ok({
        command: 'leisure',
        action: 'continuation_scheduled',
        updatedExisting: Boolean(res.updatedExisting),
        continuation: res.continuation
      });
    }
    if (action === 'cancel_continue' || action === 'cancel') {
      const cancelled = store.cancelLeisureContinuation(agentId, args.id || null, now);
      return ok({ command: 'leisure', action: 'continuation_cancelled', cancelled });
    }
    return fail(`不支持的 leisure action: ${action}（支持 status / record / continue / cancel_continue）`);
  }

  async function handleShare(agentId, args, now) {
    const title = String(args.title || args.topicName || args.topic_name || '').trim();
    const message = String(args.message || args.initialMessage || args.initial_message || args.content || '').trim();
    const workId = String(args.workId || args.work_id || '').trim() || null;
    const explicitSource = String(args.source || '').trim().toLowerCase();
    const inFlightRes = scheduler?.getInFlightReservation?.(agentId) || null;
    const useProactiveInFlight = Boolean(inFlightRes) && explicitSource !== 'leisure' && explicitSource !== 'standalone';
    const isLeisureSource = explicitSource === 'leisure'
      || (!useProactiveInFlight && explicitSource !== 'proactive' && explicitSource !== 'standalone' && Boolean(leisure?.isAgentRunning?.(agentId)));

    if (!title || !message) {
      return fail('share 需要提供 title（新话题标题）和 message（分享正文）');
    }

    const meta = store.getMeta(agentId);
    if (meta && meta.paused === 1) {
      return fail('当前成员已暂停 TimeGrain，已阻止外发。', { statusReason: 'paused' });
    }

    if (useProactiveInFlight && (inFlightRes.consumed || inFlightRes.claiming)) {
      return fail('本次主动唤醒已处理过新话题投递，请勿在同一次唤醒内重复创建。', { statusReason: 'already_handled_in_wakeup' });
    }

    // Pre-flight permission & budget checks BEFORE calling TopicSponsor -> CreateTopic (R22.4 / R22.5)
    if (isLeisureSource) {
      const lPerm = leisure?.checkSharePermission?.(agentId, now);
      if (lPerm && !lPerm.allowed) {
        return fail(`当前不允许在闲暇中主动分享（${lPerm.reason}）。`, { statusReason: lPerm.reason });
      }
    }
    if (scheduler?.checkShareGate) {
      const gate = scheduler.checkShareGate(agentId, now, { ignoreInFlight: useProactiveInFlight });
      if (!gate.allowed) {
        return fail(`主动联系门槛未通过（${gate.reason}），未创建新话题。`, { statusReason: gate.reason });
      }
    }

    let work = null;
    if (workId) {
      const found = store.listWorks(agentId, { includeWithdrawn: true }).find((w) => w.id === workId);
      if (!found || found.status !== 'active') return fail('未找到可分享的作品');
      work = typeof store.reverifyWork === 'function' ? store.reverifyWork(agentId, workId, now) : found;
      if (work.stage !== 'completed' || work.origin_kind !== 'original' || work.verified !== 1) {
        return fail('仅已核验的原创完稿允许正式分享。', { statusReason: 'work_not_shareable' });
      }
      if (work.shared_at === -1) {
        return fail('该作品设为「只留给自己」，已阻止外发。', { statusReason: 'work_private' });
      }
      if (work.shared_at > 0) {
        return fail('该作品此前已分享过。', { statusReason: 'work_already_shared' });
      }
      if (store.hasUnresolvedProactiveForRef?.(agentId, 'share', workId, { excludeId: useProactiveInFlight ? inFlightRes.entryId : null })) {
        return fail('该作品已有进行中、已发送或待对账的分享记录，已防止重复发送。', { statusReason: 'duplicate_or_unknown' });
      }
    }

    if (typeof proactiveDeliverer !== 'function') {
      return fail('当前环境未接入 TopicSponsor CreateTopic 投递通道。', { statusReason: 'channel_unavailable' });
    }

    const kind = workId ? 'share' : (isLeisureSource ? 'leisure_share' : 'share');

    // Inside a scheduler wakeup, reuse the scheduler's in-flight reservation with atomic single-flight claim.
    if (useProactiveInFlight) {
      if (typeof scheduler?.claimInFlightDelivery === 'function') {
        const claim = scheduler.claimInFlightDelivery(agentId);
        if (!claim.allowed) {
          return fail('本次主动唤醒已处理过新话题投递，请勿在同一次唤醒内重复创建。', { statusReason: claim.reason || 'already_handled_in_wakeup' });
        }
      } else {
        inFlightRes.claiming = true;
      }

      let outcome;
      try {
        outcome = await proactiveDeliverer({
          agentId,
          topicName: title,
          initialMessage: message,
          runId: inFlightRes.entryId || null
        });
      } catch (err) {
        outcome = { status: 'unknown', delivered: false, error: String(err?.message || err || 'share_exception').slice(0, 200) };
      }
      const receiptAt = clock();
      const boundReceipt = {
        ...outcome,
        at: receiptAt,
        title,
        workId,
        ownerKind: 'proactive',
        ownerId: inFlightRes.entryId || null
      };
      if (outcome.status === 'sent' || outcome.status === 'unknown') {
        if (typeof scheduler?.completeInFlightDelivery === 'function') {
          scheduler.completeInFlightDelivery(agentId, boundReceipt);
        } else {
          scheduler?.markInFlightConsumed?.(agentId);
        }
      } else if (typeof scheduler?.releaseInFlightClaim === 'function') {
        scheduler.releaseInFlightClaim(agentId, boundReceipt);
      } else {
        inFlightRes.claiming = false;
      }
      if (typeof onManagedShareReceipt === 'function') {
        onManagedShareReceipt(agentId, boundReceipt);
      }
      if (outcome.status === 'sent') {
        if (workId && work && !inFlightRes.workMarkedShared) {
          inFlightRes.workMarkedShared = true;
          store.markWorkShared(agentId, workId, receiptAt, { expectedVersion: work.version || 1 });
        }
        leisure?.recordActiveRunEvent?.(agentId, {
          kind: 'share',
          action: 'created',
          id: outcome.topicId || null,
          title: outcome.topicName || title,
          recordId: outcome.recordId || null,
          workId,
          at: receiptAt
        });
        store.markSoulWrite(agentId, receiptAt);
        return ok({
          command: 'share',
          action: 'created',
          status: 'sent',
          topicId: outcome.topicId,
          topicName: outcome.topicName || title,
          recordId: outcome.recordId || null,
          workId
        });
      }
      return fail(
        outcome.status === 'unknown'
          ? '新话题创建结果不确定，已保留待对账状态（请勿盲目重发）。'
          : `创建新话题未成功：${outcome.error || outcome.status}`,
        { deliveryStatus: outcome.status, error: outcome.error || null }
      );
    }

    // Standalone share / leisure share: deterministic local-day dedup key (with 6h single retry on definite failure).
    const baseKey = workId
      ? `share:${agentId}:${workId}:v${work.version || 1}`
      : `${kind}:${agentId}:${localDateKey(now)}:${normShareTitleKey(title)}`;
    let dedupKey = baseKey;
    const baseInfo = store.getProactiveDedupInfo?.(baseKey);
    if (baseInfo) {
      if (baseInfo.status === 'failed' && now - baseInfo.created_at >= 6 * HOUR_MS) {
        dedupKey = `${baseKey}:retry1`;
      } else {
        return fail('相同分享已预留或处理过，已防止重复创建话题。', { statusReason: 'duplicate' });
      }
    }

    const schedStatus = typeof scheduler?.getStatus === 'function' ? scheduler.getStatus() : null;
    const atomicCooldownMs = schedStatus && Number.isFinite(Number(schedStatus.agentCooldownHours))
      ? Math.max(0, Number(schedStatus.agentCooldownHours)) * HOUR_MS
      : 0;
    const atomicMaxDailyGlobal = schedStatus && Number.isFinite(Number(schedStatus.maxDailyGlobal))
      ? Math.max(0, Number(schedStatus.maxDailyGlobal))
      : 0;

    const reserved = store.reserveProactive({
      agentId,
      kind,
      dedupKey,
      refId: workId,
      summary: title,
      enforceSingleFlight: true,
      excludeId: inFlightRes?.entryId || null,
      cooldownMs: atomicCooldownMs,
      maxDailyGlobal: atomicMaxDailyGlobal,
      now
    });
    if (!reserved.reserved) {
      const reason = reserved.reason || 'duplicate';
      const msg = reason === 'in_flight'
        ? '当前成员已有进行中的主动分享，已拦截并发重复创建。'
        : reason === 'agent_cooldown'
          ? '成员仍处于主动联系冷却期内，未创建新话题。'
          : reason === 'global_budget_exhausted'
            ? '今日全局主动联系额度已用尽，未创建新话题。'
            : '相同分享已预留或处理过，已防止重复创建话题。';
      return fail(msg, { statusReason: reason });
    }

    const activeLeisureRun = leisure?.getActiveRun?.(agentId) || null;
    let outcome;
    try {
      outcome = await proactiveDeliverer({
        agentId,
        topicName: title,
        initialMessage: message,
        runId: activeLeisureRun?.activityId || reserved.entry.id || null
      });
    } catch (err) {
      outcome = { status: 'unknown', delivered: false, error: String(err?.message || err || 'share_exception').slice(0, 200) };
    }
    const finishAt = clock();
    store.finishProactive(reserved.entry.id, outcome.status, finishAt, {
      topicId: outcome.topicId || null,
      recordId: outcome.recordId || null,
      sentAt: outcome.sentAt || finishAt,
      reason: outcome.status === 'sent' ? 'managed_share' : `managed_share_${outcome.status}`,
      error: outcome.error || null
    });

    const boundReceipt = {
      ...outcome,
      at: finishAt,
      title,
      workId,
      ownerKind: isLeisureSource ? 'leisure' : 'direct_share',
      ownerId: activeLeisureRun?.activityId || reserved.entry.id || null
    };
    if (outcome.status === 'sent') {
      if (workId && work) {
        store.markWorkShared(agentId, workId, finishAt, { expectedVersion: work.version || 1 });
      }
      eventHooks?.onProactiveSent?.({ agentId, kind });
      if (typeof onManagedShareReceipt === 'function') {
        onManagedShareReceipt(agentId, boundReceipt);
      }
      leisure?.recordActiveRunEvent?.(agentId, {
        kind: 'share',
        action: 'created',
        id: outcome.topicId || null,
        title: outcome.topicName || title,
        recordId: outcome.recordId || null,
        workId,
        at: finishAt
      });
      store.markSoulWrite(agentId, finishAt);
      return ok({
        command: 'share',
        action: 'created',
        status: 'sent',
        topicId: outcome.topicId,
        topicName: outcome.topicName || title,
        recordId: outcome.recordId || null,
        workId
      });
    }

    if (typeof onManagedShareReceipt === 'function') {
      onManagedShareReceipt(agentId, boundReceipt);
    }
    return fail(
      outcome.status === 'unknown'
        ? '新话题创建结果不确定，已保留待对账状态（请勿盲目重发）。'
        : `创建新话题未成功：${outcome.error || outcome.status}`,
      { deliveryStatus: outcome.status, error: outcome.error || null }
    );
  }

  function handleInspect(agentId, now) {
    const meta = store.ensureMeta(agentId, now);
    const allAffects = store.listAffects(agentId);
    const affects = projectAffects(allAffects, now);
    const rawAffects = store.listAffects(agentId, { includeResolved: false });
    const facts = store.listFacts(agentId, { now });
    const threads = store.listThreads(agentId, { statuses: ['open', 'deferred'], now });
    const pills = store.listPendingPills(agentId);
    const experiences = store.listExperiences(agentId);
    const interests = store.listInterests(agentId, { statuses: ['active', 'paused'] });
    const works = store.listWorks(agentId);
    const milestones = store.listMilestones(agentId);
    const upcomingMilestones = store.getUpcomingMilestones(agentId, now);
    const pendingProposals = store.listMetabolismProposals(agentId, { statuses: ['pending'] });
    return ok({
      command: 'inspect',
      agentId,
      paused: meta.paused === 1,
      turnCount: meta.turn_count,
      lastUserAt: meta.last_user_at ? new Date(meta.last_user_at).toISOString() : null,
      heartbeatHours: meta.heartbeat_hours,
      multimodal: getMultimodalMoodSnapshot(allAffects, now),
      affects: {
        active: affects.active.map((x) => ({ id: x.id, mood: x.moodLabel, reason: x.reason, intensity: Number(x.intensity.toFixed(2)), threadId: x.threadId })),
        echo: affects.echo.map((x) => ({ id: x.id, mood: x.moodLabel, reason: x.reason, intensity: Number(x.intensity.toFixed(2)) })),
        mixed: affects.mixed,
        rawActiveCount: rawAffects.length,
        decayedNow: rawAffects.map((r) => ({ id: r.id, mood: r.mood_label, current: Number(intensityAt(r, now).toFixed(2)) }))
      },
      factsCount: facts.length,
      facts: facts.slice(0, 20).map((f) => ({ id: f.id, category: f.category, key: f.key, value: f.value, scope: f.scope, protected: f.protected === 1 })),
      threads,
      milestones,
      upcomingMilestones,
      pendingPills: pills,
      experiences,
      interests,
      works,
      pendingProposals,
      globalProactiveToday: store.countGlobalProactiveToday(now),
      maxGlobalDailyProactive: scheduler ? scheduler.config.maxDailyGlobal : null
    });
  }

  function handleManage(agentId, args, now) {
    const action = String(args.action || '').trim().toLowerCase();
    if (action === 'pause') {
      store.setPaused(agentId, true, now);
      return ok({ command: 'manage', action: 'paused', agentId });
    }
    if (action === 'resume') {
      store.setPaused(agentId, false, now);
      return ok({ command: 'manage', action: 'resumed', agentId });
    }
    if (action === 'set_heartbeat') {
      const meta = store.setHeartbeatHours(agentId, args.hours, now);
      return ok({ command: 'manage', action: 'heartbeat_updated', heartbeatHours: meta.heartbeat_hours });
    }
    if (action === 'delete') {
      const table = String(args.table || '').trim();
      const id = String(args.id || '').trim();
      if (!table || !id) return fail('delete 需要提供 table 和 id');
      if (table === 'user_facts') {
        const targetFact = store.listFacts(agentId, { includeInactive: true, now }).find((f) => f.id === id);
        if (targetFact && (targetFact.protected === 1 || targetFact.category === 'core_identity' || targetFact.category === 'boundary')) {
          return fail('受保护认知或个人约定禁止通过 manage.delete 直接删除；请获得用户明确确认后使用 remember(action="revoke", userConfirmed=true) 或由主人在管理端操作。');
        }
      }
      const deleted = store.deleteRecord(agentId, table, id);
      return deleted ? ok({ command: 'manage', action: 'deleted', table, id }) : fail('未找到要删除的记录');
    }
    if (action === 'clear_revoked') {
      return ok({ command: 'manage', action: 'cleared', ...store.clearRevoked(agentId) });
    }
    return fail(`不支持的 manage action: ${action}`);
  }

  async function processToolCall(rawArgs = {}, directContext = {}) {
    const now = clock();
    const { agentId, error } = resolveAgent(rawArgs, directContext);
    if (error) return fail(error);

    const rawCmd = String(rawArgs.command || 'inspect').trim();
    const cmd = rawCmd.toLowerCase();
    const rawAction = String(rawArgs.action || '').trim().toLowerCase();

    const existingMeta = store.getMeta(agentId);
    const isPaused = existingMeta?.paused === 1;
    if (isPaused) {
      const readOrManageAllowed =
        cmd === 'inspect' ||
        cmd === 'family' ||
        cmd === 'manage' ||
        cmd === 'read' ||
        (cmd === 'remember' && rawAction === 'list') ||
        (cmd === 'affect' && rawAction === 'list') ||
        (cmd === 'leisure' && (!rawAction || rawAction === 'status'));
      if (!readOrManageAllowed) {
        return fail(`成员「${agentId}」当前处于暂停状态，已停止状态写入与后台活动；请先恢复后再操作。`, { statusReason: 'paused' });
      }
    }

    try {
      // Legacy v6.2 aliases for smooth transition
      if (cmd === 'emotionalstate') return handleAffect(agentId, { ...rawArgs, action: 'set' }, now);
      if (cmd === 'write') return handleRemember(agentId, { ...rawArgs, action: 'set', category: rawArgs.section || rawArgs.category || 'fact' }, now);
      if (cmd === 'revoke') return handleRemember(agentId, { ...rawArgs, action: 'revoke', category: rawArgs.section || rawArgs.category }, now);
      if (cmd === 'read') return handleRemember(agentId, { ...rawArgs, action: 'list', category: rawArgs.section || rawArgs.category }, now);

      switch (cmd) {
        case 'affect': return handleAffect(agentId, rawArgs, now);
        case 'remember': return handleRemember(agentId, rawArgs, now);
        case 'thread': return handleThread(agentId, rawArgs, now);
        case 'pill': return handlePill(agentId, rawArgs, now);
        case 'experience': return handleExperience(agentId, rawArgs, now, directContext);
        case 'interest': return handleInterest(agentId, rawArgs, now);
        case 'milestone': return handleMilestone(agentId, rawArgs, now);
        case 'metabolism': return handleMetabolism(agentId, rawArgs, now);
        case 'leisure': return handleLeisure(agentId, rawArgs, now);
        case 'share':
        case 'proactive_share':
          return handleShare(agentId, rawArgs, now);
        case 'reflect': {
          if (!reflector) return fail('反刍器尚未启用');
          if (typeof reflector.isEnabled === 'function' && !reflector.isEnabled()) {
            return fail('后台反刍已关闭，禁止通过工具入口触发反刍；如需单次手动复盘请由管理员在管理面板操作。', { statusReason: 'reflect_disabled' });
          }
          if (typeof reflector.isAgentAllowed === 'function' && !reflector.isAgentAllowed(agentId)) {
            return fail(`成员「${agentId}」未启用反刍。`, { statusReason: 'agent_not_enabled' });
          }
          const report = await reflector.reflectAgent(agentId, {
            reason: 'tool',
            force: true,
            dryRun: parseBool(rawArgs.dryRun)
          });
          return ok({ command: 'reflect', ...report });
        }
        case 'family': return ok({ command: 'family', items: store.listFamilyPulse(agentId, now, 6) });
        case 'inspect': return handleInspect(agentId, now);
        case 'manage': return handleManage(agentId, rawArgs, now);
        default: return fail(`未知命令: ${rawCmd}（支持 affect / remember / thread / pill / experience / interest / milestone / metabolism / leisure / reflect / family / inspect / manage）`);
      }
    } catch (err) {
      return fail(err.message || '执行失败');
    }
  }

  return { processToolCall };
}

module.exports = { createSoulToolHandler };
