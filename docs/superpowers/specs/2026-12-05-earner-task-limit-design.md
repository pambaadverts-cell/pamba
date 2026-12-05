# Earner Task Limit Design

## Intent

Ensure the earner daily task limit is consistent everywhere and resets at 12:00 AM Africa/Lagos time. The default remains 5 tasks, while paid upgrades use the saved 10, 15, or 20 task limit.

## Approach

The limit and day-boundary logic are centralized in `src/lib/task-limit-upgrades.ts` and reused by the available-task page, task details page, and submission API. Separate page-level checks were rejected because they had already allowed the UI and server to disagree.

## Rules

- The effective limit is read from `dailyTaskLimit`, with `taskLimit` retained as a backward-compatible fallback.
- Limits are capped at 20 and default to 5.
- A task day starts at 12:00 AM in `Africa/Lagos`.
- The server enforces the limit again inside the reservation transaction.
- Existing upgrade payments and account data are preserved.
