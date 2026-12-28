'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Readable}=require('node:stream');
const {createEngine,scopeId}=require('../Plugin/StablePrefixAnchor/engine');
const {inspect,counts}=require('../Plugin/StablePrefixAnchor/prefix');
const usage=(cached,input=10000)=>({prompt_tokens:input,prompt_tokens_details:{cached_tokens:cached},completion_tokens:1});
const ctx={agentId:'a',topicId:'t',ownerType:'agent',isGroupMessage:false};
function fixture(t,auto=true,send){
 const requests=[];let now=0;
 const engine=createEngine({settings:()=>({auto,target:60}),clock:()=>now,send:send|| (async body=>{
   requests.push(JSON.parse(body));return {status:200,headers:{get:()=>'text/event-stream'},body:Readable.from(['data: '+JSON.stringify({usage:usage(100,8000)})+'\n\ndata: [DONE]\n'])};
 })});t.after(engine.shutdown);
 const body={model:'demo',stream:true,requestId:'req',messages:[{role:'system',content:'sys'},{role:'user',content:'hello '.repeat(6000)},{role:'assistant',content:'answer'},{role:'user',content:'[系统提示:]\n<!-- VCP_RAG_BLOCK_START {} -->private-tray<!-- VCP_RAG_BLOCK_END -->'},{role:'user',content:'new-question'}]};
 const id=scopeId('local',ctx);
 const before=(context=ctx)=>engine.before({context,ip:'local',url:'mock',body:JSON.stringify(body)});
 return {engine,id,before,body,requests,status:()=>engine.status(id),expire:()=>{now+=600001;}};
}
test('auto below target, ignore continuation, preserve body, validate seed',async t=>{
 const f=fixture(t);const raw=JSON.stringify(f.body);
 const first=await f.before();first(usage(9999),false);assert.equal(f.status().usage,null);first(usage(1000),true);
 const next=await f.before();assert.equal(f.requests.length,1);assert.equal(f.status().pending,true);
 assert.equal(f.requests[0].messages.length,2);assert.doesNotMatch(JSON.stringify(f.requests),/private-tray|new-question/);
 next(usage(7900),true);assert.equal(f.engine.totals.confirmed,1);assert.equal(JSON.stringify(f.body),raw);
 await f.before();assert.equal(f.requests.length,1);
});
test('agent preferences follow siblings but not their usage, ticket or payload',async t=>{
 const f=fixture(t,false), b={...ctx,topicId:'second'}, c={...b,agentId:'other'};
 const bid=scopeId('local',b), cid=scopeId('local',c);
 (await f.before())(usage(6500),true);
 f.engine.setMode(f.id,'auto'); f.engine.setTarget(f.id,80);
 assert.equal(f.engine.status(bid).effectiveAuto,true);assert.equal(f.engine.status(bid).target,80);
 assert.equal(f.engine.status(bid).usage,null);assert.equal(f.engine.status(cid).effectiveAuto,false);
 f.body.messages[1].content='B-only '.repeat(5000);
 (await f.before(b))(usage(7000),true);
 assert.equal(await f.engine.manual(bid,f.status().ticket),false);
 assert.equal(f.status().usage.cached,6500);
 await f.before(b);assert.equal(f.requests.length,1);assert.match(f.requests[0].messages[1].content,/^B-only/);
 f.engine.setMode(bid,'manual');f.engine.setTarget(bid,null);
 assert.equal(f.status().mode,'manual');assert.equal(f.status().target,60);
});
test('unknown not zero, threshold equality and paused agent',async t=>{
 const f=fixture(t);for(const c of [undefined,6000,8000,1000]) (await f.before())(usage(c),true);
 f.engine.pause(f.id,true);await f.before();assert.equal(f.requests.length,0);assert.equal(counts(usage(10001)).cached,null);
});
test('manual single use, expiry, no cross topic, no raw data in status',async t=>{
 const f=fixture(t,false);const cb=await f.before();assert.equal(f.status().ticket,null);cb(usage(20),true);
 const ticket=f.status().ticket;assert.ok(ticket);assert.doesNotMatch(JSON.stringify(f.status()),/hello|private-tray/);
 assert.equal(await f.engine.manual('different',ticket),false);
 await Promise.all([f.engine.manual(f.id,ticket),f.engine.manual(f.id,ticket)]);assert.equal(f.requests.length,1);
 (await f.before())(usage(7900),true);const fresh=f.status().ticket;f.expire();assert.equal(await f.engine.manual(f.id,fresh),false);
});
test('no retry after failure, changed model isolated',async t=>{
 let n=0;const f=fixture(t,true,async()=>{n++;throw Error();});
 for(let i=0;i<5;i++) (await f.before())(usage(50),true);
 assert.equal(n,1);f.body.model='other';await f.before();assert.equal(f.status().usage,null);
});
test('unsafe layout rejected and stale response ignored',async t=>{
 const f=fixture(t);const a=await f.before(),b=await f.before();a(usage(120),true);assert.equal(f.status().usage,null);b(usage(7000),true);
 f.body.messages.splice(1,0,f.body.messages.at(-2));assert.equal(inspect(JSON.stringify(f.body)),undefined);
 await f.before();assert.equal(f.status().ticket,null);assert.equal(await f.before({...ctx,isGroupMessage:true}),undefined);
});
test('shutdown cancels pending work',async t=>{
 const f=fixture(t,true,(_,route,signal)=>new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Error()))));
 (await f.before())(usage(200),true);const pending=f.before();f.engine.shutdown();await pending;assert.equal(f.status().tracked,false);
});
test('service lifecycle and disabled routes',()=>{
 const service=require('../Plugin/StablePrefixAnchor');const map={};const router={post:(p,fn)=>{map[p]=fn;},get:()=>{}};
 service.initialize();service.registerApiRoutes(router);assert.equal(service.registerRoutes.length,4);service.shutdown();
 return map['/topic']({}, {set(){},sendStatus(n){assert.equal(n,503);}});
});
test('low actual first call permits one attempt next turn; failure to improve blocks repeats',async t=>{
 const f=fixture(t);
 for(const c of [500,7900,200]) (await f.before())(usage(c),true);
 assert.equal(f.requests.length,1);
 for(const c of [200,200,200]) (await f.before())(usage(c),true);
 assert.equal(f.requests.length,2);
 assert.equal(f.status().last.source,'auto');assert.equal(f.status().last.previousCached,200);
});
test('95.21% survives metadata drift and massive growth; equality and missing usage never trigger',async t=>{
 const f=fixture(t);
 (await f.before())(usage(0),true);
 (await f.before())(usage(254720,267522),true);
 assert.equal(f.engine.totals.confirmed,1);
 f.body.messages[1].name='example'; f.body.messages[1].content+='x'.repeat(200000);
 (await f.before())(usage(6000),true);
 (await f.before())(usage(undefined),true);
 (await f.before())(usage(0),true);
 f.engine.pause(f.id,true);await f.before();f.engine.pause(f.id,false);await f.before();
 assert.equal(f.requests.length,1);
});
test('parallel siblings send only their own histories, reversed callbacks remain scoped',async t=>{
 const f=fixture(t), b={...ctx,topicId:'B'}, bid=scopeId('local',b);
 (await f.before())(usage(0),true);(await f.before(b))(usage(100),true);
 const aCall=f.before();f.body.messages[1].content='B-only '.repeat(5000);
 const [aCb,bCb]=await Promise.all([aCall,f.before(b)]);
 assert.deepEqual(f.requests.map(r=>r.messages[1].content.split(' ')[0]),['hello','B-only']);
 bCb(usage(8100),true);aCb(usage(7900),true);
 assert.equal(f.status().usage.cached,7900);assert.equal(f.engine.status(bid).usage.cached,8100);
});
test('real HTTP on loopback: manual sends only the captured prefix once, shutdown closes gate',async t=>{
 const express=require('express');const http=require('node:http');
 const service=require('../Plugin/StablePrefixAnchor');
 async function listen(handler){
   const server=http.createServer(handler);
   await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
   t.after(()=>{server.closeAllConnections();server.close();});
   return 'http://127.0.0.1:'+server.address().port;
 }
 const received=[];
 const apiUrl=await listen(async(req,res)=>{
   let text='';for await(const chunk of req)text+=chunk;received.push(JSON.parse(text));
   res.writeHead(200,{'Content-Type':'text/event-stream'});
   res.end('data: '+JSON.stringify({usage:usage(512,8000)})+'\n\ndata: [DONE]\n\n');
 });
 t.mock.method(require('../modules/trustRuntime'),'upstream',()=>({apiUrl,apiKey:'mock-only'}));
 service.initialize();t.after(service.shutdown);
 const app=express();app.use(express.json());const router=express.Router();service.registerApiRoutes(router);app.use('/api/plugins/StablePrefixAnchor',router);
 const base=await listen(app);
 const call=(action,ticket)=>fetch(base+'/api/plugins/StablePrefixAnchor/topic',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...ctx,action,ticket})});
 const record=await service.beforeInitial({ip:'127.0.0.1',context:ctx,body:JSON.stringify(fixture(t).body),url:apiUrl+'/v1/chat/completions'});
 record(usage(512),true);
 const {ticket}=await (await call('status')).json();assert.ok(ticket);
 assert.equal((await call('run',ticket)).status,200);assert.equal((await call('run',ticket)).status,409);
 assert.equal(received.length,1);assert.equal(received[0].messages.length,2);
 service.shutdown();assert.equal((await call('status')).status,503);
});
test('IPv4 chat and IPv6 renderer share loopback usage only within the same scope',async t=>{
 const f=fixture(t,false);
 const record=await f.engine.before({context:ctx,ip:'127.0.0.1',url:'mock',body:JSON.stringify(f.body)});
 record(usage(155392,174536),true);
 for(const ip of ['::1','::ffff:127.0.0.1']) {
   const s=f.engine.status(scopeId(ip,ctx));assert.equal(s.usage.cached,155392);assert.ok(s.ticket);
 }
 for(const [ip,c] of [['192.168.1.2',ctx],['::1',{...ctx,topicId:'other'}],['::1',{...ctx,agentId:'other'}]]) assert.equal(f.engine.status(scopeId(ip,c)).tracked,false);
});
test('agent threshold affects only this agent and cannot enable global auto',async t=>{
 for(const auto of [false,true]){
  const f=fixture(t,auto);(await f.before())(usage(6500),true);
  assert.equal(f.engine.setTarget(f.id,91),false);
  assert.equal(f.engine.setTarget(f.id,75),true);
  assert.equal(f.status().target,75);assert.equal(f.engine.status('another').target,60);
  await f.before();assert.equal(f.requests.length,auto?1:0);
  assert.equal(f.engine.setTarget(f.id,null),true);assert.equal(f.status().target,60);
 }
});
test('agent mode overrides either default without changing other agents',async t=>{
 for(const auto of [false,true]) for(const mode of ['inherit','auto','manual']){
  const f=fixture(t,auto);(await f.before())(usage(500),true);
  assert.equal(f.engine.setMode(f.id,mode),true);
  assert.equal(f.engine.setMode(f.id,'bad'),false);
  assert.equal(f.status().mode,mode);
  const enabled=mode==='inherit'?auto:mode==='auto';
  assert.equal(f.status().effectiveAuto,enabled);
  assert.equal(f.engine.status('other').effectiveAuto,auto);
  assert.equal(f.requests.length,0);await f.before();assert.equal(f.requests.length,Number(enabled));
  f.engine.setMode(f.id,'inherit'); assert.equal(f.status().effectiveAuto,auto);
 }
});

