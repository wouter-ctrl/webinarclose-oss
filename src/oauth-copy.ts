// The OAuth consent and login-first pages (/oauth/authorize). EN default, NL by
// choice (same language rule as the host app). No em-dashes. {client}, {host}, {account} are filled in by fill().

const en = {
  login_title: 'Log in to connect {client}',
  login_body: '{client} wants to use your Webinarclose account. Log in first, then you decide what it may do.',
  login_button: 'Log in',
  login_hint: 'After logging in you come back here. If you land on your webinars instead, start the connection again from {client}.',
  signup_lead: 'No account yet?',
  signup_cta: 'Start from EUR 5 a month, excl. VAT',
  signup_hint: '20 live viewers, unlimited webinars, 14 days money back. After payment you come straight back here to connect {client}.',
  consent_title: 'Connect {client} to Webinarclose?',
  consent_intro: '{client} asks for access to the account {account}. It acts as you through the Webinarclose API and MCP tools.',
  consent_redirect: 'After you decide, you go back to {host}.',
  consent_site: 'Website of the app: {host}',
  consent_unverified: 'Unverified app. Anyone can register an app under any name, so the name above proves nothing. Registered on {date}. Continue only if you started this connection yourself and expect to return to {host}.',
  consent_mode_live: 'It gets a live key: real webinars, real registrants.',
  consent_mode_test: 'It gets a test key, like the key you logged in with.',
  consent_scope: 'What may it do?',
  scope_read: 'Read only: webinars, registrants, results, chat and the audit log. It cannot change anything.',
  scope_write: 'Read and write: also create and change webinars, add registrants, post in the live chat, draft follow-ups.',
  scope_admin: 'Full access: also revoke API keys, remove webhooks, change account settings and approve follow-up emails. Creating API keys and webhooks stays with you.',
  consent_expiry: 'Access stays until you remove it under Account, Connected apps. Every action is in the audit log.',
  allow: 'Allow access',
  deny: 'Deny',
  err_title: 'This connection request is not valid',
  err_client: 'The app that sent you here is not registered with Webinarclose. Start the connection again from the app.',
  err_redirect: 'The return address in this request does not match the one the app registered. For your safety we stop here.',
  err_scope: 'Choose one of the access levels on the form.',
  err_csrf: 'This form expired. Start the connection again from the app.',
  back_app: 'Go to your webinars',
};

export type OAuthCopy = Record<keyof typeof en, string>;

const nl: OAuthCopy = {
  login_title: 'Log in om {client} te koppelen',
  login_body: '{client} wil je Webinarclose-account gebruiken. Log eerst in, daarna bepaal jij wat het mag.',
  login_button: 'Inloggen',
  login_hint: 'Na het inloggen kom je hier terug. Kom je bij je webinars uit, start de koppeling dan opnieuw vanuit {client}.',
  signup_lead: 'Nog geen account?',
  signup_cta: 'Begin vanaf EUR 5 per maand, excl. btw',
  signup_hint: '20 live kijkers, onbeperkt webinars, 14 dagen geld terug. Na de betaling kom je direct hier terug om {client} te koppelen.',
  consent_title: '{client} koppelen aan Webinarclose?',
  consent_intro: '{client} vraagt toegang tot het account {account}. Het handelt namens jou via de Webinarclose API en MCP-tools.',
  consent_redirect: 'Na je keuze ga je terug naar {host}.',
  consent_site: 'Website van de app: {host}',
  consent_unverified: 'Niet geverifieerde app. Iedereen kan een app onder elke naam registreren, dus de naam hierboven bewijst niets. Geregistreerd op {date}. Ga alleen verder als je deze koppeling zelf bent gestart en verwacht terug te gaan naar {host}.',
  consent_mode_live: 'Het krijgt een live sleutel: echte webinars, echte aanmeldingen.',
  consent_mode_test: 'Het krijgt een testsleutel, net als de sleutel waarmee je bent ingelogd.',
  consent_scope: 'Wat mag het doen?',
  scope_read: 'Alleen lezen: webinars, aanmeldingen, resultaten, chat en het auditlog. Het kan niets wijzigen.',
  scope_write: 'Lezen en schrijven: ook webinars maken en wijzigen, aanmeldingen toevoegen, in de live chat posten, follow-ups opstellen.',
  scope_admin: 'Volledige toegang: ook API-sleutels intrekken, webhooks verwijderen, accountinstellingen wijzigen en follow-up e-mails goedkeuren. API-sleutels en webhooks aanmaken blijft bij jou.',
  consent_expiry: 'De toegang blijft tot je hem intrekt onder Account, Gekoppelde apps. Elke actie staat in het auditlog.',
  allow: 'Toegang geven',
  deny: 'Weigeren',
  err_title: 'Dit koppelverzoek is niet geldig',
  err_client: 'De app die je hierheen stuurde is niet bij Webinarclose geregistreerd. Start de koppeling opnieuw vanuit de app.',
  err_redirect: 'Het terugkeeradres in dit verzoek klopt niet met wat de app registreerde. Voor je veiligheid stoppen we hier.',
  err_scope: 'Kies een van de toegangsniveaus op het formulier.',
  err_csrf: 'Dit formulier is verlopen. Start de koppeling opnieuw vanuit de app.',
  back_app: 'Naar je webinars',
};

export const OAUTH_COPY = { en, nl };
export const oauthCopyFor = (lang?: string): OAuthCopy => (lang === 'nl' ? nl : en);
