/**
 * Arbre IT Solutions — AI Bridge Voice Server (v2)
 *
 * Bridges Twilio Conversation Relay <--> Claude
 * Deploy this on Render.com as a Web Service.
 *
 * Flow:
 *   Caller speech → Twilio speech-to-text → text over WebSocket → Claude
 *   Claude text reply (streamed) → Twilio text-to-speech → Caller
 */

import 'dotenv/config';
import { WebSocketServer } from 'ws';
import http from 'http';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { isFirebaseAdmin } from './admin-auth.js';
import { MODEL, agentTrainingConfig, buildFullSystemInstruction, reply, tickets } from './agent.js';
import { loadTraining, saveTraining } from './ticket-store.js';

function applyTraining(body) {
  if (body.selectedVoice) agentTrainingConfig.selectedVoice = body.selectedVoice;
  if (body.personaTone) agentTrainingConfig.personaTone = body.personaTone;
  if (body.customGreeting !== undefined) agentTrainingConfig.customGreeting = body.customGreeting;
  if (body.systemPrompt) agentTrainingConfig.systemPrompt = body.systemPrompt;
  if (Array.isArray(body.faqs)) agentTrainingConfig.faqs = body.faqs;
  if (Array.isArray(body.objections)) agentTrainingConfig.objections = body.objections;
}

// ─── Configuration ────────────────────────────────────────────────────────────

const PORT = parseInt(process.env.PORT || '8080', 10);
// "multi" lets Twilio detect the caller's language (Deepgram + ElevenLabs).
const CALL_LANGUAGE = process.env.CALL_LANGUAGE || 'multi';
// Optional ElevenLabs voice ID; Twilio picks its default voice for the language when unset.
const CALL_VOICE = process.env.CALL_VOICE || '';
// Optional: when set, every /api/* request must send "Authorization: Bearer <key>",
// or the Firebase ID token of the dashboard admin (see admin-auth.js).
const ADMIN_API_KEY = process.env.ADMIN_API_KEY;

if (!process.env.TWILIO_AUTH_TOKEN) {
  console.warn('[ArbreBridge] WARNING: TWILIO_AUTH_TOKEN not set — TwiML webhook requests are NOT verified.');
}

// One-time tokens handed out in TwiML, so only calls that came through this server can open /relay.
const pendingTokens = new Set();

const xmlEscape = (v) => String(v).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

const readBody = (req) => new Promise((resolve) => {
  let bodyText = '';
  req.on('data', chunk => { bodyText += chunk; });
  req.on('end', () => resolve(bodyText));
});

/**
 * Verify the X-Twilio-Signature header so only Twilio can fetch call TwiML.
 * Ref: https://www.twilio.com/docs/usage/security#validating-requests
 */
function isFromTwilio(req, params) {
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  if (!authToken) return true;
  const data = `https://${req.headers.host}${req.url}` + Object.keys(params).sort().map(k => k + params[k]).join('');
  const expected = Buffer.from(createHmac('sha1', authToken).update(data).digest('base64'));
  const received = Buffer.from(String(req.headers['x-twilio-signature'] || ''));
  return received.length === expected.length && timingSafeEqual(received, expected);
}

/**
 * Build the TwiML that records the call and connects it to Conversation Relay.
 */
