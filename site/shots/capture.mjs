// Screenshots for the site, from invented data. Run: node site/shots/capture.mjs
// Starts advisory against a throwaway ADVISORY_HOME, stubs GitHub in the browser (fake-api.js)
// and drives headless Chrome through each screen. Writes site/public/shots/*.webp.
// ponytail: macOS Chrome path; set CHROME to point elsewhere.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HERE = import.meta.dirname, ROOT = path.resolve(HERE, '../..'), OUT = path.resolve(HERE, '../public/shots');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'advisory-demo-')), PORT = 4300, BASE = `http://localhost:${PORT}`;
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const min = m => Date.now() - m * 60000, J = o => JSON.stringify(o, null, 2);
const w = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };

// ---------- invented team, PRs and reviews ----------
const review = (repo, n, title, author, extra) => {
  const [owner, name] = repo.split('/'), id = `${owner}__${name}__${n}`;
  return { id, owner, repo: name, n: String(n), url: `https://github.com/${repo}/pull/${n}`, dir: path.join(HOME, 'work', id),
    session: crypto.randomUUID(), turns: 3, log: [], chat: [], rounds: [], provider: 'claude', adversary: 'codex', rev: 3, revAt: min(30),
    gh: { state: 'OPEN', decision: 'REVIEW_REQUIRED' },
    pr: { title, body: '', author: { login: author }, baseRefName: 'main', headRefName: 'feature', headRefOid: 'abc123', additions: 214, deletions: 38, changedFiles: 7, files: [] },
    ...extra };
};
const plan412 = {
  tldr: { summary: 'Adds `DELETE /orgs/:id/members` for removing up to 50 members at once, with one audit event per member.', worries: ['A missing id rolls back the whole batch', 'Lock order vs. role sync', 'Clashes with #418 on audit pagination'] },
  understanding: 'Adds a bulk removal endpoint for org members. Each removal writes its own audit event and revokes the member\'s tokens. The whole batch runs in one transaction, so a single bad id fails it.',
  guidelines: ['`CONTRIBUTING.md`: every write path emits an audit event', '`AGENTS.md`: transactions take locks in table order (orgs, members, roles)', '`.github/pull_request_template.md`: list the permission checks'],
  approach: ['Trace the transaction in `members/bulk.ts` and check the lock order against `roles/sync.ts`', 'Check every removed member gets an audit event, including on partial failure', 'Confirm the permission check runs per member, not once per batch', 'Read the tests for the 50-member cap and the empty list'],
  mode: 'adversarial', mode_reason: 'It touches **permissions**, audit logging and a multi-row transaction. A second reviewer is worth it.',
};
const findings412 = {
  tldr: { summary: 'Solid endpoint with good tests. One real deadlock risk and an audit gap on partial failure.', worries: ['Deadlock with role sync', 'Audit events lost on rollback'] },
  summary: 'Well structured, and the tests cover the cap and the empty list. Two things need fixing before it merges.',
  problems: [
    { severity: 'blocker', title: 'Bulk remove can deadlock with role sync', path: 'src/members/bulk.ts', line: 42, detail: 'It locks `members` before `roles`, the reverse of `roles/sync.ts`.', proposal: 'Take the roles lock first, matching `AGENTS.md`.' },
    { severity: 'major', title: 'Audit events vanish when the batch rolls back', path: 'src/members/bulk.ts', line: 58, detail: 'Events are written inside the transaction.', proposal: 'Write a single "bulk removal failed" event after the rollback.' },
    { severity: 'nit', title: 'Cap is a magic number', path: 'src/members/bulk.ts', line: 12, detail: '`50` appears twice.', proposal: 'Pull it into `MAX_BULK_MEMBERS`.' },
  ],
  way_forward: 'Fix the lock order and the audit gap, then it\'s good to go.', verdict: 'COMMENT', notes: '',
};
const draft412 = {
  verdict: 'COMMENT',
  summary: 'Cheers for picking this up, Mira 🙌 Really tidy endpoint, and the tests for the cap and the empty list are spot on ✨\n\nTwo things before it goes in, both inline: a lock-order deadlock with role sync, and audit events getting lost on rollback. Nearly there 🔥',
  comments: [
    { path: 'src/members/bulk.ts', line: 42, body: 'blocker: this takes `members` before `roles`, the opposite of `roles/sync.ts`. Under load the two can deadlock 🐛 Grabbing roles first fixes it:\n\n```suggestion\n  await tx.lock(\'roles\', \'members\');\n```' },
    { path: 'src/members/bulk.ts', line: 58, body: 'suggestion: if the batch rolls back these events go with it. Could we write one "bulk removal failed" event after the rollback, so there\'s still a trail?' },
    { path: 'src/members/bulk.ts', line: 12, body: 'nit: `50` shows up twice, a `MAX_BULK_MEMBERS` const would keep them in step 🧹' },
  ],
  memory: { author: ['[acme/api] Writes thorough tests; check lock order on multi-table transactions'], repo: ['Transactions must lock orgs, members, roles in that order (AGENTS.md)'] },
};
const rounds412 = [
  { round: 1, critique: { agree: false, summary: 'Mostly right, one claim is wrong and one problem is missing.', points: [
    { kind: 'wrong', path: 'src/members/bulk.ts', line: 88, detail: 'Token revocation is per member, not per batch, so it can\'t leak across members.' },
    { kind: 'missed', path: 'src/members/bulk.ts', line: 42, detail: 'Lock order is reversed against `roles/sync.ts`. That can deadlock.' }] } },
  { round: 2, critique: { agree: true, summary: 'The revised findings hold up. Nothing material left.', points: [] } },
];
const related = [
  { number: 418, title: 'Paginate the audit log endpoint', url: 'https://github.com/acme/api/pull/418', author: 'dev-oduya', shared: ['src/audit/log.ts', 'src/audit/types.ts'] },
  { number: 409, title: 'Role sync retries', url: 'https://github.com/acme/api/pull/409', author: 'mira-osei', shared: [] },
];

