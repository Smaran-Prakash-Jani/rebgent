'use strict';
// Cross-review: before the merge, every agent's branch is reviewed by another agent.
//
// 1. Rebgent runs each branch's tests.
// 2. Each reviewer reads the author's task, the change and that test result. It runs read-only in the
//    author's copy (it can open any file but change nothing) and reports specific findings tied to lines.
// 3. Each author fixes the bugs and risks it was given, or says why a finding is wrong.
// 4. Rebgent commits the fixes, runs the branch's tests again and records what the review caught:
//    findings, fixes, dismissals, and how long it all added before the merge.
//
// The pure helpers (assignment, prompts, parsing, totals) are exported for the tests.

const { label } = require('./brief.cjs');

const SEVERITIES = ['bug', 'risk', 'nit'];
const MAX_FINDINGS = 6;
const SEND_TO_AUTHOR = new Set(['bug', 'risk']); // nits are shown, not sent back

// ------------------------------------------------------------------ who reviews whom

/**
 * Pair every author with a reviewer from the pool, in a ring (A reviews B, B reviews C, C reviews A),
 * never themselves, spreading the work evenly.
 * @param authors agents whose branch has changes
 * @param pool    agents able to review (finished their own work)
 */
function assignReviewers(authors, pool) {
  const load = Object.fromEntries(pool.map((id) => [id, 0]));
  const out = [];
  for (const author of authors) {
    const at = pool.indexOf(author);
    const ring = at === -1 ? pool : [...pool.slice(at + 1), ...pool.slice(0, at)];
    const reviewer = ring.filter((id) => id !== author).sort((a, b) => load[a] - load[b])[0];
    if (!reviewer) continue;
    load[reviewer]++;
    out.push({ author, reviewer });
  }
  return out;
}

// ------------------------------------------------------------------ prompts