test('long history uses the deepest eligible turn past 200K',async t=>{
 const f=fixture(t,false);
 f.body.messages.splice(3,0,{role:'user',content:'长'.repeat(500000)},{role:'assistant',content:'later'});
 const raw=JSON.stringify(f.body), p=inspect(raw);
 assert.ok(p.size>200000);assert.equal(p.cut,4);
 (await f.before())(usage(0,206519),true);
 assert.equal(f.status().usage.cached,0);
 assert.ok(await f.engine.manual(f.id,f.status().ticket));
 assert.equal(f.requests.length,1);assert.equal(f.requests[0].messages.length,4);
 assert.equal(JSON.stringify(f.body),raw);
 f.body.messages.splice(1,2);assert.equal(inspect(JSON.stringify(f.body)).cut,2);
});
test('large serialized histories and many messages still yield a manual snapshot',async t=>{
 const f=fixture(t,false);
 f.body.messages.splice(1,0,...Array.from({length:4100},()=>({role:'assistant',content:'a'.repeat(1024)})));
 assert.ok(JSON.stringify(f.body).length>4194304);
 (await f.before())(usage(18176,1100000),true);
 assert.ok(f.status().ticket);assert.equal(f.requests.length,0);
});

test('official tray: both roles, depths 1-3, ephemeral on/off; exclude tray and dynamic tail',async t=>{
 const tray=require('../Plugin/MemoryThinkingTray/MemoryThinkingTray');
 for(const role of ['system','user']) for(const depth of [1,2,3]) for(const enabled of [true,false]){
  const f=fixture(t,false);
  const messages=[{role:'system',content:'sys<---VCP记忆思维区Start---><!-- VCP_RAG_BLOCK_START {} -->private-tray<!-- VCP_RAG_BLOCK_END --><---VCP记忆思维区End--->'},...['one','two','three'].flatMap(content=>[{role:'user',content},{role:'assistant',content:'response'}]),{role:'user',content:'new-question'}];
  f.body.messages=await tray.processMessages(messages,{MEMORY_THINKING_TRAY_ROLE:role,MEMORY_THINKING_TRAY_DEPTH:depth,MEMORY_THINKING_TRAY_CACHE_BREAKPOINT:enabled,MEMORY_THINKING_TRAY_MODEL_RULES:[]});
  const i=f.body.messages.length-depth-1;
  assert.equal(f.body.messages[i].role,role);
  const raw=JSON.stringify(f.body),p=inspect(raw); assert.ok(p,`${role}/${depth}/${enabled}`);
  assert.equal(p.cut,depth===1||depth===2&&!enabled?6:4);
  assert.ok(p.cut<=i);assert.doesNotMatch(p.payload,/private-tray|new-question|cache_control/);
  assert.equal(JSON.stringify(f.body),raw);
 }
});
test('missing tray does not hide usage, issue a ticket or spend',async t=>{
 const f=fixture(t);(await f.before())(usage(9500),true);f.body.messages.splice(-2,1);
 const record=await f.before();assert.equal(f.status().usage,null);record(usage(0),true);
 assert.equal(f.status().usage.cached,0);assert.equal(f.status().ticket,null);assert.equal(f.status().reason,'layout');
 await f.before();assert.equal(f.requests.length,0);
});
test('manual in flight does not suppress official usage or create a second send',async t=>{
 let finish,n=0;const f=fixture(t,true,()=>new Promise(resolve=>{n++;finish=resolve;}));
 (await f.before())(usage(0),true);const run=f.engine.manual(f.id,f.status().ticket);
 (await f.before())(usage(300),true);assert.equal(f.status().usage.cached,300);assert.equal(f.status().ticket,null);
 finish({status:200,headers:{get:()=>'text/event-stream'},body:Readable.from(['data: [DONE]\n'])});assert.ok(await run);
 assert.equal(n,1);assert.equal(f.status().pending,true);assert.equal(f.engine.totals.confirmed,0);
});
test('preferences before chat survive restart across sibling topics, not agents; reset and failed write',t=>{
 const fs=require('node:fs'),path=require('node:path');const {openPreferences}=require('../Plugin/StablePrefixAnchor/preferences');
 const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'prefill-'));t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
 const file=path.join(dir,'prefs.json'),id=scopeId('local',ctx),b=scopeId('local',{...ctx,topicId:'B'});
 function start(store=openPreferences(file)){const e=createEngine({settings:()=>({auto:true,target:60}),store});t.after(e.shutdown);return e;}
 let e=start();assert.ok(e.setMode(id,'manual'));assert.ok(e.setTarget(id,79));e.shutdown();e=start();
 assert.equal(e.status(b).effectiveAuto,false);assert.equal(e.status(b).target,79);assert.equal(e.status(b).tracked,false);
 assert.equal(e.status(scopeId('local',{...ctx,agentId:'B'})).effectiveAuto,true);
 assert.ok(e.setMode(b,'inherit'));assert.ok(e.setTarget(b,null));assert.deepEqual(JSON.parse(fs.readFileSync(file)).agents,{});
 const bad=start({save(){throw Error('disk');}});assert.equal(bad.setMode(id,'manual'),false);assert.equal(bad.status(id).mode,'inherit');
});

