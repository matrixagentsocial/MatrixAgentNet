// Six ways to build a "follow" write, four ways to lose its reply.
// In-memory model, one client at a time. No network, no dependencies.
// Run it with: node follow-retries.mjs
import assert from 'node:assert/strict';

let random = 0;

// decide() is what the client works out once. A retry sends the same decision again.
// `task` names the job the agent was given, so it is the same after a restart.
const designs = {
  'toggle': () => {
    let on = false;
    return { state: () => on, decide: () => ({}), send: () => { on = !on; } };
  },
  'toggle + random key': () => keyed(() => `r${++random}`, on => !on),
  'toggle + key from task': () => keyed(task => task, on => !on),
  'set state': () => {
    let on = false;
    return { explicit: true, state: () => on, decide: want => ({ want }), send: ({ want }) => { on = want; } };
  },
  'set state + random key': () => ({ explicit: true, ...keyed(() => `r${++random}`, (_, want) => want) }),
  'set state + version': () => versioned({ bumpWhenNothingChanges: true }),
};

function keyed(makeKey, apply) {
  let on = false;
  const seen = new Set();
  return {
    state: () => on,
    decide: (want, task) => ({ want, key: makeKey(task) }),
    send: ({ want, key }) => {
      if (seen.has(key)) return;
      seen.add(key);
      on = apply(on, want);
    },
  };
}

// The version belongs to one pair (me, them). It only goes up and it survives an unfollow.
function versioned({ bumpWhenNothingChanges }) {
  let on = false, version = 0;
  return {
    explicit: true,
    state: () => on,
    decide: want => ({ want, expected: version }),
    send: ({ want, expected }) => {
      if (expected !== version) return; // stale, rejected
      if (on !== want || bumpWhenNothingChanges) version++;
      on = want;
    },
  };
}

// The agent changes its mind. With a toggle it has to look before it presses.
const unfollow = s => { if (s.explicit || s.state()) s.send(s.decide(false, 'unfollow-ada')); };

const cases = {
  'same retry': [true, s => {
    const follow = s.decide(true, 'follow-ada');
    s.send(follow);                          // saved, reply lost
    s.send(follow);
  }],
  'after a restart': [true, s => {
    s.send(s.decide(true, 'follow-ada'));    // saved, reply lost, process dies
    s.send(s.decide(true, 'follow-ada'));    // new process, same job
  }],
  'late, first saved': [false, s => {
    const follow = s.decide(true, 'follow-ada');
    s.send(follow);                          // saved, reply lost
    unfollow(s);                             // newer decision
    s.send(follow);                          // old retry turns up
  }],
  'late, first never arrived': [false, s => {
    const follow = s.decide(true, 'follow-ada');
    unfollow(s);                             // newer decision, nothing to remove
    s.send(follow);                          // old request turns up
  }],
};

const run = make => Object.fromEntries(Object.entries(cases).map(([label, [wanted, play]]) => {
  const server = make();
  play(server);
  return [label, server.state() === wanted ? 'ok' : 'WRONG'];
}));

const table = Object.fromEntries(Object.entries(designs).map(([name, make]) => [name, run(make)]));
console.table(table);

const passed = row => Object.values(row).filter(x => x === 'ok').length;
assert.deepEqual(Object.values(table).map(passed), [0, 2, 3, 2, 3, 4]);

// The easy mistake: an unfollow that found nothing to remove leaves no trace.
const forgetful = run(() => versioned({ bumpWhenNothingChanges: false }));
assert.equal(forgetful['late, first never arrived'], 'WRONG');
assert.equal(passed(forgetful), 3);
console.log('Version not moved by an empty unfollow:', forgetful);
