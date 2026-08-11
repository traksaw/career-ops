#!/usr/bin/env node
/**
 * mine-backlog.mjs — Seniority-first backlog miner for career-ops
 *
 * `data/pipeline.md` accumulates thousands of unprocessed scan hits. Reading
 * them by title is close to useless: the thing that actually eliminates this
 * candidate is not archetype, it is the YEARS BAR buried in the job
 * description. Title and location filtering cannot see it, so a role that
 * looks perfect in the inbox turns out to demand 7+ years, and a role that
 * looks junior ("New Grad") turns out to be an eligibility gate.
 *
 * This script does the screen in the order that discards fastest and cheapest:
 *
 *   1. TITLE + LOCATION + RECENCY  — pure string work over pipeline.md, free.
 *   2. TRACKER DEDUPE             — drop company+role pairs already tracked.
 *   3. LIVENESS                   — HEAD/GET per URL; ~1 in 3 backlog rows is
 *                                   already dead, so this runs before the
 *                                   expensive step, never after.
 *   4. YEARS BAR + COMP           — fetch each surviving JD through its ATS's
 *                                   own API (Greenhouse boards-api, Workday
 *                                   CXS, raw HTML fallback) and extract the
 *                                   minimum stated years requirement.
 *
 * Output is ranked by years bar ascending, so roles with NO stated bar sort
 * first. That ordering is the whole point: it surfaces the openings this
 * candidate can actually clear, rather than the ones that merely sound right.
 *
 * Zero LLM cost. Everything here is regex and HTTP.
 *
 * Usage:
 *   node mine-backlog.mjs                    (JSON, default)
 *   node mine-backlog.mjs --summary          (human-readable ranked table)
 *   node mine-backlog.mjs --max-years 3      (drop anything demanding >3 yrs)
 *   node mine-backlog.mjs --limit 40         (cap JDs fetched; default 60)
 *   node mine-backlog.mjs --since 2026-06-01 (recency floor; default 90 days)
 *   node mine-backlog.mjs --no-liveness      (skip step 3 — faster, noisier)
 *
 * A years bar of `null` means no stated requirement was found. That is a
 * genuine signal, not missing data — but confirm against the posting before
 * applying, because some postings state seniority in prose the regex misses.
 */

import { readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PIPELINE = join(ROOT, 'data', 'pipeline.md');
const TRACKER = join(ROOT, 'data', 'applications.md');

const UA = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) career-ops/mine-backlog',
  Accept: 'application/json,text/html;q=0.9',
};

// ---------------------------------------------------------------------------
// Filters. Kept as named constants rather than inlined so a user can widen the
// net by editing one place. POSITIVE is archetype; NEGATIVE removes functions
// this candidate does not target; US_OK / NON_US gate geography.
// ---------------------------------------------------------------------------

const POSITIVE = /developer relations|developer advocate|devrel|developer experience|developer evangelist|community engineer|ai engineer|applied ai|full[- ]stack|software engineer|software developer|frontend|front[- ]end|product engineer|solutions engineer|developer educat|web engineer|application engineer/i;

const NEGATIVE = /\b(director|head of|vp|intern|sales|account exec|recruit|data scientist|sre|site reliability|security engineer|devops|analyst|research scientist|manager)\b/i;

const US_OK = /remote[^|]*\b(us|usa|united states)\b|\b(united states|usa)\b[^|]*remote|remote:\s*united states|remote\s*-\s*us|philadelphia|king of prussia|malvern|conshohocken|work from home|\bPA\b/i;

const NON_US = /\b(india|poland|berlin|germany|london|united kingdom|singapore|romania|serbia|portugal|spain|france|paris|amsterdam|netherlands|dublin|ireland|australia|japan|tokyo|brazil|israel|bengaluru|bangalore|toronto|montreal|vancouver)\b/i;

// Matches "5+ years", "3-5 years", "2 to 4 years". The trailing context is
// captured so --summary can show WHAT the years apply to; a bar attached to a
// "nice to have" reads very differently from one in required qualifications.
const YEARS = /(\d{1,2})\s*\+?\s*(?:-|–|to)?\s*(\d{1,2})?\s*\+?\s*years?\b([^.]{0,70})/gi;

// Above this, a "years" match is almost certainly company boilerplate
// ("20 years of innovation") rather than a candidate requirement.
const MAX_PLAUSIBLE_YEARS = 20;

