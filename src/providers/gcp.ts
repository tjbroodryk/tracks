import { existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { CLI_NAME } from "../constants";
import { inEnvironment, partsUsed, type Network } from "../core/environment";
import type { Output } from "../scanner/connection";
import { nearest } from "../scanner/files";
import type { DeployPlan, Provider } from "./types";

type Block = Record<string, unknown>;

/** Google Cloud names: lower case letters, digits and hyphens, starting with a letter. */
const cloudName = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+|-+$/g, "").slice(0, 40) || "app";
/** Names inside the generated file. */
const label = (text: string) => text.replace(/[^A-Za-z0-9_]/g, "_").replace(/^(?=\d)/, "_");

const APIS = ["artifactregistry", "iam", "run", "secretmanager", "sqladmin"];
/** Cloud Run chooses the port and passes it in PORT, which it does not allow to be set. */
const PORT = "8080";

/** Turns a manifest into an OpenTofu file for Google Cloud. It contacts nothing. */
export const gcp: Provider = {
  name: "gcp",
  plan(manifest, { root, environment }) {
    const plan: DeployPlan = { lines: [], problems: [], warnings: [], secrets: [], files: {} };
    const settings = manifest.gcp ?? {};
    if (!settings.project) plan.problems.push(`No Google Cloud project is set. Add "gcp": { "project": "your-project-id" } to the manifest.`);
    else if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(settings.project)) plan.problems.push(`"${settings.project}" is not a valid Google Cloud project ID.`);

    const app = cloudName(manifest.name ?? relative(dirname(root), root));
    const prefix = environment === "production" ? app : `${app}-${cloudName(environment)}`;
    const resource: Record<string, Record<string, Block>> = {};
    const add = (type: string, name: string, body: Block) => void ((resource[type] ??= {})[label(name)] = body);
    const secretNames = new Set<string>();
    /** A secret whose value the user supplies. Only the empty holder is created, so the value never passes through these files. */
    const userSecret = (name: string) => {
      if (!secretNames.has(name)) {
        secretNames.add(name);
        plan.secrets.push(name);
        add("google_secret_manager_secret", name, { secret_id: `${prefix}-${name}`, replication: { auto: {} }, depends_on: ["google_project_service.secretmanager"] });
      }
      return `google_secret_manager_secret.${label(name)}`;
    };
    /** A secret this config works out itself, such as a database address with its generated password. */
    const madeSecret = (name: string, value: string) => {
      add("google_secret_manager_secret", name, { secret_id: `${prefix}-${cloudName(name)}`, replication: { auto: {} }, depends_on: ["google_project_service.secretmanager"] });
      add("google_secret_manager_secret_version", name, { secret: `\${google_secret_manager_secret.${label(name)}.id}`, secret_data: value });
      return `google_secret_manager_secret.${label(name)}`;
    };

    for (const api of APIS) add("google_project_service", api, { service: `${api}.googleapis.com`, disable_on_destroy: false });
    add("google_artifact_registry_repository", "images", { repository_id: prefix, location: "${var.region}", format: "DOCKER", depends_on: ["google_project_service.artifactregistry"] });

    const networks = new Map<string, Network>();
    for (const name of Object.keys(manifest.resources)) {
      const item = inEnvironment(manifest, name, environment);
      if (item.mode === "external") {
        if (item.orphaned) continue;
        const missing = partsUsed(manifest, name).filter((part) => !item[part]);
        if (missing.length > 0) plan.problems.push(`${name} (${item.type}) is one you supply, but its ${missing.join(", ")} is not set. Run: ${CLI_NAME} connect ${name} --env ${environment}`);
        if (item.network) networks.set(name, item.network);
        plan.lines.push({ action: "connect", what: `${item.type} "${name}"`, detail: "yours; it is never changed or deleted" });
      } else if (item.type === "postgres") {
        const id = label(name);
        add("random_password", name, { length: 32, special: false });
        add("google_sql_database_instance", name, {
          name: `${prefix}-${cloudName(name)}`, database_version: "POSTGRES_17", region: "${var.region}",
          // Two locks: one stops this tool, the other stops the Google Cloud console and API.
          deletion_protection: true, lifecycle: { prevent_destroy: true },
          settings: {
            tier: "db-f1-micro", edition: "ENTERPRISE", deletion_protection_enabled: true, backup_configuration: { enabled: true },
            // A public address with no allowed networks. Only Google's authenticated connector can reach it.
            ip_configuration: { ipv4_enabled: true, ssl_mode: "ENCRYPTED_ONLY" },
          },
          depends_on: ["google_project_service.sqladmin"],
        });
        add("google_sql_database", name, { name: "app", instance: `\${google_sql_database_instance.${id}.name}`, lifecycle: { prevent_destroy: true } });
        add("google_sql_user", name, { name: "app", instance: `\${google_sql_database_instance.${id}.name}`, password: `\${random_password.${id}.result}` });
        plan.lines.push(item.orphaned ? { action: "keep", what: `postgres "${name}"`, detail: "the code no longer uses it; its data is kept" } : { action: "create", what: `postgres "${name}"`, detail: "Cloud SQL, smallest size, daily backups, protected from deletion" });
      } else if (!item.orphaned) {
        plan.problems.push(`${name} (${item.type}) cannot be created on Google Cloud yet. Use one you already have. Run: ${CLI_NAME} connect ${name} --env ${environment}`);
      }
    }

    const images: Block = {};
    for (const [name, service] of Object.entries(manifest.services)) {
      if (service.orphaned) {
        plan.lines.push({ action: "remove", what: `${service.kind} "${name}"`, detail: "the code no longer has it; services hold no data" });
        continue;
      }
      const id = label(name);
      const env: Block[] = [];
      const secrets = new Set<string>();
      const databases = new Set<string>();
      const fromSecret = (variable: string, secret: string) => {
        secrets.add(secret);
        env.push({ name: variable, value_source: { secret_key_ref: { secret: `\${${secret}.secret_id}`, version: "latest" } } });
      };
      const attached: Network[] = [];
      if (service.migrate) plan.problems.push(`${name} has a migrate command, which cannot be run on Google Cloud yet. Railway can.`);
      for (const [variable, source] of Object.entries(service.env)) {
        if ("optional" in source) continue;
        if ("publicUrl" in source) plan.problems.push(`${name} needs its own public address in ${variable}, which cannot be filled in on Google Cloud yet. Set it to { "secret": true } to supply it yourself.`);
        else if ("secret" in source) fromSecret(variable, userSecret(variable));
        else if ("port" in source) {
          if (variable !== "PORT") env.push({ name: variable, value: PORT });
        } else {
          const [target, part] = source.from.split(".") as [string, Output];
          const item = inEnvironment(manifest, target, environment);
          if (item.mode === "external") {
            const given = item[part];
            if (given) fromSecret(variable, userSecret(given.secret));
            if (item.network && !attached.includes(item.network)) attached.push(item.network);
            continue;
          }
          if (item.type !== "postgres") continue;
          databases.add(target);
          const socket = `/cloudsql/\${google_sql_database_instance.${label(target)}.connection_name}`;
          const password = `\${random_password.${label(target)}.result}`;
          if (part === "url") fromSecret(variable, madeSecret(`${target}-url`, `postgresql://app:${password}@localhost/app?host=${socket}`));
          else if (part === "password") fromSecret(variable, madeSecret(`${target}-password`, password));
          else env.push({ name: variable, value: { host: socket, port: "5432", user: "app", database: "app" }[part as "host"] });
        }
      }
      if (attached.length > 1 && new Set(attached.map((item) => `${item.vpc}/${item.subnet}`)).size > 1) plan.problems.push(`${name} uses resources on more than one private network. Cloud Run can join only one.`);

      add("google_service_account", name, { account_id: `${prefix.slice(0, 18)}-${cloudName(name).slice(0, 10)}`.replace(/-+$/, ""), display_name: `${app} ${name}`, depends_on: ["google_project_service.iam"] });
      const member = `serviceAccount:\${google_service_account.${id}.email}`;
      // Each service can read only its own secrets.
      for (const secret of secrets) add("google_secret_manager_secret_iam_member", `${name}_${secret.split(".")[1]}`, { secret_id: `\${${secret}.id}`, role: "roles/secretmanager.secretAccessor", member });
      if (databases.size > 0) add("google_project_iam_member", `${name}_sql`, { project: "${var.project}", role: "roles/cloudsql.client", member });

      const access = [...secrets].map((secret) => `google_secret_manager_secret_iam_member.${label(`${name}_${secret.split(".")[1]}`)}`);
      const versions = [...secrets].map((secret) => secret.split(".")[1]!).filter((secret) => resource.google_secret_manager_secret_version?.[secret]).map((secret) => `google_secret_manager_secret_version.${secret}`);
      images[id] = { type: "string", description: `Image for ${name}` };
      const container: Block = { image: `\${var.image_${id}}`, env };
      const template: Block = { service_account: `\${google_service_account.${id}.email}`, containers: container };
      if (databases.size > 0) {
        container.volume_mounts = { name: "cloudsql", mount_path: "/cloudsql" };
        template.volumes = { name: "cloudsql", cloud_sql_instance: { instances: [...databases].map((target) => `\${google_sql_database_instance.${label(target)}.connection_name}`) } };
      }
      if (attached[0]) template.vpc_access = { egress: "PRIVATE_RANGES_ONLY", network_interfaces: { network: attached[0].vpc, ...(attached[0].subnet && { subnetwork: attached[0].subnet }) } };
      const common = { name: `${prefix}-${cloudName(name)}`, location: "${var.region}", deletion_protection: false, depends_on: ["google_project_service.run", ...access, ...versions, ...(databases.size > 0 ? [`google_project_iam_member.${label(`${name}_sql`)}`] : [])] };
      if (service.kind === "web") {
        container.ports = { container_port: Number(PORT) };
        // Without always-on CPU, work done after a response is sent, such as storing a webhook, is paused.
        container.resources = { cpu_idle: false };
        template.scaling = { min_instance_count: service.alwaysOn ? 1 : 0, max_instance_count: 3 };
        add("google_cloud_run_v2_service", name, { ...common, ingress: "INGRESS_TRAFFIC_ALL", template });
        add("google_cloud_run_v2_service_iam_member", `${name}_public`, { name: `\${google_cloud_run_v2_service.${id}.name}`, location: "${var.region}", role: "roles/run.invoker", member: "allUsers" });
      } else add("google_cloud_run_v2_worker_pool", name, { ...common, scaling: { manual_instance_count: 1 }, template });
      plan.lines.push({ action: "create", what: `${service.kind} "${name}"`, detail: service.kind === "web" ? `Cloud Run, public address, ${service.alwaysOn ? "always one instance running" : "stops when idle"}` : "Cloud Run worker, one instance, no public address" });

      const folder = nearest(dirname(join(root, service.entry)), "Dockerfile", root);
      if (!folder && !existsSync(join(root, "Dockerfile"))) plan.warnings.push(`${name} has no Dockerfile, so its image will be built with Google's buildpacks.`);
    }
    if (Object.values(manifest.services).every((service) => service.orphaned)) plan.problems.push("There are no services to deploy.");
    if (plan.secrets.length > 0) plan.lines.push({ action: "create", what: "secrets", detail: `${plan.secrets.join(", ")}; you give the values when deploying` });
    if (plan.problems.length > 0) return plan;

    plan.files[`${environment}/main.tf.json`] = `${JSON.stringify({
      "//": `Made by ${CLI_NAME} from the manifest. Changes here are overwritten.`,
      terraform: { required_version: ">= 1.8", required_providers: { google: { source: "hashicorp/google", version: "~> 7.0" }, random: { source: "hashicorp/random", version: "~> 3.6" } }, backend: { gcs: { prefix: `${CLI_NAME}/${prefix}` } } },
      variable: { project: { type: "string", default: settings.project }, region: { type: "string", default: settings.region ?? "europe-west2" }, ...Object.fromEntries(Object.entries(images).map(([id, body]) => [`image_${id}`, body])) },
      provider: { google: { project: "${var.project}", region: "${var.region}" } },
      resource,
      output: Object.fromEntries(Object.keys(resource.google_cloud_run_v2_service ?? {}).map((id) => [`url_${id}`, { value: `\${google_cloud_run_v2_service.${id}.uri}` }])),
    }, null, 2)}\n`;
    return plan;
  },
};
