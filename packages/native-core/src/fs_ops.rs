use std::borrow::Cow;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::UNIX_EPOCH;

use memchr::memmem;
use napi::bindgen_prelude::{AbortSignal, AsyncTask, Buffer, Error, Result as NapiResult, Status};
use napi::{Env, Task};
use napi_derive::napi;
use rayon::prelude::*;
use regex::{Regex, RegexBuilder};
use rustc_hash::FxHashSet;
use sha2::{Digest, Sha256};
use walkdir::WalkDir;

use crate::utf16::str_utf16_len;

const DEFAULT_MAX_RESULTS: usize = 50;
const DEFAULT_MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const STREAM_HASH_THRESHOLD_BYTES: u64 = 4 * 1024 * 1024;

pub const CHUNK_TARGET_CHARS: usize = 400;
pub const CHUNK_MAX_CHARS: usize = 500;
pub const CHUNK_FLOOR_CHARS: usize = 50;

// ── Public N-API Types ──

#[napi(object)]
#[derive(Clone, Debug)]
pub struct NativeProjectSearchOptions {
    pub root_dir: String,
    pub query: String,
    pub is_regex: Option<bool>,
    pub case_sensitive: Option<bool>,
    pub max_results: Option<u32>,
    pub max_file_bytes: Option<u32>,
    pub glob_pattern: Option<String>,
    pub excluded_dir_names: Option<Vec<String>>,
    pub skip_binary_extensions: Option<Vec<String>>,
    pub denied_rel_paths: Option<Vec<String>>,
    pub strip_adult_only: Option<bool>,
    pub strip_author_only: Option<bool>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ProjectSearchResult {
    pub path: String,
    pub line: u32,
    pub text: String,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ProjectSearchOutput {
    pub results: Vec<ProjectSearchResult>,
    pub skipped: u32,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ScanAndHashOptions {
    pub root_dir: String,
    pub include_dirs: Option<Vec<String>>,
    pub extensions: Option<Vec<String>>,
    pub exclude_top_dirs: Option<Vec<String>>,
    pub extra_include_subdirs: Option<Vec<String>>,
    pub compute_sha256: Option<bool>,
    pub strip_project_yaml_id: Option<bool>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ScannedFileEntry {
    pub rel_path: String,
    pub size: f64,
    pub mtime_ms: f64,
    pub sha256: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct Sha256FileResult {
    pub path: String,
    pub sha256: String,
    pub size: f64,
    pub error: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct ChapterChunkNativeOptions {
    pub target_chars: Option<u32>,
    pub max_chars: Option<u32>,
    pub floor_chars: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChapterChunkNative {
    pub index: u32,
    pub para_start: u32,
    pub para_end: u32,
    pub char_start: u32,
    pub char_end: u32,
    pub text: String,
    pub degenerate: Option<bool>,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DerivedChunkNative {
    pub chunk_index: u32,
    pub char_start: u32,
    pub char_end: u32,
    pub text: String,
}

// ── Shared File Helpers ──

fn default_binary_extensions() -> &'static FxHashSet<&'static str> {
    static SET: OnceLock<FxHashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| {
        [
            ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".bmp", ".ico", ".tif", ".tiff",
            ".psd", ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".epub", ".odt",
            ".zip", ".gz", ".tar", ".tgz", ".bz2", ".xz", ".7z", ".rar", ".mp3", ".wav", ".ogg",
            ".flac", ".aac", ".m4a", ".mp4", ".mkv", ".avi", ".mov", ".webm", ".woff", ".woff2",
            ".ttf", ".otf", ".eot", ".sqlite", ".sqlite3", ".db", ".db-wal", ".db-shm", ".bin",
            ".dat", ".wasm", ".exe", ".dll", ".so", ".dylib", ".node", ".msi", ".dmg", ".app",
            ".class", ".pyc", ".o", ".obj", ".a", ".lib", ".onnx", ".gguf", ".safetensors",
        ]
        .into_iter()
        .collect()
    })
}

#[inline]
fn is_macos_junk_name(name: &str) -> bool {
    name == ".DS_Store" || name == "__MACOSX" || name.starts_with("._")
}

fn to_posix_rel(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let mut out = String::new();
    for comp in rel.components() {
        if !out.is_empty() {
            out.push('/');
        }
        out.push_str(&comp.as_os_str().to_string_lossy());
    }
    Some(out)
}

fn compile_search_glob(glob_pattern: Option<&str>) -> Option<(Regex, bool)> {
    let raw = glob_pattern?.trim();
    if raw.is_empty() {
        return None;
    }
    let norm = raw.replace('\\', "/");
    let norm = norm.trim_start_matches(|c| c == '/' || c == '.');
    let norm = norm.trim_start_matches('/');
    if norm.is_empty() {
        return None;
    }
    let match_path = norm.contains('/');
    let mut re = String::from("^");
    let chars: Vec<char> = norm.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '*' && chars.get(i + 1) == Some(&'*') {
            if chars.get(i + 2) == Some(&'/') {
                re.push_str("(?:.*/)?");
                i += 3;
            } else {
                re.push_str(".*");
                i += 2;
            }
        } else if ch == '*' {
            re.push_str("[^/]*");
            i += 1;
        } else if ch == '?' {
            re.push_str("[^/]");
            i += 1;
        } else {
            if matches!(
                ch,
                '.' | '+' | '^' | '$' | '(' | ')' | '[' | ']' | '{' | '}' | '|' | '\\'
            ) {
                re.push('\\');
            }
            re.push(ch);
            i += 1;
        }
    }
    re.push('$');
    let case_insensitive = cfg!(any(target_os = "windows", target_os = "macos"));
    let compiled = RegexBuilder::new(&re)
        .case_insensitive(case_insensitive)
        .build()
        .ok()?;
    Some((compiled, match_path))
}

fn strip_comment_block_preserving_lines(text: &str, start_tag: &Regex, end_tag: &Regex) -> String {
    if !text.contains("<!--") {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0usize;
    while let Some(sm) = start_tag.find_at(text, cursor) {
        out.push_str(&text[cursor..sm.start()]);
        let after_start = sm.end();
        let region_end = match end_tag.find_at(text, after_start) {
            Some(em) => em.end(),
            None => text.len(), // Fail-closed: strip unclosed restricted block to EOF
        };
        // Preserve newline count so subsequent line numbers remain exact
        for b in text[sm.start()..region_end].bytes() {
            if b == b'\n' {
                out.push('\n');
            }
        }
        cursor = region_end;
    }
    out.push_str(&text[cursor..]);
    out
}

fn sanitize_restricted_blocks<'a>(
    raw: &'a str,
    strip_adult_only: bool,
    strip_author_only: bool,
) -> Cow<'a, str> {
    if (!strip_adult_only && !strip_author_only) || !raw.contains("<!--") {
        return Cow::Borrowed(raw);
    }
    static ADULT_START: OnceLock<Regex> = OnceLock::new();
    static ADULT_END: OnceLock<Regex> = OnceLock::new();
    static AUTHOR_START: OnceLock<Regex> = OnceLock::new();
    static AUTHOR_END: OnceLock<Regex> = OnceLock::new();

    let mut cur = Cow::Borrowed(raw);
    if strip_adult_only {
        let s = ADULT_START.get_or_init(|| {
            RegexBuilder::new(r"<!--\s*adult_only_start\s*-->")
                .case_insensitive(true)
                .build()
                .unwrap()
        });
        let e = ADULT_END.get_or_init(|| {
            RegexBuilder::new(r"<!--\s*adult_only_end\s*-->")
                .case_insensitive(true)
                .build()
                .unwrap()
        });
        if s.is_match(&cur) {
            cur = Cow::Owned(strip_comment_block_preserving_lines(&cur, s, e));
        }
    }
    if strip_author_only {
        let s = AUTHOR_START.get_or_init(|| {
            RegexBuilder::new(r"<!--\s*author_only_start\s*-->")
                .case_insensitive(true)
                .build()
                .unwrap()
        });
        let e = AUTHOR_END.get_or_init(|| {
            RegexBuilder::new(r"<!--\s*author_only_end\s*-->")
                .case_insensitive(true)
                .build()
                .unwrap()
        });
        if s.is_match(&cur) {
            cur = Cow::Owned(strip_comment_block_preserving_lines(&cur, s, e));
        }
    }
    cur
}

// ── R4.1: Project Content Search (Sync + Async napi::Task) ──

fn execute_project_search(opts: &NativeProjectSearchOptions) -> NapiResult<ProjectSearchOutput> {
    if opts.query.is_empty() {
        return Err(Error::new(
            Status::InvalidArg,
            "search: query must be a non-empty string",
        ));
    }
    if str_utf16_len(&opts.query) > 1000 {
        return Err(Error::new(
            Status::InvalidArg,
            "search: query too long (max 1000 chars)",
        ));
    }

    let is_regex = opts.is_regex.unwrap_or(true);
    let case_sensitive = opts.case_sensitive.unwrap_or(false);
    let max_results = opts
        .max_results
        .map(|v| v as usize)
        .filter(|&v| v > 0)
        .unwrap_or(DEFAULT_MAX_RESULTS);
    let max_file_bytes = opts
        .max_file_bytes
        .map(|v| v as u64)
        .filter(|&v| v > 0)
        .unwrap_or(DEFAULT_MAX_FILE_BYTES);

    enum Matcher {
        Regex(Regex),
        LiteralSensitive(Vec<u8>),
        LiteralInsensitive(String),
    }

    let matcher = if is_regex {
        let re = RegexBuilder::new(&opts.query)
            .case_insensitive(!case_sensitive)
            .build()
            .map_err(|e| {
                Error::new(
                    Status::InvalidArg,
                    format!("search: invalid regular expression: {e}"),
                )
            })?;
        Matcher::Regex(re)
    } else if case_sensitive {
        Matcher::LiteralSensitive(opts.query.as_bytes().to_vec())
    } else {
        Matcher::LiteralInsensitive(opts.query.to_lowercase())
    };

    let glob = compile_search_glob(opts.glob_pattern.as_deref());
    let custom_excluded_dirs: Option<FxHashSet<String>> = opts
        .excluded_dir_names
        .as_ref()
        .map(|list| list.iter().cloned().collect());
    let custom_bin_exts: Option<FxHashSet<String>> = opts
        .skip_binary_extensions
        .as_ref()
        .map(|list| list.iter().map(|s| s.to_ascii_lowercase()).collect());
    let default_bins = default_binary_extensions();
    let denied_set: FxHashSet<String> = opts
        .denied_rel_paths
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|p| {
            let norm = p.replace('\\', "/");
            if cfg!(any(target_os = "windows", target_os = "macos")) {
                norm.to_lowercase()
            } else {
                norm
            }
        })
        .collect();

    let strip_adult = opts.strip_adult_only.unwrap_or(false);
    let strip_author = opts.strip_author_only.unwrap_or(false);

    let root = PathBuf::from(&opts.root_dir);
    let mut skipped = 0u32;
    let mut candidate_files: Vec<(PathBuf, String)> = Vec::new();

    let walker = WalkDir::new(&root).follow_links(false).into_iter();
    let mut it = walker;
    while let Some(entry_res) = it.next() {
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => {
                skipped += 1;
                continue;
            }
        };
        if entry.depth() == 0 {
            continue;
        }
        let name = entry.file_name().to_string_lossy();
        let file_type = entry.file_type();

        if file_type.is_symlink() {
            skipped += 1;
            continue;
        }

        if is_macos_junk_name(&name) {
            if file_type.is_dir() {
                it.skip_current_dir();
            }
            continue;
        }

        if name.starts_with('.') {
            if file_type.is_dir() {
                it.skip_current_dir();
            }
            continue;
        }

        if file_type.is_dir() {
            let excluded = match &custom_excluded_dirs {
                Some(set) => set.contains(name.as_ref()),
                None => name == "node_modules",
            };
            if excluded {
                it.skip_current_dir();
            }
            continue;
        }

        if !file_type.is_file() {
            continue;
        }

        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => {
                skipped += 1;
                continue;
            }
        };
        if meta.len() > max_file_bytes {
            continue;
        }

        if let Some(ext) = entry.path().extension().and_then(|e| e.to_str()) {
            let dot_ext = format!(".{}", ext.to_ascii_lowercase());
            let is_bin = match &custom_bin_exts {
                Some(set) => set.contains(&dot_ext),
                None => default_bins.contains(dot_ext.as_str()),
            };
            if is_bin {
                continue;
            }
        }

        let Some(rel_posix) = to_posix_rel(&root, entry.path()) else {
            skipped += 1;
            continue;
        };

        if let Some((ref glob_re, match_path)) = glob {
            let target = if match_path {
                rel_posix.as_str()
            } else {
                name.as_ref()
            };
            if !glob_re.is_match(target) {
                continue;
            }
        }

        if !denied_set.is_empty() {
            let key = if cfg!(any(target_os = "windows", target_os = "macos")) {
                rel_posix.to_lowercase()
            } else {
                rel_posix.clone()
            };
            if denied_set.contains(&key) {
                continue;
            }
        }

        candidate_files.push((entry.into_path(), rel_posix));
    }

    // Sort paths deterministically before parallel scan
    candidate_files.sort_by(|a, b| a.1.cmp(&b.1));

    let scan_one = |(abs, rel): &(PathBuf, String)| -> Vec<ProjectSearchResult> {
        let Ok(bytes) = fs::read(abs) else {
            return Vec::new();
        };
        if (bytes.len() as u64) > max_file_bytes || memchr::memchr(0, &bytes).is_some() {
            return Vec::new();
        }
        let raw_text = String::from_utf8_lossy(&bytes);
        let content = sanitize_restricted_blocks(&raw_text, strip_adult, strip_author);

        let mut hits = Vec::new();
        match &matcher {
            Matcher::Regex(re) => {
                for (idx, line) in content.split('\n').enumerate() {
                    if re.is_match(line) {
                        hits.push(ProjectSearchResult {
                            path: rel.clone(),
                            line: (idx + 1) as u32,
                            text: line.trim().to_string(),
                        });
                        if hits.len() >= max_results {
                            break;
                        }
                    }
                }
            }
            Matcher::LiteralSensitive(needle) => {
                let finder = memmem::Finder::new(needle);
                for (idx, line) in content.split('\n').enumerate() {
                    if finder.find(line.as_bytes()).is_some() {
                        hits.push(ProjectSearchResult {
                            path: rel.clone(),
                            line: (idx + 1) as u32,
                            text: line.trim().to_string(),
                        });
                        if hits.len() >= max_results {
                            break;
                        }
                    }
                }
            }
            Matcher::LiteralInsensitive(needle_lower) => {
                let finder = memmem::Finder::new(needle_lower.as_bytes());
                for (idx, line) in content.split('\n').enumerate() {
                    let lower = line.to_lowercase();
                    if finder.find(lower.as_bytes()).is_some() {
                        hits.push(ProjectSearchResult {
                            path: rel.clone(),
                            line: (idx + 1) as u32,
                            text: line.trim().to_string(),
                        });
                        if hits.len() >= max_results {
                            break;
                        }
                    }
                }
            }
        }
        hits
    };

    let per_file: Vec<Vec<ProjectSearchResult>> = if candidate_files.len() >= 16 {
        candidate_files.par_iter().map(scan_one).collect()
    } else {
        candidate_files.iter().map(scan_one).collect()
    };

    let mut results = Vec::with_capacity(max_results.min(64));
    for file_hits in per_file {
        for h in file_hits {
            results.push(h);
            if results.len() >= max_results {
                return Ok(ProjectSearchOutput { results, skipped });
            }
        }
    }

    Ok(ProjectSearchOutput { results, skipped })
}

pub struct SearchProjectTask {
    opts: NativeProjectSearchOptions,
}

#[napi]
impl Task for SearchProjectTask {
    type Output = ProjectSearchOutput;
    type JsValue = ProjectSearchOutput;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        execute_project_search(&self.opts)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn search_project_content_async(
    options: NativeProjectSearchOptions,
    signal: Option<AbortSignal>,
) -> AsyncTask<SearchProjectTask> {
    AsyncTask::with_optional_signal(SearchProjectTask { opts: options }, signal)
}

#[napi]
pub fn search_project_content_sync(
    options: NativeProjectSearchOptions,
) -> NapiResult<ProjectSearchOutput> {
    execute_project_search(&options)
}

// ── R4.2: Parallel Directory Scan + SHA-256 ──

fn strip_local_project_id_from_yaml(raw_yaml: &str) -> String {
    let eol = if raw_yaml.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let had_trailing_nl = raw_yaml.ends_with('\n');
    let mut lines: Vec<&str> = raw_yaml
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    if had_trailing_nl && lines.last() == Some(&"") {
        lines.pop();
    }

    static META_HEAD: OnceLock<Regex> = OnceLock::new();
    static PROJ_ID_LINE: OnceLock<Regex> = OnceLock::new();
    let meta_head = META_HEAD.get_or_init(|| Regex::new(r"^meta:\s*(?:#.*)?$").unwrap());
    let proj_id_re = PROJ_ID_LINE.get_or_init(|| Regex::new(r"^\s+project_id\s*:").unwrap());

    let Some(start) = lines.iter().position(|l| meta_head.is_match(l)) else {
        return raw_yaml.to_string();
    };
    let mut end = lines.len();
    for (i, line) in lines.iter().enumerate().skip(start + 1) {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if !line.starts_with(|c: char| c.is_whitespace()) {
            end = i;
            break;
        }
    }

    let mut kept = Vec::with_capacity(lines.len());
    for (i, &line) in lines.iter().enumerate() {
        if i > start && i < end && proj_id_re.is_match(line) {
            continue;
        }
        kept.push(line);
    }
    let mut out = kept.join(eol);
    if had_trailing_nl {
        out.push_str(eol);
    }
    out
}

fn sha256_file_streaming(path: &Path, size_hint: u64) -> std::io::Result<(String, u64)> {
    if size_hint < STREAM_HASH_THRESHOLD_BYTES {
        let data = fs::read(path)?;
        let len = data.len() as u64;
        let digest = hex::encode(Sha256::digest(&data));
        return Ok((digest, len));
    }
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total += n as u64;
    }
    Ok((hex::encode(hasher.finalize()), total))
}

fn execute_scan_and_hash(opts: &ScanAndHashOptions) -> NapiResult<Vec<ScannedFileEntry>> {
    let root = PathBuf::from(&opts.root_dir);
    let compute_sha256 = opts.compute_sha256.unwrap_or(false);
    let strip_yaml_id = opts.strip_project_yaml_id.unwrap_or(false);

    let exts: FxHashSet<String> = opts
        .extensions
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|e| {
            let low = e.to_ascii_lowercase();
            if low.starts_with('.') {
                low
            } else {
                format!(".{low}")
            }
        })
        .collect();

    let exclude_dirs: Vec<String> = opts
        .exclude_top_dirs
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|d| d.replace('\\', "/").trim_matches('/').to_lowercase())
        .filter(|d| !d.is_empty())
        .collect();

