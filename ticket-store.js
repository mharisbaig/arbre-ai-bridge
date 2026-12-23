/**
 * Permanent ticket storage.
 *
 * When FIREBASE_SERVICE_ACCOUNT holds a service account key (the JSON file's
 * contents), every ticket the agent creates is also written to the Firestore
 * "tickets" collection, in the shape the admin dashboard's Tickets page reads.
 * Without it, tickets stay in memory only.
 */

import { cert, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';

let db = null;
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  try {
    initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
    db = getFirestore();
  } catch (err) {
    console.error('[ArbreBridge] FIREBASE_SERVICE_ACCOUNT is not a valid service account key:', err.message);
  }
}

export const ticketsArePersistent = Boolean(db);

// Never throws: a storage failure must not break the phone call.
export async function saveTicket(ticket) {
  if (!db) return;
  try {
    await db.collection('tickets').add({
      userId: 'voice-agent',
      userEmail: '',
      userName: ticket.name,
      title: `${ticket.kind === 'sales' ? 'Sales enquiry' : 'Support request'} by phone (${ticket.id})`,
      description: [
        ticket.summary,
        ticket.location && `Location: ${ticket.location}`,
        `Callback number: ${ticket.callbackNumber}`,
      ].filter(Boolean).join('\n'),
      category: ticket.kind === 'sales' ? 'other' : 'it-support',
      priority: 'medium',
      status: 'open',
      phone: ticket.callbackNumber || '',
      source: 'voice-agent',
      reference: ticket.id,
      callSid: ticket.callSid,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    console.log(`[ArbreBridge] 💾 Ticket ${ticket.id} saved to Firestore.`);
  } catch (err) {
    console.error(`[ArbreBridge] Could not save ticket ${ticket.id} to Firestore:`, err.message);
  }
}

// The agent's training (greeting, prompt, FAQs, objections) as last saved from the dashboard.
const trainingDoc = () => db.doc('agentTraining/helpdesk');

export async function loadTraining() {
  if (!db) return null;
  try {
    const snap = await trainingDoc().get();
    return snap.exists ? snap.data() : null;
  } catch (err) {
    console.error('[ArbreBridge] Could not load agent training from Firestore:', err.message);
    return null;
  }
}

export async function saveTraining(config) {
  if (!db) return;
  try {
    await trainingDoc().set({ ...config, updatedAt: new Date().toISOString() });
  } catch (err) {
    console.error('[ArbreBridge] Could not save agent training to Firestore:', err.message);
  }
}
