import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import * as core from "@actions/core";
import * as exec from "@actions/exec";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@actions/core", { spy: true });
vi.mock("@actions/exec", { spy: true });
import {
	assertNoLegacyWranglerOnly,
	buildCfExecEnv,
	buildNpmInstallEnv,
	cfCacheDirName,
	classifyCommand,
	DEFAULT_CF_VERSION,
	getFlagValue,
	getPositionalAfter,
	getSubcommandInsertIndex,
	hasFlag,
	isPreviewNotFound,
	maskSecretValue,
	normalizePreviewDeleteWorkerFlags,
	packageSpecForVersion,
	parseSecretsInput,
	readOutputEntries,
	resolveCfBin,
	resolveLocalCfBin,
	resolveNodeBin,
	resolveWorkerFromConfig,
	runCf,
	splitArgs,
	supportsSecretsFile,
	supportsWorkerFlag,
	writeSecretsFile,
} from "./cf";

const tempDirs: string[] = [];

function makeTempDir(prefix = "cf-action-test-"): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function seedFakeCf(rootDir: string, scriptBody: string): string {
	const pkgDir = path.join(rootDir, "node_modules", "cf");
	const binDir = path.join(pkgDir, "bin");
	mkdirSync(binDir, { recursive: true });
	writeFileSync(
		path.join(pkgDir, "package.json"),
		JSON.stringify({
			name: "cf",
			version: "1.0.0",
			bin: { cf: "./bin/cf.mjs" },
		}),
	);
	const binPath = path.join(binDir, "cf.mjs");
	writeFileSync(binPath, scriptBody);
	chmodSync(binPath, 0o755);
	return binPath;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

describe("splitArgs", () => {
	it("splits whitespace and honors single/double quotes and escapes", () => {
		expect(
			splitArgs(`deploy --message "hello \\"world\\"" --tag 'v1 2' --dry-run`),
		).toEqual([
			"deploy",
			"--message",
			'hello "world"',
			"--tag",
			"v1 2",
			"--dry-run",
		]);
	});

	it("strips a leading cf token", () => {
		expect(splitArgs("cf previews deploy --preview-name pr-1")).toEqual([
			"previews",
			"deploy",
			"--preview-name",
			"pr-1",
		]);
	});

	it("throws on unclosed quotes", () => {
		expect(() => splitArgs('deploy --message "oops')).toThrow(
			/Unclosed " quote/,
		);
	});
});

describe("command helpers", () => {
	it("parses multiline secrets input", () => {
		expect(parseSecretsInput("  API_KEY \n\n  DB_URL\r\n")).toEqual([
			"API_KEY",
			"DB_URL",
		]);
	});

	it("classifies commands and flag support", () => {
		expect(classifyCommand(["deploy"])).toBe("deploy");
		expect(classifyCommand(["--mode", "staging", "deploy"])).toBe("deploy");
		expect(classifyCommand(["-m", "staging", "previews", "deploy"])).toBe(
			"preview-deploy",
		);
		expect(
			classifyCommand(["--mode=staging", "previews", "delete", "pr-1"]),
		).toBe("preview-delete");
		expect(classifyCommand(["previews", "deploy"])).toBe("preview-deploy");
		expect(classifyCommand(["previews", "delete", "pr-1"])).toBe(
			"preview-delete",
		);
		expect(classifyCommand(["workers", "versions", "create"])).toBe(
			"version-upload",
		);
		expect(
			classifyCommand(["--mode", "staging", "workers", "versions", "create"]),
		).toBe("version-upload");
		expect(classifyCommand(["--", "deploy"])).toBe("custom");
		expect(classifyCommand(["d1", "list"])).toBe("custom");

		expect(supportsWorkerFlag(["deploy"])).toBe(true);
		expect(supportsWorkerFlag(["--mode", "staging", "deploy"])).toBe(true);
		expect(supportsWorkerFlag(["previews", "delete"])).toBe(true);
		expect(supportsWorkerFlag(["-m", "staging", "previews", "delete"])).toBe(
			true,
		);
		expect(supportsWorkerFlag(["workers", "delete"])).toBe(true);
		expect(supportsWorkerFlag(["d1", "list"])).toBe(false);
		expect(supportsWorkerFlag(["--", "deploy"])).toBe(false);

		expect(supportsSecretsFile("deploy")).toBe(true);
		expect(supportsSecretsFile("preview-deploy")).toBe(true);
		expect(supportsSecretsFile("version-upload")).toBe(true);
		expect(supportsSecretsFile("preview-delete")).toBe(false);
	});

	it("reads flags and positional arguments accurately", () => {
		const args = ["previews", "deploy", "--worker", "api", "./public"];
		expect(hasFlag(args, ["--worker"])).toBe(true);
		expect(getFlagValue(args, ["--worker"])).toBe("api");
		expect(getPositionalAfter(args, 2)).toBe("./public");
		expect(
			getPositionalAfter(["previews", "deploy", "--worker", "api"], 2),
		).toBeUndefined();
		expect(
			getPositionalAfter(["previews", "delete", "-m", "staging", "pr-42"], 2),
		).toBe("pr-42");
		expect(
			getPositionalAfter(
				["--mode", "staging", "previews", "delete", "--force"],
				2,
			),
		).toBeUndefined();
		expect(
			getSubcommandInsertIndex(
				["--mode", "staging", "previews", "delete", "--force"],
				2,
			),
		).toBe(4);
		expect(getFlagValue(["deploy", "--worker=web"], ["--worker"])).toBe("web");
		expect(getFlagValue(["deploy", "-m", "staging"], ["--mode", "-m"])).toBe(
			"staging",
		);
		expect(getFlagValue(["deploy", "-m=staging"], ["--mode", "-m"])).toBe(
			"staging",
		);
		// Flag-like values belonging to another value flag are not treated as flags.
		expect(hasFlag(["deploy", "--message", "--mode"], ["--mode"])).toBe(false);
		expect(
			getFlagValue(["deploy", "--message", "--mode"], ["--mode"]),
		).toBeUndefined();
		// Missing values before another flag are ignored, and repeated flags use last-wins.
		expect(
			getFlagValue(
				["previews", "delete", "pr-42", "--mode", "--force"],
				["--mode", "-m"],
			),
		).toBeUndefined();
		expect(
			getFlagValue(["deploy", "--mode=-bad"], ["--mode", "-m"]),
		).toBeUndefined();
		expect(
			getFlagValue(
				["deploy", "--mode", "staging", "--mode", "production"],
				["--mode", "-m"],
			),
		).toBe("production");
		expect(
			getFlagValue(
				["deploy", "--mode", "staging", "--mode", "--dry-run"],
				["--mode", "-m"],
			),
		).toBeUndefined();
		// Flags after `--` are positional arguments, not options.
		expect(
			hasFlag(["previews", "delete", "--", "--worker"], ["--worker"]),
		).toBe(false);
		expect(
			getFlagValue(
				["previews", "delete", "--", "--mode", "staging"],
				["--mode"],
			),
		).toBeUndefined();
	});

	it("normalizes --script-name and --worker-id aliases to --worker for previews delete", () => {
		expect(
			normalizePreviewDeleteWorkerFlags([
				"previews",
				"delete",
				"pr-1",
				"--script-name",
				"api",
				"--force",
			]),
		).toEqual(["previews", "delete", "pr-1", "--worker", "api", "--force"]);
		expect(
			normalizePreviewDeleteWorkerFlags([
				"previews",
				"delete",
				"pr-1",
				"--worker-id=api",
			]),
		).toEqual(["previews", "delete", "pr-1", "--worker=api"]);
		expect(
			normalizePreviewDeleteWorkerFlags([
				"previews",
				"delete",
				"pr-1",
				"--worker",
				"api",
			]),
		).toEqual(["previews", "delete", "pr-1", "--worker", "api"]);
		expect(
			normalizePreviewDeleteWorkerFlags([
				"previews",
				"delete",
				"--",
				"--script-name",
			]),
		).toEqual(["previews", "delete", "--", "--script-name"]);
	});
});

describe("assertNoLegacyWranglerOnly", () => {
	it("fails fast when wrangler.toml exists without cloudflare.config.ts", () => {
		const dir = makeTempDir();
		writeFileSync(path.join(dir, "wrangler.toml"), 'name = "legacy"\n');

		expect(() =>
			assertNoLegacyWranglerOnly(dir, ["deploy", "--worker", "legacy"]),
		).toThrow(/cf migrate/);
	});

	it("allows deploy when cloudflare.config.ts exists in cwd or parent", () => {
		const root = makeTempDir();
		const nested = path.join(root, "apps", "web");
		mkdirSync(nested, { recursive: true });
		writeFileSync(
			path.join(root, "cloudflare.config.ts"),
			"export default {};\n",
		);
		writeFileSync(path.join(nested, "wrangler.jsonc"), "{}\n");

		expect(() => assertNoLegacyWranglerOnly(nested, ["deploy"])).not.toThrow();
	});

	it("allows --prebuilt, static assets directory, and non-deploy commands", () => {
		const dir = makeTempDir();
		writeFileSync(path.join(dir, "wrangler.toml"), 'name = "legacy"\n');

		expect(() =>
			assertNoLegacyWranglerOnly(dir, ["deploy", "--prebuilt"]),
		).not.toThrow();
		expect(() =>
			assertNoLegacyWranglerOnly(dir, ["deploy", "./dist"]),
		).not.toThrow();
		expect(() =>
			assertNoLegacyWranglerOnly(dir, ["previews", "delete", "pr-1"]),
		).not.toThrow();
	});
});

describe("resolveLocalCfBin", () => {
	it("walks upward to find a local node_modules/cf install", () => {
		const root = makeTempDir();
		const expected = seedFakeCf(root, "process.exit(0);\n");
		const nested = path.join(root, "packages", "worker");
		mkdirSync(nested, { recursive: true });

		expect(resolveLocalCfBin(nested)).toBe(expected);
	});

	it("returns null when cf is not installed locally", () => {
		const dir = makeTempDir();
		expect(resolveLocalCfBin(dir)).toBeNull();
	});
});

describe("writeSecretsFile", () => {
	it("writes JSON secrets with 0600 permissions, masks multiline values, and preserves special characters", () => {
		const setSecretSpy = vi
			.spyOn(core, "setSecret")
			.mockImplementation(() => {});
		const dir = makeTempDir();
		const file = writeSecretsFile(dir, ["PEM_KEY", "DOLLAR_VAL"], {
			PEM_KEY: "line1\r\nline2\rline3",
			DOLLAR_VAL: "$NOT_EXPANDED",
		});

		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
			PEM_KEY: "line1\r\nline2\rline3",
			DOLLAR_VAL: "$NOT_EXPANDED",
		});
		if (process.platform !== "win32") {
			expect(statSync(file).mode & 0o777).toBe(0o600);
		}
		expect(setSecretSpy).toHaveBeenCalledWith("line1\r\nline2\rline3");
		expect(setSecretSpy).toHaveBeenCalledWith("line1");
		expect(setSecretSpy).toHaveBeenCalledWith("line2");
		expect(setSecretSpy).toHaveBeenCalledWith("line3");
		expect(setSecretSpy).toHaveBeenCalledWith("$NOT_EXPANDED");
	});

	it("throws when required secret environment variables are missing", () => {
		const dir = makeTempDir();
		expect(() =>
			writeSecretsFile(dir, ["PRESENT", "MISSING_A", "MISSING_B"], {
				PRESENT: "ok",
			}),
		).toThrow(/MISSING_A, MISSING_B/);
	});
});

