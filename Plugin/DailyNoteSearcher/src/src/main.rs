use chrono::{DateTime, Utc};
use ignore::{WalkBuilder, WalkState};
use regex::Regex;
use serde::{
    de::{self, Deserializer, Unexpected},
    Deserialize, Serialize,
};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc, Condvar, Mutex,
};
use std::thread;
use std::time::Duration;

const MAX_FILE_SIZE: u64 = 1024 * 1024; // 1MB
const DEFAULT_MAX_RESULTS: usize = 200; // Engine-level default for internal callers
const DEFAULT_WINDOW_CHARS: usize = 100;
const MAX_OTHER_FOLDERS_SHOWN: usize = 12;
const MAX_CONCURRENT_INTERNAL_SEARCHES: usize = 4;
const MAX_CONCURRENT_AI_SEARCHES: usize = 2;
const MAX_BM25_CANDIDATE_LIMIT: usize = 200;

// --- Serde Deserialization Helpers ---

fn deserialize_bool_from_string_or_bool<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: Deserializer<'de>,
{
    struct BoolVisitor;
    impl<'de> de::Visitor<'de> for BoolVisitor {
        type Value = bool;

        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            formatter.write_str("a boolean or a string representing a boolean")
        }

        fn visit_bool<E>(self, value: bool) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            Ok(value)
        }

        fn visit_str<E>(self, value: &str) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            match value.trim().to_lowercase().as_str() {
                "true" | "1" => Ok(true),
                "false" | "0" => Ok(false),
                other => Err(de::Error::invalid_value(
                    Unexpected::Str(other),
                    &"true, false, 1, 0",
                )),
            }
        }
    }
    deserializer.deserialize_any(BoolVisitor)
}

fn deserialize_option_bool_from_string_or_bool<'de, D>(
    deserializer: D,
) -> Result<Option<bool>, D::Error>
where
    D: Deserializer<'de>,
{
    struct OptionalBoolVisitor;
    impl<'de> de::Visitor<'de> for OptionalBoolVisitor {
        type Value = Option<bool>;

        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            formatter.write_str("null, a boolean, or a string representing a boolean")
        }

        fn visit_none<E>(self) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            Ok(None)
        }

        fn visit_unit<E>(self) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            Ok(None)
        }

        fn visit_some<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
        where
            D: Deserializer<'de>,
        {
            deserialize_bool_from_string_or_bool(deserializer).map(Some)
        }

        fn visit_bool<E>(self, value: bool) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            Ok(Some(value))
        }

        fn visit_str<E>(self, value: &str) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            let trimmed = value.trim().to_lowercase();
            if trimmed.is_empty() {
                return Ok(None);
            }
            match trimmed.as_str() {
                "true" | "1" => Ok(Some(true)),
                "false" | "0" => Ok(Some(false)),
                other => Err(de::Error::invalid_value(
                    Unexpected::Str(other),
                    &"true, false, 1, 0",
                )),
            }
        }
    }
    deserializer.deserialize_option(OptionalBoolVisitor)
}

fn deserialize_usize_from_string_or_number<'de, D>(deserializer: D) -> Result<usize, D::Error>
where
    D: Deserializer<'de>,
{
    struct UsizeVisitor;
    impl<'de> de::Visitor<'de> for UsizeVisitor {
        type Value = usize;

        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            formatter.write_str("an unsigned integer or a string representing an unsigned integer")
        }

        fn visit_u64<E>(self, value: u64) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            Ok(value as usize)
        }

        fn visit_i64<E>(self, value: i64) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            if value >= 0 {
                Ok(value as usize)
            } else {
                Err(de::Error::custom("negative integer not allowed for usize"))
            }
        }

        fn visit_str<E>(self, value: &str) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            value.trim().parse::<usize>().map_err(|_| {
                de::Error::invalid_value(Unexpected::Str(value), &"an unsigned integer string")
            })
        }
    }
    deserializer.deserialize_any(UsizeVisitor)
}

fn deserialize_option_usize_from_string_or_number<'de, D>(
    deserializer: D,
) -> Result<Option<usize>, D::Error>
where
    D: Deserializer<'de>,
{
    struct OptionalUsizeVisitor;
    impl<'de> de::Visitor<'de> for OptionalUsizeVisitor {
        type Value = Option<usize>;

        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            formatter.write_str(
                "null, an unsigned integer, or a string representing an unsigned integer",
            )
        }

        fn visit_none<E>(self) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            Ok(None)
        }

        fn visit_unit<E>(self) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            Ok(None)
        }

        fn visit_some<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
        where
            D: Deserializer<'de>,
        {
            deserialize_usize_from_string_or_number(deserializer).map(Some)
        }

        fn visit_u64<E>(self, value: u64) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            Ok(Some(value as usize))
        }

        fn visit_i64<E>(self, value: i64) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            if value >= 0 {
                Ok(Some(value as usize))
            } else {
                Err(de::Error::custom("negative integer not allowed for usize"))
            }
        }

        fn visit_str<E>(self, value: &str) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }

            trimmed.parse::<usize>().map(Some).map_err(|_| {
                de::Error::invalid_value(Unexpected::Str(value), &"an unsigned integer string")
            })
        }
    }

    deserializer.deserialize_option(OptionalUsizeVisitor)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ReturnMode {
    Full,
    Window,
    Paragraph,
}

impl ReturnMode {
    fn from_str_opt(raw: Option<&str>) -> (Self, Option<String>) {
        match raw.map(|s| s.trim()).filter(|s| !s.is_empty()) {
            None => (ReturnMode::Full, None),
            Some(s) => match s.to_lowercase().as_str() {
                "full" | "all" | "text" => (ReturnMode::Full, None),
                "window" | "snippet" | "chars" | "context" | "context_chars" => {
                    (ReturnMode::Window, None)
                }
                "paragraph" | "para" | "paragraphs" => (ReturnMode::Paragraph, None),
                _ => (
                    ReturnMode::Full,
                    Some(format!("未知模式'{}'已回退全文", s)),
                ),
            },
        }
    }

    fn label(&self, window_chars: usize, fallback_note: Option<&str>) -> String {
        let base = match self {
            ReturnMode::Full => "全文".to_string(),
            ReturnMode::Window => format!("关键词±{}字", window_chars),
            ReturnMode::Paragraph => "匹配段落".to_string(),
        };
        if let Some(note) = fallback_note {
            format!("{}({})", base, note)
        } else {
            base
        }
    }
}

#[derive(Deserialize, Debug, Default)]
struct InputArgs {
    #[serde(default)]
    query: String,
    queries: Option<Vec<String>>,
    caller: Option<String>,
    mode: Option<String>,
    folder: Option<String>,
    folders: Option<Vec<String>>,
    default_folders: Option<String>,
    #[serde(default, deserialize_with = "deserialize_bool_from_string_or_bool")]
    case_sensitive: bool,
    #[serde(default, deserialize_with = "deserialize_bool_from_string_or_bool")]
    whole_word: bool,
    #[serde(default, deserialize_with = "deserialize_bool_from_string_or_bool")]
    is_regex: bool,
    #[serde(
        default = "default_context",
        deserialize_with = "deserialize_usize_from_string_or_number"
    )]
    context_lines: usize,
    #[serde(
        default = "default_preview_length",
        deserialize_with = "deserialize_usize_from_string_or_number"
    )]
    preview_length: usize,
    root_path: Option<String>,
    ignored_folders: Option<String>,
    allowed_extensions: Option<String>,
    #[serde(
        default,
        alias = "limit",
        deserialize_with = "deserialize_option_usize_from_string_or_number"
    )]
    max_results: Option<usize>,
    #[serde(alias = "return_format")]
    return_mode: Option<String>,
    #[serde(
        default,
        alias = "context_chars",
        deserialize_with = "deserialize_option_usize_from_string_or_number"
    )]
    window_chars: Option<usize>,
    #[serde(
        default,
        alias = "token_budget",
        deserialize_with = "deserialize_option_usize_from_string_or_number"
    )]
    max_tokens: Option<usize>,
    #[serde(
        default,
        deserialize_with = "deserialize_option_bool_from_string_or_bool"
    )]
    include_notes: Option<bool>,
    #[serde(
        default,
        deserialize_with = "deserialize_option_bool_from_string_or_bool"
    )]
    folder_stats: Option<bool>,
    #[serde(
        default,
        deserialize_with = "deserialize_option_usize_from_string_or_number"
    )]
    bm25_limit: Option<usize>,
    bm25_search_mode: Option<String>,
    query_tokens: Option<Vec<String>>,
    tag_blacklist: Option<String>,
}

fn default_context() -> usize {
    2
}
fn default_preview_length() -> usize {
    100
}

#[derive(Serialize, Debug, Clone)]
struct SearchResult {
    name: String,
    folder_name: String,
    last_modified: String,
    preview: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    matches: Option<Vec<MatchLine>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<String>,
}

