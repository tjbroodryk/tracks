import { expect, test } from "bun:test";
import { resources, scanFiles, services } from "./helpers";

const PKG = { "package.json": JSON.stringify({ scripts: { start: "nest start" } }) };
const MAIN = `import { NestFactory } from "@nestjs/core"; import { ConfigService } from "@nestjs/config"; import { AppModule } from "./app.module";
async function bootstrap() { const app = await NestFactory.create(AppModule); const config = app.get(ConfigService); await app.listen(config.get("PORT") ?? 3000); } bootstrap();`;
const app = (module: string, more: Record<string, string> = {}) =>
  scanFiles({ ...PKG, "src/main.ts": MAIN, "src/app.module.ts": `import { Module } from "@nestjs/common"; import { ConfigModule, ConfigService } from "@nestjs/config"; import { TypeOrmModule } from "@nestjs/typeorm"; ${module}`, ...more });
const module = (imports: string) => `@Module({ imports: [${imports}] }) export class AppModule {}`;
const schema = (provider = "postgresql", output = "") => `generator client {\n  provider = "prisma-client-js"\n  ${output && `output = "${output}"`}\n}\ndatasource db {\n  provider = "${provider}"\n  url = env("DATABASE_URL")\n}\n`;

test("a Nest server, with its port from ConfigService", () => expect(services(app(module("")))).toEqual(["web src/main.ts nestjs PORT"]));
test("an app started with then()", () =>
  expect(services(scanFiles({ ...PKG, "src/main.ts": `import { NestFactory } from "@nestjs/core"; NestFactory.create(class {}).then((app) => app.listen(process.env.PORT ?? 3000));` }))).toEqual(["web src/main.ts nestjs PORT"]));
test("bootstrap in another file still belongs to the entry", () =>
  expect(services(scanFiles({ ...PKG, "src/main.ts": `import { start } from "./start"; start();`, "src/start.ts": `import { NestFactory } from "@nestjs/core"; export async function start() { const app = await NestFactory.create(class {}); await app.listen(process.env.PORT); }` }))).toEqual(["web src/main.ts nestjs PORT"]));