describe("packageSpecForVersion & npm install hardening", () => {
	it("accepts valid semver versions, ranges, dist-tags, and cf@ specs", () => {
		expect(packageSpecForVersion(DEFAULT_CF_VERSION)).toBe("cf@^1.0.0-rc.9");
		expect(packageSpecForVersion("1")).toBe("cf@1");
		expect(packageSpecForVersion("1.0.0-rc.9")).toBe("cf@1.0.0-rc.9");
		expect(packageSpecForVersion("^1.2.0")).toBe("cf@^1.2.0");
		expect(packageSpecForVersion("~1.2.0")).toBe("cf@~1.2.0");
		expect(packageSpecForVersion("latest")).toBe("cf@latest");
		expect(packageSpecForVersion("cf@1.2.3")).toBe("cf@1.2.3");
	});

	it.each([
		"--registry=https://evil.example",
		"-g",
		"https://evil.example/pkg.tgz",
		"git+https://github.com/evil/cf.git",
		"file:../local-pkg",
		"@evil/cf",
		"evil/repo",
		"1.0.0 && echo pwn",
		"cf@",
		"",
	])("rejects unsafe or arbitrary cf-version spec: %s", (badSpec) => {
		expect(() => packageSpecForVersion(badSpec)).toThrow(/Invalid cf-version/);
	});

	it("scrubs Cloudflare, GitHub, workflow-command files, runner, npm, INPUT_*, and Worker secrets from npm install env case-insensitively", () => {
		const npmEnv = buildNpmInstallEnv(
			{
				PATH: "/usr/bin",
				CLOUDFLARE_API_TOKEN: "cf-tok",
				CLOUDFLARE_ACCOUNT_ID: "acct-1",
				cloudflare_api_key: "legacy-key",
				GITHUB_TOKEN: "gh-tok",
				GH_TOKEN: "gh-cli-tok",
				GITHUB_ENV: "/tmp/github_env",
				GITHUB_PATH: "/tmp/github_path",
				GITHUB_OUTPUT: "/tmp/github_output",
				GITHUB_STATE: "/tmp/github_state",
				GITHUB_STEP_SUMMARY: "/tmp/github_summary",
				ACTIONS_RUNTIME_TOKEN: "runtime-tok",
				ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-tok",
				NPM_TOKEN: "npm-tok",
				NODE_AUTH_TOKEN: "node-auth-tok",
				NPM_CONFIG_USERCONFIG: "/tmp/runner/.npmrc",
				NPM_CONFIG_GLOBALCONFIG: "/etc/npmrc",
				NPM_CONFIG_REGISTRY: "https://npm.pkg.github.com/",
				"NPM_CONFIG_//npm.pkg.github.com/:_authToken": "scoped-tok",
				"npm_config_@corp:registry": "https://registry.corp.example/",
				npm_config__auth: "base64-creds",
				NPM_CONFIG__AUTHTOKEN: "auth-tok",
				"INPUT_API-TOKEN": "cf-tok",
				"input_github-token": "gh-tok",
				INPUT_CUSTOM: "custom",
				my_secret: "top-secret",
			},
			["MY_SECRET"],
		);
		expect(npmEnv).toEqual({ PATH: "/usr/bin" });
	});

	it("strips INPUT_*, Actions runner tokens, and workflow-command file paths from cf exec env without stripping explicit Cloudflare credentials", () => {
		const cfEnv = buildCfExecEnv(
			{
				PATH: "/usr/bin",
				"INPUT_GITHUB-TOKEN": "gh-tok",
				"input_api-token": "in-cf-tok",
				"INPUT_ACCOUNT-ID": "in-acct",
				INPUT_SECRETS: "MY_SECRET",
				ACTIONS_RUNTIME_TOKEN: "runtime-tok",
				ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-tok",
				GITHUB_ENV: "/tmp/github_env",
				GITHUB_PATH: "/tmp/github_path",
				GITHUB_OUTPUT: "/tmp/github_output",
				GITHUB_STATE: "/tmp/github_state",
				GITHUB_STEP_SUMMARY: "/tmp/github_summary",
				MY_SECRET: "val",
			},
			{
				apiToken: "cf-tok",
				accountId: "acct-1",
				outputFile: "/tmp/out.ndjson",
				disableDelegation: true,
			},
		);
		expect(cfEnv["INPUT_GITHUB-TOKEN"]).toBeUndefined();
		expect(cfEnv["input_api-token"]).toBeUndefined();
		expect(cfEnv["INPUT_ACCOUNT-ID"]).toBeUndefined();
		expect(cfEnv.INPUT_SECRETS).toBeUndefined();
		expect(cfEnv.ACTIONS_RUNTIME_TOKEN).toBeUndefined();
		expect(cfEnv.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBeUndefined();
		expect(cfEnv.GITHUB_ENV).toBeUndefined();
		expect(cfEnv.GITHUB_PATH).toBeUndefined();
		expect(cfEnv.GITHUB_OUTPUT).toBeUndefined();
		expect(cfEnv.GITHUB_STATE).toBeUndefined();
		expect(cfEnv.GITHUB_STEP_SUMMARY).toBeUndefined();
		expect(cfEnv.CLOUDFLARE_API_TOKEN).toBe("cf-tok");
		expect(cfEnv.CLOUDFLARE_ACCOUNT_ID).toBe("acct-1");
		expect(cfEnv.CF_OUTPUT_FILE_PATH).toBe("/tmp/out.ndjson");
		expect(cfEnv.WRANGLER_OUTPUT_FILE_PATH).toBe("/tmp/out.ndjson");
		expect(cfEnv.CF_DELEGATION).toBe("1");
		expect(cfEnv.MY_SECRET).toBe("val");
	});

	it("prefers executable node on PATH and falls back to process.execPath", () => {
		const binDir = makeTempDir("cf-node-path-");
		const fakeNode = path.join(
			binDir,
			process.platform === "win32" ? "node.exe" : "node",
		);
		writeFileSync(fakeNode, "#!/bin/sh\nexit 0\n");
		if (process.platform !== "win32") {
			chmodSync(fakeNode, 0o755);
		}

		const delimiter = process.platform === "win32" ? ";" : ":";
		// Leading empty and relative entries are ignored; absolute binDir wins.
		expect(resolveNodeBin({ PATH: `${delimiter}.${delimiter}${binDir}` })).toBe(
			fakeNode,
		);
		expect(resolveNodeBin({ PATH: "" })).toBe(process.execPath);
	});

	it("passes -- separator, scrubbed env, and log group to npm install and uses ephemeral dir without RUNNER_TEMP", async () => {
		const startGroupSpy = vi
			.spyOn(core, "startGroup")
			.mockImplementation(() => {});
		const endGroupSpy = vi.spyOn(core, "endGroup").mockImplementation(() => {});
		const execSpy = vi
			.spyOn(exec, "exec")
			.mockImplementationOnce(async (_cmd, _args, opts) => {
				if (!opts?.cwd) {
					throw new Error("Expected cwd option");
				}
				seedFakeCf(opts.cwd, "process.exit(0);\n");
				return 0;
			});

		const dir = makeTempDir();
		const resolved = await resolveCfBin(
			dir,
			"1.2.3",
			{
				PATH: process.env.PATH,
				CLOUDFLARE_API_TOKEN: "secret-cf",
				MY_SECRET: "secret-val",
			},
			["MY_SECRET"],
		);

		try {
			expect(startGroupSpy).toHaveBeenCalledWith("Installing cf@1.2.3");
			expect(endGroupSpy).toHaveBeenCalledTimes(1);
			expect(execSpy).toHaveBeenCalledWith(
				expect.stringMatching(/^npm(\.cmd)?$/),
				["install", "--no-save", "--no-audit", "--no-fund", "--", "cf@1.2.3"],
				expect.objectContaining({
					env: expect.not.objectContaining({
						CLOUDFLARE_API_TOKEN: expect.anything(),
						MY_SECRET: expect.anything(),
					}),
				}),
			);
			expect(resolved.cleanupDir).toBeTruthy();
			expect(existsSync(resolved.binPath)).toBe(true);
		} finally {
			if (resolved.cleanupDir) {
				rmSync(resolved.cleanupDir, { recursive: true, force: true });
			}
		}
	});

	it("masks empty values as a no-op and skips whitespace-only lines in multiline secrets", () => {
		const setSecretSpy = vi
			.spyOn(core, "setSecret")
			.mockImplementation(() => {});
		maskSecretValue("");
		maskSecretValue(undefined);
		expect(setSecretSpy).not.toHaveBeenCalled();

		maskSecretValue("line-a\n   \n\t\nline-b");
		expect(setSecretSpy).toHaveBeenCalledWith("line-a\n   \n\t\nline-b");
		expect(setSecretSpy).toHaveBeenCalledWith("line-a");
		expect(setSecretSpy).toHaveBeenCalledWith("line-b");
		expect(setSecretSpy).not.toHaveBeenCalledWith("   ");
		expect(setSecretSpy).not.toHaveBeenCalledWith("\t");
		expect(setSecretSpy).toHaveBeenCalledTimes(3);
	});

	it("recovers when RUNNER_TEMP cache dir already exists without cf installed", async () => {
		vi.spyOn(core, "startGroup").mockImplementation(() => {});
		vi.spyOn(core, "endGroup").mockImplementation(() => {});
		vi.spyOn(exec, "exec").mockImplementationOnce(async (_cmd, _args, opts) => {
			if (!opts?.cwd) {
				throw new Error("Expected cwd option");
			}
			seedFakeCf(opts.cwd, "process.exit(0);\n");
			return 0;
		});

		const dir = makeTempDir();
		const tempRoot = makeTempDir("cf-runner-temp-");
		const cacheDir = path.join(
			tempRoot,
			"cf-action-cli",
			cfCacheDirName("cf@1.2.3"),
		);
		mkdirSync(cacheDir, { recursive: true });
		writeFileSync(path.join(cacheDir, "stale-file"), "stale");

		const resolved = await resolveCfBin(dir, "1.2.3", {
			PATH: process.env.PATH,
			RUNNER_TEMP: tempRoot,
		});
		expect(existsSync(resolved.binPath)).toBe(true);
		expect(resolved.disableDelegation).toBe(true);
	});
});

describe("readOutputEntries & isPreviewNotFound", () => {
	it("reads NDJSON output file entries and falls back to stdout JSON", () => {
		const dir = makeTempDir();
		const outputFile = path.join(dir, "out.ndjson");
		writeFileSync(
			outputFile,
			[
				JSON.stringify({
					type: "deploy",
					worker_name: "demo",
					version_id: "v1",
				}),
				"not json",
				"",
			].join("\n"),
		);

		expect(readOutputEntries(outputFile, "")).toEqual([
			{ type: "deploy", worker_name: "demo", version_id: "v1" },
		]);

		expect(
			readOutputEntries(
				path.join(dir, "missing.ndjson"),
				JSON.stringify({
					type: "preview",
					preview_id: "p1",
					preview_name: "pr-1",
				}),
			),
		).toEqual([{ type: "preview", preview_id: "p1", preview_name: "pr-1" }]);
	});

	it("identifies preview-not-found errors accurately without false positives", () => {
		expect(isPreviewNotFound("", "API error (404): Preview not found")).toBe(
			true,
		);
		expect(isPreviewNotFound("", "Error 404: Preview not found")).toBe(true);
		expect(isPreviewNotFound("", 'Preview "pr-42" does not exist')).toBe(true);
		expect(isPreviewNotFound("", "code 10007: does not exist")).toBe(true);
		expect(isPreviewNotFound("", "500 Internal Server Error")).toBe(false);
		expect(
			isPreviewNotFound(
				"",
				"500 Internal Server Error (request 550e8400-e29b-404-a716-446655440000)",
			),
		).toBe(false);
		expect(
			isPreviewNotFound(
				"",
				"Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'cf'",
			),
		).toBe(false);
		expect(
			isPreviewNotFound(
				"",
				"Error: ENOENT: no such file or directory, open 'cloudflare.config.ts'",
			),
		).toBe(false);
	});
});

describe("runCf", () => {
	it("runs local cf, preserves env tokens, writes secrets file, parses output, and cleans up temp files", async () => {
		const dir = makeTempDir();
		const tempRoot = makeTempDir("cf-runner-temp-");
		writeFileSync(
			path.join(dir, "cloudflare.config.ts"),
			"export default {};\n",
		);
		const captureFile = path.join(dir, "captured.json");

		seedFakeCf(
			dir,
			`
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const secretsIdx = args.indexOf("--secrets-file");
const secretsPath = secretsIdx >= 0 ? args[secretsIdx + 1] : null;
const secretsContent = secretsPath ? JSON.parse(readFileSync(secretsPath, "utf8")) : null;
writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
	args,
	token: process.env.CLOUDFLARE_API_TOKEN,
	accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
	inputGithubToken: process.env["INPUT_GITHUB-TOKEN"] ?? null,
	cfOutput: process.env.CF_OUTPUT_FILE_PATH,
	wranglerOutput: process.env.WRANGLER_OUTPUT_FILE_PATH,
	delegation: process.env.CF_DELEGATION ?? null,
	secretsPath,
	secretsContent,
}));
writeFileSync(
	process.env.CF_OUTPUT_FILE_PATH,
	JSON.stringify({
		type: "deploy",
		worker_name: "my-worker",
		version_id: "ver-123",
		targets: ["https://my-worker.example.workers.dev"],
	}) + "\\n",
);
console.log("deployed ok");
`,
		);

		const sigIntBefore = process.listenerCount("SIGINT");
		const sigTermBefore = process.listenerCount("SIGTERM");

		const result = await runCf({
			args: ["deploy"],
			cwd: dir,
			secrets: ["MY_SECRET"],
			env: {
				...process.env,
				RUNNER_TEMP: tempRoot,
				CLOUDFLARE_API_TOKEN: "env-token",
				CLOUDFLARE_ACCOUNT_ID: "env-account",
				"INPUT_GITHUB-TOKEN": "gh-secret-should-be-stripped",
				MY_SECRET: "super-secret",
			},
		});

		expect(process.listenerCount("SIGINT")).toBe(sigIntBefore);
		expect(process.listenerCount("SIGTERM")).toBe(sigTermBefore);

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("deployed ok");
		expect(result.entries).toEqual([
			{
				type: "deploy",
				worker_name: "my-worker",
				version_id: "ver-123",
				targets: ["https://my-worker.example.workers.dev"],
			},
		]);

		const captured = JSON.parse(readFileSync(captureFile, "utf8")) as {
			token: string;
			accountId: string;
			inputGithubToken: string | null;
			cfOutput: string;
			wranglerOutput: string;
			delegation: string | null;
			secretsPath: string;
			secretsContent: Record<string, string>;
		};
		expect(captured.token).toBe("env-token");
		expect(captured.accountId).toBe("env-account");
		expect(captured.inputGithubToken).toBeNull();
		expect(captured.cfOutput).toBe(captured.wranglerOutput);
		expect(captured.delegation).toBeNull();
		expect(captured.secretsContent).toEqual({ MY_SECRET: "super-secret" });
		// Temp files are removed after execution.
		expect(existsSync(captured.cfOutput)).toBe(false);
		expect(existsSync(captured.secretsPath)).toBe(false);
	});

	it("sets CF_DELEGATION=1 when cfVersion is explicitly specified", async () => {
		const dir = makeTempDir();
		const tempRoot = makeTempDir("cf-runner-temp-");
		const cacheDir = path.join(
			tempRoot,
			"cf-action-cli",
			cfCacheDirName("cf@1.2.3"),
		);
		seedFakeCf(
			cacheDir,
			`console.log(JSON.stringify({ delegation: process.env.CF_DELEGATION }));\n`,
		);

		const result = await runCf({
			args: ["--version"],
			cwd: dir,
			cfVersion: "1.2.3",
			apiToken: "explicit-token",
			accountId: "explicit-account",
			env: { ...process.env, RUNNER_TEMP: tempRoot },
		});

		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.stdout.trim())).toEqual({ delegation: "1" });
	});

	it("rejects secrets input on unsupported commands", async () => {
		const dir = makeTempDir();
		await expect(
			runCf({
				args: ["d1", "list"],
				cwd: dir,
				secrets: ["MY_SECRET"],
				env: { ...process.env, MY_SECRET: "val" },
			}),
		).rejects.toThrow(/only supported for deploy/);
	});

	it("resolves --worker from cloudflare.config.ts via cf workers get --dry-run for previews delete", async () => {
		const dir = makeTempDir();
		const tempRoot = makeTempDir("cf-runner-temp-");
		const invocationsFile = path.join(dir, "invocations.ndjson");

		seedFakeCf(
			dir,
			`
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(invocationsFile)}, JSON.stringify({
	args,
	hasToken: Boolean(process.env.CLOUDFLARE_API_TOKEN),
	hasGhToken: Boolean(process.env.GITHUB_TOKEN),
	doNotTrack: process.env.DO_NOT_TRACK ?? null,
}) + "\\n");
if (args[0] === "workers" && args[1] === "get" && args.includes("--dry-run")) {
	const modeIdx = args.indexOf("--mode");
	const mode = modeIdx >= 0 ? args[modeIdx + 1] : "default";
	console.log(JSON.stringify({
		command: "cf workers get",
		method: "GET",
		url: "https://api.cloudflare.com/client/v4/accounts/<account-id>/workers/workers/my-worker-" + mode,
		pathParams: { worker: "my-worker-" + mode },
		bodyKind: "none",
	}));
	process.exit(0);
}
if (args[0] === "previews" && args[1] === "delete") {
	if (!args.includes("--worker")) {
		console.error("Missing required argument: worker");
		process.exit(1);
	}
	console.log("deleted preview");
	process.exit(0);
}
process.exit(1);
`,
		);

		const result = await runCf({
			args: ["previews", "delete", "pr-42", "--force", "--mode", "staging"],
			cwd: dir,
			apiToken: "cf-secret-token",
			env: {
				...process.env,
				RUNNER_TEMP: tempRoot,
				GITHUB_TOKEN: "gh-secret-token",
			},
		});

		expect(result.exitCode).toBe(0);
		expect(result.resolvedWorker).toBe("my-worker-staging");
		const calls = readFileSync(invocationsFile, "utf8")
			.trim()
			.split("\n")
			.map(
				(line) =>
					JSON.parse(line) as {
						args: string[];
						hasToken: boolean;
						hasGhToken: boolean;
						doNotTrack: string | null;
					},
			);
		expect(calls).toHaveLength(2);
		// Dry-run config probe scrubs tokens and forwards --mode.
		expect(calls[0]).toEqual({
			args: ["workers", "get", "--dry-run", "--quiet", "--mode", "staging"],
			hasToken: false,
			hasGhToken: false,
			doNotTrack: "1",
		});
		// Actual previews delete receives resolved --worker and token.
		expect(calls[1]).toEqual({
			args: [
				"previews",
				"delete",
				"pr-42",
				"--force",
				"--mode",
				"staging",
				"--worker",
				"my-worker-staging",
			],
			hasToken: true,
			hasGhToken: true,
			doNotTrack: null,
		});

		// Also verify short -m alias forwards --mode to the config probe.
		const shortResult = await runCf({
			args: ["previews", "delete", "pr-42", "--force", "-m", "canary"],
			cwd: dir,
			apiToken: "cf-secret-token",
			env: { ...process.env, RUNNER_TEMP: tempRoot },
		});
		expect(shortResult.exitCode).toBe(0);
		expect(shortResult.resolvedWorker).toBe("my-worker-canary");
	});

	it("skips config probe and normalizes --script-name to --worker on previews delete", async () => {
		const dir = makeTempDir();
		const tempRoot = makeTempDir("cf-runner-temp-");
		const invocationsFile = path.join(dir, "invocations.ndjson");

		seedFakeCf(
			dir,
			`
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(invocationsFile)}, JSON.stringify(args) + "\\n");
if (!args.includes("--worker")) {
	console.error("Missing required argument: worker");
	process.exit(1);
}
process.exit(0);
`,
		);

		const result = await runCf({
			args: [
				"previews",
				"delete",
				"pr-42",
				"--script-name",
				"explicit-worker",
				"--force",
			],
			cwd: dir,
			env: { ...process.env, RUNNER_TEMP: tempRoot },
		});

		expect(result.exitCode).toBe(0);
		expect(result.resolvedWorker).toBeUndefined();
		const calls = readFileSync(invocationsFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as string[]);
		expect(calls).toEqual([
			["previews", "delete", "pr-42", "--worker", "explicit-worker", "--force"],
		]);
	});

	it("inserts resolved --worker before -- and skips probe on --help", async () => {
		const dir = makeTempDir();
		const tempRoot = makeTempDir("cf-runner-temp-");
		const invocationsFile = path.join(dir, "invocations.ndjson");

		seedFakeCf(
			dir,
			`
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(invocationsFile)}, JSON.stringify(args) + "\\n");
if (args[0] === "workers" && args[1] === "get" && args.includes("--dry-run")) {
	console.log(JSON.stringify({ pathParams: { worker: "config-worker" } }));
	process.exit(0);
}
process.exit(0);
`,
		);

		const res = await runCf({
			args: ["previews", "delete", "--force", "--", "pr-42"],
			cwd: dir,
			env: { ...process.env, RUNNER_TEMP: tempRoot },
		});
		expect(res.exitCode).toBe(0);
		expect(res.resolvedWorker).toBe("config-worker");

		const helpRes = await runCf({
			args: ["previews", "delete", "--help"],
			cwd: dir,
			env: { ...process.env, RUNNER_TEMP: tempRoot },
		});
		expect(helpRes.exitCode).toBe(0);

		const calls = readFileSync(invocationsFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as string[]);
		expect(calls).toEqual([
			["workers", "get", "--dry-run", "--quiet"],
			[
				"previews",
				"delete",
				"--force",
				"--worker",
				"config-worker",
				"--",
				"pr-42",
			],
			["previews", "delete", "--help"],
		]);
	});

	it("surfaces config probe errors when previews delete fails with missing worker", async () => {
		const dir = makeTempDir();
		const tempRoot = makeTempDir("cf-runner-temp-");
		const errorSpy = vi.spyOn(core, "error").mockImplementation(() => {});

		seedFakeCf(
			dir,
			`
const args = process.argv.slice(2);
if (args[0] === "workers" && args[1] === "get") {
	console.error("Required Worker name missing. Define worker.name in cloudflare.config.ts.");
	process.exit(1);
}
console.error("Missing required argument: worker");
process.exit(1);
`,
		);

		const result = await runCf({
			args: ["previews", "delete", "--force", "--", "pr-42"],
			cwd: dir,
			env: { ...process.env, RUNNER_TEMP: tempRoot },
		});

		expect(result.exitCode).toBe(1);
		expect(result.resolvedWorker).toBeUndefined();
		expect(result.stderr).toContain("Required Worker name missing");
		expect(errorSpy).toHaveBeenCalledWith(
			expect.stringContaining("Required Worker name missing"),
		);

		// Also verify resolveWorkerFromConfig returns an error on malformed stdout.
		const badBin = seedFakeCf(dir, `console.log("not-json");\n`);
		const badProbe = await resolveWorkerFromConfig({
			binPath: badBin,
			cwd: dir,
			env: process.env,
		});
		expect(badProbe.worker).toBeUndefined();
		expect(badProbe.error).toContain("did not return a Worker name");
	});
});