#[derive(Serialize, Debug, Clone)]
struct MatchLine {
    line_number: usize,
    line_content: String,
    context_before: Vec<String>,
    context_after: Vec<String>,
    match_column: usize,
}

#[derive(Serialize, Debug, Clone)]
struct FolderStat {
    folder: String,
    notes: usize,
    hits: usize,
}

#[derive(Serialize, Debug)]
struct Output {
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    notes: Option<Vec<SearchResult>>,
    total: usize,
    limited: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

struct AppConfig {
    root_path: PathBuf,
    max_results: usize,
    return_mode: ReturnMode,
    mode_fallback_note: Option<String>,
    window_chars: usize,
    max_tokens: usize,
    target_folders: Vec<String>,
    ignored_folders: HashSet<String>,
    allowed_extensions: HashSet<String>,
    include_notes: bool,
    folder_stats: bool,
    is_ai_call: bool,
}

fn is_ai_tool_request(args: &InputArgs, is_http_server: bool) -> bool {
    if !is_http_server {
        return false;
    }
    if let Some(ref c) = args.caller {
        return c.trim().eq_ignore_ascii_case("ai_tool");
    }
    if args.folder_stats == Some(false) && args.max_tokens.is_none() && args.return_mode.is_none() {
        return false;
    }
    if args.context_lines == 0 && args.preview_length == 80 && args.max_tokens.is_none() {
        return false;
    }
    if args.mode.as_deref() == Some("bm25") {
        return args.query_tokens.is_none() || args.max_tokens.is_some();
    }
    true
}

fn parse_folder_list(raw: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut list = Vec::new();
    for part in raw.split(|ch| matches!(ch, ',' | '，' | '、' | '|' | '｜' | '\n' | '\r')) {
        let mut s = part.trim().trim_matches(|c| c == '[' || c == ']').trim();
        for prefix in &["文件夹:", "文件夹：", "目录:", "目录：", "folder:", "folder："] {
            if let Some(stripped) = s.strip_prefix(prefix) {
                s = stripped.trim().trim_matches(|c| c == '[' || c == ']').trim();
            }
        }
        let normalized = s.replace('\\', "/").trim_matches('/').trim().to_string();
        if normalized == "*" || normalized.eq_ignore_ascii_case("all") || normalized == "全部" {
            return Vec::new();
        }
        if !normalized.is_empty() && seen.insert(normalized.clone()) {
            list.push(normalized);
        }
    }
    list
}

impl AppConfig {
    fn new(args: &InputArgs, is_http_server: bool) -> Result<Self, String> {
        let is_ai_call = is_ai_tool_request(args, is_http_server);

        // 1. 确定日记本根目录（纯函数引擎：仅读请求参数与进程环境变量，绝不读取 config.env）
        let root_str = args
            .root_path
            .clone()
            .or_else(|| env::var("DAILY_NOTE_ROOT").ok())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "dailynote".to_string());

        let project_root = find_project_root();
        let root_path = if Path::new(&root_str).is_absolute() {
            PathBuf::from(&root_str)
        } else {
            project_root.join(&root_str)
        };

        // 2. 最大返回篇数上限
        let max_results = args
            .max_results
            .or_else(|| {
                env::var("MAX_RESULTS")
                    .ok()
                    .and_then(|v| v.trim().parse::<usize>().ok())
            })
            .unwrap_or(if is_ai_call { 50 } else { DEFAULT_MAX_RESULTS });

        // 3. 返回模式与窗口字数
        let (return_mode, mode_fallback_note) =
            ReturnMode::from_str_opt(args.return_mode.as_deref());

        let window_chars = args.window_chars.unwrap_or(DEFAULT_WINDOW_CHARS).max(1);

        // 4. 单次回执总 Token 上限（AI 调用若未显式传则保底 50000，传 0 表示显式不限；内部调用默认 0 不限）
        let max_tokens = match args.max_tokens {
            Some(v) => v,
            None => {
                if is_ai_call {
                    50000
                } else {
                    0
                }
            }
        };

        // 5. 解析目标文件夹列表（支持单或多个，支持 * / all / 全部 逃生口）
        let mut target_folders = Vec::new();
        let mut explicit_wildcard_all = false;
        if let Some(ref arr) = args.folders {
            for item in arr {
                let norm = item.trim().trim_matches(|c| c == '[' || c == ']').trim();
                if norm == "*" || norm.eq_ignore_ascii_case("all") || norm == "全部" {
                    explicit_wildcard_all = true;
                    target_folders.clear();
                    break;
                }
                for parsed in parse_folder_list(item) {
                    if !target_folders.contains(&parsed) {
                        target_folders.push(parsed);
                    }
                }
            }
        }
        if !explicit_wildcard_all && target_folders.is_empty() {
            if let Some(ref f) = args.folder {
                let norm = f.trim().trim_matches(|c| c == '[' || c == ']').trim();
                if norm.is_empty() || norm == "*" || norm.eq_ignore_ascii_case("all") || norm == "全部" {
                    explicit_wildcard_all = true;
                } else {
                    target_folders = parse_folder_list(f);
                }
            }
        }
        if !explicit_wildcard_all && target_folders.is_empty() {
            if let Some(ref df) = args.default_folders {
                if !df.trim().is_empty() {
                    target_folders = parse_folder_list(df);
                }
            }
        }

        // 路径安全校验
        for tf in &target_folders {
            if tf.contains("..") {
                return Err("Path traversal detected in folder parameter".to_string());
            }
            let sub_path = root_path.join(tf);
            if !is_path_safe(&sub_path, &root_path) {
                return Err("Path traversal detected in folder parameter".to_string());
            }
        }

        // 6. 忽略文件夹（保持全局集合完整，在 filter_entry 中仅对目标路径前缀做局部豁免，防止豁免扩散到全局）
        let ignored_str = args
            .ignored_folders
            .clone()
            .or_else(|| env::var("IGNORED_FOLDERS").ok())
            .unwrap_or_else(|| "VectorStore,DebugLog,已整理".to_string());

        let ignored_folders = ignored_str
            .split(|ch| matches!(ch, ',' | '，' | '|'))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();

        // 7. 允许的扩展名
        let ext_str = args
            .allowed_extensions
            .clone()
            .or_else(|| env::var("ALLOWED_EXTENSIONS").ok())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "md,txt,json,html".to_string());
        let allowed_extensions = ext_str
            .split(',')
            .map(|s| s.trim().trim_start_matches('.').to_lowercase())
            .filter(|s| !s.is_empty())
            .collect();

        // 8. A 项修复：AI 工具调用无条件强制 include_notes = false，封死传 include_notes:true 绕过护栏
        let include_notes = if is_ai_call {
            false
        } else {
            args.include_notes.unwrap_or(true)
        };

        // 9. 跨文件夹分面统计
        let folder_stats = args.folder_stats.unwrap_or(is_ai_call) && !target_folders.is_empty();

        Ok(AppConfig {
            root_path,
            max_results,
            return_mode,
            mode_fallback_note,
            window_chars,
            max_tokens,
            target_folders,
            ignored_folders,
            allowed_extensions,
            include_notes,
            folder_stats,
            is_ai_call,
        })
    }
}

