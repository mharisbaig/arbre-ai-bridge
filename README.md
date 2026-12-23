# Arbre AI Bridge — Claude Voice Agent on Twilio Conversation Relay

This Node.js server is the AI phone agent for **Arbre IT Solutions** (Karachi, Pakistan). Callers
phone a Twilio number and talk to an assistant that answers questions about IT services in Urdu or
English, and logs a callback ticket when the caller needs a specialist.

## How It Works

```
Phone Call → Twilio number → POST /twiml/incoming → TwiML <ConversationRelay>
                                                           ↓
                       Twilio speech-to-text → wss://your-host/relay (this server)
                                                           ↓
                                                    Claude (streamed text)
                                                           ↓
                       Twilio text-to-speech ← text tokens ← this server
```

- **`index.js`** — HTTP webhooks, dashboard API and the `/relay` WebSocket.
- **`agent.js`** — system prompt, knowledge base, the `create_ticket` tool and the Claude reply loop.

## What Changed in v2 (December 2026)

Version 1 (August 2026) bridged raw Twilio Media Streams audio to the Gemini Live API. Version 2,
built for the Twilio Voice AI Hackathon, replaces that voice engine:

| Area | v1 | v2 |
|------|----|----|
| Twilio integration | Media Streams (raw μ-law audio) | Conversation Relay (text in, text out) |
| AI model | Gemini Live (speech-to-speech) | Claude (streamed text) |
| Audio handling | Hand-written μ-law/PCM codecs and resampling | Removed: Twilio handles STT and TTS |
| Barge-in | Clear the Twilio audio queue | Abort the in-flight Claude reply on `interrupt` |
| Call outcome | None | `create_ticket` tool logs callback requests, saved to Firestore and served at `/api/tickets` |
| Webhook security | None | `X-Twilio-Signature` check, one-time token on the WebSocket |
| TwiML | Customer name interpolated unescaped | XML-escaped |

Unchanged: the dashboard API (`/api/calls`, `/api/recordings`, `/api/recording-audio`,
`/api/recordings/start`, `/api/trigger-call`, `/api/training`, `/api/training/update`), call
recording, the editable greeting, FAQs and objection handling, and the `[GOODBYE]` call-drop rule.

## Run Locally

```bash
cp .env.example .env
# Edit .env: ANTHROPIC_API_KEY and the Twilio values
npm install
npm start
```

Expose port 8080 with a tunnel (for example `ngrok http 8080`) and point the Twilio number at it.

## Configure Twilio

1. [Twilio Console](https://console.twilio.com) → Phone Numbers → your number
2. Under **Voice → A call comes in**: Webhook, `https://your-host/twiml/incoming`, HTTP POST
3. Save

Conversation Relay needs an upgraded (non-trial) Twilio account.

## Deploy to Render.com

1. [render.com](https://render.com) → **New** → **Web Service**, connect this repo
2. Build Command: `npm install`, Start Command: `node index.js`
3. Set the environment variables listed in `.env.example`

## Environment Variables

| Variable | Required | Purpose |
|----------|----------|---------|
| `ANTHROPIC_API_KEY` | Yes | Claude API key |
| `TWILIO_ACCOUNT_SID` | Yes | Outbound calls, call log, recordings |
| `TWILIO_AUTH_TOKEN` | Yes | Same, plus verifying webhook signatures |
| `TWILIO_PHONE_NUMBER` | Yes | Caller ID for outbound calls |
| `CLAUDE_MODEL` | No | Defaults to `claude-opus-5-6` |
| `CALL_LANGUAGE` | No | Defaults to `multi` (detect the caller's language) |
| `CALL_VOICE` | No | ElevenLabs voice ID for the agent. Defaults to Twilio's voice for the language |
| `ADMIN_API_KEY` | No | When set, `/api/*` requires `Authorization: Bearer <key>` |
| `FIREBASE_SERVICE_ACCOUNT` | No | Service account key JSON. When set, tickets are also saved to the Firestore `tickets` collection and dashboard training edits to `agentTraining/helpdesk`; otherwise both are kept in memory only |
| `FIREBASE_PROJECT_ID`, `ADMIN_EMAIL` | No | When both are set, `/api/*` also accepts the Firebase ID token of that admin user in place of the key |

## Endpoints

| Endpoint | Purpose |
|----------|---------|
| `GET /health` | Health check |
| `POST /twiml/incoming` | Twilio webhook for incoming calls |
| `POST /twiml/outbound?customerName=&topic=` | TwiML for outbound calls placed with a `Url` |
| `WS /relay` | Conversation Relay WebSocket |
| `POST /api/trigger-call` | Place an outbound AI call |
| `GET /api/calls`, `GET /api/recordings` | Call log and recordings from Twilio |
| `GET /api/tickets` | Callback tickets the agent created |
| `GET /api/training`, `POST /api/training/update` | Greeting, prompt, FAQs, objections |

## Customising the Agent

Edit the greeting, system prompt, FAQs and objection responses from the admin dashboard, or change
the defaults in `agent.js`. Without `FIREBASE_SERVICE_ACCOUNT`, training data and tickets are held in memory and reset on restart; with it, both are saved to Firestore.

## License

MIT
