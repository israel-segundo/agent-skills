#!/usr/bin/env node
// Turn Jira tickets + delivery facts into workbench rows, and rows into one self-contained HTML page.
//
//   workbench.mjs derive TICKETS.json FACTS.json > rows.json
//   workbench.mjs render ROWS.json > workbench.html
//
// No dependencies. The derive rules are deliberately mechanical so the same inputs always give the
// same next step; the skill lets Claude refine a row's text afterwards, never the structure.
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';

// Private settings: ~/.config/workbench/config (or WORKBENCH_CONFIG), plain KEY=value lines.
// Environment variables win over the file. See config.example.
(function loadConfig() {
  const path = process.env.WORKBENCH_CONFIG ?? `${homedir()}/.config/workbench/config`;
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const m = raw.match(/^\s*(?:export\s+)?(WORKBENCH_[A-Z_]+)=(.*)$/);
    if (!m || m[1] in process.env) continue;
    let v = m[2].trim().replace(/^(["'])(.*)\1$/, '$2');
    v = v.replace(/\$HOME|\$\{HOME\}/g, homedir()).replace(/^~(?=\/|$)/, homedir());
    process.env[m[1]] = v;
  }
})();
const JIRA_BASE = (process.env.WORKBENCH_JIRA_BASE ?? '').trim();
// Jira statuses that mean "the code is merged, only validation is left" (default: Testing). A ticket in one
// of them no longer blocks the tickets that depend on it: what they wait for is already on the main branch.
const CODE_DONE = new Set(
  (process.env.WORKBENCH_CODE_DONE_STATUSES ?? 'Testing').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
);
const isFinished = (statusCategory, status) => statusCategory === 'done' || CODE_DONE.has(String(status ?? '').trim().toLowerCase());

const DAY = 86400000;
// The reverse wording: this ticket holds another one up ("blocks", "has to be done before", ...).
const HOLDS_UP = /\b(blocks|(?:is )?(?:a )?(?:prerequisite|dependency) (?:of|for)|(?:has|have) to be (?:done|finished|completed) before|(?:should|must) (?:start|be done|be finished|be completed) before|precedes|is followed by|is waited on by)\b/i;
// A link counts as "this ticket depends on the other one" when its wording, read from this ticket's side,
// says so. Jira link types differ per site ("is blocked by", "should start after", ...), so match phrases.
const DEPENDS_ON = /\b(blocked by|depends on|dependent on|waits? (?:for|on)|waiting (?:for|on)|(?:should |must |has to )?(?:start|begin) after|(?:to be )?(?:done|finished|completed) after|follows|preceded by)\b/i;
const [cmd, a, b] = process.argv.slice(2);
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

// ---------------------------------------------------------------- derive
function deriveRow(t, facts, now) {
  const f = facts[t.key] ?? { prs: [], plan: null };
  const gh = f.prs ?? [];
  const planRows = f.plan?.prs ?? [];
  const byNumber = new Map(gh.map((p) => [p.number, p]));

  // One slice per plan row; with no plan, one per PR found (total unknown).
  let slices;
  let totalKnown = planRows.length > 0;
  if (totalKnown) {
    slices = planRows.map((r) => {
      const pr = r.pr != null ? byNumber.get(r.pr) ?? null : null;
      return { n: r.n, pr, planStatus: r.status, planPr: r.pr };
    });
  } else {
    slices = gh.map((pr, i) => ({ n: i + 1, pr, planStatus: '', planPr: pr.number }));
  }
  for (const s of slices) {
    const pr = s.pr;
    if (pr?.state === 'MERGED') s.kind = 'merged';
    else if (pr?.state === 'OPEN') s.kind = pr.isDraft ? 'draft' : 'open';
    else if (pr?.state === 'CLOSED') s.kind = 'pending';
    else if (/MERGED/.test(s.planStatus)) s.kind = 'merged';
    else if (/REVIEW/.test(s.planStatus)) s.kind = 'open';
    else if (/PROGRESS/.test(s.planStatus)) s.kind = 'inprogress';
    else s.kind = 'pending';
    s.url = pr?.url ?? null;
    s.tag = pr?.release?.tag ?? null;
    s.prodAt = pr?.release?.prodAt ?? null;
  }

  const total = slices.length;
  const cur = slices.find((s) => s.kind !== 'merged') ?? null;
  const allMerged = total > 0 && !cur;
  const merged = slices.filter((s) => s.kind === 'merged');
  const label = total === 0 ? 'No PR yet' : `PR ${cur ? cur.n : total}/${totalKnown ? total : `${total}+`}`;

  // ---- next step
  let next;
  const prRef = (s) => (s.pr ? `#${s.pr.number}` : `PR ${s.n}`);
  if (total === 0) {
    next = t.statusCategory === 'new'
      ? { kind: 'action', text: 'Not started' }
      : { kind: 'action', text: 'No PR found. Check the ticket for the next step' };
  } else if (allMerged) {
    const unreleased = merged.filter((s) => !s.tag);
    const notProd = merged.filter((s) => s.tag && !s.prodAt);
    if (unreleased.length) next = { kind: 'waiting', text: `Waiting on a release that contains ${unreleased.map(prRef).join(', ')}` };
    else if (notProd.length) next = { kind: 'waiting', text: `Waiting on the production deploy of ${[...new Set(notProd.map((s) => s.tag))].join(', ')}` };
    else next = { kind: 'validate', text: totalKnown ? 'All PRs in production: validate, then close' : 'PRs found are in production: validate, then close (no plan, so the PR count is a guess)' };
  } else if (cur.kind === 'open') {
    const p = cur.pr;
    const c = p?.checks;
    if (!p) next = { kind: 'waiting', text: `Waiting on review of ${prRef(cur)}` };
    else if (c?.fail > 0) next = { kind: 'action', text: `Fix ${c.fail} failing check${c.fail > 1 ? 's' : ''} on ${prRef(cur)}` };
    else if (p.reviewDecision === 'CHANGES_REQUESTED') next = { kind: 'action', text: `Address requested changes on ${prRef(cur)}` };
    else if (p.reviewDecision === 'APPROVED') next = { kind: 'action', text: `Approved: merge ${prRef(cur)}` };
    else if (c?.pending > 0) next = { kind: 'waiting', text: `Waiting on CI for ${prRef(cur)}` };
    else {
      const who = p.requested?.length ? ` (${p.requested.join(', ')})` : p.reviewers?.length ? '' : ' (no reviewers requested yet)';
      next = { kind: 'waiting', text: `Waiting on review of ${prRef(cur)}${who}` };
    }
  } else if (cur.kind === 'draft') {
    next = { kind: 'action', text: `Finish the draft ${prRef(cur)}` };
  } else {
    const prev = slices[slices.indexOf(cur) - 1];
    if (prev?.kind === 'merged' && !prev.prodAt) {
      next = { kind: 'waiting', text: `PR ${cur.n} follows once ${prRef(prev)} is in production` };
    } else {
      next = { kind: 'action', text: cur.kind === 'inprogress' ? `Finish PR ${cur.n} and open it for review` : `Start PR ${cur.n}` };
    }
  }

  // ---- Jira status vs delivery. Code Review is only right when every PR is done, or the last PR
  // is open for review/merge with all earlier ones merged.
  const last = slices[slices.length - 1];
  const lastAwaiting = !!last && last.kind === 'open' && slices.slice(0, -1).every((s) => s.kind === 'merged');
  const codeReviewOk = allMerged || lastAwaiting;
  const inCodeReview = /code review|in review/i.test(t.status);
  // Machine assignment: Jira labels shaped worker-<machine-name>. Show just the machine name.
  const workers = (t.labels ?? []).filter((l) => /^worker-./i.test(l)).map((l) => l.replace(/^worker-/i, ''));
  // Blocked: depends on a ticket that is not finished yet. A dependency that is Done, or whose code is merged
  // (a WORKBENCH_CODE_DONE_STATUSES status such as Testing), no longer blocks.
  const blockers = (t.links ?? [])
    .filter((l) => DEPENDS_ON.test(l.relation ?? '') && !isFinished(l.statusCategory, l.status))
    .map((l) => ({ key: l.key, relation: l.relation, status: l.status ?? '', summary: l.summary ?? '' }));
  // Blocking: holds up tickets that are not done yet. Holding up a finished ticket means nothing, and a ticket
  // whose own code is merged (a code-done status) holds nothing up any more.
  const blocking = (isFinished(t.statusCategory, t.status) ? [] : (t.links ?? []))
    .filter((l) => HOLDS_UP.test(l.relation ?? '') && l.statusCategory !== 'done')
    .map((l) => ({ key: l.key, status: l.status ?? '', summary: l.summary ?? '' }));
  const blockedText = blockers.length
    ? blockers.map((b) => `${b.relation} ${b.key}${b.status ? ` (${b.status})` : ''}`).join('; ').replace(/^is /i, '').replace(/^./, (c) => c.toUpperCase())
    : '';
  if (blockers.length && next.kind === 'action') {
    const then = next.text.charAt(0).toLowerCase() + next.text.slice(1);
    next = { kind: 'waiting', text: `${blockedText}. Then: ${then}` };
  }
  // Merge-queue kick-outs of the active PR (the first PR that is not merged), from the GitHub timeline.
  const activePr = cur?.pr?.state === 'OPEN' ? cur.pr : null;
  const queueKicks = activePr?.queueKicks?.total ?? 0;
  const queueKickReasons = activePr?.queueKicks?.reasons ?? {};
  const flags = [];
  if (workers.length > 1) flags.push({ level: 'info', text: `Assigned to several machines: ${workers.join(', ')}.` });
  if (inCodeReview && total > 0 && !codeReviewOk) flags.push({ level: 'warn', text: 'Jira says Code Review, but the last PR is not up for review. Should be In Progress.' });
  if (inCodeReview && total === 0) flags.push({ level: 'warn', text: 'Jira says Code Review, but no PR was found.' });
  if (!inCodeReview && t.statusCategory === 'indeterminate' && lastAwaiting && totalKnown) flags.push({ level: 'info', text: 'Last PR is up for review. Could move to Code Review.' });
  if (allMerged && merged.every((s) => s.prodAt) && t.statusCategory !== 'done') flags.push({ level: 'info', text: 'Everything is in production. Ready to close after validation.' });
  if (!totalKnown && total > 0) flags.push({ level: 'info', text: 'No plan found: PR count is unknown.' });

  // ---- last comment
  let lastComment = null;
  if (t.lastComment) {
    const created = Date.parse(t.lastComment.created);
    const newestMerge = Math.max(0, ...merged.map((s) => Date.parse(s.pr?.mergedAt ?? 0) || 0));
    lastComment = {
      ageDays: Math.max(0, Math.floor((now - created) / DAY)),
      author: t.lastComment.author ?? '',
      excerpt: t.lastComment.excerpt ?? '',
      predatesMerge: newestMerge > created,
    };
    if (lastComment.predatesMerge) flags.push({ level: 'info', text: 'Last comment is older than the latest merge. Its next step may be out of date.' });
  } else if (t.statusCategory !== 'new') {
    flags.push({ level: 'info', text: 'No comments on the ticket yet.' });
  }

  return {
    key: t.key,
    url: t.url ?? (JIRA_BASE ? JIRA_BASE + t.key : ''),
    summary: t.summary,
    fixVersions: Array.isArray(t.fixVersions) ? t.fixVersions.map(String) : [],
    status: t.status,
    statusCategory: t.statusCategory,
    priority: t.priority ?? '',
    due: t.due ?? '',
    points: t.points ?? null,
    updated: t.updated ?? '',
    workers,
    queueKicks,
    queueKickReasons,
    queueKickPr: activePr?.number ?? null,
    blockers,
    blockedText,
    blocking,
    backlog: t.statusCategory === 'new',
    slice: { label, total, totalKnown, items: slices.map((s) => ({ n: s.n, pr: s.pr?.number ?? s.planPr ?? null, kind: s.kind, url: s.url, tag: s.tag, prod: !!s.prodAt })) },
    next,
    flags,
    lastComment,
  };
}

function derive() {
  // Epics are containers, not work: they never get a card.
  const tickets = readJson(a).filter((t) => t.issueType !== 'Epic');
  const facts = readJson(b);
  const now = Date.now();
  const rows = tickets.map((t) => deriveRow(t, facts, now));
  const repo = (process.env.WORKBENCH_REPOS ?? '').split(',')[0].trim();
  const jira = JIRA_BASE;
  process.stdout.write(JSON.stringify({ generatedAt: new Date(now).toISOString(), meta: { repo, jira }, rows }, null, 1) + '\n');
}

// ---------------------------------------------------------------- render
const CSS = `
:root{--paper:#f3f7fc;--panel:#fff;--ink:#1d4ba8;--ink-soft:#9ab6e2;--line:#cddcf0;--fg:#14233d;--muted:#51627d;--accent:#1d4ba8;
--act:#b4361f;--act-bg:#fdeae6;--wait:#8a5a00;--wait-bg:#fff2d6;--ok:#176b3a;--ok-bg:#dff4e6;--info:#1d4ba8;--info-bg:#e4edfb;
--seg-merged:#2f9e5f;--seg-open:#d6a010;--seg-draft:#9aa3ad;--seg-pending:#d3dceb;--seg-inprogress:#1d4ba8;
--mono:"IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--sans:"IBM Plex Sans",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color-scheme:light}
body{background-color:var(--paper);color:var(--fg);font:14px/1.45 var(--sans);
background-image:linear-gradient(rgba(29,75,168,.075) 1px,transparent 1px),linear-gradient(90deg,rgba(29,75,168,.075) 1px,transparent 1px),linear-gradient(rgba(29,75,168,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(29,75,168,.035) 1px,transparent 1px);
background-size:96px 96px,96px 96px,24px 24px,24px 24px;
padding-left:max(16px,env(safe-area-inset-left,0px));padding-right:max(16px,env(safe-area-inset-right,0px));padding-block:20px}
.wrap{max-width:1500px;margin:0 auto}
header{display:flex;flex-wrap:wrap;gap:10px 16px;align-items:flex-end;justify-content:space-between;margin-bottom:14px;padding-bottom:10px;border-bottom:2px solid var(--ink)}
h1{font:600 24px/1.1 var(--mono);margin:0;letter-spacing:-.01em;color:var(--ink);text-transform:uppercase}
h1 .ico{font-family:system-ui,"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif;margin-right:8px;text-transform:none}
.asof{font:500 11px/1.3 var(--mono);color:var(--ink);text-transform:uppercase;letter-spacing:.06em;border:1px solid var(--ink);background:var(--panel);padding:5px 9px;font-variant-numeric:tabular-nums}
.summary{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 16px;padding:0;list-style:none}
.summary li{background:var(--panel);border:1px solid var(--ink-soft);border-radius:2px;padding:4px 10px;font:500 12px var(--mono);color:var(--muted)}
.summary li b{color:var(--ink);font-size:14px;font-variant-numeric:tabular-nums}
.summary li.bad{border-color:var(--act);color:var(--act)}.summary li.bad b{color:var(--act)}
.board{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(290px,1fr);gap:14px;overflow-x:auto;padding-bottom:10px;align-items:start}
.colm{background:rgba(255,255,255,.62);border:1px dashed var(--ink-soft);border-radius:2px;padding:10px;min-width:0;display:grid;gap:8px;align-content:start}
.colh{display:flex;align-items:center;gap:8px;padding:0 0 4px}
.colh h2{margin:0;flex:1;display:flex;align-items:center;gap:8px;font:600 11px var(--mono);text-transform:uppercase;letter-spacing:.09em;color:var(--ink);white-space:nowrap}
.colh h2::before,.colh h2::after{content:"";flex:1;min-width:10px;height:7px;border-top:1px solid var(--ink-soft);border-left:1px solid var(--ink-soft);border-right:1px solid var(--ink-soft);margin-top:2px}
.colh h2::before{flex:0 0 14px}
.colh .n{font:600 12px var(--mono);color:var(--ink);background:var(--panel);border:1px solid var(--ink-soft);padding:0 6px;font-variant-numeric:tabular-nums}
.card{background:var(--panel);border:1px solid var(--line);border-left:3px solid var(--ink-soft);border-radius:2px;padding:9px 11px;display:grid;gap:6px;min-width:0;box-shadow:0 1px 0 rgba(29,75,168,.06)}
.card.mismatch{border-left-color:var(--act)}
.card.k-action{border-left-color:var(--act)}
.card.k-waiting{border-left-color:var(--seg-open)}
.card.k-validate{border-left-color:var(--seg-merged)}
.top{display:flex;gap:8px;align-items:baseline;justify-content:space-between}
.key{font:600 12px var(--mono);color:var(--accent);text-decoration:none;font-variant-numeric:tabular-nums;white-space:nowrap;letter-spacing:.02em}
.key:hover{text-decoration:underline}
.chips{display:flex;gap:6px;color:var(--muted);font:500 11px var(--mono);white-space:nowrap;align-items:center;flex-wrap:wrap;justify-content:flex-end}
.machine{font:600 11px var(--mono);color:var(--ink);background:var(--info-bg);border:1px solid var(--ink-soft);border-radius:999px;padding:0 8px 0 6px}
.machine .ico{font-family:system-ui,"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif;margin-right:3px}
.sum{margin:0;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;font-weight:500}
.next{display:flex;gap:7px;align-items:baseline;min-width:0}
.tag{font:700 10px var(--mono);text-transform:uppercase;letter-spacing:.06em;border-radius:2px;padding:1px 6px;white-space:nowrap}
.tag.action{color:var(--act);background:var(--act-bg)}.tag.waiting{color:var(--wait);background:var(--wait-bg)}.tag.validate{color:var(--ok);background:var(--ok-bg)}
.nt{font-size:13px;overflow-wrap:anywhere}
.slice{display:flex;align-items:center;gap:8px}
.segs{display:flex;gap:3px}
.seg{width:22px;height:7px;border-radius:1px;background:var(--seg-pending);display:block}
a.seg:hover{outline:1px solid var(--fg)}
.seg.merged{background:var(--seg-merged)}.seg.open{background:var(--seg-open)}.seg.draft{background:var(--seg-draft)}.seg.inprogress{background:var(--seg-inprogress)}
.seg.prod{box-shadow:inset 0 -2px 0 rgba(0,0,0,.28)}
.lbl{font:500 11px var(--mono);color:var(--muted);font-variant-numeric:tabular-nums}
.cm{font-size:12px;color:var(--muted);overflow-wrap:anywhere}
.flags{display:grid;gap:3px}
.flag{font-size:12px;padding-left:8px;border-left:3px solid var(--line);color:var(--muted)}
.flag.warn{border-left-color:var(--act);color:var(--act)}
.flag.info{border-left-color:var(--info)}
.meta{font:500 11px var(--mono);color:var(--muted);display:flex;flex-wrap:wrap;gap:2px 12px}
.meta span{white-space:nowrap}
.card.blocked{background-image:repeating-linear-gradient(135deg,rgba(180,54,31,.06) 0 8px,transparent 8px 16px);border-left-color:var(--act);border-left-style:dashed}
.pill-fire{font:700 11px var(--mono);color:var(--wait);background:var(--wait-bg);border:1px solid var(--seg-open);border-radius:999px;padding:0 7px;font-variant-numeric:tabular-nums}
.pill-fire .ico{font-family:system-ui,"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif;margin-right:3px}
.pill-blocked{font:700 10px var(--mono);text-transform:uppercase;letter-spacing:.06em;color:var(--act);background:var(--act-bg);border:1px solid var(--act);border-radius:2px;padding:0 6px}
.pill-blocked .ico{font-family:system-ui,"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif;margin-right:3px}
.blk{font:500 12px var(--mono);color:var(--act);overflow-wrap:anywhere}
.summary li.blk-chip{border-color:var(--act);color:var(--act)}.summary li.blk-chip b{color:var(--act)}
.pill-sick{font:600 11px var(--mono);color:var(--act);background:var(--act-bg);border:1px solid var(--act);border-radius:999px;padding:0 7px;font-variant-numeric:tabular-nums}
.pill-sick .ico{font-family:system-ui,"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif;margin-right:3px}
.more{background:var(--panel);border:1px dashed var(--ink-soft);border-radius:2px;color:var(--ink);font:500 12px var(--mono);padding:7px;cursor:pointer}
.more:hover{border-color:var(--ink)}
.empty{color:var(--muted);font:12px var(--mono);padding:6px 4px}
[hidden]{display:none!important}
.xref{color:var(--accent);text-decoration:none;font-variant-numeric:tabular-nums}
.xref:hover{text-decoration:underline}
.block{display:flex;flex-wrap:wrap;margin-top:14px;border:1px solid var(--ink);background:var(--panel);font:500 11px var(--mono);color:var(--ink);text-transform:uppercase;letter-spacing:.06em;width:max-content;max-width:100%}
.block div{padding:6px 12px;border-right:1px solid var(--ink)}
.block div:last-child{border-right:0}
.block .ico{font-family:system-ui,"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif;margin-right:4px}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.fvbar{margin:-6px 0 14px}
details.fv{position:relative;display:inline-block}
details.fv>summary{cursor:pointer;list-style:none;font:500 12px var(--mono);color:var(--ink);background:var(--panel);border:1px solid var(--ink);padding:5px 10px;text-transform:uppercase;letter-spacing:.06em}
details.fv>summary::-webkit-details-marker{display:none}
.fvlist{position:absolute;z-index:5;top:100%;left:0;margin-top:4px;background:var(--panel);border:1px solid var(--ink);padding:8px 10px;display:grid;gap:6px;min-width:240px;max-height:60vh;overflow:auto;font:500 12px var(--mono);color:var(--fg);box-shadow:0 4px 12px rgba(20,35,61,.12)}
.fvopt{display:flex;gap:7px;align-items:center;white-space:nowrap;cursor:pointer}
.fvall{justify-self:start;font:500 11px var(--mono);color:var(--accent);background:none;border:0;padding:0;cursor:pointer;text-decoration:underline}
@media (max-width:520px){.board{grid-auto-columns:minmax(260px,86%)}.card{padding:9px}}
`;

const JS = `
(function(){
var data=JSON.parse(document.getElementById('wb-data').textContent);
var rows=data.rows;
function el(t,c,x){var e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e}
function fmtDate(iso){if(!iso)return '';var d=new Date(iso);if(isNaN(d))return iso;return d.toLocaleString('en-US',{timeZone:'America/Mexico_City',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})+' CST'}
function ago(n){return n===0?'today':n===1?'1 day ago':n+' days ago'}
document.getElementById('asof').textContent='Updated '+fmtDate(data.generatedAt);
var blk=document.getElementById('block');
[['\uD83D\uDCD0','Drawing: My Workbench'],['','Source: Jira, GitHub, plans'],['','Drawn '+fmtDate(data.generatedAt)]].forEach(function(c){var d=el('div');if(c[0]){d.appendChild(el('span','ico',c[0]))}d.appendChild(document.createTextNode(c[1]));blk.appendChild(d)});
var meta=data.meta||{};
var prUrl={};rows.forEach(function(r){r.slice.items.forEach(function(it){if(it.pr&&it.url)prUrl[it.pr]=it.url})});
function prLink(n){return prUrl[n]||(meta.repo?'https://github.com/'+meta.repo+'/pull/'+n:'')}
function link(text,href){var a=el('a','xref',text);a.href=href;a.target='_blank';a.rel='noopener';return a}
function rich(tag,cls,text){
 var e=el(tag,cls);var re=/#(\\d+)|\\b([A-Z][A-Z0-9]{1,9}-\\d+)\\b/g;var last=0,m;
 while((m=re.exec(text))){
  if(m.index>last)e.appendChild(document.createTextNode(text.slice(last,m.index)));
  var href=m[1]?prLink(m[1]):(meta.jira?meta.jira+m[2]:'');
  e.appendChild(href?link(m[0],href):document.createTextNode(m[0]));
  last=m.index+m[0].length}
 if(last<text.length)e.appendChild(document.createTextNode(text.slice(last)));
 return e}
function hasWarn(r){return r.flags.some(function(f){return f.level==='warn'})}
var all=data.rows;rows=all;
var sum=document.getElementById('summary');
var board=document.getElementById('board');
var FV_KEY='workbench.fixVersions';
var NONE='(no fix version)';
function loadPick(){try{var s=JSON.parse(localStorage.getItem(FV_KEY)||'null');return Array.isArray(s)?s:null}catch(e){return null}}
function savePick(p){try{localStorage.setItem(FV_KEY,JSON.stringify(p))}catch(e){}}
var fvNames=[];all.forEach(function(r){(r.fixVersions||[]).forEach(function(v){if(fvNames.indexOf(v)<0)fvNames.push(v)})});fvNames.sort();
var fvOpts=fvNames.concat(all.some(function(r){return !(r.fixVersions||[]).length})?[NONE]:[]);
var pick=loadPick();
var picked=pick?fvOpts.filter(function(o){return pick.indexOf(o)>=0}):fvOpts.slice();
function visible(r){var v=r.fixVersions||[];if(!v.length)return picked.indexOf(NONE)>=0;return v.some(function(x){return picked.indexOf(x)>=0})}
function draw(){
rows=all.filter(visible);
sum.innerHTML='';board.innerHTML='';
var live=rows.filter(function(r){return !r.backlog});
function chip(label,n,bad){var li=el('li',bad?'bad':'');li.appendChild(el('b',null,String(n)));li.appendChild(document.createTextNode(' '+label));sum.appendChild(li)}
chip('in flight',live.length);
chip('need you',live.filter(function(r){return r.next.kind==='action'}).length);
chip('waiting',live.filter(function(r){return r.next.kind==='waiting'}).length);
chip('ready to close',live.filter(function(r){return r.next.kind==='validate'}).length);
var mm=live.filter(hasWarn).length; if(mm)chip('status mismatch',mm,true);
var bl=rows.filter(function(r){return (r.blockers||[]).length>0}).length; if(bl){chip('blocked',bl,true);sum.lastChild.className='blk-chip'}
chip('backlog',rows.length-live.length);
var known=['Backlog','To Do','In Progress','Code Review'];
var names=[];rows.forEach(function(r){if(names.indexOf(r.status)<0)names.push(r.status)});
var cols=known.filter(function(n){return names.indexOf(n)>=0||n==='Backlog'||n==='In Progress'||n==='Code Review'});
names.forEach(function(n){if(cols.indexOf(n)<0)cols.push(n)});
var order={action:0,waiting:1,validate:2};
function isBlocked(r){return (r.blockers||[]).length>0}
// Blocked cards sort last in active columns (nothing to do yet) but first in Backlog and To Do, so they are never hidden behind "Show more".
function rank(r){return (hasWarn(r)?0:1)*100+(isBlocked(r)?(r.backlog?-10:10):0)+(order[r.next.kind]||0)}
function card(r){
 var blocked=(r.blockers||[]).length>0;
 var c=el('article','card'+(hasWarn(r)?' mismatch':'')+(blocked?' blocked':'')+(r.backlog?'':' k-'+r.next.kind));
 var top=el('div','top');
 var k;if(r.url){k=el('a','key',r.key);k.href=r.url;k.target='_blank';k.rel='noopener'}else{k=el('span','key',r.key)}top.appendChild(k);
 var ch=el('div','chips');
 if(blocked){var bp=el('span','pill-blocked');bp.appendChild(el('span','ico','\uD83D\uDEA7'));bp.appendChild(document.createTextNode('Blocked'));bp.title=r.blockedText;ch.appendChild(bp)}
 if((r.queueKicks||0)>0){var sp=el('span','pill-sick');sp.appendChild(el('span','ico','\uD83E\uDD12'));sp.appendChild(document.createTextNode(String(r.queueKicks)));var rs=Object.keys(r.queueKickReasons||{}).map(function(k){return k+' x'+r.queueKickReasons[k]}).join(', ');sp.title='Kicked out of the merge queue '+r.queueKicks+' time'+(r.queueKicks===1?'':'s')+' (PR #'+r.queueKickPr+')'+(rs?': '+rs:'');ch.appendChild(sp)}
 if((r.blocking||[]).length){var fp=el('span','pill-fire');fp.appendChild(el('span','ico','\uD83D\uDD25'));fp.appendChild(document.createTextNode(String(r.blocking.length)));fp.title='Blocking '+r.blocking.map(function(b){return b.key+(b.status?' ('+b.status+')':'')}).join(', ');ch.appendChild(fp)}
 (r.workers||[]).forEach(function(w){var m=el('span','machine');var ic=el('span','ico','\uD83D\uDCBB');m.appendChild(ic);m.appendChild(document.createTextNode(w));m.title='Assigned to machine '+w;ch.appendChild(m)});
 if(r.points!=null)ch.appendChild(el('span',null,r.points+' pts'));
 if(r.priority&&r.priority!=='Lowest'&&r.priority!=='Low')ch.appendChild(el('span',null,r.priority));
 top.appendChild(ch);c.appendChild(top);
 c.appendChild(rich('p','sum',r.summary));
 if(blocked&&r.backlog)c.appendChild(rich('div','blk',r.blockedText));
 if(!r.backlog){
  var n=el('div','next');n.appendChild(el('span','tag '+r.next.kind,r.next.kind==='action'?'Do':r.next.kind==='waiting'?'Wait':'Check'));
  n.appendChild(rich('span','nt',r.next.text));c.appendChild(n);
  if(r.slice.items.length){
   var s=el('div','slice');var segs=el('div','segs');
   r.slice.items.forEach(function(it){
    var e=it.url?el('a','seg '+it.kind+(it.prod?' prod':'')):el('span','seg '+it.kind);
    if(it.url){e.href=it.url;e.target='_blank';e.rel='noopener'}
    e.title='PR '+it.n+': '+it.kind+(it.tag?' in '+it.tag:'')+(it.prod?' (in production)':'');
    segs.appendChild(e)});
   s.appendChild(segs);s.appendChild(el('span','lbl',r.slice.label));c.appendChild(s)}
  if(r.note)c.appendChild(rich('div','cm',r.note));
  if(r.flags.length){var f=el('div','flags');r.flags.forEach(function(x){f.appendChild(rich('div','flag '+x.level,x.text))});c.appendChild(f)}
 }
 var m=el('div','meta');
 if(r.due)m.appendChild(el('span',null,'Due '+r.due));
 if(r.lastComment)m.appendChild(el('span',null,'Last comment '+ago(r.lastComment.ageDays)));
 if(m.childNodes.length)c.appendChild(m);
 return c}
cols.forEach(function(name){
 var list=rows.filter(function(r){return r.status===name}).sort(function(a,b){return rank(a)-rank(b)||(b.updated>a.updated?1:-1)});
 var col=el('section','colm');
 var h=el('div','colh');h.appendChild(el('h2',null,name));h.appendChild(el('span','n',String(list.length)));col.appendChild(h);
 if(!list.length)col.appendChild(el('div','empty','Nothing here'));
 var LIMIT=6, isBacklog=list.length&&list[0].backlog;
 list.forEach(function(r,i){var c=card(r);if(isBacklog&&i>=LIMIT){c.hidden=true;c.setAttribute('data-extra','1')}col.appendChild(c)});
 if(isBacklog&&list.length>LIMIT){
  var b=el('button','more','Show '+(list.length-LIMIT)+' more');b.type='button';b.id='more-'+name.replace(/[^A-Za-z0-9]/g,'');
  var open=false;
  b.addEventListener('click',function(){open=!open;col.querySelectorAll('[data-extra]').forEach(function(x){x.hidden=!open});b.textContent=open?'Show fewer':'Show '+(list.length-LIMIT)+' more'});
  col.appendChild(b)}
 board.appendChild(col)});
}
function buildFv(){
 var bar=document.getElementById('fvbar');
 if(!fvOpts.length)return;
 var det=el('details','fv');det.appendChild(el('summary',null,'Fix version'));
 var box=el('div','fvlist');
 var cbs=[];
 function sync(){picked=fvOpts.filter(function(o,i){return cbs[i].checked});savePick(picked);draw()}
 var showAll=el('button','fvall','Show all');showAll.type='button';
 showAll.addEventListener('click',function(){cbs.forEach(function(c){c.checked=true});sync()});
 box.appendChild(showAll);
 fvOpts.forEach(function(o){var lab=el('label','fvopt');var cb=document.createElement('input');cb.type='checkbox';cb.value=o;cb.checked=picked.indexOf(o)>=0;cb.addEventListener('change',sync);cbs.push(cb);lab.appendChild(cb);lab.appendChild(document.createTextNode(o));box.appendChild(lab)});
 det.appendChild(box);bar.appendChild(det);
}
buildFv();draw();
})();
`;

function render() {
  const data = readJson(a);
  const json = JSON.stringify(data).replace(/</g, '\\u003c').replace(/[\u2028\u2029]/g, (c) => '\\u' + c.charCodeAt(0).toString(16));
  const html = `<meta charset="utf-8">
<title>My Workbench</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600;700&family=IBM+Plex+Sans:wght@400;500;600&display=swap">
<style>${CSS}</style>
<div class="wrap">
<header><h1><span class="ico">🛠️</span>My Workbench</h1><span class="asof" id="asof"></span></header>
<ul class="summary" id="summary"></ul>
<div class="fvbar" id="fvbar"></div>
<main class="board" id="board"></main>
<footer class="block" id="block"></footer>
</div>
<script id="wb-data" type="application/json">${json}</script>
<script>${JS}</script>
`;
  process.stdout.write(html);
}

if (cmd === 'derive' && a && b) derive();
else if (cmd === 'render' && a) render();
else {
  console.error('usage: workbench.mjs derive TICKETS.json FACTS.json | workbench.mjs render ROWS.json');
  process.exit(2);
}