fn find_project_root() -> PathBuf {
    if let Ok(mut path) = env::current_dir() {
        for _ in 0..5 {
            if path.join(".git").is_dir()
                || path.join("package.json").is_file()
                || path.join("Cargo.toml").is_file()
            {
                return path;
            }
            if !path.pop() {
                break;
            }
        }
    }
    env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn main() {
    if env::args().any(|arg| arg == "--serve") {
        start_http_server();
        return;
    }

    let mut buffer = String::new();
    if let Err(e) = io::stdin().read_to_string(&mut buffer) {
        print_error(format!("Failed to read stdin: {}", e));
        return;
    }

    match handle_json_request(&buffer, false) {
        Ok(output) => print_output(output),
        Err(message) => print_error(message),
    }
}

fn handle_json_request(buffer: &str, is_http_server: bool) -> Result<Output, String> {
    let args: InputArgs =
        serde_json::from_str(buffer).map_err(|e| format!("Invalid JSON: {}", e))?;

    let config = AppConfig::new(&args, is_http_server)?;

    if !config.root_path.exists() {
        return Err(format!(
            "Daily note root path does not exist: {:?}",
            config.root_path
        ));
    }

    handle_args(&config, &args)
}

fn handle_args(config: &AppConfig, args: &InputArgs) -> Result<Output, String> {
    if args.mode.as_deref() == Some("bm25") {
        return search_bm25(config, args).map_err(|e| format!("BM25 search failed: {}", e));
    }

    let mut regexes = Vec::new();
    if let Some(queries) = &args.queries {
        for query in queries {
            if query.trim().is_empty() {
                continue;
            }
            let re = build_single_regex(query, args)
                .map_err(|e| format!("Invalid regex in queries: {}", e))?;
            if re.is_match("") {
                return Err(format!(
                    "Search pattern '{}' matches empty string, which is not allowed",
                    query
                ));
            }
            regexes.push(re);
        }
    } else {
        if args.query.trim().is_empty() {
            return Err("Search query cannot be empty".to_string());
        }
        let re =
            build_single_regex(&args.query, args).map_err(|e| format!("Invalid regex: {}", e))?;
        if re.is_match("") {
            return Err(format!(
                "Search pattern '{}' matches empty string, which is not allowed",
                args.query
            ));
        }
        regexes.push(re);
    }

    if regexes.is_empty() {
        return Err("Search query cannot be empty".to_string());
    }

    let scan_outcome = search_in_directory(&regexes, config, args)
        .map_err(|e| format!("Search failed: {}", e))?;

    let formatted = format_search_output(&scan_outcome, &regexes, config);

    let mut result_map = serde_json::Map::new();
    if config.include_notes {
        result_map.insert(
            "notes".to_string(),
            serde_json::to_value(&scan_outcome.notes).unwrap_or_else(|_| json!([])),
        );
    }
    result_map.insert("total".to_string(), json!(scan_outcome.total));
    result_map.insert("returned".to_string(), json!(formatted.shown_count));
    result_map.insert(
        "limited".to_string(),
        json!(scan_outcome.limited || formatted.token_limited),
    );
    if formatted.token_limited {
        result_map.insert("token_limited".to_string(), json!(true));
    }
    result_map.insert("content".to_string(), json!(formatted.content));

    Ok(Output {
        status: "success".to_string(),
        result: Some(serde_json::Value::Object(result_map)),
        notes: None,
        total: scan_outcome.total,
        limited: scan_outcome.limited || formatted.token_limited,
        content: None,
        error: None,
    })
}

fn print_output(output: Output) {
    if let Ok(json) = serde_json::to_string(&output) {
        println!("{}", json);
    }
}

struct SearchConcurrencyLimiter {
    active: Mutex<usize>,
    cvar: Condvar,
    max_concurrent: usize,
}

impl SearchConcurrencyLimiter {
    fn new(max_concurrent: usize) -> Self {
        Self {
            active: Mutex::new(0),
            cvar: Condvar::new(),
            max_concurrent,
        }
    }

    fn acquire(&self, timeout: Duration) -> Result<SearchPermit<'_>, String> {
        let mut count = self
            .active
            .lock()
            .map_err(|_| "Concurrency limiter mutex poisoned".to_string())?;
        let deadline = std::time::Instant::now() + timeout;
        while *count >= self.max_concurrent {
            let now = std::time::Instant::now();
            if now >= deadline {
                return Err("Server busy: too many concurrent searches".to_string());
            }
            let (guard, timeout_res) = self
                .cvar
                .wait_timeout(count, deadline - now)
                .map_err(|_| "Concurrency limiter wait poisoned".to_string())?;
            count = guard;
            if timeout_res.timed_out() && *count >= self.max_concurrent {
                return Err("Server busy: too many concurrent searches".to_string());
            }
        }
        *count += 1;
        Ok(SearchPermit { limiter: self })
    }
}

struct SearchPermit<'a> {
    limiter: &'a SearchConcurrencyLimiter,
}

impl<'a> Drop for SearchPermit<'a> {
    fn drop(&mut self) {
        if let Ok(mut count) = self.limiter.active.lock() {
            *count = count.saturating_sub(1);
            self.limiter.cvar.notify_one();
        }
    }
}

#[derive(Clone)]
struct ServerControl {
    instance_id: String,
    shutdown_token: String,
    shutdown_requested: Arc<AtomicBool>,
    internal_limiter: Arc<SearchConcurrencyLimiter>,
    ai_limiter: Arc<SearchConcurrencyLimiter>,
}

fn start_http_server() {
    let host = env::var("DAILY_NOTE_SEARCHER_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let port = env::var("DAILY_NOTE_SEARCHER_PORT").unwrap_or_else(|_| "38765".to_string());
    let instance_id = env::var("DAILY_NOTE_SEARCHER_INSTANCE_ID")
        .unwrap_or_else(|_| format!("standalone-{}", std::process::id()));
    let shutdown_token = env::var("DAILY_NOTE_SEARCHER_SHUTDOWN_TOKEN").unwrap_or_default();
    let address = format!("{}:{}", host, port);
    let shutdown_requested = Arc::new(AtomicBool::new(false));
    let control = ServerControl {
        instance_id,
        shutdown_token,
        shutdown_requested: Arc::clone(&shutdown_requested),
        internal_limiter: Arc::new(SearchConcurrencyLimiter::new(MAX_CONCURRENT_INTERNAL_SEARCHES)),
        ai_limiter: Arc::new(SearchConcurrencyLimiter::new(MAX_CONCURRENT_AI_SEARCHES)),
    };

    let listener = match TcpListener::bind(&address) {
        Ok(listener) => listener,
        Err(e) => {
            eprintln!(
                "[DailyNoteSearcher] Failed to bind HTTP server at {}: {}",
                address, e
            );
            std::process::exit(1);
        }
    };
    if let Err(e) = listener.set_nonblocking(true) {
        eprintln!(
            "[DailyNoteSearcher] Failed to configure non-blocking listener: {}",
            e
        );
        std::process::exit(1);
    }

    let parent_liveness = Arc::clone(&shutdown_requested);
    thread::spawn(move || {
        let mut stdin = io::stdin();
        let mut buffer = [0_u8; 1];
        loop {
            match stdin.read(&mut buffer) {
                Ok(0) | Err(_) => {
                    parent_liveness.store(true, Ordering::SeqCst);
                    break;
                }
                Ok(_) => {}
            }
        }
    });

    eprintln!(
        "[DailyNoteSearcher] HTTP server listening on http://{} (pid={}, instance={})",
        address,
        std::process::id(),
        control.instance_id
    );

    while !shutdown_requested.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((stream, _)) => {
                let connection_control = control.clone();
                thread::spawn(move || {
                    if let Err(e) = handle_http_connection(stream, connection_control) {
                        eprintln!("[DailyNoteSearcher] HTTP request failed: {}", e);
                    }
                });
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(50));
            }
            Err(e) => {
                eprintln!("[DailyNoteSearcher] HTTP connection error: {}", e);
                thread::sleep(Duration::from_millis(100));
            }
        }
    }

    eprintln!("[DailyNoteSearcher] HTTP server stopped gracefully.");
}

fn handle_http_connection(mut stream: TcpStream, control: ServerControl) -> Result<(), String> {
    if let Err(e) = stream.set_nonblocking(false) {
        return Err(format!("Failed to set stream to blocking mode: {}", e));
    }
    let io_timeout = Duration::from_secs(60);
    let _ = stream.set_read_timeout(Some(io_timeout));
    let _ = stream.set_write_timeout(Some(io_timeout));

    let mut buffer = Vec::new();
    let mut temp = [0_u8; 4096];
    let mut headers_end = None;
    let mut content_length = 0_usize;
    loop {
        let read_count = stream.read(&mut temp).map_err(|e| e.to_string())?;
        if read_count == 0 {
            break;
        }
        buffer.extend_from_slice(&temp[..read_count]);

        if headers_end.is_none() {
            if let Some(pos) = find_header_end(&buffer) {
                headers_end = Some(pos);
                let headers = String::from_utf8_lossy(&buffer[..pos]);
                content_length = parse_content_length(&headers).unwrap_or(0);
            }
        }

        if let Some(pos) = headers_end {
            if buffer.len() >= pos + 4 + content_length {
                break;
            }
        }

        if buffer.len() > 128 * 1024 * 1024 {
            return Err("HTTP request exceeded 128MB".to_string());
        }
    }

    let headers_end =
        headers_end.ok_or_else(|| "Invalid HTTP request: missing headers".to_string())?;
    let request_line_end = buffer[..headers_end]
        .windows(2)
        .position(|window| window == b"\r\n")
        .unwrap_or(headers_end);
    let request_line = String::from_utf8_lossy(&buffer[..request_line_end]);
    let request_path = request_line.split_whitespace().nth(1).unwrap_or("");

    if !request_line.starts_with("POST ") {
        write_http_json(
            &mut stream,
            405,
            r#"{"status":"error","error":"Only POST is supported"}"#,
        )?;
        return Ok(());
    }

    if request_path == "/health" {
        let response = json!({
            "status": "success",
            "pid": std::process::id(),
            "instance_id": control.instance_id
        });
        write_http_json(&mut stream, 200, &response.to_string())?;
        return Ok(());
    }

    let body_start = headers_end + 4;
    let body_end = body_start + content_length;
    let body = String::from_utf8_lossy(&buffer[body_start..body_end]).to_string();

    if request_path == "/shutdown" {
        let request: serde_json::Value =
            serde_json::from_str(&body).map_err(|e| format!("Invalid shutdown JSON: {}", e))?;
        let token_matches = !control.shutdown_token.is_empty()
            && request.get("token").and_then(|value| value.as_str())
                == Some(control.shutdown_token.as_str());
        let instance_matches = request.get("instance_id").and_then(|value| value.as_str())
            == Some(control.instance_id.as_str());

        if !token_matches || !instance_matches {
            write_http_json(
                &mut stream,
                403,
                r#"{"status":"error","error":"Invalid shutdown credentials"}"#,
            )?;
            return Ok(());
        }

        write_http_json(
            &mut stream,
            200,
            r#"{"status":"success","message":"shutdown accepted"}"#,
        )?;
        control.shutdown_requested.store(true, Ordering::SeqCst);
        return Ok(());
    }

    if request_path != "/search" && request_path != "/" {
        write_http_json(
            &mut stream,
            404,
            r#"{"status":"error","error":"Not found"}"#,
        )?;
        return Ok(());
    }

    let is_ai_req = serde_json::from_str::<InputArgs>(&body)
        .map(|a| is_ai_tool_request(&a, true))
        .unwrap_or(false);
    let active_limiter = if is_ai_req {
        &control.ai_limiter
    } else {
        &control.internal_limiter
    };
    let search_result = match active_limiter.acquire(Duration::from_secs(45)) {
        Ok(_permit) => handle_json_request(&body, true),
        Err(busy_msg) => Err(busy_msg),
    };

    let (status_code, response_body) = match search_result {
        Ok(output) => (
            200,
            serde_json::to_string(&output).unwrap_or_else(|_| {
                r#"{"status":"error","error":"serialization failed"}"#.to_string()
            }),
        ),
        Err(message) => {
            let output = Output {
                status: "error".to_string(),
                result: None,
                notes: None,
                total: 0,
                limited: false,
                content: None,
                error: Some(message),
            };
            (
                200,
                serde_json::to_string(&output).unwrap_or_else(|_| {
                    r#"{"status":"error","error":"serialization failed"}"#.to_string()
                }),
            )
        }
    };

    write_http_json(&mut stream, status_code, &response_body)
}

