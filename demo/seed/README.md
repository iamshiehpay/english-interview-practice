# Public demo seed

`workspace.json` contains synthetic job and practice data for the public Cloud Run demo. It contains no creator or visitor information.

Regenerate it through the same application routes used by the browser:

```sh
npm run demo:seed
```

Every new visitor receives a private temporary copy. The runtime never writes back to this directory.

## The seeded due redo

The seed holds one due redo: the shortest, weak answer sits alone on its own role-fit question and was completed exactly 8 days before the newest answer in the file, which is stamped when the file is written. A redo is listed from 7 to 30 days after its answer was completed.

Each visitor's copy is re-dated at session start: every stored time moves by one constant so the newest answer was completed "now", which keeps the due redo listed on any day.
