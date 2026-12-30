use super::*;

#[derive(Debug)]
pub(super) struct Point { bytes: Vec<u8>, norm2: f64 }
impl Point {
    pub(super) fn new(bytes: Vec<u8>) -> Self {
        let norm2 = values(&bytes).map(|x| x*x).sum();
        Self { bytes, norm2 }
    }
    fn similarity(&self, other: &Self) -> f64 {
        if self.norm2 <= 0. || other.norm2 <= 0. { return 0.; }
        let dot: f64 = values(&self.bytes).zip(values(&other.bytes)).map(|(x,y)| x*y).sum();
        dot / (self.norm2 * other.norm2).sqrt()
    }
}
fn values(bytes: &[u8]) -> impl Iterator<Item=f64> + '_ {
    bytes.chunks_exact(4).map(|b| f32::from_le_bytes([b[0],b[1],b[2],b[3]]) as f64)
}
pub(super) type Pool = Arc<RwLock<HashMap<i64,Point>>>;
#[napi]
pub struct ThreadVectors { pub(super) pool: Pool, pub(super) dim: usize }
#[napi]
impl ThreadVectors {
    #[napi]
    pub fn supports_threshold(&self) -> bool { true }
    #[napi(constructor)]
    pub fn new(dimension: u32) -> Result<Self> {
        if !(1..=8192).contains(&dimension) { return Err(Error::from_reason("invalid thread dimension")); }
        Ok(Self { pool: Default::default(), dim: dimension as usize })
    }
    #[napi]
    pub fn center(&self, id: i64) -> Result<Buffer> {
        let pool = self.pool.try_read().map_err(|_| Error::from_reason("thread busy"))?;
        pool.get(&id).map(|p| Buffer::from(p.bytes.clone())).ok_or_else(|| Error::from_reason("missing thread center"))
    }
}
// Group ids denote text equality, independently of vector presence.
#[derive(Deserialize)]
pub(super) struct Plan { items: Vec<(i64,u32)>, prior: Vec<(i64,u32)>, centers: bool, observe: bool, threshold: Option<f64> }
pub struct CompareTask { pub(super) pool: Pool, pub(super) plan: Plan }
impl Task for CompareTask {
    type Output = String;
    type JsValue = String;
    fn compute(&mut self) -> Result<String> {
        let data = self.pool.read().map_err(|_| Error::from_reason("invalid thread workspace"))?;
        let plan = &self.plan;
        if plan.items.len()>4096 || plan.prior.len()>4096 { return Err(Error::from_reason("thread comparison limit")); }
        let mut reps = plan.prior.clone();
        let mut result = Vec::with_capacity(plan.items.len());
        let threshold = plan.threshold.unwrap_or(if plan.centers { 0.97 } else { 0.92 });
        if !(0.0..=1.0).contains(&threshold) { return Err(Error::from_reason("invalid thread threshold")); }
        for &(id, text) in &plan.items {
            let mut matched = None;
            let mut best = -1.0_f64;
            for &(other, key) in &reps {
                let score = if key==text { 1. } else if let (Some(a),Some(b))=(data.get(&id),data.get(&other)) { a.similarity(b) } else { continue };
                best = best.max(score);
                if score >= threshold { matched=Some(other); break; }
            }
            if matched.is_none() { reps.push((id,text)); }
            result.push((matched, (plan.observe && matched.is_none() && best>=0.).then_some(1.-best)));
        }
        serde_json::to_string(&result).map_err(|e| Error::from_reason(e.to_string()))
    }
    fn resolve(&mut self, _: Env, output: String) -> Result<String> { Ok(output) }
}
