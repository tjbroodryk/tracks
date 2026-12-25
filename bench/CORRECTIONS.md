# Corrections to labels

For each one, give the app, what changed, and the line of code that proves it.

## Locked sets

None so far.

## The tuning set

- **webhooklab:** removed Postgres through Prisma. `apps/server/src/lib/prisma.ts:7` makes a client, but no file in the server
  imports it, so the server never connects.
