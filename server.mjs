#!/usr/bin/env node
// PR review assistant. Stages, each gated by you:
//   plan (Claude proposes approach + mode) → findings (Claude alone, or Claude vs Codex) → draft (comments) → posted
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(`advisory: a local desk for reviewing pull requests.

  advisory            start it on http://localhost:4141

  PORT=4242           use another port
  ADVISORY_HOME=dir   keep data and checkouts somewhere else (default ~/.advisory)

Needs gh and claude logged in, and codex for adversarial reviews.`);
  process.exit(0);
}

const ROOT = import.meta.dirname;
const PORT = Number(process.env.PORT || 4141);
// Installed copies keep state in ~/.advisory, since npm replaces the package folder on upgrade.
// A git checkout that already has data/ keeps using it.
const HOME = process.env.ADVISORY_HOME || (fs.existsSync(path.join(ROOT, 'data')) ? ROOT : path.join(os.homedir(), '.advisory'));
const WORK = path.join(HOME, 'work');        // PR checkouts
const DATA = process.env.ADVISORY_DATA || path.join(HOME, 'data'); // everything worth keeping, in a git repo of its own
const SAVED = path.join(DATA, 'reviews');    // review state
const MEM = path.join(DATA, 'memory');       // people/*.md, repos/*.md — plain markdown, edit freely
const STYLE = path.join(DATA, 'style.md');
const SETTINGS = path.join(DATA, 'settings.json');
const DESK = path.join(DATA, 'desk.json');
fs.mkdirSync(DATA, { recursive: true });
for (const f of ['reviews', 'memory', 'style.md', 'settings.json', 'desk.json']) // one-time move from the old layout
  if (fs.existsSync(path.join(ROOT, f)) && !fs.existsSync(path.join(DATA, f))) fs.renameSync(path.join(ROOT, f), path.join(DATA, f));
if (!fs.existsSync(STYLE)) fs.copyFileSync(path.join(ROOT, 'style.example.md'), STYLE); // a starter voice, yours to rewrite in settings
const MAX_CODEX_ROUNDS = 3;
const STAGES = ['plan', 'findings', 'draft', 'posted'];
for (const d of [WORK, SAVED, path.join(MEM, 'people'), path.join(MEM, 'repos')]) fs.mkdirSync(d, { recursive: true });

// Read-only tools only: the agents must never push or post anything themselves.
const CLAUDE_TOOLS = 'Read,Grep,Glob,Bash(git diff:*),Bash(git log:*),Bash(git show:*),Bash(git blame:*),Bash(gh pr view:*),Bash(gh pr diff:*),Bash(ls:*)';

const str = { type: 'string' }, strs = { type: 'array', items: str };
const TLDR = {
  type: 'object', required: ['summary', 'worries'],
  description: 'A glance-sized overview for the reviewer. Plain words, no preamble, no hedging',
  properties: {
    summary: { type: 'string', maxLength: 280, description: 'What the PR changes and why, in 1-2 short sentences' },
    worries: { type: 'array', maxItems: 3, items: { type: 'string', maxLength: 120 }, description: 'Up to 3 likely points of contention or risk, a few words each. Empty if none' },
  },
};
const TLDR_SCHEMA = { type: 'object', required: ['tldr'], properties: { tldr: TLDR } };
const PRIOR = {
  type: 'array', description: 'Re-reviews only: one entry per follow-up #n from the earlier review, saying where it stands now. Empty on a first review',
  items: {
    type: 'object', required: ['n', 'point', 'status', 'evidence'],
    properties: {
      n: { type: 'integer', description: 'The follow-up number, #n' },
      point: { type: 'string', description: 'The earlier point, in a few words' },
      status: { enum: ['resolved', 'partly', 'unresolved', 'withdrawn'], description: 'withdrawn: you no longer think it was right, or the author convinced you' },
      evidence: { type: 'string', description: 'What you think now, from the code rather than their reply: where and how it was (or wasn\'t) fixed' },
    },
  },
};
const PLAN_SCHEMA = {
  type: 'object', required: ['tldr', 'understanding', 'guidelines', 'approach', 'mode', 'mode_reason', 'prior'],
  properties: {
    tldr: TLDR,
    understanding: { type: 'string', description: 'What the PR does and why, in 2-4 sentences' },
    guidelines: { ...strs, description: 'Repo guideline files found and the rules in them that matter for this PR' },
    approach: { ...strs, description: 'Ordered steps you will take to review it: what to check, where, and why' },
    mode: { enum: ['claude', 'adversarial'] },
    mode_reason: str,
    prior: PRIOR,
  },
};
const FINDINGS_SCHEMA = {
  type: 'object', required: ['tldr', 'summary', 'problems', 'way_forward', 'verdict', 'notes', 'prior'],
  properties: {
    tldr: { ...TLDR, description: 'The overview again, with worries now based on what you actually found' },
    summary: { type: 'string', description: 'Overall assessment, written for the user (not the author)' },
    problems: {
      type: 'array',
      items: {
        type: 'object', required: ['severity', 'title', 'path', 'line', 'detail', 'proposal'],
        properties: {
          severity: { enum: ['blocker', 'major', 'minor', 'nit'] }, title: str,
          path: { type: 'string', description: 'empty if not file-specific' },
          line: { type: 'integer', description: 'line in the NEW file, 0 if not line-specific' },
          detail: { type: 'string', description: 'what is wrong, with evidence' },
          proposal: { type: 'string', description: 'proposed fix' },
        },
      },
    },
    way_forward: { type: 'string', description: 'What should happen next with this PR' },
    verdict: { enum: ['APPROVE', 'COMMENT', 'REQUEST_CHANGES'] },
    notes: { type: 'string', description: 'What you checked, doubts, and replies to the adversarial reviewer' },
    prior: PRIOR,
  },
};
const DRAFT_SCHEMA = {
  type: 'object', required: ['verdict', 'summary', 'comments', 'memory'],
  properties: {
    verdict: { enum: ['APPROVE', 'COMMENT', 'REQUEST_CHANGES'] },
    summary: { type: 'string', description: 'Top-level review body posted to GitHub, in the user\'s style' },
    comments: {
      type: 'array',
      items: {
        type: 'object', required: ['path', 'line', 'body'],
        properties: { path: str, line: { type: 'integer', description: 'line in the NEW file, must be in the diff' }, body: str },
      },
    },
    memory: {
      type: 'object', required: ['author', 'repo'],
      properties: {
        author: { type: 'array', maxItems: 3, items: { type: 'string', maxLength: 200, pattern: '^\\[(general|[\\w.-]+/[\\w.-]+)\\] ' },
                  description: 'Notes about the PR author. Each starts with [general] or [owner/repo] to say where it applies' },
        repo: { type: 'array', maxItems: 3, items: { type: 'string', maxLength: 200 }, description: 'Notes about this repo' },
      },
    },
  },
};
// OpenAI strict mode: every property required, no extras.
const CHALLENGE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['agree', 'summary', 'points'],
  properties: {
    agree: { type: 'boolean' }, summary: str,
    points: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['kind', 'path', 'line', 'detail'],
        properties: { kind: { type: 'string', enum: ['wrong', 'missed', 'drop'] }, path: str, line: { type: 'integer' }, detail: str },
      },
    },
  },
};
const SCHEMAS = { plan: PLAN_SCHEMA, findings: FINDINGS_SCHEMA, draft: DRAFT_SCHEMA };
// Revise and apply send back only what changed, so a one-line change is a one-line answer.
const EDITS_SCHEMA = {
  type: 'object', required: ['set', 'remove'],
  properties: {
    set: { type: 'array', items: { type: 'object', required: ['at', 'text', 'json'], properties: {
      at: { type: 'string', description: 'Slash path into the JSON, e.g. "summary", "comments/2/body", "problems/0/proposal". "comments/-" appends' },
      text: { type: 'string', description: 'The new value when it is a string, else empty' },
      json: { type: 'string', description: 'The new value as JSON when it is not a string (an object, number or list), else empty' } } } },
    remove: { type: 'array', items: { type: 'string' }, description: 'Paths of list items to delete, e.g. "comments/3"' },
  },
};
const EDITS_HOW = 'Reply with only the edits to that JSON, not the whole thing. Leave everything you are not changing alone. Everything you need is above, so you shouldn\'t need any tools.';
function applyEdits(doc, { set, remove }) {
  const out = structuredClone(doc);
  const walk = at => {
    const keys = at.split('/').filter(Boolean), last = keys.pop();
    let o = out;
    for (const k of keys) { o = o?.[k]; if (!o || typeof o !== 'object') throw new Error(`there's no ${at}`); }
    return [o, last];
  };
  for (const { at, text, json } of set) {
    const [o, k] = walk(at), v = json ? JSON.parse(json) : text;
    if (Array.isArray(o) && k === '-') { o.push(v); continue; }
    if (!(k in o)) throw new Error(`there's no ${at}`);
    o[k] = typeof o[k] === 'number' ? Number(v) : v;
  }
  const idx = at => Number(at.split('/').pop());
  for (const at of [...remove].sort((a, b) => idx(b) - idx(a))) { // back to front, so earlier indexes stay put
    const [o, k] = walk(at);
    if (!Array.isArray(o) || !(k in o)) throw new Error(`can't remove ${at}`);
    o.splice(Number(k), 1);
  }
  return out;
}

