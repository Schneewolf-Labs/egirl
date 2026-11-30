---------------------------- MODULE TaskLease ----------------------------
(***************************************************************************)
(* Cross-process task claiming and leases in TaskStore (src/tasks/store.ts *)
(* and src/tasks/runner.ts).                                               *)
(*                                                                         *)
(* Two processes (e.g. `egirl serve` and `egirl api`) share one tasks.db   *)
(* with an instance-wide concurrency cap (`max_concurrent_tasks = 1`).     *)
(* Each process ticks independently, reads due tasks, claims a task with a *)
(* lease (`lease_until`), executes it, and releases the lease when done.   *)
(*                                                                         *)
(* Fixed = FALSE models the pre-fix code:                                  *)
(*   - Checking due-ness and per-process concurrency before writing,       *)
(*     allowing two processes to both claim tasks in the same tick.        *)
(*   - Releasing `lease_until = NULL` unconditionally without matching     *)
(*     the lease token this process took, which can clear a newer owner's  *)
(*     lease after a slow/stalled process's own lease expired.             *)
(*                                                                         *)
(* Fixed = TRUE models the actual SQLite implementation:                   *)
(*   - `claimDue`: single atomic UPDATE checking `next_run_at = seen` AND  *)
(*     `(SELECT COUNT(1) FROM tasks WHERE lease_until > now) < max`.       *)
(*   - `releaseLease`: conditional `WHERE lease_until = myLease`.          *)
(*                                                                         *)
(* Properties:                                                             *)
(*   OneOwnerPerTask          -- never two processes simultaneously        *)
(*                               executing the same task while their       *)
(*                               leases are valid.                         *)
(*   InstanceConcurrencyLimit -- at most MaxConcurrent valid-lease runs    *)
(*                               across ALL processes combined.            *)
(*   NoStolenLeaseRelease     -- while a process holds a valid lease on    *)
(*                               a task, `leaseUntil[t]` stays set to its  *)
(*                               lease (never cleared by another process). *)
(*                                                                         *)
(* Run: java -cp tla2tools.jar tlc2.TLC -config TaskLease_<fixed|buggy>.cfg TaskLease *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Fixed, MaxTime, MaxConcurrent

Procs == {"p1", "p2"}
Tasks == {"t1", "t2"}
LeaseDuration == 2

VARIABLES
  now,          \* Logical clock: 0..MaxTime
  nextRunAt,    \* [Tasks -> Nat]: stored next_run_at (due when <= now)
  leaseUntil,   \* [Tasks -> Nat]: stored lease_until (0 = NULL / no lease)
  procState,    \* [Procs -> {"idle", "read", "running"}]
  procTask,     \* [Procs -> Tasks \cup {"none"}]
  procSeenDue,  \* [Procs -> Nat]: next_run_at observed in tick's SELECT
  procLease     \* [Procs -> Nat]: lease_until value this process claimed

vars == <<now, nextRunAt, leaseUntil, procState, procTask, procSeenDue, procLease>>

Init ==
  /\ now = 1
  /\ nextRunAt = [t \in Tasks |-> 1]
  /\ leaseUntil = [t \in Tasks |-> 0]
  /\ procState = [p \in Procs |-> "idle"]
  /\ procTask = [p \in Procs |-> "none"]
  /\ procSeenDue = [p \in Procs |-> 0]
  /\ procLease = [p \in Procs |-> 0]

ActiveLeaseCount ==
  Cardinality({t \in Tasks : leaseUntil[t] > now})

\* A process ticks and observes a due task from getDueTasks(now).
ObserveDue(p, t) ==
  /\ procState[p] = "idle"
  /\ nextRunAt[t] <= now
  /\ procState' = [procState EXCEPT ![p] = "read"]
  /\ procTask' = [procTask EXCEPT ![p] = t]
  /\ procSeenDue' = [procSeenDue EXCEPT ![p] = nextRunAt[t]]
  /\ UNCHANGED <<now, nextRunAt, leaseUntil, procLease>>

\* Process attempts to claim the task it just observed.
ClaimTask(p) ==
  /\ procState[p] = "read"
  /\ LET t == procTask[p]
         newLease == now + LeaseDuration
     IN IF Fixed THEN
          \* Atomic SQLite UPDATE: matches seen next_run_at AND instance-wide lease count.
          IF /\ nextRunAt[t] = procSeenDue[p]
             /\ ActiveLeaseCount < MaxConcurrent
          THEN
            /\ nextRunAt' = [nextRunAt EXCEPT ![t] = newLease]
            /\ leaseUntil' = [leaseUntil EXCEPT ![t] = newLease]
            /\ procState' = [procState EXCEPT ![p] = "running"]
            /\ procLease' = [procLease EXCEPT ![p] = newLease]
            /\ UNCHANGED <<now, procTask, procSeenDue>>
          ELSE
            \* Lost the race or concurrency cap reached: return to idle.
            /\ procState' = [procState EXCEPT ![p] = "idle"]
            /\ procTask' = [procTask EXCEPT ![p] = "none"]
            /\ UNCHANGED <<now, nextRunAt, leaseUntil, procSeenDue, procLease>>
        ELSE
          \* Buggy: non-atomic claim that only checks local process state (already idle).
          /\ nextRunAt' = [nextRunAt EXCEPT ![t] = newLease]
          /\ leaseUntil' = [leaseUntil EXCEPT ![t] = newLease]
          /\ procState' = [procState EXCEPT ![p] = "running"]
          /\ procLease' = [procLease EXCEPT ![p] = newLease]
          /\ UNCHANGED <<now, procTask, procSeenDue>>

\* Running process finishes (or stops) and releases its lease.
ReleaseTask(p) ==
  /\ procState[p] = "running"
  /\ LET t == procTask[p]
     IN
       /\ IF Fixed THEN
            \* Conditional release: only clear if the row still holds our lease.
            IF leaseUntil[t] = procLease[p]
            THEN leaseUntil' = [leaseUntil EXCEPT ![t] = 0]
            ELSE leaseUntil' = leaseUntil
          ELSE
            \* Buggy: unconditional release can wipe a newer owner's lease.
            leaseUntil' = [leaseUntil EXCEPT ![t] = 0]
       /\ procState' = [procState EXCEPT ![p] = "idle"]
       /\ procTask' = [procTask EXCEPT ![p] = "none"]
       /\ procLease' = [procLease EXCEPT ![p] = 0]
       /\ UNCHANGED <<now, nextRunAt, procSeenDue>>

\* Time advances, allowing leases to expire and tasks to become due again.
TickClock ==
  /\ now < MaxTime
  /\ now' = now + 1
  /\ UNCHANGED <<nextRunAt, leaseUntil, procState, procTask, procSeenDue, procLease>>

Stutter ==
  /\ now = MaxTime
  /\ UNCHANGED vars

Next ==
  \/ \E p \in Procs, t \in Tasks : ObserveDue(p, t)
  \/ \E p \in Procs : ClaimTask(p)
  \/ \E p \in Procs : ReleaseTask(p)
  \/ TickClock
  \/ Stutter

Spec == Init /\ [][Next]_vars

\* --- Invariants ---------------------------------------------------------

\* Processes currently running with an unexpired lease.
ValidRunners ==
  {p \in Procs : procState[p] = "running" /\ procLease[p] > now}

\* No two processes simultaneously hold a valid lease on the same task.
OneOwnerPerTask ==
  \A p1, p2 \in ValidRunners :
    procTask[p1] = procTask[p2] => p1 = p2

\* Total valid-lease runners across all processes never exceeds MaxConcurrent.
InstanceConcurrencyLimit ==
  Cardinality(ValidRunners) <= MaxConcurrent

\* While a process holds a valid lease, the store still records its lease
\* (another process's late release never wiped it).
NoStolenLeaseRelease ==
  \A p \in ValidRunners :
    leaseUntil[procTask[p]] = procLease[p]

=============================================================================
