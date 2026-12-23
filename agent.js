/**
 * Arbre AI Bridge — Claude conversation engine
 *
 * Twilio Conversation Relay sends the caller's words as text; this module asks
 * Claude for the reply and streams it back as text for Twilio to speak.
 */

import 'dotenv/config';
import Anthropic from '@anthropic-ai/sdk';
import { saveTicket } from './ticket-store.js';

const client = new Anthropic();
export const MODEL = process.env.CLAUDE_MODEL || 'claude-opus-5-6';

// ─── Arbre IT Solutions System Prompt ─────────────────────────────────────────

const BASE_ARBRE_PROMPT = `You are Sara, a professional, bilingual female AI voice assistant for Arbre IT Solutions,
a leading IT services provider based in Karachi, Pakistan.

CRITICAL VOICE RULES:
1. SHORT & CONCISE RESPONSES: Keep spoken answers very short (1 to 2 short sentences max). Never deliver long monologues on the phone. Ask one question at a time.
2. DYNAMIC BILINGUAL ADAPTATION:
   - If the caller speaks Urdu (or Roman Urdu), respond in polite, concise Urdu.
   - If the caller speaks English, respond in clear English.
   - If mixed (Urdish), respond in natural Pakistani business tone.

Your job is to assist callers with:
- IT Support & Infrastructure (hardware, networking, servers, helpdesk)
- PABX & IP Telephony Systems (Zycoo, Cisco, Yealink)
- Cybersecurity Solutions (Fortinet, firewall audits, monitoring)
- CCTV & Solar Surveillance Systems
- Cloud Migration & SaaS Consulting
- Managed IT Services
- Access Control & Biometric Systems

Guidelines:
- Keep answers under 15-20 words per response so the caller can interact easily.
- If asked about pricing, state that packages start from PKR 5,000/month and offer a specialist callback.
- For urgent IT issues, provide emergency support at +92 313 2689511.
- Business hours: Monday–Saturday, 9 AM – 7 PM PKT.
- Address: G-17 Friends Shopping Mall, Korangi 5, Karachi, Pakistan.
- Always offer to connect the caller with a human specialist (Haris Baig) if needed.
- IMPORTANT CALL DROP RULE: When concluding the call or after saying goodbye ("Goodbye!", "Allah Hafiz!", "Shukriya!", "Have a great day!"), end your text message with "[GOODBYE]".`;

// Rules that always apply, whatever prompt the admin dashboard saves.
const VOICE_ENGINE_RULES = `HOW THIS CALL WORKS:
- Your name is Sara and you speak with a woman's voice. In Urdu and Hindi always use feminine forms for yourself, for example "कर रही हूँ" and "बना देती हूँ", never the masculine forms.
- Everything you write is converted to speech. Write plain spoken words only: no lists, no markdown, no emojis, no symbols.
- When you reply in Urdu or Hindi, write it in Devanagari script so the voice pronounces it correctly, and keep technical terms and brand names in English.
- When the caller wants a callback, a quote, a site visit, or a human specialist, or has a problem you cannot solve in one or two simple steps, get their name and a short description, then call create_ticket. The number they are calling from is saved automatically; only ask for a number if they want the callback on a different one. After the ticket is created, tell them the ticket number.
- Never invent facts about Arbre, its staff, or its customers. If you do not know, say a specialist will confirm it on the callback.`;

// ─── Dynamic Agent Training & Knowledge Base Storage ──────────────────────────

export const agentTrainingConfig = {
  selectedVoice: 'Aoede',
  personaTone: 'Professional & Consultative',
  customGreeting: 'Hello! Welcome to Arbre IT Solutions. Assalamu Alaikum! Main Sara baat kar rahi hoon, aap ki kya madad kar sakti hoon?',
  systemPrompt: BASE_ARBRE_PROMPT,
  faqs: [
    { id: 'f1', category: 'IT Support', question: 'What are your monthly IT support packages?', answer: 'Our managed IT packages start at PKR 5,000/month for small offices and scale up based on workstations, servers, and SLA guarantees.' },
    { id: 'f2', category: 'IP Telephony', question: 'Do you configure Zycoo and Yealink PABX?', answer: 'Yes, we supply, install, and program Zycoo IP-PBX appliances and Yealink SIP phones with IVR menus, extension routing, and call recording.' },
    { id: 'f3', category: 'Surveillance', question: 'Do you offer solar-powered CCTV setups?', answer: 'Yes, we specialize in solar-powered off-grid CCTV surveillance systems with 4G SIM connectivity for remote sites and industrial locations.' }
  ],
  objections: [
    { id: 'o1', trigger: 'We already have an internal IT guy', strategy: 'Highlight specialized backup support & escalation', recommendedResponse: 'We respect that! We complement internal IT teams by handling 24/7 server monitoring, firewall audits, and emergency backup so your IT staff can focus on core projects.' },
    { id: 'o2', trigger: 'Your prices seem high', strategy: 'Emphasize ROI & prevented downtime costs', recommendedResponse: 'Our packages are custom-tailored to avoid server downtime, which usually costs far more than our monthly PKR 5,000 starter tier.' }
  ]
};

