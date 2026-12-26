# tracks

![Setting up a small shop app with tracks](demo/out/guide.gif)

A CLI that reads a TypeScript app, works out what infrastructure it needs, and creates it.
It works locally for Express, Hono and NestJS apps that use Postgres, Redis or BullMQ, directly or through Prisma,
TypeORM or Drizzle. It also finds S3 and Google Cloud Storage buckets, but does not run one locally: `dev` takes their
settings from `.env`. It can preview a Google Cloud or Railway deploy. `deploy` works for Railway only. It has put one real
app and one test app live, both with Postgres. Redis and workers have not been tried there yet.

```sh
bun install
bun run tracks ../my-app           # scan, answer questions, save infra.json, run
bun run tracks dev ../my-app       # start the databases in Docker and run the app
bun run tracks scan ../my-app      # only update infra.json; add --json to print the scan and save nothing
```

To preview a deploy, add `"target": "railway"` to `infra.json`, or `"target": "gcp"` and
`"gcp": { "project": "your-project-id" }`, then:

```sh
bun run tracks plan ../my-app                                # contacts nothing and creates nothing
bun run tracks connect cache ../my-app --url REDIS_URL       # use a Redis you already have; takes a secret's name, not its value
```

To deploy to Railway, make an empty project there, add `"railway": { "project": "its-id" }` to `infra.json` and commit it:

```sh
bun run tracks deploy ../my-app --values .env.production     # previews, asks, then creates and starts it
```

- **It sends the last commit,** never uncommitted files, and refuses if `infra.json` has uncommitted changes.
- **The values file holds secrets** as `NAME=value`, or `NAME=@path` to send what is in a file. Keep it out of Git. Values Railway
  already has are left alone.
- **Without a terminal it changes nothing.** It prints a code, and `--approve CODE` then does that exact plan and no other.
- **It stops if Railway would delete or replace anything.**
- **Migrations run only if you add the command,** as `"migrate": "npm run db:migrate"` on a service. It runs before each new version.
- **`{ "publicUrl": true }` on a variable** fills in the service's own public address.

- **Scanning only reads source files.** It never runs the app or installs its packages. `dev` does both.
- **Data is kept.** Each database has a Docker volume that the tool never deletes. `docker volume ls` lists them, and their
  names start with `tracks-`.
- **`dev` always uses the local database** for anything marked `managed`, even if `.env` points somewhere else. Set the
  resource's `mode` to `external` in `infra.json` to use your own.
- **Optional variables are asked about once.** Those you leave out are saved as `{ "optional": true }`, and `plan` lists them. Change one
  to `{ "secret": true }` if the app needs it.
- **`dev` does not run migrations.** It points out the script when a database is new.
- **Without a terminal, it never asks.** If a question is open, it lists it, saves nothing and exits with 1.

## Checking a change

```sh
bun run verify
```

This runs everything below and needs Docker. The first run downloads the benchmark apps to `.corpus`.

| Check | What it proves |
| --- | --- |
| `bun run typecheck`, `bun run test` | Types, and each rule on small examples |
| `bun bench/terminal.ts` | The guided flow, with real key presses in a real terminal |
| `bun bench/local.ts` | A fresh clone with no `.env` runs with one command, and keeps its data after a restart |
| `bun bench/cloud.ts` | The generated Google Cloud config fits Google's real schema and previews in full. Skipped, and says so, without OpenTofu |
| `bun run bench` | The scanner on 58 real apps. Fails if any finding is worse than `bench/baseline.json`, or if scanning again would change a manifest |

### Scoring the scanner

| Command | Use it to |
| --- | --- |
| `bun run bench` | Score every app and list what changed from the baseline |
| `bun run bench --app kaneo` | See every finding for one app, its entry files and the scanner's warnings |
| `bun run bench --set tuning` | Score one set |
| `bun run bench --update-baseline` | Accept the current results, once you agree with each change listed |

Reading the output:

- **found**: reported as certain. **asked**: reported as a question for the user. **missed**: not reported.
- **invented**: reported as certain but not needed. This is the worst result, and it should always be 0.
- **wrong-qs**: a question about something the app does not need.
- **variables**: of the things found or asked about, how many have exactly the right environment variables.

## How the benchmark stays honest

Each app has a label in `bench/labels`: a list of what it needs, written from its code by the rules in
[bench/LABELLING.md](bench/LABELLING.md). The `test`, `fresh`, `final` and `nest` labels were written by separate agents that did
not see the scanner, and were locked by hash before it first ran on those apps.

A set is only unbiased the first time. After that its failures have been read and fixed, so its score flatters the
scanner. The first runs are kept in `bench/results`. To measure progress properly, label new apps and run them once.

If a locked label turns out to be wrong, fix it and record why in `bench/CORRECTIONS.md`. The benchmark prints a notice for any
label that no longer matches its lock.
