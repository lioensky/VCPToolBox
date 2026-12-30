'use strict';
const { randomUUID } = require('node:crypto');
const human = require('./humanScope');
const jobs = new Map();
const tuning=require('./threadTuning');
const invalid = () => new Error('续取码失效、来源不符或服务已重启；未自动重新调查');
function owner(ctx) {
    const h = human.current();
    return JSON.stringify([h ? ['human', h.policyId] : ['direct'], ctx.requestIp, ctx.sourceNode, !!ctx.fromToolBridge, ctx.principalId]);
}
function drop(job) {
    jobs.delete(job.id);
    clearTimeout(job.expiry);
    clearTimeout(job.timer);
    job.controller.abort();
    job.wake?.();
    job.finish?.({status:'cancelled', reasons:['cancelled'], chunks:[]});
}
function expire(job) {
    clearTimeout(job.expiry);
    job.expiry = setTimeout(()=>drop(job), job.cfg.ttlSeconds*1000);
    job.expiry.unref();
}
function summary(job, partial = false) {
    const {counts, reasons = [], accepted = []} = job.read?.() || {};
    const result = { status:job.state, resume:job.id, counts, phase:job.phase, chunks:[], reasons:[...reasons, job.reason].filter(Boolean) };
    if (partial && accepted.length && job.project) Object.assign(result, job.project(accepted));
    return result;
}
function pause(job, reason) {
    if (job.state === 'running') {
        job.reason = reason;
        job.state = 'draining';
        clearTimeout(job.timer);
        expire(job);
    }
    return job.final || summary(job);
}
function create(input, ctx) {
    const snapshot=tuning.active()?.get();
    const cfg=snapshot?.values ?? tuning.defaults;
    if (jobs.size >= cfg.sessions || [...jobs.values()].reduce((n,j)=>n+j.bytes,0)>=cfg.totalMiB*1024*1024) throw new Error('调查会话已满，请完成或取消已有调查');
    const job = { cfg, id:randomUUID(), owner:owner(ctx), diaries:input.diaries, controller:new AbortController(), bytes:0, phase:'init' };
    const experiment = snapshot ? cfg.experiment : process.env.VCP_THREAD_EXPERIMENT;
    job.control = { snapshot,
        observe: ['observe','gain','all'].includes(experiment),
        gain: ['gain','all'].includes(experiment),
        windowed: ['window','all'].includes(experiment),
        get stopping() { return job.state !== 'running' || Date.now() >= job.deadline; },
        attach(read) { job.read = read; },
        guard(fn) { job.valid = fn; },
        projection(fn) { job.project = fn; },
        progress(event) { job.phase = event.type; },
        account(row) {
            job.bytes += 2048 + row.text.length*2 + (row.retained ? 4*row.dimension : row.vector?.byteLength || 0);
            if (job.bytes > cfg.jobMiB*1024*1024 || [...jobs.values()].reduce((n,j)=>n+j.bytes,0)>cfg.totalMiB*1024*1024) throw new Error('thread-memory-limit');
        },
        async checkpoint() {
            job.controller.signal.throwIfAborted();
            if (!this.stopping) return undefined;
            pause(job, 'time-budget');
            job.state = 'paused';
            await new Promise(resolve=>{
                job.wake = resolve;
                if (job.finish) job.finish(summary(job,true));
            });
            job.controller.signal.throwIfAborted();
        }
    };
    jobs.set(job.id,job);
    return job;
}
function slice(job, ctx, start) {
    clearTimeout(job.expiry);
    job.state = 'running';
    job.reason = null;
    const ms = ctx.investigationMs ?? job.cfg.softSeconds*1000;
    job.deadline = Date.now()+ms;
    return new Promise((resolve,reject)=>{
        const signal = ctx.signal;
        const abort = () => {
            if (signal.reason?.code === 'DIRECT_TOOL_TIMEOUT') finish(pause(job,'direct-timeout'));
            else drop(job);
        };
        function finish(value, error) {
            if (job.finish !== finish) return;
            job.finish = null;
            clearTimeout(job.timer);
            signal?.removeEventListener('abort',abort);
            if (error) reject(error); else resolve(value);
        }
        job.finish = finish;
        job.timer = setTimeout(()=>{
            const snapshot = pause(job,'time-budget');
            try { finish(summary(job,true)); } catch { finish(snapshot); }
        },ms);
        ctx.registerTimeoutSnapshot?.(()=>pause(job,'direct-timeout'));
        if (signal?.aborted) { drop(job); return; }
        signal?.addEventListener('abort',abort,{once:true});
        if (!start) { const wake = job.wake; job.wake = null; wake(); return; }
        function terminal(value) {
            if (!jobs.has(job.id)) return;
            job.final = value;
            job.read = job.project = null;
            job.bytes = 0;
            if (job.finish) { jobs.delete(job.id); clearTimeout(job.expiry); job.finish(value); }
            else { job.state = 'finished'; expire(job); }
        }
        Promise.resolve().then(()=>start(job)).then(terminal,error=>{
            if (!job.read && job.finish) { job.finish(null,error); drop(job); return; }
            let report;
            try { report = summary(job,true); } catch { report = summary(job); }
            delete report.resume;
            terminal({...report,status:'failed',reasons:[...report.reasons,error.message==='thread-memory-limit' ? error.message : 'dependency-failed']});
        });
    });
}
function execute(input,ctx,start) { return slice(create(input,ctx),ctx,start); }
function resume(args,scope,ctx) {
    const job = jobs.get(args.resume);
    if (!job || job.owner !== owner(ctx) || job.diaries.some(d=>!scope.has(d))) throw invalid();
    const action = args.action ?? 'resume';
    if (action==='cancel') { drop(job); return {status:'cancelled',reasons:['cancelled'],chunks:[]}; }
    if (job.valid && !job.valid()) {
        drop(job);
        throw new Error('知识库代际已变化，续取失效；未自动重跑');
    }
    if (!['resume','status'].includes(action)) throw new Error('action 必须是 status/resume/cancel');
    if (job.final) {
        if (action==='status') return {status:'finished',reasons:job.final.reasons,chunks:[],resume:job.id,counts:job.final.counts};
        const result = job.final; drop(job); return result;
    }
    if (action==='status' || job.state!=='paused') return summary(job,job.state==='paused');
    return slice(job,ctx);
}
module.exports = { execute, resume };
