<div align="center">
  <img src="docs/media/logo.png" alt="KotoStream Logo" width="84" height="84" />
  <h1>KotoStream</h1>
  <p>
    <strong>Migaku-inspired Japanese immersion extension for Chrome &amp; Chromium</strong><br />
    Interactive Japanese subtitles, Jimaku auto-matching, silent 4x AI subtitle pre-scanning via OpenRouter, and 1-click AnkiConnect sentence mining with studio-quality 48 kHz stereo audio clips.
  </p>

  <p>
    <img src="https://img.shields.io/badge/Chrome-Manifest%20V3-4f46e5?style=flat-square&logo=googlechrome&logoColor=white" alt="Chrome Manifest V3" />
    <img src="https://img.shields.io/badge/TypeScript-5.7-3178c6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
    <img src="https://img.shields.io/badge/React-19-0ea5e9?style=flat-square&logo=react&logoColor=white" alt="React 19" />
    <img src="https://img.shields.io/badge/Works%20on-Prime%20Video%20%7C%20YouTube%20%7C%20Netflix-7c3aed?style=flat-square" alt="Prime Video, YouTube, Netflix" />
    <img src="https://img.shields.io/badge/AnkiConnect-Ready-10b981?style=flat-square" alt="AnkiConnect Ready" />
  </p>

  <p>
    <a href="#live-demos">Demos</a> •
    <a href="#screenshots">Screenshots</a> •
    <a href="#features">Features</a> •
    <a href="#keyboard-shortcuts">Shortcuts</a> •
    <a href="#quick-start">Quick Start</a> •
    <a href="#development">Development</a>
  </p>

  <br />
  <img src="docs/media/demo-mining.gif" alt="KotoStream live demo: hover word lookup, auto-pause, status tracking, and 1-click AnkiConnect card mining" width="100%" />
  <p><em>Hover any word to auto-pause and inspect definitions, update your vocabulary status, and mine a complete Anki card with video screenshot, 48 kHz stereo audio, and AI translation in one click.</em></p>
</div>

---

## Live Demos

### Instant Dictionary Lookup & 1-Click Anki Mining
Hovering over any tokenized word in the Shadow DOM overlay automatically pauses playback, shows MeCab-aligned readings, JLPT/common tags, and JMdict definitions, and opens the **Card Creator** pre-filled with a clean DRM-safe video frame, bit-exact 48 kHz stereo sentence audio, and context-aware AI translation.

### Smart Furigana Cycling & Subtitle Browser Sidebar
Cycle Furigana live between **Smart** (only on Unknown & Learning words), **All**, and **Off**, or open the **Migaku-style Subtitle Browser Sidebar** to browse past and upcoming episode lines, look up words directly inside the transcript, and click any timestamp to seek immediately.

<p align="center">
  <img src="docs/media/demo-furigana-sidebar.gif" alt="KotoStream demo: cycling Smart/All/Off furigana and browsing episode subtitles in the sidebar" width="100%" />
</p>

---

## Screenshots

### Interactive Subtitle Overlay, Dictionary Popover & Transcript Sidebar
MeCab (`@sglkc/kuromoji` IPADIC) morphological tokenization with per-kanji furigana, color-coded vocabulary underlines (`Unknown`, `Learning`, `Known`), per-episode timing sync (`±0.5s`), and live playhead follow in the transcript sidebar.

<p align="center">
  <img src="docs/media/overlay-popover.png" alt="KotoStream interactive Japanese subtitle overlay with dictionary popover and subtitle browser sidebar" width="100%" />
</p>

### Migaku-Style Card Creator & Live Anki Field Preview
Preview every Anki field side-by-side (including ruby HTML furigana, highlighted target word, clean video screenshot, and 48 kHz stereo WAV sentence audio) before sending straight to **AnkiConnect**.

<p align="center">
  <img src="docs/media/card-creator.png" alt="KotoStream Card Creator modal with live Anki field preview and video screenshot" width="100%" />
</p>

### Toolbar Popup — Jimaku Auto-Match & Silent 4x AI Pre-Scan
Auto-detects the show and episode on Prime Video, YouTube, and Netflix to pull `.srt` / `.ass` / `.vtt` Japanese subtitles from **Jimaku.cc** — or silently pre-scans unsubtitled videos at **4x speed** via **OpenRouter** (`openai/whisper-large-v3-turbo` on Groq, `microsoft/mai-transcribe-2`, `elevenlabs/scribe-v2`) while maintaining a 60-second stereo sentence audio ring buffer.

<p align="center">
  <img src="docs/media/extension-popup.png" alt="KotoStream extension popup showing Jimaku auto-matched subtitles and silent 4x AI pre-scan progress" width="88%" />
</p>

