#!/usr/bin/env node
// OpenAI board parser — DevRel/DX-scoped.
//
// WHY THIS EXISTS (2026-07-28):
// OpenAI's Ashby board carries ~745 live roles. 269 of them clear the global
// `title_filter` in portals.yml, and 196 of those are San Francisco infra/research
// reqs — a profile-documented poor fit (mega-caps hard-gate on years of experience;
// see modes/_profile.md "Your Target Roles"). Wiring the board with the stock Ashby
// provider would have roughly doubled the pipeline backlog with low-probability roles.
//
// `title_filter` in scan.mjs is compiled ONCE and applied globally
// (buildTitleFilter(config.title_filter)) — there is no per-company hook, and
// `content_filter.by_title_keyword` only works for providers that ship a description
// in the list payload (Lever). Ashby doesn't. So per-company scoping has to live
// somewhere else.
//
// It lives HERE, rather than as a patch to scan.mjs, because scan.mjs is System Layer:
// `node update-system.mjs apply` runs `git checkout FETCH_HEAD -- scan.mjs` and would
// silently revert an inline patch on the next release. The symptom would be a flooded
// pipeline noticed days later. This file sits outside SYSTEM_PATHS/BOOTSTRAP_PATHS
// (verified), so updates never touch it.
//
// TRADEOFF, stated plainly: this duplicates a small amount of what providers/ashby.mjs
// already does, and will NOT inherit upstream fixes to that provider (e.g. if upstream
// starts folding in `secondaryLocations`). That cost is deliberate and visible.
// The durable fix is a per-company `title_filter` override upstream in scan.mjs — at
// which point this file should be deleted and the portals.yml entry reverted to a
// plain `api:` Ashby entry.
//
// CONTRACT (modes/scan.md, providers/local-parser.mjs):
//   - stdout: JSON `{ "jobs": [ { title, url, location } ] }`
//   - `company` is optional; scan.mjs fills it from tracked_companies[].name
//   - non-zero exit on failure, so a broken run is loud rather than a silent empty scan
//
// NOTE ON LAYERING: the titles emitted here still pass through the GLOBAL title_filter
// (negatives included) and location_filter afterward in scan.mjs. So this list only
// needs to NARROW — it does not need to re-state negatives like "Solutions Engineer",
// "Director", or "VP", which the global filter already removes.

const BOARD_URL = 'https://api.ashbyhq.com/posting-api/job-board/openai?includeCompensation=true';

// Fetch budget. providers/local-parser.mjs kills the process at 20s, so abort well
// before that — a clean error beats being SIGKILLed mid-write with partial stdout.
const FETCH_TIMEOUT_MS = 14_000;

// DevRel / Developer-Experience scope. Case-insensitive substring match on the title.
// Keep this list TIGHT — widening it re-creates the 269-role flood this file exists to
// prevent. Verified against the live board 2026-07-28.
const SCOPE = [
  'developer experience',
  'developer productivity',
  'developer advocate',
  'developer relations',
  'developer ecosystem',
  'developer platform',
  'developer educat',
  'devrel',
  'evangelist',
  'technical community',
  // Developer-facing API surface — building the thing external developers actually
  // consume. Distinct from "API Infrastructure"/"API Multicloud", which are internal
  // platform reqs and deliberately NOT matched here.
  'api experience',
  'api sdk',
];

function inScope(title) {
  const t = String(title || '').toLowerCase();
  return SCOPE.some(k => t.includes(k));
}

function normalizeLocation(job) {
  const primary = String(job.location || '').trim();
  // Ashby lists extra hiring regions in secondaryLocations[]; fold them in so the
  // downstream location_filter sees every region a role is actually open in.
  const secondary = Array.isArray(job.secondaryLocations)
    ? job.secondaryLocations.map(l => String(l?.location || l?.name || '').trim()).filter(Boolean)
    : [];
  return [primary, ...secondary].filter(Boolean).join(' · ');
}

async function main() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  let payload;
  try {
    const res = await fetch(BOARD_URL, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`Ashby returned HTTP ${res.status}`);
    payload = await res.json();
  } finally {
    clearTimeout(timer);
  }

  const all = Array.isArray(payload?.jobs) ? payload.jobs : [];
  if (all.length === 0) {
    // An empty board is almost certainly an upstream shape change, not OpenAI
    // closing every req. Fail loudly so it shows up as a parser error in the scan
    // summary instead of silently reading as "no new roles".
    throw new Error('Ashby returned zero jobs — board shape may have changed');
  }

  const jobs = all
    .filter(j => inScope(j.title))
    .map(j => ({
      title: String(j.title || '').trim(),
      url: j.jobUrl || j.applyUrl || '',
      location: normalizeLocation(j),
    }))
    .filter(j => j.title && j.url);

  process.stdout.write(JSON.stringify({ jobs }));
}

main().catch(err => {
  process.stderr.write(`openai-ashby parser: ${err.message}\n`);
  process.exit(1);
});