    let mut scan_roots: Vec<PathBuf> = Vec::new();
    if let Some(ref inc) = opts.include_dirs {
        if !inc.is_empty() {
            for d in inc {
                let p = root.join(d);
                if p.exists() {
                    scan_roots.push(p);
                }
            }
        } else {
            scan_roots.push(root.clone());
        }
    } else {
        scan_roots.push(root.clone());
    }

    let mut collected: Vec<(PathBuf, String, u64, f64)> = Vec::new();
    let mut seen_rel: FxHashSet<String> = FxHashSet::default();

    let mut walk_root = |start_dir: &Path, respect_excludes: bool| {
        if !start_dir.exists() {
            return;
        }
        let mut it = WalkDir::new(start_dir).follow_links(false).into_iter();
        while let Some(entry_res) = it.next() {
            let Ok(entry) = entry_res else {
                continue;
            };
            if entry.path() == root {
                continue;
            }
            let name = entry.file_name().to_string_lossy();
            let ft = entry.file_type();
            if ft.is_symlink() || is_macos_junk_name(&name) {
                if ft.is_dir() {
                    it.skip_current_dir();
                }
                continue;
            }
            let Some(rel) = to_posix_rel(&root, entry.path()) else {
                continue;
            };
            let rel_lower = rel.to_lowercase();

            if ft.is_dir() {
                if respect_excludes {
                    let excluded = exclude_dirs.iter().any(|ex| {
                        rel_lower == *ex || rel_lower.starts_with(&format!("{ex}/"))
                    }) || rel_lower.starts_with(".closure-migration-");
                    if excluded {
                        it.skip_current_dir();
                    }
                }
                continue;
            }

            if !ft.is_file() {
                continue;
            }

            if !exts.is_empty() {
                let matched_ext = entry
                    .path()
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| format!(".{}", e.to_ascii_lowercase()))
                    .is_some_and(|e| exts.contains(&e));
                if !matched_ext {
                    continue;
                }
            }

            if !seen_rel.insert(rel.clone()) {
                continue;
            }

            if let Ok(meta) = entry.metadata() {
                let size = meta.len();
                let mtime_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| (d.as_secs_f64() * 1000.0).round())
                    .unwrap_or(0.0);
                collected.push((entry.into_path(), rel, size, mtime_ms));
            }
        }
    };

    for sr in &scan_roots {
        walk_root(sr, true);
    }

    if let Some(ref extra) = opts.extra_include_subdirs {
        for sub in extra {
            let sub_path = root.join(sub);
            // Verify no symlink on the extra subdir itself
            if let Ok(meta) = fs::symlink_metadata(&sub_path) {
                if !meta.file_type().is_symlink() && meta.is_dir() {
                    walk_root(&sub_path, false);
                }
            }
        }
    }

    collected.sort_by(|a, b| a.1.cmp(&b.1));

    if !compute_sha256 {
        return Ok(collected
            .into_iter()
            .map(|(_, rel_path, size, mtime_ms)| ScannedFileEntry {
                rel_path,
                size: size as f64,
                mtime_ms,
                sha256: None,
            })
            .collect());
    }

    let hash_one = |(abs, rel, size, mtime_ms): (PathBuf, String, u64, f64)| -> ScannedFileEntry {
        if strip_yaml_id && rel.eq_ignore_ascii_case("project.yaml") {
            if let Ok(bytes) = fs::read(&abs) {
                let raw = String::from_utf8_lossy(&bytes);
                let raw_no_bom = raw.strip_prefix('\u{FEFF}').unwrap_or(&raw);
                let portable = strip_local_project_id_from_yaml(raw_no_bom);
                let p_bytes = portable.as_bytes();
                return ScannedFileEntry {
                    rel_path: rel,
                    size: p_bytes.len() as f64,
                    mtime_ms,
                    sha256: Some(hex::encode(Sha256::digest(p_bytes))),
                };
            }
        }
        match sha256_file_streaming(&abs, size) {
            Ok((digest, actual_size)) => ScannedFileEntry {
                rel_path: rel,
                size: actual_size as f64,
                mtime_ms,
                sha256: Some(digest),
            },
            Err(_) => ScannedFileEntry {
                rel_path: rel,
                size: size as f64,
                mtime_ms,
                sha256: None,
            },
        }
    };

    let entries: Vec<ScannedFileEntry> = if collected.len() >= 8 {
        collected.into_par_iter().map(hash_one).collect()
    } else {
        collected.into_iter().map(hash_one).collect()
    };

    Ok(entries)
}

