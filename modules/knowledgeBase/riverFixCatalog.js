'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const graphModel = owner => owner.tagMemoEngine?.modelSig ?? owner.config.modelSig;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const stamp = s => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const stat = p => fs.lstat(p, { bigint: true });

function selection(keys) {
    if (!keys) return null;
    const parents = new Set();
    for (const key of keys) {
        let i = key.indexOf('/');
        while (i >= 0) { parents.add(key.slice(0,i)); i=key.indexOf('/',i+1); }
    }
    const matches = key => {
        if (keys.has(key)) return true;
        for (let i=key.indexOf('/');i>=0;i=key.indexOf('/',i+1)) if(keys.has(key.slice(0,i)))return true;
        return false;
    };
    return { matches, visit: key => parents.has(key) || matches(key) };
}
async function scan(root, scope) {
    const files = new Map(), names = new Set();
    let count = 0, size = 0;
    async function walk(dir, prefix, depth) {
        const before = await stat(dir);
        if (!before.isDirectory() || depth > 32) throw Error('RF_INVALID_DIRECTORY');
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const item of entries) {
            if (++count > 16384) throw Error('RF_SCAN_LIMIT');
            const name = item.name, key = prefix + name, file = path.join(dir, name);
            if (scope && !scope.visit(key)) continue;
            if (item.isSymbolicLink() || /[\\:\uFFFD]/u.test(name)) throw Error('RF_INVALID_ENTRY:' + key);
            if (name.startsWith('.')) continue;
            if (item.isDirectory()) { await walk(file, key + '/', depth + 1); continue; }
            if (!/\.(md|txt)$/i.test(name)) continue;
            if (names.has(key.toLowerCase())) throw Error('RF_PATH_COLLISION:' + key);
            names.add(key.toLowerCase());
            const s = await stat(file);
            if (!s.isFile() || s.size > 262144n || (size += Number(s.size)) > 8388608 || files.size >= 8192) throw Error('RF_SCAN_LIMIT:' + key);
            const handle = await fs.open(file, 'r');
            let bytes;
            try {
                if (stamp(await handle.stat({ bigint: true })) !== stamp(s)) throw Error('RF_UNSTABLE:' + key);
                bytes = Buffer.alloc(Number(s.size));
                if ((await handle.read(bytes)).bytesRead !== bytes.length) throw Error('RF_UNSTABLE:' + key);
            } finally { await handle.close(); }
            if (stamp(await stat(file)) !== stamp(s)) throw Error('RF_UNSTABLE:' + key);
            files.set(key, { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), hash: digest(bytes) });
        }
        if (stamp(before) !== stamp(await stat(dir))) throw Error('RF_UNSTABLE_DIRECTORY');
    }
    await walk(root, '', 0);
    return files;
}