function buildRelayTwiml(host, { customerName, topic, greeting } = {}) {
  const token = randomUUID();
  pendingTokens.add(token);
  setTimeout(() => pendingTokens.delete(token), 5 * 60 * 1000);

  const welcome = (greeting || agentTrainingConfig.customGreeting || '').replace('{Name}', customerName || 'Valued Customer');

  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Start>
    <Recording channels="dual" recordingStatusCallback="https://${host}/twiml/recording-status" />
  </Start>
  <Connect>
    <ConversationRelay url="wss://${host}/relay" language="${xmlEscape(CALL_LANGUAGE)}"${CALL_VOICE ? ` voice="${xmlEscape(CALL_VOICE)}"` : ''} welcomeGreeting="${xmlEscape(welcome)}">
      <Parameter name="token" value="${token}" />
      <Parameter name="customerName" value="${xmlEscape(customerName || '')}" />
      <Parameter name="topic" value="${xmlEscape(topic || '')}" />
      <Parameter name="greeting" value="${xmlEscape(welcome)}" />
    </ConversationRelay>
  </Connect>
</Response>`;
}

/**
 * Hang up an active Twilio call programmatically via Twilio REST API.
 */
async function hangupTwilioCall(callSid) {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;

  if (!callSid || callSid === 'unknown' || !accountSid || !authToken) {
    console.warn(`[ArbreBridge] Cannot hangup call Sid ${callSid} — Twilio credentials or callSid missing.`);
    return;
  }

  try {
    console.log(`[ArbreBridge] 🛑 Programmatically hanging up Twilio Call: ${callSid}`);
    const authHeader = 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64');
    const params = new URLSearchParams();
    params.append('Status', 'completed');

    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Calls/${callSid}.json`, {
      method: 'POST',
      headers: {
        'Authorization': authHeader,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    });

    if (res.ok) {
      console.log(`[ArbreBridge] ✅ Twilio call ${callSid} successfully terminated.`);
    } else {
      const errText = await res.text();
      console.error(`[ArbreBridge] Failed to hang up call ${callSid}:`, errText);
    }
  } catch (err) {
    console.error('[ArbreBridge] Error in hangupTwilioCall:', err.message);
  }
}


// ─── HTTP Server (Health Check + TwiML Webhook + Outbound Call API) ──────────