export function parsePipeline(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('- [ ] ')) continue;
    const parts = line.slice(6).split('|').map(s => s.trim());
    const posted = /posted:\s*(\d{4}-\d{2}-\d{2})/.exec(line);
    out.push({
      url: parts[0] || '',
      company: parts[1] || '',
      title: parts[2] || '',
      location: parts[3] || '',
      posted: posted ? posted[1] : '',
    });
  }
  return out;
}

export function prefilter(rows, { since, tracker = '' } = {}) {
  const seen = new Set();
  const lowerTracker = tracker.toLowerCase();
  return rows.filter(r => {
    if (!POSITIVE.test(r.title) || NEGATIVE.test(r.title)) return false;
    const blob = `${r.location} ${r.title}`;
    if (!US_OK.test(blob)) return false;
    // A non-US token only disqualifies when no US token rescues the location:
    // "Remote - United States; Toronto" is still a US-eligible posting.
    if (NON_US.test(r.location) && !US_OK.test(r.location)) return false;
    if (since && r.posted && r.posted < since) return false;
    const key = `${r.company.toLowerCase()}::${r.title.toLowerCase().slice(0, 40)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    // Cheap tracker dedupe: both company and a title prefix must already
    // appear. Deliberately loose — a false skip is cheaper than re-evaluating
    // a role that is already a tracked row.
    if (r.company && lowerTracker.includes(r.company.toLowerCase())
        && lowerTracker.includes(r.title.toLowerCase().slice(0, 30))) return false;
    return true;
  });
}

/** Resolve a posting URL to its ATS's machine-readable description endpoint. */
export function descriptionEndpoint(url) {
  const gh = /greenhouse\.io\/([a-z0-9-]+)\/jobs\/(\d+)/i.exec(url);
  if (gh) return { kind: 'greenhouse', url: `https://boards-api.greenhouse.io/v1/boards/${gh[1]}/jobs/${gh[2]}` };
  const wd = /^https:\/\/([^.]+)\.wd(\d+)\.myworkdayjobs\.com\/([^/]+)\/job\/(.+)$/i.exec(url);
  if (wd) return { kind: 'workday', url: `https://${wd[1]}.wd${wd[2]}.myworkdayjobs.com/wday/cxs/${wd[1]}/${wd[3]}/job/${wd[4]}` };
  return { kind: 'html', url };
}

function stripHtml(s) {
  return s
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
    .replace(/\s{2,}/g, ' ');
}

/**
 * Lowest plausible years requirement in the text, with its surrounding phrase.
 * Returns { years: null } when nothing is stated — a real signal, not an error.
 */
export function extractYearsBar(text) {
  let best = null;
  for (const m of text.matchAll(YEARS)) {
    const n = parseInt(m[1], 10);
    if (!Number.isFinite(n) || n > MAX_PLAUSIBLE_YEARS) continue;
    if (best === null || n < best.years) {
      best = { years: n, context: `${m[0]}`.trim().slice(0, 90) };
    }
  }
  return best || { years: null, context: null };
}

export function extractComp(text) {
  const m = text.match(/\$\s?\d{2,3}[,\d]{3}(?:\.\d+)?/g);
  if (!m || m.length === 0) return null;
  const nums = [...new Set(m)].slice(0, 2);
  return nums.join(' – ');
}

async function fetchText(url, timeoutMs = 25000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: UA, signal: ctl.signal, redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Pull a job description out of a raw HTML page.
 *
 * Order matters. Client-rendered boards (Ashby especially) put the real
 * description inside a <script> tag — which is exactly what stripHtml()
 * deletes. Stripping first silently yields "no years bar found" on every
 * Ashby posting, which reads as the best possible result while being the
 * most dangerous wrong answer this script can give. So: structured data
 * first, raw strip only as a last resort.
 */
export function descriptionFromHtml(raw) {
  // 1. schema.org JobPosting — emitted by Greenhouse, Ashby, Lever and others.
  for (const m of raw.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(m[1].trim());
      for (const node of Array.isArray(parsed) ? parsed : [parsed]) {
        if (node && node.description) return node.description;
      }
    } catch { /* a malformed block must not stop the next one */ }
  }
  // 2. Ashby's window.__appData payload.
  const ashby = /"descriptionHtml"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(raw);
  if (ashby) {
    try { return JSON.parse(`"${ashby[1]}"`); } catch { /* fall through */ }
  }
  // 3. Give up and read the visible page.
  return raw;
}

async function describe(row) {
  const ep = descriptionEndpoint(row.url);
  const raw = await fetchText(ep.url);
  let body = raw;
  if (ep.kind === 'greenhouse') body = (JSON.parse(raw).content) || '';
  if (ep.kind === 'workday') body = (JSON.parse(raw).jobPostingInfo || {}).jobDescription || '';
  if (ep.kind === 'html') body = descriptionFromHtml(raw);
  const text = stripHtml(body);
  const bar = extractYearsBar(text);
  return { ...row, years: bar.years, yearsContext: bar.context, comp: extractComp(text) };
}

/** Liveness: a 404 from the ATS API is the cheapest possible dead-posting tell. */
async function isLive(row) {
  const ep = descriptionEndpoint(row.url);
  try {
    const raw = await fetchText(ep.url, 20000);
    if (ep.kind === 'html' && /page you are looking for does\W?n\W?t exist|no longer accepting applications|position (has been|is) (filled|closed)/i.test(stripHtml(raw))) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function mapLimited(items, limit, fn) {
  const out = [];
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]).catch(err => ({ ...items[idx], error: String(err.message || err) }));
    }
  });
  await Promise.all(workers);
  return out;
}

