use flate2::read::GzDecoder;
use napi::bindgen_prelude::*;
use rayon::prelude::*;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::io::Read;
use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::memo_sensing::SenseOutput;
use crate::storage::{TagVectorPool, ensure_tag_vectors_loaded};

#[path = "rivermemo_wormhole.rs"]
mod wormhole;
#[path = "rivermemo_chart_rotation.rs"]
mod chart_rotation;
#[path = "rivermemo_route_omega.rs"]
mod route_omega;

const RESULT_SCHEMA: &str = "rivermemo-topology-v3-native-result-v1";
const ALGORITHM_VERSION: &str = "rivermemo.topological-transport-omega-v6.1";

fn clamp01(value: f64) -> f64 {
    if value.is_finite() {
        value.clamp(0.0, 1.0)
    } else {
        0.0
    }
}

fn positive(value: f64) -> f64 {
    if value.is_finite() {
        value.max(0.0)
    } else {
        0.0
    }
}

pub(crate) fn cosine(left: &[f32], right: &[f32]) -> f64 {
    if left.len() != right.len() || left.is_empty() {
        return 0.0;
    }
    let mut dot = 0.0;
    let mut left_norm = 0.0;
    let mut right_norm = 0.0;
    for index in 0..left.len() {
        let a = left[index] as f64;
        let b = right[index] as f64;
        dot += a * b;
        left_norm += a * a;
        right_norm += b * b;
    }
    cosine_from_parts(dot, left_norm, right_norm)
}

fn cosine_from_parts(dot: f64, left_norm: f64, right_norm: f64) -> f64 {
    if left_norm > 1e-15 && right_norm > 1e-15 {
        dot / (left_norm.sqrt() * right_norm.sqrt())
    } else {
        0.0
    }
}

/// The three accumulators in `cosine` are independent, so computing each one
/// separately in the same index order yields the same bits.
fn squared_norm(vector: &[f32]) -> f64 {
    let mut total = 0.0;
    for value in vector {
        let value = *value as f64;
        total += value * value;
    }
    total
}

fn cosine_with_norms(left: &[f32], left_norm: f64, right: &[f32], right_norm: f64) -> f64 {
    if left.len() != right.len() || left.is_empty() {
        return 0.0;
    }
    let mut dot = 0.0;
    for index in 0..left.len() {
        dot += left[index] as f64 * right[index] as f64;
    }
    cosine_from_parts(dot, left_norm, right_norm)
}

/// Upper bound on the river/seed x candidate Tag table (32 MiB of f64).
const MAX_TAG_PAIR_COSINES: usize = 1 << 22;

/// Request-level cosine cache for the candidate readout. The same
/// (river or seed Tag, candidate Tag) pair recurs across candidates and chunks
/// of one file; every cached value is the raw `cosine` of the same two pool
/// vectors, so a lookup equals recomputation bit for bit. Misses recompute.
struct CosineCache {
    columns: HashMap<i64, usize>,
    column_norms: Vec<f64>,
    rows: HashMap<i64, usize>,
    row_norms: Vec<f64>,
    /// `cosine(river or seed Tag, candidate Tag)`, absent above the size bound.
    tag_pairs: Option<Vec<Vec<f64>>>,
    /// `cosine(query vector, candidate Tag)`; the query is not a Tag.
    query_tags: Vec<f64>,
}

impl CosineCache {
    fn build(
        curves: &[Curve],
        query: &[f32],
        row_ids: impl IntoIterator<Item = i64>,
        vectors: &TagVectorPool,
    ) -> Self {
        let mut columns = HashMap::new();
        let mut column_vectors: Vec<Arc<[f32]>> = Vec::new();
        for tag in curves.iter().flat_map(|curve| &curve.tags) {
            if let std::collections::hash_map::Entry::Vacant(entry) = columns.entry(tag.id) {
                entry.insert(column_vectors.len());
                column_vectors.push(tag.vector.clone());
            }
        }
        let mut rows = HashMap::new();
        let mut row_vectors: Vec<Arc<[f32]>> = Vec::new();
        for id in row_ids {
            let Some(vector) = vectors.get(&id) else { continue };
            if let std::collections::hash_map::Entry::Vacant(entry) = rows.entry(id) {
                entry.insert(row_vectors.len());
                row_vectors.push(vector.clone());
            }
        }
        let column_norms: Vec<f64> = column_vectors.par_iter().map(|v| squared_norm(v)).collect();
        let row_norms: Vec<f64> = row_vectors.iter().map(|v| squared_norm(v)).collect();
        let query_norm = squared_norm(query);
        let query_tags = column_vectors
            .par_iter()
            .zip(column_norms.par_iter())
            .map(|(column, norm)| cosine_with_norms(query, query_norm, column, *norm))
            .collect::<Vec<f64>>();
        let tag_pairs = (row_vectors.len().saturating_mul(column_vectors.len())
            <= MAX_TAG_PAIR_COSINES)
            .then(|| {
                row_vectors
                    .par_iter()
                    .zip(row_norms.par_iter())
                    .map(|(row, row_norm)| {
                        column_vectors
                            .iter()
                            .zip(&column_norms)
                            .map(|(column, norm)| cosine_with_norms(row, *row_norm, column, *norm))
                            .collect::<Vec<f64>>()
                    })
                    .collect::<Vec<Vec<f64>>>()
            });
        Self { columns, column_norms, rows, row_norms, tag_pairs, query_tags }
    }

    /// Same value as `cosine(left_vector, &tag.vector)`, where `left_vector`
    /// is the pool vector of `left_id`.
    fn tag_pair(&self, left_id: i64, left_vector: &[f32], tag: &TagData) -> f64 {
        match (self.rows.get(&left_id), self.columns.get(&tag.id)) {
            (Some(&row), Some(&column)) => match &self.tag_pairs {
                Some(table) => table[row][column],
                None => cosine_with_norms(
                    left_vector, self.row_norms[row], &tag.vector, self.column_norms[column],
                ),
            },
            _ => cosine(left_vector, &tag.vector),
        }
    }

    /// Same value as `cosine(query, &tag.vector)` for the request query vector.
    fn query_tag(&self, query: &[f32], tag: &TagData) -> f64 {
        match self.columns.get(&tag.id) {
            Some(&column) => self.query_tags[column],
            None => cosine(query, &tag.vector),
        }
    }
}

fn decode_vector(bytes: &[u8], dimension: usize) -> Option<Vec<f32>> {
    if bytes.len() != dimension * 4 {
        return None;
    }
    Some(
        bytes
            .chunks_exact(4)
            .map(|chunk| f32::from_ne_bytes(chunk.try_into().unwrap()))
            .collect(),
    )
}

fn default_top_k() -> usize {
    10
}