function sh(cmd, args, { cwd, input, onLine } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd });
    let out = '', err = '', partial = '';
    p.stdout.on('data', d => {
      out += d;
      if (!onLine) return;
      const lines = (partial + d).split('\n'); partial = lines.pop();
      for (const l of lines) if (l.trim()) try { onLine(JSON.parse(l)); } catch {} // a bad event never breaks the run
    });
    p.stderr.on('data', d => (err += d));
    p.on('error', reject);
    p.on('close', code => code ? reject(new Error(`${cmd} ${args.slice(0, 2).join(' ')} failed: ${(err || out).slice(-2000)}`)) : resolve(out));
    p.stdin.end(input ?? '');
  });
}

const read = f => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
const safe = s => s.replace(/[^\w.-]/g, '_');
const personFile = login => path.join(MEM, 'people', `${safe(login)}.md`);
const repoFile = r => path.join(MEM, 'repos', `${safe(r.owner)}__${safe(r.repo)}.md`);
const J = o => JSON.stringify(o, null, 2);
const memoryRules = r => `- memory: notes for whoever reviews the NEXT PR. Keep one only if it would change what that reviewer checks or says. Most PRs add nothing, and empty is the right answer then.
  - Concise: one fact per note, under ~25 words, no PR narrative ("in this PR…"), no praise of this PR.
  - Don't repeat or reword anything already in memory (below).
  - author = how @${r.pr.author.login} works: recurring pitfalls, strengths, habits, what they own or know well.
    Start each with a scope tag: [${r.owner}/${r.repo}] if it's about working in this repo, [general] if it holds anywhere
    (e.g. "[general] Writes thorough PR descriptions; trust them but check the tests", "[${r.owner}/${r.repo}] Tends to skip the snapshot justification CLAUDE.md asks for").
  - repo = architecture facts, hidden dependencies, areas that break together, review gotchas.

${known(r)}`;
// A re-review starts from the last one: what was posted, and the commit it was posted on.
const lastPass = r => r.passes?.at(-1);
const priorText = r => {
  const p = lastPass(r); if (!p) return '';
  const posts = p.posted.map((x, i) => `${p.posted.length > 1 ? `Review ${i + 1}` : 'The review'} (${x.verdict}):\n${x.summary}\n${x.comments.map(c => `- ${c.path}:${c.line}: ${c.body}`).join('\n')}`).join('\n\n');
  const since = r.sinceRef ? `\`git diff ${r.sinceRef}...HEAD\` shows what changed since (\`git log ${r.sinceRef}..HEAD\` for the commits)` : 'The earlier commit is gone (force-push?), so compare against the whole diff';
  return `THIS IS A RE-REVIEW (pass ${r.passes.length + 1}). The author was asked to address an earlier review, posted on ${p.head?.slice(0, 7) || 'an earlier commit'}. ${since}.
What was posted then:
${posts}

The findings behind it:
${J(p.findings?.problems || [])}`;
};
// For a re-review: each thing we asked last time, what the author said back, and the commits since that touch it.
// Facts come from GitHub and git, not the agent, so they can't be made up.
async function followups(r) {
  const p = lastPass(r), R = `repos/${r.owner}/${r.repo}`, since = Math.min(...p.posted.map(x => x.at));
  const lines = async a => (await sh('gh', ['api', '--paginate', a, '--jq', '.[]'])).split('\n').filter(Boolean).map(l => JSON.parse(l));
  me ||= (await sh('gh', ['api', 'user', '--jq', '.login'])).trim();
  const [threads, talk, reviews, convs] = await Promise.all([lines(`${R}/pulls/${r.n}/comments`), lines(`${R}/issues/${r.n}/comments`), lines(`${R}/pulls/${r.n}/reviews`), reviewThreads(r)]);
  const ids = new Set(p.posted.map(x => x.review).filter(Boolean));
  const ours = threads.filter(c => !c.in_reply_to_id && c.user.login === me && (ids.size ? ids.has(c.pull_request_review_id) : Date.parse(c.created_at) >= since - 6e4));
  const reply = c => ({ login: c.user.login, body: c.body, at: c.created_at });
  const range = r.sinceRef ? [`${r.sinceRef}..HEAD`] : [`--since=${new Date(since).toISOString()}`, 'HEAD'];
  const commits = async (...paths) => (await sh('git', ['log', '--format=%h%x09%s', ...range, '--', ...paths], { cwd: r.dir })).split('\n').filter(Boolean).map(l => { const [sha, ...m] = l.split('\t'); return { sha, subject: m.join('\t') }; });
  const asked = p.posted.flatMap(x => x.comments);
  const items = [{ path: '', line: 0, body: p.posted.map(x => x.summary).join('\n\n'),
    replies: [...talk, ...reviews.filter(v => v.body)].filter(c => c.user.login !== me && Date.parse(c.created_at || c.submitted_at) > since).map(c => reply({ ...c, created_at: c.created_at || c.submitted_at })),
    commits: await commits() }];
  for (const c of asked) {
    const gh = ours.find(o => o.path === c.path && (o.line ?? o.original_line) === Number(c.line)) || ours.find(o => o.path === c.path && o.body.trim() === c.body.trim());
    const conv = gh && convs.find(t => t.first === gh.id);
    items.push({ path: c.path, line: Number(c.line), body: c.body, url: gh?.html_url, thread: conv?.id, resolved: !!conv?.isResolved,
      replies: gh ? threads.filter(t => t.in_reply_to_id === gh.id && t.user.login !== me).map(reply) : [], commits: await commits(c.path) });
  }
  return items;
}
// GitHub's resolve button lives on review threads, which only GraphQL exposes.
// ponytail: first 100 threads; paginate if a PR ever has more.
async function reviewThreads(r) {
  const q = 'query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100){nodes{id isResolved comments(first:1){nodes{databaseId}}}}}}}';
  const d = JSON.parse(await sh('gh', ['api', 'graphql', '-f', `query=${q}`, '-F', `o=${r.owner}`, '-F', `r=${r.repo}`, '-F', `n=${r.n}`]));
  return d.data.repository.pullRequest.reviewThreads.nodes.map(t => ({ id: t.id, isResolved: t.isResolved, first: t.comments.nodes[0]?.databaseId }));
}
// Threads worth closing: the agent says the point is resolved (or it was wrong), and it's still open on GitHub.
const resolvable = (r, prior = r.findings?.prior) => (r.followups || []).map((f, i) => ({ ...f, n: i + 1 }))
  .filter(f => f.thread && !f.resolved && ['resolved', 'withdrawn'].includes(prior?.find(p => p.n === f.n)?.status)).map(f => f.n);
