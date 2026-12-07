import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import * as core from "@actions/core";
import * as exec from "@actions/exec";

export const DEFAULT_CF_VERSION = "1";

const WRANGLER_CONFIG_FILES = [
	"wrangler.toml",
	"wrangler.jsonc",
	"wrangler.json",
];
const CLOUDFLARE_CONFIG_FILES = [
	"cloudflare.config.ts",
	"cloudflare.config.mts",
	"cloudflare.config.cts",
	"cloudflare.config.js",
	"cloudflare.config.mjs",
	"cloudflare.config.cjs",
];

// Flags whose next argv token is their value (used to distinguish positional args).
const VALUE_FLAGS = new Set([
	"--worker",
	"--script-name",
	"--worker-id",
	"--preview-name",
	"--secrets-file",
	"--mode",
	"--tag",
	"--message",
	"--dispatch-namespace",
	"--preview-alias",
	"--containers-rollout",
	"--persist-to",
	"--zone",
	"-z",
]);

export type CommandMode =
	| "deploy"
	| "preview-deploy"
	| "preview-delete"
	| "version-upload"
	| "custom";

export interface DeployOutputEntry {
	type: "deploy";
	worker_name: string | null;
	worker_tag?: string | null;
	version_id: string | null;
	targets?: string[];
}

export interface PreviewOutputEntry {
	type: "preview";
	worker_name?: string | null;
	preview_id: string;
	preview_name: string;
	preview_slug: string;
	preview_urls?: string[];
	deployment_id: string;
	deployment_urls?: string[];
}

export interface VersionUploadOutputEntry {
	type: "version-upload";
	worker_name: string | null;
	worker_tag?: string | null;
	version_id: string | null;
	preview_url?: string;
	preview_alias_url?: string;
}

export type CfOutputEntry =
	| DeployOutputEntry
	| PreviewOutputEntry
	| VersionUploadOutputEntry
	| { type: string; [key: string]: unknown };

export interface RunCfOptions {
	args: string[];
	cwd: string;
	apiToken?: string;
	accountId?: string;
	cfVersion?: string;
	secrets?: string[];
	env?: NodeJS.ProcessEnv;
}

export interface CfResult {
	exitCode: number;
	stdout: string;
	stderr: string;
	entries: CfOutputEntry[];
}

/**
 * Split a command string into argv tokens, honoring single/double quotes and
 * backslash escapes. Strips an accidental leading `cf` token.
 */
export function splitArgs(command: string): string[] {
	const args: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let inToken = false;

	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote === "'") {
			if (ch === "'") {
				quote = null;
			} else {
				current += ch;
			}
			continue;
		}
		if (quote === '"') {
			if (ch === '"') {
				quote = null;
			} else if (ch === "\\" && i + 1 < command.length) {
				const next = command[i + 1];
				if (next === '"' || next === "\\" || next === "$" || next === "`") {
					current += next;
					i++;
				} else {
					current += ch;
				}
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			inToken = true;
		} else if (ch === "\\" && i + 1 < command.length) {
			current += command[++i];
			inToken = true;
		} else if (/\s/.test(ch)) {
			if (inToken) {
				args.push(current);
				current = "";
				inToken = false;
			}
		} else {
			current += ch;
			inToken = true;
		}
	}

	if (quote !== null) {
		throw new Error(`Unclosed ${quote} quote in command: ${command}`);
	}
	if (inToken) {
		args.push(current);
	}
	if (args[0] === "cf") {
		args.shift();
	}
	return args;
}

export function parseSecretsInput(raw: string): string[] {
	return raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
}

export function classifyCommand(args: string[]): CommandMode {
	if (args[0] === "deploy") {
		return "deploy";
	}
	if (args[0] === "previews" && args[1] === "deploy") {
		return "preview-deploy";
	}
	if (args[0] === "previews" && args[1] === "delete") {
		return "preview-delete";
	}
	if (args[0] === "workers" && args[1] === "versions" && args[2] === "create") {
		return "version-upload";
	}
	return "custom";
}

export function supportsWorkerFlag(args: string[]): boolean {
	return (
		args[0] === "deploy" ||
		args[0] === "workers" ||
		(args[0] === "previews" && (args[1] === "deploy" || args[1] === "delete"))
	);
}

export function supportsSecretsFile(mode: CommandMode): boolean {
	return (
		mode === "deploy" || mode === "preview-deploy" || mode === "version-upload"
	);
}

export function hasFlag(args: string[], names: string[]): boolean {
	return args.some((arg) =>
		names.some((name) => arg === name || arg.startsWith(`${name}=`)),
	);
}

