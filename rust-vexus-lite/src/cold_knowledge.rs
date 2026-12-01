use crate::chunk_metric::{alignment, configuration, norm, quantile_knots, quantile_radius, rerank_budget};
use napi::bindgen_prelude::{AsyncTask, Buffer, Env, Error, Result, Task, ToNapiValue, TypeName};
use napi_derive::napi;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use vcp_tdb_index::index::quiver::hyperbolic::{HyperbolicSearchConfig, WarpedFieldIndex};

const FORMAT: &str = "cold-chunk-metric-v1";

fn failure(error: impl std::fmt::Display) -> Error {
    Error::from_reason(error.to_string())
}

#[napi(object)]
pub struct ColdChunkInput {
    pub text: String,
    pub vector: Buffer,
}

struct ChunkRow {
    text: String,
    vector: Vec<u8>,
}

#[napi(object)]
pub struct ColdChunkHit {
    pub id: i64,
    pub path: String,
    pub chunk_index: u32,
    pub text: String,
    pub distance: f64,
}

struct Metric {
    revision: i64,
    mean: Vec<f64>,
    knots: Vec<f64>,
    index: WarpedFieldIndex,
    ids: HashSet<u64>,
}

struct ColdStore {
    sql: Connection,
    dimension: usize,
    metric: Option<Metric>,
    view_revision: Option<i64>,
    live: HashSet<u64>,
    delta: Vec<u64>,
}

fn checked_path(path: &str) -> Result<()> {
    if path.contains(['\\', ':', '\0'])
        || path.split('/').any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err(failure("Expected a canonical library-relative file path"));
    }
    Ok(())
}

fn vector_from_bytes(bytes: &[u8], dimension: usize) -> Result<Vec<f32>> {
    if bytes.len() != dimension * 4 {
        return Err(failure("Cold chunk vector dimension mismatch"));
    }
    let values: Vec<_> = bytes.chunks_exact(4)
        .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
    norm(&values).map_err(failure)?;
    Ok(values)
}

fn read_vector(stmt: &mut rusqlite::Statement<'_>, id: u64, dim: usize) -> Result<Vec<f32>> {
    let bytes: Vec<u8> = stmt.query_row([id as i64], |r| r.get(0)).map_err(failure)?;
    vector_from_bytes(&bytes, dim)
}

impl ColdStore {
    fn open(database: &str, dimension: usize, model: &str) -> Result<Self> {
        if !(2..=16_384).contains(&dimension) || model.trim().is_empty() {
            return Err(failure("A valid cold embedding dimension and model identity are required"));
        }
        let mut sql = Connection::open(database).map_err(failure)?;
        sql.busy_timeout(Duration::from_secs(5)).map_err(failure)?;
        sql.execute_batch("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;").map_err(failure)?;
        let tx = sql.transaction_with_behavior(TransactionBehavior::Immediate).map_err(failure)?;
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS cold_meta (
                singleton INTEGER PRIMARY KEY CHECK(singleton=1), format TEXT NOT NULL,
                dimension INTEGER NOT NULL, model TEXT NOT NULL, revision INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS cold_files (
                path TEXT PRIMARY KEY, checksum TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS cold_chunks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                path TEXT NOT NULL REFERENCES cold_files(path) ON DELETE CASCADE,
                ordinal INTEGER NOT NULL, text TEXT NOT NULL, vector BLOB NOT NULL,
                UNIQUE(path, ordinal));
             CREATE TABLE IF NOT EXISTS cold_metric (
                singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL,
                geometry TEXT NOT NULL, bytes BLOB NOT NULL, digest BLOB NOT NULL);"
        ).map_err(failure)?;
        tx.execute("INSERT OR IGNORE INTO cold_meta VALUES(1,?1,?2,?3,0)",
            params![FORMAT, dimension as i64, model]).map_err(failure)?;
        let identity: (String, i64, String) = tx.query_row(
            "SELECT format,dimension,model FROM cold_meta WHERE singleton=1", [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        ).map_err(failure)?;
        if identity != (FORMAT.into(), dimension as i64, model.into()) {
            return Err(failure("Cold store schema or embedding model mismatch"));
        }
        tx.commit().map_err(failure)?;
        Ok(Self { sql, dimension, metric: None, view_revision: None,
            live: HashSet::new(), delta: Vec::new() })
    }

    fn replace(&mut self, path: &str, checksum: &str, chunks: &[ChunkRow]) -> Result<bool> {
        checked_path(path)?;
        if checksum.len() != 64 || !checksum.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(failure("Expected a SHA-256 file checksum"));
        }
        for chunk in chunks {
            if chunk.text.trim().is_empty() {
                return Err(failure("Empty cold chunk"));
            }
            vector_from_bytes(&chunk.vector, self.dimension)?;
        }
        let tx = self.sql.transaction_with_behavior(TransactionBehavior::Immediate).map_err(failure)?;
        let old: Option<String> = tx.query_row("SELECT checksum FROM cold_files WHERE path=?1", [path], |r| r.get(0))
            .optional().map_err(failure)?;
        if old.as_deref() == Some(checksum) {
            return Ok(false);
        }
        tx.execute("INSERT INTO cold_files VALUES(?1,?2) ON CONFLICT(path) DO UPDATE SET checksum=excluded.checksum",
            params![path, checksum]).map_err(failure)?;
        tx.execute("DELETE FROM cold_chunks WHERE path=?1", [path]).map_err(failure)?;
        {
            let mut insert = tx.prepare("INSERT INTO cold_chunks(path,ordinal,text,vector) VALUES(?1,?2,?3,?4)").map_err(failure)?;
            for (ordinal, chunk) in chunks.iter().enumerate() {
                insert.execute(params![path, ordinal as i64, chunk.text, chunk.vector.as_slice()]).map_err(failure)?;
            }
        }
        tx.execute("UPDATE cold_meta SET revision=revision+1 WHERE singleton=1", []).map_err(failure)?;
        tx.commit().map_err(failure)?;
        Ok(true)
    }