const followupText = r => r.followups?.length ? `Follow-ups from the earlier review. For each one: what we asked, what came back, and the commits since that touch it.
${r.followups.map((f, i) => `#${i + 1} ${f.path ? `${f.path}:${f.line}` : '(the review summary)'}
  We asked: ${f.body.replace(/\n+/g, ' ').slice(0, 600)}
  Replies: ${f.replies.length ? f.replies.map(x => `@${x.login}: ${x.body.replace(/\n+/g, ' ').slice(0, 400)}`).join(' | ') : 'none'}
  Commits: ${f.commits.length ? f.commits.map(c => `${c.sha} ${c.subject}`).join('; ') : 'none'}`).join('\n')}` : '';
const known = r => `What we know about @${r.pr.author.login} from past reviews:
${read(personFile(r.pr.author.login)) || '(nothing yet)'}

What we know about ${r.owner}/${r.repo}:
${read(repoFile(r)) || '(nothing yet)'}`;

// ---- review state (in memory, mirrored to reviews/*.json) ----
let me = ''; // your GitHub login, for the post preview
// Which CLI runs each agent: main (the desk, tidy), pr (each review's session) and adversarial (the challenger).
const PROVIDERS = { claude: 'Claude', codex: 'Codex' };
const agents = () => ({ main: 'claude', pr: 'claude', adversarial: 'codex', ...JSON.parse(read(SETTINGS) || '{}').agents });
const nameOf = p => PROVIDERS[p] || p;
const DESK_TOOLS = 'Read,Grep,Glob,Bash(gh pr list:*),Bash(gh pr view:*),Bash(gh pr diff:*),Bash(gh search prs:*),Bash(ls:*)';
const deskPrompt = () => `You are the user's review desk: the place they plan their PR reviews from. Your cwd is the advisory app.
- memory/people/<login>.md and memory/repos/<owner>__<repo>.md: notes from past reviews. Author notes are tagged [general] or [owner/repo].
- reviews/*.json: every review in progress or done (pr, stage, status, plan, findings, draft, tldr, related).
- Their review requests: gh search prs --review-requested=@me --state=open
You are read-only and never post to GitHub. Answer briefly and concretely. Always write PRs as full https://github.com/... links, so the user can start a review from them.`;
const desk = fs.existsSync(DESK) ? { provider: 'claude', ...JSON.parse(read(DESK)), file: DESK, busy: false } : { id: 'desk', file: DESK, dir: ROOT, provider: agents().main, session: crypto.randomUUID(), turns: 0, log: [], chat: [] };
// Every memory file, keyed by its path under memory/.
const memFiles = () => ['people', 'repos'].flatMap(d => fs.existsSync(path.join(MEM, d))
  ? fs.readdirSync(path.join(MEM, d)).filter(f => f.endsWith('.md')).map(f => `${d}/${f}`) : []);
const TIDY_SCHEMA = {
  type: 'object', required: ['summary', 'files'],
  properties: {
    summary: { type: 'string', description: 'What you changed, in a sentence or two' },
    files: { type: 'array', description: 'Only the files you changed', items: { type: 'object', required: ['path', 'content'], properties: { path: str, content: str } } },
  },
};
const idleAgents = r => ({ pr: { state: 'idle', provider: r.provider }, adversarial: { state: 'idle', provider: r.adversary } });
const reviews = {};
for (const f of fs.readdirSync(SAVED)) {
  const r = JSON.parse(fs.readFileSync(path.join(SAVED, f), 'utf8'));
  if (r.busy) Object.assign(r, { busy: false, status: 'interrupted' });
  r.stage ??= r.draft ? 'draft' : 'plan'; // reviews from before stages existed
  r.provider ??= 'claude'; r.adversary ??= 'codex'; // and from before providers were configurable
  r.agents = idleAgents(r);
  reviews[r.id] = r;
}
const save = r => { fs.writeFileSync(r.file || path.join(SAVED, `${r.id}.json`), J({ ...r, live: undefined, agents: undefined })); backupSoon(); }; // live status isn't worth keeping

// Backup: every change is committed to DATA's git repo (history, undo), and pushed if you've set a remote.
const git = (...a) => sh('git', ['-c', 'user.name=advisory', '-c', 'user.email=advisory@localhost', ...a], { cwd: DATA });
const backup = { at: null, pushed: null, error: null };
let backupTimer;
function backupSoon() { // ponytail: 5s debounce, one commit per burst of saves
  clearTimeout(backupTimer);
  backupTimer = setTimeout(async () => {
    try {
      await git('add', '-A');
      if ((await git('status', '--porcelain')).trim()) await git('commit', '-qm', `advisory ${new Date().toISOString()}`);
      backup.at = Date.now(); backup.error = null;
      if ((await git('remote')).trim()) { await git('push', '-q', '-u', 'origin', 'HEAD'); backup.pushed = Date.now(); }
    } catch (e) { backup.error = e.message.split('\n').slice(-3).join(' ').slice(0, 300); console.error('backup:', e.message); }
  }, 5000);
}
const remote = async () => (await git('remote', 'get-url', 'origin').catch(() => '')).trim();
if (!fs.existsSync(path.join(DATA, '.git'))) await git('init', '-q');
backupSoon(); // picks up anything edited by hand while the server was off

