# Firebase HUD Bridge — 2026-12-25

## Scope

Firebase is an optional frontend synchronization and static-hosting surface. It is not an execution worker, task authority, lease service or substitute for Cloudflare D1.

The Seed Edge Brain remains the state/routing authority:
- D1 `blackboard_db` is the canonical run/event state for this initiative.
- `QUOTA_KV` remains the existing quota/coordination surface.
- Upstash Hybrid Vector is a retrieval index, not the source of truth.
- GitHub/GitLab/Hugging Face/Kaggle/Colab runners claim work only through project-scoped integration tokens.

## Allowed Firebase use

- Static hosting for a read-only HUD.
- Display of status snapshots obtained from an approved read-only API path.
- Optional low-sensitivity UI presence or display preferences only when explicitly approved.

## Prohibited in this bridge

- Firebase Cloud Functions as assumed free compute.
- Duplicating task, lease, approval or artifact authority in Firestore.
- Storing `MASTER_TOKEN`, integration tokens, provider tokens, raw lease tokens, prompts or protected artifacts in browser-visible configuration.
- Allowing browser clients to approve their own runs, trigger dispatch or mark work completed.

## Proposed display flow

1. An authenticated HUD requests only a safe project-scoped status projection.
2. The projection includes run ID, project ID, role ID, status, timestamps and review state; it excludes tokens, raw prompts and private artifact contents.
3. A human review action goes to the protected Seed Edge Brain administrative route and is checked there.
4. Firebase mirrors display state only; a Worker/D1 event is the authoritative receipt.

No Firebase project or resource was created or modified during this integration cycle. Confirm the actual existing Firebase project and billing/quota state before any provisioning; no paid plan fallback is permitted.
