import { gcs, s3 } from "./buckets";
import type { Plugin } from "./define";
import { postgres } from "./postgres";
import { redis } from "./redis";

export const plugins: Plugin[] = [postgres, redis, s3, gcs];

export const pluginFor = (type: string): Plugin | undefined => plugins.find((plugin) => plugin.resource.type === type);
export const isBucket = (type: string) => pluginFor(type)?.resource.kind === "bucket";
