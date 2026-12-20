# MISTRAL.md

## Project: Remmin

Remmin is a local-first notes, calendar and drawing web app. All data is stored in the
browser (IndexedDB), no server or account required. GitHub / a server can keep a synced copy.
Plain HTML/CSS/JS — no build step, no npm. Open `index.html` to run.

### Key files
- `app.js` — the entire application logic (~26k lines)
- `index.html` — markup and settings UI
- `style.css` — all styling
- `i18n.js` — translations (8 languages)
- `piper-tts.js` — Piper TTS wrapper module
- `vendor/piper/` — vendored Piper TTS runtime (~100MB: WASM, ONNX runtime, phonemizer)
- `lang/` — language files

### AI / TTS / STT architecture
- **STT (speech-to-text)**: OpenAI (`gpt-4o-mini-transcribe`, `whisper-1`) and
  Mistral Voxtral (`voxtral-mini-latest`). Configured in AI settings (Dictate tab).
- **TTS (text-to-speech)**: three options in the read-aloud bar:
  - `browser` — built-in speechSynthesis (free, offline)
  - `ai` — OpenAI TTS API (`gpt-4o-mini-tts`, `tts-1`) — Mistral has no TTS API
  - `piper` — local neural TTS via Piper WASM (vendored, works offline after first
    voice model download from HuggingFace, cached in browser OPFS)
- **Dictate**: voice commands → STT → chat model → JSON actions. Providers: OpenAI / Mistral.

### Piper TTS notes
- Requires WebAssembly SIMD. Check via `readPiperOk()` in app.js.
- Voice models (60-100MB each) download from HuggingFace on first use.
- ONNX runtime WASM files are vendored locally in `vendor/piper/` for offline use.
- Import map in `index.html` maps `onnxruntime-web` to the local ESM build.
- `ONNX_BASE` and `WASM_BASE` in `vendor/piper/piper-tts-web.js` point to local paths.

### UI language rule (IMPORTANT)
- **All UI text in `index.html` and `app.js` must be in English.** The site has an
  i18n system (`i18n.js`, 8 languages) that translates UI text based on the user's
  language preference. Never hardcode Dutch (or any other language) in the UI —
  the conversation language is irrelevant to the code language.
- New UI strings go in English; translations are handled via the i18n system.

### Transcribe (meeting recording)
- Records in 2-minute pieces, transcribes per speaker (diarization).
- OpenAI: `gpt-4o-transcribe-diarize` with voice references.
- Mistral: Voxtral with diarize (speakers numbered per piece).
- "Copy speech only" button copies text without timestamps/speaker labels.

## Na elke taak: commit-tekst

Sluit elke uitgevoerde taak af met een kort blok dat ik direct als commit-tekst kan gebruiken:

- **in het Engels**, ook als het gesprek in het Nederlands is;
- een eerste regel van maximaal ~60 tekens: wat er veranderd is;
- daarna een lege regel en **maximaal 3–4 korte punten** (één regel per punt) met de belangrijkste wijzigingen;
- in een codeblok, zodat ik het in één keer kan kopiëren.

Voorbeeld:

```
Projects: add pictures, video and audio to items

- New + Add button on items, same menu as Text/Collage/Draw
- Media shows inside the card; ✕ removes it while editing
```