// The PR's own state on GitHub (merged? approved?), so the sidebar knows what still needs you.
const noteGh = (r, g) => {
  const next = { state: g.state, decision: g.reviewDecision || '' };
  if (J(next) !== J(r.gh)) { r.gh = next; save(r); }
};
async function refreshGh() {
  for (const r of Object.values(reviews)) {
    if (r.gh && r.gh.state !== 'OPEN') continue; // merged and closed stay that way (near enough)
    try { noteGh(r, JSON.parse(await sh('gh', ['pr', 'view', r.n, '-R', `${r.owner}/${r.repo}`, '--json', 'state,reviewDecision']))); } catch {}
  }
}
refreshGh(); setInterval(refreshGh, 2 * 60_000); // ponytail: one gh call per open review every 2 min
const log = (r, msg) => { r.log.push(`${new Date().toLocaleTimeString()}  ${msg}`); save(r); };
// Each stage's output lives at r[stage]; rev tells the UI to rebuild its editor.
// Drafts remember which version of style.md wrote them, so the UI can flag the ones in your old voice.
const voice = () => crypto.createHash('sha1').update(read(STYLE)).digest('hex').slice(0, 10);
const voiceStale = r => r.stage === 'draft' && r.voice !== voice();
const set = (r, stage, value) => {
  r[stage] = value; r.stage = stage; r.rev = (r.rev || 0) + 1; r.revAt = Date.now(); // replies older than this are already applied
  if (value.tldr) r.tldr = value.tldr;
  if (stage === 'draft') r.voice = voice();
  save(r);
};

// Run one step with the busy flag held, so chat and pipeline never hit the same session at once.
async function task(r, status, fn) {
  r.busy = true; r.status = status; r.since = Date.now(); if (r.live) r.live = []; save(r);
  try { await fn(); r.status = r.stage === 'posted' ? 'posted' : 'waiting on you'; } catch (e) { r.status = 'error'; log(r, `❌ ${e.message}`); } finally { r.busy = false; save(r); }
}

const systemPrompt = () => `You are helping the user review GitHub pull requests. Your cwd is a checkout of the PR branch.
You work in stages and the user signs off on each one, so do only the stage you are asked for.
In chat, answer conversationally and briefly. Never paste a stage's JSON into chat: if the user wants something changed, say what you'd change
and that they can press "apply" on your reply (or "revise") to update it.
Write anything meant for the PR author in the user's own style:
---
${read(STYLE)}
---`;

// One turn in r's session, on whichever CLI r.provider names. Both run read-only.
// What each agent is doing right now: shown live in the UI, never saved.
const feed = (r, role, text) => {
  if (!r?.agents || !text) return;
  text = String(text).replace(/\s+/g, ' ').trim().slice(0, 160);
  r.agents[role].doing = text;
  (r.live ||= []).push({ at: Date.now(), role, text });
  if (r.live.length > 60) r.live.splice(0, r.live.length - 60);
};
const rel = (r, f) => f && r.dir ? path.relative(r.dir, f) || f : f;
const claudeEvent = (r, e) => e.type !== 'assistant' ? null : (e.message?.content || []).map(c =>
  c.type === 'thinking' ? 'thinking…'
  : c.type === 'text' ? c.text
  : c.type !== 'tool_use' ? null
  : c.name === 'Read' ? `reading ${rel(r, c.input.file_path)}`
  : c.name === 'Grep' ? `searching for "${c.input.pattern}"`
  : c.name === 'Glob' ? `looking for ${c.input.pattern}`
  : c.name === 'Bash' ? `$ ${c.input.command}`
  : c.name === 'StructuredOutput' ? 'writing it up' : c.name).filter(Boolean);
const codexEvent = (r, e) => {
  const it = e.item || {};
  if (e.type === 'item.started' && it.type === 'command_execution') return [`$ ${String(it.command).replace(/^(\/bin\/)?(ba|z)sh -lc /, '').replace(/^['"]|['"]$/g, '')}`];
  if (e.type === 'item.completed' && it.type === 'reasoning') return [it.text.replace(/\*\*/g, '')];
  if (e.type === 'item.completed' && it.type === 'agent_message') return ['writing it up'];
  return null;
};

async function ask(r, prompt, schema, { system = systemPrompt(), tools = CLAUDE_TOOLS, watch = r, role = 'pr' } = {}) {
  const a = watch.agents?.[role];
  if (a) Object.assign(a, { state: 'working', since: Date.now(), doing: 'starting…', provider: r.provider });
  try { return await turn(r, prompt, schema, system, tools, ev => (r.provider === 'codex' ? codexEvent : claudeEvent)(r, ev)?.forEach(t => feed(watch, role, t))); }
  finally { if (a) Object.assign(a, { state: 'idle', doing: '', since: Date.now() }); }
}
async function turn(r, prompt, schema, system, tools, onLine) {
  // A resumed session keeps its original system prompt, so a changed voice has to travel in the message itself.
  const v = voice();
  if (r.turns && r.voiceSent !== v && !r.file) prompt = `My review voice guide has changed. This replaces the earlier one, use it from now on:\n---\n${read(STYLE)}\n---\n\n${prompt}`;
  const out = await (r.provider === 'codex' ? codexTurn : claudeTurn)(r, prompt, schema, system, tools, onLine);
  r.turns++; r.voiceSent = v;
  return out;
}
async function claudeTurn(r, prompt, schema, system, tools, onLine) {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--allowedTools', tools, '--append-system-prompt', system,
    ...(r.turns ? ['--resume', r.session] : ['--session-id', r.session])];
  if (schema) args.push('--json-schema', JSON.stringify(schema));
  let out;
  await sh('claude', args, { cwd: r.dir, input: prompt, onLine: e => { if (e.type === 'result') out = e; else onLine(e); } });
  if (!out) throw new Error('Claude ended without an answer');
  if (out.is_error) throw new Error(out.result);
  return schema ? out.structured_output : out.result;
}
// OpenAI strict mode: every property required, no extras, no string limits (the prompts ask for brevity instead).
const strict = s => s.type === 'object' ? { ...s, additionalProperties: false, required: Object.keys(s.properties), properties: Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, strict(v)])) }
  : s.type === 'array' ? { ...s, items: strict(s.items) }
  : s.enum ? { type: 'string', ...s } : (({ maxLength, pattern, ...rest }) => rest)(s);
// Codex has no system prompt flag, so it rides on the first message. Its sandbox is the read-only boundary (no network either).
async function codexTurn(r, prompt, schema, system, tools, onLine) {
  const tmp = path.join(WORK, crypto.randomUUID());
  const args = ['exec', ...(r.thread ? ['resume', r.thread] : []), '--json', '--skip-git-repo-check', '-c', 'sandbox_mode="read-only"', '-o', `${tmp}.out`];
  if (schema) { fs.writeFileSync(`${tmp}.schema.json`, JSON.stringify(strict(schema))); args.push('--output-schema', `${tmp}.schema.json`); }
  if (!r.thread) prompt = `${system}\n\n---\n\n${prompt}`;
  try {
    const events = await sh('codex', [...args, '-'], { cwd: r.dir, input: prompt, onLine });
    r.thread ||= events.match(/"thread_id":"([^"]+)"/)?.[1];
    const text = read(`${tmp}.out`);
    if (!text) throw new Error('Codex gave no answer');
    return schema ? JSON.parse(text) : text;
  } finally { for (const f of [`${tmp}.out`, `${tmp}.schema.json`]) fs.rmSync(f, { force: true }); }
}