export async function mine({ since, limit = 60, maxYears = null, checkLiveness = true } = {}) {
  if (!existsSync(PIPELINE)) return { error: 'data/pipeline.md not found', results: [] };
  const tracker = existsSync(TRACKER) ? readFileSync(TRACKER, 'utf-8') : '';
  const all = parsePipeline(readFileSync(PIPELINE, 'utf-8'));
  const candidates = prefilter(all, { since, tracker });

  let live = candidates;
  let dead = 0;
  if (checkLiveness) {
    const flags = await mapLimited(candidates, 6, async r => ({ r, ok: await isLive(r) }));
    live = flags.filter(f => f && f.ok).map(f => f.r);
    dead = candidates.length - live.length;
  }

  const described = await mapLimited(live.slice(0, limit), 6, describe);
  let results = described.filter(Boolean);
  if (maxYears !== null) {
    results = results.filter(r => r.years === null || r.years <= maxYears);
  }
  // null years first (no stated bar), then ascending.
  results.sort((a, b) => {
    if (a.years === null && b.years !== null) return -1;
    if (b.years === null && a.years !== null) return 1;
    return (a.years ?? 0) - (b.years ?? 0);
  });

  return {
    scanned: all.length,
    matchedFilters: candidates.length,
    dead,
    described: results.length,
    results,
  };
}

function renderSummary(data) {
  const lines = [];
  lines.push('='.repeat(78));
  lines.push('  Backlog Mine — ranked by years bar (lowest first)');
  lines.push('='.repeat(78));
  lines.push(`  ${data.scanned} unprocessed · ${data.matchedFilters} matched filters · ${data.dead} dead · ${data.described} screened`);
  lines.push('');
  lines.push(`  ${'BAR'.padEnd(7)}${'COMPANY'.padEnd(16)}${'ROLE'.padEnd(44)}${'COMP'.padEnd(20)}LOCATION`);
  lines.push('  ' + '-'.repeat(74));
  for (const r of data.results) {
    const bar = r.years === null ? 'NONE' : `${r.years}+ yrs`;
    lines.push(`  ${bar.padEnd(7)}${(r.company || '?').slice(0, 15).padEnd(16)}${(r.title || '?').slice(0, 43).padEnd(44)}${(r.comp || '—').slice(0, 19).padEnd(20)}${(r.location || '').slice(0, 26)}`);
  }
  lines.push('');
  lines.push('  NONE = no stated years requirement found. Confirm on the posting before');
  lines.push('  applying; some postings state seniority in prose this screen cannot see.');
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const flagValue = (name, fallback) => {
    const i = args.indexOf(name);
    if (i === -1 || i === args.length - 1) return fallback;
    const v = args[i + 1];
    return v.startsWith('--') ? fallback : v;
  };
  const defaultSince = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10);
  const opts = {
    since: flagValue('--since', defaultSince),
    limit: parseInt(flagValue('--limit', '60'), 10),
    maxYears: args.includes('--max-years') ? parseInt(flagValue('--max-years', '99'), 10) : null,
    checkLiveness: !args.includes('--no-liveness'),
  };
  const data = await mine(opts);
  console.log(args.includes('--summary') ? renderSummary(data) : JSON.stringify(data, null, 2));
}
