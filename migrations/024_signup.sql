-- Self-serve signup (/app/signup): the buyer's own name next to the company name (tenants.name), from the checkout metadata.
alter table tenants add column contact_name text check (contact_name is null or char_length(contact_name) between 1 and 100);

-- The API key minted at checkout, shown once on the dashboard right after the claim redirect. Sealed (AES-GCM) with the
-- session cookie token, which the database never stores, and nulled the first time the dashboard reads it.
alter table app_sessions add column welcome_key_sealed text;
