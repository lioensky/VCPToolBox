use super::WitnessIndex;
use rusqlite::{Connection, OptionalExtension};
use std::collections::{BTreeMap, BTreeSet};
use sha2::{Digest,Sha256};
use napi::{Task, Env, Error, Result as NapiResult};

pub struct CheckTask {
    pub db_path: String,
    pub manifest: String,
    pub model: Option<String>,
    pub dimension: usize,
}

pub(super) type Manifest = Vec<(String,u32,String)>;
fn sql(e:rusqlite::Error)->String {e.to_string()}

// The fingerprint describes resolved content, not approval, scope or a release signature.
pub(super) fn compile(db:&Connection, mut docs:Manifest, dim:usize, model:Option<&str>)->Result<(WitnessIndex,String),String>{
    if docs.len()>8192 || dim==0 || dim>65536 {return Err("RF_MANIFEST_LIMIT".into());}
    docs.sort();
    let mut edges=BTreeMap::new();
    let mut names=BTreeSet::new();
    let mut count=0;
    for (i,(path,rev,hash)) in docs.iter().enumerate(){
        if i>0 && docs[i-1].0==*path {return Err(format!("RF_DUPLICATE:{path}"));}
        let body:Option<String>=db.query_row("SELECT r.body FROM fix_documents d JOIN fix_revisions r USING(path,revision) WHERE d.path COLLATE BINARY=?1 AND d.revision=?2 AND d.digest=?3 AND r.digest=d.digest",rusqlite::params![path,rev,hash],|r|r.get(0)).optional().map_err(sql)?;
        let body=body.ok_or_else(||format!("RF_STALE:{path}"))?;
        if format!("{:x}",Sha256::digest(body.as_bytes()))!=*hash {return Err(format!("RF_DIGEST:{path}"));}
        let parsed=super::parse(&body)?;
        let mut query=db.prepare_cached("SELECT source,target,weight,lines FROM fix_edges WHERE path=?1 COLLATE NOCASE AND revision=?2 ORDER BY source,target").map_err(sql)?;
        let mut stored=query.query(rusqlite::params![path,rev]).map_err(sql)?;
        for edge in parsed.edges {
            let row=stored.next().map_err(sql)?.ok_or_else(||format!("RF_EDGE_MISSING:{path}"))?;
            if row.get::<_,String>(0).map_err(sql)?!=edge.source || row.get::<_,String>(1).map_err(sql)?!=edge.target
                || row.get::<_,f64>(2).map_err(sql)?!=edge.weight || row.get::<_,String>(3).map_err(sql)?!=serde_json::to_string(&edge.lines).map_err(|e|e.to_string())? {
                return Err(format!("RF_EDGE_MISMATCH:{path}"));
            }
            if edge.weight==0.0 {continue;}
            count+=1;
            if count>65536 {return Err("RF_COMPILE_LIMIT".into());}
            let key=(edge.source,edge.target);
            names.insert(key.0.clone()); names.insert(key.1.clone());
            let (weight,first)=edges.entry(key).or_insert((edge.weight,path));
            if *weight!=edge.weight { return Err(format!("RF_CONFLICT:{first}:{path}")); }
        }
        if stored.next().map_err(sql)?.is_some(){return Err(format!("RF_EDGE_EXTRA:{path}"));}
    }
    if names.len()>16384 || names.len()*dim>32*1024*1024 {return Err("RF_VECTOR_LIMIT".into());}
    let mut fingerprint=Sha256::new();
    fingerprint.update(b"rf-witness-v2");
    fingerprint.update(serde_json::to_vec(&model).map_err(|e|e.to_string())?);
    fingerprint.update((dim as u64).to_le_bytes());
    fingerprint.update(serde_json::to_vec(&docs).map_err(|e|e.to_string())?);
    let mut sources=BTreeMap::new();
    let mut warnings=Vec::new();
    let declared=edges.len();
    let mut lookup=db.prepare("SELECT t.id FROM tags t WHERE t.name=?1 COLLATE BINARY AND EXISTS(SELECT 1 FROM file_tags ft JOIN files f ON f.id=ft.file_id WHERE ft.tag_id=t.id AND lower(f.diary_name)!='riverfix')").map_err(sql)?;
    for (s,_) in edges.keys() {
        if !sources.contains_key(s) {
            let id=lookup.query_row([s],|r|r.get::<_,i64>(0)).optional().map_err(sql)?;
            sources.insert(s.clone(),id);
        }
    }
    names.clear();
    edges.retain(|(s,t),(_,path)| {
        if sources[s].is_some() {names.insert(t.clone());true} else {
            warnings.push(serde_json::json!({"code":"RF_DORMANT_SOURCE","source":s,"target":t,"firstPath":path}));false
        }
    });
    fingerprint.update(serde_json::to_vec(&sources).map_err(|e|e.to_string())?);
    let cached=model.is_some() && db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='fix_semantic_vectors' AND type='table')",[],|r|r.get::<_,bool>(0)).map_err(sql)?;
    let exact_only: BTreeSet<_> = edges.iter().filter(|(_, (w,_))| *w < 0.0)
        .map(|((_,t),_)| t.as_str()).collect();
    let mut slots=BTreeMap::new();
    let mut tags=BTreeMap::new();
    let mut index=WitnessIndex::default();
    let mut missing=Vec::new();
    let mut read=db.prepare("SELECT id,vector_version,CASE WHEN length(vector)=?2 THEN vector END FROM tags WHERE name=?1 COLLATE BINARY").map_err(sql)?;
    for name in names {
        let row=read.query_row(rusqlite::params![name,dim*4],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,Option<Vec<u8>>>(2)?))).optional().map_err(sql)?;
        let (id,ver,raw)=match row {
            Some((id,ver,Some(raw))) if id>0 => (id,ver,raw),
            _=>{
                if exact_only.contains(name.as_str()) { return Err(format!("RF_NEGATIVE_REQUIRES_TAG:{name}")); }
                let raw=if cached {db.query_row("SELECT vector FROM fix_semantic_vectors WHERE model=?1 AND dimension=?2 AND name=?3",rusqlite::params![model,dim,name],|r|r.get::<_,Vec<u8>>(0)).optional().map_err(sql)?} else {None};
                let Some(raw)=raw else {missing.push(name);continue};
                let slot=-(slots.len() as i64)-1;
                slots.insert(name.clone(),slot);
                (slot,0,raw)
            }
        };
        let v:Vec<_>=raw.chunks_exact(4).map(|b|f32::from_le_bytes([b[0],b[1],b[2],b[3]])).collect();
        if raw.len()!=4*dim || v.len()!=dim || v.iter().any(|x|!x.is_finite()) || !v.iter().any(|x|*x!=0.0) {return Err(format!("RF_BAD_VECTOR:{name}"));}
        fingerprint.update(id.to_le_bytes()); fingerprint.update(ver.to_le_bytes()); fingerprint.update(&raw);
        index.vectors.insert(id,super::memory::intern(model.unwrap_or_default(),v,dim)?);
        tags.insert(name,id);
    }
    let ready=missing.is_empty();
    if ready {
        for ((s,t),(weight,_)) in &edges {
            index.link(sources[s].ok_or("RF_BAD_SOURCE")?,tags[t],*weight)?;
        }
    }
    let resolved=sources.iter().filter_map(|(s,id)|id.map(|_|s)).chain(tags.keys()).collect::<BTreeSet<_>>().len();
    let report=serde_json::json!({"ready":ready,"warnings":warnings,"semanticSlots":slots,"missing":missing,"documents":docs.len(),"edges":declared,"compiledEdges":if ready {edges.len()} else {0},"contributions":count,"resolved":resolved,"fingerprint":ready.then(||format!("{:x}",fingerprint.finalize()))});
    Ok((index,report.to_string()))
}