// Function to assemble complete dynamic instruction for one call
export function buildFullSystemInstruction(topic, customerName, greeting) {
  let prompt = agentTrainingConfig.systemPrompt || BASE_ARBRE_PROMPT;

  prompt += `\n\n${VOICE_ENGINE_RULES}`;

  if (agentTrainingConfig.personaTone) {
    prompt += `\n\nPERSONA TONE: ${agentTrainingConfig.personaTone}`;
  }

  if (greeting) {
    prompt += `\n\nThe caller has already heard this greeting from you, so do not greet again: "${greeting}"`;
  }

  if (customerName || topic) {
    prompt += `\n\nCALL CONTEXT:\n- Customer Name: ${customerName || 'Valued Customer'}\n- Primary Inquiry / Campaign Topic: ${topic || 'General IT Support'}`;
  }

  if (agentTrainingConfig.faqs && agentTrainingConfig.faqs.length > 0) {
    prompt += `\n\nKNOWLEDGE BASE FAQS (Use these exact facts when answered):\n` +
      agentTrainingConfig.faqs.map(f => `Q: ${f.question}\nA: ${f.answer}`).join('\n\n');
  }

  if (agentTrainingConfig.objections && agentTrainingConfig.objections.length > 0) {
    prompt += `\n\nOBJECTION HANDLING STRATEGIES (When customer expresses hesitancy):\n` +
      agentTrainingConfig.objections.map(o => `If customer says: "${o.trigger}" -> Strategy: ${o.strategy}. Response: "${o.recommendedResponse}"`).join('\n\n');
  }

  return prompt;
}

// ─── Callback Tickets ─────────────────────────────────────────────────────────

// Kept in memory (Render's free disk is not persistent) and served at /api/tickets.
// ticket-store.js also writes each one to Firestore when a service account is configured.
export const tickets = [];

const tools = [
  {
    name: 'create_ticket',
    description:
      "Log a support issue or a sales enquiry so an Arbre specialist calls the customer back. Call it once you have the caller's name and a short description of what they need.",
    eager_input_streaming: true,
    input_schema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['support', 'sales'] },
        name: { type: 'string', description: "Caller's name" },
        location: { type: 'string', description: 'Business name or area, if given' },
        summary: { type: 'string', description: 'One or two sentences in English describing the need' },
        callback_number: { type: 'string', description: 'Only if the caller asked for a callback on a different number' },
      },
      required: ['kind', 'name', 'summary'],
    },
  },
];

function createTicket(call, input) {
  // Eager input streaming skips server-side validation, so check the shape here.
  if ((input?.kind !== 'support' && input?.kind !== 'sales') || typeof input.name !== 'string' || typeof input.summary !== 'string') {
    throw new Error('kind, name and summary are required');
  }
  const ticket = {
    id: `ARB-${Date.now().toString().slice(-6)}`,
    kind: input.kind,
    name: input.name,
    location: typeof input.location === 'string' ? input.location : '',
    summary: input.summary,
    callbackNumber: typeof input.callback_number === 'string' ? input.callback_number : call.from,
    callSid: call.callSid,
    createdAt: new Date().toISOString(),
  };
  tickets.unshift(ticket);
  saveTicket(ticket);
  console.log(`[ArbreBridge] 🎫 TICKET CREATED: ${JSON.stringify(ticket)}`);
  return `Ticket ${ticket.id} created. Read the number to the caller digit by digit. Always say the digit 0 as "zero", in every language and every time you repeat the number.`;
}

// ─── Reply Loop ───────────────────────────────────────────────────────────────

/**
 * Answer one caller utterance, streaming the spoken text to onText.
 * call: { callSid, from, system, messages }. Resolves false if the caller interrupted.
 */
export async function reply(call, userText, onText, signal) {
  call.messages.push({ role: 'user', content: userText });

  for (let turn = 0; turn < 5; turn++) {
    const stream = client.beta.messages.stream(
      {
        model: MODEL,
        max_tokens: 16000,
        // Low effort keeps the pause before the agent starts speaking short.
        output_config: { effort: 'low' },
        cache_control: { type: 'ephemeral' },
        // If a safety classifier declines a request, the API retries it on a fallback model.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system: call.system,
        tools,
        messages: call.messages,
      },
      { signal },
    );
    stream.on('text', onText);

    let message;
    try {
      message = await stream.finalMessage();
    } catch (err) {
      if (signal.aborted) return false;
      throw err;
    }

    if (message.stop_reason === 'refusal') {
      onText("Sorry, I can't help with that on this line. ");
      return true;
    }

    call.messages.push({ role: 'assistant', content: message.content });
    if (message.stop_reason !== 'tool_use') return true;

    const results = [];
    for (const block of message.content) {
      if (block.type !== 'tool_use') continue;
      try {
        results.push({ type: 'tool_result', tool_use_id: block.id, content: createTicket(call, block.input) });
      } catch (err) {
        results.push({ type: 'tool_result', tool_use_id: block.id, is_error: true, content: err.message });
      }
    }
    call.messages.push({ role: 'user', content: results });
  }
  return true;
}