    fn remove(&mut self, path: &str) -> Result<bool> {
        checked_path(path)?;
        let tx = self.sql.transaction_with_behavior(TransactionBehavior::Immediate).map_err(failure)?;
        let changed = tx.execute("DELETE FROM cold_files WHERE path=?1", [path]).map_err(failure)? > 0;
        if changed {
            tx.execute("UPDATE cold_meta SET revision=revision+1 WHERE singleton=1", []).map_err(failure)?;
        }
        tx.commit().map_err(failure)?;
        Ok(changed)
    }

    fn search(&mut self, query: &[f32], limit: usize) -> Result<Vec<ColdChunkHit>> {
        if query.len() != self.dimension || !(1..=2000).contains(&limit) {
            return Err(failure("Invalid cold metric query dimension or result limit"));
        }
        norm(query).map_err(failure)?;
        let dim = self.dimension;
        let tx = self.sql.transaction().map_err(failure)?;
        let rev = tx.query_row("SELECT revision FROM cold_meta WHERE singleton=1", [], |r| r.get(0)).map_err(failure)?;
        let mut publish = None;
        if self.view_revision != Some(rev) {
            self.live = chunk_ids(&tx)?.into_iter().collect();
            if self.metric.as_ref().is_none_or(|metric| metric.revision > rev) {
                self.metric = restore(&tx, rev, dim)?;
            }
            self.delta.clear();
            let rebase = self.metric.as_ref().is_none_or(|m| {
                self.delta.extend(self.live.difference(&m.ids).copied());
                let retired = m.ids.len() - (self.live.len() - self.delta.len());
                let budget = (m.ids.len() / 8).clamp(32, 128);
                self.delta.len() + retired > budget || retired == m.ids.len()
            });
            if !self.live.is_empty() && rebase {
                self.metric = train(&tx, rev, dim)?;
                self.delta.clear();
                if let Some(metric) = &self.metric {
                    let geometry = serde_json::to_string(&(&metric.mean, &metric.knots)).map_err(failure)?;
                    let bytes = metric.index.snapshot_bytes();
                    let digest = snapshot_digest(&geometry, &bytes);
                    publish = Some((geometry, bytes, digest));
                }
            }
        }
        let hits = match &self.metric {
            Some(metric) if !self.live.is_empty() =>
                search_metric(&tx, metric, &self.live, &self.delta, query, limit)?,
            _ => Vec::new(),
        };
        tx.commit().map_err(failure)?;
        if let Some((geometry, bytes, digest)) = publish {
            self.sql.execute(
                "INSERT OR REPLACE INTO cold_metric SELECT 1,?1,?2,?3,?4
                 WHERE EXISTS(SELECT 1 FROM cold_meta WHERE revision=?1)",
                params![rev, geometry, bytes, digest.as_slice()]
            ).map_err(failure)?;
        }
        self.view_revision = Some(rev);
        Ok(hits)
    }
}