impl Task for CheckTask {
    type Output=String;
    type JsValue=String;
    fn compute(&mut self)->NapiResult<String>{
        let _permit=super::memory::admission().map_err(Error::from_reason)?;
        let docs=serde_json::from_str(&self.manifest).map_err(|_|Error::from_reason("RF_INVALID_MANIFEST"))?;
        crate::storage::with_registered_read_transaction(&self.db_path,|db|compile(db,docs,self.dimension,self.model.as_deref()).map(|(_,report)|report)).map_err(Error::from_reason)
    }
    fn resolve(&mut self,_:Env,result:String)->NapiResult<String>{Ok(result)}
}

// Host-supplied vectors only; no network I/O or ordinary Tag writes here.
pub struct CacheTask {
    pub db_path:String, pub manifest:String, pub model:String, pub dimension:usize,
    pub names:Vec<String>, pub vectors:Vec<f32>,
}
impl Task for CacheTask {
    type Output=u32;
    type JsValue=u32;
    fn compute(&mut self)->NapiResult<u32>{
        let _permit=super::memory::admission().map_err(Error::from_reason)?;
        let docs:Manifest=serde_json::from_str(&self.manifest).map_err(|_|Error::from_reason("RF_INVALID_MANIFEST"))?;
        let dim=self.dimension;
        let names=std::mem::take(&mut self.names);
        let vectors=std::mem::take(&mut self.vectors);
        let model=std::mem::take(&mut self.model);
        let size=names.len();
        if dim==0 || size==0 || size>128 || size*dim!=vectors.len() || model.trim().is_empty() || model.len()>512 || names.iter().collect::<BTreeSet<_>>().len()!=size {return Err(Error::from_reason("RF_CACHE_INPUT"));}
        crate::storage::with_registered_write(&self.db_path,move |tx|{
            let (_,report)=compile(tx,docs,dim,Some(&model))?;
            let value:serde_json::Value=serde_json::from_str(&report).map_err(|e|e.to_string())?;
            let missing=value["missing"].as_array().ok_or("RF_CACHE_INPUT")?;
            tx.execute_batch("CREATE TABLE IF NOT EXISTS fix_semantic_vectors(model TEXT NOT NULL,dimension INTEGER NOT NULL,name TEXT NOT NULL,vector BLOB NOT NULL CHECK(length(vector)=4*dimension),PRIMARY KEY(model,dimension,name)) WITHOUT ROWID;").map_err(sql)?;
            let mut write=tx.prepare("INSERT INTO fix_semantic_vectors(model,dimension,name,vector) VALUES(?1,?2,?3,?4)").map_err(sql)?;
            for (name,v) in names.iter().zip(vectors.chunks_exact(dim)) {
                if !missing.iter().any(|x|x.as_str()==Some(name.as_str())) {return Err("RF_CACHE_STALE".into());}
                if v.iter().any(|x|!x.is_finite()) || v.iter().all(|x|*x==0.) {return Err("RF_BAD_VECTOR".into());}
                let bytes:Vec<_>=v.iter().flat_map(|x|x.to_le_bytes()).collect();
                write.execute(rusqlite::params![model,dim,name,bytes]).map_err(sql)?;
            }
            Ok(crate::storage::WriteReceipt{operation:"fix-cache".into(),database_generation:0,facts_changed:false})
        }).map_err(Error::from_reason)?;
        Ok(size as u32)
    }
    fn resolve(&mut self,_:Env,n:u32)->NapiResult<u32>{Ok(n)}
}