fn find_header_end(buffer: &[u8]) -> Option<usize> {
    buffer.windows(4).position(|window| window == b"\r\n\r\n")
}

fn parse_content_length(headers: &str) -> Option<usize> {
    headers.lines().find_map(|line| {
        let (key, value) = line.split_once(':')?;
        if key.trim().eq_ignore_ascii_case("content-length") {
            value.trim().parse::<usize>().ok()
        } else {
            None
        }
    })
}

fn write_http_json(stream: &mut TcpStream, status_code: u16, body: &str) -> Result<(), String> {
    let reason = match status_code {
        200 => "OK",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        _ => "OK",
    };
    let response = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        status_code,
        reason,
        body.as_bytes().len(),
        body
    );
    stream
        .write_all(response.as_bytes())
        .map_err(|e| e.to_string())?;
    let _ = stream.flush();
    Ok(())
}

fn is_path_safe(target: &Path, root: &Path) -> bool {
    let root_canon = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let target_canon = if target.exists() {
        fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf())
    } else if let Some(parent) = target.parent() {
        match fs::canonicalize(parent) {
            Ok(parent_canon) => parent_canon.join(target.file_name().unwrap_or_default()),
            Err(_) => target.to_path_buf(),
        }
    } else {
        target.to_path_buf()
    };

    if target_canon.starts_with(&root_canon) {
        return true;
    }

    #[cfg(windows)]
    {
        let normalize = |path: &Path| {
            path.to_string_lossy()
                .replace("\\\\?\\", "")
                .replace('/', "\\")
                .to_lowercase()
        };
        let root_text = normalize(&root_canon);
        let target_text = normalize(&target_canon);
        target_text == root_text || target_text.starts_with(&(root_text + "\\"))
    }

    #[cfg(not(windows))]
    {
        false
    }
}

fn build_single_regex(query: &str, args: &InputArgs) -> Result<Regex, regex::Error> {
    let mut pattern = if args.is_regex {
        query.to_string()
    } else {
        regex::escape(query)
    };

    if args.whole_word {
        pattern = format!(r"\b{}\b", pattern);
    }

    let pattern = if args.case_sensitive {
        pattern
    } else {
        format!("(?i){}", pattern)
    };

    Regex::new(&pattern)
}

struct MatchedDoc {
    result: SearchResult,
    modified_ms: u128,
    hit_count: usize,
}

enum ScanEvent {
    TargetDoc(MatchedDoc),
    OtherFolderHit { folder: String, hits: usize },
}

struct DirectoryScanOutcome {
    notes: Vec<SearchResult>,
    total: usize,
    total_hits: usize,
    limited: bool,
    other_folder_stats: Vec<FolderStat>,
}

fn folder_matches_targets(folder_name: &str, targets: &[String]) -> bool {
    if targets.is_empty() {
        return true;
    }
    let top_folder = folder_name.split('/').next().unwrap_or(folder_name);
    for t in targets {
        #[cfg(windows)]
        let matched = folder_name.eq_ignore_ascii_case(t)
            || top_folder.eq_ignore_ascii_case(t)
            || folder_name
                .to_lowercase()
                .starts_with(&format!("{}/", t.to_lowercase()));
        #[cfg(not(windows))]
        let matched =
            folder_name == t || top_folder == t || folder_name.starts_with(&format!("{}/", t));
        if matched {
            return true;
        }
    }
    false
}

