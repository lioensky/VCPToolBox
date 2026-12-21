//! LightMemo query data plane; no Chunk vectors cross N-API.
use crate::global_chunks::GlobalChunks;
use crate::rivermemo_topology_v3::MemoRuntime;
use napi::bindgen_prelude::*;
use rusqlite::OptionalExtension;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use vcp_tdb_index::index::quiver::asymmetric::AsymKernel;
use vcp_tdb_index::index::quiver::corrected_sm::FlatSearchConfig;

#[derive(Default, Deserialize, serde::Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Scope {
    search_all: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    lab_filters: bool,
    folders: Vec<String>,
    maid: String,
    excluded_folders: Vec<String>,
    include_music: bool,
    time_range: Option<TimeRange>,
    exact_diary_names: Vec<String>,
    allowed_file_ids: Option<HashSet<i64>>,
    denied_file_ids: HashSet<i64>,
}

#[derive(Deserialize, serde::Serialize)]
struct TimeRange { start: u32, end: u32 }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Plan {
    scope: Scope,
    model_sig: String,
    engine_mode: String,
    k: usize,
    #[serde(default)]
    ab_mode: bool,
    #[serde(default)]
    include_file_tags: bool,
    #[serde(default)]
    link_lab: bool,
    #[serde(default = "default_pool")]
    candidate_k: usize,
    #[serde(default)]
    query_tokens: Vec<String>,
    #[serde(default)]
    use_bm25: bool,
    #[serde(default)]
    artifact_sig: String,
    #[serde(default)]
    river_input: Value,
    #[serde(default)]
    warped_ab: bool,
    #[serde(default)]
    warped_river_input: Value,
    // Local replay evidence is opt-in and uses the V5 branch only.
    #[serde(default)]
    include_warped_replay: bool,
    /// Experimental request-local route; absent means byte-compatible legacy recall.
    #[serde(default)]
    pelorus_route2: bool,
    /// Statistical (not guaranteed) pruning; absent means no sketch rejections.
    #[serde(default)]
    pelorus_sketch_margin: Option<f64>,
    #[serde(default)]
    pelorus_asym_lut: bool,
}

fn default_pool() -> usize { 256 }

// Scope limits which files we expose, not what constitutes exclusive ownership.
fn lab_file_tags(db: &rusqlite::Connection, pool: &[Value]) -> std::result::Result<Value, String> {
    let mut files = serde_json::Map::new();
    let mut stmt = db.prepare(
        "SELECT ft.tag_id,t.name,ft.position,
         NOT EXISTS (SELECT 1 FROM file_tags other WHERE other.tag_id=ft.tag_id
                     AND other.file_id<>ft.file_id)
         FROM file_tags ft JOIN tags t ON t.id=ft.tag_id
         WHERE ft.file_id=?1 ORDER BY ft.position,ft.tag_id"
    ).map_err(|e| e.to_string())?;
    for chunk in pool {
        let id = chunk["fileId"].as_i64().ok_or("LIGHTMEMO_MISSING_FILE_ID")?;
        let key = id.to_string();
        if files.contains_key(&key) { continue; }
        let tags = stmt.query_map([id], |row| Ok(json!({
            "id":row.get::<_,i64>(0)?, "name":row.get::<_,String>(1)?,
            "position":row.get::<_,i64>(2)?, "globalFileUnique":row.get::<_,bool>(3)?
        }))).map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?;
        files.insert(key, Value::Array(tags));
    }
    Ok(Value::Object(files))
}

pub struct LightMemoTask {
    pub(crate) db_path: String,
    pub(crate) dimension: usize,
    pub(crate) query: Vec<f32>,
    pub(crate) plan_json: String,
    pub(crate) table: Arc<Mutex<Option<GlobalChunks>>>,
    pub(crate) runtime: Arc<MemoRuntime>,
    pub(crate) observation: Option<Arc<crate::rivermemo_topology_v3::MemoQueryObservation>>,
    pub(crate) warped_observation: Option<Arc<crate::rivermemo_topology_v3::MemoQueryObservation>>,
}

fn cosine(a: &[f32], b: &[f32]) -> f64 {
    let (mut dot, mut aa, mut bb) = (0., 0., 0.);
    for (&a, &b) in a.iter().zip(b) {
        dot += a as f64 * b as f64;
        aa += (a as f64).powi(2);
        bb += (b as f64).powi(2);
    }
    if aa > 0. && bb > 0. { dot / (aa * bb).sqrt() } else { 0. }
}

impl Scope {
    fn requires_signature(&self) -> bool {
        !self.maid.is_empty() && (self.lab_filters || (!self.search_all && self.folders.is_empty()))
    }

    fn admits(&self, row: &crate::global_chunks::ChunkHeader, diaries: &HashSet<String>) -> bool {
        diaries.contains(&row.diary)
            && self.allowed_file_ids.as_ref().is_none_or(|ids| ids.contains(&row.file_id))
            && !self.denied_file_ids.contains(&row.file_id)
            && (self.time_range.as_ref().is_none_or(|range|
                row.date != 0 && row.date >= range.start && row.date <= range.end))
            && (!self.requires_signature()
                || row.first_line.contains(&self.maid))
    }

    fn diagnose(&self, connection: &rusqlite::Connection, table: &GlobalChunks,
        diaries: &HashSet<String>) -> std::result::Result<Value,String> {
        let mut in_diary = 0usize;
        let mut after_time = 0usize;
        let mut after_maid = 0usize;
        for row in table.rows.values().filter(|row|diaries.contains(&row.diary)) {
            in_diary += 1;
            if self.time_range.as_ref().is_some_and(|range|
                row.date == 0 || row.date < range.start || row.date > range.end) {continue;}
            after_time += 1;
            if !self.requires_signature()
                || row.first_line.contains(&self.maid) { after_maid += 1; }
        }
        let reason = if table.rows.is_empty() {Some("no_valid_global_chunks")}
            else if diaries.is_empty() {Some("no_matching_diaries")}
            else if in_diary == 0 {Some("matched_diaries_have_no_valid_chunks")}
            else if after_time == 0 {Some("time_filter_empty")}
            else if after_maid == 0 {Some("maid_signature_filter_empty")}
            else {None};
        let mut names:Vec<_> = diaries.iter().cloned().collect();
        names.sort();
        let mut value = json!({
            "requested":self,"globalValidChunks":table.rows.len(),
            "matchedDiaryCount":names.len(),"matchedDiaries":names.iter().take(32).collect::<Vec<_>>(),
            "matchedDiariesTruncated":names.len()>32,"diaryChunks":in_diary,
            "afterTimeChunks":after_time,"afterMaidChunks":after_maid,
            "maidSignatureRequired":self.requires_signature(),
            "emptyReason":reason
        });
        if table.rows.is_empty() {
            let (chunks,vectors):(i64,i64) = connection.query_row(
                "SELECT COUNT(*),COUNT(vector) FROM chunks",[],|r|Ok((r.get(0)?,r.get(1)?)))
                .map_err(|e|e.to_string())?;
            value["sqlChunks"] = json!(chunks);
            value["sqlVectorChunks"] = json!(vectors);
        }
        Ok(value)
    }

