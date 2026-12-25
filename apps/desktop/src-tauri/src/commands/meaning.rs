//! Text to vectors, on this machine: how a backlink finds the passage that says
//! the same thing in other words, or in another language
//! (SPECs/passage-backlinks-spec.md#by-meaning). paraphrase-multilingual-MiniLM-L12-v2,
//! int8, run on the CPU by rten. The model downloads once, when the writer asks for it,
//! into the app's data folder; no note text leaves the machine.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use parking_lot::Mutex;
use rten::{Model, NodeId, RunOptions, ThreadPool, ValueOrView};
use rten_tensor::prelude::*;
use rten_tensor::NdTensor;
use serde::Serialize;
use tauri::{Emitter, Manager};
use tokenizers::{EncodeOptions, Tokenizer};

use crate::error::AppError;

struct ModelFile {
    /// Its path in the model's repository.
    remote: &'static str,
    /// Its name in `<app data>/meaning/`.
    local: &'static str,
    bytes: u64,
}

const MODEL: ModelFile = ModelFile {
    remote: "onnx/model_quantized.onnx",
    local: "multilingual-minilm-int8.onnx",
    bytes: 118_308_126,
};
const TOKENIZER: ModelFile = ModelFile {
    remote: "tokenizer.json",
    local: "multilingual-minilm-tokenizer.json",
    bytes: 17_082_913,
};
/// Pinned to one revision, so the files are always the ones tested here.
const MODEL_BASE_URL: &str = "https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2/resolve/2c4055b12046f11709e9df2c122e59ffbdc2f900/";

/// What the model was trained to read; a passage says what it is about by then.
const TOKENS_MAX: usize = 128;
/// A download that sends nothing for this long has stopped.
const STALLED: Duration = Duration::from_secs(30);
/// Leaves the other cores to the app: this runs while the writer reads.
const THREADS: usize = 2;
/// Vectors kept in memory (384 floats each, about 6 MB in all).
const VECTORS_MAX: usize = 4_000;

fn model_dir(app: &tauri::AppHandle) -> Result<PathBuf, AppError> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| AppError::Io(e.to_string()))?
        .join("meaning");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

