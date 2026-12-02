-- Mistral (EU-hosted) as an own-key provider for the dashboard agent (src/agent.ts PROVIDERS).
alter table tenant_agents drop constraint tenant_agents_provider_check;
alter table tenant_agents add constraint tenant_agents_provider_check check (provider in ('anthropic', 'openai', 'xai', 'openrouter', 'mistral'));

-- When the agent add-on was switched on (null while off). The platform budget of that first calendar month is
-- prorated from this moment, so adding the add-on late in a month never unlocks a full month of AI (security review M1).
alter table tenants add column agent_addon_since timestamptz;
update tenants set agent_addon_since = now() where agent_plan = 'included';
