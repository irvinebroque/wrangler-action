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
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	assertNoLegacyWranglerOnly,
	cfCacheDirName,
	classifyCommand,
	getFlagValue,
	getPositionalAfter,
	hasFlag,
	isPreviewNotFound,
	parseSecretsInput,
	readOutputEntries,
	resolveLocalCfBin,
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
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
	vi.restoreAllMocks();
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
		expect(classifyCommand(["previews", "deploy"])).toBe("preview-deploy");
		expect(classifyCommand(["previews", "delete", "pr-1"])).toBe(
			"preview-delete",
		);
		expect(classifyCommand(["workers", "versions", "create"])).toBe(
			"version-upload",
		);
		expect(classifyCommand(["d1", "list"])).toBe("custom");

		expect(supportsWorkerFlag(["deploy"])).toBe(true);
		expect(supportsWorkerFlag(["previews", "delete"])).toBe(true);
		expect(supportsWorkerFlag(["workers", "delete"])).toBe(true);
		expect(supportsWorkerFlag(["d1", "list"])).toBe(false);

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
		expect(getFlagValue(["deploy", "--worker=web"], ["--worker"])).toBe("web");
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
	it("writes JSON secrets with 0600 permissions preserving special characters", () => {
		const dir = makeTempDir();
		const file = writeSecretsFile(dir, ["PEM_KEY", "DOLLAR_VAL"], {
			PEM_KEY: "line1\nline2",
			DOLLAR_VAL: "$NOT_EXPANDED",
		});

		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
			PEM_KEY: "line1\nline2",
			DOLLAR_VAL: "$NOT_EXPANDED",
		});
		if (process.platform !== "win32") {
			expect(statSync(file).mode & 0o777).toBe(0o600);
		}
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

	it("identifies preview-not-found errors accurately", () => {
		expect(isPreviewNotFound("", "API error (404): Preview not found")).toBe(
			true,
		);
		expect(isPreviewNotFound("", "code 10007: does not exist")).toBe(true);
		expect(isPreviewNotFound("", "500 Internal Server Error")).toBe(false);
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

		const result = await runCf({
			args: ["deploy"],
			cwd: dir,
			secrets: ["MY_SECRET"],
			env: {
				...process.env,
				RUNNER_TEMP: tempRoot,
				CLOUDFLARE_API_TOKEN: "env-token",
				CLOUDFLARE_ACCOUNT_ID: "env-account",
				MY_SECRET: "super-secret",
			},
		});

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
			cfOutput: string;
			wranglerOutput: string;
			delegation: string | null;
			secretsPath: string;
			secretsContent: Record<string, string>;
		};
		expect(captured.token).toBe("env-token");
		expect(captured.accountId).toBe("env-account");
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
});
