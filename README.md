# Airbnb → Slack relay with AI reply drafts

A small Google Apps Script that turns Airbnb guest messages into Slack alerts for a short-term rental team.
Each new guest message is posted to the Slack channel of the right house within about a minute, together with
an AI-written reply draft and a link back to the Airbnb conversation.

Nothing is ever sent to Airbnb. A person reads the draft, edits it if needed and sends it from the Airbnb app,
because Airbnb's Terms of Service do not allow automated interaction with the platform.

## How it works

1. Airbnb emails the host account for every new chat message
   (Account settings → Notifications → "Guest and host messages" → Email).
2. `Code.gs` runs every minute in the Gmail account that receives those emails and picks up new notifications.
3. It finds the house name in the subject and looks up that house's Slack channel. Unknown houses go to a
   `DEFAULT` channel, so no message is lost.
4. From the conversation quoted in the email it keeps only the newest guest message. Messages from the host side
   are skipped.
5. Claude writes a reply draft using only that house's information. The prompt forbids contact details, links,
   door codes, off-platform payments, new rules and refund promises. Without an API key, or if the call fails,
   the alert still goes out without a draft.
6. The alert is posted to Slack with the original message, the draft and an "Open in Airbnb" link. Messages with
   urgent words (leak, locked out, refund, …) are flagged and can mention someone.
7. An hourly heartbeat warns the `DEFAULT` channel if the relay has not run for 10 minutes and posts a daily
   "still running" count, so silence itself means trouble.

```
Airbnb ──email──▶ Gmail ──every minute──▶ Apps Script ──▶ Claude (reply draft)
                                              │
                                              └──▶ Slack channel of the house (alert + draft + link)
```

## Setup

1. In Airbnb, turn on email notifications for guest and host messages.
2. In the Gmail account that receives them, open [script.google.com](https://script.google.com), create a
   project and paste in `Code.gs`.
3. Add these under Project settings → Script properties (never in the code):

| Property | Value |
| --- | --- |
| `SLACK_WORKFLOW_URL` | Webhook of a Slack Workflow Builder workflow (paid Slack plan) that takes the text variables `channel`, `unit`, `guest`, `message`, `draft`, `link`, `urgent` and posts them to `channel` |
| `SLACK_CHANNELS` | `{"<house name as shown in Airbnb>": "<Slack channel ID>", "DEFAULT": "<channel ID>"}` |
| `SLACK_WEBHOOKS` | Alternative to the two above on free Slack: `{"<house name>": "<incoming webhook URL>", "DEFAULT": "<URL>"}` |
| `HOUSE_INFO` | `{"<house name>": "check-in, wifi, parking, rules, FAQ …"}` (no door codes) |
| `ANTHROPIC_API_KEY` | Optional. Without it, alerts are posted without a draft |
| `URGENT_MENTION` | Optional, e.g. `<!channel>` or `<@U0123ABC>` |

4. Run `setup()` once and grant the permissions. It creates the Gmail label and the two time triggers.
5. Send a test message to one of your listings from another account and check that it appears in Slack.

## Status

Early version, not yet run against live Airbnb traffic. The email parsing (`MESSAGE_SUBJECT`, `parse_()`,
`findLink_()`) was written against sample emails and still needs checking against a real Airbnb notification,
since their format is not documented.

## Notes

- Webhook URLs and API keys are secrets: keep them in Script properties only.
- Processed message IDs are stored per message, so a failure halfway does not cause repeated alerts.
- Labels in the parser cover English and Korean Airbnb emails.