/// A file is installed when it is there at its full size.
fn installed(dir: &Path) -> bool {
    [&MODEL, &TOKENIZER].iter().all(|file| {
        std::fs::metadata(dir.join(file.local)).is_ok_and(|meta| meta.len() == file.bytes)
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeaningModel {
    installed: bool,
    bytes: u64,
}

#[tauri::command]
pub fn meaning_model(app: tauri::AppHandle) -> Result<MeaningModel, AppError> {
    Ok(MeaningModel {
        installed: installed(&model_dir(&app)?),
        bytes: MODEL.bytes + TOKENIZER.bytes,
    })
}

#[derive(Clone, Serialize)]
struct Progress {
    received: u64,
    total: u64,
}

/// Downloads the model, sending `meaning:progress` as it goes. A second call
/// waits for the first, then finds the files there.
#[tauri::command]
pub async fn meaning_model_download(app: tauri::AppHandle) -> Result<(), AppError> {
    static DOWNLOAD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one = DOWNLOAD.lock().await;
    let dir = model_dir(&app)?;
    if installed(&dir) {
        return Ok(());
    }
    let network = |e: reqwest::Error| AppError::Network(e.to_string());
    let total = MODEL.bytes + TOKENIZER.bytes;
    let mut received = 0u64;
    let mut last_sent = 0u64;
    let client = reqwest::Client::builder()
        .connect_timeout(STALLED)
        .read_timeout(STALLED)
        .build()
        .map_err(network)?;
    for file in [&TOKENIZER, &MODEL] {
        let part = dir.join(format!("{}.part", file.local));
        let mut response = client
            .get(format!("{MODEL_BASE_URL}{}", file.remote))
            .send()
            .await
            .map_err(network)?
            .error_for_status()
            .map_err(network)?;
        let mut out = std::fs::File::create(&part)?;
        let mut size = 0u64;
        while let Some(chunk) = response.chunk().await.map_err(network)? {
            out.write_all(&chunk)?;
            size += chunk.len() as u64;
            received += chunk.len() as u64;
            // About every 1%: every chunk would flood the window with events.
            if received - last_sent >= total / 100 {
                last_sent = received;
                let _ = app.emit("meaning:progress", Progress { received, total });
            }
        }
        out.sync_all()?;
        drop(out);
        if size != file.bytes {
            let _ = std::fs::remove_file(&part);
            return Err(AppError::Network(format!(
                "The download stopped at {size} of {} bytes.",
                file.bytes
            )));
        }
        std::fs::rename(&part, dir.join(file.local))?;
    }
    Ok(())
}

/// Vectors by text, so a note opened again, or one with a changed paragraph,
/// embeds only what is new.
static VECTORS: LazyLock<Mutex<HashMap<String, Arc<Vec<f32>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// How close each link is to each passage in meaning, `[link][passage]`. None
/// when the model isn't on this machine.
#[tauri::command]
pub async fn close_in_meaning(
    passages: Vec<String>,
    links: Vec<String>,
    app: tauri::AppHandle,
) -> Result<Option<Vec<Vec<f32>>>, AppError> {
    let dir = model_dir(&app)?;
    if !installed(&dir) {
        return Ok(None);
    }
    // One batch at a time: two would each load the model.
    static RUN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one = RUN.lock().await;
    tauri::async_runtime::spawn_blocking(move || {
        let split = passages.len();
        let texts: Vec<String> = passages.into_iter().chain(links).collect();
        let unspaced = texts.iter().map(|t| is_unspaced(t)).collect::<Vec<_>>();
        let vectors = embed_cached(&dir, texts)?;
        Ok(Some(closeness(&vectors, &unspaced, split)))
    })
    .await
    .map_err(|e| AppError::Io(e.to_string()))?
}

/// Fewer texts than this have no average worth measuring from.
const CENTRE_MIN: usize = 3;

/// Written in Chinese or Japanese, at least in part.
fn is_unspaced(text: &str) -> bool {
    text.chars()
        .any(|c| matches!(c, '\u{3040}'..='\u{30ff}' | '\u{3400}'..='\u{4dbf}' | '\u{4e00}'..='\u{9fff}'))
}

/// `vectors` holds the passages, then from `split` on the links.
///
/// Raw closeness says two things nobody asked: that every text here is about
/// the note's subject, and that two Chinese texts are both Chinese (a line about
/// a nap in Chinese comes out closer to one about a mattress in Chinese than to
/// one about naps in English). So each text is measured from the average of the
/// texts in its own script: what is left is what sets it apart.
fn closeness(vectors: &[Arc<Vec<f32>>], unspaced: &[bool], split: usize) -> Vec<Vec<f32>> {
    if split == 0 {
        return vectors.iter().map(|_| Vec::new()).collect();
    }
    let all = mean(vectors.iter());
    let centre = |script: bool| {
        let own = || {
            vectors
                .iter()
                .zip(unspaced)
                .filter(move |(_, u)| **u == script)
        };
        if own().count() < CENTRE_MIN {
            all.clone()
        } else {
            mean(own().map(|(v, _)| v))
        }
    };
    let centres = [centre(false), centre(true)];
    let own: Vec<Vec<f32>> = vectors
        .iter()
        .zip(unspaced)
        .map(|(v, u)| {
            let centre = &centres[usize::from(*u)];
            unit(v.iter().zip(centre).map(|(x, c)| x - c).collect())
        })
        .collect();
    let (passages, links) = own.split_at(split);
    links
        .iter()
        .map(|link| passages.iter().map(|p| dot(p, link)).collect())
        .collect()
}

fn mean<'a>(vectors: impl Iterator<Item = &'a Arc<Vec<f32>>>) -> Vec<f32> {
    let mut out: Vec<f32> = Vec::new();
    let mut count = 0.0;
    for vector in vectors {
        out.resize(vector.len(), 0.0);
        for (sum, x) in out.iter_mut().zip(vector.iter()) {
            *sum += x;
        }
        count += 1.0;
    }
    for sum in &mut out {
        *sum /= count;
    }
    out
}

fn unit(mut vector: Vec<f32>) -> Vec<f32> {
    let length = dot(&vector, &vector).sqrt().max(f32::EPSILON);
    for x in &mut vector {
        *x /= length;
    }
    vector
}

fn dot(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

fn embed_cached(dir: &Path, texts: Vec<String>) -> Result<Vec<Arc<Vec<f32>>>, AppError> {
    let mut known: HashMap<String, Arc<Vec<f32>>> = {
        let vectors = VECTORS.lock();
        texts
            .iter()
            .filter_map(|t| vectors.get(t).map(|v| (t.clone(), v.clone())))
            .collect()
    };
    if texts.iter().any(|t| !known.contains_key(t)) {
        // Loaded for the batch and dropped after it: the model takes over
        // 100 MB, and most of the time nothing needs it.
        let embedder = Embedder::load(&dir.join(MODEL.local), &dir.join(TOKENIZER.local))?;
        for text in &texts {
            if !known.contains_key(text) {
                known.insert(text.clone(), Arc::new(embedder.embed(text)?));
            }
        }
        let mut vectors = VECTORS.lock();
        if vectors.len() + known.len() > VECTORS_MAX {
            vectors.clear();
        }
        vectors.extend(known.iter().map(|(t, v)| (t.clone(), v.clone())));
    }
    Ok(texts.iter().map(|t| known[t].clone()).collect())
}

struct Embedder {
    model: Model,
    tokenizer: Tokenizer,
    /// The model's inputs, and what fills each token's place in it.
    inputs: Vec<(NodeId, Input)>,
    output: NodeId,
    pool: Arc<ThreadPool>,
}

#[derive(Clone, Copy)]
enum Input {
    Ids,
    Mask,
    Types,
}

fn broken(what: &str, error: impl std::fmt::Display) -> AppError {
    AppError::Io(format!("The meaning model's {what} failed: {error}"))
}

impl Embedder {
    fn load(model: &Path, tokenizer: &Path) -> Result<Self, AppError> {
        let model = Model::load_file(model).map_err(|e| broken("file", e))?;
        let tokenizer = tokenizers::from_file(tokenizer).map_err(|e| broken("tokenizer", e))?;
        let inputs = model
            .input_ids()
            .iter()
            .map(|id| {
                let name = model
                    .node_info(*id)
                    .and_then(|n| n.name().map(str::to_string))
                    .unwrap_or_default();
                match name.as_str() {
                    "input_ids" => Ok((*id, Input::Ids)),
                    "attention_mask" => Ok((*id, Input::Mask)),
                    "token_type_ids" => Ok((*id, Input::Types)),
                    _ => Err(broken("input", name)),
                }
            })
            .collect::<Result<_, _>>()?;
        let output = *model
            .output_ids()
            .first()
            .ok_or_else(|| broken("output", "none"))?;
        Ok(Self {
            model,
            tokenizer,
            inputs,
            output,
            pool: Arc::new(ThreadPool::with_num_threads(THREADS)),
        })
    }

    fn embed(&self, text: &str) -> Result<Vec<f32>, AppError> {
        let encoded = self
            .tokenizer
            .encode(text, &EncodeOptions::default())
            .wait()
            .map_err(|e| broken("tokenizer", e))?;
        let mut ids: Vec<i32> = encoded[0].ids().iter().map(|id| *id as i32).collect();
        if ids.len() > TOKENS_MAX {
            // Keep the end marker the tokenizer put last.
            let end = ids[ids.len() - 1];
            ids.truncate(TOKENS_MAX - 1);
            ids.push(end);
        }
        let count = ids.len();
        let inputs = self
            .inputs
            .iter()
            .map(|(node, input)| {
                let data = match input {
                    Input::Ids => ids.clone(),
                    Input::Mask => vec![1; count],
                    Input::Types => vec![0; count],
                };
                (
                    *node,
                    ValueOrView::from(NdTensor::from_data([1, count], data)),
                )
            })
            .collect();
        let options = RunOptions::default().with_thread_pool(Some(self.pool.clone()));
        let [hidden] = self
            .model
            .run_n(inputs, [self.output], Some(options))
            .map_err(|e| broken("run", e))?;
        let hidden: NdTensor<f32, 3> = hidden.try_into().map_err(|e| broken("output", e))?;
        // The mean over the tokens, as this model is meant to be read, at unit length.
        let mut mean = vec![0f32; hidden.size(2)];
        for token in hidden
            .slice(0)
            .iter()
            .copied()
            .collect::<Vec<f32>>()
            .chunks(mean.len())
        {
            for (sum, x) in mean.iter_mut().zip(token) {
                *sum += x;
            }
        }
        Ok(unit(mean))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The real model, when `PENSEE_MEANING_DIR` holds its two files.
    #[test]
    fn a_line_finds_its_passage_in_the_other_language() {
        let Ok(dir) = std::env::var("PENSEE_MEANING_DIR") else {
            eprintln!("skipped: set PENSEE_MEANING_DIR to the model's folder");
            return;
        };
        let passages = [
            "Naps under thirty minutes leave no grogginess",
            "Caffeine blocks adenosine for hours",
            "A cold bedroom around 18 degrees works best",
            "睡前刷手机会推迟褪黑素分泌",
            "喝酒让后半夜睡不踏实",
            "每天同一时间上床更重要",
        ];
        let links = [
            ("午睡二十分钟之后下午精神好多了", 0),
            ("下午三点以后不喝咖啡", 1),
            ("Two glasses of wine and I woke at three", 4),
        ];
        let texts: Vec<String> = passages
            .iter()
            .chain(links.iter().map(|(text, _)| text))
            .map(|t| t.to_string())
            .collect();
        let unspaced: Vec<bool> = texts.iter().map(|t| is_unspaced(t)).collect();
        let vectors = embed_cached(Path::new(&dir), texts).unwrap();
        let scores = closeness(&vectors, &unspaced, passages.len());
        for ((text, passage), scores) in links.iter().zip(scores) {
            let best = (0..scores.len())
                .max_by(|a, b| scores[*a].total_cmp(&scores[*b]))
                .unwrap();
            assert_eq!(best, *passage, "{text}: {scores:?}");
        }
    }

    #[test]
    fn closeness_leaves_out_the_subject_and_the_script() {
        // Every text leans toward the subject (4); the Chinese ones toward 5 too.
        let text = |own: usize, chinese: bool| {
            let mut x = vec![0.0; 6];
            x[own] = 1.0;
            x[4] = 5.0;
            x[5] = if chinese { 3.0 } else { 0.0 };
            Arc::new(unit(x))
        };
        // Passages: 0, 1, 2 in English and 1, 2, 3 in Chinese. A Chinese link about 0.
        let vectors = [
            text(0, false),
            text(1, false),
            text(2, false),
            text(1, true),
            text(2, true),
            text(3, true),
            text(0, true),
        ];
        let unspaced = [false, false, false, true, true, true, true];
        let scores = &closeness(&vectors, &unspaced, 6)[0];
        assert!(scores[0] > 0.6, "{scores:?}");
        assert!(scores[1..].iter().all(|s| *s < 0.1), "{scores:?}");
    }

    #[test]
    fn a_part_download_is_not_installed() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(MODEL.local), b"half").unwrap();
        assert!(!installed(dir.path()));
    }
}
