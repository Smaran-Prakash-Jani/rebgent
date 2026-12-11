'use strict';
// Council mode: for questions that need thinking, not code. Every member gives an opinion,
// in paced rounds, and nobody talks over anybody:
//
//   1. Opening round (blind)  everyone answers on their own; nobody sees another answer yet,
//                             so nobody anchors on whoever was fastest.
//   2. Discussion rounds      everyone reads ALL answers so far and replies: where they agree,
//                             where they disagree and why, and their updated position.
//   3. Summary                one member (chosen at random, or by you) writes the joint answer,
//                             including every disagreement that is left.
//   4. Sign-off               every member says whether the summary represents them fairly.
//   5. Revision (if needed)   when anyone disagrees, the writer revises the summary using their
//                             objections and everyone signs off again (up to 2 times).
//
// Pacing rules: a round starts only when every member has finished the previous one (a slow
// member is waited for, up to a time limit); everyone has the same word limit, and anything
// past it is cut before the others see it; the order answers are shown in rotates each round.

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { AGENTS } = require('./agents.cjs');
const { runAgent } = require('./runner.cjs');
const { dataDir, runStamp } = require('./workspace.cjs');
const { label } = require('./brief.cjs');
const vault = require('./vault.cjs');

const names = (ids) => ids.map(label).join(', ');
// Small local models answer and discuss like everyone else, but are not picked at random to write
// the summary: compressing 8+ answers fairly is beyond a 4B model (tested: nobody accepted it).
const SMALL = new Set(['local']);
const rotate = (arr, k) => arr.map((_, i) => arr[(i + k) % arr.length]);

function capWords(text, limit) {
  const words = (text || '').trim().split(/\s+/);
  if (words.length <= limit) return (text || '').trim();
  return words.slice(0, limit).join(' ') + ' [… cut at the word limit]';
}

function header(me, members, round, total, kind) {
  return [
    `You are ${label(me)}, one of ${members.length} AI models in a council (${names(members)}) that the user asked for a considered opinion.`,
    `This is round ${round} of ${total}: ${kind}.`,
  ].join('\n');
}

const RULES = (words, hasRepo) =>
  [
    'Rules:',
    `- At most ${words} words. Anything longer is cut before the others read it.`,
    '- Be honest and specific. Disagree when you disagree; agree only when you do.',
    hasRepo
      ? '- You may read files in the current directory for context. Do not change anything.'
      : '- Everything you need is in this message. Do not run commands, open files or create files; just answer in text.',
  ].join('\n');

function transcriptText(rounds, viewer) {
  return rounds
    .map((r, i) => {
      const blocks = r.order.map((id) => `### ${label(id)}${id === viewer ? ' (you)' : ''}\n${r.answers[id] ? capWords(r.answers[id], r.words) : '(no answer this round)'}`);
      return `## Round ${i + 1} — ${r.kind}\n\n${blocks.join('\n\n')}`;
    })
    .join('\n\n');
}

const memoryBlock = (o) => (o.memoryText ? ['Team memory (shared notes from earlier sessions, the same for every member; follow the standing notes):', o.memoryText, ''] : []);

function openingPrompt(me, o, total) {
  return [
    header(me, o.members, 1, total, 'opening answers, given blind (you cannot see the other answers yet, and they cannot see yours)'),
    '',
    ...memoryBlock(o),
    'Question from the user:',
    o.question,
    '',
    'Give your own answer. End with your confidence (low / medium / high) and the main way you could be wrong.',
    '',
    RULES(o.words, !!o.repo),
  ].join('\n');
}

function discussionPrompt(me, o, rounds, n, total) {
  return [
    header(me, o.members, n, total, 'discussion'),
    '',
    ...memoryBlock(o),
    'Question from the user:',
    o.question,
    '',
    'Everything said so far (the order rotates each round):',
    '',
    transcriptText(rounds, me),
    '',
    'Read every answer before replying. Then write:',
    '1. Agree: what you agree with, naming who said it.',
    '2. Disagree: what you disagree with, naming who, and why.',
    '3. Position: your updated answer, and say plainly whether you changed your mind.',
    '',
    RULES(o.words, !!o.repo),
  ].join('\n');
}