    fn diaries(&self, connection: &rusqlite::Connection) -> std::result::Result<HashSet<String>, String> {
        let mut statement = connection.prepare("SELECT DISTINCT diary_name FROM files")
            .map_err(|e| e.to_string())?;
        let names = statement.query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?;
        let mut allowed = HashSet::new();
        for name in names {
            if !self.exact_diary_names.is_empty() {
                if self.exact_diary_names.contains(&name) { allowed.insert(name); }
                continue;
            }
            if name.starts_with("已整理") || name.ends_with('簇')
                || self.excluded_folders.contains(&name)
                    && !(self.include_music && name == "MusicDiary") { continue; }
            if self.lab_filters {
                if self.search_all || self.folders.contains(&name) { allowed.insert(name); }
                continue;
            }
            // Delegate LIKE semantics (ASCII case folding and wildcards) to SQLite.
            let patterns = if self.search_all { Vec::new() }
                else if !self.folders.is_empty() { self.folders.clone() }
                else if !self.maid.is_empty() { vec![self.maid.clone()] }
                else { return Err("LIGHTMEMO_EMPTY_SCOPE".into()); };
            let mut matches = self.search_all;
            for pattern in patterns {
                matches |= connection.query_row("SELECT ?1 LIKE ?2",
                    rusqlite::params![name, format!("%{pattern}%")], |row| row.get::<_, bool>(0))
                    .map_err(|e| e.to_string())?;
            }
            if matches { allowed.insert(name); }
        }
        Ok(allowed)
    }
}

impl LightMemoTask {
    fn link_measurements(&self, db:&rusqlite::Connection, plan:&Plan, files:&Value) -> std::result::Result<Value,String> {
        let obs=self.warped_observation.as_ref().ok_or("V5 观测不可用")?;
        let preset=serde_json::from_value::<crate::warped_tag_field::Preset>(plan.warped_river_input["tagRouting"]["preset"].clone()).map_err(|_|"缺少双曲预设")?;
        let field=self.runtime.warped_fields.read().map_err(|_|"双曲场不可用")?.get(&preset).cloned()
            .filter(|f|f.current(db,&obs.artifact_sig)).ok_or("双曲场已换代或不可用")?;
        let seeds:Vec<_>=obs.observation.nodes.iter().filter(|n|n.hop==0 && n.energy>0.0).collect();
        let sources:std::collections::BTreeSet<i64>=files.as_object().ok_or("缺少文件事实")?.values()
            .filter_map(Value::as_array).flatten().filter(|t|t["globalFileUnique"]==true).filter_map(|t|t["id"].as_i64()).collect();
        if seeds.is_empty() {return Err("无正能量零跳种子".into());}
        if sources.len().saturating_mul(seeds.len())>16384 || seeds.len()>256 {return Err("配对超出实验预算，请缩小候选池".into());}
        let mut read=db.prepare("SELECT name,vector FROM tags WHERE id=?1 AND vector IS NOT NULL").map_err(|_|"Tag 读取不可用")?;
        let mut vectors=std::collections::HashMap::new();
        for id in sources.iter().copied().chain(seeds.iter().map(|n|n.id)) {
            let Ok(slot)=field.ids().binary_search(&(id as u64)) else {continue};
            let Some(radius)=field.index.node_radius(slot) else {continue};
            let mut v=Vec::new();
            if let Ok((name,true))=read.query_row([id],|r|Ok((r.get::<_,String>(0)?,crate::index_source::decode_column_into(r,1,self.dimension,&mut v)?))) {
                vectors.insert(id,(name,radius,v));
            }
        }
        let mut targets=Vec::new();
        for n in seeds {
            let Some((name,r,v))=vectors.get(&n.id) else {
                targets.push(json!({"id":n.id,"name":format!("#{} (无坐标)",n.id),"type":n.source_type,"energy":n.energy}));
                continue;
            };
            let cos:std::collections::BTreeMap<_,_>=obs.calibration.superseded_ids.iter().filter_map(|&p| {
                let parent=obs.tag_vectors.get(&p)?;
                Some((p,if p==n.id {1.0} else {crate::rivermemo_topology_v3::cosine(parent,v)}))
            }).collect();
            let mut distances=std::collections::BTreeMap::new();
            let mut existing=std::collections::BTreeMap::new();
            for &s in &sources {
                if s==n.id {continue;}
                if let Some(w)=obs.release.index.link_weight(s,n.id){existing.insert(s,w);}
                let Some((_,rs,vs))=vectors.get(&s) else {continue};
                if let Ok(d)=field.index.exact_distance_at_radius(vs,*rs,v,*r) {if d.is_finite(){distances.insert(s,d);}}
            }
            targets.push(json!({"id":n.id,"name":name,"energy":n.energy,"type":n.source_type,"cos":cos,"distances":distances,"existing":existing}));
        }
        Ok(json!({"targets":targets,"preset":preset,"artifactSig":obs.artifact_sig}))
    }
}

