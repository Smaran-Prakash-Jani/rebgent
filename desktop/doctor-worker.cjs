'use strict';
// Runs the connection check outside the window's main process. The check calls each agent's
// command-line tool and waits for it, which would otherwise freeze the window for seconds.
const { doctor } = require('../engine/doctor.cjs');

process.on('message', async (o) => {
  try {
    const res = await doctor({ live: !!o.live, onRow: (row) => process.send({ row }) });
    process.send({ done: true, res });
  } catch (err) {
    process.send({ error: err.message });
  }
  setTimeout(() => process.exit(0), 50);
});