pub struct ScanAndHashTask {
    opts: ScanAndHashOptions,
}

#[napi]
impl Task for ScanAndHashTask {
    type Output = Vec<ScannedFileEntry>;
    type JsValue = Vec<ScannedFileEntry>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        execute_scan_and_hash(&self.opts)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn scan_and_hash_directory_async(
    options: ScanAndHashOptions,
    signal: Option<AbortSignal>,
) -> AsyncTask<ScanAndHashTask> {
    AsyncTask::with_optional_signal(ScanAndHashTask { opts: options }, signal)
}

#[napi]
pub fn sha256_buffer_native(data: Buffer) -> String {
    hex::encode(Sha256::digest(data.as_ref()))
}

pub struct Sha256BatchTask {
    paths: Vec<String>,
}

#[napi]
impl Task for Sha256BatchTask {
    type Output = Vec<Sha256FileResult>;
    type JsValue = Vec<Sha256FileResult>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let hash_one = |p: &String| -> Sha256FileResult {
            let path = Path::new(p);
            let size_hint = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
            match sha256_file_streaming(path, size_hint) {
                Ok((sha256, size)) => Sha256FileResult {
                    path: p.clone(),
                    sha256,
                    size: size as f64,
                    error: None,
                },
                Err(e) => Sha256FileResult {
                    path: p.clone(),
                    sha256: String::new(),
                    size: 0.0,
                    error: Some(e.to_string()),
                },
            }
        };
        let out = if self.paths.len() >= 4 {
            self.paths.par_iter().map(hash_one).collect()
        } else {
            self.paths.iter().map(hash_one).collect()
        };
        Ok(out)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn sha256_files_batch_async(
    paths: Vec<String>,
    signal: Option<AbortSignal>,
) -> AsyncTask<Sha256BatchTask> {
    AsyncTask::with_optional_signal(Sha256BatchTask { paths }, signal)
}

// ── R4.3: Semantic Chapter Chunking (`chunkChapterNative` & `splitDerivedChunksNative`) ──

#[inline]
fn is_ws_u16(c: u16) -> bool {
    matches!(c, 0x20 | 0x09 | 0x0B | 0x0C | 0x0D)
}

#[inline]
fn is_sentence_ender_u16(c: u16) -> bool {
    matches!(
        c,
        0x3002 // 。
        | 0xFF01 // ！
        | 0xFF1F // ？
        | 0x2026 // …
        | 0xFF1B // ；
        | 0x300D // 」
        | 0x300F // 』
    )
}

#[inline]
fn is_closing_quote_u16(c: u16) -> bool {
    matches!(c, 0x300D | 0x300F)
}

#[inline]
fn is_opening_quote_u16(c: u16) -> bool {
    matches!(c, 0x300C | 0x300E)
}

fn is_thematic_break_u16(body: &[u16]) -> bool {
    if body.len() < 3 {
        return false;
    }
    let first = body[0];
    if !matches!(first, 0x2D | 0x2A | 0x5F) {
        return false;
    }
    let mut count = 0usize;
    for &c in body {
        if c == first {
            count += 1;
        } else if c != 0x20 && c != 0x09 {
            return false;
        }
    }
    count >= 3
}

#[derive(Clone, Copy)]
struct SourceBlock {
    start: usize,
    end: usize,
    is_marker: bool,
}

#[derive(Clone, Copy)]
struct ChunkSpan {
    start: usize,
    end: usize,
    para_start: usize,
    para_end: usize,
    degenerate: bool,
}

fn split_blocks_u16(u16s: &[u16]) -> Vec<SourceBlock> {
    let mut blocks = Vec::new();
    let len = u16s.len();
    let mut run_start: Option<usize> = None;
    let mut run_end = 0usize;

    let mut flush = |rs: &mut Option<usize>, re: &mut usize| {
        if let Some(s) = rs.take() {
            let body = &u16s[s..*re];
            let has_nl = body.contains(&0x000A);
            blocks.push(SourceBlock {
                start: s,
                end: *re,
                is_marker: !has_nl && is_thematic_break_u16(body),
            });
            *re = 0;
        }
    };

    let mut line_start = 0usize;
    while line_start <= len {
        let nl = u16s[line_start..]
            .iter()
            .position(|&c| c == 0x000A)
            .map(|off| line_start + off);
        let line_end = nl.unwrap_or(len);
        let mut s = line_start;
        while s < line_end && is_ws_u16(u16s[s]) {
            s += 1;
        }
        if s >= line_end {
            flush(&mut run_start, &mut run_end);
        } else {
            let mut e = line_end;
            while e > s && is_ws_u16(u16s[e - 1]) {
                e -= 1;
            }
            if run_start.is_none() {
                run_start = Some(s);
            }
            run_end = e;
        }
        if let Some(nl_pos) = nl {
            line_start = nl_pos + 1;
        } else {
            break;
        }
    }
    flush(&mut run_start, &mut run_end);
    blocks
}

fn split_sentences_u16(u16s: &[u16], para: SourceBlock) -> Vec<(usize, usize)> {
    let mut sentences = Vec::new();
    let mut start = para.start;
    let mut i = para.start;
    while i < para.end {
        if is_sentence_ender_u16(u16s[i]) {
            let mut j = i + 1;
            while j < para.end && is_sentence_ender_u16(u16s[j]) {
                j += 1;
            }
            let ends_with_closing = j > i && is_closing_quote_u16(u16s[j - 1]);
            let next_opens_quote = j < para.end && is_opening_quote_u16(u16s[j]);
            if ends_with_closing && !next_opens_quote && j < para.end {
                i = j;
                continue;
            }
            sentences.push((start, j));
            start = j;
            while start < para.end && is_ws_u16(u16s[start]) {
                start += 1;
            }
            i = start;
        } else {
            i += 1;
        }
    }
    if start < para.end {
        sentences.push((start, para.end));
    }
    sentences
}

fn emit_sentence_chunks_u16(
    u16s: &[u16],
    para: SourceBlock,
    para_idx: usize,
    target_chars: usize,
    max_chars: usize,
    out: &mut Vec<ChunkSpan>,
) {
    let mut cur: Option<(usize, usize)> = None;
    let close_cur = |c: &mut Option<(usize, usize)>, out: &mut Vec<ChunkSpan>| {
        if let Some((s, e)) = c.take() {
            out.push(ChunkSpan {
                start: s,
                end: e,
                para_start: para_idx,
                para_end: para_idx + 1,
                degenerate: false,
            });
        }
    };

    for (s_start, s_end) in split_sentences_u16(u16s, para) {
        if s_end - s_start > max_chars {
            close_cur(&mut cur, out);
            let mut p = s_start;
            while p < s_end {
                let mut end = (p + max_chars).min(s_end);
                // Avoid splitting a surrogate pair on hard cut
                if end < s_end
                    && end > p + 1
                    && (0xDC00..=0xDFFF).contains(&u16s[end])
                    && (0xD800..=0xDBFF).contains(&u16s[end - 1])
                {
                    end -= 1;
                }
                out.push(ChunkSpan {
                    start: p,
                    end,
                    para_start: para_idx,
                    para_end: para_idx + 1,
                    degenerate: true,
                });
                p = end;
            }
            continue;
        }
        if let Some((cs, _)) = cur {
            if s_end - cs > max_chars {
                close_cur(&mut cur, out);
            }
        }
        if let Some((_, ref mut ce)) = cur {
            *ce = s_end;
        } else {
            cur = Some((s_start, s_end));
        }
        if let Some((cs, ce)) = cur {
            if ce - cs >= target_chars {
                close_cur(&mut cur, out);
            }
        }
    }
    close_cur(&mut cur, out);
}

fn chunk_stretch_u16(
    u16s: &[u16],
    paras: &[SourceBlock],
    para_base: usize,
    target_chars: usize,
    max_chars: usize,
    floor_chars: usize,
) -> Vec<ChunkSpan> {
    let mut spans: Vec<ChunkSpan> = Vec::new();
    let mut cur: Option<ChunkSpan> = None;

    for (i, &para) in paras.iter().enumerate() {
        let para_idx = para_base + i;
        if para.end - para.start > max_chars {
            if let Some(c) = cur.take() {
                spans.push(c);
            }
            emit_sentence_chunks_u16(u16s, para, para_idx, target_chars, max_chars, &mut spans);
            continue;
        }
        if let Some(c) = cur {
            if para.end - c.start > max_chars {
                spans.push(c);
                cur = None;
            }
        }
        if let Some(ref mut c) = cur {
            c.end = para.end;
            c.para_end = para_idx + 1;
        } else {
            cur = Some(ChunkSpan {
                start: para.start,
                end: para.end,
                para_start: para_idx,
                para_end: para_idx + 1,
                degenerate: false,
            });
        }
        if let Some(c) = cur {
            if c.end - c.start >= target_chars {
                spans.push(c);
                cur = None;
            }
        }
    }
    if let Some(c) = cur.take() {
        spans.push(c);
    }

    if spans.len() >= 2 {
        let last = spans[spans.len() - 1];
        if last.end - last.start < floor_chars {
            spans.pop();
            let prev = spans.last_mut().unwrap();
            prev.end = last.end;
            prev.para_end = last.para_end;
            if last.degenerate {
                prev.degenerate = true;
            }
        }
    }
    spans
}

#[napi]
pub fn chunk_chapter_native(
    text: String,
    options: Option<ChapterChunkNativeOptions>,
) -> Vec<ChapterChunkNative> {
    if text.is_empty() {
        return Vec::new();
    }
    let opts = options.unwrap_or_default();
    let target_chars = opts
        .target_chars
        .filter(|&v| v > 0)
        .map(|v| v as usize)
        .unwrap_or(CHUNK_TARGET_CHARS);
    let max_chars = opts
        .max_chars
        .filter(|&v| v > 0)
        .map(|v| v as usize)
        .unwrap_or(CHUNK_MAX_CHARS);
    let floor_chars = opts
        .floor_chars
        .map(|v| v as usize)
        .unwrap_or(CHUNK_FLOOR_CHARS);

    let u16s: Vec<u16> = text.encode_utf16().collect();
    let blocks = split_blocks_u16(&u16s);

    let mut chunks = Vec::new();
    let mut stretch: Vec<SourceBlock> = Vec::new();
    let mut para_base = 0usize;
    let mut index = 0u32;

    let flush_stretch = |stretch: &mut Vec<SourceBlock>,
                         para_base: &mut usize,
                         index: &mut u32,
                         chunks: &mut Vec<ChapterChunkNative>| {
        if stretch.is_empty() {
            return;
        }
        for span in chunk_stretch_u16(&u16s, stretch, *para_base, target_chars, max_chars, floor_chars)
        {
            chunks.push(ChapterChunkNative {
                index: *index,
                para_start: span.para_start as u32,
                para_end: span.para_end as u32,
                char_start: span.start as u32,
                char_end: span.end as u32,
                text: String::from_utf16_lossy(&u16s[span.start..span.end]),
                degenerate: if span.degenerate { Some(true) } else { None },
            });
            *index += 1;
        }
        *para_base += stretch.len();
        stretch.clear();
    };

    for block in blocks {
        if block.is_marker {
            flush_stretch(&mut stretch, &mut para_base, &mut index, &mut chunks);
            continue;
        }
        stretch.push(block);
    }
    flush_stretch(&mut stretch, &mut para_base, &mut index, &mut chunks);

    chunks
}

#[napi]
pub fn split_derived_chunks_native(content: String) -> Vec<DerivedChunkNative> {
    // Normalize \r\n and standalone \r to \n (exact mirror of content.replace(/\r\n?/g, '\n'))
    let normalized: Cow<'_, str> = if content.contains('\r') {
        let mut s = String::with_capacity(content.len());
        let mut chars = content.chars().peekable();
        while let Some(c) = chars.next() {
            if c == '\r' {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                s.push('\n');
            } else {
                s.push(c);
            }
        }
        Cow::Owned(s)
    } else {
        Cow::Borrowed(&content)
    };