const reviews = [
  review('acme/api', 412, 'Add bulk member removal', 'mira-osei', {
    stage: 'draft', status: 'waiting on you', mode: 'adversarial', since: min(4), plan: plan412, findings: findings412, draft: draft412, rounds: rounds412,
    tldr: findings412.tldr, related,
    chat: [
      { role: 'you', text: 'Is the deadlock real, or just theoretical?', at: min(9) },
      { role: 'claude', text: 'Real. `roles/sync.ts` runs every minute and takes **roles → members**. This PR takes **members → roles**, so a bulk removal during a sync can deadlock both. Swapping the order in `bulk.ts:42` is the whole fix.', at: min(8) },
      { role: 'you', text: 'Make the nit friendlier', at: min(6) },
      { role: 'claude', text: 'Done: it now reads as a tidy-up suggestion rather than a correction. Press apply to use it.', at: min(5) },
    ],
  }),
  review('acme/web', 1287, 'Move settings to the new form kit', 'tobi-k', {
    stage: 'findings', status: 'waiting on you', mode: 'adversarial', since: min(2),
    plan: { ...plan412, tldr: undefined, understanding: 'Moves the four settings forms onto the shared form kit.', approach: ['Check validation messages survive', 'Check keyboard order', 'Compare the bundle size'], mode: 'adversarial', mode_reason: 'Wide UI change.' },
    findings: { tldr: { summary: 'Moves the profile, team, billing and security forms onto the shared form kit. Deletes 600 lines of bespoke field code.', worries: ['Validation copy changes silently', 'Billing form loses autosave'] }, summary: 'A big, welcome cleanup.', problems: [{ severity: 'major', title: 'Billing form loses autosave', path: 'src/settings/BillingForm.tsx', line: 31, detail: 'The kit has no autosave hook yet.', proposal: 'Keep the old autosave until the kit has one.' }], way_forward: 'One fix.', verdict: 'COMMENT', notes: '',
      prior: [
        { n: 2, point: 'Email field lost its uniqueness check', status: 'resolved', evidence: '`ProfileForm.tsx:24` passes `validateUnique` to the kit field (commit a41e0c2)' },
        { n: 3, point: 'Submit button stays enabled while saving', status: 'resolved', evidence: 'The kit\'s `<Submit>` reads `isSubmitting` (`TeamForm.tsx:41`)' },
        { n: 4, point: 'Billing autosave removed', status: 'unresolved', evidence: 'Still no autosave in `BillingForm.tsx`; the new commits don\'t touch it' }] },
    passes: [{ at: min(60 * 26), head: '9f3c2a1b', title: 'Move settings to the new form kit', plan: {}, rounds: [],
      findings: { problems: [] },
      posted: [{ at: min(60 * 26), head: '9f3c2a1b', verdict: 'REQUEST_CHANGES', summary: 'Lovely cleanup, Tobi ✨ Three things before it lands, all inline.', comments: [
        { path: 'src/settings/ProfileForm.tsx', line: 22, body: 'major: the email field lost its async uniqueness check in the move.' },
        { path: 'src/settings/TeamForm.tsx', line: 40, body: 'minor: the submit button no longer disables while saving.' },
        { path: 'src/settings/BillingForm.tsx', line: 31, body: 'major: autosave is gone, the kit has no hook for it yet.' }] }] }],
    followups: [
      { path: '', line: 0, body: 'Lovely cleanup, Tobi ✨ Three things before it lands, all inline.', replies: [{ login: 'tobi-k', body: 'Thanks! Fixed the first two, autosave needs a kit change so I opened #1290 for it.', at: new Date(min(60 * 5)).toISOString() }], commits: [{ sha: 'a41e0c2', subject: 'fix(settings): keep the email uniqueness check' }, { sha: 'c9d1f07', subject: 'fix(settings): disable submit while saving' }] },
      { path: 'src/settings/ProfileForm.tsx', line: 22, body: 'major: the email field lost its async uniqueness check in the move.', url: 'https://github.com/acme/web/pull/1287', thread: 'T_1', replies: [{ login: 'tobi-k', body: 'Good catch, added back via `validateUnique`.', at: new Date(min(60 * 6)).toISOString() }], commits: [{ sha: 'a41e0c2', subject: 'fix(settings): keep the email uniqueness check' }] },
      { path: 'src/settings/TeamForm.tsx', line: 40, body: 'minor: the submit button no longer disables while saving.', url: 'https://github.com/acme/web/pull/1287', thread: 'T_2', resolved: true, replies: [], commits: [{ sha: 'c9d1f07', subject: 'fix(settings): disable submit while saving' }] },
      { path: 'src/settings/BillingForm.tsx', line: 31, body: 'major: autosave is gone, the kit has no hook for it yet.', url: 'https://github.com/acme/web/pull/1287', thread: 'T_3', replies: [{ login: 'tobi-k', body: 'Agreed, but it needs a kit change. Tracking in #1290, OK to follow up?', at: new Date(min(60 * 5)).toISOString() }], commits: [] },
    ],
    rounds: [{ round: 1, critique: { agree: false, summary: 'The autosave point is right. You missed a copy change.', points: [{ kind: 'missed', path: 'src/settings/SecurityForm.tsx', line: 18, detail: 'The 2FA error message changed wording without a design sign-off.' }] } }],
    tldr: { summary: 'Moves the profile, team, billing and security forms onto the shared form kit. Deletes 600 lines of bespoke field code.', worries: ['Validation copy changes silently', 'Billing form loses autosave'] },
    related: [{ number: 1288, title: 'Fix focus trap in the invite dialog', url: 'https://github.com/acme/web/pull/1288', author: 'lena-hart', shared: ['src/forms/kit/Field.tsx'] }],
  }),
  review('acme/infra', 88, 'Rotate the CI cache key on lockfile change', 'sam-ade', {
    stage: 'plan', status: 'waiting on you', since: min(12),
    plan: { tldr: { summary: 'Keys the CI dependency cache on the lockfile hash, so stale caches stop surviving upgrades.', worries: ['First run after merge is slow'] },
      understanding: 'Changes the cache key in the shared CI workflow from the branch name to a hash of `pnpm-lock.yaml`. Every job that restores the cache picks it up.',
      guidelines: ['`CONTRIBUTING.md`: CI changes need a note on expected build time'],
      approach: ['Check every job that restores the cache uses the new key', 'Check the restore-keys fallback still finds a warm cache', 'Look for jobs that write to the cache from forks'],
      mode: 'claude', mode_reason: 'Small, contained CI change. One careful reviewer is enough.' },
    tldr: { summary: 'Keys the CI dependency cache on the lockfile hash, so stale caches stop surviving upgrades.', worries: ['First run after merge is slow'] }, related: [],
  }),
  review('acme/api', 405, 'Rate limit the export endpoint', 'dev-oduya', { stage: 'posted', status: 'posted', since: min(300), gh: { state: 'OPEN', decision: 'APPROVED' }, plan: plan412, findings: findings412, draft: draft412 }),
  review('acme/web', 1279, 'Drop the legacy chart library', 'priya-n', { stage: 'posted', status: 'posted', since: min(900), gh: { state: 'MERGED', decision: 'APPROVED' }, plan: plan412, findings: findings412, draft: draft412 }),
];

