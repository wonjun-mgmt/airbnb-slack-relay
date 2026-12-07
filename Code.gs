/**
 * Airbnb guest messages -> per-house Slack channels with an AI reply draft (Google Apps Script, every minute).
 *
 * How it works: Airbnb emails the host account for every new chat message (Account settings ->
 * Notifications -> "Guest and host messages" -> Email). This script reads those emails from the Gmail
 * inbox it is installed in, takes the newest guest message, asks Claude for a reply draft based on the
 * house information, and posts message + draft + "open in Airbnb" link to that house's Slack channel.
 * Nothing is ever sent to Airbnb: a person pastes the draft into the Airbnb app (Terms of Service 11.1).
 *
 * Status: MESSAGE_SUBJECT, parse_() and findLink_() were written against sample emails and still need checking
 * against a real notification email. Messages whose house is not recognised go to the DEFAULT channel, so nothing is lost.
 *
 * Setup (Script properties, never in this file). Two ways to reach Slack; the workflow way wins when both are set:
 *   SLACK_WORKFLOW_URL Slack Workflow Builder webhook (paid plan; e.g. a workflow named "Airbnb Inquiry Alerts"). It takes
 *                      the variables channel (Slack channel ID), unit, guest, message, draft, link, urgent and posts
 *                      "{urgent}{unit} / {guest} / {message} / {draft} / {link}" to that channel. One URL for all houses.
 *   SLACK_CHANNELS     JSON {"<house name as it appears in Airbnb>": "<channel ID, e.g. C0123456789>", ..., "DEFAULT": "<channel ID>"}
 *   SLACK_WEBHOOKS     (older way) JSON {"<house name>": "<incoming webhook url>", ..., "DEFAULT": "<webhook url>"}
 *   HOUSE_INFO         JSON {"<house name>": "check-in, wifi, parking, rules, FAQ ...", ...}; no door codes
 *   ANTHROPIC_API_KEY  Anthropic API key; without it the alert is posted without a draft
 *   URGENT_MENTION     optional, e.g. "<!channel>" or "<@U0123ABC>", added to urgent messages
 * Then run setup() once to create the label and the triggers.
 */

const QUERY = 'from:(airbnb.com) newer_than:2d';
const MESSAGE_SUBJECT = /^(RE:|Re:)|Inquiry|Message|message|문의|메시지/;   // TODO: confirm with a real notification email
const GUEST_LABELS = ['예약자', 'Guest', 'Booker'];
const HOST_LABELS = ['호스트', 'Host', 'Co-host', '공동 호스트'];
const LABEL = 'slack-sent';
const KEEP_IDS = 500;
const URGENT_WORDS = ['urgent', 'emergency', 'locked out', 'lockout', 'leak', 'flood', 'fire', 'police', 'broken', 'no hot water',
  'no heat', 'noise', 'refund', 'complaint', 'cancel', '긴급', '문이 안', '누수', '환불', '고장', '소음'];

const MODEL = 'claude-opus-5-5';
const DRAFT_RULES = `You draft replies from a short-term rental host team to Airbnb guests.
A staff member reads your draft and sends it from the Airbnb app, so write only the message itself.
- Reply in the guest's language, warm and brief (2-5 sentences).
- Use only facts from HOUSE INFO and the conversation. If the answer is not there, say a team member will confirm shortly.
- Never include phone numbers, email addresses, links, door or lock codes, or anything about paying or booking outside Airbnb.
- Never add new house rules, fees or fines, and never promise refunds, discounts or compensation.
- For emergencies (leaks, lockouts, safety), acknowledge, say the team has been alerted and is responding now.`;

const props = () => PropertiesService.getScriptProperties();

function setup() {
  GmailApp.getUserLabelByName(LABEL) || GmailApp.createUserLabel(LABEL);
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('relay').timeBased().everyMinutes(1).create();
  ScriptApp.newTrigger('heartbeat').timeBased().everyHours(1).create();
}

