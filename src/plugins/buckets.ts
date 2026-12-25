import type { Part } from "../scanner/connection";
import { definePlugin } from "./define";

const keys: Record<string, Part> = { endpoint: "endpoint", region: "region", accessKeyId: "accessKey", secretAccessKey: "secretKey" };
const nested: Record<string, Part> = { "credentials.accessKeyId": "accessKey", "credentials.secretAccessKey": "secretKey" };

/** Amazon S3 and everything that speaks its protocol: R2, MinIO, Spaces, Railway's buckets. */
export const s3 = definePlugin({
  resource: { type: "s3", name: "files", kind: "bucket" },
  detect: [
    { package: "@aws-sdk/client-s3", call: ["S3Client", "S3"], isNew: true, options: { ...keys, ...nested } },
    // The client does not know its bucket. Each command names it.
    {
      package: "@aws-sdk/client-s3",
      call: ["PutObjectCommand", "GetObjectCommand", "HeadObjectCommand", "DeleteObjectCommand", "DeleteObjectsCommand", "CopyObjectCommand", "ListObjectsCommand", "ListObjectsV2Command", "CreateMultipartUploadCommand", "HeadBucketCommand"],
      isNew: true, options: { Bucket: "bucket" }, detail: true,
    },
    { package: "@aws-sdk/lib-storage", call: "Upload", isNew: true, options: { "params.Bucket": "bucket" }, detail: true },
    { package: "aws-sdk", call: "S3", isNew: true, options: { ...keys, ...nested, "params.Bucket": "bucket" } },
    { package: "minio", call: "Client", isNew: true, options: { endPoint: "host", port: "port", region: "region", accessKey: "accessKey", secretKey: "secretKey" } },
    { package: "global:Bun.S3Client", call: "default", isNew: true, options: { ...keys, bucket: "bucket" } },
  ],
});

/** Google Cloud Storage. Its own API, so code written for it cannot use an S3 bucket. */
export const gcs = definePlugin({
  resource: { type: "gcs", name: "files", kind: "bucket" },
  detect: [
    { package: "@google-cloud/storage", call: ["Storage", "default"], isNew: true, options: { projectId: "other", keyFilename: "file", apiEndpoint: "other", "credentials.client_email": "other", "credentials.private_key": "other" } },
    { package: "@google-cloud/storage", on: "Storage", call: "bucket", args: ["bucket"], options: {}, detail: true },
  ],
});
