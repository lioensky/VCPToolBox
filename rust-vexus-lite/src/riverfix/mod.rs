pub(crate) mod maintenance;
pub(crate) mod memory;
pub(crate) mod release;
pub(crate) mod catalog;
pub(crate) mod compile;
pub(crate) mod candidate;
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

pub(crate) fn reserved(path: &str) -> bool {
    path.split(['/', '\\']).next().is_some_and(|p| p.trim_end_matches(['.', ' ']).eq_ignore_ascii_case("RiverFix"))
}

#[derive(Serialize, Debug)]
pub(crate) struct Document {
    title: String,
    reason: Option<String>,
    edges: Vec<Edge>,
}
#[derive(Serialize, Debug)]
struct Edge {
    source: String,
    target: String,
    weight: f64,
    lines: Vec<usize>,
}

// Parse only. Neither successful parsing nor a file's author grants publication.
pub(crate) fn parse(text: &str) -> Result<Document, String> {
    if text.len() > 262144 { return Err("RF_DOCUMENT_LIMIT".into()); }
    let mut title = None;
    let mut reason = None;
    let mut edges = BTreeMap::<(&str,&str),Edge>::new();
    for (i,raw) in text.trim_start_matches('\u{feff}').lines().enumerate() {
        let n = i + 1;
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') { continue; }
        let bad = || format!("RF_INVALID_LINE:{n}");
        if line.len()>4096 || line.chars().any(char::is_control) { return Err(bad()); }
        let (key,value) = line.split_once(':').ok_or_else(bad)?;
        let value = value.trim();
        if value.is_empty() { return Err(bad()); }
        match key {
            "Title" if title.is_none() => { title=Some(value.to_owned()); continue; },
            "Reason" if reason.is_none() => { reason=Some(value.to_owned()); continue; },
            "Link" => (),
            _ => return Err(bad()),
        }
        let (body,weight) = if let Some(prefix)=value.strip_suffix(']') {
            let (b,w)=prefix.rsplit_once('[').ok_or_else(bad)?;
            let w=w.trim().parse::<f64>().map_err(|_|bad())?;
            if !(-1.0..=2.0).contains(&w) { return Err(bad()); }
            (b.trim(),if w==0.0 {0.0} else {w})
        } else { (value,1.0) };
        let both=body.contains('↔');
        if both && body.contains('→') { return Err(bad()); }
        let tags:Vec<_>=body.split(if both {'↔'} else {'→'}).map(str::trim).collect();
        if !(2..=16).contains(&tags.len()) || tags.iter().any(|t| t.is_empty() || t.chars().count()>128 || t.contains(['[',']','≡','←','<','>','\u{feff}','\u{200b}'])) { return Err(bad()); }
        let mut insert=|s,t| -> Result<(),String> {
            if s==t { return Err(bad()); }
            let edge=edges.entry((s,t)).or_insert_with(|| Edge{source:String::from(s),target:String::from(t),weight,lines:vec![]});
            if edge.weight!=weight { return Err(format!("RF_CONFLICT:{}:{n}",edge.lines[0])); }
            if edge.lines.last()!=Some(&n) { edge.lines.push(n); }
            Ok(())
        };
        for pair in tags.windows(2) {
            insert(pair[0],pair[1])?;
            if both { insert(pair[1],pair[0])?; }
        }
        if edges.len()>1024 { return Err("RF_EDGE_LIMIT".into()); }
    }
    if edges.is_empty() { return Err("RF_NO_LINKS".into()); }
    Ok(Document {title:title.ok_or("RF_NO_TITLE")?,reason,edges:edges.into_values().collect()})
}

