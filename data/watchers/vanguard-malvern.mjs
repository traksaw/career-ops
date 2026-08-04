#!/usr/bin/env node
/**
 * Vanguard Malvern application-engineering watcher.
 *
 * WHY THIS EXISTS
 * Req 180729 — "Application Engineer", Malvern, scored 4.1/5, the best local-market
 * fit found in 1,200+ evaluations — was posted, sat at `Evaluated` in the tracker,
 * and CLOSED before it was ever applied to. A weekly manual check would plausibly
 * have missed it again. This runs daily and surfaces a matching req within ~24h.
 *
 * Zero LLM cost: hits Vanguard's public Workday CXS endpoint, diffs against reqs
 * already seen, and stays silent unless something new matches.
 *
 * ON A MATCH it does three things:
 *   1. appends the URL to data/pipeline.md   (career-ops inbox -> `/career-ops pipeline`)
 *   2. writes a line to data/watchers/vanguard-watch.log
 *   3. fires a macOS notification
 *
 * LOCATION: lives under data/ deliberately. data/* is USER LAYER per DATA_CONTRACT.md
 * and is never touched by `update-system.mjs apply`. Root-level *.mjs is system layer
 * and has been silently overwritten by updates twice (v1.23.0, v1.24.0).
 */

import { readFileSync, writeFileSync, existsSync, appendFileSync, mkdirSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..');
const SEEN_PATH = join(HERE, 'vanguard-seen.json');
const LOG_PATH = join(HERE, 'vanguard-watch.log');
const PIPELINE_PATH = join(REPO, 'data', 'pipeline.md');

const API = 'https://vanguard.wd5.myworkdayjobs.com/wday/cxs/vanguard/vanguard_external/jobs';
const JOB_BASE = 'https://vanguard.wd5.myworkdayjobs.com/en-US/vanguard_external';
const SEARCH_TERMS = ['Application Engineer', 'Software Engineer'];

const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const log = (msg) => {
  try { appendFileSync(LOG_PATH, `[${stamp()}] ${msg}\n`); } catch {}
};

/** Base rung only: "Application Engineer" or "... - I". Reject II/III/IV and Lead/Manager. */
function isTargetTitle(title) {
  const t = String(title || '').toLowerCase();
  if (!/\b(application|software)\s+engineer\b/.test(t)) return false;
  if (/\b(ii|iii|iv|v)\b/.test(t)) return false;
  if (/(lead|manager|director|principal|chief|senior|sr\.?|staff|architect|deputy)/.test(t)) return false;
  return true;
}

/** Malvern explicitly, or a multi-location posting that might include it. */
function isTargetLocation(locationsText) {
  const l = String(locationsText || '').toLowerCase();
  return l.includes('malvern') || /\d+\s+locations/.test(l);
}

async function fetchPage(searchText, offset) {
  const res = await fetch(API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ appliedFacets: {}, limit: 20, offset, searchText }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for "${searchText}" offset ${offset}`);
  return res.json();
}

async function collect(searchText) {
  const out = [];
  const first = await fetchPage(searchText, 0);
  const total = Number(first.total || 0);
  out.push(...(first.jobPostings || []));
  for (let off = 20; off < total && off < 400; off += 20) {
    out.push(...((await fetchPage(searchText, off)).jobPostings || []));
  }
  return out;
}

function notify(title, message) {
  const esc = (s) => String(s).replace(/["\\]/g, '\\$&');
  execFile('/usr/bin/osascript', ['-e', `display notification "${esc(message)}" with title "${esc(title)}" sound name "Glass"`], () => {});
}

async function main() {
  if (!existsSync(HERE)) mkdirSync(HERE, { recursive: true });

  // State shape: { baselinedAt: <ts>, reqs: { [id]: {...} } }
  // baselinedAt is tracked SEPARATELY from reqs on purpose. Keying "have we run
  // before?" off an empty reqs map is a trap: when zero reqs currently match —
  // which is the normal state, since a base-rung Malvern req is rare — every run
  // would look like a first run, re-baseline, and never alert.
  let state = { baselinedAt: null, reqs: {} };
  if (existsSync(SEEN_PATH)) {
    try {
      const raw = JSON.parse(readFileSync(SEEN_PATH, 'utf8'));
      state = raw && typeof raw === 'object' && 'reqs' in raw
        ? { baselinedAt: raw.baselinedAt ?? null, reqs: raw.reqs || {} }
        : { baselinedAt: stamp(), reqs: raw || {} }; // migrate flat legacy file
    } catch { /* corrupt file: fall through and re-baseline */ }
  }
  const seen = state.reqs;
  const firstRun = !state.baselinedAt;

  const byId = new Map();
  for (const term of SEARCH_TERMS) {
    for (const j of await collect(term)) {
      const id = j.bulletFields?.[0] || j.externalPath;
      if (id && !byId.has(id)) byId.set(id, j);
    }
  }

  const matches = [...byId.entries()].filter(
    ([, j]) => isTargetTitle(j.title) && isTargetLocation(j.locationsText)
  );

  const fresh = matches.filter(([id]) => !seen[id]);

  for (const [id, j] of matches) {
    seen[id] = { title: j.title, locations: j.locationsText, firstSeen: seen[id]?.firstSeen || stamp() };
  }
  state.baselinedAt = state.baselinedAt || stamp();
  state.reqs = seen;
  writeFileSync(SEEN_PATH, JSON.stringify(state, null, 2));

  if (firstRun) {
    log(`baseline established — ${byId.size} reqs scanned, ${matches.length} currently match (recorded, not alerted)`);
    return;
  }

  if (!fresh.length) {
    log(`no new matches (${byId.size} reqs scanned, ${matches.length} matching)`);
    return;
  }

  const lines = fresh.map(([id, j]) => {
    const url = `${JOB_BASE}${j.externalPath}`;
    log(`NEW MATCH ${id} — ${j.title} — ${j.locationsText} — ${url}`);
    return `- ${url}  <!-- vanguard-watcher ${stamp()} · req ${id} · ${j.title} · ${j.locationsText} -->`;
  });

  appendFileSync(PIPELINE_PATH, `\n${lines.join('\n')}\n`);

  const first = fresh[0][1];
  notify(
    'Vanguard: new Malvern engineering req',
    `${first.title}${fresh.length > 1 ? ` (+${fresh.length - 1} more)` : ''} — added to career-ops pipeline`
  );
}

main().catch((err) => {
  log(`ERROR ${err?.message || err}`);
  process.exit(0); // never let a transient network failure spam cron mail
});
