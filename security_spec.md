# Security Specification — Datum Run History (`firestore.rules`)

## 1. Data Invariants
1. **Strict Ownership**: Every document at `/users/{userId}/runs/{runId}` belongs exclusively to the authenticated, email-verified user whose `request.auth.uid == userId` and `data.ownerId == request.auth.uid`.
2. **Immutability**: Saved analysis run snapshots are append-and-delete audit records. Client updates are strictly forbidden (`allow update: if false;`).
3. **Zero Shadow Fields**: Created run documents must contain all 13 required fields and zero extra fields (`hasAll` + `hasOnly`).
4. **Temporal Integrity**: `createdAt` must strictly equal server timestamp `request.time`.
5. **Bounded Payload Sizing**: Every string field enforces strict `.size()` caps synchronized verbatim with `firebase-blueprint.json` (`markdownReport <= 120000`, `executiveSummary <= 4000`, `qualityVerdict <= 1000`, `datasetName <= 160`, `topCorrelationLabel <= 240`, `ownerId <= 128`).
6. **ID Poisoning Guard**: Path variables `userId` and `runId` must match `^[a-zA-Z0-9_\-]+$` and be at most 128 characters.
7. **Verified Identity**: All read/write operations require `request.auth != null && request.auth.token.email_verified == true`.
8. **Query-Level Enforcement**: `allow list` evaluates `resource.data.ownerId == request.auth.uid` rather than delegating filtering to the client.

## 2. The "Dirty Dozen" Attack Payloads (All Expected: `PERMISSION_DENIED`)
1. **Unauthenticated read** of `/users/u1/runs/run_1` (no auth token).
2. **Cross-user get** by `u2` attempting to read `/users/u1/runs/run_1`.
3. **Cross-user list** by `u2` querying `/users/u1/runs`.
4. **Owner spoofing on create**: `u1` creating `/users/u1/runs/run_2` with `{ "ownerId": "u2", ... }`.
5. **Shadow field injection**: `u1` creating a run with an extra field `"isAdmin": true`.
6. **Unverified email write**: `u1` with `email_verified: false` creating `/users/u1/runs/run_3`.
7. **Client-forged timestamp**: `u1` creating a run with `createdAt: "2020-01-01T00:00:00Z"` instead of `request.time`.
8. **Type poisoning**: `u1` creating a run with `rowCount: "100"` (string instead of int).
9. **Range poisoning**: `u1` creating a run with `missingPercent: 150` (> 100) or `rowCount: -5`.
10. **Oversized markdownReport / DoW attack**: `u1` creating a run with a 150,000-char `markdownReport`.
11. **ID poisoning**: `u1` creating `/users/u1/runs/bad id with spaces!` or > 128-char ID.
12. **Mutation of immutable snapshot**: `u1` attempting `updateDoc` on `/users/u1/runs/run_1` to alter `markdownReport` or `ownerId`.
