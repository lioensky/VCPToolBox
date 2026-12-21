'use strict';
const {compareFix}=require('../LightMemo/nativeQuery');
const {randomUUID}=require('node:crypto');
function need(value,limit=1024){
    if(typeof value!=='string'||!value.trim()||value.length>limit)throw Error('RF_ARGUMENT');
    return value;
}
class RiverFix {
    initialize(_config,{vectorDBManager,pluginManager}){
        this.kb=vectorDBManager;this.manager=pluginManager;this.current=null;this.stopped=false;
    }
    async shutdown(){this.stopped=true;this.current=null;await this.running;}
    async processToolCall(args,ctx={}){
        if(this.running)throw Error('RF_WORK_BUSY');
        const job=this.run(args,ctx);this.running=job;
        try{return {status:'success',result:{content:[{type:'text',text:JSON.stringify(await job)}]}};}
        finally{this.running=null;}
    }
    async run(a,context){
        const {signal}=context;
        const kb=this.kb,cat=kb?.riverFixCatalog;
        const guard=()=>{signal?.throwIfAborted();if(this.stopped||!cat||kb._shuttingDown||kb!==this.kb||!kb.nativeKnowledgeRuntime?.auditRiverFix)throw Error('RF_UNAVAILABLE');};
        guard();const cmd=need(a.command,32);
        if(cmd==='Status')return {...await cat.preview(),lastRefresh:this.current?.id??null};
        if(cmd==='List')return cat.files();
        if(cmd==='Read')return cat.files(need(a.path));
        if(['Write','Edit','Delete'].includes(cmd)){
            const path=need(a.path);let text=a.text,expectedHash=null;
            if(cmd!=='Write')expectedHash=need(a.expectedHash,64);
            if(cmd==='Edit' && a.target!==undefined){
                const old=await cat.files(path), target=need(a.target,262144);
                if(old.hash!==expectedHash)throw Error('RF_FILE_CONFLICT');
                if(typeof a.replace!=='string'||text!==undefined||!old.text.includes(target)||old.text.indexOf(target)!==old.text.lastIndexOf(target))throw Error('RF_EDIT_AMBIGUOUS');
                text=old.text.replace(target,()=>a.replace);
            }
            guard();this.current=null;
            return cat.change({path,expectedHash,deleted:cmd==='Delete',text:cmd==='Delete'?undefined:need(text,262144)});
        }
        if(cmd==='Refresh'){
            this.current=null;
            let view=await cat.preview();
            if(view.drift)view=await cat.repair(view.stamp);
            if(view.missing && (a.fill===true||a.fill==='true'))view=await cat.repair(view.stamp);
            const audit=await cat._audit();
            if(view.drift||!audit.ready||!audit.compiledEdges)return {ready:false,view,missing:audit.missing,warnings:audit.warnings};
            guard();const image=await cat.buildCandidate(audit.manifest,audit.fingerprint);
            const check=await cat.preview();guard();
            if(check.stamp!==view.stamp||audit.generation!==check.generation||audit.base!==image.baseSig)throw Error('RF_REFRESH_STALE');
            this.current={id:image.candidateId,base:image.baseSig,generation:audit.generation,stamp:check.stamp,expires:Date.now()+900000,checks:new Set(),ticket:randomUUID()};
            return {ready:true,candidate:image.candidateId,generation:audit.generation,edges:image.compiledEdges,warnings:audit.warnings,expires:this.current.expires};
        }
        if(!['Probe','Search','Apply'].includes(cmd))throw Error('RF_UNKNOWN_COMMAND');
        const c=this.current;
        const verify=async()=>{
            guard();if(!c||c!==this.current||a.candidate!==c.id||Date.now()>=c.expires)throw Error('RF_REFRESH_REQUIRED');
            const view=await cat.preview();guard();
            if(view.drift||view.missing||view.stamp!==c.stamp||view.generation!==c.generation){this.current=null;throw Error('RF_REFRESH_STALE');}
        };
        await verify();
        if(cmd==='Apply'){
            if(c.checks.size!==2||a.ticket!==c.ticket||!(a.confirm===true||a.confirm==='true'))throw Error('RF_VALIDATION_REQUIRED');
            if(context.pluginName!=='RiverFix'||this.manager?.getServiceModule('RiverFix')!==this)throw Error('RF_HOST_REQUIRED');
            this.current=null;
            const generation=await cat.release({action:'publish',candidate:c.id,expectedGeneration:c.generation},async req=>{
                guard();if(Date.now()>=c.expires||req.image.baseSig!==c.base)throw Error('RF_REFRESH_STALE');
                // Unified PluginManager owns tool admission. Only the shared directory is publishable.
                const current=await cat._audit();guard();
                if(!current.ready||current.generation!==c.generation||current.base!==c.base||current.fingerprint!==req.image.fingerprint||
                    JSON.stringify(current.manifest)!==JSON.stringify(req.image.manifest))throw Error('RF_REFRESH_STALE');
                return {...req,actor:'RiverFix:shared',approved:true,sharedScopeVerified:true};
            });
            return {generation,candidate:c.id};
        }
        const light=this.manager?.getServiceModule('LightMemo');
        if(!light?.getSingleEmbedding||light.vectorDBManager!==kb)throw Error('RF_LIGHTMEMO_REQUIRED');
        const k=Number(a.k??5);if(!Number.isInteger(k)||k<1||k>20)throw Error('RF_K');
        const {pair,pool}=await compareFix(light,need(a.query,4096),need(a.folder),c.id,signal);
        await verify();
        if(pair.generation!==c.generation||pair.baseSig!==c.base||pair.candidateId!==c.id||!pair.candidate.length)throw Error('RF_PROBE_STALE');
        const rows=new Map(pool.map(x=>[x.id,x])),before=new Map(pair.baseline.map(x=>[x[0],x]));
        if(before.size!==pair.candidate.length||pair.candidate.some(([id])=>!rows.has(id)||!before.has(id)))throw Error('RF_POOL_MISMATCH');
        const result=cmd==='Probe'?{columns:['chunkId','rank','score','genusGate','witnesses'],...pair}:
            {candidateId:c.id,generation:c.generation,results:pair.candidate.slice(0,k).map(([id,rank,score])=>{
                const {dbName,sourceFile,text}=rows.get(id);
                return {id,rank,score,oldRank:before.get(id)[1],dbName,sourceFile,text:text.slice(0,4096),truncated:text.length>4096};
            })};
        c.checks.add(cmd);
        return {...result,checked:[...c.checks],ticket:c.checks.size===2?c.ticket:undefined};
    }
}
module.exports=new RiverFix();