function summaryPrompt(me, o, rounds) {
  return [
    `You are ${label(me)}. You were picked to write the summary for a council of ${o.members.length} AI models (${names(o.members)}).`,
    'Be fair: give every member\'s view its due weight and do not favour your own. Every member will check your summary.',
    '',
    'Question from the user:',
    o.question,
    '',
    transcriptText(rounds, me),
    '',
    'Write the council\'s joint answer in this format:',
    '## Answer',
    '(the recommendation; say if it is unanimous or a majority, e.g. "3 of 4")',
    '## Agreed by everyone',
    '## Still disagreed',
    '(each open disagreement: who holds which view and why; write "None" if there are none)',
    '## Confidence',
    '',
    `At most ${o.words * 2} words.`,
    o.repo ? 'Do not change any files.' : 'Do not create or change any files.',
  ].join('\n');
}

function signoffPrompt(me, o, summary, writer) {
  return [
    `You are ${label(me)}, member of a council of ${o.members.length} AI models (${names(o.members)}).`,
    `${label(writer)}${writer === me ? ' (you)' : ''} wrote this summary of the council's discussion:`,
    '',
    summary,
    '',
    'Does it represent your view fairly and completely?',
    'Reply with AGREE or DISAGREE as the very first word, then at most 80 words on what is wrong or missing, if anything.',
    o.repo ? 'Do not change any files.' : 'Do not create or change any files.',
  ].join('\n');
}

function revisePrompt(me, o, summary, objections) {
  return [
    `You are ${label(me)}. You wrote the summary below for a council of ${o.members.length} AI models (${names(o.members)}), and some members say it does not represent them fairly.`,
    '',
    'Your summary:',
    summary,
    '',
    'Their objections:',
    ...objections.map(([m, s]) => `- ${label(m)} (${s.verdict}): ${s.note || '(no reason given)'}`),
    '',
    'Write a revised summary that fixes every fair objection, keeps what nobody objected to, and still names every open disagreement. Same format: ## Answer, ## Agreed by everyone, ## Still disagreed, ## Confidence.',
    `At most ${o.words * 2} words. Output only the revised summary.`,
    o.repo ? 'Do not change any files.' : 'Do not create or change any files.',
  ].join('\n');
}