impl Task for LightMemoTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<String> {
        let started = std::time::Instant::now();
        let plan: Plan = serde_json::from_str(&self.plan_json)
            .map_err(|e| Error::from_reason(format!("Invalid LightMemo plan: {e}")))?;
        if plan.query_tokens.len() > 256 {
            return Err(Error::from_reason(format!(
                "LIGHTMEMO_INVALID_PLAN: field=queryTokens.length actual={} max=256",
                plan.query_tokens.len()
            )));
        }
        if let Some((index, token)) = plan.query_tokens.iter().enumerate().find(|(_, t)| t.len() > 1024) {
            return Err(Error::from_reason(format!(
                "LIGHTMEMO_INVALID_PLAN: field=queryTokens[{index}].bytes actual={} max=1024",
                token.len()
            )));
        }
        let invalid = if plan.k == 0 || plan.k > 1000 {
            Some(format!("field=k actual={} min=1 max=1000", plan.k))
        } else if plan.candidate_k == 0 || plan.candidate_k > 2000 {
            Some(format!("field=candidateK actual={} min=1 max=2000", plan.candidate_k))
        } else if plan.model_sig.trim().is_empty() {
            Some("field=modelSig reason=empty".into())
        } else if plan.pelorus_sketch_margin.is_some_and(|v| !v.is_finite() || !(0.0..=2.0).contains(&v)) {
            Some("field=pelorusSketchMargin reason=expected_finite_0_to_2".into())
        } else if !plan.pelorus_route2 && (plan.pelorus_sketch_margin.is_some() || plan.pelorus_asym_lut) {
            Some("field=pelorusRoute2 reason=required_for_experimental_controls".into())
        } else if !matches!(plan.engine_mode.as_str(), "knn" | "rivermemo") {
            Some("field=engineMode reason=unsupported".into())
        } else if self.query.len() != self.dimension {
            Some(format!("field=query.length actual={} expected={}", self.query.len(), self.dimension))
        } else if self.query.iter().any(|v| !v.is_finite()) {
            Some("field=query reason=nonfinite".into())
        } else { None };
        if let Some(detail) = invalid {
            return Err(Error::from_reason(format!("LIGHTMEMO_INVALID_PLAN: {detail}")));
        }
        let _gate = crate::publication_gate::acquire_read(&self.db_path, &["*".into()])
            .map_err(Error::from_reason)?;
        let directory = std::path::Path::new(&self.db_path).parent().unwrap();
        // Strictly enforce L1 (PublicationGate) -> L2 (ReadPoolConn) -> L3 (GlobalChunksLock)
        // so LightMemo and RiverMemo V5 never invert lock acquisition order.
        let mut output = crate::storage::with_registered_read_transaction(
            &self.db_path, |connection| {
                let generation = crate::storage::read_generation(connection)?;
                let mut resident = self.table.lock()
                    .map_err(|_| "Global Chunk table lock poisoned".to_string())?;
                if resident.as_ref().is_some_and(|table|
                    !table.matches_model(self.dimension, &plan.model_sig)) {
                    *resident = None;
                }
                if resident.is_none() {
                    *resident = Some(GlobalChunks::production(self.dimension, &plan.model_sig)?);
                }
                let table = resident.as_mut().unwrap();
                if plan.ab_mode { table.enable_legacy(connection, directory)?; }
                else { table.disable_legacy()?; }
                let synchronized = table.synchronize(connection)?;
                table.compact_if_needed(connection)?;
                let diaries = plan.scope.diaries(connection)?;
                table.activate_partitions(connection, &diaries)?;
                // Count admitted rows during the scan instead of materializing a scope set.
                let mut scope_chunks = 0usize;
                let routing_config = FlatSearchConfig {
                    enabled: plan.pelorus_route2,
                    sketch_margin: plan.pelorus_sketch_margin,
                    kernel: if plan.pelorus_asym_lut { AsymKernel::Avx2Lut } else { AsymKernel::Auto },
                };
                let (ids, routing_stats) = if plan.ab_mode { table.search_with_config(
                    &self.query, plan.candidate_k.max(plan.k), &routing_config, |row| {
                        let admitted = plan.scope.admits(row, &diaries);
                        scope_chunks += usize::from(admitted);
                        admitted
                    },
                )? } else {
                    scope_chunks = table.rows.values().filter(|row| plan.scope.admits(row, &diaries)).count();
                    (Vec::new(), Default::default())
                };
                let scope_diagnostics = if plan.ab_mode || ids.is_empty() {
                    plan.scope.diagnose(connection,table,&diaries)?
                } else { Value::Null };
                let (warped_hits, warped_diagnostics) = if !plan.ab_mode || plan.warped_ab {
                    table.search_warped_with_replay(connection, &self.query, plan.candidate_k.max(plan.k),
                        plan.ab_mode && plan.warped_ab && plan.include_warped_replay,
                        |row| plan.scope.admits(row, &diaries))?
                } else { (Vec::new(), Value::Null) };
                let warped_distances = warped_hits.iter().copied()
                    .collect::<std::collections::HashMap<_,_>>();
                let all_ids = ids.iter().copied().chain(warped_hits.iter().map(|hit|hit.0))
                    .collect::<HashSet<_>>().into_iter().collect::<Vec<_>>();
                let vectors = crate::storage::load_vectors_by_ids(connection, "chunks", &all_ids, self.dimension)?;
                let mut candidates = ids.into_iter().filter_map(|id| {
                    vectors.get(&id).map(|vector| json!({
                        "id":id,"label":id,"chunkId":id,"vectorScore":cosine(&self.query, vector),
                        "bm25Score":0.0
                    }))
                }).collect::<Vec<_>>();
                candidates.sort_by(|a,b| b["vectorScore"].as_f64().unwrap()
                    .total_cmp(&a["vectorScore"].as_f64().unwrap())
                    .then(a["id"].as_i64().cmp(&b["id"].as_i64())));
                // Plain knn returns only the first k and nothing reads the rest of
                // the pool (keyword scores would, through idf and average length).
                if plan.engine_mode == "knn" && !plan.ab_mode
                    && !(plan.use_bm25 && !plan.query_tokens.is_empty()) {
                    candidates.truncate(plan.k);
                }
                let mut warped_candidates = warped_hits.iter().filter_map(|&(id,distance)| {
                    vectors.get(&id).map(|vector| json!({
                        "id":id,"label":id,"chunkId":id,"vectorScore":cosine(&self.query,vector),
                        "warpedDistance":distance,"warpedScore":-distance,"bm25Score":0.0
                    }))
                }).collect::<Vec<_>>();
                let mut hydrate = connection.prepare(
                    "SELECT c.content,f.path,f.diary_name,c.file_id FROM chunks c
                     JOIN files f ON f.id=c.file_id WHERE c.id=?1"
                ).map_err(|e| e.to_string())?;
                // Bounded candidate text only, never the full corpus.
                for candidate in candidates.iter_mut().chain(warped_candidates.iter_mut()) {
                    let id = candidate["id"].as_i64().unwrap();
                    let row: Option<(String,String,String,i64)> = hydrate.query_row([id],
                        |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?)))
                        .optional().map_err(|e| e.to_string())?;
                    if let Some((text,path,diary,file_id)) = row {
                        candidate["text"] = json!(text);
                        candidate["sourceFile"] = json!(path);
                        candidate["dbName"] = json!(diary);
                        candidate["fileId"] = json!(file_id);
                    }
                    candidate["score"] = candidate.get("warpedScore").unwrap_or(&candidate["vectorScore"]).clone();
                    candidate["hybridScore"] = candidate["vectorScore"].clone();
                    candidate["retrievalEngine"] = json!(
                        if candidate.get("warpedDistance").is_some() { "warped_chunks" } else { "tdb" });
                }
                if plan.use_bm25 && !plan.query_tokens.is_empty() {
                    score_keywords(&mut candidates, &plan.query_tokens);
                    score_keywords(&mut warped_candidates, &plan.query_tokens);
                }
                // Each native readout keeps its own recall pool. External tracks use the union.
                let tdb = candidates.iter().take(plan.k).cloned().collect::<Vec<_>>();
                let warped_top_k = warped_candidates.iter().take(plan.k).cloned().collect::<Vec<_>>();
                if plan.ab_mode && plan.warped_ab {
                    if let (Some(a),Some(b))=(&self.observation,&self.warped_observation) {
                        if a.release.generation!=b.release.generation || a.release.id!=b.release.id {return Err("RF_OBSERVATION_GENERATION_MISMATCH".into());}
                    }
                }
                let mut baseline_river = Value::Null;
                let mut warped_river = Value::Null;
                let variants: &[usize] = if !plan.ab_mode { &[1] }
                    else if plan.warped_ab { &[0, 1] } else { &[0] };
                for &variant in variants {
                if variant == 1 && plan.warped_river_input["tagRouting"]["used"].as_str() != Some("warped_ags") {
                    warped_river = json!({
                        "results":[], "pipelineVersion":"rivermemo-v5-warped",
                        "diagnostics":{"available":false,"reason":"Tag warped route unavailable; no cosine result presented as V5",
                            "tagRouting":plan.warped_river_input["tagRouting"]}
                    });
                    continue;
                }
                let candidates = if variant == 0 { &candidates } else { &warped_candidates };
                if variant == 1 && candidates.is_empty() {
                    warped_river = json!({
                        "results":[],"pipelineVersion":"rivermemo-v5-warped",
                        "diagnostics":{"available":false,"reason":"empty_chunk_candidates",
                            "tagRouting":plan.warped_river_input["tagRouting"],"scope":scope_diagnostics}
                    });
                    continue;
                }
                let mut current_river = Value::Null;
                let river = &mut current_river;
                if (plan.engine_mode == "rivermemo" || plan.ab_mode) && !candidates.is_empty() {
                    let mut input = if variant == 0 { plan.river_input.clone() }
                        else { plan.warped_river_input.clone() };
                    if !input.is_object() || plan.artifact_sig.is_empty()
                        || !input["observationHandle"].is_string() {
                        return Err("LIGHTMEMO_RIVER_OBSERVATION_UNAVAILABLE".into());
                    }
                    input["includeTrace"] = json!(plan.ab_mode);
                    input["linkLab"] = json!(variant==1 && plan.ab_mode && plan.link_lab && plan.include_file_tags);
                    input["dimension"] = json!(self.dimension);
                    input["topK"] = json!(if plan.ab_mode { candidates.len() } else { plan.k });
                    input["candidates"] = json!(candidates);
                    input["allowedFileIds"] = json!(candidates.iter()
                        .filter_map(|c| c["fileId"].as_i64()).collect::<HashSet<_>>());
                    *river = serde_json::from_str(&crate::rivermemo_topology_v3::run_native_with_observation(
                        &self.runtime, connection, &plan.artifact_sig, &input.to_string(),
                        if variant == 0 { self.observation.as_ref() } else { self.warped_observation.as_ref() },
                    )?).map_err(|e| e.to_string())?;
                    if plan.ab_mode {
                        // Export a bounded read-only view of this exact observation, never
                        // truncate the graph used by propagation or topology scoring.
                        let cached = match if variant == 0 { self.observation.as_ref() } else { self.warped_observation.as_ref() } {
                            Some(value) => value.clone(),
                            None => self.runtime.get_query_observation(
                                input["observationHandle"].as_str().unwrap(), &plan.artifact_sig)?,
                        };
                        let observation = &cached.observation;
                        let nodes = observation.nodes.iter().take(128).collect::<Vec<_>>();
                        let node_ids = nodes.iter().map(|node| node.id).collect::<HashSet<_>>();
                        let edges = observation.edges.iter()
                            .filter(|edge| node_ids.contains(&edge.source_id)
                                && node_ids.contains(&edge.target_id))
                            .take(256).collect::<Vec<_>>();
                        let mut names = connection.prepare("SELECT name FROM tags WHERE id=?1")
                            .map_err(|e| e.to_string())?;
                        let nodes = nodes.iter().map(|node| {
                            let mut value = serde_json::to_value(node).map_err(|e| e.to_string())?;
                            let name: Option<String> = names.query_row([node.id], |row| row.get(0))
                                .optional().map_err(|e| e.to_string())?;
                            value["name"] = json!(name);
                            Ok(value)
                        }).collect::<std::result::Result<Vec<Value>, String>>()?;
                        river["queryRiverGraph"] = json!({
                            "nodes": nodes, "edges": edges,
                            "totalNodes": observation.nodes.len(),
                            "totalEdges": observation.edges.len(),
                            "truncated": nodes.len() < observation.nodes.len()
                                || edges.len() < observation.edges.len(),
                            "diagnostics": observation.diagnostics
                        });
                        if variant == 1 && plan.include_warped_replay {
                            // This is the retained state-transition log, not the aggregate edge list.
                            const EXPORT_LIMIT: usize = 1024;
                            let transitions = &observation.transitions;
                            let shown = transitions.len().min(EXPORT_LIMIT);
                            let mut replay = serde_json::to_value(&transitions[..shown])
                                .map_err(|e| e.to_string())?;
                            for event in replay.as_array_mut().into_iter().flatten() {
                                for key in ["sourceId", "targetId"] {
                                    let id = event[key].as_i64().ok_or("Invalid replay tag ID")?;
                                    let name: Option<String> = names.query_row([id], |row| row.get(0))
                                        .optional().map_err(|e| e.to_string())?;
                                    event[if key == "sourceId" { "sourceName" } else { "targetName" }] = json!(name);
                                }
                            }
                            river["propagationReplay"] = json!({
                                "events": replay,
                                "retainedTotal": transitions.len(),
                                "engineTruncated": observation.transitions_truncated,
                                "exportTruncated": shown < transitions.len(),
                                "roundMass": observation.diagnostics.hop_in_flight_mass,
                                "stateTruncations": observation.diagnostics.state_truncations,
                                "stopDiagnostics": propagation_stop_diagnostics(observation)
                            });
                        }
                        river["requestedParameters"] = input["config"].clone();
                    }
                    let originals = candidates.iter().map(|c| (c["id"].as_i64().unwrap(), c))
                        .collect::<std::collections::HashMap<_,_>>();
                    if let Some(results) = river["results"].as_array_mut() {
                        for item in results {
                            let id = item["chunkId"].as_i64().ok_or("Invalid River Chunk identity")?;
                            let original = originals.get(&id).ok_or("River candidate escaped LightMemo scope")?;
                            for key in ["text","sourceFile","dbName","fileId","label","vectorScore"] {
                                item[key] = original[key].clone();
                            }
                            item["hybridScore"] = item["score"].clone();
                            item["retrievalEngine"] = json!(if variant == 1 { "rivermemo_v5" } else { "rivermemo_v4" });
                            item["riverMemo"] = json!({
                                "omega":item["omega"],"role":item["role"],
                                "regime":item["riverRegime"],"topologyBonus":item["topologyBonus"],
                                "anchorBonus":item["anchorBonus"]
                            });
                        }
                    }
                    if plan.ab_mode {
                        river["candidateDiagnostics"] = river["results"].clone();
                        if let Some(results) = river["results"].as_array_mut() {
                            results.truncate(plan.k);
                        }
                        river["diagnostics"]["returnedCandidates"] = json!(
                            river["results"].as_array().map_or(0, Vec::len));
                    }
                }
                if variant == 0 { baseline_river = current_river; } else {
                    if current_river.is_object() {
                        current_river["pipelineVersion"] = json!("rivermemo-v5-warped");
                        current_river["diagnostics"]["tagRouting"] = plan.warped_river_input["tagRouting"].clone();
                        current_river["diagnostics"]["chunkRouting"] = warped_diagnostics.clone();
                    }
                    warped_river = current_river;
                }
                }
                let river = if plan.ab_mode { baseline_river } else { warped_river.clone() };
                let mut comparison_pool = candidates.clone();
                let mut seen = comparison_pool.iter().filter_map(|c|c["id"].as_i64()).collect::<HashSet<_>>();
                for candidate in &warped_candidates {
                    if seen.insert(candidate["id"].as_i64().unwrap()) { comparison_pool.push(candidate.clone()); }
                }
                let degraded = !plan.ab_mode && plan.engine_mode == "rivermemo"
                    && river["diagnostics"]["available"] == json!(false);
                let results = if plan.engine_mode == "rivermemo" && !degraded {
                    river["results"].as_array().cloned().unwrap_or_default()
                } else if plan.ab_mode { tdb.clone() } else { warped_top_k.clone() };
                let file_tags = if plan.ab_mode && plan.include_file_tags {
                    Some(lab_file_tags(connection, &comparison_pool)?)
                } else { None };
                let mut out = json!({
                    "schema":"vcp-lightmemo-result-v1","results":results,
                    "tdbTopK":tdb,"river":river,
                    "warpedTopK":warped_top_k,"warpedRiver":warped_river,
                    "recallPools":if plan.warped_ab { json!({
                        "tdb":candidates.iter().map(|c|c["id"].clone()).collect::<Vec<_>>(),
                        "warped":warped_hits.iter().map(|h|h.0).collect::<Vec<_>>(),
                        "overlap":candidates.iter().filter(|c|warped_distances.contains_key(&c["id"].as_i64().unwrap())).count()
                    }) } else { Value::Null },
                    "comparisonPool":if plan.ab_mode { comparison_pool } else { Vec::new() },
                    "diagnostics":{"scopeChunks":scope_chunks,"candidateCount":vectors.len(),
                        "synchronizedRows":synchronized,"databaseGeneration":generation,
                        "bm25Mode":"candidate-substring-tf-v1","ffiTrips":1,
                        "scope":scope_diagnostics,"degraded":degraded,
                        "retrievalEngine":if !plan.ab_mode && !degraded && plan.engine_mode=="rivermemo" {
                            "rivermemo_v5" } else if !plan.ab_mode { "warped_ann" } else { "ab" },
                        "legacyResident":table.legacy_resident(),
                        "warpedChunks":warped_diagnostics,
                        "routingMode":if !plan.ab_mode { "warped_chunks" }
                            else if plan.pelorus_route2 { "pelorus-route2" } else { "legacy-sm-l2" },
                        "routing":{"admitted":routing_stats.admitted,
                            "symmetricScored":routing_stats.symmetric_scored,
                            "asymmetricScored":routing_stats.asymmetric_scored,
                            "sketchTested":routing_stats.sketch_tested,
                            "sketchRejected":routing_stats.sketch_rejected,
                            "peakPool":routing_stats.peak_pool,
                            "statisticalSketchFilter":plan.pelorus_sketch_margin.is_some()}}
                });
                if let Some(tags) = file_tags { out["fileTags"] = tags; }
                // TDB snapshot publication remains independently scheduled and policy-gated.
                // Explicit warped AB may publish its separate rebuildable derived sidecar.
                table.last_used = std::time::Instant::now();
                drop(resident);
                if plan.ab_mode && plan.warped_ab && plan.include_file_tags && plan.link_lab {
                    out["linkLab"] = self.link_measurements(connection, &plan, &out["fileTags"])
                        .unwrap_or_else(|reason| json!({"unavailable":reason}));
                }
                Ok(out)
            },
        ).map_err(Error::from_reason)?;
        output["diagnostics"]["totalMs"] = json!(started.elapsed().as_secs_f64()*1000.);
        Ok(output.to_string())
    }

    fn resolve(&mut self, _env: Env, output: String) -> Result<String> { Ok(output) }
}

