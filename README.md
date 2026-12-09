# Lockin — Zero-Cloud-Bill Local AI Focus Blocker

Lockin is a Manifest V3 Chrome extension that dynamically blocks distracting websites while allowing work-related pages during timed focus sessions—using **100% local on-device AI** with **$0 cloud API costs**.

## Key Features

- **Dynamic Work vs. Distraction Blocking (Zero Cloud Bill)**:
  - **Tier 0 (Rule Guard & Cache)**: Instant allow for browser/local URLs, SSO/auth domains, your custom Always-Allow work list, and session false-positive overrides; instant block for your Always-Block list.
  - **Tier 1 (Local Smart Classifier)**: Built-in semantic + heuristic classifier that scores each page's URL, title, headings, and snippet against your active session tasks (e.g., allowing a React tutorial on YouTube while blocking YouTube Shorts or unrelated gaming streams). Works immediately with 0 MB extra download.
  - **Tier 2 (On-Device Local LLM)**:
    - **Chrome Built-in AI (Gemini Nano)** via the `LanguageModel` Prompt API (runs locally inside Chrome for $0).
    - **Optional Local Ollama** (`http://localhost:11434`) fallback if you prefer running local models like `llama3.2:1b`.
- **Pomodoro Mode (Temporary Unblock on Scheduled Breaks)**:
  - Choose between **Single Focus** or **Pomodoro** (configurable focus minutes, short/long break minutes, and rounds, plus presets like `25/5 × 4`).
  - Website blocking **temporarily unblocks automatically** during scheduled Pomodoro breaks and **automatically re-engages** (scanning open tabs) when the next focus round begins.
  - You can end a break early to resume focus immediately, but you cannot snooze, pause, or trigger breaks early during focus time.
- **Mandatory Pre-Session To-Do List**:
  - You must define at least **1 active To-Do task** before the **Start Focus Session** button unlocks. Your tasks also guide the local AI classifier.
- **No Snooze — Emergency Complete Stop Only**:
  - No snooze or pause button exists anywhere. To end a session early for an emergency, you must open the emergency stop flow and type `STOP` to confirm—ending the session completely with no streak credit.
- **Daily Streak System**:
  - Completing a full focus session updates your daily streak, longest streak, milestones (`1d`, `3d`, `7d`, `14d`, `30d`), and 7-day / 14-day activity history.

## Load in Chrome (Developer Mode)

1. Open `chrome://extensions` in Google Chrome.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select this directory (`/home/khanh/.gemini/antigravity/scratch/lockin`).
4. Pin **Lockin** to your toolbar.

## Optional: Enable Chrome Built-in Gemini Nano

If Gemini Nano is not yet enabled on your Chrome installation:
1. Open `chrome://flags/#optimization-guide-on-device-model` → set to **Enabled BypassPerfRequirement**.
2. Open `chrome://flags/#prompt-api-for-gemini-nano` → set to **Enabled**.
3. Relaunch Chrome, open Lockin's **Settings** (gear icon), and click **Download / Initialize Gemini Nano**.

## Running Unit Tests

```bash
npm test
```
