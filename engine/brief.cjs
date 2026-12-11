'use strict';
// The text each agent receives. Every agent sees the whole team and everyone's task,
// so it knows what NOT to touch. (Live messages between agents come with the team board.)

const { AGENTS } = require('./agents.cjs');

function label(id) {
  return AGENTS[id]?.label || id;
}

/**
 * @param me     agent id
 * @param tasks  { agentId: taskText }
 * @param mode   'split' (everyone has their own task) | 'same' (everyone solves the same task)
 * @param memory team memory text from the vault (vault.memoryFor)
 */
function brief(me, tasks, mode = 'split', memory = '') {
  const ids = Object.keys(tasks);
  const others = ids.filter((id) => id !== me);
  const lines = [];

  lines.push(
    `You are ${label(me)}, one of ${ids.length} AI coding agents (${ids.map(label).join(', ')}) working on this project at the same time.`,
    `Each agent works in its own copy of the repository (a git worktree on its own branch). Rebgent merges the branches after everyone finishes.`,
    '',
  );

  if (mode === 'same') {
    lines.push(
      `Every agent has been given the SAME task and is solving it independently. Your solution will be compared with the others', so make your own decisions and explain the important ones.`,
      '',
      'Task:',
      tasks[me],
    );
  } else {
    if (others.length) {
      lines.push('What your teammates are doing right now (do not do their part, and do not edit files that clearly belong to it):');
      for (const id of others) lines.push(`- ${label(id)}: ${tasks[id]}`);
      lines.push('');
    }
    lines.push('Your task:', tasks[me]);
  }

  if (memory) {
    lines.push(
      '',
      'Team memory (shared notes from earlier sessions, kept in the team vault; follow the standing notes):',
      memory,
    );
  }

  lines.push(
    '',
    'Rules:',
    '- Work only inside the current directory.',
    '- Do not run git commit, git push, git checkout or change branches. Rebgent commits your work for you.',
    '- Do not start long-running servers. Run quick checks (tests, type checks) if the project has them.',
    '- Finish with a short summary: the files you changed, anything left undone, and anything you need from a teammate.',
    '- End that summary with a line "Notes for the team memory:" followed by 1-3 short bullets of lasting lessons about this project (conventions, gotchas, decisions), or "none". They are saved for every future agent.',
  );
  return lines.join('\n');
}

module.exports = { brief, label };