### Immersion Dashboard

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>Vocabulary Mastery &amp; Mined Cards Gallery</strong><br />
      <sub>Track Known/Learning/Ignored words, replay mined 48 kHz audio clips, inspect screenshots, export TSV, or drag-and-drop Migaku word exports.</sub>
      <br /><br />
      <img src="docs/media/dashboard-vocab.png" alt="KotoStream Vocab and Mined Cards Dashboard" width="100%" />
    </td>
    <td width="50%" valign="top">
      <strong>Interactive Japanese Playground</strong><br />
      <sub>Test tokenization, verb/adjective deconjugation, dictionary lookups, AI sentence translation, and Migaku Anki field previews anytime.</sub>
      <br /><br />
      <img src="docs/media/dashboard-playground.png" alt="KotoStream Interactive Japanese Immersion Playground" width="100%" />
    </td>
  </tr>
</table>

<details>
  <summary><strong>Preview Settings &amp; AnkiConnect Configuration</strong></summary>
  <br />
  <img src="docs/media/dashboard-settings.png" alt="KotoStream Settings and AnkiConnect configuration screen" width="100%" />
</details>

---

## Features

- **Automatic Japanese Subtitles (Jimaku.cc & Local Files)**
  Auto-detects the show and episode on **Amazon Prime Video**, **YouTube**, and **Netflix** to fetch `.srt` / `.ass` / `.vtt` Japanese subtitles from Jimaku.cc, with per-episode timing sync (`±0.5s`) and a persistent Subtitle Library.
- **DRM-Safe AI Subtitle Pre-Scan & Sentence Audio Buffer**
  Uses Chrome MV3 `tabCapture` + an Offscreen Audio Document with a 60-second native 48 kHz stereo PCM ring buffer and silent 4x episode pre-scanning via **OpenRouter** (`openai/whisper-large-v3-turbo` routed to Groq, `microsoft/mai-transcribe-2`, `elevenlabs/scribe-v2`, etc.) with Japanese hallucination filtering.
- **Interactive Japanese Subtitles (Shadow DOM Overlay)**
  - MeCab (`@sglkc/kuromoji` IPADIC) morphological tokenization with compound expression detection and verb/adjective deconjugation.
  - Per-kanji **Furigana** (`Smart: Unknown & Learning only`, `All`, or `Off`), persisted across sessions.
  - Color-coded vocabulary status underlines (`Unknown`, `Learning`, `Known`, `Ignored`).
  - Instant hover/click **Dictionary Popover** (bundled core JP-EN dictionary + full JMdict lookup via Jisho.org with local caching and prefetching).
  - **Auto-pause on hover** and auto-resume on leave.
  - **Migaku-style Subtitle Browser Sidebar** with live playhead follow, line filtering, click-to-seek, and hover lookups on every line.
- **Vocabulary Tracker & Migaku Import**
  Track `Known`, `Learning`, `Ignored`, and `Unknown` words across sessions, with automatic drag-and-drop import for Migaku word exports (`.json`, `.csv`, `.tsv`, `.txt`, `.gz`, `.zip`).
- **AnkiConnect Sentence Mining & Card Creator**
  Live Card Creator modal with side-by-side Anki field preview, context-aware sentence translation (OpenRouter AI or free Google Translate), clean DRM-safe video screenshots (WebP/JPEG/PNG), and bit-exact 48 kHz stereo WAV sentence audio clips — plus TSV export.
- **Interactive Playground**
  Test tokenization, deconjugation, dictionary lookup, translation, and Anki field previews directly inside the dashboard.

---

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| <kbd>Alt</kbd> + <kbd>F</kbd> | Cycle Furigana mode (`Smart` → `All` → `Off`) |
| <kbd>Alt</kbd> + <kbd>S</kbd> | Toggle Subtitle Browser sidebar |
| <kbd>Alt</kbd> + <kbd>H</kbd> | Collapse / expand floating toolbar |
| <kbd>Alt</kbd> + <kbd>R</kbd> | Replay current subtitle line |
| <kbd>Alt</kbd> + <kbd>[</kbd> / <kbd>Alt</kbd> + <kbd>]</kbd> | Jump to previous / next subtitle cue |
| <kbd>Esc</kbd> | Close open dictionary popover or Card Creator modal |

---

## Quick Start

### 1. Install & Build

```bash
npm install
npm run build
```

This produces a ready-to-load Manifest V3 Chrome extension in `dist/`.

### 2. Load into Chrome / Brave / Edge

1. Open `chrome://extensions`
2. Enable **Developer mode** (top-right)
3. Click **Load unpacked** and select the `dist/` folder

### 3. Configure Jimaku & OpenRouter

1. Click the **KotoStream** icon in your browser toolbar → **Settings**
2. Add your free **Jimaku.cc** API key (from `jimaku.cc/account`) for instant anime/drama subtitles.
3. Add your **OpenRouter** API key for AI subtitle pre-scanning and context-aware sentence translations, then click **Save All Settings**.

### 4. Connect Anki

1. Install the [AnkiConnect](https://ankiweb.net/shared/info/2055492159) add-on in Anki (code `2055492159`) and keep Anki open.
2. In KotoStream **Settings & Anki**, click **Test Connection & Load Decks**, pick your Deck, Note Type, and Field Mapping (Migaku or Basic presets included), and enable **Auto-send mined cards to AnkiConnect**.

---

## Development

```bash
npm run typecheck   # TypeScript strict check
npm test            # Run Vitest unit tests
npm run build       # Build extension to dist/
```