pub struct GlobalChunkCheckpointTask {
    pub(crate) db_path: String,
    pub(crate) dimension: usize,
    pub(crate) model: String,
    pub(crate) threshold: f64,
    pub(crate) allow_initial: bool,
    pub(crate) table: Arc<Mutex<Option<GlobalChunks>>>,
}

impl Task for GlobalChunkCheckpointTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<String> {
        let _gate = crate::publication_gate::acquire_read(&self.db_path, &["*".into()])
            .map_err(Error::from_reason)?;
        let directory = std::path::Path::new(&self.db_path).parent()
            .ok_or_else(|| Error::from_reason("Invalid global Chunk database directory"))?;
        // Acquire L2 (ReadPoolConn) before L3 (GlobalChunksLock), and complete
        // baseline delta inspection on the same connection without re-entering read_pool.
        let prepared = crate::storage::with_registered_read_transaction(&self.db_path, |connection| {
            let mut resident = self.table.lock()
                .map_err(|_| "Global Chunk table lock poisoned".to_string())?;
            // Do not rebuild an evicted table just to persist it.
            let Some(table) = resident.as_mut() else {
                return Ok(None);
            };
            if !table.matches_model(self.dimension, &self.model) {
                return Err("Global Chunk checkpoint model mismatch".to_string());
            }
            let last_used = table.last_used;
            let step = (|| -> std::result::Result<(u64, Option<(i64, &'static str, Vec<u8>, String, Vec<crate::global_chunks::ChunkHeader>)>), String> {
                let generation = crate::storage::read_generation(connection)?;
                table.synchronize(connection)?;
                table.compact_if_needed(connection)?;
                let prep = table.prepare_checkpoint_in_tx(
                    connection,
                    directory,
                    self.threshold,
                    self.allow_initial,
                )?;
                Ok((generation, prep))
            })();
            // Background checkpoint work is not retrieval activity, including
            // failed synchronization and memory compaction.
            table.last_used = last_used;
            let (generation, prep) = step?;
            Ok(prep.map(|(baseline_gen, slot, routing, facts, rows)| (
                generation,
                baseline_gen,
                slot,
                routing,
                facts,
                rows,
            )))
        }).map_err(Error::from_reason)?;
        let Some((database_generation, generation, slot, routing, captured_facts, rows)) = prepared else {
            return Ok(json!({"published":false,"factsCommitted":false}).to_string());
        };
        let published = GlobalChunks::publish_prepared_checkpoint(
            &self.db_path,
            directory,
            database_generation,
            self.dimension,
            self.model.clone(),
            generation,
            slot,
            routing,
            captured_facts,
            rows,
        ).map_err(Error::from_reason)?;
        Ok(json!({"published":published,"factsCommitted":false}).to_string())
    }

