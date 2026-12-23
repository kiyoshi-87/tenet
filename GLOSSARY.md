# Tenet

Tenet independently investigates pull request revisions to find regressions, verify behavior differences across pinned commits, and report evidence-backed results.

## Language

**Investigation Record**:
The retained set of durable facts for a single pull request investigation, including its identity, pinned configuration fingerprint, attempt history, stage outcomes, and recovery history.
_Avoid_: investigation directory, workflow state, run folder

**Stage Receipt**:
The immutable completion proof binding a finished stage's output to its **Investigation Record**, attempt, stage name, and content digest.
_Avoid_: artifact checksum, completion marker

**Replay Reservation**:
A permanent, numbered authorization allowing an operator to re-run one interrupted stage of an **Investigation Record** after confirming prior work has stopped and external effects are reconciled.
_Avoid_: retry slot, stage reset