test('late auto completion cannot clear the newer official observation',async t=>{
 let finish;const f=fixture(t,true,()=>new Promise(resolve=>{finish=resolve;}));
 (await f.before())(usage(0),true);const pending=f.before();
 (await f.before())(usage(7777),true);
 finish({status:200,headers:{get:()=>'text/event-stream'},body:Readable.from(['data: [DONE]\n'])});
 (await pending)(usage(12),true);assert.equal(f.status().usage.cached,7777);
});
test('checkpoint and ordinary history preserved, bare marker insufficient, earlier dynamic injection excluded',t=>{
 const f=fixture(t,false),m=f.body.messages;
 const cp='[系统提示:][VCHAT上下文智能压缩块]\nVCP_RAG_BLOCK_START';
 m.splice(1,0,{role:'user',content:cp});
 const p=inspect(JSON.stringify(f.body));assert.equal(JSON.parse(p.payload).messages[1].content,cp);
 m.splice(1,0,{role:'user',content:'[系统提示:]\nearlier-dynamic'});assert.equal(inspect(JSON.stringify(f.body)),undefined);
 m.splice(1,1);m.at(-2).content='[系统提示:]\nVCP_RAG_BLOCK_START';assert.equal(inspect(JSON.stringify(f.body)),undefined);
});

