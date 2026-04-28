# OpenAI Codex Usage Monitor

Local dashboard for monitoring OpenAI Codex token usage, credit estimates, rate-limit windows, and active sessions.

It reads only local Codex files:

- `~/.codex/sessions/**/*.jsonl`
- `~/.codex/session_index.jsonl`

No API key, no external service, no telemetry, and no database.

## Features

- Live dashboard with today's tokens, estimated Codex credits, cache hit rate, and current rate-limit windows.
- 7-day activity chart, model/project breakdowns, and recent token events.
- Sessions table with title, project path, model, context window usage, tokens, estimated credits, and last activity.
- Server-Sent Events for near real-time updates while Codex writes new `token_count` events.
- FR/EN language toggle persisted in `localStorage`.

## Pricing Notes

Credit estimates use OpenAI's Codex token-based rate card from the Help Center. The monitor treats cached input as the subset reported by Codex and estimates:

```text
credits = ((input - cached) * input_rate + cached * cached_rate + output * output_rate) / 1_000_000
```

If a model is not in the embedded rate card, the dashboard still shows tokens and rate limits but leaves credit estimates at zero for that model. Fast mode multipliers are not applied because current local session logs do not expose a reliable fast-mode flag.

## Usage

```bash
cd monitor-codex
npm start
```

Then open `http://localhost:3334`.

Set `PORT=3335` if `3334` is already used.

## Compatibility

Requires Node.js 18 or newer. Paths use Node.js built-ins and should work on macOS, Linux, and Windows when Codex writes logs under the standard home directory.
