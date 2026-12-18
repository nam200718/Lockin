# Lockin

Lockin is a Manifest V3 Chrome extension that dynamically blocks distracting websites while allowing work and study pages during timed focus sessions.

## Features

- **Dynamic AI Website Filtering**:
  - **OpenRouter (Decider v1.3)** works out of the box with no setup required, or you can supply your own OpenRouter API key in Settings.
  - **On-device AI** (Chrome built-in Gemini Nano + local heuristic scorer) is available as a private local option in Settings.
  - **Instant Rule Layer** enforces your custom Always-Allow and Always-Block lists at the network layer with zero delay.
- **Mandatory Pre-Session To-Do List**:
  - You must have at least one active To-Do task before starting a session. Your active tasks guide the AI classifier.
- **Pomodoro Mode**:
  - Choose between **Single Focus** and **Pomodoro** (configurable rounds, focus length, short breaks, and long breaks).
  - Sites automatically unblock during scheduled breaks and re-engage when the next focus round starts.
- **No Snooze**:
  - No snooze or pause button exists. Stopping early requires typing `STOP` in the emergency stop flow and awards no streak credit.
- **Streaks, Badges, and Leaderboard**:
  - Completing sessions builds your daily streak and unlocks 6 streak badges (`Spark`, `Stride`, `Compass`, `Bastion`, `Prism`, `Crown`).
  - Opt into the **Leaderboard** with a public handle to compare focus time, streaks, and badges. Export your **Recovery Key** in Settings to restore your handle across devices.

## Privacy

- Your browsing URLs, page titles, To-Do tasks, and optional personal OpenRouter API key never leave your browser except when classifying a page via the selected AI provider.
- Cloud AI requests automatically strip URL tokens and opaque IDs, redact PII (emails, phone numbers, payment cards, SSNs, and API tokens), and omit page text, headings, and titles on sensitive pages (password forms, banking, payments, health portals, and webmail).
- The leaderboard only receives your chosen handle, cryptographic device ID, session mode, duration, and completion date. Browsing history and task text are never sent to the leaderboard.

## Load in Chrome

1. Download or clone this repository and unzip it if needed.
2. Open `chrome://extensions` in Google Chrome.
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the root `lockin` folder (the folder containing `manifest.json`).
5. Pin **Lockin** to your Chrome toolbar.

## Running Tests

```bash
npm test
```