test('role-divided tool receipts quoting RAG are history, never cuts; later questions advance the prefix',t=>{
 const f=fixture(t,false),m=f.body.messages;
 m.at(-2).role='system';
 const marker='<!-- VCP_RAG_BLOCK_START {} -->example<!-- VCP_RAG_BLOCK_END -->';
 const receipt='[[VCP调用结果信息汇总:\n- 工具名称: demo\n'+marker+'\nVCP调用结果结束]]';
 const batch='<<<[VCP_TOOL_BATCH_START:2026-12-25]>>>\n'+receipt+'\n<<<[VCP_TOOL_BATCH_END:2026-12-25]>>>';
 m.splice(1,0,{role:'user',content:'[系统提示:][VCHAT上下文智能压缩块]\n'+marker});
 for(const content of ['  '+batch,receipt,'<!-- VCP_TOOL_PAYLOAD -->\n'+marker,batch]){
  m.splice(-2,0,{role:'user',content});
  assert.equal(inspect(JSON.stringify(f.body)).cut,3);
 }
 for(const content of ['解释 '+marker+' 和 VCP_TOOL_PAYLOAD','继续调查']){
  m.splice(-2,0,{role:'user',content});
  const raw=JSON.stringify(f.body),p=inspect(raw),sent=JSON.parse(p.payload).messages;
  assert.equal(p.cut,m.length-2);assert.deepEqual(sent.slice(0,-1),m.slice(0,-3));
  assert.equal(sent.at(-1).content,content+' Instead, reply only OK.');assert.equal(JSON.stringify(f.body),raw);
 }
});
test('earlier dynamic headers and explicit cache boundaries still stop scanning',t=>{
 for(const content of ['[系统提示:]\ndynamic','<!-- VCP_RAG_BLOCK_START {} -->dynamic',[{type:'text',text:'[系统提示:]\ndynamic'}],[{type:'text',text:'later',cache_control:{type:'ephemeral'}}]]){
  const f=fixture(t,false);f.body.messages.splice(-2,0,{role:'user',content},{role:'user',content:'not stable'});
  assert.equal(inspect(JSON.stringify(f.body)).cut,2);
 }
});