export function getPositionalAfter(
	args: string[],
	subcommandLength: number,
): string | undefined {
	for (let i = subcommandLength; i < args.length; i++) {
		const token = args[i];
		if (token === "--") {
			return args[i + 1];
		}
		if (token.startsWith("-")) {
			if (!token.includes("=") && VALUE_FLAGS.has(token)) {
				i++;
			}
			continue;
		}
		return token;
	}
	return undefined;
}

export function getFlagValue(
	args: string[],
	names: string[],
): string | undefined {
	for (let i = 0; i < args.length; i++) {
		const token = args[i];
		for (const name of names) {
			if (token === name) {
				return args[i + 1];
			}
			if (token.startsWith(`${name}=`)) {
				return token.slice(name.length + 1);
			}
		}
	}
	return undefined;
}

function findCloudflareConfigUpwards(startDir: string): string | null {
	let dir = path.resolve(startDir);
	while (true) {
		for (const filename of CLOUDFLARE_CONFIG_FILES) {
			const candidate = path.join(dir, filename);
			if (existsSync(candidate)) {
				return candidate;
			}
		}
		const parent = path.dirname(dir);
		if (parent === dir) {
			return null;
		}
		dir = parent;
	}
}

/**
 * Fail fast when a Wrangler config exists without a cloudflare.config.ts so
 * `cf` does not attempt non-interactive autoconfig in CI.
 */
export function assertNoLegacyWranglerOnly(cwd: string, args: string[]): void {
	const mode = classifyCommand(args);
	if (
		mode !== "deploy" &&
		mode !== "preview-deploy" &&
		mode !== "version-upload"
	) {
		return;
	}
	if (hasFlag(args, ["--prebuilt"])) {
		return;
	}
	const subcommandLength =
		mode === "deploy" ? 1 : mode === "preview-deploy" ? 2 : 3;
	if (
		(mode === "deploy" || mode === "preview-deploy") &&
		getPositionalAfter(args, subcommandLength)
	) {
		return;
	}
	if (findCloudflareConfigUpwards(cwd)) {
		return;
	}
	const wranglerFile = WRANGLER_CONFIG_FILES.find((file) =>
		existsSync(path.join(cwd, file)),
	);
	if (wranglerFile) {
		throw new Error(
			`Found ${wranglerFile} in ${cwd}, but no cloudflare.config.ts. ` +
				"`cf` does not read Wrangler config files directly. Run `cf migrate` to generate cloudflare.config.ts, " +
				"or stay on cloudflare/wrangler-action@v4 for Wrangler projects.",
		);
	}
}

function readCfBinFromPackageJson(pkgPath: string): string {
	const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
		bin?: string | Record<string, string>;
	};
	const relBin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.cf;
	if (!relBin) {
		throw new Error(
			`Invalid cf package at ${pkgPath}: missing "bin.cf" entry.`,
		);
	}
	return path.resolve(path.dirname(pkgPath), relBin);
}

export function resolveLocalCfBin(cwd: string): string | null {
	let dir = path.resolve(cwd);
	while (true) {
		const pkgPath = path.join(dir, "node_modules", "cf", "package.json");
		if (existsSync(pkgPath)) {
			return readCfBinFromPackageJson(pkgPath);
		}
		const parent = path.dirname(dir);
		if (parent === dir) {
			return null;
		}
		dir = parent;
	}
}

function packageSpecForVersion(version: string): string {
	if (/^(https?:\/\/|file:|git\+|cf@)/.test(version) || version.includes("/")) {
		return version;
	}
	return `cf@${version}`;
}

function getTempRoot(env: NodeJS.ProcessEnv): string {
	return env.RUNNER_TEMP || os.tmpdir();
}