function relay() {
  const hooks = targets_();
  const done = JSON.parse(props().getProperty('done_ids') || '[]');
  const label = GmailApp.getUserLabelByName(LABEL);
  // Threads are not skipped by label: a guest's later messages land in the same Gmail thread.
  for (const thread of GmailApp.search(QUERY, 0, 30)) {
    for (const msg of thread.getMessages()) {
      if (done.includes(msg.getId()) || !MESSAGE_SUBJECT.test(msg.getSubject())) continue;
      done.push(msg.getId());
      const p = parse_(msg.getSubject(), msg.getPlainBody());
      if (p.fromHost) continue;                              // our own side's messages are not alerts
      const house = Object.keys(hooks).find(h => h !== 'DEFAULT' && p.house.toLowerCase().includes(h.toLowerCase()));
      const url = hooks[house] || hooks.DEFAULT;
      if (!url) throw new Error('No Slack target for "' + p.house + '" and no DEFAULT');
      const draft = draft_(house, p), link = findLink_(msg.getBody());
      if (workflowUrl_()) postWorkflow_(url, fields_(p, msg, house, draft, link));
      else post_(url, format_(p, msg, house, draft, link));
      thread.addLabel(label);
      props().setProperties({ done_ids: JSON.stringify(done.slice(-KEEP_IDS)),   // saved per message: no repeats after a later failure
        sent_today: String(Number(props().getProperty('sent_today') || 0) + 1) });
    }
  }
  props().setProperties({ done_ids: JSON.stringify(done.slice(-KEEP_IDS)), last_run: new Date().toISOString() });
}

/**
 * Airbnb subjects usually read "RE: Reservation at <house> for <dates>". The body repeats recent messages as
 * blocks of "<name> / <role label> / <text>"; the newest block is the last one.
 */
function parse_(subject, body) {
  const m = subject.match(/(?:[Rr]eservation|[Ii]nquiry|[Rr]equest) (?:at|for) (.+?)(?: for |, |$)/);
  const lines = body.replace(/\r/g, '').split('\n').map(s => s.trim()).filter(Boolean);
  let last = -1, role = '';
  lines.forEach((l, i) => {
    if (GUEST_LABELS.includes(l)) { last = i; role = 'guest'; }
    if (HOST_LABELS.includes(l)) { last = i; role = 'host'; }
  });
  const block = last >= 0 ? lines.slice(last + 1, last + 15) : lines.slice(0, 25);
  return {
    house: m ? m[1].trim() : '', subject: subject, fromHost: role === 'host',
    guest: last > 0 ? lines[last - 1] : '', text: block.join('\n').slice(0, 1500),
  };
}

/** First Airbnb link that looks like the conversation (button in the email). TODO: confirm with a real email. */
function findLink_(html) {
  const links = (html.match(/href="(https:\/\/[^"]*airbnb\.[^"]+)"/g) || []).map(s => s.slice(6, -1));
  return links.find(u => /thread|messag|inbox|reservation/i.test(u)) || '';
}

/** Ask Claude for a reply draft; returns '' when no key is set or the request fails, so the alert still goes out. */
function draft_(house, p) {
  const key = props().getProperty('ANTHROPIC_API_KEY');
  if (!key) return '';
  const info = JSON.parse(props().getProperty('HOUSE_INFO') || '{}')[house] || '(no house information on file)';
  const r = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { 'x-api-key': key, 'anthropic-version': '2026-10-21', 'anthropic-beta': 'server-side-fallback-2026-07-01' },
    payload: JSON.stringify({
      model: MODEL, max_tokens: 8000, fallbacks: 'default', output_config: { effort: 'low' },
      system: DRAFT_RULES,
      messages: [{ role: 'user', content: 'HOUSE INFO (' + (house || 'unknown house') + '):\n' + info +
        '\n\nLatest Airbnb conversation (newest guest message last):\n' + p.subject + '\n' + p.text +
        '\n\nWrite the reply draft.' }],
    }),
  });
  if (r.getResponseCode() !== 200) { console.error('Claude ' + r.getResponseCode() + ': ' + r.getContentText()); return ''; }
  const res = JSON.parse(r.getContentText());
  if (res.stop_reason === 'refusal') return '';
  return res.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
}

/** Where alerts go: house -> channel ID (workflow way) or house -> incoming webhook URL (older way). */
function targets_() {
  return JSON.parse(props().getProperty(workflowUrl_() ? 'SLACK_CHANNELS' : 'SLACK_WEBHOOKS') || '{}');
}