// ---------- seed the throwaway home ----------
const style = fs.readFileSync(path.join(ROOT, 'style.example.md'), 'utf8');
for (const r of reviews) r.voice = crypto.createHash('sha1').update(style).digest('hex').slice(0, 10); // drafts match the current voice
for (const r of reviews) w(path.join(HOME, 'data/reviews', `${r.id}.json`), J(r));
w(path.join(HOME, 'data/style.md'), style);
w(path.join(HOME, 'data/memory/people/mira-osei.md'), '# @mira-osei\n\n- [acme/api] Writes thorough tests; check lock order on multi-table transactions ([#409](https://github.com/acme/api/pull/409), 2026-11-30)\n');
w(path.join(HOME, 'data/memory/repos/acme__api.md'), '# acme/api\n\n- Transactions must lock orgs, members, roles in that order (AGENTS.md) ([#409](https://github.com/acme/api/pull/409), 2026-11-30)\n');
w(path.join(HOME, 'data/desk.json'), J({ id: 'desk', file: path.join(HOME, 'data/desk.json'), dir: HOME, provider: 'claude', session: crypto.randomUUID(), turns: 1, log: [], chat: [
  { role: 'you', text: "What's riskiest in my inbox?", at: min(20) },
  { role: 'claude', text: 'Two stand out:\n\n- **https://github.com/acme/api/pull/418** paginates the audit log. It shares `src/audit/log.ts` with your bulk-removal review, so the two will conflict.\n- **https://github.com/acme/infra/pull/91** pins the CI base image. Small, but every pipeline depends on it.\n\nThe four flag PRs from the bot are routine.', at: min(19) },
] }));
// The lines the post preview quotes around each comment.
w(path.join(HOME, 'work/acme__api__412/src/members/bulk.ts'), Array.from({ length: 90 }, (_, i) => ({
  9: 'import { audit } from \'../audit\';', 10: '', 11: '// Removes up to 50 members in one go.', 12: 'export const cap = 50;',
  39: 'export async function removeMany(tx, orgId, ids) {', 40: '  if (ids.length > 50) throw new TooMany();', 41: '  // both locks up front', 42: '  await tx.lock(\'members\', \'roles\');',
  55: '  for (const id of ids) {', 56: '    await revokeTokens(tx, id);', 57: '    await tx.members.delete(id);', 58: '    await audit(tx, \'member.removed\', id);',
}[i + 1] ?? `  // ${i + 1}`)).join('\n'));