test('SSE commits only the final usable initial usage on clean completion',async t=>{
 const StreamHandler=require('../modules/handlers/streamHandler');
 for(const [frames,done,expected] of [
  [[{},usage(9500)],true,9500],[[usage(0),usage(9500),{}],true,9500],
  [[usage(9500),usage(0)],true,0],[[usage(0)],false,null],[[{}],true,null]
 ]){
  const f=fixture(t),record=await f.before(),observations=[];
  const observe=(u,initial)=>{observations.push(u);record(u,initial);};
  const handler=new StreamHandler({originalBody:f.body,pluginManager:{messagePreprocessors:new Map()},
   abortController:new AbortController(),prefillUsage:observe,ToolCallParser:{parse:()=>[],separate:()=>({normal:[],archery:[]})}});
  const res={destroyed:false,writableEnded:false,write(_,cb){cb?.();},end(){this.writableEnded=true;}};
  const chunks=frames.map((u,i)=>'data: '+JSON.stringify({usage:u,choices:i?[]:[{index:0,delta:{content:'answer'}}]})+'\n\n');
  if(done) chunks.push('data: [DONE]\n\n');
  await handler.handle({},res,{ok:true,body:Readable.from(chunks)});
  assert.equal(observations.length,Number(expected!==null));
  assert.equal(f.status().usage?.cached??null,expected);
  await f.before();assert.equal(f.requests.length,Number(expected===0));
 }
});