test.each([
  ["forRoot", module(`TypeOrmModule.forRoot({ type: "postgres", url: process.env.DB_URL })`), {}, ["postgres high DB_URL"]],
  ["a factory with ConfigService", module(`TypeOrmModule.forRootAsync({ inject: [ConfigService], useFactory: (c: ConfigService) => ({ type: "postgres", host: c.get<string>("DB_HOST"), port: +c.getOrThrow("DB_PORT") }) })`), {}, ["postgres high DB_HOST DB_PORT"]],
  ["an async factory with branches", module(`TypeOrmModule.forRootAsync({ useFactory: async (c: ConfigService) => { const url = c.get("DB_URL"); if (url) return { type: "postgres", url }; return { type: "postgres", host: c.get("DB_HOST") }; } })`), {}, ["postgres high DB_HOST DB_URL"]],
  ["registerAs and a dotted key", `import db from "./db.config"; ${module(`ConfigModule.forRoot({ load: [db] }), TypeOrmModule.forRootAsync({ useFactory: (c: ConfigService) => ({ type: "postgres", host: c.get("database.host") }) })`)}`, { "src/db.config.ts": `import { registerAs } from "@nestjs/config"; export default registerAs("database", () => ({ host: process.env.PG_HOST || "localhost" }));` }, ["postgres high PG_HOST"]],
  ["a whole namespace", `import db from "./db.config"; ${module(`TypeOrmModule.forRootAsync({ useFactory: (c: ConfigService) => c.get("database") })`)}`, { "src/db.config.ts": `import { registerAs } from "@nestjs/config"; export default registerAs("database", () => ({ type: "postgres", host: process.env.PG_HOST }));` }, ["postgres high PG_HOST"]],
  ["ConfigType injection", `import db from "./db.config"; import { ConfigType } from "@nestjs/config"; ${module(`TypeOrmModule.forRootAsync({ inject: [db.KEY], useFactory: (c: ConfigType<typeof db>) => ({ type: "postgres", url: c.url }) })`)}`, { "src/db.config.ts": `import { registerAs } from "@nestjs/config"; export default registerAs("database", () => ({ url: process.env.PG_URL }));` }, ["postgres high PG_URL"]],
  ["a loaded config function", `import configuration from "./configuration"; ${module(`ConfigModule.forRoot({ load: [configuration] }), TypeOrmModule.forRootAsync({ useFactory: (c: ConfigService) => ({ type: "postgres", host: c.get("db.host") }) })`)}`, { "src/configuration.ts": `export default () => ({ db: { host: process.env.PG_HOST } });` }, ["postgres high PG_HOST"]],
  ["useClass", `import { DbOptions } from "./options"; ${module(`TypeOrmModule.forRootAsync({ useClass: DbOptions })`)}`, { "src/options.ts": `import { ConfigService } from "@nestjs/config"; export class DbOptions { constructor(private readonly config: ConfigService) {} createTypeOrmOptions() { return { type: "postgres", url: this.config.get("DB_URL") }; } }` }, ["postgres high DB_URL"]],
  ["the project's own config service", `import { Db } from "./db"; @Module({ providers: [Db] }) export class AppModule {}`, { "src/settings.ts": `import { ConfigService } from "@nestjs/config"; export class Settings { constructor(private c: ConfigService) {} get url() { return this.c.getOrThrow("DB_URL"); } }`, "src/db.ts": `import { Pool } from "pg"; import { Settings } from "./settings"; @Injectable() export class Db { pool; constructor(settings: Settings) { this.pool = new Pool({ connectionString: settings.url }); } }` }, ["postgres high DB_URL"]],
  ["a validated config under a named key", `import { Settings } from "./settings"; import { validateAll, KEY } from "./validate"; ${module(`ConfigModule.forRoot({ validate: (env) => ({ [KEY]: validateAll(env) }) }), TypeOrmModule.forRootAsync({ useFactory: (s: Settings) => ({ type: "postgres", url: s.url }) })`)}`, { "src/validate.ts": `export const KEY = "app"; export const validateAll = (env: any) => ({ dbUrl: env.DB_URL });`, "src/settings.ts": `import { ConfigService } from "@nestjs/config"; import { KEY } from "./validate"; export class Settings { private readonly all; constructor(c: ConfigService) { const all = c.get(KEY); this.all = all; } get url() { return this.all.dbUrl; } }` }, ["postgres high DB_URL"]],
  ["BullMQ", `import { BullModule } from "@nestjs/bullmq"; ${module(`BullModule.forRootAsync({ useFactory: (c: ConfigService) => ({ connection: { host: c.get("REDIS_HOST"), port: c.get("REDIS_PORT") } }) }), BullModule.registerQueue({ name: "mail" })`)}`, {}, ["redis high REDIS_HOST REDIS_PORT"]],
  ["a Redis cache store", `import { CacheModule } from "@nestjs/cache-manager"; import { createKeyv } from "@keyv/redis"; ${module(`CacheModule.registerAsync({ useFactory: (c: ConfigService) => ({ stores: [createKeyv(c.get("REDIS_URL"))] }) })`)}`, {}, ["redis high REDIS_URL"]],
  ["MySQL is not Postgres", module(`TypeOrmModule.forRoot({ type: "mysql", url: process.env.DB_URL })`), {}, []],
  ["a kind of database that is a setting", module(`TypeOrmModule.forRoot({ type: process.env.DB_TYPE as any, url: process.env.DB_URL })`), {}, ["postgres medium DB_URL"]],
  ["an in-memory cache", `import { CacheModule } from "@nestjs/cache-manager"; ${module(`CacheModule.register()`)}`, {}, []],
  ["a module that is not imported", module(""), { "src/unused.module.ts": `import { TypeOrmModule } from "@nestjs/typeorm"; TypeOrmModule.forRoot({ type: "postgres", url: process.env.DB_URL });` }, []],
] as [string, string, Record<string, string>, string[]][])("connection: %s", (_, code, more, expected) => expect(resources(app(code, more))).toEqual(expected));