const server = http.createServer(async (req, res) => {
  // Enable CORS headers for API requests
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const urlPath = req.url ? req.url.split('?')[0] : '/';

  // 1. Health Check
  if (urlPath === '/health' || urlPath === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      service: 'arbre-ai-bridge',
      version: '2.0.0',
      model: MODEL,
      hasTwilioConfig: Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN)
    }));
    return;
  }

  // Optional admin key for the dashboard API
  const bearer = String(req.headers.authorization || '').replace(/^Bearer /, '');
  if (ADMIN_API_KEY && /^(\/api)?\/(trigger-call|recordings|calls|training|tickets)(\/|$)/.test(urlPath)
      && bearer !== ADMIN_API_KEY && !(await isFirebaseAdmin(bearer))) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, message: 'Unauthorized.' }));
    return;
  }

  // 2. Twilio Voice Webhooks (TwiML Generator): incoming calls, and outbound calls placed with a Url
  if (urlPath === '/twiml/incoming' || urlPath === '/twilioVoiceCall' || urlPath === '/twiml/outbound') {
    const params = Object.fromEntries(new URLSearchParams(await readBody(req)));
    if (!isFromTwilio(req, params)) {
      console.warn(`[ArbreBridge] Rejected ${urlPath}: invalid Twilio signature.`);
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Invalid Twilio signature');
      return;
    }

    const host = req.headers.host || 'arbre-ai-bridge.onrender.com';
    const query = new URL(req.url, `https://${host}`).searchParams;
    const twiml = buildRelayTwiml(host, {
      customerName: query.get('customerName') || '',
      topic: query.get('topic') || '',
    });

    res.writeHead(200, { 'Content-Type': 'text/xml' });
    res.end(twiml);
    return;
  }

  // 2b. Recording Status Callback
  if (urlPath === '/twiml/recording-status' && req.method === 'POST') {
    let bodyText = '';
    req.on('data', chunk => { bodyText += chunk; });
    req.on('end', () => {
      try {
        const params = new URLSearchParams(bodyText);
        const recordingUrl = params.get('RecordingUrl');
        const recordingSid = params.get('RecordingSid');
        const callSid = params.get('CallSid');
        const duration = params.get('RecordingDuration');
        console.log(`[ArbreBridge] 🎙️ CALL RECORDING SAVED! Call: ${callSid}, Recording: ${recordingSid}, Duration: ${duration}s, URL: ${recordingUrl}.mp3`);
      } catch (err) {
        console.error('[ArbreBridge] Recording callback parse error:', err.message);
      }
      res.writeHead(200, { 'Content-Type': 'text/xml' });
      res.end('<Response/>');
    });
    return;
  }

  // 3. Outbound Call Trigger API (/api/trigger-call)
  if (urlPath === '/api/trigger-call' && req.method === 'POST') {
    let bodyText = '';
    req.on('data', chunk => { bodyText += chunk; });
    req.on('end', async () => {
      try {
        const body = JSON.parse(bodyText || '{}');
        const phoneNumber = (body.phoneNumber || '').trim();
        const customerName = (body.customerName || 'Valued Customer').trim();
        const topic = (body.topic || 'IT Support Inquiry').trim();

        if (!phoneNumber) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, message: 'Phone number is required.' }));
          return;
        }

        const accountSid = process.env.TWILIO_ACCOUNT_SID;
        const authToken = process.env.TWILIO_AUTH_TOKEN;
        const twilioNumber = process.env.TWILIO_PHONE_NUMBER || '+16056277176';
        const host = req.headers.host || 'arbre-ai-bridge.onrender.com';
        if (!accountSid || !authToken) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: false,
            message: 'Twilio credentials (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN) not set in Render environment variables.'
          }));
          return;
        }

        const twiml = buildRelayTwiml(host, { customerName, topic, greeting: (body.customScript || '').trim() });

        const authHeader = 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64');
        const params = new URLSearchParams();
        params.append('To', phoneNumber);
        params.append('From', twilioNumber);
        params.append('Twiml', twiml);

        const twilioRes = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Calls.json`, {
          method: 'POST',
          headers: {
            'Authorization': authHeader,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: params.toString(),
        });

        const responseData = await twilioRes.json();

        if (twilioRes.ok && responseData.sid) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: true,
            callSid: responseData.sid,
            message: `Outbound Twilio call placed successfully! Dialing ${phoneNumber}...`
          }));
        } else {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: false,
            message: responseData.message || 'Twilio API error placing outbound call.'
          }));
        }
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, message: err.message }));
      }
    });
    return;
  }

  const cleanPath = urlPath.replace(/\/$/, '') || '/';

  // 4. Fetch Live Call Recordings API (/api/recordings)
  if ((cleanPath === '/api/recordings' || cleanPath === '/recordings') && (req.method === 'GET' || req.method === 'HEAD')) {
    const accountSid = process.env.TWILIO_ACCOUNT_SID;
    const authToken = process.env.TWILIO_AUTH_TOKEN;

    if (!accountSid || !authToken) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: false,
        message: 'TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN must be configured in Render environment variables.'
      }));
      return;
    }

    try {
      const authHeader = 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64');
      const twilioRes = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Recordings.json?PageSize=25`, {
        headers: { 'Authorization': authHeader }
      });

      const data = await twilioRes.json();
      const host = req.headers.host || 'arbre-ai-bridge.onrender.com';
      const recordings = (data.recordings || []).map(r => ({
        id: r.sid,
        recordingSid: r.sid,
        callSid: r.call_sid,
        duration: (r.duration || '0') + 's',
        dateCreated: r.date_created,
        mediaUrl: `https://${host}/api/recording-audio?sid=${r.sid}`,
      }));

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, count: recordings.length, recordings }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, message: err.message }));
    }
    return;
  }

  // 4b. Proxy Audio Streaming Endpoint (/api/recording-audio)
  // Bypasses Twilio HTTP Basic Auth browser prompt by proxying MP3 stream securely
  if ((cleanPath === '/api/recording-audio' || cleanPath === '/recording-audio') && (req.method === 'GET' || req.method === 'HEAD')) {
    const parsedUrl = new URL(req.url, `https://${req.headers.host || 'arbre-ai-bridge.onrender.com'}`);
    const recordingSid = parsedUrl.searchParams.get('sid');
    const accountSid = process.env.TWILIO_ACCOUNT_SID;
    const authToken = process.env.TWILIO_AUTH_TOKEN;

    if (!recordingSid) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, message: 'sid parameter is required.' }));
      return;
    }

    if (!accountSid || !authToken) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, message: 'Twilio credentials not configured in environment variables.' }));
      return;
    }

    try {
      const authHeader = 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64');
      const mp3Url = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Recordings/${recordingSid}.mp3`;
      
      // Step 1: Request Twilio with manual redirect to capture S3 signed URL
      let twilioRes = await fetch(mp3Url, {
        method: 'GET',
        headers: { 'Authorization': authHeader },
        redirect: 'manual'
      });

      let finalAudioRes = twilioRes;

      // Step 2: Follow 302 redirect to Amazon S3 WITHOUT sending Twilio Basic Auth header
      if (twilioRes.status >= 300 && twilioRes.status < 400) {
        const redirectUrl = twilioRes.headers.get('location');
        if (redirectUrl) {
          console.log(`[ArbreBridge] 🎧 Following Twilio S3 audio redirect: ${redirectUrl.slice(0, 80)}...`);
          finalAudioRes = await fetch(redirectUrl);
        }
      }

      if (!finalAudioRes.ok) {
        console.error(`[ArbreBridge] ❌ S3 audio fetch failed with status ${finalAudioRes.status}`);
        res.writeHead(finalAudioRes.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, message: `Audio fetch failed (${finalAudioRes.status})` }));
        return;
      }

      const buffer = Buffer.from(await finalAudioRes.arrayBuffer());
      console.log(`[ArbreBridge] 🎵 Streaming ${buffer.length} bytes of MP3 audio for Recording ${recordingSid}`);
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': buffer.length,
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Cache-Control': 'public, max-age=86400'
      });
      res.end(buffer);
    } catch (err) {
      console.error('[ArbreBridge] Audio proxy error:', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, message: err.message }));
    }
    return;
  }

  // 4b. Create Call Recording via REST API (/api/recordings/start)
  // Ref: https://www.twilio.com/docs/voice/api/recording#create-a-recording
  if ((cleanPath === '/api/recordings/start' || cleanPath === '/recordings/start') && req.method === 'POST') {
    let bodyText = '';
    req.on('data', chunk => { bodyText += chunk; });
    req.on('end', async () => {
      try {
        const body = JSON.parse(bodyText || '{}');
        const callSid = (body.callSid || '').trim();
        const accountSid = process.env.TWILIO_ACCOUNT_SID;
        const authToken = process.env.TWILIO_AUTH_TOKEN;
        const host = req.headers.host || 'arbre-ai-bridge.onrender.com';
        const recordingCallbackUrl = `https://${host}/twiml/recording-status`;

        if (!callSid) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, message: 'callSid parameter is required.' }));
          return;
        }

        if (!accountSid || !authToken) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, message: 'TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN not configured.' }));
          return;
        }

        const authHeader = 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64');
        const params = new URLSearchParams();
        params.append('RecordingChannels', 'dual');
        params.append('RecordingStatusCallback', recordingCallbackUrl);

        const twilioRes = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Calls/${callSid}/Recordings.json`, {
          method: 'POST',
          headers: {
            'Authorization': authHeader,
            'Content-Type': 'application/x-www-form-urlencoded'
          },
          body: params.toString()
        });

        const data = await twilioRes.json();
        if (twilioRes.ok) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: true,
            recordingSid: data.sid,
            callSid: data.call_sid,
            status: data.status,
            message: `Recording started successfully for Call ${callSid}!`
          }));
        } else {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, message: data.message || 'Twilio REST API error starting recording.' }));
        }
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, message: err.message }));
      }
    });
    return;
  }

  // 5. Fetch Real Twilio Calls Log API (/api/calls)
  if ((cleanPath === '/api/calls' || cleanPath === '/calls') && req.method === 'GET') {
    const accountSid = process.env.TWILIO_ACCOUNT_SID;
    const authToken = process.env.TWILIO_AUTH_TOKEN;

    if (!accountSid || !authToken) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: false,
        message: 'TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN must be configured in Render environment variables.'
      }));
      return;
    }

    try {
      const authHeader = 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64');
      const twilioRes = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Calls.json?PageSize=25`, {
        headers: { 'Authorization': authHeader }
      });

      const data = await twilioRes.json();
      const calls = (data.calls || []).map(c => ({
        id: c.sid,
        callSid: c.sid,
        customerName: c.direction === 'inbound' ? c.from : c.to,
        phoneNumber: c.direction === 'inbound' ? c.from : c.to,
        direction: c.direction === 'inbound' ? 'Inbound' : 'Outbound',
        status: c.status === 'in-progress' ? 'In-Progress' : (c.status === 'completed' ? 'Completed' : c.status),
        streamUrl: `wss://${req.headers.host || 'arbre-ai-bridge.onrender.com'}/relay`,
        startTime: c.date_created ? new Date(c.date_created).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Just now',
        duration: c.duration ? `${c.duration}s` : 'Active',
        topic: 'AI Voice Conversation',
        transcriptSample: 'Twilio Media Stream AI live session'
      }));

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, count: calls.length, calls }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, message: err.message }));
    }
    return;
  }

  // 6. Fetch Active Agent Training & Knowledge Base Config (/api/training)
  if ((cleanPath === '/api/training' || cleanPath === '/training') && (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, config: agentTrainingConfig }));
    return;
  }

  // 7. Update Agent Training & Knowledge Base Config (/api/training/update)
  if ((cleanPath === '/api/training/update' || cleanPath === '/training/update') && req.method === 'POST') {
    let bodyText = '';
    req.on('data', chunk => { bodyText += chunk; });
    req.on('end', () => {
      try {
        const body = JSON.parse(bodyText || '{}');
        applyTraining(body);
        saveTraining(agentTrainingConfig);

        console.log(`[ArbreBridge] 🎓 AGENT TRAINING UPDATED! Voice: ${agentTrainingConfig.selectedVoice}, Greeting: "${agentTrainingConfig.customGreeting?.slice(0, 30)}...", FAQs: ${agentTrainingConfig.faqs.length}, Objections: ${agentTrainingConfig.objections.length}`);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          message: 'AI Agent Training & Knowledge Base updated live on Render bridge server!',
          config: agentTrainingConfig
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, message: err.message }));
      }
    });
    return;
  }

  // 8. Callback tickets created by the AI agent during calls (/api/tickets)
  if ((cleanPath === '/api/tickets' || cleanPath === '/tickets') && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, count: tickets.length, tickets }));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ success: false, message: `Endpoint ${urlPath} not found on Arbre AI Bridge.` }));
});