function testLine(t) {
  if (!t) return 'This project has no test command, so no tests were run.';
  const sum = (t.output.match(/^# (pass|fail) \d+/gm) || []).join(', ');
  if (t.ok) return `The project's tests pass on this branch${sum ? ` (${sum})` : ''}.`;
  return `The project's tests FAIL on this branch (exit ${t.code}${sum ? `, ${sum}` : ''}). End of the output:\n${String(t.output).slice(-1500)}`;
}

function reviewPrompt({ reviewer, author, tasks, diff, stat, truncated, tests }) {
  const others = Object.keys(tasks).filter((id) => id !== author);
  return [
    `You are ${label(reviewer)}, reviewing ${label(author)}'s work before Rebgent merges it. ${label(author)} wrote this change; you did not.`,
    `You are in ${label(author)}'s copy of the project, read-only: open any file you need for context, but do not change anything and do not run commands that change files.`,
    '',
    `${label(author)}'s task:`,
    tasks[author],
    others.length ? '' : null,
    others.length ? 'Other agents worked on these tasks at the same time (their branches are merged separately; only flag a real clash):' : null,
    ...others.map((id) => `- ${label(id)}: ${tasks[id]}`),
    '',
    `The change${stat ? ` (${stat.trim()})` : ''}:`,
    '```diff',
    diff || '(empty diff)',
    '```',
    truncated ? '(The diff was cut short to fit; read the full files in this copy if you need them.)' : null,
    '',
    testLine(tests),
    '',
    'Review it for real problems only: bugs, wrong results, edge cases the task needs, missing or broken tests for the new code, security problems, and clashes with the other tasks. Skip style and taste.',
    `Every finding must point at a file and a line in this change, say what goes wrong, and say how to fix it. At most ${MAX_FINDINGS} findings, most important first. If the change is right, say so: an empty list is a good result.`,
    'Severity: "bug" = gives wrong results or breaks something now; "risk" = likely to break or mislead soon; "nit" = small and optional.',
    '',
    'Reply with one JSON block and nothing after it:',
    '```json',
    '{"verdict": "approve or changes", "findings": [{"file": "path/in/repo.js", "line": 12, "severity": "bug", "problem": "what goes wrong", "fix": "how to fix it"}]}',
    '```',
  ]
    .filter((l) => l !== null)
    .join('\n');
}

const RETRY_NOTE = '\n\nYour last reply did not contain the JSON block. Answer again with only the JSON block described above.';

function fixPrompt({ author, reviewer, task, findings, memory }) {
  return [
    `You are ${label(author)}. Before Rebgent merges your work, ${label(reviewer)} reviewed it.`,
    'You are back in your own copy of the project, with your earlier work in place.',
    '',
    'Your task was:',
    task,
    '',
    `${label(reviewer)}'s findings:`,
    ...findings.map((f, i) => `${i + 1}. [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ''}: ${f.problem}${f.fix ? ` Suggested fix: ${f.fix}` : ''}`),
    '',
    'For each finding, either fix it, or leave the code as it is if you are sure the finding is wrong. Keep the fixes small and do not start new work. Run the tests again if the project has them.',
    memory ? '' : null,
    memory ? 'Team memory (follow the standing notes):' : null,
    memory || null,
    '',
    'Rules:',
    '- Work only inside the current directory.',
    '- Do not run git commit, git push, git checkout or change branches. Rebgent commits your work for you.',
    '- Do not start long-running servers.',
    '',
    'Finish with one line per finding, in the same order and nothing else on those lines:',
    '1. FIXED: what you changed',
    '2. DISMISSED: why the finding is wrong',
  ]
    .filter((l) => l !== null)
    .join('\n');
}

// ------------------------------------------------------------------ parsing replies

function normSeverity(s) {
  const v = String(s || '').toLowerCase();
  if (SEVERITIES.includes(v)) return v;
  if (/crit|high|error|blocker|major|bug/.test(v)) return 'bug';
  if (/low|minor|style|nit|info|suggest/.test(v)) return 'nit';
  return 'risk';
}

function normFile(f) {
  return String(f || '')
    .trim()
    .replace(/^`|`$/g, '')
    .replace(/^(?:a|b)\//, '')
    .replace(/^\.\//, '');
}

/** Find the reviewer's JSON block (the last one that has a findings list). */
function parseReview(text) {
  const t = String(text || '');
  // fenced blocks, last first; then every "{ … last }" span, widest first
  const candidates = [...t.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]).reverse();
  const end = t.lastIndexOf('}');
  for (let i = t.indexOf('{'); end !== -1 && i !== -1 && i < end; i = t.indexOf('{', i + 1)) candidates.push(t.slice(i, end + 1));
  for (const c of candidates) {
    let j;
    try {
      j = JSON.parse(c.trim());
    } catch {
      continue;
    }
    if (!j || !Array.isArray(j.findings)) continue;
    const findings = j.findings
      .filter((f) => f && typeof f === 'object' && String(f.problem || f.issue || f.description || '').trim())
      .slice(0, MAX_FINDINGS + 2)
      .map((f) => ({
        file: normFile(f.file || f.path),
        line: Number.isFinite(Number(f.line)) && Number(f.line) > 0 ? Math.round(Number(f.line)) : null,
        severity: normSeverity(f.severity),
        problem: String(f.problem || f.issue || f.description).trim().slice(0, 600),
        fix: String(f.fix || f.suggestion || '').trim().slice(0, 600),
      }));
    const verdict = findings.some((f) => SEND_TO_AUTHOR.has(f.severity)) ? 'changes' : 'approve';
    return { parsed: true, verdict, findings };
  }
  return { parsed: false, verdict: null, findings: [] };
}

/** The author's "1. FIXED: …" / "2. DISMISSED: …" lines, one per finding sent. */
function parseResponses(text, n) {
  const out = Array.from({ length: n }, () => ({ status: 'unanswered', note: '' }));
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^\s*(?:[-*]\s*)?\**(\d+)[.):]\**\s*\**\s*(FIXED|DISMISSED|NOT FIXED|WON'?T FIX|SKIPPED)\b\**\s*[:\-–—]?\s*(.*)$/i);
    if (!m) continue;
    const i = Number(m[1]) - 1;
    if (i < 0 || i >= n) continue;
    out[i] = { status: /^fixed$/i.test(m[2]) ? 'fixed' : 'dismissed', note: m[3].replace(/\*+$/, '').trim().slice(0, 400) };
  }
  return out;
}

// ------------------------------------------------------------------ totals and notes

function totals(pairs, ms) {
  const t = { pairs: pairs.length, findings: 0, bug: 0, risk: 0, nit: 0, sent: 0, fixed: 0, dismissed: 0, unanswered: 0, bugsFixed: 0, testsFixed: 0, testsBroken: 0, reviewMs: 0, fixMs: 0, ms };
  for (const p of pairs) {
    t.reviewMs += p.reviewMs || 0;
    t.fixMs += p.fixMs || 0;
    for (const f of p.findings || []) {
      t.findings++;
      t[f.severity]++;
      if (!f.response) continue;
      t.sent++;
      t[f.response.status]++;
      if (f.severity === 'bug' && f.response.status === 'fixed') t.bugsFixed++;
    }
    if (p.testsBefore && p.testsAfter) {
      if (!p.testsBefore.ok && p.testsAfter.ok) t.testsFixed++;
      if (p.testsBefore.ok && !p.testsAfter.ok) t.testsBroken++;
    }
  }
  return t;
}

const mmss = (ms) => `${Math.floor(ms / 60000)}:${String(Math.round((ms % 60000) / 1000)).padStart(2, '0')}`;

function totalsLine(t) {
  if (!t.findings) return `Cross-review found nothing to fix (${t.pairs} review${t.pairs === 1 ? '' : 's'}, ${mmss(t.ms)} before the merge).`;
  const sev = SEVERITIES.filter((s) => t[s]).map((s) => `${t[s]} ${s}${t[s] === 1 ? '' : 's'}`);
  return (
    `Cross-review added ${mmss(t.ms)} before the merge: ${t.findings} finding${t.findings === 1 ? '' : 's'} (${sev.join(', ')}), ${t.fixed} fixed, ${t.dismissed} dismissed` +
    (t.unanswered ? `, ${t.unanswered} unanswered` : '') +
    (t.testsFixed ? `; fixes made failing tests pass on ${t.testsFixed} branch${t.testsFixed === 1 ? '' : 'es'}` : '') +
    (t.testsBroken ? `; tests broke on ${t.testsBroken} branch${t.testsBroken === 1 ? '' : 'es'} after fixes` : '') +
    '.'
  );
}

/** Markdown for the run note in the vault. */
function reviewMarkdown(review, L = label) {
  if (!review?.pairs?.length) return [];
  const out = ['## Cross-review', '', totalsLine(review.totals), ''];
  for (const p of review.pairs) {
    const tb = p.testsBefore ? (p.testsBefore.ok ? 'tests passed' : 'tests failed') : 'no tests';
    out.push(`### ${L(p.reviewer)} reviewed ${L(p.author)}'s branch (${Math.round((p.reviewMs || 0) / 1000)} s, ${tb} before review)`, '');
    if (p.error) out.push(`Review failed: ${p.error}`, '');
    else if (!p.findings.length) out.push('No findings: approved as it was.', '');
    for (const f of p.findings) {
      const where = f.file ? ` \`${f.file}${f.line ? `:${f.line}` : ''}\`` : '';
      const resp = f.response ? ` → **${f.response.status}**${f.response.note ? `: ${f.response.note}` : ''}` : f.severity === 'nit' ? ' (nit, not sent)' : '';
      out.push(`- **${f.severity}**${where}: ${f.problem}${f.fix ? ` Fix: ${f.fix}` : ''}${resp}`);
    }
    if (p.findings.length) out.push('');
    if (p.testsAfter) out.push(`After ${L(p.author)}'s fixes: tests ${p.testsAfter.ok ? 'pass' : 'FAIL'}.`, '');
  }
  return out;
}

// ------------------------------------------------------------------ the review phase

/**
 * Run the whole cross-review between "agents finished" and "merge".
 * @param ctx {
 *   run, ids, tasks, state, memory, o,              the build
 *   harness(step, text, data), forward(event),        reporting
 *   runAgent, AGENTS, procs, isStopped(),             running agents
 *   collect(run, id, message), git, testCommand(dir), runTests(dir, cmd)
 * }
 * @returns { pairs, totals, ms } or null when there was nothing to review
 */
async function crossReview(ctx) {
  const { run, ids, tasks, state, harness, forward } = ctx;
  const names = (list) => list.map(label).join(', ');
  const t0 = Date.now();
  const authors = ids.filter((id) => state[id].result?.files?.length);
  const pool = ids.filter((id) => state[id].done?.ok);
  const pairs = assignReviewers(authors, pool).map((p) => ({ ...p, findings: [] }));
  if (!pairs.length) {
    if (authors.length) harness('note', `Cross-review skipped: no other agent finished its own work, so nobody can review ${names(authors)}.`);
    return null;
  }
  const unreviewed = authors.filter((a) => !pairs.some((p) => p.author === a));

  harness(
    'review',
    `Cross-review before the merge: ${pairs.map((p) => `${label(p.reviewer)} reviews ${label(p.author)}'s branch`).join(', ')}. ` +
      'Each reviewer gets the task, the change and the branch\'s test result, and can read the code but not change it.' +
      (unreviewed.length ? ` Not reviewed (nobody free): ${names(unreviewed)}.` : ''),
    { pairs: pairs.map(({ author, reviewer }) => ({ author, reviewer })) },
  );

  // 1. each branch's own tests, so the reviewer knows whether it works
  const cmd = ctx.testCommand(run.worktrees[pairs[0].author].path);
  if (cmd) {
    await Promise.all(
      pairs.map(async (p) => {
        p.testsBefore = await ctx.runTests(run.worktrees[p.author].path, cmd);
      }),
    );
    harness('branch-tests', `Ran the tests on each branch first: ${pairs.map((p) => `${label(p.author)}'s ${p.testsBefore.ok ? 'pass' : 'FAIL'}`).join(', ')}.`);
  }

  // run one agent and wait for its final text; events are tagged with the stage for the app
  const runOnce = (id, opts, stage, about) =>
    new Promise((resolve) => {
      let done = null;
      const p = ctx.runAgent(ctx.AGENTS[id], { runDir: run.dir, memoryMax: ctx.o.memory, model: ctx.o.models?.[id], numCtx: ctx.o.numCtx?.[id], ...opts });
      ctx.procs[id] = p;
      p.on('event', (e) => {
        if (e.kind === 'done') done = e;
        forward({ ...e, stage, about });
      });
      p.on('exit', (x) => resolve({ done, ms: x.ms, timedOut: x.timedOut }));
    });

  // 2. reviews: in parallel across reviewers, one at a time per reviewer
  const byReviewer = {};
  for (const p of pairs) (byReviewer[p.reviewer] ||= []).push(p);
  await Promise.all(
    Object.entries(byReviewer).map(async ([reviewer, list]) => {
      for (const p of list) {
        if (ctx.isStopped()) return;
        const branch = run.worktrees[p.author].branch;
        const cap = reviewer === 'local' ? 10000 : 40000;
        const full = ctx.git(run.root, ['diff', run.base, branch], { allowFail: true }) || '';
        const stat = ctx.git(run.root, ['diff', '--shortstat', run.base, branch], { allowFail: true }) || '';
        const prompt = reviewPrompt({ reviewer, author: p.author, tasks, diff: full.slice(0, cap), stat, truncated: full.length > cap, tests: p.testsBefore });
        const opts = { cwd: run.worktrees[p.author].path, readOnly: true, timeoutMs: 10 * 60000 };
        let r = await runOnce(reviewer, { ...opts, prompt }, 'review', p.author);
        let parsed = parseReview(r.done?.summary);
        let ms = r.ms;
        if (!parsed.parsed && !r.timedOut && !ctx.isStopped()) {
          harness('retry', `${label(reviewer)}'s review of ${label(p.author)} had no findings block; asking once more.`);
          r = await runOnce(reviewer, { ...opts, prompt: prompt + RETRY_NOTE }, 'review', p.author);
          parsed = parseReview(r.done?.summary);
          ms += r.ms;
        }
        p.reviewMs = ms;
        p.findings = parsed.findings;
        p.verdict = parsed.verdict;
        if (!parsed.parsed) p.error = r.timedOut ? 'the reviewer ran out of time' : 'the reviewer did not return findings';
        const sev = SEVERITIES.map((s) => [s, p.findings.filter((f) => f.severity === s).length]).filter(([, n]) => n);
        harness(
          p.error ? 'error' : 'reviewed',
          p.error
            ? `${label(reviewer)} could not review ${label(p.author)}'s branch: ${p.error}. It is merged without review.`
            : p.findings.length
              ? `${label(reviewer)} reviewed ${label(p.author)}'s branch in ${Math.round(ms / 1000)} s: ${p.findings.length} finding${p.findings.length === 1 ? '' : 's'} (${sev.map(([s, n]) => `${n} ${s}${n === 1 ? '' : 's'}`).join(', ')}).`
              : `${label(reviewer)} reviewed ${label(p.author)}'s branch in ${Math.round(ms / 1000)} s and found nothing to fix.`,
          { author: p.author, reviewer, verdict: p.verdict, findings: p.findings, ms, error: p.error || null, testsBefore: p.testsBefore ? { ok: p.testsBefore.ok } : null },
        );
      }
    }),
  );

  // 3. fixes: every author with bugs or risks to answer, in parallel
  const toFix = pairs.filter((p) => p.findings.some((f) => SEND_TO_AUTHOR.has(f.severity)));
  if (toFix.length && !ctx.isStopped()) {
    const cannot = toFix.filter((p) => !state[p.author].done?.ok);
    const fixing = toFix.filter((p) => state[p.author].done?.ok);
    harness(
      'fix',
      `Fixes: ${fixing.map((p) => `${label(p.author)} answers ${p.findings.filter((f) => SEND_TO_AUTHOR.has(f.severity)).length} finding(s) from ${label(p.reviewer)}`).join(', ') || 'nobody can fix right now'}. Each author fixes them or says why a finding is wrong.` +
        (cannot.length ? ` ${names(cannot.map((p) => p.author))} did not finish its own work, so its findings are left for you.` : ''),
    );
    await Promise.all(
      fixing.map(async (p) => {
        const sent = p.findings.filter((f) => SEND_TO_AUTHOR.has(f.severity));
        const prompt = fixPrompt({ author: p.author, reviewer: p.reviewer, task: tasks[p.author], findings: sent, memory: ctx.memory });
        const head0 = ctx.git(run.worktrees[p.author].path, ['rev-parse', 'HEAD']);
        const r = await runOnce(p.author, { cwd: run.worktrees[p.author].path, prompt, timeoutMs: 20 * 60000 }, 'fix', p.reviewer);
        p.fixMs = r.ms;
        const responses = parseResponses(r.done?.summary, sent.length);
        sent.forEach((f, i) => (f.response = responses[i]));
        let files = 0;
        try {
          state[p.author].result = ctx.collect(run, p.author, `${p.author}: fixes from ${p.reviewer}'s review in Rebgent run ${run.id}`);
          const changed = ctx.git(run.worktrees[p.author].path, ['diff', '--name-only', head0, 'HEAD'], { allowFail: true }) || '';
          files = changed.split('\n').filter(Boolean).length;
          p.fixCommitFiles = files;
        } catch (err) {
          p.fixError = err.message;
        }
        if (cmd && files) p.testsAfter = await ctx.runTests(run.worktrees[p.author].path, cmd);
        const c = { fixed: 0, dismissed: 0, unanswered: 0 };
        for (const x of responses) c[x.status]++;
        harness(
          'fixed',
          `${label(p.author)} answered ${label(p.reviewer)}'s review in ${Math.round(r.ms / 1000)} s: ${c.fixed} fixed, ${c.dismissed} dismissed${c.unanswered ? `, ${c.unanswered} unanswered` : ''}; ${files ? `committed changes to ${files} file(s)` : 'no files changed'}` +
            (p.testsAfter ? `; tests ${p.testsAfter.ok ? 'pass' : 'FAIL'} on the branch now` : '') +
            '.',
          { author: p.author, reviewer: p.reviewer, responses, ms: r.ms, files, testsAfter: p.testsAfter ? { ok: p.testsAfter.ok } : null },
        );
      }),
    );
  }

  const ms = Date.now() - t0;
  const t = totals(pairs, ms);
  harness('review-done', totalsLine(t), { totals: t });
  // keep the saved result small: no full test output per branch
  for (const p of pairs) for (const k of ['testsBefore', 'testsAfter']) if (p[k]) p[k] = { ok: p[k].ok, code: p[k].code, summary: (p[k].output.match(/^# (pass|fail) \d+/gm) || []).join(', ') };
  return { pairs, totals: t, ms };
}

module.exports = { crossReview, assignReviewers, reviewPrompt, fixPrompt, parseReview, parseResponses, totals, totalsLine, reviewMarkdown, MAX_FINDINGS };
