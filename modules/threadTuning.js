'use strict';
const fs = require('node:fs');
const { resolve } = require('node:path');
const { createHash,randomUUID } = require('node:crypto');
const fields = [];
function group(group, defs) {
    for (const [key,label,value,min,max,step=1] of defs) fields.push({group,key,label,value,min,max,step});
}
const modes = ['query:river','chunk:river','query:warped_ann','chunk:warped_ann'];
for(const [i,name] of ['初始 River','扩展 River','初始 ANN','扩展 ANN'].entries()) {
    const pair = [[.34,.48],[.38,.52],[null,null],[null,null]][i];
    group('召回门控', ['weak','strong'].map((k,j)=>[modes[i]+'.'+k,name+(j?' 强阈值':' 弱阈值'),pair[j],-100,100,.01]));
}
group('局部证据', [['rareDivisor','稀有频率分母',8,1,128],['minSamples','语义离群最少样本',12,2,512],['mad','离群 MAD 倍数',2,0,20,.01],['coverage','稀有词覆盖率',.18,0,1,.01],['rareHits','稀有词命中数',2,1,32],['routeWeight','查询路径权重',.5,0,10,.01],['parentWeight','父文档权重',.5,0,10,.01]]);
group('语义裁决', [['includeAt','JEV 纳入概率',.35,0,1,.01],['expandAt','JEV 扩展概率',.5,0,1,.01],['rejectLimit','连续拒绝停止',12,1,256],['failureLimit','连续未知熔断',3,1,64],['jevSeconds','单次超时（秒）',15,1,60],['retries','重试次数',2,0,2]]);
group('几何去重', [['clusterAt','代表节点余弦阈值',.92,0,1,.005],['centerAt','扩展中心余弦阈值',.97,0,1,.005]]);
group('探索预算', [['probeK','单路召回 K',128,1,512],['bm25K','BM25 每组候选',4,1,64],['maxCandidates','最大候选',4096,1,4096],['maxCenters','扩展中心',64,1,256],['waveBudget','单轮评审',24,1,256],['reviewBudget','全局评审',64,1,256],['graySlots','灰区救援上限',6,0,256],['tokenBudget','默认原文 Token',32000,1,200000]]);
group('执行与续取', [['concurrency','共享 JEV 并发',6,1,64],['softSeconds','调查软预算（秒）',55,1,59],['ttlSeconds','续取有效期（秒）',300,10,3600],['sessions','最大会话数',8,1,32],['jobMiB','单场估算 MiB',96,1,512],['totalMiB','全局估算 MiB',256,1,1024]]);
group('实验策略', [['noveltyWeight','新颖度增益',.25,0,5,.01],['docWeight','新文档增益',.1,0,5,.01]]);
const experiments=['off','observe','gain','window','all'];
const defaults=Object.freeze({...Object.fromEntries(fields.map(f=>[f.key,f.value])),experiment:'off'});
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const check=(ok,msg)=>{if(!ok)throw Object.assign(new Error(msg),{statusCode:400});};
function validate(v) {
    check(v && typeof v==='object' && !Array.isArray(v) && Object.keys(defaults).every(k=>Object.hasOwn(v,k)) && Object.keys(v).every(k=>Object.hasOwn(defaults,k)) && experiments.includes(v.experiment),'未知参数或实验模式');
    for(const f of fields){
        const n=v[f.key];
        if(f.value===null && n===null) continue;
        check(Number.isFinite(n)&&n>=f.min&&n<=f.max&&(f.step!==1||Number.isInteger(n)),`${f.key} 范围 ${f.min}–${f.max}`);
    }
    for(const mode of modes){
        const a=v[mode+'.weak'],b=v[mode+'.strong'];
        check((a===null&&b===null)||(a!==null&&b!==null&&a<b),`localPolicy.${mode} requires finite weak < strong`);
    }
    check(v.waveBudget<=v.reviewBudget,'单轮评审不能超过全局预算');
    check(v.jobMiB<=v.totalMiB,'单场内存不能超过全局预算');
    check(v.probeK<=v.maxCandidates,'单路召回不能超过候选上限');
}
function encode(values,archiveDir){
    validate(values);
    const raw={archiveDir,localPolicy:{}};
    for(const key of Object.keys(defaults))if(!key.includes('.'))raw[key]=values[key];
    for(const m of modes)if(values[m+'.weak']!==null)raw.localPolicy[m]={weak:values[m+'.weak'],strong:values[m+'.strong']};
    return raw;
}
function parse(root,raw){
    const {archiveDir,localPolicy,...rest}=raw;
    check(typeof archiveDir==='string'&&archiveDir.trim()&&!archiveDir.includes('\0'),'archiveDir 无效');
    check(localPolicy&&Object.keys(localPolicy).every(k=>modes.includes(k)),'localPolicy 无效');
    check(!Object.keys(rest).some(k=>k.includes('.')),'阈值请写入 localPolicy');
    const values={...defaults,...rest};
    const policy=Object.create(null);
    for(const m of modes){
        if(!Object.hasOwn(localPolicy,m)&&m.endsWith('warped_ann'))continue;
        const cut=localPolicy[m];
        check(cut&&Object.keys(cut).every(k=>['weak','strong'].includes(k))&&Number.isFinite(cut.weak)&&Number.isFinite(cut.strong),`localPolicy.${m} 无效`);
        values[m+'.weak']=cut.weak;values[m+'.strong']=cut.strong;
        policy[m]=Object.freeze({default:Object.freeze({...cut})});
    }
    validate(values);
    const {concurrency}=values;
    const quality=Object.fromEntries(Object.entries(values).filter(([k])=>!['concurrency','ttlSeconds','softSeconds','jobMiB','totalMiB','sessions','tokenBudget'].includes(k)));
    const bins=Object.fromEntries(modes.map(k=>[k,new Array(22).fill(0)]));
    return Object.freeze({values:Object.freeze(values),policy:Object.freeze(policy),archiveDir:resolve(root,archiveDir),directory:archiveDir,concurrency,
        version:hash([archiveDir,values]),cacheNamespace:'thread-v3:'+hash(quality),bins,
        record(mode,score){if(Object.hasOwn(bins,mode)&&Number.isFinite(score))bins[mode][Math.max(0,Math.min(21,1+Math.floor(score*20)))]++;}
    });
}
function loadMemoryThreadConfig(root){return parse(root,JSON.parse(fs.readFileSync(resolve(root,'ToolConfigs/memory_thread.json'),'utf8').replace(/^\uFEFF/,'')));}
function open(root){
    const file=resolve(root,'ToolConfigs/memory_thread.json');
    let live=loadMemoryThreadConfig(root),error=null;
    const listeners=new Set();
    function publish(next){
        check(next.directory===live.directory,'archiveDir 变更需要重启');
        error=null;
        if(next.version===live.version)return;
        live=next;
        for(const fn of listeners)fn(live);
    }
    function reload(){try{publish(loadMemoryThreadConfig(root));}catch(e){error=e.statusCode?e.message:'JSON 无法读取或解析';}}
    fs.watchFile(file,{persistent:false,interval:500},reload);
    const view=()=>({fields,experiments,values:live.values,version:live.version,error,bins:live.bins});
    return {get:()=>live,view,reload,onChange:fn=>listeners.add(fn),close:()=>fs.unwatchFile(file,reload),
        save({version,values}={}){
            reload();
            if(error||version!==live.version)throw Object.assign(new Error(error||'配置已变化，请重新读取'),{statusCode:409});
            const raw=encode(values,live.directory),next=parse(root,raw);
            const tmp=file+'.'+randomUUID()+'.tmp';
            try{fs.writeFileSync(tmp,JSON.stringify(raw,null,4)+'\n',{flag:'wx'});fs.renameSync(tmp,file);}finally{fs.rmSync(tmp,{force:true});}
            publish(next);return view();
        }};
}
let current;
function strategy(mode) {
    return { observe: ['observe','gain','all'].includes(mode), gain: ['gain','all'].includes(mode),
        windowed: ['window','all'].includes(mode) };
}
module.exports={strategy,defaults,open,encode,loadMemoryThreadConfig,start(root){return current??=open(root);},active:()=>current};
