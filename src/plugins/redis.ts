import type { Part } from "../scanner/connection";
import { definePlugin } from "./define";

const options: Record<string, Part> = {
  url: "url", host: "host", port: "port", username: "user", password: "password", db: "database", "socket.host": "host", "socket.port": "port",
  "socket.path": "url", path: "url", rootNodes: "other", redis: "url", connection: "url", sentinels: "other", name: "other", sentinelPassword: "other",
};

export const redis = definePlugin({
  resource: { type: "redis", name: "cache" },
  detect: [
    { package: "ioredis", call: ["Redis", "Cluster", "default"], isNew: true, args: ["port", "host", "url"], options },
    { package: ["redis", "@redis/client"], call: ["createClient", "createCluster", "createClientPool"], options },
    { package: "global:Bun.RedisClient", call: "default", isNew: true, options, defaults: { REDIS_URL: "url" } },
    // Cache stores that are given an address and open their own connection.
    { package: "@keyv/redis", call: ["createKeyv", "KeyvRedis", "default"], options },
    { package: ["cache-manager-redis-store", "cache-manager-redis-yet", "cache-manager-ioredis-yet"], call: ["redisStore", "create", "default"], options },
  ],
  recipe: {
    image: "redis:7.4-alpine",
    port: 6379,
    data: "/data",
    command: ["redis-server", "--appendonly", "yes"],
    ready: ["redis-cli", "ping"],
    database: "0",
    url: "redis://{host}:{port}",
  },
});
