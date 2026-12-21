use std::collections::HashMap;
use std::sync::{Arc, Weak, Mutex, OnceLock, MutexGuard, atomic::{AtomicUsize, Ordering}};
use sha2::{Digest, Sha256};

// Bounds live vector payload, NOT codec scratch, metadata, SQLite or process RSS.
const CAP: usize = 256 * 1024 * 1024;
static LIVE: AtomicUsize = AtomicUsize::new(0);
static WORK: Mutex<()> = Mutex::new(());

// Acquire only on task entry, never inside the SQLite actor.
pub(crate) fn admission() -> Result<MutexGuard<'static, ()>, String> {
    WORK.try_lock().map_err(|_| "RF_WORK_BUSY".into())
}

pub(super) struct Payload(pub(super) Vec<f32>);
impl Drop for Payload {
    fn drop(&mut self) { LIVE.fetch_sub(self.0.capacity()*4, Ordering::Relaxed); }
}

type Pool = HashMap<[u8;32], Weak<Payload>>;
static POOL: OnceLock<Mutex<Pool>> = OnceLock::new();

pub(super) fn intern(model: &str, v: Vec<f32>, dim: usize) -> Result<Arc<Payload>, String> {
    if v.len()!=dim || v.iter().any(|x| !x.is_finite()) || v.iter().all(|x| *x==0.) { return Err("RF_BAD_VECTOR".into()); }
    let mut hash = Sha256::new();
    hash.update((model.len() as u64).to_le_bytes()); hash.update(model.as_bytes());
    let mut buf=[0u8;1024];
    for chunk in v.chunks(256) {
        for (b,x) in buf.chunks_exact_mut(4).zip(chunk) { b.copy_from_slice(&x.to_le_bytes()); }
        hash.update(&buf[..chunk.len()*4]);
    }
    let key: [u8;32]=hash.finalize().into();
    let mut pool=POOL.get_or_init(Default::default).lock().map_err(|_|"RF_POOL_LOCK")?;
    if let Some(old)=pool.get(&key).and_then(Weak::upgrade) {
        if old.0!=v {return Err("RF_VECTOR_CONFLICT".into());}
        return Ok(old);
    }
    if pool.len()>=32768 {
        pool.retain(|_,v|v.strong_count()>0);
        if pool.len()>=32768 {return Err("RF_POOL_LIMIT".into());}
    }
    let n=v.capacity()*4;
    LIVE.fetch_update(Ordering::Relaxed,Ordering::Relaxed,|used|used.checked_add(n).filter(|&x|x<=CAP)).map_err(|_|"RF_MEMORY_LIMIT")?;
    let value=Arc::new(Payload(v)); pool.insert(key,Arc::downgrade(&value)); Ok(value)
}

#[test]
fn model_and_lifetime() {
    let get=|m|intern(m,vec![2.,3.],2).unwrap();
    let a=get("memory-test"); let b=get("memory-test"); let c=get("other-model");
    assert!(Arc::ptr_eq(&a,&b)); assert!(!Arc::ptr_eq(&b,&c));
    let weak=Arc::downgrade(&a);drop((a,b));assert!(weak.upgrade().is_none());
    let _permit=admission().unwrap(); assert!(admission().is_err());
}