function parseSignoff(text) {
  const t = (text || '').trim().replace(/^[*_#>\s`"]+/, '');
  const m = t.match(/^(AGREE|DISAGREE)\b[*_`"\s:.,—–-]*/i);
  if (!m) return { verdict: 'UNCLEAR', note: capWords(t, 120) };
  return { verdict: m[1].toUpperCase(), note: capWords(t.slice(m[0].length), 120) };
}

/**
 * @param o { question, members: [ids], rounds = 2 (discussion rounds), words = 250,
 *            repo?, moderator?, revisions = 2, models, numCtx, timeoutMs = 8 min per answer }
 */
function startCouncil(o) {
  o = { rounds: 2, words: 250, revisions: 2, timeoutMs: 8 * 60000, models: {}, numCtx: {}, ...o };
  for (const k of ['rounds', 'words', 'revisions']) if (o[k] == null || Number.isNaN(o[k])) delete o[k];
  o = { rounds: 2, words: 250, revisions: 2, ...o };
  const ev = new EventEmitter();
  const harness = (step, text, data) => ev.emit('event', { agent: 'rebgent', kind: 'harness', step, text, data, ts: Date.now() });
  const live = new Set();
  let stopped = false;

  const id = runStamp();
  const dir = path.join(dataDir(), 'councils', id);
  fs.mkdirSync(path.join(dir, 'room'), { recursive: true });
  const cwd = o.repo ? path.resolve(o.repo) : path.join(dir, 'room');
  const log = fs.createWriteStream(path.join(dir, 'events.jsonl'), { flags: 'a' });
  ev.on('event', (e) => log.write(JSON.stringify(e) + '\n'));

  /** Ask every member at once; resolve when ALL have answered (or hit the time limit). */
  const RETRY_NOTE =
    '\n\nNote from Rebgent: your last attempt ended without a written answer (it stopped after a tool call). ' +
    'Answer now, directly in plain text. Do not run commands or open files.';

  // Run one member once; resolves with its answer (or null) and how the process ended.
  function askOnce(m, prompt, stage) {
    return new Promise((resolve) => {
      let answer = null;
      const p = runAgent(AGENTS[m], {
        cwd,
        prompt,
        readOnly: true,
        noTools: !o.repo, // nothing to look at without a repo
        model: o.models[m],
        numCtx: o.numCtx[m],
        runDir: dir,
        timeoutMs: o.timeoutMs,
      });
      live.add(p);
      p.on('event', (e) => {
        if (e.kind === 'done') answer = e.ok ? e.summary : null;
        ev.emit('event', { ...e, stage });
      });
      p.on('exit', (x) => {
        live.delete(p);
        resolve({ answer, x });
      });
    });
  }

  function askAll(members, promptFor, stage) {
    const waiting = new Set(members);
    const answers = {};
    return Promise.all(
      members.map(async (m) => {
        const prompt = promptFor(m);
        let { answer, x } = await askOnce(m, prompt, stage);
        let ms = x.ms;
        // A member that finished normally but wrote nothing (e.g. it ended on a tool call) gets one more try.
        if (!answer && !x.timedOut && !stopped) {
          harness('retry', `${label(m)} finished without writing an answer; asking it once more to answer in plain text.`);
          ({ answer, x } = await askOnce(m, prompt + RETRY_NOTE, stage));
          ms += x.ms;
        }
        answers[m] = answer;
        waiting.delete(m);
        harness(
          'answered',
          `${label(m)} ${answer ? 'answered' : x.timedOut ? 'ran out of time' : 'could not answer'} (${Math.round(ms / 1000)} s).` +
            (waiting.size ? ` Waiting for: ${names([...waiting])}.` : ' Everyone is done with this step.'),
        );
      }),
    ).then(() => answers);
  }

  setImmediate(async () => {
    const total = 1 + o.rounds;
    if (o.useVault !== false) {
      try {
        o.memoryText = vault.memoryFor({ repoName: o.repo ? path.basename(path.resolve(o.repo)) : null, budget: 4000 });
        if (o.memoryText) harness('memory', `Every member gets the same team memory from the vault (${o.memoryText.length} characters: standing notes${o.repo ? ", the project's note" : ''} and recent decisions).`);
      } catch (err) {
        harness('note', `Could not read the team vault: ${err.message}`);
      }
    }
    harness(
      'council',
      `Council of ${o.members.length}: ${names(o.members)}. Plan: 1 blind opening round + ${o.rounds} discussion round(s), then a summary and a sign-off. ` +
        `Everyone gets the same ${o.words}-word limit, and each round starts only when every member has finished the last one.`,
    );
    const rounds = [];
    for (let n = 1; n <= total; n++) {
      const order = rotate(o.members, n - 1);
      const kind = n === 1 ? 'opening answers (blind)' : 'discussion';
      harness(
        'round',
        n === 1
          ? `Round 1 of ${total} — blind opening: all ${o.members.length} answer at the same time, and nobody sees anyone else's answer.`
          : `Round ${n} of ${total} — discussion: everyone now reads all ${rounds.length * o.members.length} earlier answers (shown in the order ${names(order)}) and replies.`,
      );
      const answers = await askAll(o.members, (m) => (n === 1 ? openingPrompt(m, o, total) : discussionPrompt(m, o, rounds, n, total)), `round-${n}`);
      rounds.push({ kind, order, answers, words: o.words });
      if (Object.values(answers).filter(Boolean).length === 0) {
        harness('error', 'Nobody could answer this round; stopping the council.');
        return finish(rounds, null, null, {});
      }
    }

    const answered = o.members.filter((m) => rounds.at(-1).answers[m]);
    const strong = answered.filter((m) => !SMALL.has(m));
    const pool = strong.length ? strong : answered;
    const writer = o.moderator && answered.includes(o.moderator) ? o.moderator : pool[Math.floor(Math.random() * pool.length)];
    const why = o.moderator === writer ? 'your choice' : strong.length < answered.length ? 'picked at random from the larger models' : 'picked at random';
    harness('summary', `${label(writer)} writes the summary (${why}). Every member checks it next.`);
    const sAnswers = await askAll([writer], (m) => summaryPrompt(m, o, rounds), 'summary');
    const summary = sAnswers[writer];
    if (!summary) {
      harness('error', `${label(writer)} could not write the summary.`);
      return finish(rounds, null, writer, {});
    }

    let current = summary;
    let signoffs = {};
    let revision = 0;
    const history = [];
    let best = null; // the version most members agreed with; a revision can never make things worse
    for (;;) {
      harness(
        'signoff',
        revision === 0
          ? `Sign-off: all ${o.members.length} members read the summary at the same time and say AGREE or DISAGREE.`
          : `Sign-off on revision ${revision}: all ${o.members.length} members read the revised summary at the same time.`,
      );
      const raw = await askAll(o.members, (m) => signoffPrompt(m, o, current, writer), revision ? `signoff-${revision + 1}` : 'signoff');
      signoffs = Object.fromEntries(o.members.map((m) => [m, raw[m] ? parseSignoff(raw[m]) : { verdict: 'NO ANSWER', note: '' }]));
      const agree = o.members.filter((m) => signoffs[m].verdict === 'AGREE');
      // Only a clear DISAGREE with a reason asks for a revision; an unclear reply is not an objection.
      const objections = o.members.filter((m) => signoffs[m].verdict === 'DISAGREE');
      history.push({ revision, agree: agree.length });
      harness('signed', `${agree.length} of ${o.members.length} agree the summary represents them.` + (agree.length < o.members.length ? ` Not agreeing: ${names(o.members.filter((m) => !agree.includes(m)))}.` : ''));
      if (!best || agree.length > best.agree) best = { summary: current, signoffs, agree: agree.length, revision };
      if (!objections.length || revision >= o.revisions) break;
      revision++;
      harness('revise', `${label(writer)} revises the summary using the objections from ${names(objections)} (revision ${revision} of up to ${o.revisions}).`);
      const rv = await askAll([writer], (m) => revisePrompt(m, o, current, objections.map((x) => [x, signoffs[x]])), `revision-${revision}`);
      const words = (t) => (t || '').trim().split(/\s+/).filter(Boolean).length;
      if (!rv[writer] || words(rv[writer]) < Math.max(40, words(current) * 0.3)) {
        harness('error', `${label(writer)}'s revision was empty or far shorter than the summary; keeping the previous version.`);
        break;
      }
      current = rv[writer];
    }
    if (best && best.revision !== history.at(-1).revision) {
      harness('best', `Keeping the version from ${best.revision ? `revision ${best.revision}` : 'before any revision'}: it had the most agreement (${best.agree} of ${o.members.length}).`);
    }
    const final = best || { summary: current, signoffs };
    finish(rounds, final.summary, writer, final.signoffs, history);
  });

  function finish(rounds, summary, writer, signoffs, history = []) {
    const md = [
      `# Council — ${new Date().toLocaleString()}`,
      '',
      `**Question:** ${o.question}`,
      `**Members:** ${names(o.members)}`,
      '',
      transcriptText(rounds, null),
      '',
      summary ? `## Summary (written by ${label(writer)}${history.length > 1 ? `, revised ${history.length - 1} time(s)` : ''})\n\n${summary}` : '## Summary\n\n(none)',
      '',
      '## Sign-off',
      ...Object.entries(signoffs).map(([m, s]) => `- **${label(m)}**: ${s.verdict}${s.note ? ' — ' + s.note : ''}`),
      '',
    ].join('\n');
    const file = path.join(dir, 'council.md');
    fs.writeFileSync(file, md);
    let memoryNote = null;
    if (o.useVault !== false && summary) {
      try {
        const labels = Object.fromEntries(o.members.map((m) => [m, label(m)]));
        const note = (memoryNote = vault.recordCouncil({ question: o.question, members: o.members, summary, writer, signoffs, transcript: transcriptText(rounds, null), repoPath: o.repo ? path.resolve(o.repo) : null, labels }));
        harness('memory-saved', `Saved the council's answer and the whole discussion to the team memory: ${note}`);
      } catch (err) {
        harness('note', `Could not write to the team vault: ${err.message}`);
      }
    }
    const result = { rounds, summary, writer, signoffs, history, file, dir, memoryNote, question: o.question, members: o.members, finished: Date.now() };
    try {
      fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 2));
    } catch {}
    log.end();
    ev.emit('finished', result);
  }

  ev.stop = () => {
    stopped = true;
    for (const p of live) p.stop();
  };
  return ev;
}

module.exports = { startCouncil, parseSignoff, capWords, rotate, transcriptText };
