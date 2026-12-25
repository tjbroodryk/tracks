import { describe, expect, test } from "bun:test";
import { emptyManifest, parseManifest, type Manifest } from "../src/core/manifest";
import { serviceEnv } from "../src/local/env";
import { connect, makePlan } from "../src/plan";
import { save } from "../bench/rescan";
import { resources, scanCode, scanFiles } from "./helpers";

const S3 = `import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";\n`;
const LOGIN = `endpoint: process.env.E, region: process.env.R, credentials: { accessKeyId: process.env.K!, secretAccessKey: process.env.S! }`;
const GCS = `import { Storage } from "@google-cloud/storage";\n`;
const WEB = `import express from "express"; express().listen(process.env.PORT);\n`;

describe("must match", () => {
  const cases: [name: string, code: string, expected: string[]][] = [
    ["an S3 client, and the bucket its commands name", `${S3}const c = new S3Client({ ${LOGIN} }); c.send(new PutObjectCommand({ Bucket: process.env.B, Key: "a" }));`, ["s3 high B E K R S"]],
    ["a client kept in a class", `${S3}class Files { private c = new S3Client({ region: process.env.R }); private b = process.env.B; put() { return this.c.send(new PutObjectCommand({ Bucket: this.b, Key: "a" })); } } new Files().put();`, ["s3 high B R"]],
    ["the older AWS package", `import AWS from "aws-sdk"; new AWS.S3({ accessKeyId: process.env.K, secretAccessKey: process.env.S });`, ["s3 high K S"]],
    ["MinIO", `import * as Minio from "minio"; new Minio.Client({ endPoint: process.env.H!, accessKey: process.env.K, secretKey: process.env.S });`, ["s3 high H K S"]],
    ["Bun", `import { S3Client } from "bun"; new S3Client({ bucket: process.env.B, accessKeyId: process.env.K });`, ["s3 high B K"]],
    ["Google", `${GCS}new Storage().bucket(process.env.B!).file("a");`, ["gcs high B"]],
    ["Google, with the client kept apart", `${GCS}const s = new Storage({ keyFilename: process.env.F }); const b = s.bucket(process.env.B!); b.file("a");`, ["gcs high B F"]],
    ["a fixed bucket name", `${S3}new S3Client({ region: "eu-west-1" }).send(new PutObjectCommand({ Bucket: "photos", Key: "a" }));`, ["s3 high"]],
    ["calls to Google with no library, as a question", `const HOST = "storage.googleapis.com"; const { GCS_BUCKET: b, GCS_KEY: k } = process.env; fetch(\`https://\${HOST}/upload/\${b}\`, { headers: { a: k! } });`, ["gcs medium GCS_BUCKET GCS_KEY"]],
    ["calls to S3 with no library, as a question", "fetch(`https://${process.env.S3_BUCKET}.s3.eu-west-1.amazonaws.com/a`, { method: 'PUT' });", ["s3 medium S3_BUCKET"]],
    ["a second bucket, as a question", `${S3}const c = new S3Client({ ${LOGIN} }); for (const Bucket of [process.env.A]) c.send(new PutObjectCommand({ Bucket: process.env.PHOTOS, Key: "a" })); c.send(new PutObjectCommand({ Bucket: process.env.VIDEOS, Key: "a" }));`, ["s3 high E K PHOTOS R S", "s3 medium VIDEOS"]],
    ["storage chosen by a setting, as a question", `${S3}const c = process.env.STORAGE_DRIVER === "s3" ? new S3Client({ region: process.env.R }) : null;`, ["s3 medium R"]],
    ["two kinds of storage, as questions", `${S3}${GCS}new S3Client({ region: process.env.R }); new Storage().bucket(process.env.B!);`, ["gcs medium B", "s3 medium R"]],
  ];
  for (const [name, code, expected] of cases) test(name, () => expect(resources(scanCode(code))).toEqual(expected));
});

