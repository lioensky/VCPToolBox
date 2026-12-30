'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { once } = require('node:events');

test('Human actions govern workflow and record delegates without changing Agent scope', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'human-scope-'));
    process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH = path.join(dir, 'config.json');
    process.env.VCP_TOOL_CALL_RECORDS_DB_PATH = path.join(dir, 'records.sqlite');
    fs.writeFileSync(process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH, JSON.stringify({enabled:true, autoCleanupEnabled:false}));
    const store = require('../modules/toolCallRecordStore');
    const { createLocalHumanTool } = require('../modules/localHumanTool');
    const { WorkflowEngine } = require('../modules/workflowEngine');
    const query = require('../Plugin/ToolCallRecordQuery/ToolCallRecordQuery');
    const manifest = require('../Plugin/ToolCallRecordQuery/plugin-manifest.json');
    assert.equal(manifest.pluginType, 'hybridservice');
    assert.equal(manifest.communication.protocol, 'direct');
    const engine = new WorkflowEngine({workflowsDir:path.join(dir,'wf'),runsDir:path.join(dir,'runs'),recordStore:store});
    const manager = require('../Plugin/WorkflowManager').createWorkflowManagerService({workflowEngine:engine,recordStore:store});
    const managerManifest = require('../Plugin/WorkflowManager/plugin-manifest.json');
    const pluginManager = { plugins:new Map([manifest, managerManifest].map(m => [m.name,m])) };
    const servers = [];
    t.after(async () => {
        for (const srv of servers) await new Promise(resolve => { srv.close(resolve); srv.closeAllConnections(); });
        await engine.shutdown();
        store.shutdown();
        fs.rmSync(dir, {recursive:true,force:true});
    });
    const calls = [];
    const token = 'HumanScopeFixture';
    const tokenHash = createHash('sha256').update(token).digest('hex');
    async function listen(http) {
        const {server} = createLocalHumanTool({ tokenHash, http, recordStore:store, workflowEngine:engine, pluginManager,
            async dispatch(name,args) {
                await new Promise(resolve => setImmediate(resolve));
                if (name === 'ToolCallRecordQuery') return query.processToolCall(args);
                if (name === 'WorkflowManager') return manager.processToolCall(args);
                calls.push(args.command);
                return { ok:true };
            }
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        servers.push(server);
        return async (url,body) => {
            const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/human/${url}`, {
                headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
                method:body?'POST':'GET',body:JSON.stringify(body)
            });
            return {status:res.status,data:res.headers.get('content-type').includes('event-stream') ? await res.text() : await res.json()};
        };
    }
    const human = await listen({Fixture:['Read'],ToolCallRecordQuery:[null],WorkflowManager:['RunWorkflow','ListRecentRecords']});
    const all = await listen('all');
    function seed(toolName, command) {
        const rec = store.beginRecord({toolName,args:{command}});
        store.finishRecord(rec,{success:true,result:{value:command}});
        return rec.id;
    }
    const ok = seed('Fixture','Read'), hidden = seed('Fixture','Write');
    seed('Other','Read');
    const proxy = args => ({name:'ToolCallRecordQuery',arguments:{format:'json',...args}});
    const [limited,full,agent] = await Promise.all([
        human('tool',proxy({sourceNode:'agent',detail:true,id:[ok,hidden]})),
        all('tool',proxy({})),query.processToolCall({format:'json'},{sourceNode:'human/tool'})
    ]);
    assert.equal(limited.status,200);
    assert.deepEqual(limited.data.records.map(r=>r.id),[ok]);
    assert.deepEqual(limited.data.missingIds,[hidden]);
    assert.equal(full.data.total,3);
    assert.equal(agent.total,3);
    const page = (await human('records?limit=1')).data;
    assert.equal(page.total,1);
    assert.equal(page.records[0].id,ok);
    assert.equal((await human('records?offset=1')).data.records.length,0);
    assert.equal((await human('records?search=Write')).data.total,0);
    assert.equal((await human('records/'+hidden)).status,404);
    assert.equal((await human('records/'+ok)).status,200);
    assert.equal((await human('tool',proxy({id:hidden,detail:true}))).data.record,null);
    const recent = await human('tool',{name:'WorkflowManager',arguments:{command:'ListRecentRecords',allCallers:true}});
    assert.deepEqual(recent.data.records.map(r=>r.id),[ok]);
    const read = {op:'tool',tool:'Fixture',command:'Read'};
    const denied = {id:'guarded',steps:{first:read,last:{op:'map',dependsOn:['first'],items:[1],iterator:{...read,command:'Write'}}}};
    await engine.saveWorkflow(denied,{verifyPlugins:false});
    assert.equal((await human('workflows',denied)).status,403);
    assert.equal((await human('workflows/guarded')).status,404);
    assert.equal((await human('workflows/guarded/run',{})).status,403);
    assert.match((await human('workflows/_inline/run',{definition:denied,stream:true})).data,/"statusCode":403/);
    const delegated = await human('tool',{name:'WorkflowManager',arguments:{command:'RunWorkflow',workflowId:'guarded'}});
    assert.equal(delegated.data.status,'error');
    assert.deepEqual(calls,[]);
    const allowed = {id:'good',steps:{one:read}};
    await engine.saveWorkflow(allowed,{verifyPlugins:false});
    const run = (await human('workflows/good/run',{})).data;
    assert.deepEqual(calls,['Read']);
    assert.equal((await human('workflows/runs/'+run.runId)).status,200);
    const recordRun = await human('workflows/_inline/run',{definition:{id:'record-proxy',steps:{query:{op:'tool',tool:'ToolCallRecordQuery',args:{format:'json',detail:true,id:hidden}}}}});
    assert.equal(recordRun.status,200);
    assert.equal(recordRun.data.steps.query.status,'succeeded');
    assert.doesNotMatch(JSON.stringify(recordRun.data),/Write/);
    const other = (await all('workflows/guarded/run',{})).data;
    assert.deepEqual(calls,['Read','Read','Write']);
    assert.equal((await human('workflows/runs/'+other.runId)).status,404);
    assert.equal(store.queryRecords().total,3);
});
