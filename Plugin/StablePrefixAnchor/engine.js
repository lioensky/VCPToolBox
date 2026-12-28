'use strict';
const { randomUUID } = require('node:crypto');
const { inspect, counts, digest, drain } = require('./prefix');
const scopeId = (ip,ctx) => {
  if (!ip || ctx?.isGroupMessage !== false || ctx.ownerType !== 'agent' ||
      ![ctx.agentId,ctx.topicId].every(s=>typeof s==='string' && s.trim() && s.length<=256)) return;
  // Electron and Node may resolve localhost to different loopback families.
  const source = ip === '::1' || ip === '::ffff:127.0.0.1' ? '127.0.0.1' : ip;
  return digest([source,ctx.agentId])+':'+digest(ctx.topicId);
};
function createEngine({ settings, send, clock=Date.now, ttl=600000, store={} }) {
  const autoFor = (cfg,t) => !store.unavailable && (t?.mode === 'auto' || (t?.mode !== 'manual' && cfg.auto));
  const topics = new Map(), snapshots = new Map(), running = new Map();
  let preferences=store.entries || new Map();
  const owner=id=>id.split(':',1)[0];
  const preference=id=>preferences.get(owner(id)) || {};
  function change(id,patch){
    if(!active || store.unavailable || !/^[a-f0-9]{64}:[a-f0-9]{64}$/.test(id)) return false;
    const updated=new Map(preferences);
    const next={...preference(id),...patch};
    if((next.mode??'inherit')==='inherit' && next.target==null) updated.delete(owner(id));
    else updated.set(owner(id),next);
    try { store.save?.(updated); } catch { return false; }
    preferences=updated;
    return true;
  }
  let active=true;
  const totals={ attempts:0, completed:0, confirmed:0, unknown:0, input:0, cached:0, output:0 };
  function prune() {
    for (const [id,s] of snapshots) if (s.expires<=clock()) snapshots.delete(id);
  }
  const timer=setInterval(prune,30000);
  timer.unref();
  function status(id) {
    prune();
    const t=topics.get(id);
    const cfg=settings();
    const pref=preference(id);
    return { ...cfg, preferenceScope:'agent', defaultTarget:cfg.target, target:pref.target??cfg.target, customTarget:pref.target!=null, tracked:!!t, persistent:!!store.save, preferenceError:!!store.unavailable, reason:t?.reason, mode:pref.mode || 'inherit', effectiveAuto:autoFor(cfg,pref), paused:pref.mode==='manual', usage:t?.usage||null, last:t?.last||null,
      ticket:snapshots.get(id)?.ready ? snapshots.get(id).ticket : null, busy:running.has(id), pending:!!t?.pending };
  }
  async function execute(id,t,s,parent,source='manual') {
    if (!active || running.has(id) || snapshots.get(id)!==s || s.expires<=clock() || parent?.aborted) return false;
    snapshots.delete(id);
    const ctrl=new AbortController(); running.set(id,ctrl);
    const signal=AbortSignal.any([ctrl.signal,AbortSignal.timeout(20000),...(parent?[parent]:[])]);
    const start=clock();
    const decision={source, target:preference(id).target??settings().target,
      previousInput:t.usage?.input??null, previousCached:t.usage?.cached??null};
    totals.attempts++;
    t.blocked=true;
    let res;
    try {
      res=await send(s.payload,s.route,signal);
      const result=await drain(res);
      signal.throwIfAborted();
      totals.completed++;
      for (const k of ['input','cached','output']) totals[k]+=result[k]??0;
      if (Object.values(result).includes(null)) totals.unknown++;
      t.last={...decision,...result,time:start,ms:clock()-start,ok:true};
      t.pending={cut:s.cut,key:s.key,expected:result.input??s.expected,previous:decision.previousCached??0};
      return true;
    } catch {
      t.last={...decision,time:start,ok:false};
      return false;
    } finally {
      res?.body?.destroy?.(); running.delete(id);
    }
  }
  async function before({ip,context,body,url,signal}) {
    const id=scopeId(ip,context);
    if (!active || !id || signal?.aborted) return;
    const concurrent=running.has(id);
    snapshots.delete(id);
    const old=topics.get(id);
    const observed=old?.observed;
    if (old) { old.version++; old.observed=false; }
    if (typeof body!=='string') return;
    let parsed;
    try { parsed=JSON.parse(body); } catch { return; }
    if(typeof parsed?.model!=='string' || !parsed.model.trim()) return;
    const route=digest([url,parsed.model]);
    let p;
    if(!concurrent) try { p=inspect(body,parsed); } catch { /* observe even if extraction fails */ }
    const t=old?.route===route ? old : { route, version:1 };
    topics.delete(id); topics.set(id,t);
    if (topics.size>256) {
      const oldest=topics.keys().next().value;
      topics.delete(oldest); snapshots.delete(oldest);
    }
    const version=t.version;
    t.reason=concurrent?'overlap':!p?'layout':null;
    if (p && t.pending && !p.matches(t.pending)) t.pending=null;
    const previous=old===t && observed ? t.usage : null;
    let recorded=false;
    function record(u,initial){
      if (!active || !initial || recorded || topics.get(id)!==t || version!==t.version) return;
      recorded=true;
      const usage=counts(u); t.usage=usage;
      if(!usage.input || usage.cached==null) return;
      t.observed=true;
      if(!p) return;
      t.scale=usage.input/p.total;
      const a=t.pending;
      if(a){
        t.pending=null;
        if(p.matches(a) && usage.cached>a.previous && usage.cached>=a.expected*0.95){
          t.blocked=false; totals.confirmed++;
        }
      }
    }
    if(!p){t.usage=null;return record;}
    const ratio=t.scale||1;
    const s={route, payload:p.payload, expected:p.size*ratio, cut:p.cut, key:p.key, ticket:randomUUID(), expires:clock()+ttl};
    snapshots.set(id,s);
    if (snapshots.size>5) snapshots.delete(snapshots.keys().next().value);
    const cfg=settings();
    const pref=preference(id);
    // Estimates can veto a negligible gain, never authorize a paid request.
    if (autoFor(cfg,pref) && !t.blocked && !t.pending && previous?.input>0 && previous.cached!=null &&
        previous.cached*100 < previous.input*(pref.target??cfg.target) && s.expected-previous.cached>=1024) {
      await execute(id,t,s,signal,'auto');
    }
    if(version===t.version) t.usage=null;
    return (u,initial)=>{
      if(initial && snapshots.get(id)===s) s.ready=true;
      record(u,initial);
    };
  }
  return { before,status,totals,
    setTarget(id,value){
      if (value!==null && (!Number.isInteger(value) || value<30 || value>90)) return false;
      return change(id,{target:value});
    },
    setMode(id,mode){
      if(!['inherit','auto','manual'].includes(mode)) return false;
      return change(id,{mode});
    },
    pause(id,paused){return this.setMode(id,paused?'manual':'inherit');},
    manual(id,ticket){prune();const s=snapshots.get(id);return s?.ready && s.ticket===ticket ? execute(id,topics.get(id),s) : false;},
    shutdown(){active=false; clearInterval(timer); for(const c of running.values()) c.abort(); snapshots.clear(); topics.clear(); preferences.clear();}
  };
}
module.exports={createEngine,scopeId};