describe("must not match", () => {
  const cases: [name: string, code: string][] = [
    ["an import that is never used", `${S3}console.log("hi");`],
    ["a class of the same name from elsewhere", `import { S3Client, Storage } from "./mine"; new S3Client({ region: process.env.R }); new Storage().bucket(process.env.B);`],
    ["another AWS service", `import { SQSClient } from "@aws-sdk/client-sqs"; new SQSClient({ region: process.env.R });`],
    ["a link to a public file", `const logo = "https://assets.s3.us-west-2.amazonaws.com/logo.png"; console.log(logo, process.env.THEME);`],
    ["a variable that only looks like a bucket", `console.log(process.env.S3_BUCKET);`],
    ["a rate limit bucket beside another Google address", `fetch("https://maps.googleapis.com/x"); console.log(process.env.RATE_BUCKET);`],
    ["a storage address in a comment", `// https://storage.googleapis.com\nconsole.log(process.env.S3_BUCKET);`],
    ["a bucket method on something else", `import { Limiter } from "limiter"; new Limiter().bucket(process.env.B);`],
  ];
  for (const [name, code] of cases) test(name, () => expect(resources(scanFiles({ "src/index.ts": code, "src/mine.ts": "export class S3Client { constructor(o: object) {} } export class Storage { bucket(n: any) {} }" }))).toEqual([]));
});

const FULL = scanCode(`${WEB}${S3}new S3Client({ ${LOGIN} }).send(new PutObjectCommand({ Bucket: process.env.B, Key: "a" }));`);
const made = (scan = FULL, target = "railway"): Manifest => ({ ...save(emptyManifest(), scan, "yes").manifest, name: "shop", target, gcp: { project: "my-project" } });
const plan = (manifest: Manifest) => makePlan("/work/app", manifest, "production").plan;

test("a bucket is saved with what each variable holds, and the manifest is valid", () => {
  const manifest = made();
  expect(manifest.services.web!.env).toEqual({ PORT: { port: true }, B: { from: "files.bucket" }, E: { from: "files.endpoint" }, K: { from: "files.accessKey" }, R: { from: "files.region" }, S: { from: "files.secretKey" } });
  expect(parseManifest(JSON.stringify(manifest))).toHaveProperty("manifest");
});

test("Google's key is a secret the user supplies, never filled in", () => {
  const scan = scanCode(`${WEB}const { GCS_BUCKET: b, GCS_KEY: k } = process.env; fetch("https://storage.googleapis.com/" + b + k);`);
  expect(made(scan).services.web!.env).toMatchObject({ GCS_BUCKET: { from: "files.bucket" }, GCS_KEY: { secret: true } });
  expect(plan(made(scan)).problems.join()).toContain("Railway's buckets only work with code written for S3");
});

test("code with a fixed bucket name cannot use a Railway bucket, which gets a name of its own", () => {
  const scan = scanCode(`${WEB}${S3}new S3Client({ region: "eu" }).send(new PutObjectCommand({ Bucket: "photos", Key: "a" }));`);
  expect(plan(made(scan)).problems.join()).toContain("no variable was found that gives the code its endpoint, bucket, accessKey, secretKey");
});

test("a bucket you supply is linked by the names of its secrets", () => {
  const manifest = connect(made(FULL, "gcp"), "files", "production", { bucket: "B", endpoint: "E", region: "R", accessKey: "K", secretKey: "S" });
  expect(plan(manifest).problems).toEqual([]);
  expect(plan(manifest).secrets.sort()).toEqual(["B", "E", "K", "R", "S"]);
});

test("locally, a bucket's values come from .env and nothing is started", async () => {
  const manifest = made();
  const { env, missing } = await serviceEnv(manifest.services.web!, manifest, {}, { B: "dev", K: "k" }, async () => 4000);
  expect(env).toEqual({ B: "dev", K: "k", PORT: "4000" });
  expect(missing.sort()).toEqual(["E", "R", "S"]);
});
