# Data protection (GDPR) for API users

## Roles

A tenant decides which attendees it registers and what it does with their data: the tenant is the
**controller**. Whoever runs the Webinarclose install stores and processes that data on the tenant's behalf:
the operator is the **processor**. If you self-host for your own webinars, you are both. Requests from attendees
(access, erasure) reach the tenant; the endpoints below let it answer them without contacting the operator.
Where the data lives is decided by where you run the server and the bucket.

## Endpoints

All need your API key and only ever touch your own account. An id of another account answers 404,
the same as an id that does not exist.

| Call | What it does | Answers |
|---|---|---|
| `DELETE /v1/registrations/{id}` | Erases one registration with its attendance, mail records and funnel events, and removes the viewer's name and identity from stored video events. | 200 `{ id, deleted: true }`, 404 |
| `POST /v1/contacts/erase` `{ "email": "..." }` | Erases one person across all your webinars (email is case-insensitive). Answers what was removed. Safe to repeat. | 200 `{ email, registrations, attendance, funnel_events, mail_outbox, events_scrubbed }`, 400 |
| `GET /v1/registrations/{id}/export` | Everything stored about one registration: the registration (without its join and unsubscribe tokens), webinar, attendance, funnel events, mails and video events of that viewer. | 200, 404 |
| `DELETE /v1/webinars/{id}` | Deletes a webinar with all its registrations and their data. A live webinar is refused: end it first. | 200 `{ id, deleted: true }`, 409 `webinar_live`, 404 |
| `GET /v1/tenant/export` | Downloads all data of your account as one JSON file (streamed). Never includes API keys or their hashes, nor registrants' join and unsubscribe tokens. The last key is `"complete": true`; without it the file was cut off. Tables are read page by page while it streams, so it is not one snapshot. One export per account at a time. | 200, 429 `export_in_progress` |
| `DELETE /v1/tenant` `{ "confirm": "DELETE" }` | Marks your account for deletion. See below. | 202 `{ tenant_id, deletion_requested_at, erase_after, message }`, 400, 403 `live_key_required`, 409 `webinar_live` |

Erasure cannot be undone. Referral counts of other registrants that came in through an erased
registrant's share link drop.

## Deleting your account

`DELETE /v1/tenant` with the body `{"confirm":"DELETE"}` and a live API key (`wc_live_...`; a test key gets
403 `live_key_required`):

- Pending reminder and confirmation mails are skipped at once.
- Your hosted pages, embeds, calendar files, CTA links and unsubscribe links answer 404.
- Every API call answers 410 `tenant_deleted`, except `GET /v1/tenant/export` (take your data with you)
  and `DELETE /v1/tenant` (a repeat call returns the original timestamps).
- 30 days later (`erase_after`) all data of the account is erased for good.
- It does **not** cancel a paid subscription. Cancel it separately.
- Refused while one of your webinars is live. To undo within the 30 days, ask the operator of the install.

## Retention

| Data | Kept |
|---|---|
| Video events (LiveKit webhooks) | 90 days, then deleted |
| Names, identities, metadata, session ids and track info inside those events | 7 days, then removed from the event (checked hourly and about 30 seconds after a restart) |
| Account marked for deletion | 30 days after the request, then erased with everything in it |
| Webinars, registrations, attendance, mails, funnel events | Until you delete them (or the account) |
