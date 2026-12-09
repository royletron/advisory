// Loaded before the app on every screenshot page. Anything that would reach GitHub is answered
// with invented data instead, so no real org, person or code can end up in a screenshot.
(() => {
  const shot = new URLSearchParams(location.search).get('shot') || '';
  const esc = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const json = b => new Response(JSON.stringify(b), { headers: { 'content-type': 'application/json' } });
  const ago = m => new Date(Date.now() - m * 60000).toISOString();

  const inbox = [
    ['acme/web', 1291, 'Lazy-load the billing charts', 'priya-n'],
    ['acme/api', 418, 'Paginate the audit log endpoint', 'dev-oduya'],
    ['acme/infra', 91, 'Pin the base image digest in CI', 'sam-ade'],
    ['acme/web', 1288, 'Fix focus trap in the invite dialog', 'lena-hart'],
    ...[502, 501, 499, 497, 495, 494].map((n, i) => ['acme/flags', n, `Enable ${['new-nav', 'bulk-export', 'sso-v2', 'usage-alerts', 'dark-reports', 'smart-filters'][i]} for production`, 'acme-flags[bot]']),
  ].map(([repo, number, title, login], i) => ({
    number, title, url: `https://github.com/${repo}/pull/${number}`, updatedAt: ago(i * 37),
    repository: { name: repo.split('/')[1], nameWithOwner: repo },
    author: { login, is_bot: false, type: login.endsWith('[bot]') ? 'Bot' : 'User' },
  }));

  const checks = n => [...Array(n)].map((_, i) => ({ name: ['lint', 'typecheck', 'unit', 'e2e (chromium)', 'e2e (webkit)', 'build', 'deploy preview', 'codeql'][i % 8], workflow: 'ci', state: i === n - 1 && shot === 'working' ? 'pending' : i > n - 3 ? 'skipped' : 'pass', url: '' }));
  const github = id => ({
    checks: checks(id.includes('api__412') ? 14 : 9), reviews: id.includes('api__412') ? [{ login: 'dev-oduya', state: 'COMMENTED' }] : [],
    decision: 'REVIEW_REQUIRED', merge: 'BLOCKED', draft: false, prState: 'OPEN', newCommits: false,
  });

  // A tiny stand-in for GitHub's markdown renderer, enough for the post preview.
  const gfm = text => {
    const blocks = [];
    text = text.replace(/```suggestion\n([\s\S]*?)```/g, (_, code) => `\u0000${blocks.push(code) - 1}\u0000`);
    let html = window.mdHtml(text).replace(/^<div class="prose">|<\/div>$/g, '');
    return html.replace(/<p>\u0000(\d+)\u0000<\/p>|\u0000(\d+)\u0000/g, (_, a, b) => `<pre lang="suggestion"><code>${esc(blocks[a ?? b])}</code></pre>`);
  };

  const real = window.fetch;
  window.fetch = async (url, opts = {}) => {
    const u = new URL(url, location.href), p = u.pathname;
    if (p === '/api/prs') return json(inbox);
    if (p === '/api/me') return json({ login: 'you' });
    if (p === '/api/markdown') return new Response(gfm(JSON.parse(opts.body).text), { headers: { 'content-type': 'text/html' } });
    const m = p.match(/^\/api\/reviews\/([^/]+)\/github$/);
    if (m) return json(github(m[1]));
    const res = await real(url, opts);
    // The "working" shot: show the challenger mid-round, with its live feed.
    if (shot === 'working' && /^\/api\/reviews\/acme__web__1287$/.test(p)) {
      const r = await res.json();
      Object.assign(r, {
        busy: true, status: 'reviewing', since: Date.now() - 142000,
        agents: { pr: { state: 'idle', provider: 'claude' }, adversarial: { state: 'working', provider: 'codex', since: Date.now() - 51000, doing: '$ rg -n "useFormKit" src/settings' } },
        live: [
          { role: 'pr', text: 'reading src/settings/ProfileForm.tsx', at: Date.now() - 120000 },
          { role: 'pr', text: '$ git diff origin/main...HEAD -- src/settings', at: Date.now() - 104000 },
          { role: 'pr', text: 'writing it up', at: Date.now() - 66000 },
          { role: 'adversarial', text: 'Checking whether the old validation messages survive the move', at: Date.now() - 41000 },
          { role: 'adversarial', text: 'reading src/forms/kit/Field.tsx', at: Date.now() - 19000 },
          { role: 'adversarial', text: '$ rg -n "useFormKit" src/settings', at: Date.now() - 3000 },
        ],
      });
      return json(r);
    }
    return res;
  };

})();