function workflowUrl_() {
  return props().getProperty('SLACK_WORKFLOW_URL') || '';
}

/** Variables for the Slack workflow; labels travel inside the values so the workflow message stays a plain template. */
function fields_(p, msg, house, draft, link) {
  const urgent = URGENT_WORDS.some(w => p.text.toLowerCase().includes(w));
  return {
    urgent: urgent ? '🚨 Urgent · ' : '📩 New inquiry · ',
    unit: house || '(unit not recognized) ' + p.house,
    guest: 'Guest: ' + (p.guest || '(name not found)') + ' · ' + Utilities.formatDate(msg.getDate(), 'America/Vancouver', 'MM-dd HH:mm'),
    message: p.subject + '\n' + p.text,
    draft: draft ? 'Reply draft (check it, then send it yourself in the Airbnb app):\n' + draft : '(no reply draft)',
    link: link ? 'Open in Airbnb: ' + link : 'Please reply in the Airbnb chat.',
  };
}

function postWorkflow_(channel, fields) {
  const body = Object.assign({ channel: channel }, fields);
  const r = UrlFetchApp.fetch(workflowUrl_(), { method: 'post', contentType: 'application/json', payload: JSON.stringify(body),
    muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) throw new Error('Slack workflow ' + r.getResponseCode() + ': ' + r.getContentText());
}

/** Plain notice (heartbeat) to the DEFAULT target, either way. */
function notice_(text) {
  const def = targets_().DEFAULT;
  if (!def) return;
  if (workflowUrl_()) postWorkflow_(def, { urgent: '⚙️ System · ', unit: 'Airbnb → Slack alerts', guest: 'Status check', message: text, draft: '-', link: '-' });
  else post_(def, text);
}

function format_(p, msg, house, draft, link) {
  const urgent = URGENT_WORDS.some(w => p.text.toLowerCase().includes(w));
  const mention = urgent ? (props().getProperty('URGENT_MENTION') || '') + ' ' : '';
  return (urgent ? ':rotating_light: *Urgent* ' : ':envelope: *New inquiry* ') + mention + (house ? '' : '(unit not recognized) ') +
    (p.guest ? p.guest + ' · ' : '') + Utilities.formatDate(msg.getDate(), 'America/Vancouver', 'MM-dd HH:mm') +
    '\n*' + p.subject + '*\n```' + p.text + '```' +
    (draft ? '\n*Reply draft* (check it, then copy it into the Airbnb app)\n```' + draft + '```' : '') +
    (link ? '\n<' + link + '|Open in Airbnb>' : '\nPlease reply in the Airbnb chat.');
}

function post_(url, text) {
  const r = UrlFetchApp.fetch(url, { method: 'post', contentType: 'application/json', payload: JSON.stringify({ text: text }),
    muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) throw new Error('Slack ' + r.getResponseCode() + ': ' + r.getContentText());
}

/**
 * Hourly check: warns the DEFAULT channel if relay() has not finished a run in the last 10 minutes, and at 09:00
 * Vancouver time posts a daily "still running" note with the count of the last 24 h, so silence itself means trouble.
 */
function heartbeat() {
  const last = props().getProperty('last_run');
  if (!targets_().DEFAULT) return;
  if (!last || Date.now() - new Date(last).getTime() > 10 * 60000) {
    notice_(':warning: Airbnb → Slack alerts seem to have stopped. Last run: ' + (last || 'none'));
  } else if (Utilities.formatDate(new Date(), 'America/Vancouver', 'H') === '9') {
    notice_(':white_check_mark: Alerts are running · last 24 h: ' + (props().getProperty('sent_today') || 0) +
      ' sent · last check ' + Utilities.formatDate(new Date(last), 'America/Vancouver', 'MM-dd HH:mm'));
    props().setProperty('sent_today', '0');
  }
}

/** Status endpoint for an outside watchdog (deploy as a web app): returns the last run time as JSON. */
function doGet() {
  return ContentService.createTextOutput(JSON.stringify({ last_run: props().getProperty('last_run') }))
    .setMimeType(ContentService.MimeType.JSON);
}
