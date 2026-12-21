use super::{candidate,compile::{compile,Manifest},release::head};
use rusqlite::{Connection,params};
use napi::{Task,Env,Error,Result as NapiResult};
use serde::Deserialize;
use serde_json::{Value,json};
fn err(e:impl std::fmt::Display)->String{e.to_string()}
fn current(db:&Connection)->Result<Manifest,String>{
    if !db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='fix_documents')",[],|r|r.get::<_,bool>(0)).map_err(err)? {return Ok(vec![]);}
    let mut st=db.prepare("SELECT path,revision,digest FROM fix_documents WHERE digest IS NOT NULL ORDER BY path COLLATE BINARY LIMIT 8193").map_err(err)?;
    let rows=st.query_map([],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(err)?.collect::<rusqlite::Result<Manifest>>().map_err(err)?;
    if rows.len()>8192{return Err("RF_CATALOG_LIMIT".into());} Ok(rows)
}
#[derive(Deserialize)]
#[serde(rename_all="camelCase",deny_unknown_fields)]
pub(crate) struct Freeze { expected_generation:u32,manifest:Manifest,fingerprint:String,clear:bool }
// Called only inside the foundation write transaction. Never schedule a nested actor.
pub(crate) fn publish(db:&Connection,mut f:Freeze,base:&str,model:&str,dim:usize)->Result<(),String>{
    let (generation,_,_)=head(db)?;
    if generation!=f.expected_generation{return Err("RF_GENERATION_CONFLICT".into());}
    f.manifest.sort();
    if current(db)?!=f.manifest{return Err("RF_MANIFEST_CHANGED".into());}
    let id=if f.clear {
        if !f.manifest.is_empty(){return Err("RF_CLEAR_NOT_EMPTY".into());}
        None
    }else{
        let bytes=candidate::build(db,candidate::Request{base_sig:base.into(),model_sig:model.into(),manifest:f.manifest,fingerprint:f.fingerprint},dim)?;
        let id=candidate::key(&bytes);
        db.execute_batch("CREATE TABLE IF NOT EXISTS fix_candidates(candidate_id TEXT PRIMARY KEY,payload BLOB NOT NULL,created_at INTEGER NOT NULL DEFAULT(unixepoch())) WITHOUT ROWID;").map_err(err)?;
        if db.execute("INSERT INTO fix_candidates(candidate_id,payload) VALUES(?1,?2) ON CONFLICT(candidate_id) DO NOTHING",params![id,bytes]).map_err(err)?==0 && !db.query_row("SELECT payload=?2 FROM fix_candidates WHERE candidate_id=?1",params![id,bytes],|r|r.get::<_,bool>(0)).map_err(err)? {return Err("RF_CANDIDATE_CORRUPT".into());}
        Some(id)
    };
    let next=generation.checked_add(1).ok_or("RF_GENERATION_OVERFLOW")?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS fix_releases(generation INTEGER PRIMARY KEY,candidate_id TEXT,base TEXT NOT NULL,model TEXT NOT NULL,actor TEXT NOT NULL,created_at INTEGER NOT NULL DEFAULT(unixepoch()))").map_err(err)?;
    db.execute("INSERT INTO fix_releases(generation,candidate_id,base,model,actor) VALUES(?1,?2,?3,?4,'admin-panel:full-training')",params![next,id,base,model]).map_err(err)?;
    Ok(())
}
fn audit(db:&Connection,base:&str,model:&str,dim:usize)->Result<String,String>{
    let docs=current(db)?;
    let (generation,id,bound)=head(db)?;
    let (expected,report)=compile(db,docs.clone(),dim,Some(model))?;
    let mut v:Value=serde_json::from_str(&report).map_err(err)?;
    let mut added=0usize;let mut removed=0usize;let mut changed=0usize;let mut vectors=0usize;
    let (actual,same)=if let Some(key)=&id {
        let (idx,info)=candidate::load(db,key,dim)?;
        let info:Value=serde_json::from_str(&info).map_err(err)?;
        let same=bound==base && info["baseSig"]==base && info["modelSig"]==model && info["manifest"]==json!(docs) && info["fingerprint"]==v["fingerprint"] && info["semanticSlots"]==v["semanticSlots"];
        (idx,same)
    }else{(Default::default(),expected.is_empty())};
    if v["ready"]==true {
        for (s,row) in &expected.rows {for (t,w) in row {match actual.rows.get(s).and_then(|r|r.get(t)){None=>added+=1,Some(old) if old!=w=>changed+=1,_=>()}}}
        for (s,row) in &actual.rows {for t in row.keys(){if !expected.rows.get(s).is_some_and(|r|r.contains_key(t)){removed+=1;}}}
        for (t,p) in &expected.vectors {if !actual.vectors.get(t).is_some_and(|old|old.0==p.0){vectors+=1;}}
    }
    v["generation"]=json!(generation);v["candidateId"]=json!(id);v["manifest"]=json!(docs);
    v["baseMismatch"]=json!(id.is_some() && bound!=base);
    v["matches"]=json!(same && v["ready"]==true && added+removed+changed+vectors==0);
    v["diff"]=json!({"added":added,"removed":removed,"changed":changed,"vectors":vectors});
    Ok(v.to_string())
}
pub struct AuditTask {pub path:String,pub base:String,pub model:String,pub dim:usize}
impl Task for AuditTask {
    type Output=String;type JsValue=String;
    fn compute(&mut self)->NapiResult<String>{
        let _permit=super::memory::admission().map_err(Error::from_reason)?;
        crate::storage::with_registered_read_transaction(&self.path,|db|audit(db,&self.base,&self.model,self.dim)).map_err(Error::from_reason)
    }
    fn resolve(&mut self,_:Env,s:String)->NapiResult<String>{Ok(s)}
}