export function cfCacheDirName(spec: string): string {
	const safe = spec
		.replace(/[^a-zA-Z0-9_-]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.slice(0, 48);
	const hash = createHash("sha256").update(spec).digest("hex").slice(0, 12);
	return `${safe || "cf"}-${hash}`;
}

export async function resolveCfBin(
	cwd: string,
	cfVersion?: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<{ binPath: string; disableDelegation: boolean }> {
	if (!cfVersion) {
		const local = resolveLocalCfBin(cwd);
		if (local) {
			core.info(`Using locally installed cf at ${local}`);
			return { binPath: local, disableDelegation: false };
		}
	}

	const spec = packageSpecForVersion(cfVersion || DEFAULT_CF_VERSION);
	const cacheKey = cfCacheDirName(spec);
	const installDir = path.join(getTempRoot(env), "cf-action-cli", cacheKey);
	const cachedPkg = path.join(installDir, "node_modules", "cf", "package.json");

	if (!existsSync(cachedPkg)) {
		mkdirSync(installDir, { recursive: true });
		if (!existsSync(path.join(installDir, "package.json"))) {
			writeFileSync(
				path.join(installDir, "package.json"),
				JSON.stringify({ name: "cf-action-cli-cache", private: true }),
			);
		}
		core.info(`Installing ${spec}...`);
		const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
		await exec.exec(
			npmCmd,
			["install", "--no-save", "--no-audit", "--no-fund", spec],
			{ cwd: installDir },
		);
	} else {
		core.info(`Using cached ${spec} from ${installDir}`);
	}

	return {
		binPath: readCfBinFromPackageJson(cachedPkg),
		disableDelegation: Boolean(cfVersion),
	};
}

export function writeSecretsFile(
	tempDir: string,
	secretNames: string[],
	env: NodeJS.ProcessEnv,
): string {
	const missing: string[] = [];
	const secrets: Record<string, string> = {};
	for (const name of secretNames) {
		const value = env[name];
		if (value === undefined) {
			missing.push(name);
		} else {
			secrets[name] = value;
		}
	}
	if (missing.length > 0) {
		throw new Error(
			`Missing environment variable(s) required for secrets: ${missing.join(", ")}. Pass them via the step's env: block.`,
		);
	}
	mkdirSync(tempDir, { recursive: true });
	const filePath = path.join(tempDir, `cf-secrets-${randomUUID()}.json`);
	writeFileSync(filePath, JSON.stringify(secrets), { mode: 0o600 });
	return filePath;
}

export function readOutputEntries(
	outputFile: string,
	stdout: string,
): CfOutputEntry[] {
	const entries: CfOutputEntry[] = [];
	if (existsSync(outputFile)) {
		const raw = readFileSync(outputFile, "utf8");
		for (const line of raw.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed) {
				continue;
			}
			try {
				const parsed: unknown = JSON.parse(trimmed);
				if (
					parsed &&
					typeof parsed === "object" &&
					typeof (parsed as { type?: unknown }).type === "string"
				) {
					entries.push(parsed as CfOutputEntry);
				}
			} catch {
				// Ignore malformed lines.
			}
		}
	}
	if (entries.length === 0) {
		const trimmed = stdout.trim();
		if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
			try {
				const parsed: unknown = JSON.parse(trimmed);
				if (
					parsed &&
					typeof parsed === "object" &&
					typeof (parsed as { type?: unknown }).type === "string"
				) {
					entries.push(parsed as CfOutputEntry);
				}
			} catch {
				// Non-JSON stdout.
			}
		}
	}
	return entries;
}

export function isPreviewNotFound(stdout: string, stderr: string): boolean {
	const combined = `${stdout}\n${stderr}`;
	return /\b404\b|not\s+found|does\s+not\s+exist|\b10007\b/i.test(combined);
}

function toExecEnv(env: NodeJS.ProcessEnv): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined) {
			result[key] = value;
		}
	}
	return result;
}

export async function runCf(options: RunCfOptions): Promise<CfResult> {
	const baseEnv = options.env ?? process.env;
	const args = [...options.args];

	assertNoLegacyWranglerOnly(options.cwd, args);

	const tempDir = getTempRoot(baseEnv);
	const outputFile = path.join(tempDir, `cf-output-${randomUUID()}.ndjson`);
	let secretsFile: string | undefined;

	try {
		if (options.secrets && options.secrets.length > 0) {
			const mode = classifyCommand(args);
			if (!supportsSecretsFile(mode)) {
				throw new Error(
					`The "secrets" input is only supported for deploy, previews deploy, and workers versions create commands (got: cf ${args.join(" ")}).`,
				);
			}
			if (!hasFlag(args, ["--secrets-file"])) {
				secretsFile = writeSecretsFile(tempDir, options.secrets, baseEnv);
				args.push("--secrets-file", secretsFile);
			}
		}

		const { binPath, disableDelegation } = await resolveCfBin(
			options.cwd,
			options.cfVersion,
			baseEnv,
		);

		const execEnv = toExecEnv(baseEnv);
		if (options.apiToken) {
			execEnv.CLOUDFLARE_API_TOKEN = options.apiToken;
		}
		if (options.accountId) {
			execEnv.CLOUDFLARE_ACCOUNT_ID = options.accountId;
		}
		execEnv.CF_OUTPUT_FILE_PATH = outputFile;
		execEnv.WRANGLER_OUTPUT_FILE_PATH = outputFile;
		if (disableDelegation) {
			execEnv.CF_DELEGATION = "1";
		}

		let stdout = "";
		let stderr = "";
		const exitCode = await exec.exec(process.execPath, [binPath, ...args], {
			cwd: options.cwd,
			env: execEnv,
			ignoreReturnCode: true,
			listeners: {
				stdout: (data) => {
					stdout += data.toString();
				},
				stderr: (data) => {
					stderr += data.toString();
				},
			},
		});

		const entries = readOutputEntries(outputFile, stdout);
		return { exitCode, stdout, stderr, entries };
	} finally {
		rmSync(outputFile, { force: true });
		if (secretsFile) {
			rmSync(secretsFile, { force: true });
		}
	}
}