module.exports = class RiverFixCatalog {
    constructor(owner) { this.owner = owner; this.tail = Promise.resolve(); this.cacheEpoch=0; }
    published(){this.cacheEpoch++;}
    _enqueue(fn) {
        const p=this.tail.then(()=>{if(this.owner._shuttingDown) throw Error('RF_SHUTDOWN');return fn();});
        this.tail=p.catch(()=>{});return p;
    }
    get root(){ return path.resolve(this.owner.config.rootPath,'RiverFix'); }
    async _exists(){
        try {if(!(await stat(this.root)).isDirectory())throw Error('RF_INVALID_DIRECTORY');return true;}
        catch(e){if(e.code==='ENOENT')return false;throw e;}
    }
    start(){
        if(this.watch || !this.owner.nativeKnowledgeRuntime?.auditRiverFix)return;
        this.watch={keys:new Set(),full:false,busy:false,retries:0};
        this.notify();
    }
    notify(file){
        const w=this.watch;
        if(!w || this.owner._shuttingDown)return;
        const key=file ? path.relative(this.root,file).split(path.sep).join('/') : '';
        if(this.lastError || !key || w.keys.size>=512 || key.split('/').some(x=>x.startsWith('.')) || path.isAbsolute(key))w.full=true;
        else if(!w.full)w.keys.add(key);
        w.retries=0;
        this._schedule(w);
    }
    _schedule(w,delay=75){
        if(this.watch!==w || w.busy || w.timer || this.owner._shuttingDown)return;
        w.timer=setTimeout(async()=>{
            w.timer=null;
            if(this.watch!==w)return;
            w.busy=true;
            const scope=selection(w.full?null:w.keys);
            w.keys=new Set();w.full=false;
            try {
                await this._enqueue(async()=>{
                    if(this.watch!==w || !await this._exists())return;
                    const {missing}=await this._sync([],scope);
                    if(missing.length && this.watch===w)await this._sync(missing,scope);
                });
                w.retries=0;this.lastError=null;
            }catch(e){
                if(this.watch!==w)return;
                if(this.lastError!==e.message)console.warn('[RiverFix] notify:',e.message);
                this.lastError=e.message;
                if(w.keys.size)w.full=true;
                if(w.retries++<2 && !/^RF_(INVALID_LINE|NO_LINKS|NO_TITLE|CONFLICT)/.test(e.message))w.full=true;
            }finally{
                w.busy=false;
                if(w.full || w.keys.size)this._schedule(w,w.retries?500:75);
            }
        },delay);
        w.timer.unref();
    }
    async stop(){clearTimeout(this.watch?.timer);this.watch=null;await this.tail;}
    files(key,preview=false){return this._enqueue(async()=>{
        if(preview && key===undefined && !await this._exists()){
            const rows=JSON.parse(await this.owner.nativeKnowledgeRuntime.syncRiverFix(this.owner.dbPath));
            if(rows.some(row=>row[2]))throw Error('RF_DIRECTORY_OFFLINE');
            return [];
        }
        const files=await this._stable();
        if(key===undefined)return [...files].map(([path,{hash,text}])=>({path,hash,...(preview?{preview:text.slice(0,240)}:{})}));
        const f=files.get(key);if(!f)throw Error('RF_FILE_NOT_FOUND');
        return {path:key,...f};
    });}
    change({path:key,expectedHash,text,deleted=false}){return this._enqueue(async()=>{
        if(typeof key!=='string'||Buffer.byteLength(key)>1024||!(/\.(md|txt)$/i.test(key))||key.split('/').some(p=>!p||p.trim()!==p||p.startsWith('.')||p.endsWith('.')||/[\\:*?"<>|\p{Cc}\uFFFD]/u.test(p)||/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p))||key.split('/').length>33)throw Error('RF_INVALID_PATH');
        if(typeof deleted!=='boolean'||(deleted ? text!==undefined || !expectedHash : typeof text!=='string'))throw Error('RF_BAD_CHANGE');
        const r=this.owner.nativeKnowledgeRuntime;
        if(!deleted)r.previewRiverFix(text);
        const root=this.root;
        if(!await this._exists()){
            if(expectedHash!==null || JSON.parse(await r.syncRiverFix(this.owner.dbPath)).some(row=>row[2]))throw Error('RF_DIRECTORY_OFFLINE');
            await fs.mkdir(root);
        }
        const entries=await this._stable();const old=entries.get(key);
        if((old?.hash??null)!==expectedHash)throw Error('RF_FILE_CONFLICT');
        if([...entries.keys()].some(k=>k!==key&&k.toLowerCase()===key.toLowerCase()))throw Error('RF_PATH_COLLISION');
        const pathParts=key.split('/');let parent=root;
        for(const p of pathParts.slice(0,-1)){
            parent=path.join(parent,p);
            try{await fs.mkdir(parent);}catch(e){if(e.code!=='EEXIST')throw e;}
            if(!(await stat(parent)).isDirectory())throw Error('RF_INVALID_DIRECTORY');
        }
        const file=path.join(root,key),temp=path.join(parent,'.rf-'+require('node:crypto').randomUUID());
        let cleanup=false;
        try{
            if(!deleted){
                const h=await fs.open(temp,'wx',0o600);cleanup=true;
                try{await h.writeFile(text,'utf8');await h.sync();}finally{await h.close();}
            }
            const fresh=await scan(root);
            if(root!==this.root || r!==this.owner.nativeKnowledgeRuntime || (fresh.get(key)?.hash??null)!==expectedHash)throw Error('RF_FILE_CONFLICT');
            if(deleted)await fs.unlink(file);
            else if(!old)await fs.link(temp,file);
            else {await fs.rename(temp,file);cleanup=false;}
        }finally{if(cleanup)await fs.unlink(temp);}
        const hash=deleted?null:digest(text);
        try{
            const sync=await this._sync([]);
            const gone=sync.missing.filter(x=>x.path===key);
            if(deleted && gone.length)await this._sync(gone);
            const row=JSON.parse(await r.syncRiverFix(this.owner.dbPath)).find(x=>x[0]===key);
            if((row?.[2]??null)!==hash)throw Error('RF_FILE_CONFLICT');
            return {path:key,hash,revision:row?.[1]??0,staged:true};
        }catch(e){return {path:key,hash,staged:false,error:e.message};}
    });}
    async _audit(){
        const o=this.owner, base=o.tagMemoV10Engine?.getArtifactSnapshot({buildIfMissing:false})?.artifactSig || '';
        const model=graphModel(o),r=o.nativeKnowledgeRuntime;
        const a=JSON.parse(await r.auditRiverFix(base,model));
        if(r!==o.nativeKnowledgeRuntime || model!==graphModel(o) || base!==(o.tagMemoV10Engine?.getArtifactSnapshot({buildIfMissing:false})?.artifactSig||''))throw Error('RF_STORE_CHANGED');
        return {...a,base,model};
    }
    async _stable(){
        const first=await scan(this.root);await wait(200);const files=await scan(this.root);
        if(files.size!==first.size || [...files].some(([p,f])=>first.get(p)?.hash!==f.hash))throw Error('RF_UNSTABLE_SCAN');
        return files;
    }
    preview(){return this._enqueue(()=>this._preview());}
    async _preview(){
        const a=await this._audit(), exists=await this._exists();
        if(!exists && (a.manifest.length || a.candidateId))throw Error('RF_DIRECTORY_OFFLINE');
        const files=exists?await this._stable():new Map();
        const sql=new Map(a.manifest.map(([p,,h])=>[p,h]));let drift=0;
        for(const [p,f] of files){this.owner.nativeKnowledgeRuntime.previewRiverFix(f.text);if(sql.get(p)!==f.hash)drift++;sql.delete(p);}
        drift+=sql.size;
        const missing=a.missing.length;
        return {state:drift?'uncollected':missing?'missing':a.matches?'consistent':'pending',drift,missing,files:files.size,edges:a.edges,active:a.compiledEdges,dormant:a.warnings.length,generation:a.generation,baseMismatch:a.baseMismatch,diff:a.diff,
            stamp:digest(JSON.stringify([a.manifest,a.base,a.model,a.generation,a.missing,[...files].map(([p,f])=>[p,f.hash]).sort()]))};
    }
    repair(stamp){return this._enqueue(async()=>{
        const check=await this._preview();
        if(!stamp || stamp!==check.stamp)throw Error('RF_PREVIEW_STALE');
        if(check.drift)await this._reconcileAll();
        else if(check.missing)await this._fill(await this._audit());
        return this._preview();
    });}
    async _reconcileAll(){
        const {missing}=await this._sync([]);
        if(missing.length && (await this._sync(missing)).missing.length)throw Error('RF_MANIFEST_CHANGED');
    }
    async _fill(a){
        if(!a.missing.length)return a;
        await this.prepareWitnesses(a.manifest,async(names,{modelSig})=>{
            const map=await this.owner.tagConsistencyService._vectorize(names);
            return {modelSig,vectors:names.map(n=>map.get(n))};
        });
        const next=await this._audit();
        if(!next.ready || next.generation!==a.generation || next.model!==a.model || JSON.stringify(next.manifest)!==JSON.stringify(a.manifest)) throw Error('RF_MANIFEST_CHANGED');
        return next;
    }
    freezeAdmin(){return this._enqueue(async()=>{
        if(!await this._exists()){
            const a=await this._audit();if(a.manifest.length || a.candidateId)throw Error('RF_DIRECTORY_OFFLINE');
            return {expectedGeneration:a.generation,manifest:[],fingerprint:a.fingerprint,clear:true};
        }
        await this._reconcileAll();
        const a=await this._fill(await this._audit());
        const files=await this._stable();
        if(files.size!==a.manifest.length || a.manifest.some(([p,,h])=>files.get(p)?.hash!==h))throw Error('RF_MANIFEST_CHANGED');
        if(!a.compiledEdges && a.manifest.length){if(a.candidateId)throw Error('RF_ALL_DORMANT');return undefined;}
        return {expectedGeneration:a.generation,manifest:a.manifest,fingerprint:a.fingerprint,clear:files.size===0};
    });}
    // Trusted host callback only. No provider is registered by default.
    async prepareWitnesses(rows, authorizedProvider) {
        const owner = this.owner;
        const { nativeKnowledgeRuntime: runtime, dbPath, config: { modelSig: embeddingModel, dimension } } = owner;
        const modelSig=graphModel(owner);
        if (typeof modelSig !== 'string' || !modelSig.trim() || !Number.isSafeInteger(dimension) || dimension <= 0) throw Error('RF_MODEL_REQUIRED');
        const manifest = JSON.stringify(rows);
        const guard = () => {
            if (runtime !== owner.nativeKnowledgeRuntime || dbPath !== owner.dbPath || modelSig !== graphModel(owner) || embeddingModel !== owner.config.modelSig || dimension !== owner.config.dimension) throw Error('RF_STORE_CHANGED');
        };
        const check = async () => {
            guard();
            const report = JSON.parse(await runtime.checkRiverFix(dbPath, manifest, modelSig));
            guard();
            return report;
        };
        const report = await check();
        if (report.ready || typeof authorizedProvider !== 'function') return report;
        for (let i = 0; i < report.missing.length; i += 128) {
            guard();
            const names = report.missing.slice(i, i + 128);
            const reply = await authorizedProvider(Object.freeze([...names]), { modelSig, embeddingModel, dimension });
            guard();
            if (reply?.modelSig !== modelSig || !Array.isArray(reply.vectors) || reply.vectors.length !== names.length) throw Error('RF_PROVIDER_MISMATCH');
            const data = new Float32Array(names.length * dimension);
            for (let j = 0; j < names.length; ++j) {
                const v = reply.vectors[j];
                if (!(Array.isArray(v) || v instanceof Float32Array) || v.length !== dimension || !v.every(Number.isFinite)) throw Error('RF_BAD_VECTOR');
                data.set(v, j * dimension);
            }
            await runtime.cacheRiverFix(dbPath, manifest, modelSig, names, data);
        }
        return check();
    }
    async buildCandidate(rows, fingerprint) {
        const owner=this.owner;
        const baseSig=owner.tagMemoV10Engine.getArtifactSnapshot({buildIfMissing:false})?.artifactSig;
        if (!baseSig) throw Error('RF_BASE_STALE');
        const request={baseSig,modelSig:graphModel(owner),manifest:rows,fingerprint};
        return JSON.parse(await owner.nativeKnowledgeRuntime.riverFixCandidate(owner.dbPath,JSON.stringify(request),false));
    }
    // Trusted host only: authorization must never come from plugin arguments.
    release(request, authorize) {
        const {action,candidate,expectedGeneration}=structuredClone(request);
        const job=this.tail.then(async()=>{
            if (typeof authorize!=='function' || !['publish','revoke'].includes(action) || !Number.isSafeInteger(expectedGeneration) || expectedGeneration<0 || expectedGeneration>0xffffffff || typeof candidate!=='string' || !/^[a-f0-9]{64}$/.test(candidate)) throw Error('RF_APPROVAL_REQUIRED');
            const owner=this.owner, {nativeKnowledgeRuntime:r,dbPath,config:{modelSig:embeddingModel,dimension,rootPath}}=owner;
            const modelSig=graphModel(owner);
            const image=JSON.parse(await r.riverFixCandidate(dbPath,candidate,true));
            const {baseSig}=image;
            const guard=()=>{
                if (owner.nativeKnowledgeRuntime!==r || owner.dbPath!==dbPath || owner.config.rootPath!==rootPath || owner.config.modelSig!==embeddingModel || graphModel(owner)!==modelSig || owner.config.dimension!==dimension || image.dimension!==dimension || image.modelSig!==modelSig || image.candidateId!==candidate) throw Error('RF_STORE_CHANGED');
                if (action==='publish' && owner.tagMemoV10Engine.getArtifactSnapshot({buildIfMissing:false})?.artifactSig!==baseSig) throw Error('RF_BASE_STALE');
            };
            guard();
            const a=await authorize(structuredClone({action,candidate,expectedGeneration,dbPath,rootPath,image}));
            if (a?.approved!==true || a.action!==action || a.candidate!==candidate || a.expectedGeneration!==expectedGeneration || typeof a.actor!=='string' || !a.actor.trim() || (action==='publish' && a.sharedScopeVerified!==true)) throw Error('RF_APPROVAL_REQUIRED');
            const actor=a.actor;
            guard();
            if (action==='publish') {
                const {missing}=await this._sync([]);
                const rows=JSON.parse(await r.syncRiverFix(dbPath)).filter(row=>row[2]!==null);
                const current=new Map(rows.map(([p,v,h])=>[p,`${v}:${h}`]));
                if (missing.length || rows.length!==image.manifest.length || image.manifest.some(([p,v,h])=>current.get(p)!==`${v}:${h}`)) throw Error('RF_MANIFEST_CHANGED');
            }
            guard();
            const generation=await r.commitRiverFixRelease(actor,JSON.stringify({baseSig,modelSig,expectedGeneration,decision:{action,candidate}}));
            this.published();return generation;
        });
        this.tail=job.catch(()=>{});
        return job;
    }
    reconcile(confirmed = []) {
        const tombstones = structuredClone(confirmed);
        return this._enqueue(() => this._sync(tombstones));
    }
    async _sync(confirmed,scope) {
        const { nativeKnowledgeRuntime: runtime, dbPath, config } = this.owner;
        const root = path.resolve(config.rootPath, 'RiverFix');
        const rows = JSON.parse(await runtime.syncRiverFix(dbPath));
        const old = new Map(rows.map(([key, revision, hash]) => [key, { revision, hash }]));
        const first = await scan(root,scope);
        await wait(200);
        const files = await scan(root,scope);
        if (files.size !== first.size || [...files].some(([key, f]) => first.get(key)?.hash !== f.hash)) throw Error('RF_UNSTABLE_SCAN');
        if (new Set([...old.keys(), ...files.keys()]).size > 8192) throw Error('RF_CATALOG_LIMIT');
        const missing = rows.filter(([key,,hash]) => hash !== null && (!scope || scope.matches(key)) && !files.has(key)).map(([path,revision]) => ({ path,revision }));
        const changes = [];
        for (const [path, { text, hash }] of files) {
            const previous = old.get(path);
            if (previous?.hash !== hash) changes.push({ path, expected: previous?.revision ?? 0, deleted:false, text });
        }
        for (const {path,revision} of confirmed) {
            if (files.has(path) || !old.get(path)?.hash || old.get(path).revision !== revision) throw Error('RF_STALE_DELETE:' + path);
            changes.push({ path, expected:revision, deleted:true, text:'' });
        }
        if (runtime !== this.owner.nativeKnowledgeRuntime || dbPath !== this.owner.dbPath || root !== path.resolve(this.owner.config.rootPath,'RiverFix')) throw Error('RF_STORE_CHANGED');
        const versions = changes.length ? JSON.parse(await runtime.syncRiverFix(dbPath, JSON.stringify(changes))) : [];
        const removed = new Set(confirmed.map(x => x.path));
        return { staged: changes.map(({ path,deleted },i) => ({ path,deleted,revision:versions[i] })), missing: missing.filter(x => !removed.has(x.path)) };
    }
};