async function challenge(r) {
  const prompt = `Another reviewer (${nameOf(r.provider)}) wrote the findings below for PR ${r.url}
"${r.pr.title}" by @${r.pr.author.login}. Your cwd is the PR checkout; see the change with \`git diff origin/${r.pr.baseRefName}...HEAD\`.
Respect the repo's own guidelines (AGENTS.md, CLAUDE.md, CONTRIBUTING.md, .github/, docs).

Try to break the findings:
- "wrong": a problem whose claim is false or misleading, or a proposal that wouldn't work. Check it against the code.
- "drop": a problem that's true but not worth the author's time.
- "missed": a real problem the findings missed (bugs, edge cases, security, perf, guideline violations). No style nitpicks.
Also challenge the verdict and way forward if they're wrong.
Set agree=true only if nothing material is left to change. Use line 0 when a point isn't about a specific line.${lastPass(r) ? `

This is a re-review. Check the "prior" statuses: call it "wrong" if a point marked resolved isn't, and "missed" for side effects of the new commits.
${priorText(r)}` : ''}

Findings (the "notes" field is ${nameOf(r.provider)}'s reply to your earlier points, if any):
${J(r.findings)}`;
  const fresh = { dir: r.dir, provider: r.adversary, session: crypto.randomUUID(), turns: 0 }; // a new session every round, so it stays independent
  return ask(fresh, prompt, CHALLENGE_SCHEMA, { system: 'You are an adversarial code reviewer. You are read-only: never change files.', watch: r, role: 'adversarial' });
}

// The challenger critiques → the PR agent verifies and revises → repeat until they agree.
async function adversarial(r) {
  r.adversary = r.agents.adversarial.provider = agents().adversarial; // whatever settings say when the challenge starts
  const A = nameOf(r.provider), B = nameOf(r.adversary);
  for (let i = 1; i <= MAX_CODEX_ROUNDS; i++) {
    log(r, `🥊 ${B} adversarial review, round ${i}`);
    const critique = await challenge(r);
    r.rounds.push({ round: i, critique });
    if (critique.agree) return log(r, `🤝 ${B} agrees with the findings`);
    log(r, `${B} raised ${critique.points.length} point(s), ${A} is checking them`);
    set(r, 'findings', await ask(r, `An adversarial reviewer (${B}) critiqued your findings:
${J(critique)}

Verify each point against the code yourself. Accept what's right, and push back in \`notes\` on what isn't, with evidence. Output the revised findings.`, FINDINGS_SCHEMA));
    r.rounds.at(-1).reply = r.findings.notes || ''; // what the reviewer did with this round's points
  }
  log(r, `⏹ Stopped after ${MAX_CODEX_ROUNDS} rounds. ${A} answered ${B}'s last points; read its reply under round ${MAX_CODEX_ROUNDS}.`);
}

// Stage 1: fetch, checkout, plan.
async function plan(r) {
  const R = `${r.owner}/${r.repo}`;
  log(r, '📥 Fetching PR');
  r.pr = JSON.parse(await sh('gh', ['pr', 'view', r.n, '-R', R, '--json', 'title,body,author,baseRefName,headRefName,headRefOid,additions,deletions,changedFiles,files']));
  log(r, '🌱 Checking out branch');
  if (!fs.existsSync(r.dir)) await sh('gh', ['repo', 'clone', R, r.dir, '--', '--filter=blob:none']); // ponytail: one clone per PR, share via worktrees if disk gets tight
  else await sh('git', ['fetch', 'origin'], { cwd: r.dir });
  await sh('gh', ['pr', 'checkout', r.n, '--force'], { cwd: r.dir });

  if (lastPass(r)) {
    r.sinceRef = lastPass(r).head && await sh('git', ['merge-base', '--is-ancestor', lastPass(r).head, 'HEAD'], { cwd: r.dir }).then(() => lastPass(r).head, () => '');
    log(r, '💬 Reading replies and commits since your review');
    try { r.followups = await followups(r); } catch (e) { r.followups = []; log(r, `⚠️ Couldn't read the replies: ${e.message}`); }
  }
  log(r, '🔗 Looking for related PRs');
  await relate(r);
  const author = r.pr.author.login;
  log(r, `🧭 ${nameOf(r.provider)} is planning the review`);
  set(r, 'plan', await ask(r, `We're reviewing PR ${r.url}: "${r.pr.title}" by @${author} (${r.pr.baseRefName} ← ${r.pr.headRefName}, +${r.pr.additions}/-${r.pr.deletions}, ${r.pr.changedFiles} files).

PR description:
${r.pr.body || '(none)'}

${known(r)}

${relatedText(r)}

${priorText(r)}

${followupText(r)}

STAGE 1, PLAN ONLY. Don't review yet.${lastPass(r) ? `
In \`prior\`, give one entry per follow-up #n${r.followups?.length ? '' : ' (number the earlier points yourself, starting at 1)'}: check the code now and say where it stands. Their reply is a claim, not proof.`: ' Leave `prior` empty: this is a first review.'}${lastPass(r) ? `
Because this is a re-review, the plan must (a) check every earlier point is actually resolved, not just touched, and (b) review the new commits for problems and side effects, including on code they didn't change (callers, tests, migrations, config). Earlier points that were fine to leave stay closed.` : ''}
1. Find and read the repo's guidelines: CLAUDE.md, AGENTS.md, CONTRIBUTING.md, .github/ (PR templates, CODEOWNERS, instructions), style guides in docs/, lint configs. List the rules that matter for this PR.
2. Skim the change (\`git diff --stat origin/${r.pr.baseRefName}...HEAD\`, then the diff) well enough to understand it.
3. Propose how you'll tackle the review: what you'll check, where, and why. Use what we know about the author and repo.
4. Write the tl;dr: what the change does in 1-2 short sentences, and up to 3 worries of a few words each (likely contention, risk, or clashes with related PRs). It's read at a glance, so cut every word you can.
5. Recommend a mode. "claude" (it means: just you) if one careful reviewer is enough. "adversarial" if it touches risky logic (concurrency, auth/security, money, migrations, public APIs, wide blast radius) or is large; then a second reviewer (${nameOf(r.adversary)}) challenges your findings until you both agree.`, PLAN_SCHEMA));
  log(r, `🧭 Plan ready. ${nameOf(r.provider)} recommends ${r.plan.mode === 'claude' ? 'a single reviewer' : 'adversarial'}. Check it and pick a mode.`);
}

