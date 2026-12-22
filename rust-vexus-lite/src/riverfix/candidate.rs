use super::{compile::{compile, Manifest}, WitnessIndex};
use crate::storage::{with_registered_read_transaction,with_registered_write,WriteReceipt};
use bincode::Options;
use napi::{Task,Env,Error,Result as NapiResult};
use rusqlite::{Connection,params};
use serde::{Deserialize,Serialize};
use sha2::{Digest,Sha256};
use std::collections::{BTreeMap,BTreeSet};

const LIMIT:u64=192*1024*1024;
#[derive(Deserialize)]
#[serde(rename_all="camelCase",deny_unknown_fields)]
pub(super) struct Request {pub base_sig:String,pub model_sig:String,pub manifest:Manifest,pub fingerprint:String}
#[derive(Serialize,Deserialize)]
struct Image<V=Vec<f32>> {
    base:String,model:String,dim:u32,docs:Manifest,fingerprint:String,
    slots:BTreeMap<String,i64>,rows:BTreeMap<i64,BTreeMap<i64,f64>>,vectors:BTreeMap<i64,V>,
}
fn err(e:impl std::fmt::Display)->String{e.to_string()}
pub(super) fn key(bytes:&[u8])->String{format!("{:x}",Sha256::new().chain_update(b"riverfix-candidate-v1\0").chain_update(bytes).finalize())}
fn codec()->impl Options {bincode::DefaultOptions::new().with_limit(LIMIT).reject_trailing_bytes()}
fn check_base(db:&Connection,base:&str,model:&str)->Result<(),String>{
    let valid:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM rivermemo_artifacts WHERE artifact_sig=?1 AND model_sig=?2 AND status='ready' AND payload IS NOT NULL AND algorithm_version='memo.native-artifact-v2-binary' AND schema_version='rivermemo-persisted-artifact-v2')",params![base,model],|r|r.get(0)).map_err(err)?;
    if !valid {return Err("RF_BASE_MISMATCH".into());} Ok(())
}
pub(super) fn build(db:&Connection,mut req:Request,dim:usize)->Result<Vec<u8>,String>{
    if req.model_sig.trim().is_empty() || req.model_sig.len()>512 {return Err("RF_MODEL".into());}
    check_base(db,&req.base_sig,&req.model_sig)?;
    req.manifest.sort();
    let (index,report)=compile(db,req.manifest.clone(),dim,Some(&req.model_sig))?;
    let report:serde_json::Value=serde_json::from_str(&report).map_err(err)?;
    if report["fingerprint"].as_str()!=Some(req.fingerprint.as_str()){return Err("RF_PRECHECK_STALE".into());}
    if index.is_empty(){return Err("RF_EMPTY_CANDIDATE".into());}
    let image=Image{base:req.base_sig,model:req.model_sig,dim:dim as u32,docs:req.manifest,fingerprint:req.fingerprint,
        slots:serde_json::from_value(report["semanticSlots"].clone()).map_err(err)?,rows:index.rows.into_iter().collect(),
        vectors:index.vectors.iter().map(|(&k,v)|(k,v.0.as_slice())).collect()};
    codec().serialize(&image).map_err(err)
}
fn decode(bytes:&[u8],id:&str,dim:usize)->Result<(WitnessIndex,String),String>{
    if bytes.len() as u64>LIMIT || key(bytes)!=id {return Err("RF_CANDIDATE_CORRUPT".into());}
    // v1 bincode: struct fields in order, then map length and sorted (id, sequence) pairs.
    // Consume the vector tail incrementally so a shared generation never materializes twice.
    #[derive(Deserialize)]
    struct Header {
        base:String, model:String, dim:u32, docs:Manifest, fingerprint:String,
        slots:BTreeMap<String,i64>, rows:BTreeMap<i64,BTreeMap<i64,f64>>, vectors:u64,
    }
    let mut input=bytes;
    let img:Header=codec().deserialize_from(&mut input).map_err(err)?;
    if dim==0 || dim>65536 || img.dim as usize!=dim || img.docs.len()>8192 || img.rows.is_empty()
        || img.vectors>16384 || img.vectors as usize*dim>32*1024*1024 {return Err("RF_INVALID_IMAGE".into());}
    let mut index=WitnessIndex::default();let mut count=0;
    let mut used=BTreeSet::new();
    let mut last=None;
    for _ in 0..img.vectors {
        let (t,n):(i64,u64)=codec().deserialize_from(&mut input).map_err(err)?;
        if n!=dim as u64 || input.len()<dim*4 || last.is_some_and(|id|id>=t) {return Err("RF_VECTOR_LAYOUT".into());}
        last=Some(t);
        let (raw,rest)=input.split_at(dim*4); input=rest;
        let v=raw.chunks_exact(4).map(|b|f32::from_le_bytes([b[0],b[1],b[2],b[3]])).collect();
        index.vectors.insert(t,super::memory::intern(&img.model,v,dim)?);
    }
    if !input.is_empty(){return Err("RF_CANDIDATE_TRAILING".into());}
    let slots:BTreeSet<_>=img.slots.values().copied().collect();
    if slots.len()!=img.slots.len() || slots.iter().any(|&t|t>=0) || slots!=index.vectors.keys().copied().filter(|&t|t<0).collect(){return Err("RF_SLOT_MISMATCH".into());}
    for (s,row) in img.rows {
        if row.is_empty(){return Err("RF_EMPTY_ROW".into());}
        for (t,w) in row {
            count+=1;
            if count>65536 || w==0.0 {return Err("RF_INVALID_IMAGE".into());}
            index.link(s,t,w)?;
            used.insert(t);
        }
    }
    if index.vectors.len()!=used.len(){return Err("RF_UNUSED_VECTOR".into());}
    let info=serde_json::json!({"candidateId":id,"baseSig":img.base,"modelSig":img.model,"dimension":dim,"fingerprint":img.fingerprint,"manifest":img.docs,"semanticSlots":img.slots,"compiledEdges":count,"status":"candidate"});
    Ok((index,info.to_string()))
}
// Reading a historical candidate never authorizes or publishes it.
pub(super) fn load(db:&Connection,id:&str,dim:usize)->Result<(WitnessIndex,String),String>{
    db.query_row("SELECT payload FROM fix_candidates WHERE candidate_id=?1 AND length(payload)<=?2",params![id,LIMIT],|r| {
        let blob=r.get_ref(0)?;
        Ok(blob.as_blob().map_err(err).and_then(|bytes|decode(bytes,id,dim)))
    }).map_err(err)?
}
pub struct CandidateTask {pub db_path:String,pub input:String,pub dimension:usize,pub inspect:bool}
impl Task for CandidateTask {
    type Output=String; type JsValue=String;
    fn compute(&mut self)->NapiResult<String>{
        let _permit=super::memory::admission().map_err(Error::from_reason)?;
        let dim=self.dimension;
        if self.inspect {return with_registered_read_transaction(&self.db_path,|db|load(db,&self.input,dim).map(|(_,s)|s)).map_err(Error::from_reason);}
        let req:Request=serde_json::from_str(&self.input).map_err(|_|Error::from_reason("RF_INVALID_REQUEST"))?;
        let bytes=with_registered_read_transaction(&self.db_path,|db|build(db,req,dim)).map_err(Error::from_reason)?;
        let id=key(&bytes);
        let (_,report)=decode(&bytes,&id,dim).map_err(Error::from_reason)?;
        with_registered_write(&self.db_path,move |tx|{
            tx.execute_batch("CREATE TABLE IF NOT EXISTS fix_candidates(candidate_id TEXT PRIMARY KEY,payload BLOB NOT NULL,created_at INTEGER NOT NULL DEFAULT(unixepoch())) WITHOUT ROWID;").map_err(err)?;
            if tx.execute("INSERT INTO fix_candidates(candidate_id,payload) VALUES(?1,?2) ON CONFLICT(candidate_id) DO NOTHING",params![id,bytes]).map_err(err)?==0 {
                let same:bool=tx.query_row("SELECT payload=?2 FROM fix_candidates WHERE candidate_id=?1",params![id,bytes],|r|r.get(0)).map_err(err)?;
                if !same{return Err("RF_CANDIDATE_CORRUPT".into());}
            }
            Ok(WriteReceipt{operation:"fix-candidate".into(),database_generation:0,facts_changed:false})
        }).map_err(Error::from_reason)?;
        Ok(report)
    }
    fn resolve(&mut self,_:Env,value:String)->NapiResult<String>{Ok(value)}
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample()->Image {
        Image{base:"base".into(),model:"test".into(),dim:2,docs:vec![("a.md".into(),1,"a".into())],fingerprint:"f".into(),
            slots:BTreeMap::from([("future".into(),-1)]),rows:BTreeMap::from([(7,BTreeMap::from([(-1,0.5),(9,1.)]))]),
            vectors:BTreeMap::from([(-1,vec![0.,1.]),(9,vec![1.,0.])])}
    }
    #[test]
    #[ignore = "run in fresh process with RF_MEM_N; RSS measured by parent"]
    fn dual_witness_memory() {
        let n:usize=std::env::var("RF_MEM_N").unwrap().parse().unwrap();
        assert!((1..=10921).contains(&n));
        let dir=std::path::PathBuf::from(std::env::var("RF_MEM_DIR").unwrap());
        for arm in 0..2 {
            let file=dir.join(arm.to_string());
            if std::env::var_os("RF_MEM_PREP").is_some(){
                let mut img=sample(); img.dim=3072; img.slots.clear(); img.rows.clear(); img.vectors.clear();
                for j in 1..=n as i64 {
                    img.rows.entry(1).or_default().insert(j+1,if arm==0 {1.0} else {0.5});
                    let arm=if std::env::var_os("RF_MEM_SHARE").is_some(){0}else{arm};
                    img.vectors.insert(j+1,vec![(2*j+arm+1) as f32;3072]);
                }
                std::fs::write(file,codec().serialize(&img).unwrap()).unwrap();
            }
        }
        if std::env::var_os("RF_MEM_PREP").is_some(){return;}
        let pause=||std::thread::sleep(std::time::Duration::from_millis(650));
        let mut held=Vec::new();
        for arm in 0..2 {
            println!("before {arm}");pause();
            let bytes=std::fs::read(dir.join(arm.to_string())).unwrap();
            let (idx,_)=decode(&bytes,&key(&bytes),3072).unwrap();
            assert_eq!(idx.vectors.len(),n);held.push(idx);drop(bytes);
        }
        let shared=held[0].vectors.iter().filter(|(k,v)|std::sync::Arc::ptr_eq(v,&held[1].vectors[k])).count();
        assert_eq!(shared,if std::env::var_os("RF_MEM_SHARE").is_some(){n}else{0});
        println!("held");pause();std::hint::black_box(&held);
    }
    #[test]
    fn signed_cold_witness() {
        let mut img = sample();
        img.rows.get_mut(&7).unwrap().insert(9, -0.25);
        let bytes = codec().serialize(&img).unwrap();
        let (idx, _) = decode(&bytes, &key(&bytes), 2).unwrap();
        assert_eq!(idx.link_weight(7, 9), Some(-0.25));
        assert!(idx.best([7].into_iter(), 0.9, |t,_| {assert_ne!(t,9); 0.8}).is_none());
        for (t,w) in [(9,-1.1),(9,0.0),(-1,-0.5),(9,f64::NAN)] {
            img.rows.get_mut(&7).unwrap().insert(t,w);
            let bytes = codec().serialize(&img).unwrap();
            assert!(decode(&bytes,&key(&bytes),2).is_err());
        }
    }
    #[test]
    fn cold_witness_math(){
        let bytes=codec().serialize(&sample()).unwrap();
        let (idx,_)=decode(&bytes,&key(&bytes),2).unwrap();
        let hit=idx.best([7].into_iter(),0.5,|_,v|f64::from(v[1])).unwrap();
        assert_eq!((hit.target_id,hit.affinity),(-1,0.75));
        assert_eq!(idx.best([7].into_iter(),0.5,|_,v|f64::from(v[0])).unwrap().target_id,9);
        assert!(idx.best([9].into_iter(),0.,|_,_|1.).is_none());
    }
    #[test]
    fn reject_invalid_snapshot(){
        let mut img=sample();let mut bytes=codec().serialize(&img).unwrap();let id=key(&bytes);
        assert!(decode(&bytes,&id,3).is_err());
        bytes.push(0);assert!(decode(&bytes,&id,2).is_err());assert!(decode(&bytes,&key(&bytes),2).is_err());
        img.slots.clear();let bytes=codec().serialize(&img).unwrap();assert!(decode(&bytes,&key(&bytes),2).is_err());
    }
}