fn search_in_directory(
    regexes: &[Regex],
    config: &AppConfig,
    args: &InputArgs,
) -> Result<DirectoryScanOutcome, io::Error> {
    // P1-1 优化：当 folder_stats 为 false 且指定了目标文件夹时，仅遍历目标子目录树，避免全库扫描
    let walk_builder = if !config.folder_stats && !config.target_folders.is_empty() {
        let mut target_paths: Vec<PathBuf> = config
            .target_folders
            .iter()
            .map(|tf| config.root_path.join(tf))
            .filter(|p| p.exists())
            .collect();
        if target_paths.is_empty() {
            return Ok(DirectoryScanOutcome {
                notes: Vec::new(),
                total: 0,
                total_hits: 0,
                limited: false,
                other_folder_stats: Vec::new(),
            });
        }
        let first = target_paths.remove(0);
        let mut wb = WalkBuilder::new(first);
        for extra in target_paths {
            wb.add(extra);
        }
        wb
    } else {
        WalkBuilder::new(&config.root_path)
    };

    let mut walk_builder = walk_builder;
    walk_builder
        .hidden(false)
        .git_ignore(false)
        .max_filesize(Some(MAX_FILE_SIZE));
    if config.is_ai_call {
        // AI 全库重查询限制单次并行扫描线程数为 4，兼顾单次吞吐与 RAG 内部快车道 CPU 核心预留
        walk_builder.threads(4);
    }

    let ignored_for_filter = config.ignored_folders.clone();
    let root_for_filter = config.root_path.clone();
    let targets_for_filter = config.target_folders.clone();
    walk_builder.filter_entry(move |entry| {
        if entry.depth() == 0 {
            return true;
        }
        if entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false) {
            let dir_name = entry.file_name().to_string_lossy();
            if ignored_for_filter.contains(dir_name.as_ref()) {
                // G-1 修复：仅当该目录位于显式指定的 target_folders 路径链上时才局部豁免，不扩散至全局
                let rel_dir = pathdiff::diff_paths(entry.path(), &root_for_filter)
                    .unwrap_or_default()
                    .to_string_lossy()
                    .replace('\\', "/");
                let is_explicit_target_branch = targets_for_filter.iter().any(|tf| {
                    #[cfg(windows)]
                    {
                        let r_low = rel_dir.to_lowercase();
                        let t_low = tf.to_lowercase();
                        r_low == t_low
                            || r_low.starts_with(&format!("{}/", t_low))
                            || t_low.starts_with(&format!("{}/", r_low))
                    }
                    #[cfg(not(windows))]
                    {
                        rel_dir == *tf
                            || rel_dir.starts_with(&format!("{}/", tf))
                            || tf.starts_with(&format!("{}/", rel_dir))
                    }
                });
                if !is_explicit_target_branch {
                    return false;
                }
            }
        }
        true
    });

    let (tx, rx) = mpsc::channel();
    let regexes = regexes.to_vec();
    let root_path_buf = config.root_path.to_path_buf();
    let allowed_extensions = config.allowed_extensions.clone();
    let target_folders = config.target_folders.clone();
    let context_lines = args.context_lines;
    let preview_length = args.preview_length;
    let include_notes = config.include_notes;
    let collect_folder_stats = config.folder_stats;

    walk_builder.build_parallel().run(move || {
        let tx = tx.clone();
        let regexes = regexes.clone();
        let root_path = root_path_buf.clone();
        let allowed_extensions = allowed_extensions.clone();
        let target_folders = target_folders.clone();

        Box::new(move |entry| {
            let entry = match entry {
                Ok(e) => e,
                Err(_) => return WalkState::Continue,
            };

            if !entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
                return WalkState::Continue;
            }

            let file_path = entry.path();
            if !allowed_extensions.is_empty() {
                if let Some(ext) = file_path.extension().and_then(|s| s.to_str()) {
                    if !allowed_extensions.contains(&ext.to_lowercase()) {
                        return WalkState::Continue;
                    }
                } else {
                    return WalkState::Continue;
                }
            }

            if let Ok(content) = fs::read_to_string(file_path) {
                let mut total_file_hits = 0_usize;
                let mut all_match = true;
                for re in &regexes {
                    let c = re
                        .find_iter(&content)
                        .filter(|m| m.end() > m.start())
                        .count();
                    if c == 0 {
                        all_match = false;
                        break;
                    }
                    total_file_hits += c;
                }

                if all_match {
                    let relative_path = pathdiff::diff_paths(file_path, &root_path)
                        .unwrap_or_else(|| file_path.to_path_buf());

                    let folder_name = relative_path
                        .parent()
                        .map(|p| p.to_string_lossy().into_owned().replace('\\', "/"))
                        .unwrap_or_default();

                    if folder_matches_targets(&folder_name, &target_folders) {
                        let metadata = fs::metadata(file_path).ok();
                        let modified_time = metadata.and_then(|m| m.modified().ok());
                        let modified_ms = modified_time
                            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                            .map(|d| d.as_millis())
                            .unwrap_or(0);
                        let last_modified = modified_time
                            .map(|t| {
                                let datetime: DateTime<Utc> = t.into();
                                datetime.to_rfc3339()
                            })
                            .unwrap_or_default();

                        let file_name = file_path
                            .file_name()
                            .map(|s| s.to_string_lossy().into_owned())
                            .unwrap_or_default();

                        let (preview, matches) = if include_notes {
                            let prev_chars: String =
                                content.chars().take(preview_length).collect();
                            let prev_clean = prev_chars.replace('\n', " ");
                            let prev = if content.chars().count() > preview_length {
                                format!("{}...", prev_clean)
                            } else {
                                prev_clean
                            };
                            let m = if !regexes.is_empty() {
                                Some(extract_matches(&content, &regexes[0], context_lines))
                            } else {
                                Some(Vec::new())
                            };
                            (prev, m)
                        } else {
                            (String::new(), None)
                        };

                        let result = SearchResult {
                            name: file_name,
                            folder_name,
                            last_modified,
                            preview,
                            matches,
                            content: Some(content),
                        };

                        let _ = tx.send(ScanEvent::TargetDoc(MatchedDoc {
                            result,
                            modified_ms,
                            hit_count: total_file_hits,
                        }));
                    } else if collect_folder_stats {
                        // 分面统计统一按相对 root_path 的一级顶层目录名聚合
                        let top_folder = if folder_name.is_empty() {
                            ".".to_string()
                        } else {
                            folder_name
                                .split('/')
                                .next()
                                .unwrap_or(folder_name.as_str())
                                .to_string()
                        };
                        let _ = tx.send(ScanEvent::OtherFolderHit {
                            folder: top_folder,
                            hits: total_file_hits,
                        });
                    }
                }
            }
            WalkState::Continue
        })
    });

    let mut target_docs: Vec<MatchedDoc> = Vec::new();
    let mut other_map: HashMap<String, (usize, usize)> = HashMap::new();

    for event in rx {
        match event {
            ScanEvent::TargetDoc(doc) => target_docs.push(doc),
            ScanEvent::OtherFolderHit { folder, hits } => {
                let entry = other_map.entry(folder).or_insert((0, 0));
                entry.0 += 1;
                entry.1 += hits;
            }
        }
    }

    target_docs.sort_by(|a, b| {
        b.modified_ms
            .cmp(&a.modified_ms)
            .then_with(|| b.result.last_modified.cmp(&a.result.last_modified))
            .then_with(|| b.result.name.cmp(&a.result.name))
    });

    let total = target_docs.len();
    let total_hits: usize = target_docs.iter().map(|d| d.hit_count).sum();
    let mut limited = false;

    if config.max_results > 0 && target_docs.len() > config.max_results {
        target_docs.truncate(config.max_results);
        limited = true;
    }

    let notes: Vec<SearchResult> = target_docs.into_iter().map(|d| d.result).collect();

    let mut other_folder_stats: Vec<FolderStat> = other_map
        .into_iter()
        .map(|(folder, (notes_cnt, hits_cnt))| FolderStat {
            folder,
            notes: notes_cnt,
            hits: hits_cnt,
        })
        .collect();
    other_folder_stats.sort_by(|a, b| {
        b.notes
            .cmp(&a.notes)
            .then_with(|| b.hits.cmp(&a.hits))
            .then_with(|| a.folder.cmp(&b.folder))
    });

    Ok(DirectoryScanOutcome {
        notes,
        total,
        total_hits,
        limited,
        other_folder_stats,
    })
}

fn extract_matches(content: &str, regex: &Regex, context_lines: usize) -> Vec<MatchLine> {
    let lines: Vec<&str> = content.lines().collect();
    let mut matches = Vec::new();

    for (i, line) in lines.iter().enumerate() {
        if let Some(mat) = regex.find(line) {
            let context_before = if i >= context_lines {
                lines[i.saturating_sub(context_lines)..i]
                    .iter()
                    .map(|s| s.to_string())
                    .collect()
            } else {
                lines[0..i].iter().map(|s| s.to_string()).collect()
            };

            let end = std::cmp::min(i + 1 + context_lines, lines.len());
            let context_after = lines[i + 1..end].iter().map(|s| s.to_string()).collect();

            matches.push(MatchLine {
                line_number: i + 1,
                line_content: line.trim().to_string(),
                context_before,
                context_after,
                match_column: mat.start(),
            });
        }
    }

    matches
}

/// 模式 2：提取关键词前后 ±window_chars 字的上下文切片，并对重叠/相邻区间自动合并去重
fn extract_window_snippets(content: &str, regexes: &[Regex], window_chars: usize) -> String {
    let char_offsets: Vec<usize> = content.char_indices().map(|(i, _)| i).collect();
    let total_chars = char_offsets.len();
    if total_chars == 0 {
        return String::new();
    }

    let byte_to_char = |byte_pos: usize| -> usize {
        char_offsets.partition_point(|&b| b < byte_pos)
    };

    let mut raw_windows: Vec<(usize, usize)> = Vec::new();
    for re in regexes {
        for mat in re.find_iter(content) {
            if mat.start() >= mat.end() {
                continue;
            }
            let c_start = byte_to_char(mat.start());
            let c_end = byte_to_char(mat.end()).max(c_start + 1).min(total_chars);
            let w_start = c_start.saturating_sub(window_chars);
            let w_end = (c_end + window_chars).min(total_chars);
            raw_windows.push((w_start, w_end));
        }
    }

    if raw_windows.is_empty() {
        return content.trim().to_string();
    }

    raw_windows.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(raw_windows.len());
    for (start, end) in raw_windows {
        if let Some(last) = merged.last_mut() {
            if start <= last.1 {
                if end > last.1 {
                    last.1 = end;
                }
                continue;
            }
        }
        merged.push((start, end));
    }

    let mut snippets = Vec::with_capacity(merged.len());
    for (c_start, c_end) in merged {
        let b_start = char_offsets[c_start];
        let b_end = if c_end >= total_chars {
            content.len()
        } else {
            char_offsets[c_end]
        };
        let slice = content[b_start..b_end].trim();
        let prefix = if c_start > 0 { "..." } else { "" };
        let suffix = if c_end < total_chars { "..." } else { "" };
        snippets.push(format!("{}{}{}", prefix, slice, suffix));
    }

    snippets.join("\n")
}

