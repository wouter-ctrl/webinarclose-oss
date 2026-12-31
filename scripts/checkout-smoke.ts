// Proves a buyer can start paying with the settings that are live now: makes one real Checkout session and expires it.
// Runs in the API container (scripts/activate.sh does this after every deploy). Nothing is charged. The expiry shows
// up in events as checkout_abandoned with source "smoke".
import { loadConfig } from '../src/config.js';
import { stripeClient } from '../src/stripe.js';

const cfg = loadConfig().stripe;
if (!cfg) { console.log('checkout smoke: Stripe is not configured, skipped'); process.exit(0); }
const s = await stripeClient(cfg).createCheckoutSession('starter', undefined, false, { name: 'smoke', company: 'smoke', lang: 'en', source: 'smoke' });
const res = await fetch(`https://api.stripe.com/v1/checkout/sessions/${s.id}/expire`, { method: 'POST', headers: { Authorization: `Bearer ${cfg.secretKey}` } });
if (!res.ok) console.error(`checkout smoke: could not expire the session (${res.status}); Stripe expires it within 24 h`);
console.log('checkout smoke: ok');