    if normalized.trim().is_empty() {
        return Vec::new();
    }

    // Equivalent to /[^\n]+(?:\n(?!\n)[^\n]+)*/g with UTF-16 charStart/charEnd
    let bytes = normalized.as_bytes();
    let len = bytes.len();
    let mut chunks = Vec::new();
    let mut chunk_index = 0u32;
    let mut pos = 0usize;
    let mut u16_pos = 0usize;

    while pos < len {
        // Skip leading '\n'
        while pos < len && bytes[pos] == b'\n' {
            pos += 1;
            u16_pos += 1;
        }
        if pos >= len {
            break;
        }
        let block_byte_start = pos;
        let block_u16_start = u16_pos;
        while pos < len {
            if bytes[pos] == b'\n' {
                // If next byte is '\n' or EOF, this block ends before this '\n'
                if pos + 1 >= len || bytes[pos + 1] == b'\n' {
                    break;
                }
                pos += 1;
                u16_pos += 1;
            } else {
                let next_nl = memchr::memchr(b'\n', &bytes[pos..])
                    .map(|off| pos + off)
                    .unwrap_or(len);
                u16_pos += str_utf16_len(&normalized[pos..next_nl]);
                pos = next_nl;
            }
        }
        let raw = &normalized[block_byte_start..pos];
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            chunks.push(DerivedChunkNative {
                chunk_index,
                char_start: block_u16_start as u32,
                char_end: u16_pos as u32,
                text: trimmed.to_string(),
            });
            chunk_index += 1;
        }
    }