    fn resolve(&mut self, _env: Env, output: String) -> Result<String> { Ok(output) }
}

// Reuse seed-validation counts; null rounds mean no branch recording was requested.
fn propagation_stop_diagnostics(observation: &crate::memo_sensing::SenseOutput) -> Value {
    let diagnostics = &observation.diagnostics;
    json!({
        "seedInputs": diagnostics.seed_nodes,
        "acceptedSeedStates": diagnostics.accepted_seed_nodes,
        "invalidSeedInputs": diagnostics.invalid_seed_nodes,
        "missingSeedInputs": diagnostics.missing_seed_nodes,
        "duplicateSeedInputs": diagnostics.duplicate_seed_nodes,
        "rounds": observation.propagation_rounds
    })
}

/// Transitional bounded lexical evidence, not an independent global BM25 recall route.
fn score_keywords(candidates: &mut [Value], tokens: &[String]) {
    let texts = candidates.iter().map(|c| c["text"].as_str().unwrap_or("").to_lowercase())
        .collect::<Vec<_>>();
    let lengths = texts.iter().map(|t| t.chars().count().max(1) as f64).collect::<Vec<_>>();
    let avg = lengths.iter().sum::<f64>() / lengths.len().max(1) as f64;
    let mut scores = vec![0.; texts.len()];
    // Input order, first occurrence: a fixed summation order makes scores reproducible.
    let mut seen = HashSet::new();
    let mut counts = vec![0usize; texts.len()];
    for token in tokens.iter().filter(|t| !t.is_empty()) {
        if !seen.insert(token.as_str()) { continue; }
        for (count, text) in counts.iter_mut().zip(&texts) {
            *count = text.matches(token.as_str()).count();
        }
        let df = counts.iter().filter(|count| **count > 0).count() as f64;
        let idf = ((texts.len() as f64-df+0.5)/(df+0.5)+1.).ln();
        for (i,&count) in counts.iter().enumerate() {
            let tf = count as f64;
            if tf > 0. { scores[i] += idf*tf*2.5/(tf+1.5*(0.25+0.75*lengths[i]/avg)); }
        }
    }
    for (candidate, score) in candidates.iter_mut().zip(scores) {
        candidate["bm25Score"] = json!(score);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn link_lab_uses_real_trained_radii_and_exclusive_sources() {
        use crate::memo_sensing::{sense_typed,SenseInput,SenseSeed,SenseConfig};
        use crate::warped_tag_field::{tests::fixture,Preset,WarpedTagField};
        let (db,mut graph)=fixture();
        db.execute_batch("ALTER TABLE tags ADD COLUMN name TEXT; UPDATE tags SET name='tag'||id;").unwrap();
        graph.row_offsets=vec![0;graph.node_ids.len()+1];
        let field=Arc::new(WarpedTagField::build(&db,"a",&graph,3,Preset::Locked2).unwrap());
        let graph=Arc::new(graph.prepared());
        let runtime=Arc::new(MemoRuntime::new());
        runtime.warped_fields.write().unwrap().insert(Preset::Locked2,field.clone());
        let obs=sense_typed(&graph,"a",SenseInput{query_id:None,config:SenseConfig::default(),seeds:vec![SenseSeed{id:1,energy:1.,source_type:"seed".into()}]}).unwrap();
        let mut pool=crate::storage::TagVectorPool::new();
        crate::storage::ensure_tag_vectors_loaded(&db,&mut pool,&[1,2],3).unwrap();
        let expected=field.index.exact_distance(&pool[&2],field.index.node_radius(1).unwrap(),&pool[&1],0).unwrap();
        let mut cal=crate::rivermemo_topology_v3::QueryCalibration::default();cal.superseded_ids=vec![1];
        let handle=runtime.store_query_observation("a",obs,vec![1.,0.,0.],vec![],vec![],vec![],vec![],vec![],vec![],vec![],Arc::new(pool),7,cal,graph,Default::default()).unwrap();
        let task=LightMemoTask{warped_observation:Some(runtime.get_query_observation(&handle,"a").unwrap()),runtime,dimension:3,db_path:String::new(),query:vec![],plan_json:String::new(),table:Default::default(),observation:None};
        let plan=serde_json::from_value(json!({"scope":{},"modelSig":"m","k":10,"engineMode":"rivermemo","warpedRiverInput":{"tagRouting":{"preset":"locked_2"}}})).unwrap();
        let lab=task.link_measurements(&db,&plan,&json!({"7":[{"id":1,"globalFileUnique":true},{"id":2,"globalFileUnique":true},{"id":3,"globalFileUnique":false}]})).unwrap();
        assert_eq!(lab["targets"][0]["distances"],json!({"2":expected}));
        assert_eq!(lab["targets"][0]["cos"]["1"],1.0);
    }

    #[test]
    fn lab_tags_are_file_unique_across_the_database_not_the_pool() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE tags(id INTEGER PRIMARY KEY,name TEXT);
            CREATE TABLE file_tags(file_id INTEGER,tag_id INTEGER,position INTEGER);
            INSERT INTO tags VALUES(1,'shared'),(2,'only');
            INSERT INTO file_tags VALUES(7,1,2),(7,2,1),(99,1,1);").unwrap();
        let facts = lab_file_tags(&db, &[json!({"fileId":7}),json!({"fileId":7}),json!({"fileId":8})]).unwrap();
        assert_eq!(facts, json!({"7":[{"id":2,"name":"only","position":1,"globalFileUnique":true},
            {"id":1,"name":"shared","position":2,"globalFileUnique":false}],"8":[]}));
    }

    #[test]
    fn keyword_plan_boundaries_report_actual_field_before_database_access() {
        let mut task = LightMemoTask {
            db_path: "unregistered-lightmemo-test.sqlite".into(),
            dimension: 2, query: vec![1., 0.], plan_json: String::new(),
            table: Arc::new(Mutex::new(None)),
            runtime: Arc::new(MemoRuntime::new()),
            observation: None,
            warped_observation: None,
        };
        for count in [256, 257] {
            task.plan_json = json!({
                "scope": {"searchAll": true}, "modelSig": "test",
                "engineMode": "knn", "k": 1, "candidateK": 256,
                "queryTokens": (0..count).map(|i| format!("word_{i}")).collect::<Vec<_>>()
            }).to_string();
            let error = task.compute().unwrap_err().reason;
            if count == 257 {
                assert!(error.contains("field=queryTokens.length actual=257 max=256"), "{error}");
            } else {
                assert!(!error.contains("LIGHTMEMO_INVALID_PLAN"), "{error}");
            }
        }
        task.plan_json = json!({
            "scope": {"searchAll": true}, "modelSig": "test",
            "engineMode": "knn", "k": 1, "candidateK": 256,
            "queryTokens": ["汉".repeat(342)]
        }).to_string();
        let error = task.compute().unwrap_err().reason;
        assert!(error.contains("field=queryTokens[0].bytes actual=1026 max=1024"), "{error}");
    }

    #[test]
    fn keyword_scores_sum_in_token_order_and_repeat_bit_for_bit() {
        let texts: Vec<String> = (0..48).map(|i| (0..80)
            .map(|j| format!("W{} ", (i * 7 + j * 13) % 97)).collect()).collect();
        // Includes a duplicate and an empty token; both must be ignored.
        let tokens: Vec<String> = (0..96).map(|t| format!("w{t}"))
            .chain(["w5".to_string(), String::new()]).collect();
        let lowered = texts.iter().map(|t| t.to_lowercase()).collect::<Vec<_>>();
        let lengths = lowered.iter().map(|t| t.chars().count().max(1) as f64).collect::<Vec<_>>();
        let avg = lengths.iter().sum::<f64>() / lengths.len() as f64;
        let mut expected = vec![0.0_f64; lowered.len()];
        let mut seen = HashSet::new();
        for token in tokens.iter().filter(|t| !t.is_empty()) {
            if !seen.insert(token) { continue; }
            let df = lowered.iter().filter(|text| text.contains(token.as_str())).count() as f64;
            let idf = ((lowered.len() as f64-df+0.5)/(df+0.5)+1.).ln();
            for (i, text) in lowered.iter().enumerate() {
                let tf = text.matches(token.as_str()).count() as f64;
                if tf > 0. { expected[i] += idf*tf*2.5/(tf+1.5*(0.25+0.75*lengths[i]/avg)); }
            }
        }
        for _ in 0..8 {
            let mut candidates = texts.iter().map(|t| json!({"text": t})).collect::<Vec<_>>();
            score_keywords(&mut candidates, &tokens);
            for (candidate, expected) in candidates.iter().zip(&expected) {
                assert_eq!(candidate["bm25Score"].as_f64().unwrap().to_bits(), expected.to_bits());
            }
        }
    }

    #[test]
    fn native_filters_preserve_signature_dates_music_and_negative_cosine() {
        let root = std::env::temp_dir().join(format!("lightmemo-query-{}-{}",
            std::process::id(), std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir_all(&root).unwrap();
        let db = root.join("test.sqlite").to_string_lossy().into_owned();
        let (storage, _) = crate::storage::SqliteStorageEngine::open_and_init(
            &db, crate::storage::StorageOptions::default()).unwrap();
        storage.submit_write(|tx| {
            tx.execute_batch(
                "INSERT INTO files(id,path,diary_name,checksum,mtime,size) VALUES
                 (1,'a.txt','AliceDiary','a',0,0),(2,'m.txt','MusicDiary','m',0,0),
                 (3,'x.txt','已整理Alice','x',0,0),(4,'c.txt','Alice簇','c',0,0);"
            ).map_err(|e|e.to_string())?;
            for (id,file,text,value) in [
                (1,1,format!("{} Alice [2026-10-19]\nbody","前".repeat(30)),1_f32),
                (2,1,"[2025-01] Bob\nAlice body".into(),-1.),
                (3,2,"[2026-10-19] song".into(),1.),
                (4,3,"[2026-10-19] Alice".into(),1.),
                (5,4,"[2026-10-19] Alice".into(),1.),
            ] {
                let bytes = [value,0.].iter().flat_map(|v|v.to_le_bytes()).collect::<Vec<_>>();
                tx.execute("INSERT INTO chunks(id,file_id,chunk_index,content,vector)
                    VALUES (?1,?2,0,?3,?4)",rusqlite::params![id,file,text,bytes])
                    .map_err(|e|e.to_string())?;
            }
            Ok(crate::storage::WriteReceipt{
                operation:"fixture".into(),database_generation:0,facts_changed:true,
            })
        }).unwrap();
        let mut task = LightMemoTask {
            db_path:db.clone(),dimension:2,query:vec![1.,0.],
            plan_json:String::new(),table:Arc::new(Mutex::new(None)),
            runtime:Arc::new(MemoRuntime::new()),
            observation:None,
            warped_observation:None,
        };
        let run = |task:&mut LightMemoTask,scope:Value| {
            task.plan_json=json!({"scope":scope,"modelSig":"test","engineMode":"knn",
                "k":10,"candidateK":20}).to_string();
            serde_json::from_str::<Value>(&task.compute().unwrap()).unwrap()
        };
        let signature=run(&mut task,json!({"maid":"Alice","excludedFolders":["MusicDiary"]}));
        assert_eq!(signature["results"].as_array().unwrap().len(),1);
        assert_eq!(signature["results"][0]["id"],1);
        let folder=run(&mut task,json!({"folders":["Alice"],"timeRange":{"start":20250101,"end":20250131}}));
        assert_eq!(folder["results"][0]["id"],2);
        assert_eq!(folder["results"][0]["vectorScore"],-1.);
        let music=run(&mut task,json!({"folders":["MusicDiary"],"includeMusic":true,
            "excludedFolders":["MusicDiary"]}));
        assert_eq!(music["results"][0]["id"],3);
        let excluded=run(&mut task,json!({"searchAll":true,"excludedFolders":["MusicDiary"]}));
        assert_eq!(excluded["results"].as_array().unwrap().len(),2);
        for filter in [json!({"searchAll":true}),json!({"folders":["AliceDiary","已整理Alice"]})] {
            let mut scope = filter;
            scope["labFilters"] = json!(true);
            scope["maid"] = json!("Bob");
            let lab = run(&mut task,scope);
            assert_eq!(lab["diagnostics"]["scopeChunks"],1);
            assert_eq!(lab["results"][0]["id"],2);
        }
        let exact=run(&mut task,json!({"labFilters":true,"folders":["Alice"]}));
        assert_eq!(exact["diagnostics"]["scopeChunks"],0);
        // Scope size counts admitted rows, independent of the candidate limit.
        assert_eq!(signature["diagnostics"]["scopeChunks"],1);
        assert_eq!(folder["diagnostics"]["scopeChunks"],1);
        assert_eq!(excluded["diagnostics"]["scopeChunks"],2);
        // Request-local Route 2 keeps scope and original-SQL exact score contracts.
        for (scope, expected) in [
            (json!({"maid":"Alice","excludedFolders":["MusicDiary"]}), &signature),
            (json!({"folders":["Alice"],"timeRange":{"start":20250101,"end":20250131}}), &folder),
            (json!({"searchAll":true,"excludedFolders":["MusicDiary"]}), &excluded),
        ] {
            task.plan_json = json!({"scope":scope,"modelSig":"test","engineMode":"knn",
                "k":10,"candidateK":20,"pelorusRoute2":true}).to_string();
            let routed: Value = serde_json::from_str(&task.compute().unwrap()).unwrap();
            assert_eq!(routed["results"], expected["results"]);
            assert_eq!(routed["diagnostics"]["scopeChunks"], expected["diagnostics"]["scopeChunks"]);
            assert_eq!(routed["diagnostics"]["routingMode"], "warped_chunks");
            assert_eq!(routed["diagnostics"]["legacyResident"], false);
            assert_eq!(routed["diagnostics"]["routing"]["sketchRejected"], 0);
        }
        for extra in [
            json!({"pelorusSketchMargin":0.2}),
            json!({"pelorusRoute2":true,"pelorusSketchMargin":-0.1}),
            json!({"pelorusAsymLut":true}),
        ] {
            let mut plan = json!({"scope":{"searchAll":true},"modelSig":"test",
                "engineMode":"knn","k":10,"candidateK":20});
            plan.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            task.plan_json = plan.to_string();
            assert!(task.compute().unwrap_err().reason.contains("LIGHTMEMO_INVALID_PLAN"));
        }
        // knn with k below the pool returns the same leading rows, fully hydrated.
        task.plan_json=json!({"scope":{"searchAll":true,"excludedFolders":["MusicDiary"]},
            "modelSig":"test","engineMode":"knn","k":1,"candidateK":20}).to_string();
        let top=serde_json::from_str::<Value>(&task.compute().unwrap()).unwrap();
        assert_eq!(top["results"],json!([excluded["results"][0].clone()]));
        assert_eq!(top["warpedTopK"],top["results"]);
        assert!(top["tdbTopK"].as_array().unwrap().is_empty());
        assert_eq!(top["diagnostics"]["legacyResident"],false);
        let denied=run(&mut task,json!({"exactDiaryNames":["AliceDiary"],"allowedFileIds":[]}));
        assert!(denied["results"].as_array().unwrap().is_empty());
        let exact=run(&mut task,json!({"exactDiaryNames":["AliceDiary"],"allowedFileIds":[1],"deniedFileIds":[2]}));
        assert_eq!(exact["results"].as_array().unwrap().len(),2);
        assert_eq!(top["diagnostics"]["candidateCount"],2);
        assert_eq!(top["diagnostics"]["scopeChunks"],2);
        assert!(!std::fs::read_dir(&root).unwrap().any(|entry|
            entry.unwrap().file_name().to_string_lossy().contains(".vec")));
        crate::storage::with_registered_read_transaction(&db, |connection| {
            let count: i64 = connection.query_row(
                "SELECT COUNT(*) FROM global_chunk_index_baselines",
                [], |row| row.get(0),
            ).map_err(|error| error.to_string())?;
            assert_eq!(count, 0);
            Ok(())
        }).unwrap();
        let idle_since = std::time::Instant::now() - std::time::Duration::from_secs(120);
        task.table.lock().unwrap().as_mut().unwrap().last_used = idle_since;
        let mut checkpoint = GlobalChunkCheckpointTask {
            db_path: db.clone(), dimension: 2, model: "test".into(),
            threshold: 0.05, allow_initial: false, table: task.table.clone(),
        };
        let receipt: Value = serde_json::from_str(&checkpoint.compute().unwrap()).unwrap();
        assert_eq!(receipt["published"], false);
        assert_eq!(task.table.lock().unwrap().as_ref().unwrap().last_used, idle_since);
        assert!(!std::fs::read_dir(&root).unwrap().any(|entry|
            entry.unwrap().file_name().to_string_lossy().contains(".vec")));
        drop(checkpoint);
        drop(task);
        storage.shutdown().unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn concurrent_lightmemo_and_river_lock_order_never_deadlocks_under_min_read_pool() {
        let root = std::env::temp_dir().join(format!(
            "lightmemo-river-dag-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let db = root.join("test.sqlite").to_string_lossy().into_owned();
        let mut opts = crate::storage::StorageOptions::default();
        opts.read_pool_size = 2;
        let (storage, _) = crate::storage::SqliteStorageEngine::open_and_init(&db, opts).unwrap();
        storage.submit_write(|tx| {
            tx.execute_batch(
                "INSERT INTO files(id,path,diary_name,checksum,mtime,size) VALUES (1,'a.txt','AliceDiary','a',0,0);"
            ).map_err(|e| e.to_string())?;
            let bytes = [1_f32, 0.].iter().flat_map(|v| v.to_le_bytes()).collect::<Vec<_>>();
            tx.execute(
                "INSERT INTO chunks(id,file_id,chunk_index,content,vector) VALUES (1,1,0,'[2026-10-19] Alice',?1)",
                [bytes],
            ).map_err(|e| e.to_string())?;
            Ok(crate::storage::WriteReceipt {
                operation: "fixture".into(),
                database_generation: 0,
                facts_changed: true,
            })
        }).unwrap();

        let shared_table: Arc<Mutex<Option<GlobalChunks>>> = Arc::new(Mutex::new(None));
        let runtime = Arc::new(MemoRuntime::new());
        let barrier = Arc::new(std::sync::Barrier::new(6));
        let mut handles = Vec::new();

        for worker_idx in 0..6 {
            let db_clone = db.clone();
            let table_clone = shared_table.clone();
            let runtime_clone = runtime.clone();
            let barrier_clone = barrier.clone();
            handles.push(std::thread::spawn(move || {
                barrier_clone.wait();
                for _ in 0..15 {
                    if worker_idx % 2 == 0 {
                        let mut lm_task = LightMemoTask {
                            db_path: db_clone.clone(),
                            dimension: 2,
                            query: vec![1., 0.],
                            plan_json: json!({
                                "scope": {"searchAll": true},
                                "modelSig": "test",
                                "engineMode": "knn",
                                "k": 5,
                                "candidateK": 10
                            }).to_string(),
                            table: table_clone.clone(),
                            runtime: runtime_clone.clone(),
                            observation: None,
                            warped_observation: None,
                        };
                        let out: Value = serde_json::from_str(&lm_task.compute().unwrap()).unwrap();
                        assert_eq!(out["results"].as_array().unwrap().len(), 1);
                    } else {
                        // Simulate NativeRiverQueryTask path: L1(Gate) -> L2(ReadTx) -> L3(TableLock)
                        let _gate = crate::publication_gate::acquire_read(&db_clone, &["*".into()]).unwrap();
                        crate::storage::with_registered_read_transaction(&db_clone, |conn| {
                            let _ = crate::storage::read_generation(conn)?;
                            let mut guard = table_clone.lock().map_err(|_| "poisoned".to_string())?;
                            if guard.is_none() {
                                *guard = Some(GlobalChunks::production(2, "test")?);
                            }
                            let table = guard.as_mut().unwrap();
                            table.disable_legacy()?;
                            table.synchronize(conn)?;
                            let diaries = HashSet::from(["AliceDiary".to_string()]);
                            table.activate_partitions(conn, &diaries)?;
                            let (hits, _) = table.search_warped(conn, &[1., 0.], 5, |r| r.diary == "AliceDiary")?;
                            assert_eq!(hits.len(), 1);
                            Ok(())
                        }).unwrap();
                    }
                }
            }));
        }

        for h in handles {
            h.join().unwrap();
        }
        storage.shutdown().unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }
}

/// Explicit maintenance only; no query embedding or scope is involved.
pub struct WarpedChunkPreparationTask {
    pub(crate) db_path: String,
    pub(crate) dimension: usize,
    pub(crate) model: String,
    pub(crate) force: bool,
    pub(crate) table: Arc<Mutex<Option<GlobalChunks>>>,
}
impl Task for WarpedChunkPreparationTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<String> {
        let _gate = crate::publication_gate::acquire_read(&self.db_path,&["*".into()])
            .map_err(Error::from_reason)?;
        let result = crate::storage::with_registered_read_transaction(&self.db_path,|connection| {
            let mut resident = self.table.lock()
                .map_err(|_| "Global Chunk table lock poisoned".to_string())?;
            // Forced maintenance re-reads SQL instead of trusting a cached TDB snapshot.
            // Publish the replacement in memory only after successful field preparation.
            let mut replacement = if self.force {
                Some(GlobalChunks::production(self.dimension,&self.model)?)
            } else if resident.as_ref().is_none_or(|table|
                !table.matches_model(self.dimension,&self.model)) {
                Some(GlobalChunks::production(self.dimension,&self.model)?)
            } else { None };
            let table = match replacement.as_mut() {
                Some(table) => table,
                None => resident.as_mut().unwrap(),
            };
            let synchronized = table.synchronize(connection)?;
            let mut result = table.prepare_warped(connection,self.force)?;
            result["synchronizedRows"] = json!(synchronized);
            result["databaseGeneration"] = json!(crate::storage::read_generation(connection)?);
            result["dimension"] = json!(self.dimension);
            result["modelSig"] = json!(self.model);
            if let Some(table) = replacement { *resident = Some(table); }
            Ok(result)
        }).map_err(Error::from_reason)?;
        Ok(result.to_string())
    }
    fn resolve(&mut self,_env:Env,output:String)->Result<String> { Ok(output) }
}

#[cfg(test)]
mod scope_diagnostic_tests {
    use super::*;

    #[test]
    fn maid_first_line_empty_is_distinct_from_missing_diary_and_empty_corpus() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE kbm_runtime_meta(key TEXT PRIMARY KEY,value TEXT);
             INSERT INTO kbm_runtime_meta VALUES('global_chunk_facts','1');
             CREATE TABLE files(id INTEGER PRIMARY KEY,diary_name TEXT,metadata_version INTEGER);
             INSERT INTO files VALUES(1,'小克的消费研究',1),(2,'其他目录',1);
             CREATE TABLE chunks(id INTEGER PRIMARY KEY,file_id INTEGER,content TEXT,vector BLOB,
                 vector_version INTEGER,metadata_version INTEGER);
             INSERT INTO chunks VALUES(1,1,'[2026-11-17] 手机研究
正文署名小克',X'0000803f00000000',1,1);
             INSERT INTO chunks VALUES(2,2,'[2026-11-17] 其他',X'0000803f00000000',1,1);
             BEGIN;"
        ).unwrap();
        let mut table = GlobalChunks::empty(2,"test").unwrap();
        table.synchronize(&db).unwrap();
        let diagnose = |scope: Value| {
            let scope:Scope = serde_json::from_value(scope).unwrap();
            let diaries = scope.diaries(&db).unwrap();
            scope.diagnose(&db,&table,&diaries).unwrap()
        };
        let maid = diagnose(json!({"maid":"小克"}));
        assert_eq!(maid["globalValidChunks"],2);
        assert_eq!(maid["matchedDiaryCount"],1);
        assert_eq!(maid["diaryChunks"],1);
        assert_eq!(maid["afterTimeChunks"],1);
        assert_eq!(maid["afterMaidChunks"],0);
        assert_eq!(maid["emptyReason"],"maid_signature_filter_empty");
        assert_eq!(diagnose(json!({"maid":"不存在"}))["emptyReason"],"no_matching_diaries");
        assert_eq!(diagnose(json!({"folders":["小克"]}))["afterMaidChunks"],1);
        assert_eq!(diagnose(json!({"searchAll":true}))["afterMaidChunks"],2);
        assert_eq!(diagnose(json!({"folders":["小克"],"timeRange":{"start":20250101,"end":20250131}}))
            ["emptyReason"],"time_filter_empty");
        let empty=GlobalChunks::empty(2,"test").unwrap();
        let scope=Scope {search_all:true,..Default::default()};
        let raw=scope.diagnose(&db,&empty,&scope.diaries(&db).unwrap()).unwrap();
        assert_eq!(raw["emptyReason"],"no_valid_global_chunks");
        assert_eq!(raw["sqlChunks"],2);
        assert_eq!(raw["sqlVectorChunks"],2);
    }
}