// Open PRs in the same repo that touch the same files, or come from the same author. Never fails the plan.
async function relate(r) {
  try {
    const R = `${r.owner}/${r.repo}`;
    r.pr.files ||= JSON.parse(await sh('gh', ['pr', 'view', r.n, '-R', R, '--json', 'files'])).files; // reviews from before we stored them
    const mine = new Set(r.pr.files.map(f => f.path));
    const open = JSON.parse(await sh('gh', ['pr', 'list', '-R', R, '--state', 'open', '--limit', '60', '--json', 'number,title,author,files,url'])); // ponytail: newest 60 only
    r.related = open.filter(p => String(p.number) !== String(r.n))
      .map(p => ({ number: p.number, title: p.title, url: p.url, author: p.author.login, shared: p.files.map(f => f.path).filter(f => mine.has(f)) }))
      .filter(p => p.shared.length || p.author === r.pr.author.login)
      .sort((a, b) => b.shared.length - a.shared.length).slice(0, 8);
  } catch (e) { r.related = []; log(r, `⚠️ Couldn't look up related PRs: ${e.message}`); }
  save(r);
}
const relatedText = r => r.related?.length
  ? `Other open PRs that may interact with this one (check for conflicts, ordering or duplicated work):\n${r.related.map(p => `- #${p.number} "${p.title}" by @${p.author}${p.shared.length ? `, shares ${p.shared.slice(0, 5).join(', ')}${p.shared.length > 5 ? ` +${p.shared.length - 5} more` : ''}` : ', same author'}`).join('\n')}`
  : 'No other open PRs touch these files.';

// Stage 2: findings, with the plan and mode the user approved.
async function findings(r, approvedPlan, mode) {
  r.plan = approvedPlan; r.mode = mode; r.rounds = []; save(r);
  log(r, `🔍 ${nameOf(r.provider)} is reviewing (${mode === 'claude' ? 'single reviewer' : 'adversarial'})`);
  set(r, 'findings', await ask(r, `I've approved this plan (my edits included):
${J(approvedPlan)}

STAGE 2, FINDINGS. Carry out the plan against \`git diff origin/${r.pr.baseRefName}...HEAD\` and the surrounding code.
Write up the problems you found and a proposed fix for each, plus the way forward for the PR. This is for me, not the author yet,
so be precise and give evidence. Only include problems worth the author's time.${lastPass(r) ? `
This is a re-review. In \`prior\`, give one entry per follow-up #n with its status and evidence, updated from the plan's now that you've reviewed properly. A point that's still open, or only partly fixed, goes in \`problems\` too.
Also look hard for side effects of the new commits: fixes that break something else, behaviour changes the author didn't mention, missing tests for the fix.

${priorText(r)}

${followupText(r)}` : ' Leave `prior` empty: this is a first review.'}`, FINDINGS_SCHEMA));
  if (mode === 'adversarial') await adversarial(r);
  log(r, '📋 Findings ready. Keep or drop problems, tweak the proposals, then approve.');
}

// Stage 3: the actual review comments, from the findings the user kept.
async function draft(r, approvedFindings) {
  r.findings = approvedFindings; save(r);
  log(r, `✍️ ${nameOf(r.provider)} is drafting the comments`);
  set(r, 'draft', await ask(r, `I've approved these findings (I dropped the ones I don't want raised, and edited proposals):
${J(approvedFindings)}

STAGE 3, DRAFT. Turn them into the GitHub review, in my style.
- Each line-specific problem becomes an inline comment on that line (it must be a line shown in the diff, in the NEW file). Use the proposal as the suggested fix, with a \`\`\`suggestion block when it's small.
- Anything not line-specific goes in the summary, along with the way forward.${lastPass(r) ? `
- This is a follow-up to my earlier review. Say briefly what's been fixed (thank them). Re-raise only what's still open, and say it was raised before. Don't repeat resolved points.` : ''}
${memoryRules(r)}`, DRAFT_SCHEMA));
  if (r.followups?.length) set(r, 'draft', { ...r.draft, resolve: resolvable(r) }); // which earlier threads posting will resolve; you can change it
  log(r, '✍️ Draft ready. Polish it and post.');
}

async function post(r, { verdict, summary, comments, memory, resolve = [] }) {
  const posted = await sh('gh', ['api', `repos/${r.owner}/${r.repo}/pulls/${r.n}/reviews`, '-X', 'POST', '--input', '-'], {
    input: JSON.stringify({
      commit_id: r.pr.headRefOid, event: verdict, body: summary,
      comments: comments.map(c => ({ path: c.path, line: Number(c.line), side: 'RIGHT', body: c.body })),
    }),
  });
  const date = new Date().toISOString().slice(0, 10);
  const append = (file, title, notes) => {
    const existing = read(file);
    notes = notes.map(n => n.trim()).filter(n => n && !existing.includes(n)); // skip exact repeats
    if (!notes.length) return;
    if (!existing) fs.writeFileSync(file, `# ${title}\n\n`);
    fs.appendFileSync(file, notes.map(n => `- ${n} ([#${r.n}](${r.url}), ${date})\n`).join(''));
  }; // ponytail: append-only, prune the markdown by hand when it gets long
  // Your own edits may skip the scope tag; untagged author notes are about this repo.
  const scoped = memory.author.map(n => /^\[[^\]]+\] /.test(n.trim()) ? n : `[${r.owner}/${r.repo}] ${n.trim()}`);
  append(personFile(r.pr.author.login), `@${r.pr.author.login}`, scoped);
  append(repoFile(r), `${r.owner}/${r.repo}`, memory.repo);
  // Then close the earlier threads you ticked. A failure here doesn't undo the review, it's just logged.
  const closed = [];
  for (const n of resolve) {
    const f = r.followups?.[n - 1]; if (!f?.thread || f.resolved) continue;
    try {
      await sh('gh', ['api', 'graphql', '-f', 'query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}', '-f', `id=${f.thread}`]);
      f.resolved = true; closed.push(n);
    } catch (e) { log(r, `⚠️ Couldn't resolve the thread on ${f.path}:${f.line}: ${e.message}`); }
  }
  if (closed.length) log(r, `✅ Resolved ${closed.length} earlier thread${closed.length === 1 ? '' : 's'}`);
  r.draft = { verdict, summary, comments, memory, resolve };
  (r.posted ||= []).push({ at: Date.now(), head: r.pr.headRefOid, review: JSON.parse(posted || '{}').id, verdict, summary, comments, resolved: closed }); // every review you posted, follow-ups too
  r.stage = 'posted';
  log(r, '🚀 Review posted and memory updated');
}

// Starting over keeps what you posted: the old pass is filed away and the next one builds on it.
// Starting over before posting anything just discards the attempt (the backup still has it).
function archive(old) {
  if (!old) return [];
  const posted = old.posted || (old.stage === 'posted' && old.draft ? [{ at: old.since, head: old.pr?.headRefOid, ...old.draft }] : []); // reviews from before we kept these
  if (!posted.length) return old.passes || [];
  return [...(old.passes || []), { at: posted.at(-1).at, head: posted.at(-1).head, title: old.pr?.title, plan: old.plan, findings: old.findings, rounds: old.rounds, posted }];
}

// ---- HTTP ----
const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const body = req => new Promise(ok => { let b = ''; req.on('data', d => (b += d)); req.on('end', () => ok(b ? JSON.parse(b) : {})); });