/// 模式 3：提取正则/关键词匹配所在的完整自然段落（自适应空行分段与单行分段，双指针 O(L+M) 线性去重）
fn extract_matched_paragraphs(content: &str, regexes: &[Regex]) -> String {
    let mut raw_ranges: Vec<(usize, usize)> = Vec::new();
    for re in regexes {
        for mat in re.find_iter(content) {
            if mat.start() < mat.end() {
                raw_ranges.push((mat.start(), mat.end()));
            }
        }
    }

    if raw_ranges.is_empty() {
        return content.trim().to_string();
    }

    raw_ranges.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut matches: Vec<(usize, usize)> = Vec::with_capacity(raw_ranges.len());
    for (s, e) in raw_ranges {
        if let Some(last) = matches.last_mut() {
            if s <= last.1 {
                if e > last.1 {
                    last.1 = e;
                }
                continue;
            }
        }
        matches.push((s, e));
    }

    // 自适应分段：若文档存在空行分隔 (\n\s*\n) 且切分出 >=2 个非空块，则按空行自然段切分；否则按行切分
    let mut blank_line_blocks: Vec<(usize, usize, &str)> = Vec::new();
    let bytes = content.as_bytes();
    let len = bytes.len();
    let mut block_start = 0_usize;
    let mut i = 0_usize;
    let mut has_blank_sep = false;

    while i < len {
        if bytes[i] == b'\n' {
            let sep_start = if i > 0 && bytes[i - 1] == b'\r' {
                i - 1
            } else {
                i
            };
            let mut j = i + 1;
            let mut newline_count = 1_usize;
            while j < len {
                let b = bytes[j];
                if b == b'\n' {
                    newline_count += 1;
                    j += 1;
                } else if b == b'\r' || b == b' ' || b == b'\t' {
                    j += 1;
                } else {
                    break;
                }
            }
            if newline_count >= 2 {
                has_blank_sep = true;
                if sep_start > block_start {
                    let slice = content[block_start..sep_start].trim();
                    if !slice.is_empty() {
                        blank_line_blocks.push((block_start, sep_start, slice));
                    }
                }
                block_start = j;
                i = j;
                continue;
            }
        }
        i += 1;
    }
    if has_blank_sep && block_start < len {
        let slice = content[block_start..len].trim();
        if !slice.is_empty() {
            blank_line_blocks.push((block_start, len, slice));
        }
    }

    let blocks: Vec<(usize, usize, &str)> = if has_blank_sep && blank_line_blocks.len() >= 2 {
        // G-2 & P3-3 修复：仅当文档总共只有 2 个空行块（典型的“标题 + 1个空行 + 全篇单换行日记正文”）且大块 >400 字节时二次按行切分，保护多段 Markdown 论坛帖段落完整性
        let is_two_block_diary = blank_line_blocks.len() == 2;
        let mut refined = Vec::with_capacity(blank_line_blocks.len() * 2);
        for (b_start, b_end, b_slice) in blank_line_blocks {
            if is_two_block_diary && b_slice.contains('\n') && b_slice.len() > 400 {
                let sub_content = &content[b_start..b_end];
                let mut sub_cursor = b_start;
                for raw_line in sub_content.split('\n') {
                    let l_len = raw_line.len();
                    let p_start = sub_cursor;
                    let p_end = sub_cursor + l_len;
                    sub_cursor = p_end + 1;
                    let trimmed = raw_line.trim_end_matches('\r').trim();
                    if !trimmed.is_empty() {
                        refined.push((p_start, p_end, trimmed));
                    }
                }
            } else {
                refined.push((b_start, b_end, b_slice));
            }
        }
        refined
    } else {
        let mut line_blocks = Vec::new();
        let mut cursor = 0_usize;
        for raw_line in content.split('\n') {
            let l_len = raw_line.len();
            let p_start = cursor;
            let p_end = cursor + l_len;
            cursor = p_end + 1;
            let trimmed = raw_line.trim_end_matches('\r').trim();
            if !trimmed.is_empty() {
                line_blocks.push((p_start, p_end, trimmed));
            }
        }
        line_blocks
    };

    // 双指针 O(L + M) 判定段落与匹配区间交集
    let mut matched_paras: Vec<&str> = Vec::new();
    let mut m_idx = 0_usize;
    for (p_start, p_end, text) in blocks {
        while m_idx < matches.len() && matches[m_idx].1 <= p_start {
            m_idx += 1;
        }
        if m_idx < matches.len() && matches[m_idx].0 < p_end {
            matched_paras.push(text);
        }
    }

    if matched_paras.is_empty() {
        content.trim().to_string()
    } else {
        matched_paras.join("\n\n")
    }
}

/// 零依赖混合 Token 估算器（对齐 cl100k_base 的中日韩、Emoji 与 ASCII Token 分布）
fn estimate_tokens(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    let mut cjk_chars = 0_usize;
    let mut emoji_chars = 0_usize;
    let mut other_chars = 0_usize;
    for ch in text.chars() {
        let code = ch as u32;
        if code > 0xFFFF || (0x2600..=0x27BF).contains(&code) {
            emoji_chars += 1;
        } else if (0x2E80..=0x9FFF).contains(&code)
            || (0xAC00..=0xD7AF).contains(&code)
            || (0xF900..=0xFAFF).contains(&code)
            || (0xFF00..=0xFFEF).contains(&code)
        {
            cjk_chars += 1;
        } else {
            other_chars += 1;
        }
    }
    let cjk_tokens = (cjk_chars * 13 + 9) / 10;
    let emoji_tokens = emoji_chars * 3;
    let ascii_tokens = (other_chars + 3) / 4;
    (cjk_tokens + emoji_tokens + ascii_tokens).max(1)
}

fn truncate_str_to_token_budget(text: &str, budget_tokens: usize) -> String {
    if budget_tokens == 0 || estimate_tokens(text) <= budget_tokens {
        return text.to_string();
    }
    let char_offsets: Vec<usize> = text.char_indices().map(|(i, _)| i).collect();
    let mut low = 0_usize;
    let mut high = char_offsets.len();
    while low < high {
        let mid = (low + high + 1) / 2;
        let byte_end = if mid >= char_offsets.len() {
            text.len()
        } else {
            char_offsets[mid]
        };
        if estimate_tokens(&format!("{}...", &text[..byte_end])) <= budget_tokens {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    let final_byte = char_offsets.get(low).copied().unwrap_or(text.len());
    format!("{}...", text[..final_byte].trim_end())
}

fn has_date_in_filename(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.len() < 10 {
        return false;
    }
    for i in 0..=(bytes.len() - 10) {
        if (bytes[i] == b'1' || bytes[i] == b'2')
            && bytes[i + 1].is_ascii_digit()
            && bytes[i + 2].is_ascii_digit()
            && bytes[i + 3].is_ascii_digit()
            && (bytes[i + 4] == b'-' || bytes[i + 4] == b'_')
            && bytes[i + 5].is_ascii_digit()
            && bytes[i + 6].is_ascii_digit()
            && (bytes[i + 7] == b'-' || bytes[i + 7] == b'_')
            && bytes[i + 8].is_ascii_digit()
            && bytes[i + 9].is_ascii_digit()
        {
            return true;
        }
    }
    false
}

struct FormattedOutput {
    content: String,
    shown_count: usize,
    token_limited: bool,
}

fn format_search_output(
    scan: &DirectoryScanOutcome,
    regexes: &[Regex],
    config: &AppConfig,
) -> FormattedOutput {
    let other_line = if config.folder_stats && !scan.other_folder_stats.is_empty() {
        let total_other_folders = scan.other_folder_stats.len();
        let shown_slice = if total_other_folders > MAX_OTHER_FOLDERS_SHOWN {
            &scan.other_folder_stats[..MAX_OTHER_FOLDERS_SHOWN]
        } else {
            &scan.other_folder_stats[..]
        };
        let items: Vec<String> = shown_slice
            .iter()
            .map(|s| format!("{}({}篇/{}次)", s.folder, s.notes, s.hits))
            .collect();
        if total_other_folders > MAX_OTHER_FOLDERS_SHOWN {
            let total_other_notes: usize = scan.other_folder_stats.iter().map(|s| s.notes).sum();
            let total_other_hits: usize = scan.other_folder_stats.iter().map(|s| s.hits).sum();
            Some(format!(
                "其他文件夹: {} ...等共{}个文件夹({}篇/{}次)",
                items.join(", "),
                total_other_folders,
                total_other_notes,
                total_other_hits
            ))
        } else {
            Some(format!("其他文件夹: {}", items.join(", ")))
        }
    } else {
        None
    };

    if scan.notes.is_empty() {
        let empty_msg = if !config.target_folders.is_empty() {
            let scope = config.target_folders.join(", ");
            if let Some(ref ol) = other_line {
                format!(
                    "指定文件夹({})内未找到匹配内容。总结果数：0。\n{}",
                    scope, ol
                )
            } else {
                format!("指定文件夹({})内未找到匹配内容。总结果数：0。", scope)
            }
        } else {
            "未找到匹配内容。总结果数：0。".to_string()
        };
        let final_empty = if config.max_tokens > 0 && estimate_tokens(&empty_msg) > config.max_tokens
        {
            truncate_str_to_token_budget(&empty_msg, config.max_tokens)
        } else {
            empty_msg
        };
        return FormattedOutput {
            content: final_empty,
            shown_count: 0,
            token_limited: false,
        };
    }

    let mut entries: Vec<String> = Vec::with_capacity(scan.notes.len());
    for (idx, note) in scan.notes.iter().enumerate() {
        let raw_content = note.content.as_deref().unwrap_or("");
        let rendered_body = match config.return_mode {
            ReturnMode::Full => raw_content.trim().to_string(),
            ReturnMode::Window => {
                extract_window_snippets(raw_content, regexes, config.window_chars)
            }
            ReturnMode::Paragraph => extract_matched_paragraphs(raw_content, regexes),
        };
        let rel_path = if note.folder_name.is_empty() || note.folder_name == "." {
            note.name.clone()
        } else {
            format!("{}/{}", note.folder_name, note.name)
        };
        // 若文件名本身不含日期（如部分知识笔记），附注简短修改日期 YYYY-MM-DD
        let date_tag = if !has_date_in_filename(&note.name) && note.last_modified.len() >= 10 {
            format!(" ({})", &note.last_modified[..10])
        } else {
            String::new()
        };
        entries.push(format!(
            "[{}] {}{}\n{}",
            idx + 1,
            rel_path,
            date_tag,
            rendered_body
        ));
    }

    let mut other_line = other_line;
    let mut selected_entries: Vec<String> = Vec::with_capacity(entries.len());
    let mut token_limited = false;

    if config.max_tokens == 0 {
        selected_entries = entries;
    } else {
        // P2 修复：若 max_tokens 极小（如 120），先限制 other_line 最多只占 1/3 预算，确保至少能保底输出第 1 篇截断正文
        if let Some(ref ol) = other_line {
            let max_ol_budget = (config.max_tokens / 3).max(15);
            if estimate_tokens(ol) > max_ol_budget {
                other_line = Some(truncate_str_to_token_budget(ol, max_ol_budget));
            }
        }
        let header_reserve = 25
            + other_line
                .as_ref()
                .map(|s| estimate_tokens(s))
                .unwrap_or(0);
        let available_budget = config
            .max_tokens
            .saturating_sub(header_reserve)
            .max((config.max_tokens / 3).max(15));
        let mut used_tokens = 0_usize;

        for entry in entries {
            let t = estimate_tokens(&entry);
            if used_tokens + t <= available_budget {
                used_tokens += t;
                selected_entries.push(entry);
            } else {
                let remaining = available_budget.saturating_sub(used_tokens);
                if remaining >= 20 || selected_entries.is_empty() {
                    let truncated = truncate_str_to_token_budget(&entry, remaining.max(15));
                    selected_entries.push(truncated);
                }
                token_limited = true;
                break;
            }
        }
    }

    let shown_count = selected_entries.len();

    let scope_part = if !config.target_folders.is_empty() {
        format!(" (文件夹: {})", config.target_folders.join(", "))
    } else {
        String::new()
    };

    let trunc_part = if token_limited {
        format!(
            " | 返回: 前{}篇(受Token上限{}截断)",
            shown_count, config.max_tokens
        )
    } else if scan.limited || shown_count < scan.total {
        format!(" | 返回: 前{}篇", shown_count)
    } else {
        String::new()
    };

    let mode_label = config
        .return_mode
        .label(config.window_chars, config.mode_fallback_note.as_deref());
    let top_header = format!(
        "匹配: {}篇/{}次{}{} | 模式: {}",
        scan.total, scan.total_hits, scope_part, trunc_part, mode_label
    );

    let mut output_blocks = Vec::with_capacity(selected_entries.len() + 2);
    output_blocks.push(top_header);
    if let Some(ol) = other_line {
        output_blocks.push(ol);
    }
    if !selected_entries.is_empty() {
        output_blocks.push(selected_entries.join("\n\n"));
    }

    let mut full_content = output_blocks.join("\n");
    if config.max_tokens > 0 && estimate_tokens(&full_content) > config.max_tokens {
        full_content = truncate_str_to_token_budget(&full_content, config.max_tokens);
        token_limited = true;
    }

    FormattedOutput {
        content: full_content,
        shown_count,
        token_limited,
    }
}

#[derive(Serialize, Debug)]
struct BM25Note {
    name: String,
    folder_name: String,
    last_modified: String,
    content: String,
    score: f64,
}

fn is_bm25_token_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_' || ('\u{4e00}'..='\u{9fff}').contains(&ch)
}

fn tokenize_for_bm25(text: &str, blacklist: &HashSet<String>) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let stop_words: HashSet<&str> = [
        "的", "了", "在", "是", "我", "你", "他", "她", "它", "这", "那", "有", "个", "就", "不",
        "人", "都", "一", "上", "也", "很", "到", "说", "要", "去", "能", "会", "和", "与", "或",
        "及", "吗", "呢", "啊", "吧", "被", "把", "给", "对", "从", "为", "以", "并", "但",
    ]
    .iter()
    .copied()
    .collect();

    for ch in text.to_lowercase().chars() {
        if is_bm25_token_char(ch) {
            current.push(ch);
        } else if !current.is_empty() {
            if !stop_words.contains(current.as_str()) && !blacklist.contains(&current) {
                tokens.push(current.clone());
            }
            current.clear();
        }
    }

    if !current.is_empty()
        && !stop_words.contains(current.as_str())
        && !blacklist.contains(&current)
    {
        tokens.push(current);
    }

    tokens
}