// ─── WebSocket Server at /relay (Twilio Conversation Relay endpoint) ──────────

const GOODBYE_MARKER = '[GOODBYE]';
const wss = new WebSocketServer({ server, path: '/relay' });

wss.on('connection', (ws, req) => {
  console.log(`[ArbreBridge] New Conversation Relay connection from ${req.socket.remoteAddress}`);

  let call = null;
  let abort = new AbortController();
  let queue = Promise.resolve();
  let partialPrompt = '';
  let ending = false;

  const sendText = (token, last = false) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'text', token, last }));
  };

  // Answer one caller utterance. The goodbye marker is removed from the speech and ends the call.
  const answer = async (text, signal) => {
    let held = '';
    let spoken = 0;
    let said = '';
    let goodbye = false;

    const speak = (delta) => {
      held += delta;
      if (held.includes(GOODBYE_MARKER)) {
        goodbye = true;
        held = held.replace(GOODBYE_MARKER, '');
      }
      // Hold back a trailing fragment that could be the start of the marker.
      const i = held.lastIndexOf('[');
      const keep = i !== -1 && GOODBYE_MARKER.startsWith(held.slice(i)) ? held.slice(i) : '';
      const out = held.slice(0, held.length - keep.length);
      held = keep;
      if (out) { spoken += out.length; said += out; sendText(out); }
    };

    if (!(await reply(call, text, speak, signal))) return;
    sendText(held, true);
    console.log(`[ArbreBridge] 🤖 Agent: "${said + held}"`);

    if (goodbye) {
      ending = true;
      // Give the voice time to finish the goodbye before the call drops.
      const delay = Math.max(3500, spoken * 80);
      console.log(`[ArbreBridge] 🏁 Call conclusion detected! Ending call ${call.callSid} in ${delay}ms...`);
      setTimeout(() => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'end' }));
        hangupTwilioCall(call.callSid);
      }, delay);
    }
  };

  ws.on('message', (rawMessage) => {
    let data;
    try {
      data = JSON.parse(rawMessage.toString());
    } catch (err) {
      console.error('[ArbreBridge] Failed to parse Twilio message:', err.message);
      return;
    }

    switch (data.type) {
      case 'setup': {
        const p = data.customParameters || {};
        if (!pendingTokens.delete(p.token)) {
          console.warn('[ArbreBridge] Rejected relay connection: unknown or reused token.');
          ws.close(1008, 'unauthorized');
          return;
        }
        // For outbound calls the customer is the "to" number.
        const customerNumber = data.direction === 'inbound' ? data.from : data.to;
        call = {
          callSid: data.callSid || 'unknown',
          from: customerNumber,
          system: buildFullSystemInstruction(p.topic, p.customerName, p.greeting),
          messages: [],
        };
        console.log(`[ArbreBridge] Call started — Call: ${call.callSid}, Direction: ${data.direction}`);
        break;
      }

      case 'prompt': {
        if (!call) { ws.close(1008, 'no setup'); return; }
        partialPrompt += data.voicePrompt || '';
        if (data.last === false) break;
        const text = partialPrompt;
        partialPrompt = '';
        // The goodbye has been said: anything the caller adds must not restart it.
        if (ending) break;
        console.log(`[ArbreBridge] 🎙️ Caller (${data.lang}): "${text}"`);

        // The caller spoke again: stop any reply still being generated, then answer in order.
        abort.abort();
        const mine = (abort = new AbortController());
        queue = queue
          .then(() => (mine.signal.aborted || ending ? undefined : answer(text, mine.signal)))
          .catch((err) => {
            console.error('[ArbreBridge] Reply failed:', err.message);
            sendText('Sorry, I am having a technical problem. Please call again in a moment.', true);
          });
        break;
      }

      case 'interrupt':
        console.log('[ArbreBridge] ⚡ Caller barge-in — stopping the current reply.');
        abort.abort();
        break;

      case 'error':
        console.error('[ArbreBridge] Conversation Relay error:', data.description);
        break;

      default:
        break;
    }
  });

  ws.on('close', (code) => {
    abort.abort();
    console.log(`[ArbreBridge] Twilio WS closed (code: ${code}, call: ${call?.callSid})`);
  });

  ws.on('error', (err) => {
    console.error('[ArbreBridge] Twilio WS error:', err.message);
  });
});

