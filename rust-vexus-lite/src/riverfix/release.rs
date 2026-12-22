use super::{candidate, WitnessIndex};
use crate::storage::{with_registered_write,WriteReceipt,MEMO_ARTIFACT_DEPENDENCIES};
use rusqlite::{Connection,OptionalExtension,params};
use std::sync::{Arc,Mutex};
use napi::{Task,Env,Error,Result as NapiResult};
use serde::Deserialize;

fn err(e:impl std::fmt::Display)->String{e.to_string()}
#[derive(Default)]
pub(crate) struct Snapshot {
    pub generation:u32,
    pub id:Option<String>,
    pub index:WitnessIndex,
}
#[derive(Default)]
pub(crate) struct Cache(Mutex<Option<Arc<Snapshot>>>);

pub(super) fn head(db:&Connection)->Result<(u32,Option<String>,String),String>{
    if !db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='fix_releases')",[],|r|r.get::<_,bool>(0)).map_err(err)? {return Ok(Default::default());}
    Ok(db.query_row("SELECT generation,candidate_id,base FROM fix_releases ORDER BY generation DESC LIMIT 1",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(err)?.unwrap_or_default())
}
impl Cache {
    pub(crate) fn pin(&self,db:&Connection,base:&str,dim:usize)->Result<Arc<Snapshot>,String>{
        let (generation,id,bound)=head(db)?;
        let id=id.filter(|_|bound==base);
        let mut guard=self.0.lock().map_err(|_|"RF_RELEASE_LOCK")?;
        if let Some(old)=guard.as_ref().filter(|s|s.generation==generation && s.id==id){return Ok(old.clone());}
        let index=if let Some(key)=&id {
            let (idx,info)=candidate::load(db,key,dim)?;
            let summary:serde_json::Value=serde_json::from_str(&info).map_err(err)?;
            if summary["baseSig"]!=base {return Err("RF_BASE_MISMATCH".into());}
            idx
        }else{WitnessIndex::default()};
        let next=Arc::new(Snapshot{generation,id,index});
        if guard.as_ref().is_none_or(|s|s.generation<generation || (s.generation==generation && next.id.is_some())) {*guard=Some(next.clone());}
        Ok(next)
    }
}

// This is the storage primitive, not an authorization boundary. No plugin command may forward requests here.
#[derive(Deserialize)]
#[serde(tag="action",rename_all="camelCase",deny_unknown_fields)]
enum Action { Publish{candidate:String}, Revoke{candidate:String} }
#[derive(Deserialize)]
#[serde(rename_all="camelCase",deny_unknown_fields)]
struct Decision { expected_generation:u32, base_sig:String, model_sig:String, decision:Action }
fn commit(db:&Connection,req:Decision,actor:&str,dim:usize)->Result<u32,String>{
    let (generation,current,bound)=head(db)?;
    if generation!=req.expected_generation {return Err("RF_GENERATION_CONFLICT".into());}
    let next=generation.checked_add(1).ok_or("RF_GENERATION_OVERFLOW")?;
    let id=match req.decision {
        Action::Revoke{candidate}=>{
            if current.as_ref()!=Some(&candidate)||bound!=req.base_sig || !db.query_row("SELECT model=?1 FROM fix_releases WHERE generation=?2",params![req.model_sig,generation],|r|r.get::<_,bool>(0)).map_err(err)? {return Err("RF_REVOKE_MISMATCH".into());}
            None
        },
        Action::Publish{candidate:id}=>{
            let (_,info)=candidate::load(db,&id,dim)?;
            let meta:serde_json::Value=serde_json::from_str(&info).map_err(err)?;
            if meta["baseSig"]!=req.base_sig || meta["modelSig"]!=req.model_sig {return Err("RF_BASE_MISMATCH".into());}
            let newest:String=db.query_row("SELECT artifact_sig FROM rivermemo_artifacts WHERE status='ready' AND model_sig=?1 AND config_hash=(SELECT config_hash FROM rivermemo_artifacts WHERE artifact_sig=?2) ORDER BY published_at DESC,updated_at DESC,rowid DESC LIMIT 1",params![req.model_sig,req.base_sig],|r|r.get(0)).map_err(err)?;
            if newest!=req.base_sig{return Err("RF_BASE_STALE".into());}
            for dep in MEMO_ARTIFACT_DEPENDENCIES {
                let valid:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM kbm_artifact_dependencies d JOIN kbm_runtime_meta m ON m.key=d.dependency_key WHERE d.artifact_sig=?1 AND d.dependency_key=?2 AND d.dependency_version=m.value)",params![req.base_sig,*dep],|r|r.get(0)).map_err(err)?;
                if !valid{return Err("RF_DEPENDENCY_STALE".into());}
            }
            let manifest:super::compile::Manifest=serde_json::from_value(meta["manifest"].clone()).map_err(err)?;
            let mut stmt=db.prepare("SELECT path,revision,digest FROM fix_documents WHERE digest IS NOT NULL ORDER BY path COLLATE BINARY LIMIT 8193").map_err(err)?;
            let current=stmt.query_map([],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?))).map_err(err)?.collect::<rusqlite::Result<super::compile::Manifest>>().map_err(err)?;
            if current!=manifest {return Err("RF_MANIFEST_CHANGED".into());}
            let fingerprint=serde_json::from_value(meta["fingerprint"].clone()).map_err(err)?;
            let bytes=candidate::build(db,candidate::Request{base_sig:req.base_sig.clone(),model_sig:req.model_sig.clone(),manifest,fingerprint},dim)?;
            if candidate::key(&bytes)!=id{return Err("RF_CANDIDATE_STALE".into());}
            Some(id)
        }
    };
    db.execute_batch("CREATE TABLE IF NOT EXISTS fix_releases(generation INTEGER PRIMARY KEY, candidate_id TEXT, base TEXT NOT NULL, model TEXT NOT NULL, actor TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT(unixepoch()))").map_err(err)?;
    db.execute("INSERT INTO fix_releases(generation,candidate_id,base,model,actor) VALUES(?1,?2,?3,?4,?5)",params![next,id,req.base_sig,req.model_sig,actor]).map_err(err)?;
    Ok(next)
}
pub struct ReleaseTask {pub path:String,pub actor:String,pub decision:String,pub dim:usize}
impl Task for ReleaseTask {
    type Output=u32;type JsValue=u32;
    fn compute(&mut self)->NapiResult<u32>{
        let _permit=super::memory::admission().map_err(Error::from_reason)?;
        let req:Decision=serde_json::from_str(&self.decision).map_err(|_|Error::from_reason("RF_DECISION"))?;
        let actor=std::mem::take(&mut self.actor);let dim=self.dim;
        let result=with_registered_write(&self.path,move|tx|{
            let n=commit(tx,req,&actor,dim)?;
            Ok(WriteReceipt{operation:format!("fix-release:{n}"),database_generation:0,facts_changed:false})
        }).map_err(Error::from_reason)?;
        result.operation.strip_prefix("fix-release:").and_then(|s|s.parse().ok()).ok_or_else(||Error::from_reason("RF_RECEIPT"))
    }
    fn resolve(&mut self,_:Env,n:u32)->NapiResult<u32>{Ok(n)}
}

