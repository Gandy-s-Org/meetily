# Meetily — Architecture Orientation

> A fast on-ramp for new contributors. Read this, then dive into the files it cites.
> Every claim below is grounded in a real `path:line` (relative to the repo root).

## Scope: which app is real

**The supported app is the Tauri desktop app under `frontend/`** — Rust core (`frontend/src-tauri/`) + Next.js UI (`frontend/src/`).

- **`backend/` (Python/FastAPI, Docker, standalone whisper-server) is ARCHIVED and UNSUPPORTED.** This is stated by the repo itself in `CLAUDE.md` ("Legacy Backend Archive … Do not use them for current development, new installs, production deployments, or issue triage"). Do not read it to understand the live app. The app has **no separate API service** — its API surface is Tauri commands + events.
- Tech stack: Tauri 2.x (Rust) + Next.js 14 / React 18; audio via `cpal` + macOS Core Audio; transcription via `whisper-rs` **and** ONNX Parakeet; summarization via Ollama / Claude / Groq / OpenAI / OpenRouter / a bundled local `llama-helper`.

### ⚠️ Dead code that will confuse you (verified orphaned — not compiled)

| Path | Status | Evidence |
|---|---|---|
| `frontend/src-tauri/src/audio_v2/` | **Dead.** An abandoned "modern audio system" rewrite, mostly Phase 2/3/4 TODO stubs (`audio_v2/lib.rs:94-109`). | No `mod audio_v2` and zero `audio_v2::` refs anywhere in `src/`. The real audio features it planned already ship in `audio/`. |
| `frontend/src-tauri/src/audio/stt.rs` | **Dead.** Vestigial [screenpipe](https://github.com/mediar-ai/screenpipe) code; imports crates/modules this project doesn't have (`crate::deepgram`, `crate::whisper`…, `stt.rs:1-18`). | Not declared in `audio/mod.rs`; zero `stt::` references. The real audio→STT bridge is `audio/transcription/worker.rs`. |
| `frontend/src-tauri/src/lib_old_complex.rs` | **Dead.** Old entry point. | Not referenced by any `mod`. Its `emit("transcription-complete")` / `emit("chunk-drop-warning")` sites are NOT live (see "latent events" below). |

**Live entry point:** `src-tauri/src/main.rs:15` → `app_lib::run()` → `src-tauri/src/lib.rs:390`.

---

## One meeting, end to end

```
   ┌── microphone (cpal) ──┐        ┌─ Path A: pre-mixed full recording ─→ WAV on disk
 🎙  device capture         │  mix   │        recording_sender_for_mixed → RecordingSaver
   └── system audio ───────┴──────► │──┤
       (macOS Core Audio tap /       │  └─ Path B: VAD-filtered speech ─→ transcription
        cpal loopback elsewhere)     │         vad_processor → transcription_sender
                                     ▼
                          AudioPipeline::run (mix once, then split)
                                     │  Path B only:
                                     ▼
                    Transcription worker pool  (Parakeet=default | Whisper)
                                     │  app.emit("transcript-update")
                        ┌────────────┴─────────────┐
                        ▼                          ▼
              Next.js UI (live captions)   Rust listener → SQLite `transcripts`
                        │
              user clicks Summarize → invoke("api_process_transcript")
                        ▼
        summary/ orchestrator → provider dispatch (Ollama/Claude/Groq/OpenAI/…)
                        ▼
              SQLite `summary_processes.result` (JSON markdown)  → UI polls api_get_summary
```

### 1. Record & capture — `frontend/src-tauri/src/audio/`
- Device discovery: `audio/devices/discovery.rs:9` (`list_audio_devices`), mic default `audio/devices/microphone.rs:8`, output default `audio/devices/speakers.rs:8`. Library is **`cpal`**; on macOS system audio uses a **Core Audio process-tap** (`cidre`) instead — `audio/capture/core_audio.rs:88-102`.
- Capture start: `AudioStreamManager::start_streams` (`audio/stream.rs:375`) builds a mic stream (always cpal, `stream.rs:106`) and a system stream (Core Audio on macOS `stream.rs:145`, cpal loopback elsewhere). Callbacks feed `AudioCapture::process_audio_data` (`audio/pipeline.rs:386`), which resamples to 48 kHz and (mic only) applies high-pass + optional RNNoise + EBU-R128 normalization.
- **`pipeline.rs` mixes once, then splits into two parallel paths** — driven by the single task `AudioPipeline::run` (`audio/pipeline.rs:767`). Both consume the *same* mixed window (`mix_window`, `pipeline.rs:154`, called at `:826`):
  - **Path A — pre-mixed full recording:** mixed audio → `recording_sender_for_mixed` (`pipeline.rs:696`, sent at `:869`) → `RecordingSaver` (`audio/recording_saver.rs:140/181/358`) → WAV file. No VAD gating.
  - **Path B — VAD-filtered transcription:** mixed audio → `vad_processor.process_audio` (`pipeline.rs:684/835`, VAD = Voice Activity Detection, impl in `audio/vad.rs`) → speech-only segments re-tagged to 16 kHz → `transcription_sender` (`pipeline.rs:682`, sent at `:852`). This is the ~70% Whisper-load reduction.

### 2. Transcribe — `frontend/src-tauri/src/audio/transcription/` + engines
- The audio→STT bridge is `audio/transcription/worker.rs` (NOT `audio/stt.rs`). `start_transcription_task` (`worker.rs:45`, started from `audio/recording_commands.rs:254`) consumes VAD speech chunks, resamples to 16 kHz mono (`worker.rs:414`), and dispatches per engine in `transcribe_chunk_with_provider` (`worker.rs:408`).
- Engine selection: `audio/transcription/engine.rs:149` (`get_or_init_transcription_engine`). **Default = Parakeet** (`engine.rs:167-187`); `localWhisper` uses Whisper.
  - **Whisper** = `whisper-rs`/whisper.cpp, `WhisperEngine` (`whisper_engine/whisper_engine.rs:36`); model loaded at `:313`, downloaded from HuggingFace `ggerganov/whisper.cpp`. GPU backend (Metal/CUDA/Vulkan/CPU) chosen in `whisper_engine/acceleration.rs:13`.
  - **Parakeet** = NVIDIA Parakeet-TDT via ONNX Runtime (`ort`), `ParakeetEngine` (`parakeet_engine/parakeet_engine.rs:114`), 3 ONNX sessions in `parakeet_engine/model.rs:46`. **CPU-only** (`model.rs:92`).
- Output: each chunk → `app.emit("transcript-update", …)` at `worker.rs:222` (payload struct `worker.rs:26-39`: text, timestamps, `is_partial`, `confidence`, `sequence_id`).

### 3. Summarize / LLM — `frontend/src-tauri/src/summary/` (+ provider dirs)
- **`summary/` is the orchestrator, not the provider dirs.** The dirs `ollama/ anthropic/ groq/ openai/ openrouter/` only expose *model-list* commands (e.g. `get_ollama_models` `ollama/ollama.rs:97`). The real chat dispatch is centralized in `summary/llm_client.rs:113` (`generate_summary`), routing by `enum LLMProvider` (`llm_client.rs:68`).
- Prompt building / chunking / templates: `summary/processor.rs:323` (`generate_meeting_summary`). Top-level driver: `summary/service.rs:294` (`process_transcript_background`). Providers: OpenAI, Claude, Groq, OpenRouter (cloud); Ollama + bundled `llama-helper` sidecar (local, `summary/summary_engine/`); CustomOpenAI. `api/` is **not** a provider abstraction — it's meeting/settings persistence commands (`api/api.rs`).
- Entry command: `api_process_transcript` (`summary/commands.rs:326`) — spawns a background task and returns a `process_id`; the UI polls `api_get_summary` (`summary/commands.rs:230`). Output is structured markdown JSON in `summary_processes.result`.

### 4. Persist — `frontend/src-tauri/src/database/`
- **SQLite via `sqlx`** (`database/manager.rs:1/33`). DB file: `<app_data_dir>/meeting_minutes.sqlite` (`manager.rs:56`; macOS ≈ `~/Library/Application Support/<bundle-id>/`). Schema = embedded migrations, `sqlx::migrate!("./migrations")` (`manager.rs:35`); base tables in `migrations/20250916100000_initial_schema.sql`.
- Core tables: `meetings`, `transcripts` (one row per segment, with `audio_start/end_time` for playback sync), `transcript_chunks` (full text + chunking params for summarization), `summary_processes` (`result` JSON + status), `settings` / `transcript_settings`.
- Repositories: `database/repositories/{meeting,transcript,summary,transcript_chunk,setting}.rs`. Segments are written by `TranscriptsRepository::save_transcript` (`transcript.rs:13`). Note: the **audio WAV is a file on disk**, not a DB blob — only the meeting's `folder_path` is stored.
- Meeting CRUD commands live in `api/api.rs` (e.g. `api_get_meetings`, `api_save_transcript`), not in `database/` (which exposes only DB-lifecycle commands, `database/commands.rs`).

### 5. Frontend ↔ Rust bridge — `frontend/src/`
- Rust registers ~200 commands in one `tauri::generate_handler![…]` block: **`src-tauri/src/lib.rs:526-751`**. Module decls at `lib.rs:38-56` (`parakeet_engine` at `:51`; **`audio_v2` absent**).
- The UI talks to Rust through two services: `src/services/recordingService.ts` and `src/services/transcriptService.ts` (both wrap `@tauri-apps/api` `invoke`/`listen`). The live transcript stream is consumed in `src/contexts/TranscriptContext.tsx:288`. Meeting-detail hooks (`src/hooks/meeting-details/`) call the `api_*` commands directly.

#### Key names to know (verified both sides)

| Action | Command / event | Frontend (`frontend/src/…`) | Rust (`frontend/src-tauri/src/…`) |
|---|---|---|---|
| **Start recording** (real UI path) | `start_recording_with_devices_and_meeting` | `services/recordingService.ts:74`; driven by `hooks/useRecordingStart.ts:119` | cmd `lib.rs:307`, registered `lib.rs:600` |
| Start recording (basic variant) | `start_recording` | `services/recordingService.ts:59` | cmd `lib.rs:84`, registered `lib.rs:527` |
| **Stop recording** | `stop_recording` | `components/RecordingControls.tsx:149` (wrapper `services/recordingService.ts:87`) | cmd `lib.rs:145`, registered `lib.rs:528` |
| **Streaming transcripts** (event) | `transcript-update` | `services/transcriptService.ts:57` → `contexts/TranscriptContext.tsx:288` | emitted `audio/transcription/worker.rs:222` |
| Summarize a meeting | `api_process_transcript` | `hooks/meeting-details/useSummaryGeneration.ts:150` | cmd `summary/commands.rs:326`, registered `lib.rs:661` |
| Recording lifecycle (events) | `recording-started` / `recording-stopped` | `services/recordingService.ts:116/125` | `audio/recording_commands.rs:294 / 883` |
| Speech detected (VAD, event) | `speech-detected` | `services/recordingService.ts:165` | `audio/transcription/worker.rs:184` |

> **Latent/legacy events** (frontend listens, but the live build never emits — emitters only in dead `lib_old_complex.rs`): `transcription-complete` (`transcriptService.ts:68`), `chunk-drop-warning`, `transcript-error`. The live error event is `transcription-error` (`audio/recording_commands.rs:99`). Don't expect the first three to fire.

---

## "Where do I look for X?"

| I want to… | Look at |
|---|---|
| See every Tauri command the UI can call | `frontend/src-tauri/src/lib.rs:526-751` (the `generate_handler!` list) |
| Change device discovery / capture | `frontend/src-tauri/src/audio/devices/`, `audio/stream.rs`, `audio/capture/core_audio.rs` (macOS) |
| Understand the record-vs-transcribe split | `frontend/src-tauri/src/audio/pipeline.rs` (`run` @767; Path A @869, Path B @852) |
| Touch VAD behavior | `frontend/src-tauri/src/audio/vad.rs` |
| Change how audio becomes text | `frontend/src-tauri/src/audio/transcription/worker.rs` + `engine.rs` |
| Add/adjust an STT engine | `frontend/src-tauri/src/whisper_engine/` or `parakeet_engine/` |
| Change summary prompts / templates | `frontend/src-tauri/src/summary/processor.rs`, `summary/templates/` |
| Add/adjust an LLM provider | `frontend/src-tauri/src/summary/llm_client.rs` (dispatch) + the provider dir (model list) |
| Change the DB schema | add a file in `frontend/src-tauri/migrations/` (+ update models/repos in `src/database/`) |
| Trace a meeting's stored data | `frontend/src-tauri/src/database/repositories/` |
| Wire a new frontend→Rust call | register in `lib.rs`, then call via a service in `frontend/src/services/` |
| Subscribe to a live event in the UI | `frontend/src/services/transcriptService.ts` / `recordingService.ts` (they wrap `listen(...)`) |

## Gotchas worth knowing early
- **Two STT engines coexist; Parakeet is the default**, Whisper is opt-in (`localWhisper`). Parakeet runs CPU-only despite performance claims in its module docstring (`parakeet_engine/model.rs:92`).
- **`transcript-update` fans out to two consumers:** the Next.js UI *and* an internal Rust listener (`audio/recording_commands.rs:265`) that persists each segment to SQLite. The transcription worker itself never writes the DB.
- The audio-mixer window comment says "50ms" but the code sets 600 ms (`audio/pipeline.rs:28`) — comment/code mismatch, not a doc error.
