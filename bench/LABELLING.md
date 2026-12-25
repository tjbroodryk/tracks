# How to label an app

A label says what an app needs in order to run in production, worked out by a person reading the code.
Labels are written **without running or reading the scanner**, so they can prove it wrong.

## What to list

**Services**: long-running processes that the repo's authors deploy.

- `web`: starts an HTTP server using Express or Hono. Identified by its entry file, the first file the start
  command runs (the TypeScript source, not the built output).
- `worker`: a separately started process with no HTTP server of its own that must stay up, such as a queue consumer.
  Workers that run inside a web process belong to that web service: do not list them separately.
- Do not list tests, one-off scripts, migrations, seeds, examples, CLIs, published libraries or dev tooling.

**Resources**: backing stores that non-test runtime code connects to.

- `postgres` and `redis` only. Put anything else (Mongo, S3, MySQL, SQLite) in `other`.
- One entry per distinct store. Two clients using the same variable are one resource. A different variable for
  a separate purpose, such as a read replica or a rate-limit Redis, is a separate resource, unless it only
  overrides or falls back to the first one.
- `envs`: every environment variable that code uses to build that connection's address: a URL, or host, port,
  user, password and database name. Leave out tuning variables such as pool size or TLS flags.
- `optional: true` if the app starts and works without it.
- `phase: 2` if the only thing that connects is an ORM or driver other than `pg`, `postgres` (postgres.js),
  `ioredis`, `redis`, `bullmq` or `bull`. For example, Prisma. Drizzle on top of `pg` or `postgres` is `phase: 0`.

**notNeeded**: traps. Things a careless reader or tool might report but should not: an unused dependency, a client
only used in tests, a server in an example, a commented-out connection.

## Format

```json
{
  "services": [
    { "kind": "web", "entry": "src/server.ts", "framework": "express", "portEnvs": ["PORT"], "phase": 0,
      "evidence": ["src/server.ts:12"], "note": "" }
  ],
  "resources": [
    { "type": "postgres", "envs": ["DATABASE_URL"], "client": "pg", "optional": false, "phase": 0,
      "evidence": ["src/db.ts:5"], "note": "" }
  ],
  "other": [{ "type": "mongodb", "evidence": ["src/mongo.ts:3"] }],
  "notNeeded": [{ "what": "redis", "why": "only used in tests", "evidence": ["test/a.ts:3"] }],
  "doubts": ["anything where two careful people could disagree, and how you settled it"]
}
```

## NestJS, Prisma and TypeORM

- A NestJS app is `framework: "nestjs"`, whether it runs on Express or Fastify underneath. Its entry is the file that calls
  `NestFactory.create`. A process that uses `createApplicationContext` or `createMicroservice` and stays up is a `worker`.
- `envs` are the names of the environment variables themselves, even when code reads them through `ConfigService`, a config
  file or a validation schema. `config.get("database.host")` counts as the variable that `database.host` is filled from.
- Use `client: "prisma"` or `client: "typeorm"`. Prisma's variables are in `schema.prisma` or `prisma.config.ts`. Count `url` and
  `directUrl`, but not `shadowDatabaseUrl`.
- A config file used only by the migration command does not make a second database, and variables that only it reads do
  not count.
- Redis used through a cache, throttler or queue module counts, with the module's package as `client`.

Services on another framework (Fastify, Next.js, NestJS) are listed with that framework and `phase: 2`.
Paths are relative to the app's root. Line numbers must point at the line that proves the claim.
