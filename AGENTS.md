# AGENTS.md

A guide for AI coding agents (Claude Code, Codex, Cursor and others) picking up BagSpec. Read `README.md` for how the scanner works. This file covers how to work on it and where things stand.

## The project

BagSpec is a Cloudflare Worker (`bagspec-ebay`, served at bagspec.com) that scans eBay every 5 minutes for broken or underpriced electronics. It estimates repair and resale profit and calls each listing BUY, WATCH or PASS. It has one owner, who buys and flips the items. The longer-term goal is an app other people pay for, so:

- **Don't build features that need manual input for each deal** (for example, typing in sold prices by hand). They should work automatically for any user.
- Explain changes in plain language. The owner reads PR descriptions and decides from them.

## Layout

- `src/index.js`: the Worker. Routes, cron cycle, scanning, enrichment, analysis, alerts and the digest.
- `src/claude.js`: Claude prompts (Haiku repair screen, Sonnet price check).
- `src/panel.js`: the verification panel. Every WATCH or BUY is checked by four Sonnet reviewers (identity, price, fault, scam) with the listing photos; one confident veto makes it PASS.
- `src/sold-rate.js`: the self-adjusting sold-price estimate. Models without a sold price are valued at the lower quartile of asking prices times a per-category rate learned from models that have one (default 72%, kept within 65–90%).
- `src/ebay-usage.js`: eBay API usage tracking and the self-sizing batch planner.
- `src/offers.js`: Best Offer floor (85%) and opening offer.
- `src/dashboard.js`: the login-only dashboard, as an HTML string with inline JS.
- `src/push.js`: Apple push notifications.
- `src/intake.js`: reads listings emailed in from other marketplaces (Facebook Marketplace through Muse); `scripts/gmail-intake.gs` posts them from the owner's Gmail to `POST /api/intake/email`. Listings have a `source` column (`ebay` or `facebook`).
- `app/`: Flutter iPhone app, shipped to TestFlight by a GitHub Action.
- `test/`: `node --test` suites. Most use a fake D1 built on `node:sqlite`.
- `migrations/`, `wrangler.jsonc`: D1 schema and Worker config (`BUY_BUDGET_USD` is set there).

## Working rules

- **Never open, or ask to merge, a deal-logic PR without the four specialist reviewers (logic, money math, operations/data, product) having run in parallel. List them and their findings in the PR.** This is not optional, even for small changes. Deal logic is anything that can change a verdict, an estimate, a max bid or offer, or which listings are compared. See "Quality bar" step 2 for the roles.
- **Every change goes through a PR. Merging to `main` auto-deploys** to production through Cloudflare Workers Builds in about 30 seconds. There is no staging, so only merge when the owner says to.
- Before opening a PR, run `npm test` and `npm run check` (CI runs both on every PR; `check` syntax-checks every file in `src/`). Add tests for new behavior.
- `src/dashboard.js` builds the page script inside a template literal. A `\'` there breaks the whole page. A test checks that the script parses.
- Stage only what you changed (`git add src test ...`). `.claude/` and `.dev.vars` are local only. Never commit secrets.
- Keep D1 queries cheap. `listings` has about 117k rows (Dec 10), so avoid full scans; filter by a recent `id` range (ids are about 1,650,000 on Nov 27). Some old `reasoning` values are not JSON, so wrap `json_extract` queries with `json_valid(reasoning)`. `cycle_runs`, `ebay_call_counts`, `claude_spend` and `scan_search_stats` (filtered by date) are cheap to read. Read production data with `npx wrangler d1 execute bagspec-production --remote --json --command "..."` (keep the SQL on one line).
- Efficiency: search before opening large files (index.js is ~6,800 lines), read only what's needed, and don't rerun successful commands without a reason.

## Quality bar

The goal is the best possible deal finder, not just working code. Every change that affects deals follows these steps:

