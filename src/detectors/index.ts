import { plugins } from "../plugins";
import { detectorFor } from "../plugins/define";
import { drizzle } from "./drizzle";
import { bull, bullmq } from "./queues";
import { nest, nestModules } from "./nest";
import { prisma, typeorm } from "./orm";
import type { Detector } from "./types";
import { express, hono } from "./web";

/** Libraries that only need an address read are plugins. These few need code, because they do more than connect. */
const builtIn: Detector[] = [drizzle, typeorm, prisma, bullmq, bull, express, hono, nest, nestModules];

export const detectors: Detector[] = [...plugins.flatMap((plugin) => plugin.detect.map((rule) => detectorFor(plugin.resource.type, rule))), ...builtIn];