    chunks
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunk_chapter_preserves_utf16_identity_dialogue_and_markers() {
        let p1 = "🔥第一段：北境寒风呼啸，星门缓缓开启。";
        let p2 = "「快看那里！」他喊道，手指着远方的裂缝。「别靠近！」她回应道。";
        let text = format!("{p1}\n\n---\n\n{p2}");
        let chunks = chunk_chapter_native(text.clone(), None);
        assert_eq!(chunks.len(), 2);
        let u16s: Vec<u16> = text.encode_utf16().collect();
        for c in &chunks {
            let sliced = String::from_utf16_lossy(&u16s[c.char_start as usize..c.char_end as usize]);
            assert_eq!(c.text, sliced);
            assert_eq!(c.degenerate, None);
        }
        assert_eq!(chunks[0].para_start, 0);
        assert_eq!(chunks[0].para_end, 1);
        assert_eq!(chunks[1].para_start, 1);
        assert_eq!(chunks[1].para_end, 2);
    }

    #[test]
    fn chunk_chapter_marks_degenerate_on_giant_unpunctuated_sentence() {
        let giant = "甲".repeat(1100);
        let chunks = chunk_chapter_native(giant.clone(), None);
        assert_eq!(chunks.len(), 3);
        assert!(chunks.iter().all(|c| c.degenerate == Some(true)));
        assert_eq!(chunks[0].text.chars().count(), 500);
        assert_eq!(chunks[1].text.chars().count(), 500);
        assert_eq!(chunks[2].text.chars().count(), 100);
    }