// Fixed-pool diagnostic only: never registers a handle or changes the serving slot.
pub struct ProbeTask {
    pub path:String, pub(crate) runtime:Arc<crate::rivermemo_topology_v3::MemoRuntime>,
    pub base:String,pub id:String,pub input:String,pub dim:usize,
}
impl Task for ProbeTask {
    type Output=String;type JsValue=String;
    fn compute(&mut self)->NapiResult<String>{
        let _permit=super::memory::admission().map_err(Error::from_reason)?;
        let mut input:serde_json::Value=serde_json::from_str(&self.input).map_err(|_|Error::from_reason("RF_PROBE_INPUT"))?;
        let n=input["candidates"].as_array().map_or(0,Vec::len);
        if !(1..=256).contains(&n) || !input["allowedFileIds"].is_array() || input["dimension"]!=self.dim {return Err(Error::from_reason("RF_PROBE_SCOPE"));}
        let handle=input["observationHandle"].as_str().ok_or_else(||Error::from_reason("RF_PROBE_HANDLE"))?;
        let obs=self.runtime.get_query_observation(handle,&self.base).map_err(Error::from_reason)?;
        input["topK"]=serde_json::json!(n); input["includeTrace"]=true.into();
        let _gate=crate::publication_gate::acquire_read(&self.path,&[String::from("*")]).map_err(Error::from_reason)?;
        crate::storage::with_registered_read_transaction(&self.path,|db|{
            let (index,info)=candidate::load(db,&self.id,self.dim)?;
            let meta:serde_json::Value=serde_json::from_str(&info).map_err(err)?;
            if meta["baseSig"]!=self.base || meta["modelSig"]!=input["modelSig"] {return Err("RF_BASE_MISMATCH".into());}
            let run=|release:Arc<Snapshot>|->Result<Vec<serde_json::Value>,String>{
                let local=obs.probe_copy(release);
                let raw=crate::rivermemo_topology_v3::run_native_with_observation(&self.runtime,db,&self.base,&input.to_string(),Some(&local))?;
                let result:serde_json::Value=serde_json::from_str(&raw).map_err(err)?;
                Ok(result["results"].as_array().ok_or("RF_PROBE_OUTPUT")?.iter().map(|x|serde_json::json!([x["chunkId"],x["rank"],x["score"],x["topologyV3"]["genusGate"],x["topologyV3"]["fixWitnesses"],x["topologyV3"]["fixCounter"],x["topologyV3"]["genusGateBeforeCounter"]])).collect())
            };
            let baseline=run(obs.release.clone())?;
            let candidate=run(Arc::new(Snapshot{generation:obs.release.generation,id:Some(self.id.clone()),index}))?;
            Ok(serde_json::json!({"mode":"fixedPool","columns":["chunkId","rank","score","genusGate","witnesses","fixCounter","genusGateBeforeCounter"],"baseSig":self.base,"generation":obs.release.generation,"controlId":obs.release.id,"candidateId":self.id,"baseline":baseline,"candidate":candidate}).to_string())
        }).map_err(Error::from_reason)
    }
    fn resolve(&mut self,_:Env,v:String)->NapiResult<String>{Ok(v)}
}
