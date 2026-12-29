// Deploys the multi-tenant worker. Tenants use it over a network, so AGPL-3.0 requires the source of the
// running version to be available to them: this refuses to deploy code that is not committed and published.
import { execFileSync, spawnSync } from "node:child_process";

if (!process.env.CLOUDFLARE_ACCOUNT_ID) throw new Error("Set CLOUDFLARE_ACCOUNT_ID to the account that should hold the tenants.");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
if (git("status", "--porcelain")) throw new Error("Commit every change first: /source links to the deployed commit.");
git("fetch", "--quiet", "origin");
if (!git("branch", "--remotes", "--contains", "HEAD")) throw new Error("Push this commit first: /source links to the deployed commit.");

const env = { ...process.env, MAILFLARE_WRANGLER_CONFIG: "wrangler.tenant.jsonc" };
// The control database is upgraded first: the new code reads tables the old one did not have.
for (const [command, args] of [["pnpm", ["run", "build"]], ["pnpm", ["exec", "wrangler", "d1", "migrations", "apply", "CONTROL", "--remote", "-c", "wrangler.tenant.jsonc"]], ["pnpm", ["exec", "wrangler", "deploy"]]]) {
	const { status } = spawnSync(command, args, { stdio: "inherit", env });
	if (status !== 0) process.exit(status ?? 1);
}