fn extract_tag_line(content: &str) -> String {
    for line in content.lines().rev() {
        let trimmed = line.trim();
        let lower = trimmed.to_lowercase();
        if lower.starts_with("tags:")
            || trimmed.starts_with("tags：")
            || lower.starts_with("tag:")
            || trimmed.starts_with("tag：")
        {
            return trimmed
                .trim_start_matches("tags:")
                .trim_start_matches("tags：")
                .trim_start_matches("Tag:")
                .trim_start_matches("Tag：")
                .trim_start_matches("tag:")
                .trim_start_matches("tag：")
                .trim()
                .to_string();
        }
        if trimmed.starts_with("标签:") || trimmed.starts_with("标签：") {
            return trimmed
                .trim_start_matches("标签:")
                .trim_start_matches("标签：")
                .trim()
                .to_string();
        }
    }
    String::new()
}

fn extract_body_for_bm25(content: &str) -> String {
    content
        .lines()
        .skip(1)
        .filter(|line| {
            let trimmed = line.trim();
            let lower = trimmed.to_lowercase();
            !(lower.starts_with("tags:")
                || trimmed.starts_with("tags：")
                || lower.starts_with("tag:")
                || trimmed.starts_with("tag：")
                || trimmed.starts_with("标签:")
                || trimmed.starts_with("标签："))
        })
        .collect::<Vec<&str>>()
        .join("\n")
        .trim()
        .to_string()
}

