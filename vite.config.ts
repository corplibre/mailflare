import { defineConfig, lazyPlugins } from "vite-plus";
import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";
import { imagesOptimizer } from "@vinext/cloudflare/images/images-optimizer";
import lintConfig from "./lint.config";
import { execSync } from "node:child_process";

/** The commit being built, for the source offer at /source. Empty outside a git checkout. */
function sourceCommit(): string {
	if (process.env.MAILFLARE_SOURCE_COMMIT) return process.env.MAILFLARE_SOURCE_COMMIT;
	try {
		return execSync("git rev-parse HEAD", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return "";
	}
}

export default defineConfig({
	define: { "process.env.MAILFLARE_SOURCE_COMMIT": JSON.stringify(sourceCommit()) },
	// Keep the existing source formatting while adopting Vite+ checks.
	check: { fmt: false },
	lint: { ...lintConfig, options: { typeAware: true, typeCheck: true } },
	resolve: {
		// css-tree's ESM build loads ../data/patch.json through createRequire, which workerd cannot resolve; the dist bundle inlines it.
		alias: [{ find: /^css-tree$/, replacement: "css-tree/dist/csstree.esm" }],
	},
	server: { allowedHosts: ["mailflare.local", "mail.dev"] },
	plugins: lazyPlugins(() => [
		vinext({ images: { optimizer: imagesOptimizer() } }),
		cloudflare({
			// MAILFLARE_WRANGLER_CONFIG=wrangler.tenant.jsonc builds the multi-tenant deployment.
			...(process.env.MAILFLARE_WRANGLER_CONFIG ? { configPath: process.env.MAILFLARE_WRANGLER_CONFIG } : {}),
			// Browser tests can use disposable storage without resetting the local demo database.
			persistState: process.env.MAILFLARE_TEST_STATE_PATH ? { path: process.env.MAILFLARE_TEST_STATE_PATH } : true,
			remoteBindings: process.env.CLOUDFLARE_REMOTE_BINDINGS === "true",
			viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
		}),
	]),
});
