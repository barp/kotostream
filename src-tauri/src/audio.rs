use base64::Engine;
use serde::Serialize;
use std::collections::VecDeque;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};
use tokio::sync::watch;

pub const SAMPLE_RATE: u32 = 48_000;
pub const CHANNELS: u16 = 2;
pub const BYTES_PER_SAMPLE: usize = 2; // s16le
pub const BYTES_PER_FRAME: usize = (CHANNELS as usize) * BYTES_PER_SAMPLE;
pub const RING_DURATION_SECS: usize = 60;
pub const MAX_RING_CHUNKS: usize = 1500; // ~50ms chunks * 1500 = 75s ceiling

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioSourceInfo {
    pub id: String,
    pub label: String,
    pub kind: String, // "monitor" | "stream"
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioCaptureStatus {
    pub running: bool,
    pub source: Option<String>,
    pub buffered_secs: f64,
    pub sample_rate: u32,
    pub channels: u16,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedAudioClip {
    pub audio_base64: String,
    pub mime_type: String,
    pub duration_sec: f64,
    pub trimmed: bool,
}

#[derive(Debug, Clone)]
pub struct PcmChunk {
    pub start_ms: u64,
    pub end_ms: u64,
    pub samples: Vec<i16>, // interleaved stereo s16
}

#[derive(Debug, Default)]
pub struct AudioRingBuffer {
    chunks: VecDeque<PcmChunk>,
    total_frames: usize,
    max_frames: usize,
}

impl AudioRingBuffer {
    pub fn new(duration_secs: usize) -> Self {
        Self {
            chunks: VecDeque::new(),
            total_frames: 0,
            max_frames: (SAMPLE_RATE as usize) * duration_secs,
        }
    }

    pub fn push(&mut self, chunk: PcmChunk) {
        let frames = chunk.samples.len() / (CHANNELS as usize);
        if frames == 0 {
            return;
        }
        self.total_frames += frames;
        self.chunks.push_back(chunk);
        while (self.total_frames > self.max_frames || self.chunks.len() > MAX_RING_CHUNKS)
            && !self.chunks.is_empty()
        {
            if let Some(old) = self.chunks.pop_front() {
                let old_frames = old.samples.len() / (CHANNELS as usize);
                self.total_frames = self.total_frames.saturating_sub(old_frames);
            }
        }
    }

    pub fn clear(&mut self) {
        self.chunks.clear();
        self.total_frames = 0;
    }

    pub fn buffered_secs(&self) -> f64 {
        (self.total_frames as f64) / (SAMPLE_RATE as f64)
    }

    /// Extracts interleaved stereo s16 samples covering `[start_ms, end_ms]`.
    /// If `start_ms == 0` or no exact timestamp overlap exists, falls back to the last `fallback_ms`.
    pub fn extract_range(&self, start_ms: u64, end_ms: u64, fallback_ms: u64) -> Vec<i16> {
        if self.chunks.is_empty() {
            return Vec::new();
        }

        let effective_end = if end_ms > 0 {
            end_ms
        } else {
            self.chunks.back().map(|c| c.end_ms).unwrap_or(0)
        };
        let effective_start = if start_ms > 0 && start_ms < effective_end {
            start_ms
        } else {
            effective_end.saturating_sub(fallback_ms)
        };

        let mut out: Vec<i16> = Vec::new();
        for chunk in &self.chunks {
            if chunk.end_ms <= effective_start || chunk.start_ms >= effective_end {
                continue;
            }
            let chunk_dur = chunk.end_ms.saturating_sub(chunk.start_ms).max(1);
            let total_frames = chunk.samples.len() / (CHANNELS as usize);

            let rel_start_ms = effective_start.saturating_sub(chunk.start_ms);
            let rel_end_ms = effective_end.min(chunk.end_ms).saturating_sub(chunk.start_ms);

            let start_frame = ((rel_start_ms as f64 / chunk_dur as f64) * total_frames as f64)
                .floor() as usize;
            let end_frame = ((rel_end_ms as f64 / chunk_dur as f64) * total_frames as f64)
                .ceil() as usize;

            let sf = start_frame.min(total_frames);
            let ef = end_frame.min(total_frames);
            if ef > sf {
                let s_idx = sf * (CHANNELS as usize);
                let e_idx = ef * (CHANNELS as usize);
                out.extend_from_slice(&chunk.samples[s_idx..e_idx]);
            }
        }

        out
    }
}

/// Trims leading and trailing near-silence from interleaved stereo s16 PCM
/// while preserving a safety margin (`pad_ms`) on both ends so voice consonants aren't clipped.
pub fn trim_silence_stereo(
    samples: &[i16],
    sample_rate: u32,
    rms_threshold: f32,
    pad_ms: u32,
) -> (&[i16], bool) {
    let channels = CHANNELS as usize;
    let total_frames = samples.len() / channels;
    if total_frames == 0 {
        return (samples, false);
    }

    let window_frames = ((sample_rate as usize) * 20) / 1000; // 20ms windows
    if window_frames == 0 || total_frames <= window_frames * 2 {
        return (samples, false);
    }

    let mut first_active: Option<usize> = None;
    let mut last_active: Option<usize> = None;

    let mut frame = 0;
    while frame < total_frames {
        let end_frame = (frame + window_frames).min(total_frames);
        let mut sum_sq: f64 = 0.0;
        let count = (end_frame - frame) * channels;
        for s in &samples[frame * channels..end_frame * channels] {
            let norm = (*s as f64) / 32768.0;
            sum_sq += norm * norm;
        }
        let rms = (sum_sq / (count.max(1) as f64)).sqrt() as f32;
        if rms >= rms_threshold {
            if first_active.is_none() {
                first_active = Some(frame);
            }
            last_active = Some(end_frame);
        }
        frame += window_frames;
    }

    let (Some(start_f), Some(end_f)) = (first_active, last_active) else {
        return (samples, false);
    };

    let pad_frames = ((sample_rate as usize) * (pad_ms as usize)) / 1000;
    let padded_start = start_f.saturating_sub(pad_frames);
    let padded_end = (end_f + pad_frames).min(total_frames);

    if padded_start == 0 && padded_end == total_frames {
        return (samples, false);
    }

    (&samples[padded_start * channels..padded_end * channels], true)
}

/// Encodes interleaved s16le PCM into a standard RIFF/WAV container.
pub fn encode_wav_s16le(samples: &[i16], sample_rate: u32, channels: u16) -> Vec<u8> {
    let data_bytes = (samples.len() * BYTES_PER_SAMPLE) as u32;
    let riff_chunk_size = 36u32.saturating_add(data_bytes);
    let byte_rate = sample_rate * (channels as u32) * (BYTES_PER_SAMPLE as u32);
    let block_align = channels * (BYTES_PER_SAMPLE as u16);

    let mut buf = Vec::with_capacity(44 + data_bytes as usize);
    buf.extend_from_slice(b"RIFF");
    buf.extend_from_slice(&riff_chunk_size.to_le_bytes());
    buf.extend_from_slice(b"WAVE");
    buf.extend_from_slice(b"fmt ");
    buf.extend_from_slice(&16u32.to_le_bytes()); // PCM fmt chunk size
    buf.extend_from_slice(&1u16.to_le_bytes()); // AudioFormat = PCM
    buf.extend_from_slice(&channels.to_le_bytes());
    buf.extend_from_slice(&sample_rate.to_le_bytes());
    buf.extend_from_slice(&byte_rate.to_le_bytes());
    buf.extend_from_slice(&block_align.to_le_bytes());
    buf.extend_from_slice(&16u16.to_le_bytes()); // BitsPerSample
    buf.extend_from_slice(b"data");
    buf.extend_from_slice(&data_bytes.to_le_bytes());

    for &sample in samples {
        buf.extend_from_slice(&sample.to_le_bytes());
    }
    buf
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

struct AudioCaptureInner {
    running: bool,
    source: Option<String>,
    last_error: Option<String>,
    stop_tx: Option<watch::Sender<bool>>,
}

pub struct AudioCaptureManager {
    ring: Arc<Mutex<AudioRingBuffer>>,
    inner: Arc<Mutex<AudioCaptureInner>>,
}

impl AudioCaptureManager {
    pub fn new() -> Self {
        Self {
            ring: Arc::new(Mutex::new(AudioRingBuffer::new(RING_DURATION_SECS))),
            inner: Arc::new(Mutex::new(AudioCaptureInner {
                running: false,
                source: None,
                last_error: None,
                stop_tx: None,
            })),
        }
    }

    pub fn status(&self) -> AudioCaptureStatus {
        let buffered_secs = self
            .ring
            .lock()
            .map(|r| r.buffered_secs())
            .unwrap_or(0.0);
        let guard = self.inner.lock().unwrap();
        AudioCaptureStatus {
            running: guard.running,
            source: guard.source.clone(),
            buffered_secs: (buffered_secs * 10.0).round() / 10.0,
            sample_rate: SAMPLE_RATE,
            channels: CHANNELS,
            last_error: guard.last_error.clone(),
        }
    }

    pub fn stop(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(tx) = guard.stop_tx.take() {
                let _ = tx.send(true);
            }
            guard.running = false;
        }
    }

    pub fn start(&self, source: Option<String>) -> Result<AudioCaptureStatus, String> {
        self.stop();
        if let Ok(mut ring) = self.ring.lock() {
            ring.clear();
        }

        let clean_source = source
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && s != "auto");

        let (stop_tx, mut stop_rx) = watch::channel(false);
        {
            let mut guard = self.inner.lock().unwrap();
            guard.running = true;
            guard.source = clean_source.clone();
            guard.last_error = None;
            guard.stop_tx = Some(stop_tx);
        }

        let ring = self.ring.clone();
        let inner = self.inner.clone();
        let src_for_task = clean_source.clone();

        tauri::async_runtime::spawn(async move {
            let spawn_res = spawn_audio_process(src_for_task.as_deref());
            let mut child = match spawn_res {
                Ok(c) => c,
                Err(err) => {
                    if let Ok(mut g) = inner.lock() {
                        g.running = false;
                        g.last_error = Some(err);
                    }
                    return;
                }
            };

            let Some(mut stdout) = child.stdout.take() else {
                let _ = child.kill().await;
                if let Ok(mut g) = inner.lock() {
                    g.running = false;
                    g.last_error = Some("Audio capture process did not provide stdout".into());
                }
                return;
            };

            // Read ~50ms chunks (48000 * 0.05 * 4 bytes = 9600 bytes)
            let chunk_bytes = ((SAMPLE_RATE as usize) / 20) * BYTES_PER_FRAME;
            let mut buf = vec![0u8; chunk_bytes];
            let mut leftover: Vec<u8> = Vec::new();

            loop {
                tokio::select! {
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() {
                            break;
                        }
                    }
                    read_res = stdout.read(&mut buf) => {
                        match read_res {
                            Ok(0) => break,
                            Ok(n) => {
                                let end_ms = now_ms();
                                leftover.extend_from_slice(&buf[..n]);
                                let usable = (leftover.len() / BYTES_PER_FRAME) * BYTES_PER_FRAME;
                                if usable == 0 {
                                    continue;
                                }
                                let frames = usable / BYTES_PER_FRAME;
                                let dur_ms = ((frames as u64) * 1000) / (SAMPLE_RATE as u64);
                                let start_ms = end_ms.saturating_sub(dur_ms);

                                let mut samples = Vec::with_capacity(frames * (CHANNELS as usize));
                                for pair in leftover[..usable].chunks_exact(2) {
                                    samples.push(i16::from_le_bytes([pair[0], pair[1]]));
                                }
                                leftover.drain(..usable);

                                if let Ok(mut r) = ring.lock() {
                                    r.push(PcmChunk {
                                        start_ms,
                                        end_ms,
                                        samples,
                                    });
                                }
                            }
                            Err(err) => {
                                if let Ok(mut g) = inner.lock() {
                                    g.last_error = Some(format!("Audio stream read error: {err}"));
                                }
                                break;
                            }
                        }
                    }
                }
            }

            let _ = child.kill().await;
            let _ = child.wait().await;

            if let Ok(mut g) = inner.lock() {
                g.running = false;
            }
        });

        Ok(self.status())
    }

    pub fn extract_clip(
        &self,
        start_ms: u64,
        end_ms: u64,
        fallback_ms: u64,
        trim_silence: bool,
    ) -> Result<ExtractedAudioClip, String> {
        let raw_samples = {
            let guard = self.ring.lock().map_err(|_| "Audio ring lock poisoned")?;
            guard.extract_range(start_ms, end_ms, fallback_ms)
        };

        if raw_samples.is_empty() {
            return Err("Audio buffer is empty. Start audio capture before mining voice clips.".into());
        }

        let (final_samples, trimmed) = if trim_silence {
            trim_silence_stereo(&raw_samples, SAMPLE_RATE, 0.008, 100)
        } else {
            (raw_samples.as_slice(), false)
        };

        let frames = final_samples.len() / (CHANNELS as usize);
        let duration_sec = (frames as f64) / (SAMPLE_RATE as f64);
        let wav_bytes = encode_wav_s16le(final_samples, SAMPLE_RATE, CHANNELS);
        let audio_base64 = base64::engine::general_purpose::STANDARD.encode(&wav_bytes);

        Ok(ExtractedAudioClip {
            audio_base64,
            mime_type: "audio/wav".to_string(),
            duration_sec: (duration_sec * 100.0).round() / 100.0,
            trimmed,
        })
    }
}