http.createServer(async (req, res) => {
  // Local only. The JSON content-type check blocks cross-site form posts, the Host check blocks DNS rebinding.
  if (!/^(localhost|127\.0\.0\.1):\d+$/.test(req.headers.host || '')) return json(res, 403, { error: 'bad host' });
  if (req.method !== 'GET' && !req.headers['content-type']?.startsWith('application/json')) return json(res, 415, { error: 'json only' });
  const url = new URL(req.url, 'http://x');
  const [, , what, id, action] = url.pathname.split('/'); // /api/<what>/<id>/<action>
  const r = id && reviews[id];
  try {
    if (url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(read(path.join(ROOT, 'index.html'))); }
    if (url.pathname === '/icon.svg') { res.writeHead(200, { 'content-type': 'image/svg+xml' }); return res.end(read(path.join(ROOT, 'icon.svg'))); }
    if (url.pathname === '/manifest.webmanifest') return json(res, 200, { name: 'advisory', short_name: 'advisory', start_url: '/', display: 'standalone',
      background_color: '#12111A', theme_color: '#12111A', icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }] });
    if (what === 'prs') return json(res, 200, JSON.parse(await sh('gh', ['search', 'prs', '--review-requested=@me', '--state=open', '--json', 'number,title,repository,author,url,updatedAt'])));
    if (what === 'me') return json(res, 200, { login: (me ||= (await sh('gh', ['api', 'user', '--jq', '.login'])).trim()) });
    if (what === 'settings') {
      if (req.method === 'PUT') {
        const { agents: a = {}, remote: url = '' } = await body(req);
        if (!['main', 'pr', 'adversarial'].every(k => Object.hasOwn(PROVIDERS, a[k]))) return json(res, 400, { error: 'Pick claude or codex for each agent' });
        if (url && !/^(https:\/\/|git@|ssh:\/\/)[^\s]+$/.test(url)) return json(res, 400, { error: 'The backup remote should be a git URL, like git@github.com:you/advisory-data.git' });
        fs.writeFileSync(SETTINGS, J({ agents: { main: a.main, pr: a.pr, adversarial: a.adversarial } }));
        const had = await remote();
        if (url !== had) await (url ? git('remote', had ? 'set-url' : 'add', 'origin', url) : git('remote', 'remove', 'origin'));
        backupSoon();
      }
      return json(res, 200, { agents: agents(), providers: PROVIDERS, backup: { ...backup, dir: DATA, remote: await remote() } });
    }
    if (what === 'style') {
      if (req.method === 'PUT') { fs.writeFileSync(STYLE, (await body(req)).style); backupSoon(); }
      return json(res, 200, { style: read(STYLE) });
    }
    if (what === 'markdown') { // GitHub renders (and sanitizes) it, so the preview matches what gets posted
      const { text, context } = await body(req);
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(await sh('gh', ['api', 'markdown', '--input', '-'], { input: JSON.stringify({ text, mode: 'gfm', context }) }));
    }
    if (what === 'desk' && !id) return json(res, 200, { chat: desk.chat, busy: desk.busy, status: desk.status, provider: desk.provider });
    if (what === 'desk' && id === 'chat' && req.method === 'POST') {
      if (desk.busy) return json(res, 409, { error: 'The desk is busy, give it a sec' });
      const { message } = await body(req), main = agents().main;
      if (desk.provider !== main) Object.assign(desk, { provider: main, session: crypto.randomUUID(), thread: undefined, turns: 0 }); // switching CLI means a new session
      desk.chat.push({ role: 'you', text: message, at: Date.now() });
      task(desk, 'chatting', async () => { desk.chat.push({ role: 'claude', text: await ask(desk, message, null, { system: deskPrompt(), tools: DESK_TOOLS }), at: Date.now() }); });
      return json(res, 200, { ok: true });
    }
    if (what === 'desk' && id === 'tidy' && !action && req.method === 'POST') { // a proposal only: nothing is written until you apply it
      const files = memFiles();
      if (!files.length) return json(res, 200, { summary: 'No memory yet. It fills up as you post reviews.', changes: [] });
      const before = Object.fromEntries(files.map(f => [f, read(path.join(MEM, f))]));
      const once = { dir: ROOT, provider: agents().main, session: crypto.randomUUID(), turns: 0 };
      const out = await ask(once, `Tidy these review memory files. Each note is meant to change what the next reviewer checks or says.
- Merge duplicates and near-duplicates into one note, keeping every PR link it came from.
- Drop notes that are vague, obvious, or no longer useful. Tighten wordy ones to under ~25 words.
- Keep the [general] / [owner/repo] tags on author notes, the "# heading" line, and the "- note ([#n](url), date)" format.
- Never invent facts or move a note to a different file. Return only the files you changed, with their full new content.

${files.map(f => `=== ${f} ===\n${before[f]}`).join('\n\n')}`, TIDY_SCHEMA, { system: 'You edit markdown notes. Be conservative.', tools: '' });
      const changes = out.files.filter(f => f.path in before && f.content.trim() !== before[f.path].trim())
        .map(f => ({ path: f.path, before: before[f.path], after: f.content.trimEnd() + '\n' }));
      return json(res, 200, { summary: out.summary, changes });
    }
    if (what === 'desk' && id === 'tidy' && action === 'apply' && req.method === 'POST') {
      const { changes } = await body(req), allowed = new Set(memFiles());
      if (!changes?.every(c => allowed.has(c.path) && typeof c.after === 'string')) return json(res, 400, { error: 'Those changes are for files outside memory/' });
      for (const c of changes) fs.writeFileSync(path.join(MEM, c.path), c.after);
      backupSoon();
      return json(res, 200, { ok: true });
    }
    if (what === 'reviews' && !id && req.method === 'GET') return json(res, 200, Object.values(reviews).map(r => ({ id: r.id, url: r.url, status: r.status, stage: r.stage, title: r.pr?.title, author: r.pr?.author?.login, gh: r.gh, at: r.since || 0, voiceStale: voiceStale(r) })));
    if (what === 'reviews' && !id && req.method === 'POST') {
      const { url: link, fresh } = await body(req), m = link?.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
      if (!m) return json(res, 400, { error: 'Not a GitHub PR link' });
      const [, owner, repo, n] = m, rid = safe(`${owner}__${repo}__${n}`);
      if (reviews[rid] && (!fresh || reviews[rid].busy)) return json(res, 200, { id: rid }); // never throw away a review unless you asked to start over
      const old = reviews[rid], passes = archive(old);
      const nr = reviews[rid] = { id: rid, owner, repo, n, url: `https://github.com/${owner}/${repo}/pull/${n}`, dir: path.join(WORK, rid),
        provider: agents().pr, adversary: agents().adversarial,
        session: crypto.randomUUID(), turns: 0, log: [], chat: [], rounds: [], live: [], stage: 'plan', status: 'queued', passes };
      // A re-review carries on the same conversation, so the reviewer remembers the first pass.
      if (passes.length && old.session) Object.assign(nr, { provider: old.provider, session: old.session, thread: old.thread, turns: old.turns, chat: old.chat || [], log: [...old.log] });
      if (old) log(nr, passes.length ? `🔁 Re-review ${passes.length + 1}: starting from what you posted` : '🔁 Starting over');
      nr.agents = idleAgents(nr);
      task(nr, 'planning', () => plan(nr));
      return json(res, 200, { id: rid });
    }
    if (!r) return json(res, 404, { error: 'not found' });
    if (req.method === 'GET' && action === 'file') { // one line of the checkout, to pre-fill ```suggestion blocks
      const f = path.resolve(r.dir, url.searchParams.get('path') || '');
      if (!f.startsWith(r.dir + path.sep)) return json(res, 400, { error: 'That path is outside the PR checkout' });
      return json(res, 200, { text: read(f).split('\n')[Number(url.searchParams.get('line')) - 1] ?? '' });
    }
    if (req.method === 'GET' && action === 'github') { // live checks, reviews and merge state
      const g = JSON.parse(await sh('gh', ['pr', 'view', r.n, '-R', `${r.owner}/${r.repo}`, '--json', 'statusCheckRollup,reviewDecision,mergeStateStatus,isDraft,state,headRefOid,latestReviews']));
      noteGh(r, g);
      const checkState = c => c.__typename === 'StatusContext'
        ? ({ SUCCESS: 'pass', FAILURE: 'fail', ERROR: 'fail' }[c.state] || 'pending')
        : c.status !== 'COMPLETED' ? 'pending' : ({ SUCCESS: 'pass', SKIPPED: 'skipped', NEUTRAL: 'neutral' }[c.conclusion] || 'fail');
      return json(res, 200, {
        checks: (g.statusCheckRollup || []).map(c => ({ name: c.name || c.context, workflow: c.workflowName || '', state: checkState(c), url: c.detailsUrl || c.targetUrl || '' })),
        reviews: (g.latestReviews || []).map(x => ({ login: x.author.login, state: x.state })),
        decision: g.reviewDecision, merge: g.mergeStateStatus, draft: g.isDraft, prState: g.state,
        newCommits: !!r.pr && g.headRefOid !== r.pr.headRefOid,
      });
    }
    if (req.method === 'GET') return json(res, 200, { ...r, voiceStale: voiceStale(r) });
    if (r.busy) return json(res, 409, { error: 'Agent is busy, give it a sec' });
    const b = await body(req);
    const at = s => { if (r.stage !== s) throw new Error(`That's for the ${s} stage, this review is at ${r.stage}`); };
    if (action === 'tldr') {
      task(r, 'summarising', async () => {
        if (!r.related) await relate(r);
        const latest = r.findings || r.plan;
        r.tldr = (await ask(r, `Write a tl;dr of this PR for me, based on what we know so far${latest ? `:\n${J(latest)}` : ''}.

${relatedText(r)}

Summary: what the change does in 1-2 short sentences. Worries: up to 3, a few words each (likely contention, risk, or clashes with related PRs). Read at a glance, so cut every word you can.`, TLDR_SCHEMA)).tldr;
      });
    } else if (action === 'reopen' && b.stage !== 'draft') { // back to an earlier decision; approving it again redoes what came after
      if (!['plan', 'findings'].includes(b.stage) || !r[b.stage] || STAGES.indexOf(b.stage) >= STAGES.indexOf(r.stage)) throw new Error(`Can't go back to ${b.stage} from ${r.stage}`);
      r.stage = b.stage; r.rev++; r.status = 'waiting on you';
      log(r, `↩️ Back to the ${b.stage}. Edit it and approve to redo what came after`);
    } else if (action === 'redraft' || action === 'reopen') { // a follow-up review on a PR that's still open, starting from what you posted
      at('posted');
      const g = JSON.parse(await sh('gh', ['pr', 'view', r.n, '-R', `${r.owner}/${r.repo}`, '--json', 'state,reviewDecision,headRefOid']));
      noteGh(r, g);
      if (g.state !== 'OPEN') throw new Error(`This PR is ${g.state.toLowerCase()}, so there's nothing to redraft`);
      r.pr.headRefOid = g.headRefOid; // comments attach to the latest commit
      r.draft = { ...r.draft, memory: { author: [], repo: [] } }; // those notes were saved when you posted
      set(r, 'draft', r.draft); r.status = 'waiting on you';
      log(r, '✍️ Redrafting. Edit it, or ask for changes in chat, then post the follow-up');
    } else if (action === 'chat') {
      r.chat.push({ role: 'you', text: b.message, at: Date.now() });
      task(r, 'chatting', async () => { r.chat.push({ role: 'claude', text: await ask(r, b.message), at: Date.now() }); });
    } else if (action === 'revoice') { // same content, new style.md
      at('draft');
      task(r, 'rewriting', async () => set(r, 'draft', await ask(r, `I've changed my review voice. Here's the new guide:
---
${read(STYLE)}
---
Here's the current draft, including my edits:
${J(b.value)}

Rewrite the summary and every inline comment in the new voice. Keep the substance: the same points, paths, lines, suggestion blocks and verdict.
Don't add or drop comments, and keep the memory notes as they are.`, DRAFT_SCHEMA)));
    } else if (action === 'revise') { // redo the current stage's output from your edits + the chat
      const stage = r.stage, cur = b.value, rules = stage === 'draft' ? `\n\n${memoryRules(r)}` : '';
      task(r, 'revising', async () => {
        const edits = await ask(r, `Here's the current ${stage}, including my edits:\n${J(cur)}\n\nRevise it, taking our conversation into account. Stay in this stage.${rules}\n\n${EDITS_HOW}`, EDITS_SCHEMA);
        let next;
        try { next = applyEdits(cur, edits); if (SCHEMAS[stage].required.some(k => !(k in next))) throw new Error('a required part went missing'); }
        catch (e) { // the edits didn't fit, so fall back to the slow, sure way
          log(r, `⚠️ Those edits didn't apply (${e.message}), rewriting the whole ${stage} instead`);
          next = await ask(r, `Those edits didn't apply cleanly. Output the whole revised ${stage} instead.${rules}`, SCHEMAS[stage]);
        }
        set(r, stage, next);
      });
    } else if (action === 'approve-plan') {
      at('plan'); task(r, 'reviewing', () => findings(r, b.value, b.mode));
    } else if (action === 'codex') {
      at('findings'); r.findings = b.value; task(r, 'codex', () => adversarial(r));
    } else if (action === 'approve-findings') {
      at('findings'); task(r, 'drafting', () => draft(r, b.value));
    } else if (action === 'post') {
      at('draft'); await task(r, 'posting', () => post(r, b.value));
      if (r.status === 'error') return json(res, 502, { error: r.log.at(-1).replace(/^\S+\s+❌\s*/, '') }); // task() swallows it; the dialog needs to know
    } else return json(res, 404, { error: 'unknown action' });
    return json(res, 200, { ok: true });
  } catch (e) {
    return json(res, 500, { error: e.message });
  }
}).listen(PORT, '127.0.0.1', () => console.log(`advisory → http://localhost:${PORT}\n  data in ${DATA}`));
