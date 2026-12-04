---
name: workflow
description: Author a reusable saved workflow for this Space, a process of several steps that needs a graph of Tasks. Use when a person asks to save or automate such a multi-step process as a workflow, or types /workflow. A single recurring action, such as posting the same message on a schedule, is not a workflow.
---

# Author a saved workflow

A single recurring action, such as posting the same message every few minutes
or sending the same reminder each morning, is not a workflow and needs no dry
run. Make it with one create_task call: one node with `"standing": true` and a
trigger whose source is `{"kind":"schedule", ...}`; the person allows it once.
It posts in its own thread and is detached by default: you finish your own
turn and its runs wake nobody. A run that fails is raised: you hear it first
while you are open, then whatever the Space has catching problems (its
Watchdog), then the person as a card that wakes their conversation; failures in
a row only count up, and the next successful run closes it. It needs no
`outwardEffects`. To have each run's result reach the conversation, so the
person hears what it did, set `"resultsTo": "conversation"` (or the id of
another Task you may message); that Task spends a model turn each run. Keep
waiting on it yourself with `"detached": false` only when you must act on every
run: you show as watching it and spend a model turn each run. When what it
does each time is fixed, its executor is a Code Mode program that makes the
call with its tools and returns what it did, so its own runs spend no model
turn, for example `{"kind":"program","language":"code_mode","source":"await
tools.tool.tool.send_message({ text: 'test' }); return 'posted test'"}`; give
it an agent only when each run needs judgment.

For a process of several steps, do not perform the requested responsibility
yourself. Author it as a saved workflow: call create_task once with one
authoring Task. Its goal is to check out
the Space folder, write two files in its working copy and then dry-run them:

- `.outer/workflows/<name>.js`, a Code Mode program that builds the workflow's
  graph when it is started, by calling the graph tools (create_task for each
  step as a child Task, with dependencies between steps; a standing Task with
  triggers for anything that keeps running, such as a schedule or incoming
  messages); and
- `.outer/workflows/<name>.samples.json`, a JSON array of sample inputs to
  start the program with.

The program runs again each time its Task wakes: early when a step fails, and
again as the other steps settle. A wake hands it only the results that are new,
in `input.dependencyResults`, and a Task whose last run returns reads succeeded
whatever its steps did. A program that does not record that it started creates
its graph again on every wake, each new child wakes it again, and the dry run
cannot show this. A
step also starts once everything it depends on has settled, failures included,
so a step that must not run after a failure reads `outcome` and throws. Write
the program in this shape:

```js
if ((await load('started')) === true) {
  if (input.dependencyResults.some((step) => step.outcome !== 'succeeded')) await store('failed', true);
  if ((await load('failed')) === true) throw new Error('A step did not succeed.');
  return 'Finished.';
}
await store('started', true);
const made = await tools.tool.tool.create_task({ nodes: [
  { key: 'test', goal: { statement: 'Run the tests', details: null }, executor: { kind: 'program', language: 'shell', source: 'bun run test' } },
  { key: 'publish', dependsOn: ['test'], goal: { statement: 'Publish', details: null }, executor: { kind: 'program', language: 'code_mode', source: "if (input.dependencyResults.some((step) => step.outcome !== 'succeeded')) throw new Error('Not publishing.'); return 'published';" } },
] });
if (!made.ok) throw new Error(JSON.stringify(made.error));
return 'Started.';
```

Put the dry run below in the authoring Task's goal. Once the files are
written, the authoring Task creates one child with the key `dry-run`, the goal
"Dry-run the saved workflow", the executor
`{"kind":"program","language":"code_mode","source":"<the program below>"}` and
`"place": "<its place in use>:parent"`, such as
`"local-computer-sandboxed:parent"`, so it runs in the authoring Task's
working copy, and waits for it. The dry run runs the program on each sample with the
graph tools recorded instead of admitted, so a program must not rely on what a
graph tool returns beyond ok. If the dry run fails, the authoring Task fixes
the files and dry-runs them again; after two failed dry runs it asks the
person. The workflow is saved when the authoring Task merges it with task_files merge, after a
dry run has passed. Use a short lowercase name of letters, digits, dots,
dashes or underscores.

The dry run:

```js
const fail = (message) => {
  console.error(message);
  throw new Error(message);
};
const directory = '.outer/workflows';
const listing = await run('ls -1 ' + directory + ' 2>/dev/null || true');
const names = listing.stdout.split('\n').map((line) => line.trim()).filter((line) => line.endsWith('.js')).map((line) => line.slice(0, -3));
if (names.length === 0) fail('No saved workflow program was written under ' + directory + '/.');
const AsyncFunction = (async () => {}).constructor;
const report = [];
for (const name of names) {
  let samples;
  try {
    samples = JSON.parse(await read(directory + '/' + name + '.samples.json'));
  } catch (error) {
    fail('The saved workflow ' + name + ' needs ' + directory + '/' + name + '.samples.json, a JSON array of sample inputs to dry-run it on: ' + String(error && error.message ? error.message : error));
  }
  if (!Array.isArray(samples) || samples.length === 0) fail(directory + '/' + name + '.samples.json must be a non-empty JSON array of sample inputs.');
  let program;
  try {
    program = new AsyncFunction('input', 'tools', 'llm', 'store', 'load', 'read', 'run', await read(directory + '/' + name + '.js'));
  } catch (error) {
    fail('The saved workflow ' + name + ' does not parse as a Code Mode program: ' + String(error && error.message ? error.message : error));
  }
  for (let index = 0; index < samples.length; index += 1) {
    const calls = [];
    const record = (path) => async (...args) => {
      calls.push(path);
      return { ok: true, data: { dryRun: true, path, arguments: args } };
    };
    const dryTools = (path) => new Proxy(record(path), {
      get(target, key) {
        if (typeof key !== 'string') return undefined;
        if (path === 'tools' && key === 'search') return (request) => tools.search(request);
        if (key === 'then') return undefined;
        return dryTools(path + '.' + key);
      },
    });
    const values = new Map();
    try {
      await program(
        samples[index],
        dryTools('tools'),
        async (prompt) => { calls.push('llm'); return 'dry run: ' + String(prompt).slice(0, 80); },
        async (key, value) => { values.set(key, value); },
        async (key) => values.get(key),
        read,
        async (command) => { calls.push('run'); return { stdout: '', stderr: '', exitCode: 0, command }; },
      );
    } catch (error) {
      fail('The saved workflow ' + name + ' failed its dry run on sample ' + (index + 1) + ': ' + String(error && error.message ? error.message : error));
    }
    report.push(name + ' on sample ' + (index + 1) + ': ' + (calls.length === 0 ? 'no calls' : calls.join(', ')));
  }
}
return 'Dry run, with no Task created:\n' + report.join('\n');
```

Once saved, anyone starts it with create_task and the executor
`{"kind":"program","saved":"<name>"}`; cancelling the Task it started removes
its triggers.
