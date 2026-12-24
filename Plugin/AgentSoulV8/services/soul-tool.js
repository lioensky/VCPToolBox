'use strict';

const { projectAffects, intensityAt, getMultimodalMoodSnapshot, HOUR_MS } = require('../core/affect');
const { cleanName } = require('../core/identity');
const { runMetabolism, applyMetabolismProposal } = require('./metabolism');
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

function createSoulToolHandler({ store, scheduler = null, eventHooks = null, reflector = null, leisure = null, worksRoot = null, clock = Date.now } = {}) {
  if (!store) throw new TypeError('store is required');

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

    const mood = String(args.mood || args.emotion || '').trim();
    if (!mood) return fail('记录情绪需要提供 mood 参数');
    const reason = String(args.reason || args.trigger || '').trim();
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
      return ok({ command: 'remember', action: 'revoked', id: res.fact.id, key: res.fact.key });
    }

    const key = String(args.key || '').trim();
    const value = String(args.value || '').trim();
    if (!key || !value) return fail('remember 需要提供 key 和 value');

    const category = String(args.category || 'fact').trim();
    const scope = String(args.scope || 'global').trim() || 'global';
    const tempHours = Number(args.temporaryHours);
    const validUntil = Number.isFinite(tempHours) && tempHours > 0 ? now + Math.round(tempHours * HOUR_MS) : null;

    const res = store.setFact({
      agentId,
      category,
      key,
      value,
      scope,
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
      const title = String(args.title || '').trim();
      if (!title) return fail('open thread 需要提供 title');
      const row = store.openThread({
        agentId,
        conversationId,
        title,
        summary: args.summary || '',
        kind: args.kind || 'follow_up',
        followUpAfterHours: args.followUpAfterHours,
        expireDays: Number(args.expireDays) > 0 ? Number(args.expireDays) : 30,
        now
      });
      store.markSoulWrite(agentId, now);
      return ok({ command: 'thread', action: 'open', id: row.id, title: row.title, kind: row.kind });
    }

    const threadId = String(args.id || args.threadId || '').trim();
    if (!threadId) return fail(`thread ${action} 需要提供 id 或 threadId`);

    if (action === 'update') {
      const row = store.updateThread(agentId, threadId, {
        title: args.title,
        summary: args.summary,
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
    const text = String(args.text || '').trim();
    if (!text) return fail('pill 需要提供 text（单轮提醒内容）');
    const source = args.source === 'self' ? 'self' : 'user';
    const row = store.addPill(agentId, text, source, now);
    return ok({ command: 'pill', action: 'queued', id: row.id, text: row.text, source: row.source, note: '将于下一次回复注入一次后自动清除。' });
  }

  function handleExperience(agentId, args, now) {
    const action = String(args.action || 'add').trim().toLowerCase();
    if (action === 'list') {
      const items = store.listExperiences(agentId, { statuses: args.includeRetired ? ['active', 'trial', 'retired'] : ['active', 'trial'] });
      return ok({ command: 'experience', count: items.length, items });
    }
    if (action === 'support') {
      const id = String(args.id || '').trim();
      if (!id) return fail('support 需要提供 id');
      const res = store.supportExperience(agentId, id, {
        evidenceNote: args.note || args.evidenceNote || '',
        minIntervalMs: parseBool(args.respectInterval) ? undefined : 0,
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
        incremented: res.incremented
      });
    }
    if (action === 'promote') {
      const id = String(args.id || '').trim();
      if (!id) return fail('promote 需要提供 id');
      const row = store.promoteExperience(agentId, id, args.note || args.evidenceNote || '', now);
      if (!row) return fail(`未找到经验记录: ${id}`);
      store.markSoulWrite(agentId, now);
      return ok({ command: 'experience', action: 'promoted', id: row.id, status: row.status, supportCount: row.support_count });
    }
    if (action === 'retire') {
      const id = String(args.id || '').trim();
      if (!id) return fail('retire 需要提供 id');
      const row = store.retireExperience(agentId, id, args.note || args.counterNote || '', now);
      if (!row) return fail(`未找到经验记录: ${id}`);
      store.markSoulWrite(agentId, now);
      return ok({ command: 'experience', action: 'retired', id: row.id, status: row.status });
    }
    const guidance = String(args.guidance || args.behavior || '').trim();
    if (!guidance) return fail('experience add 需要提供 guidance');
    const row = store.addExperience({
      agentId,
      scene: String(args.scene || 'global').trim(),
      triggerCue: args.trigger || args.triggerCue || '',
      guidance,
      evidenceNote: args.note || args.evidenceNote || '',
      status: args.status === 'active' ? 'active' : 'trial',
      now
    });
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
      const topic = String(args.topic || '').trim();
      if (!topic) return fail('interest add 需要提供 topic');
      const res = store.addInterest({
        agentId,
        topic,
        question: args.question || '',
        origin: args.origin || 'self',
        progressNote: args.progressNote || args.progress || '',
        nextStep: args.nextStep || '',
        now
      });
      if (res.status === 'limit_reached') {
        return fail(`活跃兴趣已达上限（${res.max} 条），请先暂停或归档一条再新增。`, { max: res.max });
      }
      store.markSoulWrite(agentId, now);
      return ok({ command: 'interest', action: 'added', interest: res.interest });
    }
    if (['progress', 'update', 'pause', 'archive', 'activate'].includes(action)) {
      const id = String(args.id || args.interestId || '').trim();
      if (!id) return fail(`interest ${action} 需要提供 id`);
      const statusMap = { pause: 'paused', archive: 'archived', activate: 'active' };
      const res = store.updateInterest(agentId, id, {
        ...(statusMap[action] ? { status: statusMap[action] } : {}),
        progressNote: args.progressNote ?? args.progress,
        nextStep: args.nextStep,
        question: args.question
      }, now);
      if (!res) return fail(`未找到兴趣记录: ${id}`);
      if (res.status === 'limit_reached') return fail(`活跃兴趣已达上限（${res.max} 条）`);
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
        verified = true;
      }
      const row = store.addWork({
        agentId,
        interestId: args.interestId || null,
        title,
        kind: args.kind || 'note',
        artifactPath,
        summary: args.summary || '',
        stage: args.stage || 'completed',
        originKind: args.originKind || 'original',
        contentText,
        verified,
        version: args.version || 1,
        now
      });
      eventHooks?.onWorkCreated?.({ agentId, title: row.title });
      store.markSoulWrite(agentId, now);
      return ok({ command: 'interest', action: 'work_added', work: row });
    }
    if (action === 'update_work') {
      const workId = String(args.workId || args.id || '').trim();
      if (!workId) return fail('update_work 需要提供 workId');
      const contentText = args.contentText ?? args.content;
      let artifactPath = args.artifactPath ?? args.path;
      let verified;
      if (args.fileName && worksRoot) {
        const saved = writeWorkDrawerFile({ worksRoot, agentId, fileName: args.fileName, content: contentText ?? '' });
        artifactPath = saved.fullPath;
        verified = true;
      }
      const row = store.updateWork(agentId, workId, {
        title: args.title,
        kind: args.kind,
        artifactPath,
        summary: args.summary,
        stage: args.stage,
        originKind: args.originKind,
        contentText,
        verified,
        version: args.version
      }, now);
      if (!row) return fail(`未找到作品记录: ${workId}`);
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
      const log = store.recordLeisureRun({
        agentId,
        triggerKind: String(args.triggerKind || 'autonomous').trim(),
        mode,
        summary,
        toolUsed: String(args.toolUsed || '').trim(),
        evidence: { source: 'agent_tool' },
        status,
        now
      });
      if (mode !== 'rest') {
        store.markLeisureActivity(agentId, now);
      }
      store.markSoulWrite(agentId, now);
      return ok({ command: 'leisure', action: 'recorded', log });
    }
    if (action === 'continue') {
      const topic = String(args.topic || args.title || '').trim();
      if (!topic) return fail('leisure continue 需要提供 topic');
      const existing = store.listPendingContinuations(agentId)[0];
      const requestedDepth = Number(args.chainDepth);
      const chainDepth = Number.isFinite(requestedDepth) && requestedDepth > 0
        ? Math.floor(requestedDepth)
        : (existing ? existing.chain_depth + 1 : 1);
      const res = store.scheduleLeisureContinuation({
        agentId,
        topic,
        note: args.note || args.summary || '',
        afterHours: args.afterHours ?? 0.5,
        chainDepth,
        now
      });
      if (res.status === 'max_depth_reached') {
        return fail(`续约深度已达上限（最多 ${res.maxDepth} 次），请先沉淀或自然放下。`, { maxDepth: res.maxDepth });
      }
      leisure?.notifyContinuationScheduled?.(res.continuation);
      store.markSoulWrite(agentId, now);
      return ok({ command: 'leisure', action: 'continuation_scheduled', continuation: res.continuation });
    }
    if (action === 'cancel_continue' || action === 'cancel') {
      const cancelled = store.cancelLeisureContinuation(agentId, args.id || null, now);
      return ok({ command: 'leisure', action: 'continuation_cancelled', cancelled });
    }
    return fail(`不支持的 leisure action: ${action}（支持 status / record / continue / cancel_continue）`);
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
        case 'experience': return handleExperience(agentId, rawArgs, now);
        case 'interest': return handleInterest(agentId, rawArgs, now);
        case 'milestone': return handleMilestone(agentId, rawArgs, now);
        case 'metabolism': return handleMetabolism(agentId, rawArgs, now);
        case 'leisure': return handleLeisure(agentId, rawArgs, now);
        case 'reflect': {
          if (!reflector) return fail('反刍器尚未启用');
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