// ---------- run the app and the browser ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
const app = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], { env: { ...process.env, PORT, ADVISORY_HOME: HOME }, stdio: 'ignore' });
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=9334', `--user-data-dir=${path.join(HOME, 'chrome')}`, '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' });
let target;
for (let i = 0; i < 60 && !target; i++) { await sleep(250); try { target = (await (await fetch('http://127.0.0.1:9334/json')).json()).find(t => t.type === 'page'); } catch {} }
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise(r => (ws.onopen = r));
let n = 0; const pending = {};
// Avatars: initials on a colour from the login, never a real photo.
const face = login => {
  let h = 0; for (const c of login) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="hsl(${h} 45% 38%)"/><text x="16" y="21" font-family="sans-serif" font-size="14" font-weight="600" fill="#fff" text-anchor="middle">${login.replace(/[^a-z]/gi, '')[0].toUpperCase()}</text></svg>`;
};
ws.onmessage = m => {
  const d = JSON.parse(m.data);
  if (d.method === 'Fetch.requestPaused') {
    const login = decodeURIComponent(new URL(d.params.request.url).pathname.slice(1).replace(/\.png$/, ''));
    send('Fetch.fulfillRequest', { requestId: d.params.requestId, responseCode: 200, responseHeaders: [{ name: 'content-type', value: 'image/svg+xml' }], body: Buffer.from(face(login)).toString('base64') });
  }
  pending[d.id]?.(d.result ?? d.error);
};
const send = (method, params = {}) => new Promise(r => { const id = ++n; pending[id] = r; ws.send(JSON.stringify({ id, method, params })); });
await send('Page.enable');
await send('Fetch.enable', { patterns: [{ urlPattern: 'https://github.com/*' }] }); // nothing reaches GitHub
await send('Page.addScriptToEvaluateOnNewDocument', { source: fs.readFileSync(path.join(HERE, 'fake-api.js'), 'utf8') });
await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }); // still frames, no mid-animation

const shots = [
  ['desk', '/?shot=desk', 1440, 900],
  ['plan', '/?shot=plan#acme__infra__88', 1440, 900],
  ['findings', '/?shot=findings#acme__web__1287', 1440, 900, `talkView('rounds');`],
  ['followups', '/?shot=followups#acme__web__1287', 1440, 900, `talkView('chat'); [...document.querySelectorAll('.fu')].forEach(d => d.open = true); $('#stage .fus').scrollIntoView({ block: 'start' }); document.querySelector('.desk > :first-child').scrollBy(0, -60);`],
  ['working', '/?shot=working#acme__web__1287', 1440, 900, `talkView('chat'); $('#working').scrollIntoView({ block: 'end' });`],
  ['draft', '/?shot=draft#acme__api__412', 1440, 900],
  ['post', '/?shot=post#acme__api__412', 1440, 900, 'await postIt();'],
  ['decisions', '/?shot=decisions#acme__api__412', 1440, 900, `$('#card-findings').open = true; $('#card-findings').scrollIntoView({ block: 'start' });`],
];
fs.mkdirSync(OUT, { recursive: true });
for (const [name, url, width, height, js] of shots) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });
  await send('Page.navigate', { url: BASE + url });
  await sleep(2500);
  if (js) { const res = await send('Runtime.evaluate', { expression: `(async () => { ${js} })()`, awaitPromise: true }); if (res?.exceptionDetails) console.error(name, res.exceptionDetails.exception?.description); }
  await sleep(1200);
  const { data } = await send('Page.captureScreenshot', { format: 'webp', quality: 86 });
  fs.writeFileSync(path.join(OUT, `${name}.webp`), Buffer.from(data, 'base64'));
  console.log('✓', name);
}
chrome.kill(); app.kill();
await sleep(300);
fs.rmSync(HOME, { recursive: true, force: true });
