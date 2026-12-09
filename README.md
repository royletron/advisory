<p align="center"><img src="icon.svg" width="72" alt=""></p>

# advisory

A local desk for reviewing pull requests. Claude plans the review and does the reading. On risky changes Codex tries to break the findings until the two agree. You sign off on every step, and nothing reaches GitHub until you press post.

Guide: **[advisory.royletron.dev](https://advisory.royletron.dev)**

## What it does

- **Your inbox.** Lists the PRs where your review is requested (people first, bots folded away). Or paste any PR link.
- **Four stages, each one yours to approve:**
  1. **Plan.** Claude reads the repo's own rules (`CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING.md`, `.github/`), skims the diff and proposes how to review it. It recommends one reviewer or an adversarial pair.
  2. **Findings.** The problems, with evidence and a proposed fix for each. In adversarial mode Codex challenges them for up to three rounds. You keep or drop each one.
  3. **Draft.** The summary and inline comments, written in your voice, with `suggestion` blocks for small fixes. Edit anything, or ask in chat.
  4. **Post.** A preview of exactly what GitHub will show, then one button.
- **Go back.** Every decision stays on the page. Edit an earlier one and the stages after it are redone.
- **Chat.** Talk to the agent working on the PR at any point. Press *apply* on a reply to fold it in.
- **TL;DR.** Two sentences and up to three worries per PR, plus open PRs that touch the same files.
- **Memory.** Short notes about authors and repos are saved when you post, so the next review knows what to check. *Tidy memory* proposes merges and cuts, and you approve them.
- **The desk.** A home-screen chat across your inbox, reviews and memory.
- **Your voice.** A markdown style guide (Settings → review voice). Drafts written in an old voice get a one-click rewrite.

## Run it

You need Node 22 or newer, and these CLIs logged in:

- [`gh`](https://cli.github.com/) (`gh auth login`)
- [`claude`](https://docs.claude.com/en/docs/claude-code) (Claude Code)
- [`codex`](https://github.com/openai/codex), optional, for adversarial reviews

```sh
npx @royletron/advisory          # or: npm i -g @royletron/advisory, then: advisory
open http://localhost:4141
```

Your reviews, memory and voice live in `~/.advisory`, so upgrades never touch them. `advisory --help` lists the options.

Settings let you choose which CLI runs each agent: the desk, the PR reviewer and the challenger can each be Claude or Codex.

### From a checkout

```sh
git clone git@github.com:royletron/advisory.git
cd advisory
npm start            # no install step, there are no dependencies
```

## Where things live

| Path | What |
| --- | --- |
| `server.mjs` | Orchestration, the GitHub calls and the HTTP API. One file. |
| `index.html` | The whole UI. One file, no build. |
| `data/` | Reviews, memory, your voice and settings (`~/.advisory/data` when installed). A git repo that commits after every change. Add a remote in Settings to back it up. Ignored here. |
| `work/` | PR checkouts (`~/.advisory/work` when installed). Ignored. |
| `site/` | The one-pager at advisory.royletron.dev. Deploy with `cd site && npx wrangler deploy`. |

Set `ADVISORY_HOME` to keep both somewhere else.

## Releases

Every push to `main` runs [`.github/workflows/release.yml`](.github/workflows/release.yml). semantic-release reads the [conventional commits](https://www.conventionalcommits.org/) since the last tag: `feat:` makes a minor release, `fix:` a patch, a `BREAKING CHANGE:` footer a major. Anything else (`docs:`, `chore:`, `ci:`) doesn't release. It tags the version, writes the GitHub release notes and publishes to npm with provenance.

## Safety

- The server listens on `127.0.0.1` only, checks the `Host` header and only accepts JSON writes. That blocks other sites and DNS rebinding from driving it.
- Agents run read-only. Claude gets read tools plus read-only `git` and `gh pr` commands. Codex runs in its read-only sandbox. Neither can post.
- The only thing that writes to GitHub is the post button, after the preview.
- `data/` quotes code from the PRs you review. If you back it up, use a private repo.
