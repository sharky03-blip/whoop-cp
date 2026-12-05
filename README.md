# WHOOP MCP

Connects my WHOOP data to Claude through the [Model Context Protocol](https://modelcontextprotocol.io), so I can ask things like *"how did my HRV trend this month?"* and get answers from my real numbers. It also powers a daily morning health brief from Claude Duet, which acts as my recovery and training coach.

Built with Claude in one afternoon (December 2026).

## Why

WHOOP's in-app coach only knows WHOOP. Once the data is in Claude, it can sit next to everything else: my calendar, my training plan, my goals. And a proactive agent can message me first, so I don't have to open another app.

## What it can see

Read-only access to the official [WHOOP Developer API v2](https://developer.whoop.com/api/):

| Tool | Returns |
|---|---|
| `get_today` | Today's recovery, last night's sleep, strain and steps so far |
| `get_recovery` | Daily recovery %, HRV, resting HR, SpO2, skin temp |
| `get_sleep` | Hours asleep, light/deep/REM, performance, consistency, sleep debt |
| `get_strain` | Day strain, calories, steps, heart rate |
| `get_workouts` | Sport, duration, strain, heart rate zones, distance |
| `get_trends` | Averages, ranges and direction over any period, green/red day counts |
| `get_profile` | Name, height, weight, max HR |

Not available through WHOOP's API: VO2 max, raw heart-rate streams, Journal, stress monitor.

## Two versions

### `laptop/`: local server (Python)
Runs on your own computer over stdio and plugs into Claude Desktop. Simple, but only works while the laptop is on.

```bash
cd laptop
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python whoop_mcp.py auth   # one-time WHOOP login
```
Then add it to `claude_desktop_config.json`:
```json
{ "mcpServers": { "whoop": {
  "command": "/path/to/laptop/.venv/bin/python",
  "args": ["/path/to/laptop/whoop_mcp.py"]
} } }
```
Keys and tokens are saved in `~/.whoop_mcp/` with owner-only permissions.

### `cloudflare/`: cloud server (Cloudflare Workers, free tier)
Always on. Works from Claude on any device and in Claude Duet. It's a single dependency-free file that speaks MCP's JSON-RPC over HTTP.

1. Create a WHOOP developer app at developer.whoop.com (read scopes) with redirect URL `https://<your-worker>.workers.dev/callback`
2. Create a Worker, paste in `worker.js`, deploy
3. Create a KV namespace and bind it as `TOKENS`
4. Add secrets: `WHOOP_CLIENT_ID`, `WHOOP_CLIENT_SECRET`, `URL_SECRET` (generate with `openssl rand -hex 24`)
5. Visit `https://<your-worker>.workers.dev/<URL_SECRET>/login` once to connect WHOOP
6. In Claude, add a custom connector with URL `https://<your-worker>.workers.dev/<URL_SECRET>/mcp`

## Security notes

- **Read-only.** It can't change anything in a WHOOP account.
- **No secrets in this repo.** Credentials live in Cloudflare secrets or a local owner-only config file.
- **The cloud version is protected by an unguessable URL path,** not a full user login. That's fine for a personal project, but the connector URL should be treated like a password. A proper OAuth layer would be the next upgrade.
- WHOOP OAuth uses a one-time `state` value to block forged callbacks. Refresh tokens are rotated and stored server-side.

## Ideas / next steps

- Correlation tools (e.g. HRV vs late workouts, sleep consistency vs recovery)
- OAuth in front of the cloud connector instead of a secret URL
- Webhooks so new sleep/recovery data is pushed instead of polled
