import type { Part } from "../scanner/connection";
import { definePlugin } from "./define";

const options: Record<string, Part> = {
  connectionString: "url", connection: "url", url: "url", host: "host", hostname: "host", port: "port", user: "user", username: "user",
  password: "password", pass: "password", database: "database", db: "database",
};
const defaults: Record<string, Part> = { PGHOST: "host", PGPORT: "port", PGUSER: "user", PGPASSWORD: "password", PGDATABASE: "database" };

export const postgres = definePlugin({
  resource: { type: "postgres", name: "db" },
  detect: [
    { package: "pg", call: ["Pool", "Client"], isNew: true, options, defaults },
    { package: "postgres", call: "default", args: ["url", "url"], options, defaults },
    // Bun's own client. Given no address, it reads DATABASE_URL.
    { package: "global:Bun.SQL", call: "default", isNew: true, args: ["url", "url"], options, defaults: { DATABASE_URL: "url" } },
  ],
  recipe: {
    image: "postgres:17-alpine",
    port: 5432,
    data: "/var/lib/postgresql/data",
    env: { POSTGRES_USER: "app", POSTGRES_PASSWORD: "local", POSTGRES_DB: "app" },
    ready: ["pg_isready", "-h", "127.0.0.1", "-U", "app"],
    user: "app",
    password: "local",
    database: "app",
    url: "postgres://{user}:{password}@{host}:{port}/{database}",
  },
});