// ─── Start Server ─────────────────────────────────────────────────────────────

// Training saved from the dashboard survives restarts when Firestore is configured.
const savedTraining = await loadTraining();
if (savedTraining) {
  applyTraining(savedTraining);
  console.log('[ArbreBridge] 🎓 Loaded saved agent training from Firestore.');
}

server.listen(PORT, '0.0.0.0', () => {
  console.log('');
  console.log('╔═══════════════════════════════════════════════════════╗');
  console.log('║     Arbre AI Bridge — Conversation Relay + Claude      ║');
  console.log('╠═══════════════════════════════════════════════════════╣');
  console.log(`║  Port    : ${PORT.toString().padEnd(44)}║`);
  console.log(`║  Model   : ${MODEL.padEnd(44)}║`);
  console.log(`║  WS Path : /relay                                      ║`);
  console.log(`║  Health  : /health                                      ║`);
  console.log('╚═══════════════════════════════════════════════════════╝');
  console.log('');
});

// ─── Graceful Shutdown ────────────────────────────────────────────────────────

process.on('SIGTERM', () => {
  console.log('[ArbreBridge] SIGTERM received — shutting down gracefully');
  wss.clients.forEach(ws => ws.close(1001, 'Server shutting down'));
  server.close(() => {
    console.log('[ArbreBridge] Server closed');
    process.exit(0);
  });
});