fn snapshot_digest(geometry: &str, bytes: &[u8]) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update((geometry.len() as u64).to_le_bytes());
    hash.update(geometry);
    hash.update(bytes);
    hash.finalize().into()
}

fn restore(sql: &Connection, revision: i64, dimension: usize) -> Result<Option<Metric>> {
    let snapshot: Option<(i64, String, Vec<u8>, Vec<u8>)> = sql.query_row(
        "SELECT revision,geometry,bytes,digest FROM cold_metric WHERE singleton=1 AND revision<=?1", [revision],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
    ).optional().map_err(failure)?;
    let Some((revision, geometry, bytes, digest)) = snapshot else { return Ok(None) };
    if digest != snapshot_digest(&geometry, &bytes) {
        return Ok(None);
    }
    let Ok((mean, knots)) = serde_json::from_str::<(Vec<f64>, Vec<f64>)>(&geometry) else { return Ok(None) };
    let Ok(index) = WarpedFieldIndex::from_snapshot_bytes(&bytes) else { return Ok(None) };
    if mean.len() != dimension || knots.len() != 64 || index.dimension() != dimension
        || mean.iter().chain(&knots).any(|n| !n.is_finite())
        || knots.windows(2).any(|w| w[0] > w[1])
    {
        return Ok(None);
    }
    let ids = index.ids().iter().copied().collect();
    Ok(Some(Metric { revision, mean, knots, index, ids }))
}

fn chunk_ids(sql: &Connection) -> Result<Vec<u64>> {
    let mut statement = sql.prepare("SELECT id FROM cold_chunks ORDER BY id").map_err(failure)?;
    let rows = statement.query_map([], |r| r.get(0)).map_err(failure)?;
    rows.collect::<rusqlite::Result<_>>().map_err(failure)
}

fn train(sql: &Connection, revision: i64, dimension: usize) -> Result<Option<Metric>> {
    let ids = chunk_ids(sql)?;
    if ids.is_empty() {
        return Ok(None);
    }
    let mut vectors = sql.prepare("SELECT vector FROM cold_chunks WHERE id=?1").map_err(failure)?;
    let mut mean = vec![0.0; dimension];
    for &id in &ids {
        let row = read_vector(&mut vectors, id, dimension)?;
        let n = norm(&row).map_err(failure)?;
        for (m, v) in mean.iter_mut().zip(row) {
            *m += f64::from(v) / n;
        }
    }
    for m in &mut mean {
        *m /= ids.len() as f64;
    }
    let alignments: Vec<f64> = ids.iter().map(|&id| {
        alignment(&read_vector(&mut vectors, id, dimension)?, &mean).map_err(failure)
    }).collect::<Result<_>>()?;
    let knots = quantile_knots(&alignments);
    let radii: Vec<_> = alignments.iter().map(|&a| quantile_radius(a, &knots)).collect();
    let slots: Vec<_> = (0..ids.len()).collect();
    let mut read_error = None;
    let built = WarpedFieldIndex::build(dimension, &ids, &slots, &radii, &mean, configuration(),
        |slot, output| match read_vector(&mut vectors, ids[slot], dimension) {
            Ok(row) => { output.extend(row); true }
            Err(err) => { read_error = Some(err); false }
        });
    if let Some(error) = read_error { return Err(error); }
    let mut index = built.map_err(failure)?;
    index.build_shell_landmarks();
    Ok(Some(Metric { revision, mean, knots, index, ids: ids.into_iter().collect() }))
}