#[derive(Default)]
pub(crate) struct WitnessIndex {
    rows: HashMap<i64, BTreeMap<i64, f64>>,
    vectors: HashMap<i64, Arc<memory::Payload>>,
}
#[derive(Clone, Copy, Serialize)]
#[serde(rename_all="camelCase")]
pub(crate) struct Evidence {
    source_id:i64, target_id:i64, weight:f64, endpoint_cosine:f64, original:f64, pub affinity:f64,
}
impl WitnessIndex {
    #[cfg(test)]
    pub(crate) fn insert(&mut self,s:i64,t:i64,w:f64,v:Vec<f32>,dim:usize)->Result<(),String>{
        // Negative targets are asset-local semantic slots, not Tag IDs.
        if s<=0 || t==0 || s==t || !(-1.0..=2.0).contains(&w) {return Err("RF_BAD_EDGE".into());}
        if w==0.0 {return Ok(());}
        if self.vectors.get(&t).is_some_and(|old|old.0!=v) {return Err("RF_CONFLICT".into());}
        self.vectors.insert(t,memory::intern("probe",v,dim)?);
        self.link(s,t,w)
    }
    fn link(&mut self,s:i64,t:i64,w:f64)->Result<(),String>{
        if s<=0 || t==0 || s==t || !(-1.0..=2.0).contains(&w) || w==0.0 || (w<0.0 && t<0) || !self.vectors.contains_key(&t) {return Err("RF_BAD_EDGE".into());}
        if self.rows.get(&s).and_then(|r|r.get(&t)).is_some_and(|old|*old!=w) {return Err("RF_CONFLICT".into());}
        self.rows.entry(s).or_default().insert(t,w);
        Ok(())
    }
    pub(crate) fn is_empty(&self)->bool {self.rows.is_empty()}
    pub(crate) fn link_weight(&self, s:i64, t:i64)->Option<f64>{ self.rows.get(&s)?.get(&t).copied() }
    pub(crate) fn best(&self,ids:impl Iterator<Item=i64>,original:f64, similarity:impl Fn(i64,&[f32])->f64)->Option<Evidence>{
        let mut winner:Option<Evidence>=None;
        for s in ids {
            let Some(row)=self.rows.get(&s) else {continue};
            for (&t,&w) in row {
                if w < 0.0 { continue; }
                let c=similarity(t,&self.vectors[&t].0);
                if !c.is_finite() || c<=original {continue;}
                // Compare all witnesses against the SAME baseline. Never chain gains.
                let affinity=if w==1.0 {c.min(1.0)} else {(original+w*(c-original)).min(1.0)};
                if affinity>winner.map_or(original,|e|e.affinity) {
                    winner=Some(Evidence{source_id:s,target_id:t,weight:w,endpoint_cosine:c,original,affinity});
                }
            }
        }
        winner
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parse_adjacent_only(){
        let d=parse("\u{feff}Title: x\r\nLink: 甲 → 乙 → 丙 [2]\nLink: 甲 → 乙 [2]\nLink: 丁 ↔ 乙 [0]").unwrap();
        assert_eq!(d.edges.len(),4);
        assert_eq!(parse("Title:x\nLink:A→B [-1]").unwrap().edges[0].weight, -1.0);
        assert!(d.edges.iter().any(|e|e.lines==[2,3]));
        assert_eq!(parse("Title:x\nLink:A → B").unwrap().edges[0].weight,1.0);
    }
    #[test]
    fn fail_closed(){
        for l in ["A→A","A→","A→B [NaN]","A→B [2.1]","A→B [-1.01]","A→B ↔ C","A→B\nLink:A→B [0]","A→B\nTag:x"] {assert!(parse(&format!("Title:x\nLink:{l}")).is_err());}
        assert!(reserved("riverFIX/sub/x.md") && !reserved("RiverFixNotes/x.txt"));
    }
    #[test]
    fn local_gain_and_no_cascade(){
        for (w,expected) in [(0.,0.5),(0.5,0.625),(1.,0.75),(1.5,0.875),(2.,1.)] {
            let mut idx=WitnessIndex::default();
            for s in [1,2] {idx.insert(s,3,w,vec![1.],1).unwrap();}
            idx.insert(3,4,2.,vec![1.],1).unwrap();
            assert_eq!(idx.best([1,2].into_iter(),0.5,|t,_|{assert_eq!(t,3);0.75}).map_or(0.5,|e|e.affinity),expected);
            assert!(idx.best([1].into_iter(),0.8,|_,_|0.7).is_none());
        }
    }
}