fn parse_blacklist(input: Option<&String>) -> HashSet<String> {
    input
        .map(|value| {
            value
                .split(|ch| matches!(ch, ',' | '，' | '、' | '|' | '｜' | '\n' | '\r' | '\t'))
                .map(|word| word.trim().to_lowercase())
                .filter(|word| !word.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn score_bm25(
    query_tokens: &[String],
    doc_tokens: &[String],
    avg_doc_length: f64,
    idf_scores: &HashMap<String, f64>,
) -> f64 {
    if query_tokens.is_empty() || doc_tokens.is_empty() || avg_doc_length <= 0.0 {
        return 0.0;
    }

    let k1 = 1.5;
    let b = 0.75;
    let mut term_frequency: HashMap<&String, usize> = HashMap::new();
    for token in doc_tokens {
        *term_frequency.entry(token).or_insert(0) += 1;
    }

    query_tokens.iter().fold(0.0, |score, token| {
        let tf = *term_frequency.get(token).unwrap_or(&0) as f64;
        if tf <= 0.0 {
            return score;
        }

        let idf = *idf_scores.get(token).unwrap_or(&0.0);
        let numerator = tf * (k1 + 1.0);
        let denominator = tf + k1 * (1.0 - b + b * (doc_tokens.len() as f64 / avg_doc_length));
        score + idf * (numerator / denominator)
    })
}

fn search_bm25(config: &AppConfig, args: &InputArgs) -> Result<Output, io::Error> {
    let blacklist = parse_blacklist(args.tag_blacklist.as_ref());
    let query_tokens = args
        .query_tokens
        .clone()
        .unwrap_or_else(|| tokenize_for_bm25(&args.query, &blacklist));
    // P0-2 & D 项修复：过滤掉 0，默认 10 篇，且单次 BM25 候选上限不超过 MAX_BM25_CANDIDATE_LIMIT (200)
    let limit = args
        .bm25_limit
        .filter(|&n| n > 0)
        .or_else(|| args.max_results.filter(|&n| n > 0))
        .unwrap_or(10)
        .min(MAX_BM25_CANDIDATE_LIMIT);
    let mode = args.bm25_search_mode.as_deref().unwrap_or("body");

    if query_tokens.is_empty() {
        return Ok(Output {
            status: "success".to_string(),
            result: Some(json!({
                "notes": [],
                "total": 0,
                "limited": false,
                "content": "",
                "query_tokens": query_tokens
            })),
            notes: None,
            total: 0,
            limited: false,
            content: None,
            error: None,
        });
    }

    let search_roots: Vec<PathBuf> = if config.target_folders.is_empty() {
        vec![config.root_path.clone()]
    } else {
        config
            .target_folders
            .iter()
            .map(|f| config.root_path.join(f))
            .collect()
    };

    let mut file_entries = Vec::new();
    for s_root in &search_roots {
        if !s_root.exists() {
            continue;
        }
        for entry in fs::read_dir(s_root)? {
            let entry = entry?;
            let file_path = entry.path();
            if !file_path.is_file() {
                continue;
            }
            let ext = file_path
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_lowercase();
            if ext != "txt" && ext != "md" {
                continue;
            }

            let metadata = fs::metadata(&file_path)?;
            let modified = metadata.modified().ok();
            let modified_ms = modified
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|duration| duration.as_millis())
                .unwrap_or(0);
            let last_modified = modified
                .map(|time| {
                    let datetime: DateTime<Utc> = time.into();
                    datetime.to_rfc3339()
                })
                .unwrap_or_default();

            file_entries.push((file_path, modified_ms, last_modified));
        }
    }

    file_entries.sort_by(|a, b| b.1.cmp(&a.1));
    let limited_entries: Vec<_> = file_entries.into_iter().take(limit).collect();

    let mut candidates: Vec<(BM25Note, Vec<String>, u128)> = Vec::new();
    for (file_path, modified_ms, last_modified) in limited_entries {
        let content = fs::read_to_string(&file_path)?;
        let match_text = if mode == "body" {
            extract_body_for_bm25(&content)
        } else {
            extract_tag_line(&content)
        };
        let mut tokens = tokenize_for_bm25(&match_text, &blacklist);
        let normalized_match_text = match_text.to_lowercase();
        for query_token in &query_tokens {
            let normalized_query_token = query_token.to_lowercase();
            if !normalized_query_token.is_empty()
                && normalized_query_token.chars().any(is_bm25_token_char)
                && normalized_match_text.contains(&normalized_query_token)
            {
                tokens.push(query_token.clone());
            }
        }

        if tokens.is_empty() {
            continue;
        }

        let file_name = file_path
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();
        let folder_name = pathdiff::diff_paths(
            file_path.parent().unwrap_or(&config.root_path),
            &config.root_path,
        )
        .unwrap_or_default()
        .to_string_lossy()
        .replace('\\', "/");

        candidates.push((
            BM25Note {
                name: file_name,
                folder_name,
                last_modified,
                content,
                score: 0.0,
            },
            tokens,
            modified_ms,
        ));
    }

    if candidates.is_empty() {
        return Ok(Output {
            status: "success".to_string(),
            result: Some(json!({
                "notes": [],
                "total": 0,
                "limited": false,
                "content": "",
                "query_tokens": query_tokens
            })),
            notes: None,
            total: 0,
            limited: false,
            content: None,
            error: None,
        });
    }

    let total_docs = candidates.len() as f64;
    let avg_doc_length = candidates
        .iter()
        .map(|(_, tokens, _)| tokens.len() as f64)
        .sum::<f64>()
        / total_docs;
    let mut document_frequency: HashMap<String, usize> = HashMap::new();
    for (_, tokens, _) in &candidates {
        let unique_tokens: HashSet<String> = tokens.iter().cloned().collect();
        for token in unique_tokens {
            *document_frequency.entry(token).or_insert(0) += 1;
        }
    }

    let idf_scores: HashMap<String, f64> = document_frequency
        .into_iter()
        .map(|(token, df)| {
            let df = df as f64;
            let idf = ((total_docs - df + 0.5) / (df + 0.5) + 1.0).ln();
            (token, idf)
        })
        .collect();

    let mut ranked_notes: Vec<(BM25Note, u128)> = candidates
        .into_iter()
        .filter_map(|(mut note, tokens, modified_ms)| {
            let score = score_bm25(&query_tokens, &tokens, avg_doc_length, &idf_scores);
            if score > 0.0 {
                note.score = score;
                Some((note, modified_ms))
            } else {
                None
            }
        })
        .collect();

    ranked_notes.sort_by(|a, b| {
        b.0.score
            .partial_cmp(&a.0.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.1.cmp(&a.1))
    });

    let notes: Vec<BM25Note> = ranked_notes.into_iter().map(|(note, _)| note).collect();
    let total = notes.len();
    let mut limited = false;
    let mut content = notes
        .iter()
        .map(|note| note.content.as_str())
        .collect::<Vec<&str>>()
        .join("\n\n---\n\n");

    if config.max_tokens > 0 && estimate_tokens(&content) > config.max_tokens {
        content = truncate_str_to_token_budget(&content, config.max_tokens);
        limited = true;
    }

    let mut res_obj = serde_json::Map::new();
    if config.include_notes {
        res_obj.insert(
            "notes".to_string(),
            serde_json::to_value(&notes).unwrap_or_else(|_| json!([])),
        );
    }
    res_obj.insert("total".to_string(), json!(total));
    res_obj.insert("limited".to_string(), json!(limited));
    if limited && config.max_tokens > 0 {
        res_obj.insert("token_limited".to_string(), json!(true));
    }
    res_obj.insert("content".to_string(), json!(content));
    res_obj.insert("query_tokens".to_string(), json!(query_tokens));

    Ok(Output {
        status: "success".to_string(),
        result: Some(serde_json::Value::Object(res_obj)),
        notes: None,
        total,
        limited,
        content: None,
        error: None,
    })
}

fn print_error(message: String) {
    let output = Output {
        status: "error".to_string(),
        result: None,
        notes: None,
        total: 0,
        limited: false,
        content: None,
        error: Some(message),
    };
    if let Ok(json) = serde_json::to_string(&output) {
        println!("{}", json);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_window_mode_interval_merging_dedup() {
        let text = "前缀文字一二三四五六七八九十。第一处关键词TriviumDB出现，紧接着五字内第二处TriviumDB再次出现！中间隔开很长一段无关的描述文字，确保超过二十字的窗口半径，然后再在远端出现第三处search_hybrid关键词。末尾文字。";
        let re1 = Regex::new("(?i)TriviumDB").unwrap();
        let re2 = Regex::new("(?i)search_hybrid").unwrap();
        let snippets = extract_window_snippets(text, &[re1, re2], 10);

        let lines: Vec<&str> = snippets.lines().collect();
        assert_eq!(lines.len(), 2, "Overlapping windows must be merged: {}", snippets);
        assert!(lines[0].contains("第一处关键词TriviumDB出现，紧接着五字内第二处TriviumDB"));
        assert!(lines[1].contains("search_hybrid"));
    }

    #[test]
    fn test_paragraph_mode_dedup_and_blank_line_blocks() {
        // 1. 单换行分段日记
        let text1 = "第一段无关序言。\n第二段包含目标词RiverMemo，并且在同一段末尾再次提到RiverMemo！\n第三段也是无关内容。\n第四段提到双曲流形与RiverMemo拓扑。";
        let re = Regex::new("(?i)RiverMemo").unwrap();
        let paras1 = extract_matched_paragraphs(text1, &[re.clone()]);
        assert!(paras1.contains("第二段包含目标词RiverMemo"));
        assert!(paras1.contains("第四段提到双曲流形"));
        assert!(!paras1.contains("第一段"));

        // 2. 空行分段 Markdown 帖子（含段内硬换行）
        let text2 = "# 标题段\n无关导语\n\n这是第二个自然段落的第一行，\n第二行提到了RiverMemo架构，\n第三行仍是同一个自然段。\n\n第三个自然段落完全无关。";
        let paras2 = extract_matched_paragraphs(text2, &[re]);
        assert!(paras2.contains("这是第二个自然段落的第一行"));
        assert!(paras2.contains("第三行仍是同一个自然段"));
        assert!(!paras2.contains("第三个自然段落"));
    }

    #[test]
    fn test_parse_folder_list_variants_and_wildcard() {
        let parsed = parse_folder_list("[文件夹:Nova | VCP论坛, VCP桌面知识，小绝]");
        assert_eq!(
            parsed,
            vec!["Nova", "VCP论坛", "VCP桌面知识", "小绝"]
        );
        let all_escape = parse_folder_list("*");
        assert!(all_escape.is_empty());
    }

    #[test]
    fn truncation_includes_suffix_in_budget() {
        let samples = [
            "Mixed 123 文本 🌙 with spaces".to_string(),
            "中文测试🌙".to_string(),
            "abc123456789".to_string(),
            "🌙🌙🌙".to_string(),
            String::new(),
            "甲乙丙丁".repeat(100),
        ];
        for text in samples {
            assert_eq!(super::truncate_str_to_token_budget(&text, 0), text);
            for budget in 1..=100 {
                let result = super::truncate_str_to_token_budget(&text, budget);
                assert!(super::estimate_tokens(&result) <= budget);
                if super::estimate_tokens(&text) <= budget {
                    assert_eq!(result, text);
                }
            }
        }
    }

    #[test]
    fn test_token_estimation_and_truncation() {
        let long_text = "这是一段用于测试单次回执总Token上限截断机制的中文文本。".repeat(20);
        let full_tokens = estimate_tokens(&long_text);
        assert!(full_tokens > 100);
        let truncated = truncate_str_to_token_budget(&long_text, 40);
        assert!(truncated.ends_with("..."));
        assert!(estimate_tokens(&truncated) <= 45);
    }

    #[test]
    fn test_empty_and_zero_width_regex_rejected() {
        let res_empty = handle_json_request(r#"{"query":""}"#, false);
        assert!(res_empty.is_err());
        let res_zero_width = handle_json_request(r#"{"query":"x*","is_regex":true}"#, false);
        assert!(res_zero_width.is_err());
    }
}