fn spawn_audio_process(source: Option<&str>) -> Result<Child, String> {
    // Prefer `parec` (PipeWire PulseAudio compatibility) for exact `.monitor` sink capture,
    // falling back to `pw-record` raw PCM stream.
    let mut parec_cmd = Command::new("parec");
    parec_cmd
        .args([
            "--format=s16le",
            "--rate=48000",
            "--channels=2",
            "--latency-msec=40",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    if let Some(src) = source {
        parec_cmd.arg(format!("--device={src}"));
    } else if let Some(default_monitor) = detect_default_monitor_source() {
        parec_cmd.arg(format!("--device={default_monitor}"));
    }

    if let Ok(child) = parec_cmd.spawn() {
        return Ok(child);
    }

    // Fallback to pw-record outputting raw s16le to stdout
    let mut pw_cmd = Command::new("pw-record");
    pw_cmd
        .args([
            "--format=s16",
            "--rate=48000",
            "--channels=2",
            "--raw",
            "-",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(src) = source {
        pw_cmd.arg(format!("--target={src}"));
    }

    pw_cmd
        .spawn()
        .map_err(|e| format!("Failed to start parec/pw-record audio capture: {e}"))
}

fn detect_default_monitor_source() -> Option<String> {
    let out = std::process::Command::new("pactl")
        .args(["get-default-sink"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let sink = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if sink.is_empty() {
        None
    } else {
        Some(format!("{sink}.monitor"))
    }
}

pub fn list_audio_sources() -> Vec<AudioSourceInfo> {
    let mut sources = vec![AudioSourceInfo {
        id: "auto".to_string(),
        label: "Default Desktop Audio (Auto Monitor)".to_string(),
        kind: "monitor".to_string(),
    }];

    if let Ok(out) = std::process::Command::new("pactl")
        .args(["list", "short", "sources"])
        .output()
    {
        if out.status.success() {
            let stdout = String::from_utf8_lossy(&out.stdout);
            for line in stdout.lines() {
                let cols: Vec<&str> = line.split('\t').collect();
                if cols.len() >= 2 {
                    let name = cols[1].trim();
                    if name.ends_with(".monitor") {
                        sources.push(AudioSourceInfo {
                            id: name.to_string(),
                            label: format!("Monitor: {name}"),
                            kind: "monitor".to_string(),
                        });
                    }
                }
            }
        }
    }

    sources
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ring_buffer_slices_timestamped_range_and_respects_capacity() {
        let mut ring = AudioRingBuffer::new(2); // 2 seconds max
        // Push 3 chunks of 1 second each (so chunk 0 gets evicted!)
        for sec in 0..3u64 {
            let val = (sec as i16 + 1) * 1000;
            ring.push(PcmChunk {
                start_ms: sec * 1000,
                end_ms: (sec + 1) * 1000,
                samples: vec![val; (SAMPLE_RATE as usize) * 2],
            });
        }
        assert!((ring.buffered_secs() - 2.0).abs() < 0.01);

        // Extract [1500ms, 2500ms] => 0.5s of chunk 1 (val=2000) + 0.5s of chunk 2 (val=3000)
        let sliced = ring.extract_range(1500, 2500, 1000);
        assert_eq!(sliced.len(), (SAMPLE_RATE as usize) * 2);
        assert_eq!(sliced[0], 2000);
        assert_eq!(sliced[sliced.len() - 1], 3000);
    }

    #[test]
    fn silence_trimmer_removes_outer_zeros_with_padding() {
        let frames_per_sec = SAMPLE_RATE as usize;
        // 1s silence + 0.5s tone + 1s silence
        let mut samples = vec![0i16; frames_per_sec * 2];
        samples.extend(vec![12_000i16; (frames_per_sec / 2) * 2]);
        samples.extend(vec![0i16; frames_per_sec * 2]);

        let (trimmed, did_trim) = trim_silence_stereo(&samples, SAMPLE_RATE, 0.01, 50);
        assert!(did_trim);
        let trimmed_secs = (trimmed.len() / 2) as f64 / SAMPLE_RATE as f64;
        // Expect ~0.5s + 2*0.05s = ~0.6s (well below original 2.5s)
        assert!(trimmed_secs >= 0.55 && trimmed_secs <= 0.75, "got {trimmed_secs}s");
    }

    #[test]
    fn wav_encoder_emits_valid_riff_header() {
        let pcm = vec![100i16, -100, 200, -200];
        let wav = encode_wav_s16le(&pcm, 48_000, 2);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(&wav[12..16], b"fmt ");
        assert_eq!(&wav[36..40], b"data");
        assert_eq!(wav.len(), 44 + pcm.len() * 2);
    }
}