1. **Measure first.** Before changing deal logic, pull production numbers that show the problem: verdict counts, why deals were passed, real listings that went wrong. Put them in the PR under "Evidence". Don't tune on a hunch. On Dec 10, data showed the sold-price discount was not the main blocker; unknown faults and wrong comparables were.
2. **Specialist review before asking to merge.** Run separate reviewer agents in parallel, each with one role and a written brief:
   - **Logic:** bugs, regex false positives on real eBay titles, edge cases, anything that can throw mid-analysis.
   - **Money math:** can this create a fake deal or hide a real one? Check its interaction with fees, shipping, the $150 budget, auction max bids, Best Offer and the BUY gates.
   - **Operations / data:** D1 rows read and written, eBay calls, Claude spend, failure and retry behavior, fresh-database setup.
   - **Product** (for anything the owner sees): is it clear, actionable, and something a paying user would want?

   Reviewers report only verified findings with a concrete scenario. Fix them, or explain in the PR why not, before asking the owner to merge. One reviewer's opinion is never the final word.
3. **Plain-language PR.** Use the PR template: what changes for the owner, the evidence, which reviewers ran, and what to check after merging.
4. **Check after deploy.** After a merge, confirm that the next `cycle_runs` row has no error and that the change shows up in the data (new table rows, new reasoning fields, shifted verdict counts). Report what you saw, not what should have happened.
5. **Guard against fake deals.** The worst failure is a confident BUY that loses money. A change that loosens an estimate must ship with whatever keeps it honest (example: #91 shipped the learned sold rate together with the comparables fix).

## Limits that shape the design

- **eBay Browse API: 5,000 calls a day.** This is the real ceiling. Batches size themselves to the calls left (`getCycleCallBudget`), and each `cycle_runs.summary` records how its batches were sized, for example `"batch": "ebay 3780/5000, 5/4"`. eBay's Marketplace Insights (sold prices) is partner-only and was declined, so resale is estimated from asking prices unless a model has a sold-price reference.
- **Cloudflare: Workers Paid** (since Nov 16, 2026), so the free plan's 50-requests-per-run and daily D1 caps no longer apply.
- **Claude: about $10 a month** (`CLAUDE_MONTHLY_BUDGET_USD`), plus at most 30 verification panels a day (`CLAUDE_DAILY_CALL_LIMIT`, about 4-5 cents each).
- **Budget: $150 all-in per item, stretching to $300** (`BUY_STRETCH_USD`) when the profit is worth it: a stretch BUY needs $75+ profit, a model sold-price reference and 80%+ repair success. The BUY bar depends on the item's own cost.

## Where things stand (Dec 10, 2026)

- **Roadmap:** GitHub project #3, "BagSpec roadmap" (`gh project item-list 3 --owner @me`). "What's next" means read this board.
- **Waiting on eBay:** the Application Growth Check (#57, asked for 15,000 calls a day, submitted Nov 14). eBay's Dec 7 reply only said it is still being checked. Follow up around Dec 15. Don't build sold-price tracking from ended listings until eBay answers the permission question (API License §9.5 and §8.1(d)).
- **Next code tasks:** #81–#84. #66 (comparables) is in review: wrong price clusters and nicer comparables. Each analysis saves `comparableSample` (the 5 cheapest comparable titles) and, when the comparables split, `comparablePriceCluster`, to diagnose new cases.
- **More sources:** Facebook Marketplace through Meta's Muse (#86, shipped in #96; #98 prices a listing by the model in its description when the title has none) and KSL saved-search email alerts (#89). Both arrive by email, so they share one intake pipeline.
- **Results:** Nov 30–Dec 10 had 6,260 analyses, 1 WATCH and no BUY. As of Dec 10 there has never been a panel-verified BUY: the only BUY (Oct 25) was a likely-fake AirPods Max at $64, before the panel existed. The last WATCH was Nov 30. Most listings can't make money at any realistic price. Of the passes that looked profitable, 190 had an unknown fault (low repair odds), and some had wrong comparables.
- **Recently shipped:** the four-reviewer verification panel (#75), the recheck queue (#76), search and filter fixes (#77), sold-reference guards (#78), the learned sold rate plus comparable fixes (#91, #93), safe auction max bids and no admin actions from links (#94), earbuds (AirPods, Beats, Galaxy Buds, Sony, Bose) with strict fake guards (#97), Facebook description models (#98), and the stretch budget: up to $300 when a BUY clears $75 profit (#99).