    #[test]
    fn split_derived_chunks_handles_crlf_and_blank_lines() {
        let s = "🔥第一行\r\n第二行\r\n\r\n第三段\n\n  \n第四段";
        let chunks = split_derived_chunks_native(s.into());
        assert_eq!(chunks.len(), 3);
        assert_eq!(chunks[0].text, "🔥第一行\n第二行");
        assert_eq!(chunks[0].char_start, 0);
        assert_eq!(chunks[0].char_end, 9); // 2(🔥)+3+1(\n)+3
        assert_eq!(chunks[1].text, "第三段");
        assert_eq!(chunks[2].text, "第四段");
    }

    #[test]
    fn strip_project_yaml_id_removes_only_meta_project_id() {
        let yaml = "meta:\n  title: 测试\n  project_id: '00042'\n  author: 测试作者\nother:\n  project_id: '99999'\n";
        let stripped = strip_local_project_id_from_yaml(yaml);
        assert!(!stripped.contains("00042"));
        assert!(stripped.contains("title: 测试"));
        assert!(stripped.contains("project_id: '99999'"));
    }

    #[test]
    fn search_and_scan_directory_work_on_temp_dir() {
        let tmp = std::env::temp_dir().join(format!(
            "closure_native_fs_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("chapters")).unwrap();
        fs::write(
            tmp.join("chapters/ch01.md"),
            "第一行：星门开启。\n<!-- adult_only_start -->\n秘密成人内容星门\n<!-- adult_only_end -->\n末行星门关闭。\n",
        )
        .unwrap();
        fs::write(tmp.join("chapters/bin.dat"), "hello\0星门".as_bytes()).unwrap();

        let search = execute_project_search(&NativeProjectSearchOptions {
            root_dir: tmp.to_string_lossy().into_owned(),
            query: "星门".into(),
            is_regex: Some(false),
            case_sensitive: Some(false),
            max_results: Some(50),
            max_file_bytes: None,
            glob_pattern: Some("*.md".into()),
            excluded_dir_names: None,
            skip_binary_extensions: None,
            denied_rel_paths: None,
            strip_adult_only: Some(true),
            strip_author_only: None,
        })
        .unwrap();
        assert_eq!(search.results.len(), 2);
        assert_eq!(search.results[0].line, 1);
        assert_eq!(search.results[1].line, 5);

        let scanned = execute_scan_and_hash(&ScanAndHashOptions {
            root_dir: tmp.to_string_lossy().into_owned(),
            include_dirs: Some(vec!["chapters".into()]),
            extensions: Some(vec![".md".into()]),
            exclude_top_dirs: None,
            extra_include_subdirs: None,
            compute_sha256: Some(true),
            strip_project_yaml_id: None,
        })
        .unwrap();
        assert_eq!(scanned.len(), 1);
        assert_eq!(scanned[0].rel_path, "chapters/ch01.md");
        assert_eq!(scanned[0].sha256.as_ref().unwrap().len(), 64);

        let _ = fs::remove_dir_all(&tmp);
    }
}
