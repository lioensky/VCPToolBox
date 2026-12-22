use crate::storage::{with_registered_write, WriteReceipt};
use napi::{Env, Error, Result as NapiResult, Task};
use rusqlite::{params, OptionalExtension, Transaction};
use sha2::{Digest,Sha256};

pub struct CatalogTask {
    pub db_path:String,
    pub path:String,
    pub expected:u32,
    pub text:Option<String>,
}

fn stage(tx:&Transaction<'_>,path:&str,expected:u32,text:Option<&str>)->Result<u32,String>{
    // Paths are logical keys relative to the reserved directory, never filesystem arguments.
    if path.len()>1024 || path.contains(['\\',':']) || path.chars().any(char::is_control)
        || path.split('/').any(|p|p.is_empty() || p.starts_with('.') || p.ends_with('.') || p.trim()!=p)
        || !matches!(path.rsplit_once('.').map(|(_,e)|e.to_ascii_lowercase()).as_deref(),Some("txt"|"md")) {
        return Err("RF_INVALID_PATH".into());
    }
    let doc=text.map(super::parse).transpose()?;
    let hash=text.map(|t|format!("{:x}",Sha256::digest(t.as_bytes())));
    tx.execute_batch("CREATE TABLE IF NOT EXISTS fix_documents(
        path TEXT PRIMARY KEY COLLATE NOCASE, revision INTEGER NOT NULL, digest TEXT);
        CREATE TABLE IF NOT EXISTS fix_revisions(
        path TEXT COLLATE NOCASE NOT NULL, revision INTEGER NOT NULL, digest TEXT, body TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()), PRIMARY KEY(path,revision));
        ").map_err(|e|e.to_string())?;
    ensure_signed_edges(tx).map_err(|e|e.to_string())?;
    let old=tx.query_row("SELECT path,revision,digest FROM fix_documents WHERE path=?1",[path],|r|Ok((r.get::<_,String>(0)?,r.get::<_,u32>(1)?,r.get::<_,Option<String>>(2)?))).optional().map_err(|e|e.to_string())?;
    let (name,rev,digest)=old.unwrap_or_else(||(path.to_owned(),0,None));
    if name!=path {return Err("RF_PATH_COLLISION".into());}
    if digest==hash && (expected==rev || expected.checked_add(1)==Some(rev)) {return Ok(rev);}
    if expected!=rev {return Err("RF_REVISION_CONFLICT".into());}
    let next=rev.checked_add(1).ok_or("RF_REVISION_OVERFLOW")?;
    tx.execute("INSERT INTO fix_revisions(path,revision,digest,body) VALUES(?1,?2,?3,?4)",params![path,next,hash,text]).map_err(|e|e.to_string())?;
    if let Some(doc)=doc {
        let mut insert=tx.prepare("INSERT INTO fix_edges(path,revision,source,target,weight,lines) VALUES(?1,?2,?3,?4,?5,?6)").map_err(|e|e.to_string())?;
        for edge in doc.edges {
            insert.execute(params![path,next,edge.source,edge.target,edge.weight,serde_json::to_string(&edge.lines).map_err(|e|e.to_string())?]).map_err(|e|e.to_string())?;
        }
    }
    tx.execute("INSERT INTO fix_documents(path,revision,digest) VALUES(?1,?2,?3) ON CONFLICT(path) DO UPDATE SET revision=excluded.revision,digest=excluded.digest",params![path,next,hash]).map_err(|e|e.to_string())?;
    Ok(next)
}

const EDGE_DDL: &str = "CREATE TABLE fix_edges(
        path TEXT COLLATE NOCASE NOT NULL, revision INTEGER NOT NULL, source TEXT NOT NULL,
        target TEXT NOT NULL, weight REAL NOT NULL CHECK(weight BETWEEN -1 AND 2), lines TEXT NOT NULL,
        PRIMARY KEY(path,revision,source,target))";

