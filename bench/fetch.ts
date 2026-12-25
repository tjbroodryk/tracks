import { $ } from "bun";
import { join } from "node:path";
import apps from "./apps.json";

export const CORPUS = join(import.meta.dir, "..", ".corpus");

/** Downloads each app at its pinned commit. Apps already at that commit are left alone. Nothing in them is run. */
export async function fetchApps(names: string[]): Promise<void> {
  const queue = apps.filter((app) => names.includes(app.name));
  const next = async () => {
    for (let app = queue.shift(); app; app = queue.shift()) {
      const dir = join(CORPUS, app.name);
      const at = await $`git -C ${dir} rev-parse --verify corpus-ready`.quiet().nothrow().text();
      if (at.trim() === app.sha) continue;
      console.log(`fetching ${app.repo} at ${app.sha.slice(0, 7)}`);
      const git = $.env({ ...process.env, GIT_LFS_SKIP_SMUDGE: "1", GIT_TERMINAL_PROMPT: "0" });
      await git`git init -q ${dir}`.quiet();
      await git`git -C ${dir} fetch -q --depth 1 https://github.com/${app.repo}.git ${app.sha}`.quiet();
      await git`git -C ${dir} -c advice.detachedHead=false checkout -q --force FETCH_HEAD`.quiet();
      // Written last, so an interrupted download is fetched again.
      await git`git -C ${dir} tag -f corpus-ready`.quiet();
    }
  };
  await Promise.all(Array.from({ length: 6 }, next));
}

if (import.meta.main) await fetchApps(apps.map((app) => app.name));