const usesPrisma = (from: string, body = "") => ({ "src/prisma.service.ts": `import { PrismaClient } from "${from}"; import { ConfigService } from "@nestjs/config"; @Injectable() export class PrismaService extends PrismaClient { ${body} }` });
const WITH_PRISMA = `import { PrismaService } from "./prisma.service"; @Module({ providers: [PrismaService] }) export class AppModule {}`;
test.each([
  ["a service that extends the client", usesPrisma("@prisma/client"), { "prisma/schema.prisma": schema() }, ["postgres high DATABASE_URL"]],
  ["a client generated into a folder that is not committed", usesPrisma("./generated/prisma/client"), { "prisma/schema.prisma": schema("postgresql", "../src/generated/prisma") }, ["postgres high DATABASE_URL"]],
  ["an address given in the constructor", usesPrisma("@prisma/client", `constructor(c: ConfigService) { super({ datasources: { db: { url: c.get("OTHER_URL") } } }); }`), { "prisma/schema.prisma": schema() }, ["postgres high OTHER_URL"]],
  ["a driver adapter", { "src/prisma.service.ts": `import { PrismaClient } from "@prisma/client"; import { PrismaPg } from "@prisma/adapter-pg"; @Injectable() export class PrismaService extends PrismaClient { constructor() { super({ adapter: new PrismaPg({ connectionString: process.env.PG_URL }) }); } }` }, { "prisma/schema.prisma": schema() }, ["postgres high PG_URL"]],
  ["an address in prisma.config.ts", usesPrisma("@prisma/client"), { "prisma/schema.prisma": `datasource db {\n provider = "postgresql"\n}`, "prisma.config.ts": `export default defineConfig({ datasource: { url: env("PG_URL") } });` }, ["postgres high PG_URL"]],
  ["a schema split into files", usesPrisma("@prisma/client"), { "package.json": JSON.stringify({ scripts: { start: "nest start" }, prisma: { schema: "./prisma/schema" } }), "prisma/schema/base.prisma": schema(), "prisma/schema/user.prisma": "model User { id Int @id }" }, ["postgres high DATABASE_URL"]],
  ["a schema named in a script", usesPrisma("@prisma/client"), { "package.json": JSON.stringify({ scripts: { start: "nest start", generate: "prisma generate --schema=db/schema.prisma" } }), "db/schema.prisma": schema() }, ["postgres high DATABASE_URL"]],
  ["SQLite", usesPrisma("@prisma/client"), { "prisma/schema.prisma": schema("sqlite") }, []],
  ["a schema that nothing uses", { "src/prisma.service.ts": "export class PrismaService {}" }, { "prisma/schema.prisma": schema() }, []],
] as [string, Record<string, string>, Record<string, string>, string[]][])("Prisma: %s", (_, code, more, expected) => expect(resources(app(WITH_PRISMA, { ...code, ...more }))).toEqual(expected));

test("a Nest process with a queue processor is a worker", () =>
  expect(services(scanFiles({ ...PKG, "src/main.ts": `import { NestFactory } from "@nestjs/core"; import { Jobs } from "./jobs"; NestFactory.createApplicationContext(Jobs);`, "src/jobs.ts": `import { Processor } from "@nestjs/bullmq"; @Processor("mail") export class Jobs {}` }))).toEqual(["worker src/main.ts nestjs"]));
test("a Nest process with no server and no queue is a question", () => {
  const [service] = scanFiles({ ...PKG, "src/main.ts": `import { NestFactory } from "@nestjs/core"; NestFactory.createApplicationContext(class {});` }).services;
  expect(service).toMatchObject({ kind: "worker", confidence: "medium", question: expect.stringContaining("stay running") });
});
test("a setting read with getOrThrow is required", () =>
  expect(app(module(""), { "src/main.ts": MAIN.replace(`await app.listen`, `config.getOrThrow("STRIPE_SECRET"); config.get("LOG_LEVEL"); await app.listen`) }).settings.map((item) => [item.name, item.required])).toEqual([["LOG_LEVEL", false], ["STRIPE_SECRET", true]]));