fn ensure_signed_edges(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    let ddl: Option<String> = tx.query_row("SELECT sql FROM sqlite_master WHERE type='table' AND name='fix_edges'", [], |r| r.get(0)).optional()?;
    let Some(ddl) = ddl else { return tx.execute_batch(EDGE_DDL) };
    if !ddl.contains("CHECK(weight BETWEEN 0 AND 2)") { return Ok(()); }
    // Same write transaction as stage; retain historical revisions and custom indexes.
    let extra = tx.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='fix_edges' AND type IN ('index','trigger') AND sql IS NOT NULL")?
        .query_map([], |r| r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    tx.execute_batch(&EDGE_DDL.replace("TABLE fix_edges(", "TABLE fix_edges_signed_new("))?;
    tx.execute_batch("INSERT INTO fix_edges_signed_new SELECT path,revision,source,target,weight,lines FROM fix_edges;
        DROP TABLE fix_edges; ALTER TABLE fix_edges_signed_new RENAME TO fix_edges;")?;
    for sql in extra { tx.execute_batch(&sql)?; }
    Ok(())
}

impl Task for CatalogTask {
    type Output=u32;
    type JsValue=u32;
    fn compute(&mut self)->NapiResult<u32>{
        let path=std::mem::take(&mut self.path);
        let expected=self.expected;
        let text=self.text.take();
        let receipt=with_registered_write(&self.db_path,move |tx|{
            let rev=stage(tx,&path,expected,text.as_deref())?;
            Ok(WriteReceipt{operation:format!("fix-stage:{rev}"),database_generation:0,facts_changed:false})
        }).map_err(Error::from_reason)?;
        receipt.operation.strip_prefix("fix-stage:").and_then(|v|v.parse().ok()).ok_or_else(||Error::from_reason("RF_INVALID_RECEIPT"))
    }
    fn resolve(&mut self,_env:Env,rev:u32)->NapiResult<u32>{Ok(rev)}
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    path: String,
    expected: u32,
    deleted: bool,
    text: String,
}

fn snapshot(db: &rusqlite::Connection) -> rusqlite::Result<String> {
    if !db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='fix_documents')", [], |r|r.get::<_,bool>(0))? { return Ok("[]".into()); }
    let mut stmt = db.prepare("SELECT path,revision,digest FROM fix_documents ORDER BY path LIMIT 8193")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_,String>(0)?, r.get::<_,u32>(1)?, r.get::<_,Option<String>>(2)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(serde_json::json!(rows).to_string())
}

pub struct SyncTask {
    pub db_path: String,
    pub changes: Option<String>,
}

impl Task for SyncTask {
    type Output = String;
    type JsValue = String;
    fn compute(&mut self) -> NapiResult<String> {
        let Some(raw) = self.changes.take() else {
            return crate::storage::with_registered_read_transaction(&self.db_path, |db| {
                snapshot(db).map_err(|e| e.to_string())
            }).map_err(Error::from_reason);
        };
        let changes: Vec<Change> = serde_json::from_str(&raw).map_err(|_| Error::from_reason("RF_BAD_BATCH"))?;
        let mut seen = std::collections::HashSet::new();
        if changes.is_empty() || changes.len()>8192 || changes.iter().any(|c| !seen.insert(c.path.to_lowercase()) || (c.deleted && !c.text.is_empty())) {
            return Err(Error::from_reason("RF_BAD_BATCH"));
        }
        let receipt = with_registered_write(&self.db_path, move |tx| {
            let mut revisions = Vec::with_capacity(changes.len());
            for c in changes {
                let rev = stage(tx, &c.path, c.expected, (!c.deleted).then_some(c.text.as_str()))
                    .map_err(|e|format!("{e}:{}",c.path))?;
                revisions.push(rev);
            }
            Ok(WriteReceipt { operation: serde_json::json!(revisions).to_string(), database_generation:0, facts_changed:false })
        }).map_err(Error::from_reason)?;
        Ok(receipt.operation)
    }
    fn resolve(&mut self, _:Env, value:String)->NapiResult<String>{ Ok(value) }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn signed_migration_and_compile() {
        let mut db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch(&EDGE_DDL.replace("BETWEEN -1", "BETWEEN 0")).unwrap();
        db.execute_batch("INSERT INTO fix_edges VALUES('old.md',1,'x','y',2,'[2]');
            CREATE INDEX rf_test ON fix_edges(target);
            CREATE TABLE tags(id INTEGER,name TEXT,vector_version INTEGER,vector BLOB);
            CREATE TABLE files(id INTEGER,diary_name TEXT); CREATE TABLE file_tags(file_id INTEGER,tag_id INTEGER);
            INSERT INTO files VALUES(1,'notes'); INSERT INTO file_tags VALUES(1,7);
            INSERT INTO tags VALUES(7,'nova手机',1,NULL);").unwrap();
        let text = "Title:test\nLink:nova手机 → 华为汽车 [-0.25]";
        let tx = db.transaction().unwrap();
        stage(&tx,"a.md",0,Some(text)).unwrap();
        tx.rollback().unwrap();
        assert!(db.execute("UPDATE fix_edges SET weight=-1", []).is_err());
        let tx = db.transaction().unwrap();
        stage(&tx,"a.md",0,Some(text)).unwrap();
        assert_eq!(tx.query_row("SELECT weight FROM fix_edges INDEXED BY rf_test WHERE target='y'",[],|r|r.get::<_,f64>(0)).unwrap(),2.0);
        let docs = vec![("a.md".into(),1,format!("{:x}",Sha256::digest(text.as_bytes())))];
        let compile = || super::super::compile::compile(&tx,docs.clone(),1,None);
        assert_eq!(compile().err().unwrap(),"RF_NEGATIVE_REQUIRES_TAG:华为汽车");
        tx.execute("INSERT INTO tags VALUES(9,'华为汽车',1,X'0000803F')",[]).unwrap();
        assert_eq!(compile().unwrap().0.link_weight(7,9),Some(-0.25));
        assert!(tx.execute("UPDATE fix_edges SET weight=-1.1",[]).is_err());
        tx.commit().unwrap();
    }
    #[test]
    fn catalog_cas_and_revocation(){
        let mut db=rusqlite::Connection::open_in_memory().unwrap();
        let tx=db.transaction().unwrap();
        let body=Some("Title:x\nLink:a → b [1.5]");
        assert!(stage(&tx,"../a.txt",0,body).is_err());
        assert_eq!(stage(&tx,"a.txt",0,body).unwrap(),1);
        assert_eq!(stage(&tx,"a.txt",0,body).unwrap(),1);
        assert!(stage(&tx,"A.txt",1,body).is_err());
        assert!(stage(&tx,"a.txt",0,None).is_err());
        assert!(stage(&tx,"a.txt",1,Some("bad")).is_err());
        assert_eq!(stage(&tx,"b.md",0,body).unwrap(),1);
        assert_eq!(stage(&tx,"a.txt",1,None).unwrap(),2);
        assert_eq!(stage(&tx,"a.txt",1,None).unwrap(),2);
        assert!(stage(&tx,"a.txt",0,body).is_err());
        let count=|sql|tx.query_row(sql,[],|r|r.get::<_,i64>(0)).unwrap();
        assert_eq!(count("SELECT count(*) FROM fix_revisions"),3);
        assert_eq!(count("SELECT count(*) FROM fix_edges JOIN fix_documents USING(path,revision)"),1);
    }
}