fn search_metric(sql: &Connection, metric: &Metric, live: &HashSet<u64>, delta: &[u64],
                 query: &[f32], limit: usize) -> Result<Vec<ColdChunkHit>> {
    let radius = |row: &[f32]| {
        Ok::<_, Error>(quantile_radius(alignment(row, &metric.mean).map_err(failure)?, &metric.knots))
    };
    let qr = radius(query)?;
    let mut vectors = sql.prepare("SELECT vector FROM cold_chunks WHERE id=?1").map_err(failure)?;
    let ids = metric.index.ids();
    let mut neighbors = if live.len() <= 128 {
        Vec::with_capacity(live.len())
    } else {
        let mut read_error = None;
        let result = metric.index.search_chunks(query, qr, HyperbolicSearchConfig {
            top_k: limit, width: 128.max(limit * 2), rerank_limit: rerank_budget(limit),
            max_visits: 4096.max(limit * 4), max_expansions: 1024.max(limit * 2), radial_bound: true,
        }, None, |id| !live.contains(&id), |slot, output| match read_vector(&mut vectors, ids[slot], query.len()) {
            Ok(row) => { output.extend(row); true }
            Err(err) => { read_error = Some(err); false }
        });
        if let Some(error) = read_error { return Err(error); }
        result.map_err(failure)?.neighbors
    };
    let exact: Vec<_> = if live.len() <= 128 { live.iter().copied().collect() } else { delta.to_vec() };
    for id in exact {
        let row = read_vector(&mut vectors, id, query.len())?;
        let distance = metric.index.exact_distance_at_radius(query, qr, &row, radius(&row)?).map_err(failure)?;
        neighbors.push((id, distance));
    }
    neighbors.sort_by(|a, b| a.1.total_cmp(&b.1).then(a.0.cmp(&b.0)));
    neighbors.truncate(limit);
    let mut select = sql.prepare("SELECT path,ordinal,text FROM cold_chunks WHERE id=?1").map_err(failure)?;
    neighbors.into_iter().map(|(id, distance)| {
        select.query_row([id as i64], |r| Ok(ColdChunkHit {
            id: id as i64, path: r.get(0)?, chunk_index: r.get(1)?, text: r.get(2)?, distance,
        })).map_err(failure)
    }).collect()
}

#[napi]
pub struct VexusColdKnowledge {
    inner: Arc<Mutex<ColdStore>>,
}

#[napi]
impl VexusColdKnowledge {
    #[napi(constructor)]
    pub fn new(database: String, dimension: u32, model: String) -> Result<Self> {
        Ok(Self { inner: Arc::new(Mutex::new(ColdStore::open(&database, dimension as usize, &model)?)) })
    }

    #[napi]
    pub fn file_checksum(&self, path: String) -> AsyncTask<ColdOperation<Option<String>>> {
        self.operation(move |store| {
            checked_path(&path)?;
            store.sql.query_row(
                "SELECT checksum FROM cold_files WHERE path=?1", [path], |r| r.get(0)
            ).optional().map_err(failure)
        })
    }

    #[napi]
    pub fn list_paths(&self) -> AsyncTask<ColdOperation<Vec<String>>> {
        self.operation(|store| {
            let mut stmt = store.sql.prepare("SELECT path FROM cold_files ORDER BY path").map_err(failure)?;
            let rows = stmt.query_map([], |r| r.get(0)).map_err(failure)?;
            rows.collect::<rusqlite::Result<_>>().map_err(failure)
        })
    }

    #[napi]
    pub fn replace_file(&self, path: String, checksum: String, chunks: Vec<ColdChunkInput>) -> AsyncTask<ColdOperation<bool>> {
        let rows: Vec<_> = chunks.into_iter()
            .map(|chunk| ChunkRow { text: chunk.text, vector: chunk.vector.to_vec() }).collect();
        self.operation(move |store| store.replace(&path, &checksum, &rows))
    }

    #[napi]
    pub fn remove_file(&self, path: String) -> AsyncTask<ColdOperation<bool>> {
        self.operation(move |store| store.remove(&path))
    }

    #[napi]
    pub fn search(&self, vector: Buffer, top_k: u32) -> AsyncTask<ColdOperation<Vec<ColdChunkHit>>> {
        let vector = vector.to_vec();
        self.operation(move |store| {
            let query = vector_from_bytes(&vector, store.dimension)?;
            store.search(&query, top_k as usize)
        })
    }
}

impl VexusColdKnowledge {
    fn operation<T: ToNapiValue + TypeName + Send + 'static>(
        &self, operation: impl FnOnce(&mut ColdStore) -> Result<T> + Send + 'static,
    ) -> AsyncTask<ColdOperation<T>> {
        AsyncTask::new(ColdOperation { inner: Arc::clone(&self.inner), run: Some(Box::new(operation)) })
    }
}

type StoreOperation<T> = Box<dyn FnOnce(&mut ColdStore) -> Result<T> + Send>;

pub struct ColdOperation<T> {
    inner: Arc<Mutex<ColdStore>>,
    run: Option<StoreOperation<T>>,
}

impl<T: ToNapiValue + TypeName + Send + 'static> Task for ColdOperation<T> {
    type Output = T;
    type JsValue = T;

    fn compute(&mut self) -> Result<T> {
        let mut store = self.inner.lock().map_err(failure)?;
        let run = self.run.take().ok_or_else(|| failure("Cold operation was already consumed"))?;
        run(&mut store)
    }

    fn resolve(&mut self, _: Env, output: T) -> Result<T> {
        Ok(output)
    }
}