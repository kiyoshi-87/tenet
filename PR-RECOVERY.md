# Offline PR-stage replay

## Plain-English summary

If a PR investigation stops halfway through reading PR data (`collect`), analyzing scenarios (`analyze`), or investigating test results (`investigate`), Tenet pauses instead of blindly restarting it. After you confirm the old process has stopped and checked any side effects, this command lets you safely allow one retry (up to two retries per stage). It does **not** allow automatic retries for stages that prepare caches, run coding workers, or execute Maven containers, because those can leave extra files or containers behind.

## Technical details

This operation requires the receipt-enabled PR workflow (stage markers with an attempt ID and per-attempt records). Legacy workflows and ambiguous artifacts cannot be recovered this way. Preserve a backup of the entire investigation directory. Stop **all** workflow processes and their children, and prevent any other worker or operator from using the directory until recovery and resume finish. This operation is not a lock and is unsafe with concurrent workers.

Review the checkpoint, stage marker, logs and external systems. Independently confirm the interrupted adapter has stopped and that all its external effects are understood and safe to repeat. The bundled `collect` performs GitHub reads; `analyze` and `investigate` make potentially billable model calls. A timed-out or killed model request may still be processed or charged, and usage logs may be incomplete. Each replay starts a fresh per-invocation model budget; the fixed limit of two replays bounds stage invocations, not actual remote calls or charges. Do not use this procedure with custom adapters that can write externally or spawn work whose termination cannot be established. If safety is uncertain, stop and reconcile manually.

Only an interrupted `collect`, `analyze`, or `investigate` with no artifact or receipt and an uncompleted checkpoint is eligible. `prepare`, `generate`, and `execute` can leave caches, worker processes, workspaces, or containers: container reconciliation alone does not establish they are safe to replay, so they remain blocked. Likewise a partially written artifact or receipt requires manual investigation, not deletion. Completed artifacts remain untouched and are validated on resume by the receipt-enabled workflow.

After review, build and authorize **one** replay:

```sh
npm run build
node dist/scripts/recover-pr-stage.js /absolute/investigation/path analyze --stopped-and-reconciled
npm run investigate:pr -- --resume
```

Use the appropriate stage name and the same environment and input configuration as the original investigation. Resume may still fail, including when the checkpoint cannot resume that stage. Recovery preserves the original marker bytes in a numbered `replay-<stage>-<n>.json` reservation before removing the marker. At most two reservations per stage are allowed, including authorizations interrupted before the marker was cleared. Do not delete or edit reservations to reset the limit; preserve them as evidence. A failed or interrupted authorization may consume a slot. The workflow must not run until authorization has completed. If the marker is absent after an interrupted authorization, inspect the reservation and resume normally only after confirming the original process is stopped. A missing checkpoint, legacy marker, identity mismatch, unexpected artifact, or exhausted limit fails closed. This procedure does not recover publication, repair corrupt data, reconcile containers automatically, or prove exactly-once effects.