fn default_dimension() -> usize {
    3072
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeInput {
    #[serde(default)]
    observation_handle: Option<String>,
    #[serde(default = "default_dimension")]
    dimension: usize,
    #[serde(default = "default_top_k")]
    top_k: usize,
    #[serde(default)]
    include_trace: bool,
    #[serde(default)]
    link_lab: bool,
    query: QueryInput,
    #[serde(default)]
    denoised_vector: Vec<f32>,
    #[serde(default)]
    local_vector: Vec<f32>,
    #[serde(default)]
    transfer_vector: Vec<f32>,
    #[serde(default)]
    candidates: Vec<CandidateInput>,
    query_state: QueryStateInput,
    #[serde(default)]
    calibration: QueryCalibration,
    #[serde(default)]
    allowed_file_ids: Option<Vec<i64>>,
    #[serde(default)]
    config: NativeConfig,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueryInput {
    #[serde(default, rename = "text")]
    _text: String,
    #[serde(default)]
    vector: Vec<f32>,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct CandidateInput {
    id: i64,
    #[serde(default)]
    score: f64,
    #[serde(default)]
    hybrid_score: f64,
    #[serde(default)]
    vector_score: f64,
    #[serde(default)]
    bm25_score: f64,
    #[serde(default)]
    time_score: f64,
    #[serde(default)]
    anchor_score: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueryStateInput {
    #[serde(default)]
    query_id: Option<String>,
    #[serde(default)]
    source_field: Vec<(i64, f64)>,
    #[serde(default)]
    local_field: Vec<(i64, f64)>,
    #[serde(default)]
    transfer_field: Vec<(i64, f64)>,
    #[serde(default)]
    local_domain_ids: Vec<i64>,
    #[serde(default)]
    transfer_domain_ids: Vec<i64>,
    #[serde(default)]
    river_nodes: Vec<RiverNode>,
    #[serde(default)]
    river_edges: Vec<RiverEdge>,
    #[serde(default)]
    field_provenance: Vec<SourceProvenance>,
    #[serde(default = "default_true")]
    complete_observation: bool,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RiverNode {
    id: i64,
    #[serde(default)]
    energy: f64,
    #[serde(default)]
    normalized_energy: f64,
    #[serde(default)]
    hop: i64,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RiverEdge {
    source_id: i64,
    target_id: i64,
    #[serde(default)]
    flow: f64,
    #[serde(default)]
    normalized_flow: f64,
    #[serde(default)]
    wormhole: bool,
    #[serde(default)]
    immediate_return: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceProvenance {
    id: i64,
    #[serde(default)]
    hop: i64,
    #[serde(default)]
    source_type: String,
}

#[derive(Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct NativeConfig {
    query_k: usize,
    denoised_k: usize,
    local_field_k: usize,
    transfer_field_k: usize,
    bm25_k: usize,
    anchor_k: usize,
    max_union_candidates: usize,
    local_weight: f64,
    transfer_weight: f64,
    direction_floor: f64,
    closure_floor: f64,
    semantic_node_threshold: f64,
    relative_distance_temperature: f64,
    reverse_direction_credit: f64,
    minimum_river_edge_flow: f64,
    maximum_river_edges: usize,
    node_only_reliability_cap: f64,
    kappa_edge: f64,
    kappa_ratio: f64,
    omega_epsilon: f64,
    collapsed_threshold: f64,
    sparse_threshold: f64,
    semantic_anchor_threshold: f64,
    semantic_anchor_discount: f64,
    specificity_floor: f64,
    rarity_floor: f64,
    reliability_seed_saturation: f64,
    fallback_reliability_cap: f64,
    pure_query_weight: f64,
    pure_local_weight: f64,
    pure_transfer_weight: f64,
    topology_bonus_cap: f64,
    topology_path_saturation: f64,
    conditional_bandwidth: f64,
    conditional_closure_bandwidth: f64,
    conditional_direct_bandwidth: f64,
    minimum_peers: usize,
    minimum_effective_peers: f64,
    innovation_confidence_z: f64,
    innovation_scale: f64,
    omega_gamma: f64,
    struct_role_min_omega: f64,
    anchor_bonus_cap: f64,
    anchor_activation_z: f64,
    anchor_activation_floor: f64,
    anchor_saturation: f64,
    anchor_frontier_contrast: f64,
    anchor_frontier_abs_floor: f64,
    differentia_mixing_cap: f64,
    field_resonance_cap: f64,
}

impl Default for NativeConfig {
    fn default() -> Self {
        Self {
            query_k: 100,
            denoised_k: 100,
            local_field_k: 100,
            transfer_field_k: 100,
            bm25_k: 50,
            anchor_k: 50,
            max_union_candidates: 300,
            local_weight: 0.6,
            transfer_weight: 0.4,
            direction_floor: 0.05,
            closure_floor: 0.0,
            semantic_node_threshold: 0.48,
            relative_distance_temperature: 0.35,
            reverse_direction_credit: 0.25,
            minimum_river_edge_flow: 0.015,
            maximum_river_edges: 96,
            node_only_reliability_cap: 0.2,
            kappa_edge: 0.5,
            kappa_ratio: 0.3,
            omega_epsilon: 0.02,
            collapsed_threshold: 0.12,
            sparse_threshold: 0.45,
            semantic_anchor_threshold: 0.88,
            semantic_anchor_discount: 0.7,
            specificity_floor: 0.35,
            rarity_floor: 0.15,
            reliability_seed_saturation: 2.0,
            fallback_reliability_cap: 0.5,
            pure_query_weight: 0.7,
            pure_local_weight: 0.2,
            pure_transfer_weight: 0.1,
            topology_bonus_cap: 0.08,
            topology_path_saturation: 0.15,
            conditional_bandwidth: 0.04,
            conditional_closure_bandwidth: 0.1,
            conditional_direct_bandwidth: 0.12,
            minimum_peers: 3,
            minimum_effective_peers: 2.5,
            innovation_confidence_z: 1.0,
            innovation_scale: 0.5,
            omega_gamma: 1.0,
            struct_role_min_omega: 0.12,
            anchor_bonus_cap: 0.1,
            anchor_activation_z: 2.0,
            anchor_activation_floor: 0.05,
            anchor_saturation: 0.2,
            anchor_frontier_contrast: 2.0,
            anchor_frontier_abs_floor: 0.1,
            differentia_mixing_cap: 0.5,
            field_resonance_cap: 0.03,
        }
    }
}
#[derive(Default)]
pub(crate) struct NativeArtifact {
    pub(crate) node_ids: Vec<i64>,
    pub(crate) node_index: HashMap<i64, usize>,
    pub(crate) row_offsets: Vec<usize>,
    pub(crate) targets: Vec<usize>,
    pub(crate) weights: Vec<f64>,
    pub(crate) inbound: HashMap<i64, f64>,
    pub(crate) max_inbound: f64,
    pub(crate) anchor_gain: HashMap<i64, f64>,
    pub(crate) wormhole_edges: HashSet<(i64, i64)>,
    pub(crate) provenance: HashMap<(i64, i64), Vec<(i64, f64)>>,
    pub(crate) node_anchor_gain: Vec<f64>,
    pub(crate) edge_is_wormhole: Vec<bool>,
}

impl NativeArtifact {
    /// Derive immutable hot-path arrays after CSR validation, for both freshly
    /// built and restored assets. Temporary workspace is bounded to one row.
    pub(crate) fn prepared(mut self) -> Self {
        self.node_anchor_gain = self.node_ids.iter()
            .map(|id| self.anchor_gain.get(id).copied().unwrap_or(1.0)).collect();
        self.edge_is_wormhole = vec![false; self.targets.len()];
        for source in 0..self.node_ids.len() {
            let start = self.row_offsets[source];
            let end = self.row_offsets[source + 1];
            let mut row: Vec<(usize, f64)> = (start..end)
                .map(|cursor| (self.targets[cursor], self.weights[cursor])).collect();
            row.sort_by(|left, right| positive(right.1).total_cmp(&positive(left.1))
                .then_with(|| self.node_ids[left.0].cmp(&self.node_ids[right.0])));
            for (cursor, (target, weight)) in (start..end).zip(row) {
                self.targets[cursor] = target;
                self.weights[cursor] = weight;
                self.edge_is_wormhole[cursor] = self.wormhole_edges
                    .contains(&(self.node_ids[source], self.node_ids[target]));
            }
        }
        self
    }

    pub(crate) fn edge_weight(&self, source_id: i64, target_id: i64) -> f64 {
        let Some(&source) = self.node_index.get(&source_id) else {
            return 0.0;
        };
        let Some(&target) = self.node_index.get(&target_id) else {
            return 0.0;
        };
        let start = self.row_offsets[source];
        let end = self.row_offsets[source + 1];
        for cursor in start..end {
            if self.targets[cursor] == target {
                return positive(self.weights[cursor]);
            }
        }
        0.0
    }

    pub(crate) fn independent_fraction(&self, source: i64, target: i64, file_id: i64) -> f64 {
        let Some(contributions) = self.provenance.get(&(source, target)) else {
            return 1.0;
        };
        let total: f64 = contributions.iter().map(|item| item.1).sum();
        if total <= 0.0 {
            return 1.0;
        }
        let own: f64 = contributions
            .iter()
            .filter(|item| item.0 == file_id)
            .map(|item| item.1)
            .sum();
        clamp01(1.0 - own / total).max(0.15)
    }
}

/// 统一管线留在原生侧、供候选阶段两个读出头复用的请求级观测。
///
/// 请求上下文而非跨请求结果缓存：持有河网、双场和已读取的 Tag 向量池。
/// 最后一个内部消费者完成后由拥有者释放句柄；不复制常驻全库图。
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct QueryCalibration {
    pub(crate) exact_focus_id: Option<i64>,
    pub(crate) differentia_vector: Vec<f32>,
    pub(crate) superseded_ids: Vec<i64>,
    pub(crate) differentia_confidence: f64,
    pub(crate) explained_ratio: Option<f64>,
}

pub(crate) struct MemoQueryObservation {
    pub(crate) release: Arc<crate::riverfix::release::Snapshot>,
    pub(crate) calibration: QueryCalibration,
    pub(crate) artifact: Arc<NativeArtifact>,
    pub(crate) artifact_sig: String,

    pub(crate) observation: Arc<SenseOutput>,
    pub(crate) original_query_vector: Arc<Vec<f32>>,
    pub(crate) enhanced_query_vector: Arc<Vec<f32>>,
    pub(crate) local_vector: Arc<Vec<f32>>,
    pub(crate) transfer_vector: Arc<Vec<f32>>,
    pub(crate) local_field: Arc<Vec<(i64, f64)>>,
    pub(crate) transfer_field: Arc<Vec<(i64, f64)>>,
    pub(crate) local_domain_ids: Arc<Vec<i64>>,
    pub(crate) transfer_domain_ids: Arc<Vec<i64>>,
    pub(crate) tag_vectors: Arc<TagVectorPool>,
    // Readout heads serialize only their SQL loading phase and retain additions
    // in the same request. Computing scores remains parallel and lock-free.
    readout_vectors: Mutex<TagVectorPool>,
    pub(crate) database_generation: u64,
}

impl MemoQueryObservation {
    pub(crate) fn probe_copy(&self,release:Arc<crate::riverfix::release::Snapshot>)->Arc<Self>{
        Arc::new(Self{release,calibration:self.calibration.clone(),artifact:self.artifact.clone(),artifact_sig:self.artifact_sig.clone(),
            observation:self.observation.clone(),original_query_vector:self.original_query_vector.clone(),enhanced_query_vector:self.enhanced_query_vector.clone(),
            local_vector:self.local_vector.clone(),transfer_vector:self.transfer_vector.clone(),local_field:self.local_field.clone(),transfer_field:self.transfer_field.clone(),
            local_domain_ids:self.local_domain_ids.clone(),transfer_domain_ids:self.transfer_domain_ids.clone(),tag_vectors:self.tag_vectors.clone(),
            readout_vectors:Default::default(),database_generation:self.database_generation})
    }
    /// Owned payload capacity only; excludes allocator headers and Arc headers.
    fn payload_bytes(&self) -> usize {
        use std::mem::size_of;
        let observation = &self.observation;
        self.artifact_sig.capacity()
            + size_of::<Self>()
            + self.calibration.differentia_vector.capacity() * size_of::<f32>()
            + self.calibration.superseded_ids.capacity() * size_of::<i64>()
            + size_of::<SenseOutput>()
            + observation.schema.capacity()
            + observation.algorithm_version.capacity()
            + observation.artifact_sig.capacity()
            + observation.query_id.as_ref().map_or(0, String::capacity)
            + observation.source_field.capacity() * size_of::<(i64, f64)>()
            + observation.nodes.capacity() * size_of::<crate::memo_sensing::ObservationNode>()
            + observation.nodes.iter().map(|node| node.source_type.capacity()
                + node.origin_type.as_ref().map_or(0, String::capacity)).sum::<usize>()
            + observation.edges.capacity() * size_of::<crate::memo_sensing::ObservationEdge>()
            + observation.transitions.capacity() * size_of::<crate::memo_sensing::ObservationTransition>()
            + observation.propagation_rounds.as_ref().map_or(0, |rounds| {
                rounds.capacity() * size_of::<crate::memo_sensing::PropagationRound>()
            })
            + observation.diagnostics.backend.capacity()
            + observation.diagnostics.hop_in_flight_mass.capacity() * size_of::<f64>()
            + [&self.original_query_vector, &self.enhanced_query_vector,
                &self.local_vector, &self.transfer_vector].iter()
                .map(|vector| vector.capacity() * size_of::<f32>()).sum::<usize>()
            + (self.local_field.capacity() + self.transfer_field.capacity())
                * size_of::<(i64, f64)>()
            + self.readout_vectors.lock().map(|pool|
                pool.values().map(|v|v.len()*size_of::<f32>()).sum::<usize>()
                +pool.capacity()*size_of::<(i64,Arc<[f32]>)>()).unwrap_or(0)
            + self.tag_vectors.values().map(|v| v.len() * size_of::<f32>()).sum::<usize>()
            + self.tag_vectors.capacity() * size_of::<(i64, Arc<[f32]>)>()
            + (self.local_domain_ids.capacity() + self.transfer_domain_ids.capacity())
                * size_of::<i64>()
    }
}

struct MemoQueryCacheEntry {
    value: Arc<MemoQueryObservation>,
    inserted_at: Instant,
}

/// VexusIndex 实例拥有的统一 Memo 原生运行时。
///
/// 活动资产使用 Arc 快照：查询开始时克隆一次 Arc，后续发布不会改变本次查询；
/// 旧代资产在最后一个查询释放后自动回收。请求观测持有自己的背景快照，
/// 让 RiverMemo Topology V3 直接复用统一管线产物，避免河网经 JS JSON 往返。
pub(crate) struct MemoRuntime {
    pub(crate) releases: crate::riverfix::release::Cache,
    active_artifact: RwLock<Option<(String, u64, Arc<NativeArtifact>)>>,
    pub(crate) warped_fields: RwLock<HashMap<crate::warped_tag_field::Preset, Arc<crate::warped_tag_field::WarpedTagField>>>,
    warped_epoch: AtomicU64,
    pub(crate) warped_cold_load: Mutex<()>,
    routing_publication: Mutex<()>,
    generation: AtomicU64,
    query_sequence: AtomicU64,
    query_cache: Mutex<HashMap<String, MemoQueryCacheEntry>>,
    query_cache_order: Mutex<VecDeque<String>>,
    query_cache_capacity: usize,
    query_cache_ttl: Duration,
    /// 冷加载排队：同时冷加载的查询只解码一次，其余等它发布后直接复用。
    cold_load: Mutex<()>,
}

impl MemoRuntime {
    pub(crate) fn new() -> Self {
        Self {
            active_artifact: RwLock::new(None),
            releases: Default::default(),
            warped_fields: RwLock::new(HashMap::new()),
            warped_epoch: AtomicU64::new(0),
            warped_cold_load: Mutex::new(()),
            routing_publication: Mutex::new(()),
            generation: AtomicU64::new(0),
            query_sequence: AtomicU64::new(0),
            query_cache: Mutex::new(HashMap::new()),
            query_cache_order: Mutex::new(VecDeque::new()),
            query_cache_capacity: 256,
            query_cache_ttl: Duration::from_secs(5 * 60),
            cold_load: Mutex::new(()),
        }
    }

    fn get(&self, artifact_sig: &str) -> std::result::Result<Option<Arc<NativeArtifact>>, String> {
        let guard = self
            .active_artifact
            .read()
            .map_err(|error| format!("memo runtime read lock failed: {}", error))?;
        Ok(guard
            .as_ref()
            .filter(|(signature, _, _)| signature == artifact_sig)
            .map(|(_, _, artifact)| artifact.clone()))
    }

    pub(crate) fn publish(
        &self,
        artifact_sig: &str,
        artifact: Arc<NativeArtifact>,
    ) -> std::result::Result<u64, String> {
        let _publication=self.routing_publication.lock().map_err(|e|e.to_string())?;
        let mut guard = self
            .active_artifact
            .write()
            .map_err(|error| format!("memo runtime publish lock failed: {}", error))?;

        // 多个并发冷查询可能同时在写锁外解码同一个持久化 Artifact。
        // 第一个任务发布后，后续同签名任务必须视为幂等命中：不能递增
        // generation，也不能清空刚由其他查询写入的 observationHandle。
        //
        // Artifact 签名是内容寻址身份；同签名代表同一不可变图资产，因此保留
        // 已发布 Arc 与代际既安全，也避免重复解码任务破坏请求级观测缓存。
        if let Some((active_sig, active_generation, _)) = guard.as_ref() {
            if active_sig == artifact_sig {
                return Ok(*active_generation);
            }
        }

        self.warped_epoch.fetch_add(1,AtomicOrdering::AcqRel);
        self.warped_fields.write().map_err(|e|e.to_string())?.clear();
        let generation = self.generation.fetch_add(1, AtomicOrdering::AcqRel) + 1;
        *guard = Some((artifact_sig.to_string(), generation, artifact));
        drop(guard);

        // Existing observations own their immutable background snapshot.
        // Publishing a newer background must not invalidate accepted requests.
        Ok(generation)
    }

    fn clear_query_cache(&self) -> std::result::Result<(), String> {
        self.query_cache
            .lock()
            .map_err(|error| format!("memo query cache lock failed: {}", error))?
            .clear();
        self.query_cache_order
            .lock()
            .map_err(|error| format!("memo query cache order lock failed: {}", error))?
            .clear();
        Ok(())
    }

    pub(crate) fn store_query_observation(
        &self,
        artifact_sig: &str,
        observation: SenseOutput,
        original_query_vector: Vec<f32>,
        enhanced_query_vector: Vec<f32>,
        local_vector: Vec<f32>,
        transfer_vector: Vec<f32>,
        local_field: Vec<(i64, f64)>,
        transfer_field: Vec<(i64, f64)>,
        local_domain_ids: Vec<i64>,
        transfer_domain_ids: Vec<i64>,
        tag_vectors: Arc<TagVectorPool>,
        database_generation: u64,
        calibration: QueryCalibration,
        artifact: Arc<NativeArtifact>,
        release: Arc<crate::riverfix::release::Snapshot>,
    ) -> std::result::Result<String, String> {
        // This is a request identity, not a dependency on the currently active slot.
        let artifact_generation = self.generation.load(AtomicOrdering::Acquire);
        let sequence = self.query_sequence.fetch_add(1, AtomicOrdering::AcqRel) + 1;
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0);
        let handle = format!(
            "memoq-{:016x}-{:016x}-{:016x}",
            artifact_generation,
            sequence,
            (timestamp as u64) ^ sequence.rotate_left(17)
        );
        let value = Arc::new(MemoQueryObservation {
            release,
            calibration,
            artifact,
            artifact_sig: artifact_sig.to_string(),
            observation: Arc::new(observation),
            original_query_vector: Arc::new(original_query_vector),
            enhanced_query_vector: Arc::new(enhanced_query_vector),
            local_vector: Arc::new(local_vector),
            transfer_vector: Arc::new(transfer_vector),
            local_field: Arc::new(local_field),
            transfer_field: Arc::new(transfer_field),
            local_domain_ids: Arc::new(local_domain_ids),
            transfer_domain_ids: Arc::new(transfer_domain_ids),
            tag_vectors,
            readout_vectors: Mutex::new(TagVectorPool::new()),
            database_generation,
        });

        let now = Instant::now();
        let mut cache = self
            .query_cache
            .lock()
            .map_err(|error| format!("memo query cache lock failed: {}", error))?;
        let mut order = self
            .query_cache_order
            .lock()
            .map_err(|error| format!("memo query cache order lock failed: {}", error))?;
        // Never evict an accepted request to admit another request.
        if cache.len() >= self.query_cache_capacity {
            return Err(format!(
                "MEMO_OBSERVATION_CAPACITY: active={} max={}",
                cache.len(), self.query_cache_capacity
            ));
        }
        cache.insert(
            handle.clone(),
            MemoQueryCacheEntry {
                value,
                inserted_at: now,
            },
        );
        order.push_back(handle.clone());
        Ok(handle)
    }

    pub(crate) fn get_query_observation(
        &self,
        handle: &str,
        artifact_sig: &str,
    ) -> std::result::Result<Arc<MemoQueryObservation>, String> {
        let cache = self.query_cache.lock()
            .map_err(|error| format!("memo query cache lock failed: {}", error))?;
        let entry = cache.get(handle)
            .ok_or_else(|| format!("memo query observation handle {} is unavailable", handle))?;
        if entry.value.artifact_sig != artifact_sig {
            return Err("memo query observation artifact signature mismatch".to_string());
        }
        Ok(entry.value.clone())
    }

    pub(crate) fn release_query_observation(&self, handle: &str)
        -> std::result::Result<bool, String> {
        // Remove both ownership and FIFO bookkeeping under the insertion lock order.
        // Consumers that already cloned the Arc remain valid until they complete.
        let mut cache = self.query_cache.lock()
            .map_err(|error| format!("memo query cache lock failed: {}", error))?;
        let mut order = self.query_cache_order.lock()
            .map_err(|error| format!("memo query cache order lock failed: {}", error))?;
        let removed = cache.remove(handle).is_some();
        order.retain(|entry| entry != handle);
        Ok(removed)
    }

    pub(crate) fn warped_build_ticket(&self) -> u64 {
        self.warped_epoch.load(AtomicOrdering::Acquire)
    }

    #[cfg(test)]
    pub(crate) fn invalidate_warped_fields(&self) -> std::result::Result<(),String> {
        let _publication=self.routing_publication.lock().map_err(|e|e.to_string())?;
        self.warped_epoch.fetch_add(1,AtomicOrdering::AcqRel);
        self.warped_fields.write().map_err(|e|e.to_string())?.clear();
        Ok(())
    }

    pub(crate) fn publish_warped_field(&self, ticket:u64, signature:&str,
        field:Arc<crate::warped_tag_field::WarpedTagField>) -> std::result::Result<(),String> {
        let _publication=self.routing_publication.lock().map_err(|e|e.to_string())?;
        if ticket!=self.warped_build_ticket() || self.get(signature)?.is_none() {
            return Err("warped construction invalidated before publication".into());
        }
        self.warped_fields.write().map_err(|e|e.to_string())?.insert(field.preset,field);
        Ok(())
    }

    pub(crate) fn clear(&self) -> std::result::Result<(), String> {
        let _publication=self.routing_publication.lock().map_err(|e|e.to_string())?;
        self.warped_epoch.fetch_add(1,AtomicOrdering::AcqRel);
        let mut guard = self
            .active_artifact
            .write()
            .map_err(|error| format!("memo runtime clear lock failed: {}", error))?;
        *guard = None;
        drop(guard);
        self.warped_fields.write().map_err(|e| e.to_string())?.clear();
        self.clear_query_cache()
    }

    pub(crate) fn observation_memory_stats(&self) -> std::result::Result<String, String> {
        let cache = self.query_cache.lock()
            .map_err(|error| format!("memo query cache lock failed: {}", error))?;
        let now = Instant::now();
        let mut bytes = 0usize;
        let mut expired = 0usize;
        let mut nodes = 0usize;
        let mut edges = 0usize;
        let mut field_entries = 0usize;
        let mut tag_vector_nodes = 0usize;
        let mut tag_vector_bytes = 0usize;
        let mut largest = 0usize;
        let mut oldest_ms = 0u128;
        for entry in cache.values() {
            let size = entry.value.payload_bytes();
            bytes += size;
            largest = largest.max(size);
            let age = now.duration_since(entry.inserted_at);
            oldest_ms = oldest_ms.max(age.as_millis());
            expired += usize::from(age > self.query_cache_ttl);
            nodes += entry.value.observation.nodes.len();
            edges += entry.value.observation.edges.len();
            field_entries += entry.value.local_field.len() + entry.value.transfer_field.len();
            tag_vector_nodes += entry.value.tag_vectors.len();
            tag_vector_bytes += entry.value.tag_vectors.values()
                .map(|vector| vector.len() * std::mem::size_of::<f32>()).sum::<usize>();
        }
        serde_json::to_string(&serde_json::json!({
            "entries": cache.len(), "expiredEntries": expired,
            "capacity": self.query_cache_capacity, "ttlMs": self.query_cache_ttl.as_millis(),
            "payloadCapacityBytes": bytes, "largestPayloadBytes": largest,
            "nodes": nodes, "edges": edges, "fieldEntries": field_entries,
            "tagVectorNodes": tag_vector_nodes, "tagVectorBytes": tag_vector_bytes,
            "ownership": "request-context-release-after-last-consumer",
            "oldestAgeMs": oldest_ms,
            "expirationPolicy": "explicit-release; ttlMs is an age-warning threshold only",
            "capacityPolicy": "reject-new-never-evict-active",
            "note": "Retained observation payload capacities; excludes shared background, allocator/container overhead and active task clones. Read-only; old entries are not automatically expired."
        })).map_err(|error| error.to_string())
    }

    pub(crate) fn diagnostics(
        &self,
    ) -> std::result::Result<(Option<String>, u64, usize, usize), String> {
        let guard = self
            .active_artifact
            .read()
            .map_err(|error| format!("memo runtime diagnostics lock failed: {}", error))?;
        Ok(match guard.as_ref() {
            Some((signature, generation, artifact)) => (
                Some(signature.clone()),
                *generation,
                artifact.node_ids.len(),
                artifact.targets.len(),
            ),
            None => (None, self.generation.load(AtomicOrdering::Acquire), 0, 0),
        })
    }
}

fn decode_provenance_row(row: &Value) -> Option<(i64, f64)> {
    let values = row.as_array()?;
    let mass_index = if values.len() == 2 { 1 } else if values.len() >= 4 { 3 } else { return None };
    let file_id = values[0].as_i64()?;
    let mass = values[mass_index].as_f64()?;
    if file_id <= 0 || !mass.is_finite() || mass < 0.0 { return None; }
    Some((file_id, mass))
}

fn decode_artifact(
    connection: &Connection,
    artifact_sig: &str,
) -> std::result::Result<Arc<NativeArtifact>, String> {
    const MAX_DECOMPRESSED_ARTIFACT_BYTES: u64 = 512 * 1024 * 1024;

    let (codec, expected_checksum, compressed): (String, String, Vec<u8>) = connection
        .query_row(
            "SELECT payload_codec, payload_checksum, payload FROM rivermemo_artifacts \
             WHERE artifact_sig = ?1 AND status = 'ready' LIMIT 1",
            rusqlite::params![artifact_sig],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .map_err(|error| format!("RiverMemo artifact {} unavailable: {}", artifact_sig, error))?;
    if codec != "gzip-json-v1" {
        return Err(format!("unsupported RiverMemo artifact codec: {}", codec));
    }

    let decoder = GzDecoder::new(compressed.as_slice());
    let mut limited = decoder.take(MAX_DECOMPRESSED_ARTIFACT_BYTES + 1);
    let mut raw = Vec::new();
    limited
        .read_to_end(&mut raw)
        .map_err(|error| format!("decompress RiverMemo artifact failed: {}", error))?;
    if raw.len() as u64 > MAX_DECOMPRESSED_ARTIFACT_BYTES {
        return Err(format!(
            "RiverMemo artifact {} exceeds decompressed size limit of {} bytes",
            artifact_sig, MAX_DECOMPRESSED_ARTIFACT_BYTES
        ));
    }
    let actual_checksum = format!("{:x}", Sha256::digest(&raw));
    if expected_checksum.is_empty() || actual_checksum != expected_checksum {
        return Err(format!(
            "RiverMemo artifact {} checksum mismatch",
            artifact_sig
        ));
    }

    let mut payload: Value = serde_json::from_slice(&raw)
        .map_err(|error| format!("decode RiverMemo artifact JSON failed: {}", error))?;
    drop(raw);

    // 大数组从解析树里取出（take）而不是复制，转换后各自释放。
    let transport = payload
        .get_mut("sharedTransport")
        .ok_or_else(|| "RiverMemo artifact has no sharedTransport".to_string())?;
    let node_ids: Vec<i64> = serde_json::from_value(
        transport
            .get_mut("nodeIds")
            .map(Value::take)
            .unwrap_or(Value::Array(Vec::new())),
    )
    .map_err(|error| format!("decode transport nodeIds failed: {}", error))?;
    let row_offsets_u64: Vec<u64> = serde_json::from_value(
        transport
            .get_mut("rowOffsets")
            .map(Value::take)
            .unwrap_or(Value::Array(Vec::new())),
    )
    .map_err(|error| format!("decode transport rowOffsets failed: {}", error))?;
    let targets_u64: Vec<u64> = serde_json::from_value(
        transport
            .get_mut("targetIndices")
            .map(Value::take)
            .unwrap_or(Value::Array(Vec::new())),
    )
    .map_err(|error| format!("decode transport targets failed: {}", error))?;
    let weights: Vec<f64> = serde_json::from_value(
        transport
            .get_mut("weights")
            .map(Value::take)
            .unwrap_or(Value::Array(Vec::new())),
    )
    .map_err(|error| format!("decode transport weights failed: {}", error))?;

    let mut unique_node_ids = HashSet::with_capacity(node_ids.len());
    if node_ids
        .iter()
        .any(|id| *id <= 0 || !unique_node_ids.insert(*id))
    {
        return Err(format!(
            "RiverMemo artifact {} contains invalid or duplicate node IDs",
            artifact_sig
        ));
    }
    if row_offsets_u64.len() != node_ids.len() + 1 {
        return Err(format!(
            "RiverMemo artifact {} CSR rowOffsets length mismatch",
            artifact_sig
        ));
    }
    if row_offsets_u64.first().copied() != Some(0)
        || row_offsets_u64.windows(2).any(|pair| pair[0] > pair[1])
    {
        return Err(format!(
            "RiverMemo artifact {} CSR rowOffsets are not monotonic from zero",
            artifact_sig
        ));
    }
    if targets_u64.len() != weights.len()
        || row_offsets_u64.last().copied() != Some(targets_u64.len() as u64)
    {
        return Err(format!(
            "RiverMemo artifact {} CSR edge array length mismatch",
            artifact_sig
        ));
    }
    if targets_u64
        .iter()
        .any(|target| *target >= node_ids.len() as u64)
    {
        return Err(format!(
            "RiverMemo artifact {} CSR target index out of bounds",
            artifact_sig
        ));
    }
    if weights
        .iter()
        .any(|weight| !weight.is_finite() || *weight < 0.0)
    {
        return Err(format!(
            "RiverMemo artifact {} contains invalid edge weights",
            artifact_sig
        ));
    }

    let node_index = node_ids
        .iter()
        .enumerate()
        .map(|(index, id)| (*id, index))
        .collect();
    let row_offsets = row_offsets_u64
        .into_iter()
        .map(|value| value as usize)
        .collect();
    let targets = targets_u64
        .into_iter()
        .map(|value| value as usize)
        .collect();

    let mut inbound = HashMap::new();
    if let Some(entries) = payload.get("inboundMassView").and_then(Value::as_array) {
        for entry in entries {
            if let Some(parts) = entry.as_array() {
                if parts.len() >= 2 {
                    if let (Some(id), Some(value)) = (parts[0].as_i64(), parts[1].as_f64()) {
                        inbound.insert(id, positive(value));
                    }
                }
            }
        }
    }
    let max_inbound = payload
        .get("artifact")
        .and_then(|value| value.get("maxInbound"))
        .and_then(Value::as_f64)
        .unwrap_or(0.0);

    let mut anchor_gain = HashMap::new();
    if let Some(entries) = payload.get("anchorGainView").and_then(Value::as_array) {
        for entry in entries {
            let Some(parts) = entry.as_array() else {
                continue;
            };
            if parts.len() < 2 {
                continue;
            }
            if let (Some(id), Some(value)) = (parts[0].as_i64(), parts[1].as_f64()) {
                anchor_gain.insert(id, positive(value));
            }
        }
    }

    let mut wormhole_edges = HashSet::new();
    if let Some(entries) = payload.get("wormholeView").and_then(Value::as_array) {
        for entry in entries {
            let Some(key) = entry.as_str() else {
                continue;
            };
            let ids: Vec<i64> = key
                .split(':')
                .filter_map(|value| value.parse::<i64>().ok())
                .collect();
            if ids.len() == 2 {
                wormhole_edges.insert((ids[0], ids[1]));
            }
        }
    }

    let mut provenance = HashMap::new();
    if let Some(Value::Array(edges)) = payload
        .get_mut("provenanceView")
        .and_then(|value| value.get_mut("edges"))
        .map(Value::take)
    {
        for edge in edges {
            let Some(parts) = edge.as_array() else {
                continue;
            };
            if parts.len() < 2 {
                continue;
            }
            let Some(key) = parts[0].as_str() else {
                continue;
            };
            let ids: Vec<i64> = key
                .split(':')
                .filter_map(|value| value.parse::<i64>().ok())
                .collect();
            if ids.len() != 2 {
                continue;
            }
            let mut contributions = Vec::new();
            if let Some(rows) = parts[1].as_array() {
                for row in rows {
                    if let Some(contribution) = decode_provenance_row(row) {
                        contributions.push(contribution);
                    }
                }
            }
            provenance.insert((ids[0], ids[1]), contributions);
        }
    }

    Ok(Arc::new(NativeArtifact {
        node_ids,
        node_index,
        row_offsets,
        targets,
        weights,
        inbound,
        max_inbound,
        anchor_gain,
        wormhole_edges,
        provenance,
        ..NativeArtifact::default()
    }.prepared()))
}

pub(crate) fn validate_artifact_with_connection(
    connection: &Connection,
    artifact_sig: &str,
) -> std::result::Result<(), String> {
    let dependency_keys = serde_json::to_string(crate::storage::MEMO_ARTIFACT_DEPENDENCIES)
        .map_err(|e| e.to_string())?;
    let dependency_count = crate::storage::MEMO_ARTIFACT_DEPENDENCIES.len() as i64;
    let validate = |index_hint: &str| -> rusqlite::Result<bool> { connection.prepare_cached(
        &format!("SELECT EXISTS(
           SELECT 1 FROM rivermemo_artifacts a{index_hint}
           WHERE a.artifact_sig=?1 AND a.status='ready'
             AND a.algorithm_version='memo.native-artifact-v2-binary'
             AND a.schema_version='rivermemo-persisted-artifact-v2'
             AND (SELECT COUNT(*) FROM kbm_artifact_dependencies d
                  WHERE d.artifact_sig=a.artifact_sig
                    AND d.dependency_key IN (SELECT value FROM json_each(?2)))=?3
             AND (SELECT COUNT(*) FROM kbm_artifact_dependencies d WHERE d.artifact_sig=a.artifact_sig)=?3
             AND NOT EXISTS(
               SELECT 1 FROM kbm_artifact_dependencies d
               LEFT JOIN kbm_runtime_meta m ON m.key=d.dependency_key
               WHERE d.artifact_sig=a.artifact_sig
                 AND (m.value IS NULL
                      OR CAST(m.value AS INTEGER) < CAST(d.dependency_version AS INTEGER))
             )
         )"))?.query_row(rusqlite::params![artifact_sig, dependency_keys, dependency_count], |row| row.get(0))
   };
    // 覆盖索引让校验只读索引页，不必越过行里的大 payload 去读排在它后面的列；
    // SQLite 默认会选主键索引，所以显式指定。还没建这个索引的库退回原查询，条件不变。
    let compatible = match validate(" INDEXED BY idx_rivermemo_validation") {
        Err(rusqlite::Error::SqliteFailure(_, Some(message)))
            if message.starts_with("no such index") => validate(""),
        other => other,
    }
    .map_err(|error| format!("Validate Memo artifact dependencies failed: {}", error))?;
    if !compatible {
        return Err("KNOWLEDGE_STORE_DERIVED_DEPENDENCY_CONFLICT: Memo artifact is incompatible (format, missing dependencies or version rollback)".to_string());
    }
    Ok(())
}

pub(crate) fn load_artifact_with_connection(
    runtime: &MemoRuntime,
    connection: &Connection,
    artifact_sig: &str,
) -> std::result::Result<Arc<NativeArtifact>, String> {
    validate_artifact_with_connection(connection, artifact_sig)?;
    if let Some(artifact) = runtime.get(artifact_sig)? {
        return Ok(artifact);
    }

    // 同时冷加载的查询在这里排队：第一个解码并发布，后面的再查一次就命中，
    // 不再各自解码一份。锁里没有数据，所以持锁线程 panic 后照常取锁。
    let _cold_load = runtime.cold_load.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(artifact) = runtime.get(artifact_sig)? {
        return Ok(artifact);
    }
    // 解码和校验在写锁外完成；连接由 StorageEngine Read Pool 提供。
    let staging = decode_artifact(connection, artifact_sig)?;
    runtime.publish(artifact_sig, staging.clone())?;
    Ok(staging)
}

#[derive(Clone)]
struct TagData {
    id: i64,
    name: String,
    position: i64,
    /// 同一 Tag 在所有候选曲线间共享同一份解码向量，只做引用计数克隆。
    vector: Arc<[f32]>,
    chunk_cosine: f64,
}

#[derive(Clone)]
struct Curve {
    id: i64,
    file_id: i64,
    tags: Vec<TagData>,
    chunk_vector: Arc<[f32]>,
    query_score: f64,
    denoised_score: f64,
    local_score: f64,
    transfer_score: f64,
    bm25_score: f64,
    time_score: f64,
    anchor_score: f64,
    union_score: f64,
    union_rank: usize,
    sources: Vec<String>,
}

/// Tag rows of one file in position order: (Tag ID, position, name).
type FileTagRows = HashMap<i64, Vec<(i64, i64, String)>>;

struct CurveLoadOutput {
    /// Candidate curves without Tags; `attach_tags` adds them after selection.
    curves: Vec<Curve>,
    relations: FileTagRows,
    chunk_sql_batches: usize,
    file_tag_sql_batches: usize,
}

/// Attaches each curve's Tags in position order, keeping only Tags whose vector
/// is in the pool: missing or invalid vector rows are never loaded, so they are
/// dropped exactly as before.
fn attach_tags(curves: &mut [Curve], relations: &FileTagRows, tag_vectors: &TagVectorPool) {
    for curve in curves {
        let chunk_vector = curve.chunk_vector.clone();
        curve.tags = relations
            .get(&curve.file_id)
            .into_iter()
            .flatten()
            .filter_map(|(id, position, name)| {
                let vector = tag_vectors.get(id)?;
                Some(TagData {
                    id: *id,
                    position: *position,
                    name: name.clone(),
                    vector: vector.clone(),
                    chunk_cosine: clamp01(cosine(vector, &chunk_vector)),
                })
            })
            .collect();
    }
}

fn load_curves(
    connection: &Connection,
    candidates: &[CandidateInput],
    dimension: usize,
) -> std::result::Result<CurveLoadOutput, String> {
    const SQLITE_BATCH_SIZE: usize = 500;
    let candidate_ids: Vec<i64> = candidates
        .iter()
        .map(|candidate| candidate.id)
        .filter(|id| *id > 0)
        .collect();
    let mut chunks_by_id: HashMap<i64, (i64, Arc<[f32]>)> =
        HashMap::with_capacity(candidate_ids.len());
    let mut unique_file_ids = HashSet::new();

    let mut chunk_sql_batches = 0usize;
    // Chunk 向量按 ID 分块读取；候选池不再产生逐候选 SQL。
    for batch in candidate_ids.chunks(SQLITE_BATCH_SIZE) {
        if batch.is_empty() {
            continue;
        }
        chunk_sql_batches += 1;
        let placeholders = std::iter::repeat("?")
            .take(batch.len())
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT id, file_id, vector FROM chunks WHERE id IN ({})",
            placeholders
        );
        let mut statement = connection
            .prepare(&sql)
            .map_err(|error| format!("prepare batched chunk projection failed: {}", error))?;
        let rows = statement
            .query_map(rusqlite::params_from_iter(batch.iter()), |row| {
                let bytes: Vec<u8> = row.get(2)?;
                Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?, bytes))
            })
            .map_err(|error| format!("query batched chunk projection failed: {}", error))?;
        for row in rows {
            // 与旧逐候选实现保持行级故障隔离：单条脏记录不能拖垮
            // 整个候选批次；prepare/query 级数据库错误仍在上方显式返回。
            let Ok((id, file_id, bytes)) = row else {
                continue;
            };
            let Some(vector) = decode_vector(&bytes, dimension) else {
                continue;
            };
            unique_file_ids.insert(file_id);
            chunks_by_id.insert(id, (file_id, Arc::from(vector)));
        }
    }

    // 同一文件的 Tag 关系只读取一次，供该文件的全部候选 Chunk 复用；
    // Tag 向量在候选筛选之后才读取（见 attach_tags）。
    let file_ids: Vec<i64> = unique_file_ids.into_iter().collect();
    let mut relations: FileTagRows = HashMap::with_capacity(file_ids.len());
    let mut file_tag_sql_batches = 0usize;
    for batch in file_ids.chunks(SQLITE_BATCH_SIZE) {
        if batch.is_empty() {
            continue;
        }
        file_tag_sql_batches += 1;
        let placeholders = std::iter::repeat("?")
            .take(batch.len())
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT ft.file_id, ft.tag_id, COALESCE(ft.position, 0), t.name \
             FROM file_tags ft JOIN tags t ON t.id = ft.tag_id \
             WHERE ft.file_id IN ({}) \
             ORDER BY ft.file_id, ft.position, ft.tag_id",
            placeholders
        );
        let mut statement = connection
            .prepare(&sql)
            .map_err(|error| format!("prepare batched tag curve projection failed: {}", error))?;
        let rows = statement
            .query_map(rusqlite::params_from_iter(batch.iter()), |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(|error| format!("query batched tag curve projection failed: {}", error))?;
        for row in rows {
            // 旧实现通过 rows.flatten() 跳过单条 Tag 行解码错误。
            // 批量化后保留同一容错边界，避免一条脏 Tag 污染整次查询。
            let Ok((file_id, tag_id, position, name)) = row else { continue };
            relations.entry(file_id).or_default().push((tag_id, position, name));
        }
    }

    // 恢复原始候选顺序；稳定排序与旧实现完全一致。
    let mut curves = Vec::with_capacity(candidates.len());
    for candidate in candidates {
        let Some((file_id, chunk_vector)) = chunks_by_id.get(&candidate.id) else {
            continue;
        };
        curves.push(Curve {
            id: candidate.id,
            file_id: *file_id,
            tags: Vec::new(),
            chunk_vector: chunk_vector.clone(),
            query_score: 0.0,
            denoised_score: 0.0,
            local_score: 0.0,
            transfer_score: 0.0,
            bm25_score: positive(candidate.bm25_score),
            time_score: positive(candidate.time_score),
            anchor_score: positive(candidate.anchor_score),
            union_score: 0.0,
            union_rank: 0,
            sources: Vec::new(),
        });
    }
    Ok(CurveLoadOutput {
        curves,
        relations,
        chunk_sql_batches,
        file_tag_sql_batches,
    })
}

/// `hits(curve)`: the curve's Tags with a vector that lie in the local domain.
fn compute_anchor_scores(curves: &mut [Curve], hits: impl Fn(&Curve) -> usize) {
    let max_hits = curves.iter().map(&hits).max().unwrap_or(0);
    if max_hits == 0 {
        return;
    }
    for curve in curves {
        let hits = hits(curve);
        curve.anchor_score = curve.anchor_score.max(hits as f64 / max_hits as f64);
    }
}

fn source_top(curves: &[Curve], field: fn(&Curve) -> f64, limit: usize) -> Vec<(i64, f64, usize)> {
    let mut ranked: Vec<(i64, f64)> = curves
        .iter()
        .map(|curve| (curve.id, field(curve)))
        .filter(|item| item.1.is_finite() && item.1 > 0.0)
        .collect();
    ranked.sort_by(|left, right| {
        right
            .1
            .partial_cmp(&left.1)
            .unwrap_or(Ordering::Equal)
            .then_with(|| left.0.cmp(&right.0))
    });
    ranked
        .into_iter()
        .take(limit.max(1))
        .enumerate()
        .map(|(index, item)| (item.0, item.1, index + 1))
        .collect()
}

fn select_superset(curves: Vec<Curve>, config: &NativeConfig) -> Vec<Curve> {
    let sources = vec![
        (
            "query_knn",
            source_top(&curves, |curve| curve.query_score, config.query_k),
        ),
        (
            "denoised_field_knn",
            source_top(&curves, |curve| curve.denoised_score, config.denoised_k),
        ),
        (
            "local_field_knn",
            source_top(&curves, |curve| curve.local_score, config.local_field_k),
        ),
        (
            "transfer_field_knn",
            source_top(
                &curves,
                |curve| curve.transfer_score,
                config.transfer_field_k,
            ),
        ),
        (
            "bm25",
            source_top(&curves, |curve| curve.bm25_score, config.bm25_k),
        ),
        (
            "time",
            source_top(&curves, |curve| curve.time_score, config.query_k),
        ),
        (
            "anchor_direct",
            source_top(&curves, |curve| curve.anchor_score, config.anchor_k),
        ),
    ];

    let mut source_map: HashMap<i64, Vec<(String, f64, usize)>> = HashMap::new();
    for (name, ranked) in sources {
        if ranked.is_empty() {
            continue;
        }
        let minimum = ranked
            .iter()
            .map(|entry| entry.1)
            .fold(f64::INFINITY, f64::min);
        let maximum = ranked
            .iter()
            .map(|entry| entry.1)
            .fold(f64::NEG_INFINITY, f64::max);
        let spread = maximum - minimum;
        for (id, raw_score, rank) in ranked {
            let normalized = if spread > 1e-12 {
                clamp01((raw_score - minimum) / spread)
            } else {
                clamp01(1.0 / rank as f64)
            };
            source_map
                .entry(id)
                .or_default()
                .push((name.to_string(), normalized, rank));
        }
    }

    let mut selected: Vec<Curve> = curves
        .into_iter()
        .filter_map(|mut curve| {
            let entries = source_map.get(&curve.id)?;
            let maximum = entries.iter().map(|entry| entry.1).fold(0.0, f64::max);
            let mean = entries.iter().map(|entry| entry.1).sum::<f64>() / entries.len() as f64;
            let reciprocal = entries
                .iter()
                .map(|entry| 1.0 / (60.0 + entry.2 as f64))
                .sum::<f64>();
            let multi_bonus = (0.05 * entries.len().saturating_sub(1) as f64).min(0.2);
            curve.union_score = clamp01(
                0.5 * maximum + 0.25 * mean + 0.25 * clamp01(reciprocal * 20.0) + multi_bonus,
            );
            curve.sources = entries.iter().map(|entry| entry.0.clone()).collect();
            Some(curve)
        })
        .collect();
    selected.sort_by(|left, right| {
        right
            .sources
            .len()
            .cmp(&left.sources.len())
            .then_with(|| {
                right
                    .union_score
                    .partial_cmp(&left.union_score)
                    .unwrap_or(Ordering::Equal)
            })
            .then_with(|| left.id.cmp(&right.id))
    });
    selected.truncate(config.max_union_candidates.max(1));
    for (index, curve) in selected.iter_mut().enumerate() {
        curve.union_rank = index + 1;
    }
    selected
}

#[derive(Clone)]
struct FieldWorkspace {
    local: HashMap<i64, f64>,
    transfer: HashMap<i64, f64>,
    local_domain: HashSet<i64>,
    transfer_domain: HashSet<i64>,
    source_ids: HashSet<i64>,
    active_edges: HashMap<(i64, i64), f64>,
}

fn normalize_field(entries: &[(i64, f64)]) -> HashMap<i64, f64> {
    let maximum = entries
        .iter()
        .map(|entry| positive(entry.1))
        .fold(0.0, f64::max);
    entries
        .iter()
        .filter_map(|entry| {
            let value = positive(entry.1);
            if entry.0 > 0 && value > 0.0 {
                Some((
                    entry.0,
                    if maximum > 0.0 {
                        value / maximum
                    } else {
                        value
                    },
                ))
            } else {
                None
            }
        })
        .collect()
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct GeometryOutput {
    path_quality: f64,
    path_core: f64,
    tag_closure: f64,
    support_coverage: f64,
    segment_count: usize,
    supported_segments: usize,
    transfer_segments: usize,
    active_segments: usize,
    skip_segments: usize,
    mean_direction: f64,
    mean_continuity: f64,
    mean_local_potential: f64,
    mean_transfer_potential: f64,
}

fn evaluate_path(
    curve: &Curve,
    workspace: &FieldWorkspace,
    artifact: &NativeArtifact,
    config: &NativeConfig,
) -> GeometryOutput {
    let mut output = GeometryOutput::default();
    let mut quality_mass = 0.0;
    let mut used_relations = HashSet::new();
    for start in 0..curve.tags.len().saturating_sub(1) {
        let mut best = GeometryOutput::default();
        let mut best_quality = 0.0;
        let mut best_relation = None;
        for span in 1..=2 {
        let Some(next) = curve.tags.get(start + span) else { continue; };
        let current = &curve.tags[start];
        let relation = (current.id.min(next.id), current.id.max(next.id));
        if current.id == next.id || used_relations.contains(&relation) { continue; }
        let local_potential = (workspace.local.get(&current.id).copied().unwrap_or(0.0)
            * workspace.local.get(&next.id).copied().unwrap_or(0.0))
        .sqrt();
        let transfer_potential = (workspace.transfer.get(&current.id).copied().unwrap_or(0.0)
            * workspace.transfer.get(&next.id).copied().unwrap_or(0.0))
        .sqrt();
        let forward = artifact.edge_weight(current.id, next.id);
        let reverse = artifact.edge_weight(next.id, current.id);
        let direction = if forward + reverse > 0.0 {
            clamp01(forward / (forward + reverse))
        } else {
            clamp01(config.direction_floor)
        };
        let semantic_continuity = clamp01((cosine(&current.vector, &next.vector) + 1.0) / 2.0);
        let field_continuity = (local_potential.max(transfer_potential)
            * workspace
                .local
                .get(&next.id)
                .copied()
                .unwrap_or(0.0)
                .max(workspace.transfer.get(&next.id).copied().unwrap_or(0.0)))
        .sqrt();
        let continuity = clamp01(0.5 * semantic_continuity + 0.5 * field_continuity);
        let local_supported = workspace.local_domain.contains(&current.id)
            && workspace.local_domain.contains(&next.id);
        let transfer_supported = workspace.transfer_domain.contains(&current.id)
            && workspace.transfer_domain.contains(&next.id);
        let supported = (local_supported || transfer_supported) && (forward > 0.0 || reverse > 0.0);
        let weight_total = (config.local_weight + config.transfer_weight).max(1e-12);
        let potential = (config.local_weight * local_potential
            + config.transfer_weight * transfer_potential)
            / weight_total;
        let active_forward = workspace.active_edges.get(&(current.id, next.id)).copied().unwrap_or(0.0);
        let active_reverse = workspace.active_edges.get(&(next.id, current.id)).copied().unwrap_or(0.0);
        let active = active_forward.max(active_reverse);
        // Global-only support remains a weak fallback. Active flow is evidence,
        // not an independent additive reward for the same relation.
        let activity_gain = 0.5 + 0.5 * active.sqrt();
        let span_gain = if span == 2 { 0.7 } else { 1.0 };
        let quality = if supported {
            clamp01(
                potential
                    * (if active > 0.0 {
                        clamp01(active_forward / (active_forward + active_reverse).max(1e-12))
                    } else { direction }).max(config.direction_floor).sqrt()
                    * continuity.max(0.0).sqrt() * activity_gain * span_gain,
            )
        } else {
            0.0
        };
        if quality > best_quality {
            best_quality = quality;
            best_relation = Some(relation);
            best.supported_segments = usize::from(supported);
            best.active_segments = usize::from(active > 0.0);
            best.skip_segments = usize::from(span == 2);
            best.transfer_segments = usize::from(supported && transfer_supported
                && (!local_supported || transfer_potential > local_potential));
            best.mean_direction = direction;
            best.mean_continuity = continuity;
            best.mean_local_potential = local_potential;
            best.mean_transfer_potential = transfer_potential;
        }
        }
        if let Some(relation) = best_relation { used_relations.insert(relation); }
        output.segment_count += 1;
        output.supported_segments += best.supported_segments;
        output.active_segments += best.active_segments;
        output.skip_segments += best.skip_segments;
        output.transfer_segments += best.transfer_segments;
        output.mean_direction += best.mean_direction;
        output.mean_continuity += best.mean_continuity;
        output.mean_local_potential += best.mean_local_potential;
        output.mean_transfer_potential += best.mean_transfer_potential;
        quality_mass += best_quality;
    }

    if output.segment_count > 0 {
        let count = output.segment_count as f64;
        output.path_core = clamp01(quality_mass / count);
        output.mean_direction /= count;
        output.mean_continuity /= count;
        output.mean_local_potential /= count;
        output.mean_transfer_potential /= count;
        output.support_coverage = output.supported_segments as f64 / count;
    } else if let Some(tag) = curve.tags.first() {
        output.path_core = clamp01(
            workspace
                .local
                .get(&tag.id)
                .copied()
                .unwrap_or(0.0)
                .max(workspace.transfer.get(&tag.id).copied().unwrap_or(0.0))
                * 0.5,
        );
    }

    output.tag_closure = if curve.tags.is_empty() {
        0.0
    } else {
        curve
            .tags
            .iter()
            .map(|tag| {
                clamp01(
                    (tag.chunk_cosine - config.closure_floor)
                        / (1.0 - config.closure_floor).max(1e-9),
                )
            })
            .sum::<f64>()
            / curve.tags.len() as f64
    };
    output.path_quality = clamp01(
        output.path_core * (0.5 + 0.25 * output.support_coverage + 0.25 * output.tag_closure),
    );
    output
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct TopologyOutput {
    score: f64,
    reliability: f64,
    reliability_mode: String,
    node_alignment_score: f64,
    edge_graph_score: f64,
    node_graph_score: f64,
    relative_distance_score: f64,
    direction_score: f64,
    edge_topology_score: f64,
    motif_score: f64,
    matched_node_coverage: f64,
    matched_edge_coverage: f64,
    mean_closure: f64,
    candidate_support_density: f64,
    strongest_node_match_quality: f64,
    exact_matched_nodes: usize,
    semantic_matched_nodes: usize,
    matched_nodes: usize,
    matched_edges: usize,
    query_nodes: usize,
    query_edges: usize,
}

#[derive(Clone)]
struct Alignment {
    candidate_index: usize,
    candidate_position: i64,
    quality: f64,
    closure: f64,
}

fn support_density(supported: f64, total: usize) -> f64 {
    // Penalize unsupported opportunities, not richly supported annotation.
    let unsupported = positive(total as f64 - supported);
    1.0 / (1.0 + positive(unsupported - 6.0) / 16.0)
}

/// Saturate at a single supported tributary, not coverage of the whole river.
/// Raw coverage remains available separately in the topology diagnostics.
fn branch_coverage(topology: &TopologyOutput, mode: &str) -> f64 {
    let nodes = clamp01(topology.matched_node_coverage / 0.35);
    let edges = clamp01(topology.matched_edge_coverage / 0.20);
    if mode == "atomic" { nodes }
    else if topology.matched_edges == 0 { 0.35 * nodes }
    else { 0.70 * edges + 0.30 * nodes }
}

fn precision_grounding(topology: &TopologyOutput) -> f64 {
    if topology.exact_matched_nodes == 0 && topology.strongest_node_match_quality < 0.65 {
        0.65
    } else { 1.0 }
}

/// Coverage, closure and alignment enter confidence once. The legacy
/// reliability still describes raw full-river coverage but is not multiplied in.
fn branch_confidence(topology: &TopologyOutput, mode: &str) -> f64 {
    clamp01(branch_coverage(topology, mode) * clamp01(topology.mean_closure)
        * clamp01(topology.node_alignment_score)).sqrt()
}

#[derive(Clone, Default)]
struct GenusEvidence {
    fix: Vec<(i64,crate::riverfix::Evidence)>,
    counter: Option<CounterWitness>,
    // The weakest parent affinity determines the conjunction.
    limiting: Option<(i64, f64, Option<(usize, f64)>, f64)>,
    missing_parent: Option<i64>,
    exact_focus_target: Option<i64>,
}

// A single parent keeps this experiment from overriding a multi-parent
// conjunction. Only observed, active 0 -> 1 ordinary edges are eligible.
fn exact_focus_targets(input: &NativeInput, active: &HashMap<(i64, i64), f64>) -> HashSet<i64> {
    let mut targets = HashSet::new();
    let Some(focus) = input.calibration.exact_focus_id else { return targets };
    let state = &input.query_state;
    if input.calibration.superseded_ids.len() != 1 || input.calibration.differentia_confidence <= 0.0
        || !state.river_nodes.iter().any(|n| n.id == focus && n.hop == 0 && n.energy > 0.0)
        || !state.field_provenance.iter().any(|p| p.id == focus && p.hop == 0
            && matches!(p.source_type.as_str(), "lexical_seed" | "core")) {
        return targets;
    }
    let first_hop: HashSet<_> = state.river_nodes.iter().filter(|n| n.hop == 1)
        .map(|n| n.id).collect();
    for edge in &state.river_edges {
        if edge.source_id == focus && !edge.immediate_return && !edge.wormhole && edge.flow > 0.0
            && first_hop.contains(&edge.target_id) && active.contains_key(&(focus, edge.target_id)) {
            targets.insert(edge.target_id);
        }
    }
    targets
}

fn genus_evidence(curve: &Curve, input: &NativeInput, vectors: &TagVectorPool,
    cosines: &CosineCache) -> GenusEvidence {
    genus_for_parents(curve, input, vectors, cosines, &input.calibration.superseded_ids)
}

fn genus_for_parents(curve: &Curve, input: &NativeInput, vectors: &TagVectorPool,
    cosines: &CosineCache, ids: &[i64]) -> GenusEvidence {
    let mut result = GenusEvidence::default();
    let calibration = &input.calibration;
    if calibration.differentia_confidence <= 0.0 || calibration.differentia_vector.is_empty()
        || calibration.differentia_vector.len() != input.query.vector.len() { return result; }
    for &id in ids {
        let Some(parent) = vectors.get(&id) else {
            // Legacy callers may not carry the pipeline pool. Never fetch for this gate.
            return GenusEvidence { missing_parent: Some(id), ..Default::default() };
        };
        let body = cosine(parent, &curve.chunk_vector);
        let best = curve.tags.iter().enumerate().map(|(i, tag)| {
            (i, if tag.id == id { 1.0 } else { cosines.tag_pair(id, parent, tag) })
        }).max_by(|a,b| a.1.total_cmp(&b.1).then_with(|| b.0.cmp(&a.0)));
        let affinity = best.map_or(body, |(_, sim)| body.max(sim));
        if result.limiting.as_ref().is_none_or(|old| affinity < old.3) {
            result.limiting = Some((id, body, best, affinity));
        }
    }
    result
}

#[derive(Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CounterWitness {
    source_id: i64,
    target_id: i64,
    weight: f64,
    natural_gate: f64,
    protected: bool,
}

impl GenusEvidence {
    // Capture G before positive witnesses. Resolve the hop override only once gate() is read.
    fn capture_counter(&mut self, fix: &crate::riverfix::WitnessIndex, tags: &[TagData], focus: Option<i64>) {
        let Some(target_id) = focus.filter(|id| *id > 0) else { return };
        let Some((source_id, weight)) = tags.iter().filter_map(|tag| {
            fix.link_weight(tag.id, target_id).filter(|w| *w < 0.0).map(|w| (tag.id, w))
        }).min_by(|a,b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0))) else { return };
        self.counter = Some(CounterWitness { source_id, target_id, weight,
            natural_gate: self.base_gate(), protected: tags.iter().any(|tag| tag.id == target_id) });
    }
    fn base_gate(&self) -> f64 {
        self.limiting.as_ref().map_or(1.0, |p| clamp01((p.3 - 0.50) / 0.22))
    }

    fn before_counter(&self) -> f64 {
        if self.exact_focus_target.is_some() { 1.0 } else { self.base_gate() }
    }

    fn gate(&self) -> f64 {
        let live = self.before_counter();
        let Some(c) = self.counter.filter(|c| !c.protected) else { return live };
        let natural = if self.exact_focus_target.is_some() { 1.0 } else { c.natural_gate };
        // live = G + (1-G)P. Only revoke G*N, never the positive increment.
        clamp01(live + natural * c.weight)
    }
}

#[cfg(test)]
fn field_resonance(curve: &Curve, input: &NativeInput, support: f64) -> (f64, f64, f64) {
    gated_field_resonance(curve, input, support, &GenusEvidence::default(), curve.query_score)
}

fn gated_field_resonance(curve: &Curve, input: &NativeInput, support: f64,
    genus: &GenusEvidence, measured_query: f64) -> (f64, f64, f64) {
    let local = if input.local_vector.iter().all(|v| v.is_finite())
        && squared_norm(&input.local_vector) > 1e-12 {
        positive(input.config.pure_local_weight)
    } else { 0.0 };
    let transfer = if input.transfer_vector.iter().all(|v| v.is_finite())
        && squared_norm(&input.transfer_vector) > 1e-12 {
        positive(input.config.pure_transfer_weight)
    } else { 0.0 };
    let total = local + transfer;
    let raw_query = clamp01(measured_query);
    let calibration = &input.calibration;
    let mixing = if calibration.differentia_vector.len() == input.query.vector.len()
        && !calibration.differentia_vector.is_empty() && genus.missing_parent.is_none() {
        input.config.differentia_mixing_cap * clamp01(calibration.differentia_confidence)
    } else { 0.0 };
    let query = if mixing > 0.0 {
        (1.0 - mixing) * raw_query + mixing
            * (genus.gate() * clamp01(cosine(&calibration.differentia_vector, &curve.chunk_vector)))
    } else { raw_query };
    let field = if total > 1e-12 {
        clamp01((local * clamp01(curve.local_score)
            + transfer * clamp01(curve.transfer_score)) / total)
    } else { query };
    let lambda = clamp01(total / (positive(input.config.pure_query_weight) + total).max(1e-12));
    let gain = ((lambda * positive(field - query)).min(input.config.field_resonance_cap)
        * clamp01(support))
        .min(1.0 - query);
    (query + gain, field, gain)
}

fn evaluate_topology(
    curve: &Curve,
    input: &NativeInput,
    artifact: &NativeArtifact,
    query_tag_vectors: &TagVectorPool,
    cosines: &CosineCache,
) -> TopologyOutput {
    let mut output = TopologyOutput {
        query_nodes: input.query_state.river_nodes.len(),
        ..TopologyOutput::default()
    };
    // Ordered by Tag ID so that `mean_closure` does not sum in hash order.
    let mut alignments = BTreeMap::new();
    let mut total_node_weight = 0.0;
    let mut matched_node_weight = 0.0;
    let mut node_quality_mass = 0.0;

    let mut bindings = Vec::new();
    let mut node_weights = BTreeMap::new();
    for node in &input.query_state.river_nodes {
        let weight = positive(if node.normalized_energy != 0.0 {
            node.normalized_energy
        } else {
            node.energy
        })
        .max(1e-9);
        if node_weights.insert(node.id, weight).is_some() { continue; }
        total_node_weight += weight;
        for (index, tag) in curve.tags.iter().enumerate() {
            let exact = node.id == tag.id;
            let similarity = if exact { 1.0 } else {
                query_tag_vectors.get(&node.id)
                    .map(|v| clamp01(cosines.tag_pair(node.id, v, tag))).unwrap_or(0.0)
            };
            if !exact && similarity <= input.config.semantic_node_threshold { continue; }
            let normalized = if exact { 1.0 } else {
                clamp01((similarity - input.config.semantic_node_threshold)
                    / (1.0 - input.config.semantic_node_threshold).max(1e-9))
            };
            let weak_gain = if !exact && similarity < 0.65 {
                (similarity / 0.65).powi(2)
            } else { 1.0 };
            let quality = (normalized * tag.chunk_cosine).sqrt() * weak_gain;
            bindings.push((exact, node.id, tag.id, weight, Alignment {
                candidate_index: index, candidate_position: tag.position,
                quality, closure: tag.chunk_cosine,
            }));
        }
    }
    bindings.sort_by(|a, b| b.0.cmp(&a.0)
        .then_with(|| (b.3 * b.4.quality).total_cmp(&(a.3 * a.4.quality)))
        .then_with(|| a.1.cmp(&b.1)).then_with(|| a.2.cmp(&b.2))
        .then_with(|| a.4.candidate_index.cmp(&b.4.candidate_index)));
    let mut used_tags = HashSet::new();
    for (exact, node_id, tag_id, weight, alignment) in bindings {
        if alignments.contains_key(&node_id) || used_tags.contains(&tag_id) { continue; }
        used_tags.insert(tag_id);
        output.exact_matched_nodes += usize::from(exact);
        output.semantic_matched_nodes += usize::from(!exact);
        output.strongest_node_match_quality =
            output.strongest_node_match_quality.max(alignment.quality);
        matched_node_weight += weight * alignment.quality;
        node_quality_mass += weight * alignment.quality * alignment.quality;
        alignments.insert(node_id, alignment);
    }
    let density = support_density(alignments.values().map(|a| a.quality).sum(), curve.tags.len());
    output.candidate_support_density = density;
    matched_node_weight *= density;
    node_quality_mass *= density;

    output.matched_nodes = alignments.len();
    output.matched_node_coverage = if total_node_weight > 0.0 {
        clamp01(matched_node_weight / total_node_weight)
    } else {
        0.0
    };
    output.node_alignment_score = if matched_node_weight > 0.0 {
        clamp01(node_quality_mass / matched_node_weight)
    } else {
        0.0
    };
    output.mean_closure = if alignments.is_empty() {
        0.0
    } else {
        alignments.values().map(|item| item.closure).sum::<f64>() / alignments.len() as f64
    };

    let maximum_hop = input
        .query_state
        .river_nodes
        .iter()
        .map(|node| node.hop.max(0))
        .max()
        .unwrap_or(1)
        .max(1) as f64;
    let river_node_by_id: HashMap<i64, &RiverNode> = input
        .query_state
        .river_nodes
        .iter()
        .map(|node| (node.id, node))
        .collect();
    let minimum_position = curve.tags.first().map(|tag| tag.position).unwrap_or(0);
    let maximum_position = curve
        .tags
        .last()
        .map(|tag| tag.position)
        .unwrap_or(minimum_position);
    let candidate_span = (maximum_position - minimum_position).max(1) as f64;
    let retained_edges: Vec<&RiverEdge> = input
        .query_state
        .river_edges
        .iter()
        .filter(|edge| {
            clamp01(if edge.normalized_flow != 0.0 {
                edge.normalized_flow
            } else {
                edge.flow
            }) >= input.config.minimum_river_edge_flow
        })
        .take(input.config.maximum_river_edges.max(1))
        .collect();
    output.query_edges = retained_edges.len();

    let mut total_edge_weight = 0.0;
    let mut matched_edge_weight = 0.0;
    let mut distance_mass = 0.0;
    let mut direction_mass = 0.0;
    let mut topology_mass = 0.0;

    for edge in retained_edges {
        let edge_weight = positive(if edge.normalized_flow != 0.0 {
            edge.normalized_flow
        } else {
            edge.flow
        })
        .max(1e-9);
        total_edge_weight += edge_weight;
        let (Some(source), Some(target)) = (
            alignments.get(&edge.source_id),
            alignments.get(&edge.target_id),
        ) else {
            continue;
        };
        if source.candidate_index == target.candidate_index {
            continue;
        }
        let source_hop = river_node_by_id
            .get(&edge.source_id)
            .map(|node| node.hop)
            .unwrap_or(0);
        let target_hop = river_node_by_id
            .get(&edge.target_id)
            .map(|node| node.hop)
            .unwrap_or(0);
        let query_distance = (target_hop - source_hop).abs().max(1) as f64 / maximum_hop;
        let candidate_distance =
            (target.candidate_position - source.candidate_position).abs() as f64 / candidate_span;
        let distance_similarity = (-(query_distance - candidate_distance).abs()
            / input.config.relative_distance_temperature.max(1e-6))
        .exp();
        let direction_similarity = if target.candidate_position > source.candidate_position {
            1.0
        } else {
            clamp01(input.config.reverse_direction_credit)
        };
        let independent =
            artifact.independent_fraction(edge.source_id, edge.target_id, curve.file_id);
        let endpoint = (source.quality * target.quality).sqrt();
        let edge_quality =
            clamp01(endpoint * distance_similarity * direction_similarity * independent);
        matched_edge_weight += edge_weight * endpoint;
        distance_mass += edge_weight * endpoint * distance_similarity;
        direction_mass += edge_weight * endpoint * direction_similarity;
        topology_mass += edge_weight * endpoint * edge_quality;
        output.matched_edges += 1;
    }

    output.matched_edge_coverage = if total_edge_weight > 0.0 {
        clamp01(matched_edge_weight / total_edge_weight)
    } else {
        0.0
    };
    if matched_edge_weight > 0.0 {
        output.relative_distance_score = clamp01(distance_mass / matched_edge_weight);
        output.direction_score = clamp01(direction_mass / matched_edge_weight);
        output.edge_topology_score = clamp01(topology_mass / matched_edge_weight);
    }
    output.motif_score = output.edge_topology_score;
    output.edge_graph_score = clamp01(
        0.18 * output.node_alignment_score
            + 0.22 * output.relative_distance_score
            + 0.18 * output.direction_score
            + 0.28 * output.edge_topology_score
            + 0.14 * output.motif_score,
    );
    output.node_graph_score = clamp01((output.node_alignment_score * output.mean_closure).sqrt());
    if output.matched_edges > 0 {
        output.score = output.edge_graph_score;
        output.reliability = clamp01(
            (output.matched_node_coverage * output.matched_edge_coverage * output.mean_closure)
                .cbrt(),
        );
        output.reliability_mode = "edge_topology".to_string();
    } else if output.matched_nodes > 0 {
        output.score = output.node_graph_score;
        output.reliability = input.config.node_only_reliability_cap.min(clamp01(
            (output.matched_node_coverage * output.mean_closure).sqrt(),
        ));
        output.reliability_mode = "node_alignment_fallback".to_string();
    } else {
        output.reliability_mode = "unavailable".to_string();
    }
    output
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct ObservableOutput {
    direct: f64,
    structural: f64,
    thematic: f64,
    closure: f64,
    query_chunk_score: f64,
    semantic_boundary_score: f64,
    local_coverage: f64,
    transfer_coverage: f64,
    local_potential: f64,
    transfer_potential: f64,
    tail_only_ratio: f64,
    field_support: f64,
    intent_coverage_factor: f64,
    hit_seed_energy: f64,
    total_seed_energy: f64,
    semantic_field_contacts: usize,
    #[serde(skip)]
    genus: GenusEvidence,
}

fn scalar_field_support(coverage: f64, potential: f64) -> f64 {
    let potential = positive(potential);
    let covered = clamp01(coverage / 0.5);
    let saturated = clamp01(potential / 0.02);
    let domain = (covered * saturated).sqrt();
    let tail = 0.1 * (potential / (potential + 0.02)).sqrt();
    clamp01(domain.max(tail))
}

/// Seed energy is counted once, with exact contacts reserving endpoints before
/// semantic contacts. No peer candidate or additional SQL contributes evidence.
fn intent_coverage(curve: &Curve, input: &NativeInput, vectors: &TagVectorPool,
    cosines: &CosineCache) -> (f64, f64, f64) {
    let mut seeds = BTreeMap::<i64, f64>::new();
    for node in input.query_state.river_nodes.iter().filter(|n| n.hop == 0) {
        let energy = positive(node.energy);
        if energy > 0.0 {
            seeds.entry(node.id).and_modify(|e| *e = e.max(energy)).or_insert(energy);
        }
    }
    let total: f64 = seeds.values().sum();
    if total <= 1e-12 { return (1.0, 0.0, 0.0); }
    let maximum = seeds.values().copied().fold(0.0, f64::max);
    let mut contacts = Vec::new();
    for (&id, &energy) in &seeds {
        for tag in &curve.tags {
            let exact = id == tag.id;
            let similarity = if exact { 1.0 } else {
                vectors.get(&id).map(|v| cosines.tag_pair(id, v, tag)).unwrap_or(0.0)
            };
            if exact || similarity >= 0.72 {
                contacts.push((exact, similarity, id, tag.id, energy));
            }
        }
    }
    contacts.sort_by(|a,b| b.0.cmp(&a.0).then_with(|| b.1.total_cmp(&a.1))
        .then(a.2.cmp(&b.2)).then(a.3.cmp(&b.3)));
    let mut used_seeds = HashSet::new();
    let mut used_tags = HashSet::new();
    let mut hit = 0.0;
    for (_, _, seed, tag, energy) in contacts {
        if used_seeds.contains(&seed) || used_tags.contains(&tag) { continue; }
        used_seeds.insert(seed);
        used_tags.insert(tag);
        hit += energy;
    }
    ((hit / (0.55 * total).max(maximum)).sqrt().clamp(0.35, 1.0), hit, total)
}

fn evaluate_observables(
    curve: &Curve,
    geometry: &GeometryOutput,
    input: &NativeInput,
    workspace: &FieldWorkspace,
    visible: bool,
    cosines: &CosineCache,
    vectors: &TagVectorPool,
) -> ObservableOutput {
    let mut seen_ids = HashSet::new();
    let tags: Vec<&TagData> = curve.tags.iter().filter(|t| seen_ids.insert(t.id)).collect();
    let chain_size = tags.len().max(1) as f64;
    let mut exact_seed_hits = 0usize;
    let mut local_contacts = 0.0;
    let mut transfer_contacts = 0.0;
    let mut semantic_field_contacts = 0usize;
    let mut local_potential = 0.0;
    let mut transfer_potential = 0.0;
    let mut tail_only = 0usize;
    let mut boundary: f64 = 0.0;

    for tag in &tags {
        let mut local = workspace.local.get(&tag.id).copied().unwrap_or(0.0);
        let mut transfer = workspace.transfer.get(&tag.id).copied().unwrap_or(0.0);
        let exact_local = workspace.local.contains_key(&tag.id);
        let exact_transfer = workspace.transfer.contains_key(&tag.id);
        let mut local_contact = if workspace.local_domain.contains(&tag.id) { 1.0 } else { 0.0 };
        let mut transfer_contact = if workspace.transfer_domain.contains(&tag.id) { 1.0 } else { 0.0 };
        if !exact_local || !exact_transfer {
            let best = input.query_state.river_nodes.iter().filter_map(|node| {
                let vector = vectors.get(&node.id)?;
                let similarity = cosines.tag_pair(node.id, vector, tag);
                (similarity > 0.82).then_some((node.id, similarity))
            }).max_by(|a,b| a.1.total_cmp(&b.1).then_with(|| b.0.cmp(&a.0)));
            if let Some((id, similarity)) = best {
                let discount = 0.75 * clamp01((similarity - 0.82) / 0.18);
                if !exact_local {
                    local = discount * workspace.local.get(&id).copied().unwrap_or(0.0);
                    local_contact = if workspace.local_domain.contains(&id) { discount } else { 0.0 };
                }
                if !exact_transfer {
                    transfer = discount * workspace.transfer.get(&id).copied().unwrap_or(0.0);
                    transfer_contact = if workspace.transfer_domain.contains(&id) { discount } else { 0.0 };
                }
                semantic_field_contacts += usize::from(local > 0.0 || transfer > 0.0);
            }
        }
        exact_seed_hits += usize::from(workspace.source_ids.contains(&tag.id));
        local_contacts += local_contact;
        transfer_contacts += transfer_contact;
        local_potential += local;
        transfer_potential += transfer;
        tail_only += usize::from(
            (local > 0.0 || transfer > 0.0)
                && local_contact == 0.0 && transfer_contact == 0.0,
        );
        boundary = boundary
            .max((clamp01(cosines.query_tag(&input.query.vector, tag)) * tag.chunk_cosine).sqrt());
    }

    let (intent_factor, hit_seed_energy, total_seed_energy) =
        intent_coverage(curve, input, vectors, cosines);
    let local_coverage = local_contacts / chain_size;
    let transfer_coverage = transfer_contacts / chain_size;
    let local_mean = local_potential / chain_size;
    let transfer_mean = transfer_potential / chain_size;
    let tail_ratio = tail_only as f64 / chain_size;
    let dual_agreement = 1.0 - (clamp01(local_mean) - clamp01(transfer_mean)).abs();
    let thematic = clamp01(
        0.25 * local_coverage
            + 0.2 * transfer_coverage
            + 0.2 * clamp01(local_mean)
            + 0.15 * clamp01(transfer_mean)
            + 0.2 * dual_agreement,
    ) * (1.0 - 0.5 * clamp01(tail_ratio));
    let query_chunk = clamp01(cosine(&input.query.vector, &curve.chunk_vector));
    let direct_contact = clamp01(exact_seed_hits as f64 / workspace.source_ids.len().max(1) as f64);
    let semantic_boundary_score = if boundary >= 0.55 { boundary } else { 0.0 };
    let direct = if visible {
        clamp01((0.75 * direct_contact).max(semantic_boundary_score))
    } else {
        0.0
    };
    let closure = clamp01(0.65 * query_chunk + 0.35 * geometry.tag_closure);
    ObservableOutput {
        direct,
        structural: geometry.path_quality,
        thematic,
        closure,
        query_chunk_score: query_chunk,
        semantic_boundary_score,
        local_coverage,
        transfer_coverage,
        local_potential: local_mean,
        transfer_potential: transfer_mean,
        tail_only_ratio: tail_ratio,
        field_support: scalar_field_support(local_coverage, local_mean)
            .max(scalar_field_support(transfer_coverage, transfer_mean)) * intent_factor,
        intent_coverage_factor: intent_factor,
        hit_seed_energy,
        total_seed_energy,
        semantic_field_contacts,
        genus: genus_evidence(curve, input, vectors, cosines),
    }
}

#[derive(Clone, Default)]
struct AnchorOutput {
    score: f64,
    reliability: f64,
    strength: f64,
    contacted_seeds: usize,
    exact_contacts: usize,
    semantic_contacts: usize,
    explicit_exact_contacts: usize,
    explicit_semantic_contacts: usize,
    has_explicit_focus: bool,
    mean_closure: f64,
    implicit_only: bool,
}

fn anchor_contacts(
    curve: &Curve,
    seeds: &[(i64, f64)],
    seed_vectors: &TagVectorPool,
    config: &NativeConfig,
    cosines: &CosineCache,
) -> Vec<(i64, i64, bool, f64, f64, f64)> {
    // Enumerate edges before assignment: exact contacts reserve both endpoints.
    let mut edges = Vec::new();
    for (seed_id, mass) in seeds {
        for tag in &curve.tags {
            let exact = tag.id == *seed_id;
            let similarity = if exact { 1.0 } else {
                seed_vectors.get(seed_id)
                    .map(|vector| cosines.tag_pair(*seed_id, vector, tag)).unwrap_or(0.0)
            };
            if exact || similarity >= config.semantic_anchor_threshold.max(0.88) {
                edges.push((*seed_id, tag.id, exact, similarity, *mass, tag.chunk_cosine));
            }
        }
    }
    edges.sort_by(|a, b| b.2.cmp(&a.2)
        .then_with(|| (b.3 * b.4 * b.5).total_cmp(&(a.3 * a.4 * a.5)))
        .then_with(|| a.0.cmp(&b.0)).then_with(|| a.1.cmp(&b.1)));
    let mut used_seeds = HashSet::new();
    let mut used_tags = HashSet::new();
    let mut contacts = Vec::new();
    for edge in edges {
        if used_seeds.contains(&edge.0) || used_tags.contains(&edge.1) { continue; }
        used_seeds.insert(edge.0);
        used_tags.insert(edge.1);
        contacts.push(edge);
        if contacts.len() == 3 { break; }
    }
    contacts
}

fn compute_anchors(
    curves: &[Curve],
    seeds: &[(i64, f64)],
    seed_vectors: &TagVectorPool,
    artifact: &NativeArtifact,
    config: &NativeConfig,
    fallback: bool,
    cosines: &CosineCache,
    explicit_ids: &HashSet<i64>,
) -> Vec<AnchorOutput> {
    let contacts: Vec<Vec<(i64, i64, bool, f64, f64, f64)>> = curves
        .par_iter()
        .map(|curve| anchor_contacts(curve, seeds, seed_vectors, config, cosines))
        .collect();
    let explicit_max = seeds.iter().filter(|s| explicit_ids.contains(&s.0))
        .map(|s| positive(s.1)).fold(0.0, f64::max);
    let max_seed_mass = if explicit_max > 0.0 { explicit_max } else {
        seeds.iter().map(|seed| positive(seed.1)).fold(0.0, f64::max)
    };
    contacts
        .into_par_iter()
        .map(|candidate_contacts| {
            let mut no_contact_probability = 1.0;
            let mut closure_sum = 0.0;
            let mut exact = 0usize;
            let implicit_only = !candidate_contacts.is_empty()
                && !candidate_contacts.iter().any(|c| explicit_ids.contains(&c.0));
            for contact in &candidate_contacts {
                let inbound = artifact.inbound.get(&contact.1).copied().unwrap_or(0.0);
                let specificity = if artifact.max_inbound > 0.0 {
                    config
                        .specificity_floor
                        .max(1.0 - clamp01(inbound / artifact.max_inbound).sqrt())
                } else {
                    1.0
                };
                // Global specificity, not the accidental composition of this pool.
                let rarity = config.rarity_floor.max(specificity);
                let normalized_mass = if max_seed_mass > 0.0 {
                    clamp01(contact.4 / max_seed_mass)
                } else {
                    0.0
                };
                let match_weight = if contact.2 {
                    exact += 1;
                    1.0
                } else {
                    config.semantic_anchor_discount * clamp01(
                        (contact.3 - config.semantic_anchor_threshold.max(0.88))
                            / (1.0 - config.semantic_anchor_threshold.max(0.88)).max(1e-9))
                };
                let grounding_gain = if !explicit_ids.contains(&contact.0) {
                    0.35
                } else { 1.0 };
                let contribution =
                    clamp01(normalized_mass * specificity * contact.5 * rarity * match_weight * grounding_gain);
                no_contact_probability *= 1.0 - contribution;
                closure_sum += contact.5;
            }
            let contacted = candidate_contacts.len();
            let mean_closure = if contacted > 0 {
                closure_sum / contacted as f64
            } else {
                0.0
            };
            let score = clamp01(1.0 - no_contact_probability);
            // A single exact focus is sufficient identity evidence. Quantity is
            // never a substitute for closure; semantic-only contacts stay discounted.
            let mut reliability = clamp01(mean_closure).sqrt()
                * if exact > 0 { 1.0 } else { config.semantic_anchor_discount };
            if fallback {
                reliability = reliability.min(config.fallback_reliability_cap);
            }
            if implicit_only { reliability = reliability.min(0.35); }
            AnchorOutput {
                score,
                reliability,
                strength: if implicit_only { clamp01(score * reliability).min(0.035) }
                    else { clamp01(score * reliability) },
                implicit_only,
                explicit_exact_contacts: candidate_contacts.iter()
                    .filter(|c| c.2 && explicit_ids.contains(&c.0)).count(),
                explicit_semantic_contacts: candidate_contacts.iter()
                    .filter(|c| !c.2 && explicit_ids.contains(&c.0)).count(),
                has_explicit_focus: explicit_max > 0.0,
                contacted_seeds: contacted,
                exact_contacts: exact,
                semantic_contacts: contacted.saturating_sub(exact),
                mean_closure,
            }
        })
        .collect()
}

#[derive(Clone)]
struct ScoredWork {
    curve: Curve,
    geometry: GeometryOutput,
    topology: TopologyOutput,
    observables: ObservableOutput,
    pure_score: f64,
    field_score: f64,
    field_resonance_bonus: f64,
    graph_score: f64,
    direct_evidence: f64,
    role: String,
    anchor: AnchorOutput,
    v2_bonus: f64,
    gated_bonus: f64,
    path_bonus: f64,
    anchor_bonus: f64,
    final_score: f64,
    ranking_score: f64,
}

impl ScoredWork {
    fn settle_budget(&mut self, gate: f64, cap: f64, proxy: f64) -> (f64, f64) {
        let remaining = positive(cap - self.path_bonus);
        let requested = self.v2_bonus * gate;
        let previous = requested.min(remaining);
        self.gated_bonus = wormhole::merge_graph_budget(previous, proxy, cap, remaining);
        self.final_score = clamp01(self.pure_score + self.path_bonus + self.gated_bonus + self.anchor_bonus);
        self.ranking_score = self.final_score;
        (requested, previous)
    }

    fn score_clip(&self) -> f64 {
        positive(self.pure_score + self.path_bonus + self.gated_bonus + self.anchor_bonus - self.final_score)
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct QueryMorphology {
    atomic_weight: f64,
    propositional_weight: f64,
    narrative_weight: f64,
    confidence: f64,
    effective_depth: f64,
    depth_variance: f64,
    energy_concentration: f64,
    shallow_energy_ratio: f64,
    forward_flow_ratio: f64,
    same_level_flow_ratio: f64,
    chainness: f64,
    branching: f64,
    merging: f64,
    growth_persistence: f64,
    dominant_mode: String,
}

fn compute_query_morphology(input: &NativeInput) -> QueryMorphology {
    let nodes = &input.query_state.river_nodes;
    let edges = &input.query_state.river_edges;
    let node_count = nodes.len();
    let edge_count = edges.len();
    let hop_by_id: HashMap<i64, usize> = nodes
        .iter()
        .map(|node| (node.id, node.hop.max(0) as usize))
        .collect();
    let maximum_hop = hop_by_id.values().copied().max().unwrap_or(0);

    let energies: Vec<f64> = nodes
        .iter()
        .map(|node| {
            positive(if node.normalized_energy != 0.0 {
                node.normalized_energy
            } else {
                node.energy
            })
        })
        .collect();
    let total_energy: f64 = energies.iter().sum();
    let weighted_hop = if total_energy > 1e-12 {
        nodes
            .iter()
            .zip(&energies)
            .map(|(node, energy)| node.hop.max(0) as f64 * energy)
            .sum::<f64>()
            / total_energy
    } else {
        0.0
    };
    let hop_variance = if total_energy > 1e-12 {
        nodes
            .iter()
            .zip(&energies)
            .map(|(node, energy)| energy * (node.hop.max(0) as f64 - weighted_hop).powi(2))
            .sum::<f64>()
            / total_energy
    } else {
        0.0
    };
    let effective_depth = clamp01(1.0 - (-weighted_hop / 1.75).exp());
    let depth_variance = clamp01(1.0 - (-hop_variance.sqrt() / 1.5).exp());
    let shallow_energy_ratio = if total_energy > 1e-12 {
        nodes
            .iter()
            .zip(&energies)
            .filter(|(node, _)| node.hop <= 1)
            .map(|(_, energy)| *energy)
            .sum::<f64>()
            / total_energy
    } else {
        1.0
    };

    let raw_hhi = if total_energy > 1e-12 {
        energies
            .iter()
            .map(|energy| (energy / total_energy).powi(2))
            .sum::<f64>()
    } else {
        1.0
    };
    let uniform_hhi = 1.0 / node_count.max(1) as f64;
    let energy_concentration = if node_count > 1 {
        clamp01((raw_hhi - uniform_hhi) / (1.0 - uniform_hhi))
    } else {
        1.0
    };

    let mut inbound_degree: HashMap<i64, usize> = HashMap::new();
    let mut outbound_degree: HashMap<i64, usize> = HashMap::new();
    let mut total_flow = 0.0;
    let mut forward_flow = 0.0;
    let mut same_level_flow = 0.0;
    for edge in edges {
        let flow = positive(if edge.normalized_flow != 0.0 {
            edge.normalized_flow
        } else {
            edge.flow
        });
        if flow <= 0.0 {
            continue;
        }
        total_flow += flow;
        *outbound_degree.entry(edge.source_id).or_default() += 1;
        *inbound_degree.entry(edge.target_id).or_default() += 1;
        let source_hop = hop_by_id.get(&edge.source_id).copied().unwrap_or(0);
        let target_hop = hop_by_id.get(&edge.target_id).copied().unwrap_or(0);
        if target_hop > source_hop {
            forward_flow += flow;
        } else if target_hop == source_hop {
            same_level_flow += flow;
        }
    }
    let forward_flow_ratio = if total_flow > 1e-12 {
        clamp01(forward_flow / total_flow)
    } else {
        0.0
    };
    let same_level_flow_ratio = if total_flow > 1e-12 {
        clamp01(same_level_flow / total_flow)
    } else {
        0.0
    };

    let reached_nodes: Vec<i64> = nodes
        .iter()
        .filter(|node| node.hop > 0)
        .map(|node| node.id)
        .collect();
    let reached_count = reached_nodes.len().max(1) as f64;
    let chain_fit = reached_nodes
        .iter()
        .filter(|id| {
            inbound_degree.get(id).copied().unwrap_or(0) <= 1
                && outbound_degree.get(id).copied().unwrap_or(0) <= 1
        })
        .count() as f64
        / reached_count;
    let branching = clamp01(
        reached_nodes
            .iter()
            .map(|id| {
                outbound_degree
                    .get(id)
                    .copied()
                    .unwrap_or(0)
                    .saturating_sub(1)
            })
            .sum::<usize>() as f64
            / reached_count,
    );
    let merging = clamp01(
        reached_nodes
            .iter()
            .map(|id| {
                inbound_degree
                    .get(id)
                    .copied()
                    .unwrap_or(0)
                    .saturating_sub(1)
            })
            .sum::<usize>() as f64
            / reached_count,
    );
    let chainness = clamp01(
        chain_fit
            * forward_flow_ratio.sqrt()
            * (0.35 + 0.65 * effective_depth)
            * (1.0 - 0.5 * branching),
    );

    let occupied_hops: HashSet<usize> = hop_by_id.values().copied().collect();
    let level_occupancy = if maximum_hop > 0 {
        occupied_hops.len().saturating_sub(1) as f64 / maximum_hop as f64
    } else {
        0.0
    };
    let growth_persistence = clamp01(level_occupancy * effective_depth.sqrt());
    let middle_depth = clamp01(1.0 - (2.0 * effective_depth - 1.0).abs());
    let relational_complexity =
        clamp01(0.35 * same_level_flow_ratio + 0.35 * branching + 0.3 * merging);

    let sample_reliability = clamp01(
        (1.0 - (-(node_count as f64) / 8.0).exp()) * (1.0 - (-(edge_count as f64) / 8.0).exp()),
    )
    .sqrt();
    let completeness = if input.query_state.complete_observation {
        1.0
    } else {
        0.5
    };
    let confidence = clamp01(sample_reliability * completeness);

    let atomic_logit = 1.45 * shallow_energy_ratio + 0.9 * energy_concentration
        - 1.25 * effective_depth
        - 0.65 * growth_persistence
        - 0.45 * chainness;
    let propositional_logit =
        1.25 * relational_complexity + 0.7 * middle_depth + 0.35 * depth_variance
            - 0.25 * chainness;
    let narrative_logit = 1.4 * effective_depth
        + 1.15 * chainness
        + 0.8 * forward_flow_ratio
        + 0.65 * growth_persistence
        - 0.65 * branching
        - 0.3 * energy_concentration;

    const TEMPERATURE: f64 = 1.0;
    let logits = [atomic_logit, propositional_logit, narrative_logit];
    let maximum_logit = logits.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    let exponentials = logits.map(|logit| ((logit - maximum_logit) / TEMPERATURE).exp());
    let exponential_sum: f64 = exponentials.iter().sum();
    let topology_weights = exponentials.map(|value| value / exponential_sum.max(1e-12));
    let prior = [1.0 / 3.0; 3];
    let weights = [
        confidence * topology_weights[0] + (1.0 - confidence) * prior[0],
        confidence * topology_weights[1] + (1.0 - confidence) * prior[1],
        confidence * topology_weights[2] + (1.0 - confidence) * prior[2],
    ];
    let dominant_mode = if weights[0] >= weights[1] && weights[0] >= weights[2] {
        "atomic"
    } else if weights[2] >= weights[1] {
        "narrative"
    } else {
        "propositional"
    };

    QueryMorphology {
        atomic_weight: weights[0],
        propositional_weight: weights[1],
        narrative_weight: weights[2],
        confidence,
        effective_depth,
        depth_variance,
        energy_concentration,
        shallow_energy_ratio,
        forward_flow_ratio,
        same_level_flow_ratio,
        chainness,
        branching,
        merging,
        growth_persistence,
        dominant_mode: dominant_mode.to_string(),
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OmegaOutput {
    omega: f64,
    omega_edge: f64,
    omega_emerge: f64,
    omega_flow: f64,
    regime: String,
    active_edges: usize,
    seed_nodes: usize,
    reached_nodes: usize,
    emergent_nodes: usize,
    complete_observation: bool,
}

fn compute_omega(input: &NativeInput) -> OmegaOutput {
    let active_edges = input.query_state.river_edges.len();
    let seed_nodes = input
        .query_state
        .river_nodes
        .iter()
        .filter(|node| node.hop == 0)
        .count();
    let reached_nodes = input.query_state.river_nodes.len();
    let emergent_nodes = reached_nodes.saturating_sub(seed_nodes);
    let safe_seed = seed_nodes.max(1) as f64;
    let omega_edge = clamp01(active_edges as f64 / (input.config.kappa_edge * safe_seed));
    let omega_emerge = clamp01(emergent_nodes as f64 / (input.config.kappa_ratio * safe_seed));
    let flows: Vec<f64> = input
        .query_state
        .river_edges
        .iter()
        .map(|edge| positive(edge.flow))
        .filter(|value| *value > 0.0)
        .collect();
    let omega_flow = if flows.is_empty() {
        0.0
    } else if flows.len() == 1 {
        0.5
    } else {
        let total: f64 = flows.iter().sum();
        let entropy = flows
            .iter()
            .map(|flow| {
                let probability = *flow / total;
                -probability * probability.ln()
            })
            .sum::<f64>();
        clamp01(entropy / (flows.len() as f64).ln())
    };
    let geometric = (omega_edge.max(input.config.omega_epsilon)
        * omega_emerge.max(input.config.omega_epsilon)
        * omega_flow.max(input.config.omega_epsilon))
    .cbrt();
    let observation_factor = if input.query_state.complete_observation {
        1.0
    } else {
        0.5
    };
    let explained = input.calibration.explained_ratio.map(clamp01).unwrap_or(1.0);
    let omega = clamp01(geometric * observation_factor * explained);
    let regime = if omega < input.config.collapsed_threshold {
        "collapsed"
    } else if omega < input.config.sparse_threshold {
        "sparse"
    } else {
        "dense"
    };
    OmegaOutput {
        omega,
        omega_edge,
        omega_emerge,
        omega_flow,
        regime: regime.to_string(),
        active_edges,
        seed_nodes,
        reached_nodes,
        emergent_nodes,
        complete_observation: input.query_state.complete_observation,
    }
}

fn assign_v3_scores(
    work: &mut [ScoredWork],
    mode: &str,
    omega: &OmegaOutput,
    config: &NativeConfig,
) {
    for item in work.iter_mut() {
        let direct_answer = mode != "atomic"
            && item.observables.closure >= 0.55
            && item.anchor.explicit_exact_contacts > 0;
        let structural = (item.topology.matched_edge_coverage
            * item.topology.reliability
            * item.observables.closure)
            .cbrt();
        item.role = if mode == "atomic" {
            "atomic_concept"
        } else if direct_answer {
            "direct_answer"
        } else if structural >= 0.35 {
            "structural_explanation"
        } else {
            "thematic_neighbor"
        }
        .to_string();
    }

    for item in work.iter_mut() {
        // Candidate-self evidence, not exceptionalness among its peers. Roles
        // explain evidence and never allocate ranking privilege.
        let confidence = branch_confidence(&item.topology, mode);
        let direction = if item.topology.matched_edges > 0 {
            0.25 + 0.75 * item.topology.direction_score
        } else { 0.25 };
        let requested = positive(config.topology_bonus_cap) * item.graph_score
            * confidence * direction * precision_grounding(&item.topology);
        item.v2_bonus = clamp01(requested.min(positive(config.topology_bonus_cap)));
    }

    let graph_gate = omega.omega.powf(config.omega_gamma.max(0.0));

    for item in work.iter_mut() {
        // Keep anchor observations for roles and traces, never as a ranking reward.
        item.anchor_bonus = 0.0;
        if omega.omega < config.struct_role_min_omega
            && item.role == "structural_explanation"
        {
            item.role = "thematic_neighbor".to_string();
        }

        item.settle_budget(graph_gate, config.topology_bonus_cap, 0.0);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeResultItem {
    id: i64,
    chunk_id: i64,
    rank: usize,
    score: f64,
    base_score: f64,
    field_score: f64,
    field_resonance_bonus: f64,
    topology_bonus: f64,
    anchor_bonus: f64,
    path_bonus: f64,
    graph_bonus: f64,
    score_clipping: f64,
    role: String,
    omega: f64,
    river_regime: String,
    matched_tags: Vec<String>,
    core_tags_matched: Vec<String>,
    candidate_sources: Vec<String>,
    original_score: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    topology_v3: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    relative_topology: Option<TopologyOutput>,
    #[serde(skip_serializing_if = "Option::is_none")]
    geometry: Option<GeometryOutput>,
    #[serde(skip_serializing_if = "Option::is_none")]
    observables: Option<ObservableOutput>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeDiagnostics {
    backend: String,
    offered_candidates: usize,
    projected_candidates: usize,
    selected_candidates: usize,
    ranked_candidates: usize,
    returned_candidates: usize,
    rayon_threads: usize,
    artifact_nodes: usize,
    artifact_edges: usize,
    load_ms: f64,
    compute_ms: f64,
    total_ms: f64,
    chunk_sql_batches: usize,
    file_tag_sql_batches: usize,
    query_tag_sql_batches: usize,
    candidate_tag_vector_sql_batches: usize,
    candidate_tag_vector_fetched_nodes: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeOutput {
    fix_generation: u32,
    fix_candidate_id: Option<String>,
    schema: String,
    algorithm_version: String,
    artifact_sig: String,
    query_id: Option<String>,
    omega: OmegaOutput,
    query_mode: String,
    query_morphology: QueryMorphology,
    results: Vec<NativeResultItem>,
    diagnostics: NativeDiagnostics,
    parameters: Value,
}

pub(crate) fn run_native(
    runtime: &MemoRuntime,
    db_path: &str,
    artifact_sig: &str,
    input_json: &str,
) -> std::result::Result<String, String> {
    let _publication_guard = crate::publication_gate::acquire_read(db_path, &[String::from("*")])?;
    crate::storage::with_registered_read_transaction(db_path, |connection| {
        run_native_with_connection(runtime, connection, artifact_sig, input_json)
    })
}

pub(crate) fn run_native_with_connection(
    runtime: &MemoRuntime,
    connection: &Connection,
    artifact_sig: &str,
    input_json: &str,
) -> std::result::Result<String, String> {
    run_native_with_observation(runtime, connection, artifact_sig, input_json, None)
}

pub(crate) fn run_native_with_observation(
    runtime: &MemoRuntime,
    connection: &Connection,
    artifact_sig: &str,
    input_json: &str,
    observation: Option<&Arc<MemoQueryObservation>>,
) -> std::result::Result<String, String> {
    let total_started = Instant::now();
    let mut input: NativeInput = serde_json::from_str(input_json)
        .map_err(|error| format!("invalid RiverMemo native input JSON: {}", error))?;
    input.config.differentia_mixing_cap = clamp01(input.config.differentia_mixing_cap);
    input.config.field_resonance_cap = clamp01(input.config.field_resonance_cap);
    let mut tag_vectors = TagVectorPool::new();
    let mut pinned_artifact = None;
    let mut pinned_observation = None;
    if let Some(handle) = input.observation_handle.as_deref() {
        let cached = match observation {
            Some(value) if value.artifact_sig == artifact_sig => value.clone(),
            Some(_) => return Err("memo query observation artifact signature mismatch".into()),
            None => runtime.get_query_observation(handle, artifact_sig)?,
        };
        if cached.database_generation != crate::storage::read_generation(connection)? {
            return Err("MEMO_OBSERVATION_STALE: database changed during Memo request".into());
        }
        pinned_artifact = Some(cached.artifact.clone());
        tag_vectors.extend(cached.tag_vectors.iter().map(|(id, vector)| (*id, vector.clone())));
        input.calibration = cached.calibration.clone();
        input.query.vector = cached.original_query_vector.as_ref().clone();
        input.denoised_vector = cached.enhanced_query_vector.as_ref().clone();
        input.local_vector = cached.local_vector.as_ref().clone();
        input.transfer_vector = cached.transfer_vector.as_ref().clone();
        input.query_state.source_field = cached.observation.source_field.clone();
        input.query_state.local_field = cached.local_field.as_ref().clone();
        input.query_state.transfer_field = cached.transfer_field.as_ref().clone();
        input.query_state.local_domain_ids = cached.local_domain_ids.as_ref().clone();
        input.query_state.transfer_domain_ids = cached.transfer_domain_ids.as_ref().clone();
        input.query_state.river_nodes = cached
            .observation
            .nodes
            .iter()
            .map(|node| RiverNode {
                id: node.id,
                energy: node.energy,
                normalized_energy: node.normalized_energy,
                hop: node.hop as i64,
            })
            .collect();
        input.query_state.river_edges = cached
            .observation
            .edges
            .iter()
            .map(|edge| RiverEdge {
                source_id: edge.source_id,
                target_id: edge.target_id,
                flow: edge.flow,
                normalized_flow: edge.normalized_flow,
                wormhole: edge.wormhole,
                immediate_return: edge.immediate_return,
            })
            .collect();
        input.query_state.field_provenance = cached
            .observation
            .nodes
            .iter()
            .map(|node| SourceProvenance {
                id: node.id,
                hop: node.hop as i64,
                source_type: node.source_type.clone(),
            })
            .collect();
        input.query_state.complete_observation = !cached.observation.source_field.is_empty();
        if input.query_state.query_id.is_none() {
            input.query_state.query_id = cached.observation.query_id.clone();
        }
        pinned_observation=Some(cached);
    }
    // Keep the Arc owner alive before taking its request-local load lock.
    let mut readout_vectors=pinned_observation.as_ref().map(|cached|
        cached.readout_vectors.lock().map_err(|e|e.to_string())).transpose()?;
    if let Some(pool)=readout_vectors.as_ref() {
        tag_vectors.extend(pool.iter().map(|(&id,v)|(id,v.clone())));
    }
    let dimension = input.dimension;
    if input.query.vector.len() != dimension
        || input.denoised_vector.len() != dimension
        || input.local_vector.len() != dimension
        || input.transfer_vector.len() != dimension
    {
        return Err(format!(
            "RiverMemo native vector dimension mismatch: expected {}",
            dimension
        ));
    }

    let load_started = Instant::now();
    let artifact = if let Some(artifact) = pinned_artifact {
        validate_artifact_with_connection(connection, artifact_sig)?;
        artifact
    } else {
        load_artifact_with_connection(runtime, connection, artifact_sig)?
    };
    let curve_load = load_curves(connection, &input.candidates, dimension)?;
    let mut curves = curve_load.curves;
    // 显式空集合也意味着无权限；必须在候选归一化和统计前移除越权项。
    let allowed: Option<HashSet<i64>> = input.allowed_file_ids.as_ref()
        .map(|ids| ids.iter().copied().collect());
    if let Some(scope) = &allowed {
        curves.retain(|curve| scope.contains(&curve.file_id));
    }
    let original_score_by_id: HashMap<i64, f64> = input
        .candidates
        .iter()
        .map(|candidate| {
            (
                candidate.id,
                if candidate.score != 0.0 {
                    candidate.score
                } else if candidate.hybrid_score != 0.0 {
                    candidate.hybrid_score
                } else {
                    candidate.vector_score
                },
            )
        })
        .collect();
    let local_domain: HashSet<i64> = input.query_state.local_domain_ids.iter().copied().collect();
    // Anchor hits count only Tags with a loadable vector, as when every candidate
    // Tag was loaded up front, so the local-domain Tags are checked now; the
    // other Tags are read only for the curves that survive selection.
    let file_tags = |curve: &Curve| curve_load.relations.get(&curve.file_id).into_iter().flatten();
    let domain_tag_ids: Vec<i64> = curves.iter().flat_map(file_tags)
        .map(|relation| relation.0).filter(|id| local_domain.contains(id)).collect();
    let domain_stats = ensure_tag_vectors_loaded(connection, &mut tag_vectors, &domain_tag_ids, dimension)?;
    compute_anchor_scores(&mut curves, |curve| file_tags(curve)
        .filter(|relation| local_domain.contains(&relation.0) && tag_vectors.contains_key(&relation.0))
        .count());
    curves.par_iter_mut().for_each(|curve| {
        curve.query_score = cosine(&input.query.vector, &curve.chunk_vector);
        curve.denoised_score = cosine(&input.denoised_vector, &curve.chunk_vector);
        curve.local_score = cosine(&input.local_vector, &curve.chunk_vector);
        curve.transfer_score = cosine(&input.transfer_vector, &curve.chunk_vector);
    });
    let projected_count = curves.len();
    let mut curves = select_superset(curves, &input.config);
    let selected_tag_ids: Vec<i64> = curves.iter().flat_map(file_tags).map(|relation| relation.0).collect();
    let selected_stats = ensure_tag_vectors_loaded(connection, &mut tag_vectors, &selected_tag_ids, dimension)?;
    attach_tags(&mut curves, &curve_load.relations, &tag_vectors);
    let selected_count = curves.len();

    let workspace = FieldWorkspace {
        local: normalize_field(&input.query_state.local_field),
        transfer: normalize_field(&input.query_state.transfer_field),
        local_domain,
        transfer_domain: input
            .query_state
            .transfer_domain_ids
            .iter()
            .copied()
            .collect(),
        source_ids: input
            .query_state
            .source_field
            .iter()
            .map(|entry| entry.0)
            .collect(),
        active_edges: input.query_state.river_edges.iter().filter_map(|edge| {
            // Query support is conditioned on an observed, real transport edge.
            let flow = clamp01(if edge.normalized_flow != 0.0 {
                edge.normalized_flow
            } else { edge.flow });
            (flow >= input.config.minimum_river_edge_flow
                && artifact.edge_weight(edge.source_id, edge.target_id) > 0.0)
                .then_some(((edge.source_id, edge.target_id), flow))
        }).collect(),
    };
    let direct_ids: Vec<i64> = input
        .query_state
        .field_provenance
        .iter()
        .filter(|entry| {
            entry.hop == 0 && matches!(entry.source_type.as_str(), "core" | "lexical_seed" | "seed")
        })
        .map(|entry| entry.id)
        .collect();
    let fallback_anchor = direct_ids.is_empty();
    let anchor_ids: HashSet<i64> = if fallback_anchor {
        input
            .query_state
            .source_field
            .iter()
            .map(|entry| entry.0)
            .collect()
    } else {
        direct_ids.into_iter().collect()
    };
    let mut seeds: Vec<(i64, f64)> = input
        .query_state
        .source_field
        .iter()
        .filter(|entry| anchor_ids.contains(&entry.0) && entry.1 > 0.0)
        .copied()
        .collect();

    let maximum_seed = seeds.iter().map(|s| s.1).fold(0.0, f64::max);
    let core_ids: HashSet<i64> = input.query_state.field_provenance.iter()
        .filter(|p| p.hop == 0 && matches!(p.source_type.as_str(), "core" | "lexical_seed"))
        .map(|p| p.id).collect();
    seeds.retain(|s| s.1 >= maximum_seed * 0.2 || core_ids.contains(&s.0));

    // Query River 节点和 Direct Anchor/Seed 共享一次分块 Tag 向量读取。
    // 同一 ID 同时属于河网和锚点时只读取、解码并存储一次。
    let mut requested_tag_ids: Vec<i64> = input
        .query_state
        .river_nodes
        .iter()
        .map(|node| node.id)
        .collect();
    requested_tag_ids.extend(seeds.iter().map(|seed| seed.0));
    requested_tag_ids.extend(input.query_state.river_edges.iter()
        .filter(|edge| edge.wormhole).map(|edge| edge.target_id));
    let query_stats = ensure_tag_vectors_loaded(
        connection, &mut tag_vectors, &requested_tag_ids, dimension)?;
    if let Some(pool)=readout_vectors.as_mut() {
        let initial=&pinned_observation.as_ref().unwrap().tag_vectors;
        pool.extend(tag_vectors.iter().filter(|(id,_)|!initial.contains_key(id))
            .map(|(&id,v)|(id,v.clone())));
    }
    drop(readout_vectors);
    let query_tag_sql_batches = query_stats.sql_batches;
    let query_and_seed_tag_vectors = tag_vectors;
    let chart = route_omega::prepare(&input, &query_and_seed_tag_vectors, &artifact);
    let load_ms = load_started.elapsed().as_secs_f64() * 1000.0;

    let compute_started = Instant::now();
    let release = match &pinned_observation {
        Some(obs) => obs.release.clone(),
        None => runtime.releases.pin(connection,artifact_sig,dimension)?,
    };
    let fix = &release.index;
    let morphology = compute_query_morphology(&input);
    let cosines = CosineCache::build(
        &curves,
        &input.query.vector,
        input.query_state.river_nodes.iter().map(|node| node.id)
            .chain(seeds.iter().map(|seed| seed.0))
            .chain(input.calibration.superseded_ids.iter().copied()),
        &query_and_seed_tag_vectors,
    );

    // Indexed parallel results preserve curve order; rewards do not depend on peers.
    let anchor_results = compute_anchors(
        &curves,
        &seeds,
        &query_and_seed_tag_vectors,
        &artifact,
        &input.config,
        fallback_anchor,
        &cosines,
        &core_ids,
    );
    let core_tag_names: HashSet<String> = input
        .query_state
        .field_provenance
        .iter()
        .filter(|entry| entry.source_type == "core")
        .filter_map(|entry| {
            curves
                .iter()
                .flat_map(|curve| curve.tags.iter())
                .find(|tag| tag.id == entry.id)
                .map(|tag| tag.name.to_lowercase())
        })
        .collect();

    let focus_targets = exact_focus_targets(&input, &workspace.active_edges);
    let omega = compute_omega(&input);
    let path_gate = if omega.omega > 0.0 {
        omega.omega.powf(input.config.omega_gamma.max(0.0))
    } else { 0.0 };
    let mut work: Vec<ScoredWork> = curves
        .into_par_iter()
        .zip(anchor_results.into_par_iter())
        .map(|(curve, anchor)| {
            let geometry = evaluate_path(&curve, &workspace, &artifact, &input.config);
            let topology = evaluate_topology(
                &curve, &input, &artifact, &query_and_seed_tag_vectors, &cosines,
            );
            let visible = true; // 越权候选已在进入候选池前删除。
            let mut observables =
                evaluate_observables(&curve, &geometry, &input, &workspace, visible, &cosines,
                    &query_and_seed_tag_vectors);
            if !fix.is_empty() && observables.genus.limiting.is_some() {
                observables.genus.capture_counter(fix, &curve.tags, input.calibration.exact_focus_id);
                let mut combined = GenusEvidence::default().limiting;
                for &id in &input.calibration.superseded_ids {
                    let Some(mut p) = genus_for_parents(&curve,&input,&query_and_seed_tag_vectors,&cosines,&[id]).limiting else { continue };
                    let parent = &query_and_seed_tag_vectors[&id];
                    if let Some(e)=fix.best(curve.tags.iter().map(|tag|tag.id),p.3,|t,v|if id==t {1.0} else {cosine(parent,v)}) {
                        p.3=e.affinity;
                        observables.genus.fix.push((id,e));
                    }
                    combined=Some(match combined {Some(old) if old.3<=p.3=>old,_=>p});
                }
                observables.genus.limiting=combined;
            }
            if observables.genus.limiting.is_some() && !focus_targets.is_empty() {
                observables.genus.exact_focus_target = curve.tags.iter()
                    .find(|tag| focus_targets.contains(&tag.id)).map(|tag| tag.id);
            }
            let measured = chart.vector.as_ref().map_or(curve.query_score, |q| cosine(q, &curve.chunk_vector));
            let (semantic_base, field_score, field_resonance_bonus) =
                gated_field_resonance(&curve, &input, observables.field_support, &observables.genus, measured);
            let topology_raw = clamp01(
                0.625 * geometry.path_quality
                    + 0.375
                        * clamp01(
                            0.35 * observables.local_coverage
                                + 0.25 * observables.transfer_coverage
                                + 0.25 * clamp01(observables.local_potential)
                                + 0.15 * clamp01(observables.transfer_potential),
                        ),
            );
            let path_reliability =
                clamp01(geometry.path_quality / input.config.topology_path_saturation.max(1e-6));
            let topology_reliability = (path_reliability * observables.query_chunk_score).sqrt();
            let topology_bonus =
                input.config.topology_bonus_cap * topology_raw * topology_reliability;
            let pure_score = semantic_base;
            let path_bonus = topology_bonus.min(input.config.topology_bonus_cap) * path_gate;
            let atomic_score = 0.75 * topology.node_graph_score + 0.25 * topology.edge_graph_score;
            let propositional_score =
                0.25 * topology.node_graph_score + 0.75 * topology.edge_graph_score;
            let narrative_score =
                0.15 * topology.node_graph_score + 0.85 * topology.edge_graph_score;
            let graph_score = clamp01(
                morphology.atomic_weight * atomic_score
                    + morphology.propositional_weight * propositional_score
                    + morphology.narrative_weight * narrative_score,
            );
            ScoredWork {
                curve,
                geometry,
                topology,
                direct_evidence: observables.semantic_boundary_score.max(observables.direct),
                observables,
                pure_score,
                field_score,
                field_resonance_bonus,
                graph_score,
                role: String::new(),
                anchor,
                v2_bonus: 0.0,
                gated_bonus: 0.0,
                path_bonus,
                anchor_bonus: 0.0,
                final_score: 0.0,
                ranking_score: 0.0,
            }
        })
        .collect();

    let mode = morphology.dominant_mode.as_str();
    assign_v3_scores(&mut work, mode, &omega, &input.config);
    work.sort_by(|left, right| {
        right
            .final_score
            .partial_cmp(&left.final_score)
            .unwrap_or(Ordering::Equal)
            .then_with(|| {
                right
                    .curve
                    .union_score
                    .partial_cmp(&left.curve.union_score)
                    .unwrap_or(Ordering::Equal)
            })
            .then_with(|| left.curve.union_rank.cmp(&right.curve.union_rank))
    });
    let wormhole_traces = wormhole::apply_ordinary_proxy(&mut work, &input, &omega, &artifact);
    // Stable sort retains the complete baseline comparator for equal fusion scores.
    work.sort_by(|a, b| b.ranking_score.total_cmp(&a.ranking_score));
    let ranked_count = work.len();

    let results: Vec<NativeResultItem> = work
        .into_iter()
        .take(input.top_k.max(1))
        .enumerate()
        .map(|(index, item)| {
            // Same set as before, listed in curve order instead of hash order.
            let mut seen_names = HashSet::new();
            let matched_tags: Vec<String> = item
                .curve
                .tags
                .iter()
                .filter(|tag| seen_names.insert(tag.name.as_str()))
                .map(|tag| tag.name.clone())
                .collect();
            let core_tags_matched = matched_tags
                .iter()
                .filter(|name| core_tag_names.contains(&name.to_lowercase()))
                .cloned()
                .collect();
            let topology_v3 = if input.include_trace {
                let measured = chart.vector.as_ref().map_or(item.curve.query_score, |q| cosine(q, &item.curve.chunk_vector));
                Some(serde_json::json!({
                    "mode": "conservative_candidate_self_topology_v2.2",
                    "branchNodeCoverage": clamp01(item.topology.matched_node_coverage / 0.35),
                    "branchEdgeCoverage": clamp01(item.topology.matched_edge_coverage / 0.20),
                    "branchCoverage": branch_coverage(&item.topology, mode),
                    "branchConfidence": branch_confidence(&item.topology, mode),
                    "strongestNodeMatchQuality": item.topology.strongest_node_match_quality,
                    "precisionGrounding": precision_grounding(&item.topology),
                    "fieldSupport": item.observables.field_support,
                    "fieldResonanceBeforeSupport": gated_field_resonance(&item.curve, &input, 1.0, &item.observables.genus, measured).2,
                    "queryScore": clamp01(item.curve.query_score),

                    "fieldScore": item.field_score,
                    "fieldResonanceBonus": item.field_resonance_bonus,
                    "directEvidence": item.direct_evidence,
                    "omega": omega.omega,
                    "regime": omega.regime,
                    "omegaEdge": omega.omega_edge,
                    "omegaEmerge": omega.omega_emerge,
                    "omegaFlow": omega.omega_flow,
                    "omegaGamma": input.config.omega_gamma,
                    "graphGate": omega.omega.powf(input.config.omega_gamma.max(0.0)),
                    "v2Bonus": item.v2_bonus,
                    "gatedV2Bonus": item.gated_bonus,
                    "anchorScore": item.anchor.score,
                    "anchorReliability": item.anchor.reliability,
                    "anchorStrength": item.anchor.strength,
                    "implicitOnlyAnchor": item.anchor.implicit_only,
                    "explicitExactContacts": item.anchor.explicit_exact_contacts,
                    "explicitSemanticContacts": item.anchor.explicit_semantic_contacts,
                    "hasExplicitFocus": item.anchor.has_explicit_focus,
                    "anchorBonus": item.anchor_bonus,
                    "contactedSeeds": item.anchor.contacted_seeds,
                    "exactContacts": item.anchor.exact_contacts,
                    "semanticContacts": item.anchor.semantic_contacts,
                    "meanClosure": item.anchor.mean_closure,
                    "role": item.role,
                    "pureScore": item.pure_score,
                    "pathBonus": item.path_bonus,
                    "graphBonus": item.gated_bonus,
                    "requestedGraphBonus": item.v2_bonus * omega.omega.powf(input.config.omega_gamma.max(0.0)),
                    "finalScore": item.final_score,
                    "nativeBackend": "rust-rayon"
                })).map(|mut trace| {
                    trace["transportedQueryScore"] = Value::from(clamp01(measured));
                    let genus = &item.observables.genus;
                    if input.link_lab && genus.limiting.is_some() {
                        let axes: Vec<_> = input.calibration.superseded_ids.iter().filter_map(|&id| {
                            let raw = genus_for_parents(&item.curve,&input,&query_and_seed_tag_vectors,&cosines,&[id]).limiting?.3;
                            let live = genus.fix.iter().find(|(p,_)| *p==id).map_or(raw, |(_,e)| e.affinity);
                            Some((id,raw,live))
                        }).collect();
                        trace["linkAxes"] = serde_json::json!(axes);
                        trace["linkTagIds"] = serde_json::json!(item.curve.tags.iter().map(|t|t.id).collect::<Vec<_>>());
                    }
                    trace["genusGate"] = serde_json::json!(genus.limiting.map(|_| genus.gate()));
                    trace["genusGateBeforeFocus"] = serde_json::json!(genus.limiting.map(|_| genus.base_gate()));
                    if let Some(c) = genus.counter {
                        trace["fixCounter"] = serde_json::json!(c);
                        trace["genusGateBeforeCounter"] = serde_json::json!(genus.before_counter());
                    }
                    trace["genusExactFocusTargetId"] = serde_json::json!(genus.exact_focus_target);
                    trace["genusMissingParentId"] = serde_json::json!(genus.missing_parent);
                    if !genus.fix.is_empty() {trace["fixWitnesses"]=serde_json::json!(genus.fix);}
                    trace["genusEvidence"] = serde_json::json!(genus.limiting.map(|(id, body, best, affinity)| {
                        serde_json::json!({"parentId": id, "bodyCosine": body, "affinity": affinity,
                            "bestTagId": best.map(|(i,_)| item.curve.tags[i].id),
                            "bestTagName": best.map(|(i,_)| item.curve.tags[i].name.as_str()),
                            "bestTagCosine": best.map(|(_,s)| s)})
                    }));
                    trace["differentiaScore"] = if input.calibration.differentia_vector.is_empty() {
                        Value::Null
                    } else {
                        serde_json::json!(cosine(&input.calibration.differentia_vector, &item.curve.chunk_vector))
                    };
                    trace["wormholeUnified"] = wormhole_traces
                        .get(&item.curve.id).cloned().unwrap_or(Value::Null);
                    trace
                })
            } else {
                None
            };
            NativeResultItem {
                id: item.curve.id,
                chunk_id: item.curve.id,
                rank: index + 1,
                score: item.final_score,
                base_score: item.pure_score,
                field_score: item.field_score,
                field_resonance_bonus: item.field_resonance_bonus,
                topology_bonus: item.path_bonus + item.gated_bonus,
                anchor_bonus: item.anchor_bonus,
                path_bonus: item.path_bonus,
                graph_bonus: item.gated_bonus,
                score_clipping: item.score_clip(),
                role: item.role,
                omega: omega.omega,
                river_regime: omega.regime.clone(),
                matched_tags,
                core_tags_matched,
                candidate_sources: item.curve.sources,
                original_score: original_score_by_id
                    .get(&item.curve.id)
                    .copied()
                    .unwrap_or(0.0),
                topology_v3,
                relative_topology: input.include_trace.then_some(item.topology),
                geometry: input.include_trace.then_some(item.geometry),
                observables: input.include_trace.then_some(item.observables),
            }
        })
        .collect();
    let compute_ms = compute_started.elapsed().as_secs_f64() * 1000.0;

    let retired_controls = [
        "conditionalBandwidth", "conditionalClosureBandwidth", "conditionalDirectBandwidth",
        "minimumPeers", "minimumEffectivePeers", "innovationConfidenceZ", "innovationScale",
        "anchorActivationZ", "anchorFrontierContrast", "anchorFrontierAbsFloor",
        "reliabilitySeedSaturation", "anchorBonusCap", "anchorActivationFloor", "anchorSaturation",
    ];
    let mut output = NativeOutput {
        fix_generation: release.generation,
        fix_candidate_id: release.id.clone(),
        schema: RESULT_SCHEMA.to_string(),
        algorithm_version: ALGORITHM_VERSION.to_string(),
        artifact_sig: artifact_sig.to_string(),
        query_id: input.query_state.query_id.clone(),
        omega,
        query_mode: mode.to_string(),
        query_morphology: morphology,
        diagnostics: NativeDiagnostics {
            backend: "rust-rayon-sqlite".to_string(),
            offered_candidates: input.candidates.len(),
            projected_candidates: projected_count,
            selected_candidates: selected_count,
            ranked_candidates: ranked_count,
            returned_candidates: results.len(),
            rayon_threads: rayon::current_num_threads(),
            artifact_nodes: artifact.node_ids.len(),
            artifact_edges: artifact.targets.len(),
            load_ms,
            compute_ms,
            total_ms: total_started.elapsed().as_secs_f64() * 1000.0,
            chunk_sql_batches: curve_load.chunk_sql_batches,
            file_tag_sql_batches: curve_load.file_tag_sql_batches,
            query_tag_sql_batches,
            candidate_tag_vector_sql_batches: domain_stats.sql_batches + selected_stats.sql_batches,
            candidate_tag_vector_fetched_nodes: domain_stats.fetched_nodes + selected_stats.fetched_nodes,
        },
        results,
        parameters: serde_json::json!({
            "parsedConfig": input.config,
            "wormholeGateMode": "directed-ordinary-neighbourhood-v1",
            "wormholeEvidenceScope": "request-observation-and-published-csr; no-witness-sql",
            "wormholeGate": chart.routes,
            "wormholeEligibleRoutes": chart.routes.len(),
            "wormholeAcceptedRoutes": usize::from(chart.selected.is_some()),
            "selectedChartSourceTargetOmegaAngle": chart.selected,
            "selectedChartParticipation": chart.amplitude,
            "selectedChartDeflectionRad": chart.selected.zip(chart.amplitude)
                .map(|((_,_,_,theta),h)| chart_rotation::deflection(theta,h)),
            "wormholeScoring": "common-query-rotation; no-special-bonus; rankingScore=finalScore",
            "queryCalibration": {
                "supersededIds": input.calibration.superseded_ids,
                "differentiaConfidence": input.calibration.differentia_confidence,
                "explainedRatio": input.calibration.explained_ratio,
                "differentiaMixingCap": input.config.differentia_mixing_cap
            },
            "wormholeWeightReference": "positive observed non-return flow to first-hop targets of same explicit source",
            "baselineAlgorithm": "rivermemo.conservative-topology-v2.2",
            "fieldResonanceCap": input.config.field_resonance_cap,
            "fieldSupportPotentialSaturation": 0.02,
            "fieldSupportCoverageSaturation": 0.5,
            "fieldSupportTailCap": 0.1,
            "fieldSupportSemanticThreshold": 0.82,
            "fieldSupportSemanticDiscount": 0.75,
            "fieldSupportIntentThreshold": 0.72,
            "fieldSupportIntentFloor": 0.35,
            "implicitContactDiscount": 0.35,
            "implicitStrengthCap": 0.035,
            "weakSemanticPivot": 0.65,
            "span2Discount": 0.7,
            "globalOnlyPathGain": 0.5,
            "unsupportedTagAllowance": 6,
            "unsupportedTagScale": 16,
            "branchNodeSaturation": 0.35,
            "branchEdgeSaturation": 0.20,
            "branchEdgeWeight": 0.70,
            "branchNodeWeight": 0.30,
            "branchNodeOnlyWeight": 0.35,
            "softMatchQualityThreshold": 0.65,
            "softMatchDiscount": 0.65,
            "graphConfidence": "sqrt(branchCoverage*meanClosure*nodeAlignmentScore)",
            "graphReward": "candidate-self-no-role-multiplier",
            "retiredControls": retired_controls
        }),
    };
    output.parameters["anchorReward"] = Value::from("retired-zero-unified-field");
    output.parameters["queryCalibration"]["genusGateMode"] =
        Value::from("min-parent-max-body-tag-ramp-0.50-0.72+single-parent-exact-focus-one-hop");
    output.parameters["queryCalibration"]["exactFocusId"] = serde_json::json!(input.calibration.exact_focus_id);
    serde_json::to_string(&output)
        .map_err(|error| format!("encode RiverMemo native output failed: {}", error))
}

pub struct RiverMemoTopologyV3Task {
    runtime: Arc<MemoRuntime>,
    db_path: String,
    artifact_sig: String,
    input_json: String,
}

impl Task for RiverMemoTopologyV3Task {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        run_native(
            &self.runtime,
            &self.db_path,
            &self.artifact_sig,
            &self.input_json,
        )
        .map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

pub(crate) fn rerank_with_runtime(
    lifecycle: &Arc<crate::task_lifecycle::TaskLifecycle>,
    runtime: Arc<MemoRuntime>,
    db_path: String,
    artifact_sig: String,
    input_json: String,
) -> AsyncTask<crate::task_lifecycle::TrackedTask<RiverMemoTopologyV3Task>> {
    AsyncTask::new(crate::task_lifecycle::TrackedTask::new(lifecycle, RiverMemoTopologyV3Task {
        runtime,
        db_path,
        artifact_sig,
        input_json,
    }))
}


#[cfg(test)]
mod provenance_codec_tests {
    use super::*;

    #[test]
    fn compact_and_legacy_contributions_have_identical_meaning() {
        assert_eq!(decode_provenance_row(&serde_json::json!([7, 0.35])),
            decode_provenance_row(&serde_json::json!([7, "diary", "path", 0.35])));
        assert_eq!(decode_provenance_row(&serde_json::json!([7, 0.35])), Some((7, 0.35)));
        for invalid in [serde_json::json!([7]), serde_json::json!([7, "x"]),
            serde_json::json!([0, 0.3]), serde_json::json!([7, -0.3])] {
            assert!(decode_provenance_row(&invalid).is_none());
        }
    }
}

#[cfg(test)]
mod validation_index_regression_tests {
    use super::*;

    const CONFLICT: &str = "KNOWLEDGE_STORE_DERIVED_DEPENDENCY_CONFLICT: Memo artifact is incompatible (format, missing dependencies or version rollback)";

    fn fixture() -> (Connection, MemoRuntime) {
        let connection = Connection::open_in_memory().unwrap();
        connection.execute_batch(
            "CREATE TABLE rivermemo_artifacts(
                artifact_sig TEXT PRIMARY KEY, schema_version TEXT, algorithm_version TEXT,
                payload_codec TEXT, payload_checksum TEXT, payload BLOB, status TEXT);
             CREATE TABLE kbm_artifact_dependencies(
                artifact_sig TEXT, dependency_key TEXT, dependency_version TEXT,
                PRIMARY KEY(artifact_sig,dependency_key));
             CREATE TABLE kbm_runtime_meta(key TEXT PRIMARY KEY,value TEXT);
             CREATE INDEX IF NOT EXISTS idx_rivermemo_validation
                ON rivermemo_artifacts(artifact_sig,status,algorithm_version,schema_version);
             INSERT INTO rivermemo_artifacts VALUES(
                'fixture','rivermemo-persisted-artifact-v2','memo.native-artifact-v2-binary',
                'bad-codec','checksum',zeroblob(1048576),'ready');
             INSERT INTO kbm_artifact_dependencies VALUES
                ('fixture','memo_tag_facts','7'),('fixture','derived_geometry','11');
             INSERT INTO kbm_runtime_meta VALUES ('memo_tag_facts','7'),('derived_geometry','11');"
        ).unwrap();
        let runtime = MemoRuntime::new();
        runtime.publish("fixture", Arc::new(NativeArtifact::default())).unwrap();
        (connection, runtime)
    }

    #[test]
    fn every_validation_branch_keeps_exact_errors_on_warm_and_cold_assets() {
        let cases = [
            ("ready", "", "fixture", true),
            ("missing asset", "DELETE FROM rivermemo_artifacts", "fixture", false),
            ("wrong signature", "", "absent", false),
            ("pending", "UPDATE rivermemo_artifacts SET status='building'", "fixture", false),
            ("failed", "UPDATE rivermemo_artifacts SET status='failed'", "fixture", false),
            ("algorithm", "UPDATE rivermemo_artifacts SET algorithm_version='old'", "fixture", false),
            ("schema", "UPDATE rivermemo_artifacts SET schema_version='old'", "fixture", false),
            ("missing dependency", "DELETE FROM kbm_artifact_dependencies WHERE dependency_key='memo_tag_facts'", "fixture", false),
            ("extra dependency", "INSERT INTO kbm_artifact_dependencies VALUES('fixture','extra','0')", "fixture", false),
            ("wrong dependency", "UPDATE kbm_artifact_dependencies SET dependency_key='other' WHERE dependency_key='memo_tag_facts'", "fixture", false),
            ("missing meta", "DELETE FROM kbm_runtime_meta WHERE key='memo_tag_facts'", "fixture", false),
            ("null meta", "UPDATE kbm_runtime_meta SET value=NULL WHERE key='derived_geometry'", "fixture", false),
            ("tag rollback", "UPDATE kbm_runtime_meta SET value='6' WHERE key='memo_tag_facts'", "fixture", false),
            ("geometry rollback", "UPDATE kbm_runtime_meta SET value='10' WHERE key='derived_geometry'", "fixture", false),
            ("advanced generations", "UPDATE kbm_runtime_meta SET value='99'", "fixture", true),
            ("numeric cast", "UPDATE kbm_runtime_meta SET value='11x' WHERE key='derived_geometry'", "fixture", true),
            ("unrelated dependency", "INSERT INTO kbm_artifact_dependencies VALUES('other','extra','0')", "fixture", true),
        ];
        for (name, mutation, signature, valid) in cases {
            for cold in [false, true] {
                let (connection, runtime) = fixture();
                connection.execute_batch(mutation).unwrap();
                if cold { runtime.clear().unwrap(); }
                let result = load_artifact_with_connection(&runtime, &connection, signature).map(|_| ());
                if !valid {
                    assert_eq!(result.unwrap_err(), CONFLICT, "{name}, cold={cold}");
                } else if cold {
                    assert_eq!(result.unwrap_err(), "unsupported RiverMemo artifact codec: bad-codec", "{name}");
                } else {
                    assert!(result.is_ok(), "{name}: {result:?}");
                }
            }
        }
        let (connection, runtime) = fixture();
        connection.execute_batch("DROP TABLE kbm_artifact_dependencies").unwrap();
        let error = load_artifact_with_connection(&runtime, &connection, "fixture").err().unwrap();
        assert_eq!(error, "Validate Memo artifact dependencies failed: no such table: kbm_artifact_dependencies");
    }

    #[test]
    fn a_database_without_the_index_falls_back_to_the_plain_query() {
        let cases = [
            ("ready", "", true),
            ("pending", "UPDATE rivermemo_artifacts SET status='building'", false),
            ("tag rollback", "UPDATE kbm_runtime_meta SET value='6' WHERE key='memo_tag_facts'", false),
        ];
        for (name, mutation, valid) in cases {
            let (connection, runtime) = fixture();
            connection.execute_batch("DROP INDEX idx_rivermemo_validation").unwrap();
            connection.execute_batch(mutation).unwrap();
            let result = load_artifact_with_connection(&runtime, &connection, "fixture").map(|_| ());
            if valid {
                assert!(result.is_ok(), "{name}: {result:?}");
            } else {
                assert_eq!(result.unwrap_err(), CONFLICT, "{name}");
            }
        }
        let (connection, runtime) = fixture();
        connection.execute_batch("DROP INDEX idx_rivermemo_validation; DROP TABLE kbm_artifact_dependencies").unwrap();
        let error = load_artifact_with_connection(&runtime, &connection, "fixture").err().unwrap();
        assert_eq!(error, "Validate Memo artifact dependencies failed: no such table: kbm_artifact_dependencies");
    }

    #[test]
    fn a_separate_connection_invalidates_an_already_cached_asset() {
        let path = std::env::temp_dir().join(format!("validation-index-{}.sqlite", std::process::id()));
        let (connection, runtime) = fixture();
        connection.execute("VACUUM INTO ?1", [path.to_str().unwrap()]).unwrap();
        let reader = Connection::open(&path).unwrap();
        let writer = Connection::open(&path).unwrap();
        assert!(load_artifact_with_connection(&runtime, &reader, "fixture").is_ok());
        writer.execute("UPDATE rivermemo_artifacts SET status='failed'", []).unwrap();
        assert_eq!(load_artifact_with_connection(&runtime, &reader, "fixture").err().unwrap(), CONFLICT);
        writer.execute("UPDATE rivermemo_artifacts SET status='ready'", []).unwrap();
        writer.execute("UPDATE kbm_runtime_meta SET value='0' WHERE key='memo_tag_facts'", []).unwrap();
        assert_eq!(load_artifact_with_connection(&runtime, &reader, "fixture").err().unwrap(), CONFLICT);
        drop(writer); drop(reader);
        std::fs::remove_file(path).unwrap();
    }
}

#[cfg(test)]
mod cold_load_tests {
    use super::*;
    use std::io::Write;

    const NODES: i64 = 3000;

    /// A valid payload: a ring CSR with 8 edges per node and two provenance
    /// contributions per edge.
    fn payload(with_provenance: bool) -> Value {
        let mut row_offsets = vec![0_u64];
        let mut targets = Vec::new();
        let mut weights = Vec::new();
        for source in 0..NODES {
            for step in 1..=8 {
                targets.push(((source + step) % NODES) as u64);
                weights.push(0.1 + 0.2 / step as f64);
            }
            row_offsets.push(targets.len() as u64);
        }
        let mut value = serde_json::json!({
            "schema": "rivermemo-persisted-artifact-v2",
            "artifact": {"maxInbound": 0.1 + 0.2},
            "sharedTransport": {
                "nodeIds": (1..=NODES).collect::<Vec<_>>(),
                "rowOffsets": row_offsets,
                "targetIndices": targets,
                "weights": weights,
            },
            "anchorGainView": [[1, 1.5], [2, 0.75]],
            "inboundMassView": [[2, 0.7], [3, 1e-310]],
            "wormholeView": ["1:2", "2:3"],
        });
        if with_provenance {
            value["provenanceView"] = serde_json::json!({"edges": (1..=NODES).map(|id| serde_json::json!(
                [format!("{}:{}", id, id % NODES + 1), [[id, 0.5], [id + 1, 0.1 + 0.2]]]
            )).collect::<Vec<_>>()});
        }
        value
    }

    fn store(connection: &Connection, payload: &Value) {
        let raw = serde_json::to_vec(payload).unwrap();
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(&raw).unwrap();
        connection.execute_batch(
            "CREATE TABLE rivermemo_artifacts(
                artifact_sig TEXT PRIMARY KEY, schema_version TEXT, algorithm_version TEXT,
                payload_codec TEXT, payload_checksum TEXT, payload BLOB, status TEXT);
             CREATE TABLE kbm_artifact_dependencies(
                artifact_sig TEXT, dependency_key TEXT, dependency_version TEXT,
                PRIMARY KEY(artifact_sig,dependency_key));
             CREATE TABLE kbm_runtime_meta(key TEXT PRIMARY KEY,value TEXT);
             INSERT INTO kbm_artifact_dependencies VALUES
                ('fixture','memo_tag_facts','7'),('fixture','derived_geometry','11');
             INSERT INTO kbm_runtime_meta VALUES ('memo_tag_facts','7'),('derived_geometry','11');"
        ).unwrap();
        connection.execute(
            "INSERT INTO rivermemo_artifacts VALUES('fixture','rivermemo-persisted-artifact-v2',
                'memo.native-artifact-v2-binary','gzip-json-v1',?1,?2,'ready')",
            rusqlite::params![format!("{:x}", Sha256::digest(&raw)), encoder.finish().unwrap()],
        ).unwrap();
    }

    #[test]
    fn decoded_arrays_keep_their_values() {
        for with_provenance in [true, false] {
            let connection = Connection::open_in_memory().unwrap();
            store(&connection, &payload(with_provenance));
            let artifact = decode_artifact(&connection, "fixture").unwrap();
            assert_eq!(artifact.node_ids, (1..=NODES).collect::<Vec<_>>());
            assert_eq!(artifact.row_offsets.len(), NODES as usize + 1);
            assert_eq!(artifact.targets.len(), 8 * NODES as usize);
            let mut weights: Vec<u64> = artifact.weights.iter().map(|weight| weight.to_bits()).collect();
            weights.sort_unstable();
            weights.dedup();
            let mut expected: Vec<u64> = (1..=8).map(|step| (0.1 + 0.2 / step as f64).to_bits()).collect();
            expected.sort_unstable();
            assert_eq!(weights, expected);
            assert_eq!(artifact.max_inbound.to_bits(), (0.1 + 0.2_f64).to_bits());
            assert_eq!(artifact.inbound.get(&3).map(|value| value.to_bits()), Some(1e-310_f64.to_bits()));
            assert_eq!(artifact.anchor_gain.get(&2), Some(&0.75));
            assert!(artifact.wormhole_edges.contains(&(2, 3)));
            if with_provenance {
                assert_eq!(artifact.provenance.len(), NODES as usize);
                assert_eq!(artifact.provenance.get(&(NODES, 1)), Some(&vec![(NODES, 0.5), (NODES + 1, 0.1 + 0.2)]));
            } else {
                assert!(artifact.provenance.is_empty());
            }
        }
    }

    #[test]
    fn concurrent_cold_loads_share_one_decode() {
        let path = std::env::temp_dir().join(format!(
            "cold-load-{}-{}.sqlite", std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_nanos()).unwrap_or(0),
        ));
        store(&Connection::open(&path).unwrap(), &payload(true));
        let runtime = MemoRuntime::new();
        const THREADS: usize = 8;
        for round in 0..4 {
            runtime.clear().unwrap();
            let barrier = std::sync::Barrier::new(THREADS);
            let loaded: Vec<Arc<NativeArtifact>> = std::thread::scope(|scope| {
                let workers: Vec<_> = (0..THREADS).map(|_| scope.spawn(|| {
                    let connection = Connection::open(&path).unwrap();
                    barrier.wait();
                    load_artifact_with_connection(&runtime, &connection, "fixture").unwrap()
                })).collect();
                workers.into_iter().map(|worker| worker.join().unwrap()).collect()
            });
            // A query that decoded on its own would return its own allocation.
            let active = runtime.get("fixture").unwrap().unwrap();
            for artifact in &loaded {
                assert!(Arc::ptr_eq(artifact, &active), "round {round}: more than one decode");
            }
            assert_eq!(active.provenance.len(), NODES as usize);
        }
        std::fs::remove_file(path).unwrap();
    }
}


#[cfg(test)]
mod stoploss_tests {
    use super::*;

    fn curve(tags: Vec<TagData>) -> Curve {
        Curve {
            id: 1, file_id: 1, tags, chunk_vector: Arc::from(vec![1.0, 0.0]),
            query_score: 0.7, denoised_score: 0.7, local_score: 0.7,
            transfer_score: 0.7, bm25_score: 0.0, time_score: 0.0,
            anchor_score: 0.0, union_score: 0.0, union_rank: 1, sources: vec![],
        }
    }
    fn tag(id: i64, vector: Vec<f32>) -> TagData {
        TagData { id, name: format!("t{id}"), position: id, vector: Arc::from(vector), chunk_cosine: 0.81 }
    }
    fn work(exact: usize, strength: f64) -> ScoredWork {
        ScoredWork {
            curve: curve(vec![]), geometry: GeometryOutput::default(),
            topology: TopologyOutput::default(),
            observables: ObservableOutput { closure: 0.8, ..ObservableOutput::default() },
            pure_score: 0.7, field_score: 0.7, field_resonance_bonus: 0.0,
            graph_score: 0.5, direct_evidence: 0.9,
            role: String::new(),
            anchor: AnchorOutput { exact_contacts: exact, explicit_exact_contacts: exact,
                strength, ..AnchorOutput::default() },
            v2_bonus: 0.0, gated_bonus: 0.0, path_bonus: 0.03,
            anchor_bonus: 0.0, final_score: 0.0, ranking_score: 0.0,
        }
    }
    fn omega() -> OmegaOutput {
        OmegaOutput { omega: 0.95, omega_edge: 1.0, omega_emerge: 1.0,
            omega_flow: 0.85, regime: "dense".into(), active_edges: 16,
            seed_nodes: 7, reached_nodes: 23, emergent_nodes: 16, complete_observation: true }
    }

    // Compare live gate settlement to the analytical single-axis reference.
    mod signed_link_lab {
        use super::*;

        fn evidence(a: f64, hop: bool) -> GenusEvidence {
            GenusEvidence { limiting: Some((1, 0.0, None, a)),
                exact_focus_target: hop.then_some(2), ..Default::default() }
        }

        // Both signs spend a fraction of the available gate interval. Positive
        // authority is inferred from the legacy witness, NOT from raw w.
        fn settle(base: f64, positive: f64, negative: f64, independent: f64) -> f64 {
            independent.max(base + (1.0 - base) * positive - base * negative)
        }

        #[test]
        fn legacy_positive_and_signed_bounds() {
            for i in 0..=100 {
                let a = i as f64 / 100.0;
                let g = evidence(a, false).gate();
                for c in [0.45, 0.6, 0.8, 1.0] {
                    for w in [0.0, 0.25, 1.0, 1.5, 2.0] {
                        let mut idx = crate::riverfix::WitnessIndex::default();
                        idx.insert(1, 2, w, vec![1.0], 1).unwrap();
                        let live = idx.best([1].into_iter(), a, |_, _| c).map_or(a, |e| e.affinity);
                        let expected = evidence(live, false).gate();
                        let pos = if g < 1.0 { (expected - g) / (1.0 - g) } else { 0.0 };
                        assert!((0.0..=1.0).contains(&pos));
                        assert!((settle(g, pos, 0.0, 0.0) - expected).abs() < 1e-12);
                        let mut prev = expected;
                        for n in [0.0, 0.25, 0.5, 1.0] {
                            let value = settle(g, pos, n, 0.0);
                            assert!(value >= -1e-12 && value <= prev + 1e-12);
                            prev = value;
                        }
                    }
                }
            }
        }

        #[test]
        fn signed_exact_scope_and_positive_increment() {
            let mut idx = crate::riverfix::WitnessIndex::default();
            for (s,w) in [(7,-0.25),(8,-1.0),(6,-1.0)] { idx.insert(s,9,w,vec![1.0],1).unwrap(); }
            for (ids,focus,expected) in [(vec![7],None,1.0),(vec![7],Some(10),1.0),
                (vec![7,9],Some(9),1.0),(vec![7,7],Some(9),0.75),(vec![8,6,7],Some(9),0.0)] {
                let mut e = evidence(0.61,false);
                let tags: Vec<_> = ids.into_iter().map(|id| tag(id,vec![1.0,0.0])).collect();
                e.capture_counter(&idx,&tags,focus);
                e.exact_focus_target = Some(7);
                assert_eq!(e.gate(),expected);
                if expected == 0.0 { assert_eq!(e.counter.unwrap().source_id,6); }
            }
            let mut e = evidence(0.61,false);
            e.capture_counter(&idx,&[tag(8,vec![1.0,0.0])],Some(9));
            e.limiting.as_mut().unwrap().3 = 0.72;
            assert!((e.gate()-0.5).abs()<1e-12);
        }

        #[test]
        fn huawei_gate_vs_affinity() {
            let mut input: NativeInput = serde_json::from_value(serde_json::json!({
                "query":{"vector":[1,0]}, "queryState":{}, "config":{}
            })).unwrap();
            input.calibration.differentia_vector = vec![1.0, 0.0];
            input.calibration.differentia_confidence = 0.5;
            let candidate = curve(vec![]);
            let read = |e: &GenusEvidence| gated_field_resonance(&candidate, &input, 0.0, e, 0.5).0;
            let a = 0.8217206631703646;
            for hop in [false, true] {
                let natural = evidence(a, hop);
                let scaled = evidence(a * 0.75, hop);
                let g = settle(natural.gate(), 0.0, 0.25, 0.0);
                let mut idx = crate::riverfix::WitnessIndex::default();
                idx.insert(7,9,-0.25,vec![1.0],1).unwrap();
                let mut shadow = evidence(a, hop);
                shadow.capture_counter(&idx, &[tag(7,vec![1.0,0.0])], Some(9));
                assert_eq!(shadow.gate(),g);
                eprintln!("hop={hop} baseline={:.6} affinity={:.6} local={:.6}", read(&natural), read(&scaled), read(&shadow));
                assert_eq!(read(&natural), 0.625);
                assert!((read(&shadow) - 0.5625).abs() < 1e-12);
                if hop { assert_eq!(read(&scaled), read(&natural)); }
                else { assert!(read(&scaled) < read(&shadow)); }
                assert_eq!(settle(natural.gate(), 0.0, 0.25, 1.0), 1.0);
            }
        }
    }
    #[test]
    fn differentia_mixing_cap_controls_query_blend() {
        for (config, expected) in [
            (serde_json::json!({}), 0.625),
            (serde_json::json!({"differentiaMixingCap": 0.0}), 0.5),
            (serde_json::json!({"differentiaMixingCap": 1.0}), 0.75),
        ] {
            let mut input: NativeInput = serde_json::from_value(serde_json::json!({
                "query": {"vector": [1, 0]}, "queryState": {}, "config": config
            })).unwrap();
            input.calibration.differentia_vector = vec![1.0, 0.0];
            input.calibration.differentia_confidence = 0.5;
            let mut candidate = curve(vec![]);
            candidate.query_score = 0.5;
            assert_eq!(field_resonance(&candidate, &input, 0.0).0, expected);
        }
    }

    #[test]
    fn field_resonance_cap_is_independent_of_differentia_mixing() {
        for (config, query, gain) in [
            (serde_json::json!({}), 0.625, 0.015),
            (serde_json::json!({"fieldResonanceCap": 0.0}), 0.625, 0.0),
            (serde_json::json!({"fieldResonanceCap": 0.06}), 0.625, 0.03),
            (serde_json::json!({"differentiaMixingCap": 0.0}), 0.5, 0.015),
        ] {
            let mut input: NativeInput = serde_json::from_value(serde_json::json!({
                "query": {"vector": [1, 0]}, "queryState": {},
                "localVector": [1, 0], "config": config
            })).unwrap();
            input.calibration.differentia_vector = vec![1.0, 0.0];
            input.calibration.differentia_confidence = 0.5;
            let mut candidate = curve(vec![]);
            candidate.query_score = 0.5;
            candidate.local_score = 1.0;
            assert_eq!(field_resonance(&candidate, &input, 0.5), (query + gain, 1.0, gain));
        }
    }

    #[test]
    fn confidence_rrf_corrects_event_order_without_changing_baseline_components() {
        let input: NativeInput = serde_json::from_value(serde_json::json!({
            "query": {"vector": [1,0]}, "queryState": {
                "fieldProvenance": [{"id":1,"hop":0,"sourceType":"lexical_seed"}],
                "riverEdges": [
                    {"sourceId":1,"targetId":2,"flow":0.108,"wormhole":true},
                    {"sourceId":1,"targetId":3,"flow":0.029,"wormhole":false}
                ]
            }
        })).unwrap();
        let artifact = NativeArtifact {
            node_ids: vec![1,2], node_index: HashMap::from([(1,0),(2,1)]),
            row_offsets: vec![0,1,1], targets: vec![1], weights: vec![1.0],
            ..NativeArtifact::default()
        };
        let vectors = HashMap::from([(2, Arc::from(vec![0.0_f32,1.0]))]);
        let model = wormhole::build(&input, &vectors, &artifact);
        let mut phone = work(1, 0.15);
        phone.curve.id = 10;
        phone.curve.tags = vec![tag(9, vec![1.0,0.0])];
        phone.final_score = 0.75;
        let mut event = work(0, 0.0);
        event.curve.id = 20;
        event.curve.chunk_vector = Arc::from(vec![0.0_f32,1.0]);
        event.curve.tags = vec![tag(2, vec![0.0,1.0])];
        event.final_score = 0.53;
        let mut candidates = vec![phone.clone(),event.clone()];
        let traces = wormhole::fuse_rrf(&mut candidates, &model, &input, &omega());
        assert!(candidates[1].ranking_score > candidates[0].ranking_score);
        assert_eq!(candidates[0].final_score.to_bits(), phone.final_score.to_bits());
        assert_eq!(candidates[1].final_score.to_bits(), event.final_score.to_bits());
        let mut ranked = candidates.clone();
        ranked.sort_by(|a,b| b.ranking_score.total_cmp(&a.ranking_score));
        assert_eq!(ranked[0].curve.id, 20);
        assert_eq!(ranked.iter().filter(|c| c.final_score >= 0.5).count(), 2);
        assert_eq!(candidates[0].anchor_bonus, phone.anchor_bonus);
        assert_eq!(candidates[1].gated_bonus, event.gated_bonus);
        assert_eq!(traces[&10]["wormholeContribution"], 0.0);
        let mut unchanged = vec![phone,event];
        let bits: Vec<_> = unchanged.iter().map(|c| c.final_score.to_bits()).collect();
        wormhole::fuse_rrf(&mut unchanged, &wormhole::Model::default(), &input, &omega());
        assert_eq!(bits, unchanged.iter().map(|c| c.final_score.to_bits()).collect::<Vec<_>>());
    }

    #[test]
    fn wormhole_auxiliary_preserves_baseline_and_original_budget() {
        let config = NativeConfig::default();
        let mut candidate = work(1, 0.15);
        assign_v3_scores(std::slice::from_mut(&mut candidate), "narrative", &omega(), &config);
        let baseline = candidate.clone();
        wormhole::augment(&mut candidate, &wormhole::Readout::default(), &omega(), &config);
        assert_eq!(candidate.final_score.to_bits(), baseline.final_score.to_bits());
        assert_eq!(candidate.gated_bonus.to_bits(), baseline.gated_bonus.to_bits());
        let evidence = wormhole::Readout { available: true, score: 1.0,
            ..wormhole::Readout::default() };
        let mut zero = omega();
        zero.omega = 0.0;
        wormhole::augment(&mut candidate, &evidence, &zero, &config);
        assert_eq!(candidate.final_score.to_bits(), baseline.final_score.to_bits());
        wormhole::augment(&mut candidate, &evidence, &omega(), &config);
        assert!(candidate.final_score >= baseline.final_score);
        assert_eq!(candidate.pure_score, baseline.pure_score);
        assert_eq!(candidate.anchor_bonus, baseline.anchor_bonus);
        assert_eq!(candidate.path_bonus, baseline.path_bonus);
        assert_eq!(candidate.role, baseline.role);
        assert!(candidate.path_bonus + candidate.gated_bonus <= config.topology_bonus_cap);
        assert!((candidate.final_score - candidate.pure_score - candidate.path_bonus
            - candidate.gated_bonus - candidate.anchor_bonus).abs() < 1e-12);
    }

    #[test]
    fn candidate_tag_has_one_vote_and_exact_match_reserves_it() {
        let curves = vec![curve(vec![tag(9, vec![1.0, 0.0])])];
        let vectors: TagVectorPool = [(1, Arc::from(vec![1.0_f32, 0.0])),
            (2, Arc::from(vec![1.0_f32, 0.0])), (9, Arc::from(vec![1.0_f32, 0.0]))]
            .into_iter().collect();
        let cache = CosineCache::build(&curves, &[1.0, 0.0], [1, 2, 9], &vectors);
        let contacts = anchor_contacts(&curves[0], &[(1, 1.0), (2, 1.0), (9, 0.5)],
            &vectors, &NativeConfig::default(), &cache);
        assert_eq!(contacts.len(), 1);
        assert_eq!((contacts[0].0, contacts[0].1, contacts[0].2), (9, 9, true));
    }

    #[test]
    fn explicit_focus_normalizes_independently_and_implicit_collision_cannot_win_anchor() {
        let curves = vec![curve(vec![tag(9, vec![0.0, 1.0])]),
            curve(vec![tag(1, vec![1.0, 0.0])])];
        let vectors: TagVectorPool = [(9, Arc::from(vec![0.0_f32, 1.0])),
            (1, Arc::from(vec![1.0_f32, 0.0]))].into_iter().collect();
        let cache = CosineCache::build(&curves, &[0.0, 1.0], [1, 9], &vectors);
        let explicit = HashSet::from([9]);
        let anchors = compute_anchors(&curves, &[(9, 0.2), (1, 0.8)], &vectors,
            &NativeArtifact::default(), &NativeConfig::default(), false, &cache, &explicit);
        assert!((anchors[0].score - 0.81).abs() < 1e-12);
        assert!(!anchors[0].implicit_only);
        assert!(anchors[1].implicit_only);
        assert!(anchors[1].strength <= 0.035);
        assert!(anchors[1].reliability <= 0.35);
        let fallback = compute_anchors(&curves, &[(9, 0.2), (1, 0.8)], &vectors,
            &NativeArtifact::default(), &NativeConfig::default(), false, &cache, &HashSet::new());
        assert!(fallback[1].implicit_only);
        assert!(fallback[1].strength <= 0.035);
        let mut candidate = work(1, fallback[1].strength);
        candidate.anchor = fallback[1].clone();
        assign_v3_scores(std::slice::from_mut(&mut candidate), "narrative",
            &omega(), &NativeConfig::default());
        assert_eq!(candidate.anchor_bonus, 0.0);
        assert_ne!(candidate.role, "direct_answer");
        // No candidate-side hit on the explicit focus changes the denominator.
        let only_implicit = compute_anchors(&curves[1..], &[(9, 0.2), (1, 0.8)], &vectors,
            &NativeArtifact::default(), &NativeConfig::default(), false, &cache, &explicit);
        assert_eq!(only_implicit[0].score, anchors[1].score);
    }

    #[test]
    fn one_exact_focus_has_no_seed_count_discount() {
        let curves = vec![curve(vec![tag(9, vec![1.0, 0.0])])];
        let vectors: TagVectorPool = [(9, Arc::from(vec![1.0_f32, 0.0]))].into_iter().collect();
        let cache = CosineCache::build(&curves, &[1.0, 0.0], [9], &vectors);
        let anchors = compute_anchors(&curves, &[(9, 1.0)], &vectors,
            &NativeArtifact::default(), &NativeConfig::default(), false, &cache, &HashSet::from([9]));
        assert!((anchors[0].reliability - 0.9).abs() < 1e-12);
        assert_eq!(anchors[0].contacted_seeds, 1);
    }

    #[test]
    fn retired_anchor_bonus_is_zero_even_when_config_passes_legacy_cap() {
        let config: NativeConfig = serde_json::from_str(r#"{"anchorBonusCap":0.1}"#).unwrap();
        let mut candidates = vec![work(1, 0.15), work(1, 0.15), work(0, 0.0)];
        assign_v3_scores(&mut candidates, "narrative", &omega(), &config);
        for item in &candidates[..2] {
            assert_eq!(item.role, "direct_answer");
            assert_eq!(item.anchor_bonus, 0.0);
            assert!((item.final_score - item.pure_score - item.path_bonus
                - item.gated_bonus).abs() < 1e-12);
        }
        assert_ne!(candidates[2].role, "direct_answer");
        let prior = candidates[0].anchor_bonus;
        candidates.extend((0..20).map(|_| work(0, 0.0)));
        assign_v3_scores(&mut candidates, "narrative", &omega(), &NativeConfig::default());
        assert_eq!(prior, candidates[0].anchor_bonus);
    }
}


#[cfg(test)]
mod conservative_topology_tests {
    use super::*;

    fn input() -> NativeInput {
        serde_json::from_value(serde_json::json!({
            "dimension": 2, "query": {"vector": [1.0, 0.0]},
            "localVector": [1.0, 0.0], "transferVector": [1.0, 0.0],
            "queryState": {"riverNodes": [
                {"id": 1, "energy": 1.0, "hop": 0},
                {"id": 2, "energy": 1.0, "hop": 1},
                {"id": 3, "energy": 1.0, "hop": 1}
            ], "riverEdges": [{"sourceId": 1, "targetId": 2, "flow": 1.0}]}
        })).unwrap()
    }
    fn tag(id: i64, position: i64, vector: Vec<f32>) -> TagData {
        TagData { id, position, name: id.to_string(), vector: Arc::from(vector), chunk_cosine: 0.81 }
    }
    fn curve(tags: Vec<TagData>) -> Curve {
        Curve { id: 1, file_id: 1, tags, chunk_vector: Arc::from(vec![1.0, 0.0]),
            query_score: 0.6402, denoised_score: 0.6, local_score: 0.58,
            transfer_score: 0.58, bm25_score: 0.0, time_score: 0.0,
            anchor_score: 0.0, union_score: 0.0, union_rank: 1, sources: vec![] }
    }
    fn topology(curve: &Curve, input: &NativeInput) -> TopologyOutput {
        let pool: TagVectorPool = input.query_state.river_nodes.iter()
            .map(|n| (n.id, Arc::from(vec![1.0_f32, 0.0]))).collect();
        let cache = CosineCache::build(std::slice::from_ref(curve), &[1.0, 0.0],
            pool.keys().copied(), &pool);
        evaluate_topology(curve, input, &NativeArtifact::default(), &pool, &cache)
    }
    fn work(direction: f64) -> ScoredWork {
        ScoredWork {
            curve: curve(vec![]), geometry: GeometryOutput::default(),
            topology: TopologyOutput { matched_node_coverage: 0.8, matched_edge_coverage: 0.8,
                reliability: 0.8, direction_score: direction, matched_edges: 1,
                node_alignment_score: 0.8, mean_closure: 0.8,
                strongest_node_match_quality: 0.8, exact_matched_nodes: 1,
                ..TopologyOutput::default() },
            observables: ObservableOutput { closure: 0.8, ..ObservableOutput::default() },
            pure_score: 0.64, field_score: 0.64, field_resonance_bonus: 0.0,
            graph_score: 0.6, direct_evidence: 0.8, role: String::new(),
            anchor: AnchorOutput::default(), v2_bonus: 0.0, gated_bonus: 0.0,
            path_bonus: 0.02, anchor_bonus: 0.0, final_score: 0.0, ranking_score: 0.0,
        }
    }
    fn omega() -> OmegaOutput {
        compute_omega(&input())
    }

    #[test]
    fn calibrated_support_preserves_cross_hop_scale_and_rejects_outside_field() {
        assert_eq!(scalar_field_support(0.0, 0.0), 0.0);
        assert!(scalar_field_support(0.0, 0.0001) < 0.01);
        assert!((scalar_field_support(0.125, 0.009) - 0.3354101966).abs() < 1e-9);
        assert!(scalar_field_support(0.25, 0.015) > 0.6);
        assert_eq!(scalar_field_support(0.5, 0.044), 1.0);
        let input = input();
        let c = curve(vec![tag(1, 0, vec![1.0, 0.0]), tag(9, 1, vec![0.0, 1.0])]);
        let mut duplicate = c.clone();
        duplicate.tags.extend(c.tags.clone());
        let workspace = FieldWorkspace {
            local: HashMap::new(), transfer: HashMap::from([(1, 0.03)]),
            local_domain: HashSet::new(), transfer_domain: HashSet::from([1]),
            source_ids: HashSet::new(), active_edges: HashMap::new(),
        };
        let cache = CosineCache::build(&[c.clone(), duplicate.clone()], &[1.0, 0.0],
            [], &TagVectorPool::new());
        let a = evaluate_observables(&c, &GeometryOutput::default(), &input, &workspace, true, &cache,
            &TagVectorPool::new());
        let b = evaluate_observables(&duplicate, &GeometryOutput::default(),
            &input, &workspace, true, &cache, &TagVectorPool::new());
        assert_eq!(a.field_support, b.field_support);
        assert!(a.field_support > 0.8);
    }

    #[test]
    fn semantic_field_support_is_strict_discounted_and_exact_first() {
        let mut input = input();
        input.query_state.river_nodes.truncate(1);
        let pool: TagVectorPool = [(1, Arc::from(vec![1.0_f32, 0.0]))].into_iter().collect();
        let mut workspace = FieldWorkspace {
            local: HashMap::from([(1, 0.04)]), transfer: HashMap::from([(1, 0.02)]),
            local_domain: HashSet::from([1]), transfer_domain: HashSet::from([1]),
            source_ids: HashSet::from([1]), active_edges: HashMap::new(),
        };
        let evaluate = |c: &Curve, w: &FieldWorkspace| {
            let cache = CosineCache::build(std::slice::from_ref(c), &input.query.vector, [1], &pool);
            evaluate_observables(c, &GeometryOutput::default(), &input, w, true, &cache, &pool)
        };
        let weak = curve(vec![tag(9, 0, vec![0.81, (1.0_f32 - 0.81_f32.powi(2)).sqrt()])]);
        assert_eq!(evaluate(&weak, &workspace).field_support, 0.0);
        let alias = curve(vec![tag(9, 0, vec![1.0, 0.0])]);
        let soft = evaluate(&alias, &workspace);
        assert!((soft.local_potential - 0.03).abs() < 1e-12);
        assert_eq!(soft.semantic_field_contacts, 1);
        assert_eq!(soft.intent_coverage_factor, 1.0);
        assert!(soft.field_support > 0.0);
        let mut duplicate = alias.clone();
        duplicate.tags.extend(alias.tags.clone());
        assert_eq!(evaluate(&duplicate, &workspace).field_support, soft.field_support);
        workspace.local.insert(9, 0.01);
        workspace.local_domain.insert(9);
        let exact = evaluate(&alias, &workspace);
        assert_eq!(exact.local_potential, 0.01);
        assert_eq!(exact.local_coverage, 1.0);
    }

    #[test]
    fn intent_coverage_discounts_minor_leg_without_double_claiming_seeds() {
        let mut input = input();
        input.query_state.river_nodes = vec![
            RiverNode { id: 1, energy: 0.4, normalized_energy: 1.0, hop: 0 },
            RiverNode { id: 2, energy: 0.1, normalized_energy: 0.25, hop: 0 },
        ];
        let pool: TagVectorPool = [
            (1, Arc::from(vec![1.0_f32, 0.0])),
            (2, Arc::from(vec![0.0_f32, 1.0])),
        ].into_iter().collect();
        let minor = curve(vec![tag(2, 0, vec![0.0, 1.0])]);
        let both = curve(vec![tag(1, 0, vec![1.0, 0.0]), tag(2, 1, vec![0.0, 1.0])]);
        let cache = CosineCache::build(&[minor.clone(), both.clone()], &input.query.vector, [1,2], &pool);
        assert_eq!(intent_coverage(&minor, &input, &pool, &cache), (0.5, 0.1, 0.5));
        assert_eq!(intent_coverage(&both, &input, &pool, &cache), (1.0, 0.5, 0.5));
        let mut duplicate = minor.clone();
        duplicate.tags.extend(minor.tags.clone());
        assert_eq!(intent_coverage(&duplicate, &input, &pool, &cache).1, 0.1);
        let broad = curve(vec![tag(9, 0, vec![0.74, 0.74])]);
        assert_eq!(intent_coverage(&broad, &input, &pool, &cache).1, 0.0);
        input.query_state.river_nodes[1].id = 3;
        let same_pool: TagVectorPool = [(1, Arc::from(vec![1.0_f32, 0.0])),
            (3, Arc::from(vec![1.0_f32, 0.0]))].into_iter().collect();
        let alias = curve(vec![tag(9, 0, vec![1.0, 0.0])]);
        let same_cache = CosineCache::build(std::slice::from_ref(&alias),
            &input.query.vector, [1,3], &same_pool);
        assert_eq!(intent_coverage(&alias, &input, &same_pool, &same_cache).1, 0.4);
        input.query_state.river_nodes.truncate(1);
        assert_eq!(intent_coverage(&both, &input, &pool, &cache).0, 1.0);
        input.query_state.river_nodes.clear();
        assert_eq!(intent_coverage(&minor, &input, &pool, &cache), (1.0, 0.0, 0.0));
    }

    #[test]
    fn field_floor_positive_surplus_cap_and_missing_fields() {
        let mut input = input();
        let mut c = curve(vec![]);
        assert_eq!(field_resonance(&c, &input, 1.0).0, c.query_score);
        c.local_score = 0.70;
        c.transfer_score = 0.70;
        let (base, field, gain) = field_resonance(&c, &input, 1.0);
        assert!((field - 0.70).abs() < 1e-12);
        assert!((gain - 0.3 * (0.70 - c.query_score)).abs() < 1e-12);
        assert_eq!(base, c.query_score + gain);
        c.query_score = 0.1; c.local_score = 1.0; c.transfer_score = 1.0;
        assert_eq!(field_resonance(&c, &input, 1.0).2, 0.03);
        assert!(field_resonance(&c, &input, 1.0).0 < 0.64);
        assert_eq!(field_resonance(&c, &input, 0.0).2, 0.0);
        assert!((field_resonance(&c, &input, 0.1).2 - 0.003).abs() < 1e-12);
        input.local_vector.fill(0.0); input.transfer_vector.fill(0.0);
        assert_eq!(field_resonance(&c, &input, 1.0), (0.1, 0.1, 0.0));
    }

    #[test]
    fn topology_capacity_exact_priority_weak_credit_and_density() {
        let input = input();
        let exact = topology(&curve(vec![tag(3, 0, vec![1.0, 0.0])]), &input);
        assert_eq!(exact.matched_nodes, 1);
        assert_eq!(exact.matched_edges, 0);
        assert!((exact.matched_node_coverage - 0.3).abs() < 1e-12);
        let weak = topology(&curve(vec![tag(9, 0, vec![0.5, 0.8660254])]), &input);
        assert_eq!(weak.matched_nodes, 1);
        assert!(weak.matched_node_coverage < 0.1);
        let mut long = curve(vec![tag(3, 0, vec![1.0, 0.0])]);
        long.tags.extend((10..34).map(|id| tag(id, id, vec![0.0, 1.0])));
        assert!(topology(&long, &input).matched_node_coverage < exact.matched_node_coverage);
        assert_eq!(support_density(24.0, 24), 1.0);
        let duplicate = topology(&curve(vec![tag(3, 0, vec![1.0, 0.0]),
            tag(3, 1, vec![1.0, 0.0])]), &input);
        assert_eq!(duplicate.matched_nodes, 1);
    }

    #[test]
    fn span_two_preserves_relation_active_support_is_distinct_and_no_fabrication() {
        let artifact = NativeArtifact {
            node_ids: vec![1, 2], node_index: [(1, 0), (2, 1)].into_iter().collect(),
            row_offsets: vec![0, 1, 1], targets: vec![1], weights: vec![1.0],
            ..NativeArtifact::default()
        };
        let mut workspace = FieldWorkspace {
            local: [(1, 1.0), (2, 1.0)].into_iter().collect(), transfer: HashMap::new(),
            local_domain: HashSet::from([1, 2]), transfer_domain: HashSet::new(),
            source_ids: HashSet::from([1]), active_edges: [((1, 2), 1.0)].into_iter().collect(),
        };
        let direct = curve(vec![tag(1, 0, vec![1.0, 0.0]), tag(2, 1, vec![1.0, 0.0])]);
        let inserted = curve(vec![tag(1, 0, vec![1.0, 0.0]),
            tag(9, 1, vec![0.0, 1.0]), tag(2, 2, vec![1.0, 0.0])]);
        let config = NativeConfig::default();
        let a = evaluate_path(&direct, &workspace, &artifact, &config);
        let b = evaluate_path(&inserted, &workspace, &artifact, &config);
        assert!(b.path_quality > 0.0 && b.path_quality < a.path_quality);
        assert_eq!((b.active_segments, b.skip_segments), (1, 1));
        workspace.active_edges.clear();
        let global = evaluate_path(&direct, &workspace, &artifact, &config);
        assert!(global.path_quality < a.path_quality);
        assert_eq!(global.active_segments, 0);
        assert_eq!(evaluate_path(&inserted, &workspace, &NativeArtifact::default(),
            &config).path_quality, 0.0);
        let mut repeated = direct.clone();
        repeated.tags.extend(direct.tags.clone());
        let duplicate = evaluate_path(&repeated, &workspace, &artifact, &config);
        assert!(duplicate.path_quality <= global.path_quality);
        assert_eq!(duplicate.supported_segments, 1);
    }

    #[test]
    fn branch_reward_saturates_once_and_soft_only_matches_are_discounted() {
        let config = NativeConfig::default();
        let mut focused = work(1.0);
        focused.path_bonus = 0.0;
        focused.topology.matched_node_coverage = 0.175;
        focused.topology.matched_edge_coverage = 0.10;
        assert!((branch_coverage(&focused.topology, "narrative") - 0.5).abs() < 1e-12);
        let expected = (0.5_f64 * 0.8 * 0.8).sqrt();
        assert!((branch_confidence(&focused.topology, "narrative") - expected).abs() < 1e-12);
        let mut candidates = vec![focused.clone()];
        assign_v3_scores(&mut candidates, "narrative", &omega(), &config);
        let reward = candidates[0].gated_bonus;
        assert!(reward > 0.0);
        // Legacy raw reliability cannot apply a second coverage penalty.
        candidates[0].topology.reliability = 0.00001;
        assign_v3_scores(&mut candidates, "narrative", &omega(), &config);
        assert_eq!(reward, candidates[0].gated_bonus);
        // Coverage above one-tributary saturation does not keep increasing reward.
        focused.topology.matched_node_coverage = 0.35;
        focused.topology.matched_edge_coverage = 0.20;
        let mut saturated = focused.clone();
        saturated.topology.matched_node_coverage = 1.0;
        saturated.topology.matched_edge_coverage = 1.0;
        assert_eq!(branch_confidence(&focused.topology, "narrative"),
            branch_confidence(&saturated.topology, "narrative"));
        focused.topology.exact_matched_nodes = 0;
        focused.topology.strongest_node_match_quality = 0.64;
        assert_eq!(precision_grounding(&focused.topology), 0.65);
        let mut strong_alias = focused.clone();
        strong_alias.topology.strongest_node_match_quality = 0.65;
        let mut pair = vec![focused.clone(), strong_alias];
        assign_v3_scores(&mut pair, "narrative", &omega(), &config);
        assert!((pair[0].gated_bonus / pair[1].gated_bonus - 0.65).abs() < 1e-12);
        focused.topology.exact_matched_nodes = 1;
        assert_eq!(precision_grounding(&focused.topology), 1.0);
        focused.topology.matched_edges = 0;
        assert!((branch_coverage(&focused.topology, "narrative") - 0.35).abs() < 1e-12);
        assert_eq!(branch_coverage(&focused.topology, "atomic"), 1.0);
        focused.topology.matched_node_coverage = 0.0;
        assert_eq!(branch_confidence(&focused.topology, "narrative"), 0.0);
        assert_eq!(support_density(0.0, 6), 1.0);
        assert_eq!(support_density(0.0, 22), 0.5);
        assert_eq!(support_density(24.0, 24), 1.0);
    }

    #[test]
    fn self_reward_multiple_answers_pool_invariance_direction_and_budget() {
        let config = NativeConfig::default();
        let mut candidates = vec![work(1.0), work(1.0), work(0.25)];
        assign_v3_scores(&mut candidates, "narrative", &omega(), &config);
        let prior = candidates[0].gated_bonus;
        assert!(prior > 0.0);
        assert_eq!(prior, candidates[1].gated_bonus);
        assert!(candidates[2].gated_bonus < prior);
        candidates.extend((0..30).map(|_| {
            let mut c = work(0.0); c.topology = TopologyOutput::default(); c
        }));
        assign_v3_scores(&mut candidates, "narrative", &omega(), &config);
        assert_eq!(prior, candidates[0].gated_bonus);
        for c in &candidates {
            assert!(c.path_bonus + c.gated_bonus <= config.topology_bonus_cap);
            assert!((c.final_score - c.pure_score - c.path_bonus
                - c.gated_bonus - c.anchor_bonus).abs() < 1e-12);
        }
        let mut mixed = work(1.0);
        mixed.anchor = AnchorOutput { exact_contacts: 1, explicit_semantic_contacts: 1,
            has_explicit_focus: true, ..AnchorOutput::default() };
        assign_v3_scores(std::slice::from_mut(&mut mixed), "narrative", &omega(), &config);
        assert_ne!(mixed.role, "direct_answer");
        mixed.anchor.explicit_exact_contacts = 1;
        assign_v3_scores(std::slice::from_mut(&mut mixed), "narrative", &omega(), &config);
        assert_eq!(mixed.role, "direct_answer");
    }
}

#[cfg(test)]
mod observation_ownership_tests {
    use super::*;
    use crate::memo_sensing::{sense_typed, SenseConfig, SenseInput, SenseSeed};

    fn store(runtime: &MemoRuntime, graph: &Arc<NativeArtifact>) -> std::result::Result<String, String> {
        let observation = sense_typed(graph, "old", SenseInput {
            query_id: None, config: SenseConfig::default(),
            seeds: vec![SenseSeed { id: 1, energy: 1.0, source_type: "seed".into() }],
        })?;
        runtime.store_query_observation("old", observation,
            vec![1.0, 0.0], vec![1.0, 0.0], vec![1.0, 0.0], vec![1.0, 0.0],
            vec![], vec![], vec![], vec![], Arc::new(TagVectorPool::new()), 0,
            QueryCalibration::default(), graph.clone(), Default::default())
    }

    #[test]
    fn accepted_observations_survive_capacity_age_and_background_publish() {
        let mut runtime = MemoRuntime::new();
        runtime.query_cache_capacity = 2;
        let graph = Arc::new(NativeArtifact {
            node_ids: vec![1], node_index: HashMap::from([(1, 0)]),
            row_offsets: vec![0, 0], ..NativeArtifact::default()
        }.prepared());
        runtime.publish("old", graph.clone()).unwrap();
        let first = store(&runtime, &graph).unwrap();
        let second = store(&runtime, &graph).unwrap();
        let error = store(&runtime, &graph).unwrap_err();
        assert!(error.starts_with("MEMO_OBSERVATION_CAPACITY:"));
        runtime.query_cache.lock().unwrap().get_mut(&first).unwrap().inserted_at =
            Instant::now() - Duration::from_secs(600);
        runtime.publish("new", Arc::new(NativeArtifact::default())).unwrap();
        let pinned = runtime.get_query_observation(&first, "old").unwrap();
        assert!(Arc::ptr_eq(&pinned.artifact, &graph));
        assert!(runtime.get_query_observation(&first, "new").is_err());
        assert!(runtime.get_query_observation(&second, "old").is_ok());
        assert!(runtime.release_query_observation(&first).unwrap());
        assert!(store(&runtime, &graph).is_ok());
        assert!(Arc::ptr_eq(&pinned.artifact, &graph));
    }
}
