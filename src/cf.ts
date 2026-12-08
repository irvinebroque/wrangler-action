import { createHash, randomUUID } from "node:crypto";
import {
	accessSync,
	constants as fsConstants,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import * as core from "@actions/core";
import * as exec from "@actions/exec";

export const DEFAULT_CF_VERSION = "^1.0.0-rc.9";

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
	"-m",
	"--profile",
	"--event-code",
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
	resolvedWorker?: string;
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

interface PositionalToken {
	value: string;
	index: number;
	afterDoubleDash: boolean;
}

function getPositionalTokens(args: string[]): PositionalToken[] {
	const tokens: PositionalToken[] = [];
	for (let i = 0; i < args.length; i++) {
		const token = args[i];
		if (token === "--") {
			for (let j = i + 1; j < args.length; j++) {
				tokens.push({ value: args[j], index: j, afterDoubleDash: true });
			}
			break;
		}
		if (token.startsWith("-")) {
			if (!token.includes("=") && VALUE_FLAGS.has(token)) {
				i++;
			}
			continue;
		}
		tokens.push({ value: token, index: i, afterDoubleDash: false });
	}
	return tokens;
}

export function classifyCommand(args: string[]): CommandMode {
	const subcommands = getPositionalTokens(args).filter(
		(token) => !token.afterDoubleDash,
	);
	if (subcommands[0]?.value === "deploy") {
		return "deploy";
	}
	if (
		subcommands[0]?.value === "previews" &&
		subcommands[1]?.value === "deploy"
	) {
		return "preview-deploy";
	}
	if (
		subcommands[0]?.value === "previews" &&
		subcommands[1]?.value === "delete"
	) {
		return "preview-delete";
	}
	if (
		subcommands[0]?.value === "workers" &&
		subcommands[1]?.value === "versions" &&
		subcommands[2]?.value === "create"
	) {
		return "version-upload";
	}
	return "custom";
}

export function supportsWorkerFlag(args: string[]): boolean {
	const subcommands = getPositionalTokens(args).filter(
		(token) => !token.afterDoubleDash,
	);
	return (
		subcommands[0]?.value === "deploy" ||
		subcommands[0]?.value === "workers" ||
		(subcommands[0]?.value === "previews" &&
			(subcommands[1]?.value === "deploy" ||
				subcommands[1]?.value === "delete"))
	);
}

export function supportsSecretsFile(mode: CommandMode): boolean {
	return (
		mode === "deploy" || mode === "preview-deploy" || mode === "version-upload"
	);
}

export function hasFlag(args: string[], names: string[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") {
			break;
		}
		if (names.some((name) => arg === name || arg.startsWith(`${name}=`))) {
			return true;
		}
		if (!arg.includes("=") && VALUE_FLAGS.has(arg)) {
			i++;
		}
	}
	return false;
}

export function getPositionalAfter(
	args: string[],
	subcommandLength: number,
): string | undefined {
	const tokens = getPositionalTokens(args);
	return tokens[subcommandLength]?.value;
}

export function getSubcommandInsertIndex(
	args: string[],
	subcommandLength: number,
): number {
	const subcommands = getPositionalTokens(args).filter(
		(token) => !token.afterDoubleDash,
	);
	const lastSubcommand = subcommands[subcommandLength - 1];
	return lastSubcommand ? lastSubcommand.index + 1 : subcommandLength;
}

export function getFlagValue(
	args: string[],
	names: string[],
): string | undefined {
	let matched: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const token = args[i];
		if (token === "--") {
			break;
		}
		let handled = false;
		for (const name of names) {
			if (token === name) {
				const next = args[i + 1];
				if (next !== undefined && !next.startsWith("-")) {
					matched = next;
					i++;
				} else {
					matched = undefined;
				}
				handled = true;
				break;
			}
			if (token.startsWith(`${name}=`)) {
				const value = token.slice(name.length + 1);
				matched = value && !value.startsWith("-") ? value : undefined;
				handled = true;
				break;
			}
		}
		if (!handled && !token.includes("=") && VALUE_FLAGS.has(token)) {
			i++;
		}
	}
	return matched;
}

/**
 * Existing `cf` CLI releases only accept `--worker` on `cf previews delete`
 * (not `--script-name` or `--worker-id`). Normalize aliases so callers using
 * any Worker flag form work across all `cf` versions.
 */
export function normalizePreviewDeleteWorkerFlags(args: string[]): string[] {
	if (hasFlag(args, ["--worker"])) {
		return [...args];
	}
	const normalized: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const token = args[i];
		if (token === "--") {
			normalized.push(...args.slice(i));
			break;
		}
		if (token === "--script-name" || token === "--worker-id") {
			normalized.push("--worker");
			if (i + 1 < args.length) {
				normalized.push(args[++i]);
			}
			continue;
		}
		if (token.startsWith("--script-name=")) {
			normalized.push(`--worker=${token.slice("--script-name=".length)}`);
			continue;
		}
		if (token.startsWith("--worker-id=")) {
			normalized.push(`--worker=${token.slice("--worker-id=".length)}`);
			continue;
		}
		normalized.push(token);
		if (!token.includes("=") && VALUE_FLAGS.has(token) && i + 1 < args.length) {
			normalized.push(args[++i]);
		}
	}
	return normalized;
}

export function insertArgsBeforeDoubleDash(
	args: string[],
	extra: string[],
): void {
	const doubleDashIndex = args.indexOf("--");
	if (doubleDashIndex >= 0) {
		args.splice(doubleDashIndex, 0, ...extra);
	} else {
		args.push(...extra);
	}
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

export function maskSecretValue(value: string | undefined): void {
	if (!value) {
		return;
	}
	core.setSecret(value);
	// GitHub Actions masks per line, so multiline secrets (e.g. PEM keys) must
	// also register each non-whitespace line (skipping whitespace-only lines so
	// we never register " " and corrupt subsequent job logs).
	if (value.includes("\n") || value.includes("\r")) {
		for (const line of value.split(/\r\n|\r|\n/)) {
			if (line.trim().length > 0) {
				core.setSecret(line);
			}
		}
	}
}

export function packageSpecForVersion(version: string): string {
	const trimmed = version.trim();
	const withoutPrefix = trimmed.startsWith("cf@") ? trimmed.slice(3) : trimmed;
	if (
		!withoutPrefix ||
		withoutPrefix.startsWith("-") ||
		!/^[0-9a-zA-Z~^][0-9a-zA-Z._~^*+-]*$/.test(withoutPrefix)
	) {
		throw new Error(
			`Invalid cf-version "${version}". Specify a semver version, range, or npm dist-tag for the "cf" package (for example: "1", "1.0.0", or "latest").`,
		);
	}
	return `cf@${withoutPrefix}`;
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

const SENSITIVE_NPM_ENV_KEYS = new Set([
	"GITHUB_TOKEN",
	"GH_TOKEN",
	"ACTIONS_RUNTIME_TOKEN",
	"ACTIONS_ID_TOKEN_REQUEST_TOKEN",
	"NPM_TOKEN",
	"NODE_AUTH_TOKEN",
	"GITHUB_ENV",
	"GITHUB_PATH",
	"GITHUB_OUTPUT",
	"GITHUB_STATE",
	"GITHUB_STEP_SUMMARY",
]);

const CF_STRIPPED_ENV_KEYS = new Set([
	"INPUT_GITHUB-TOKEN",
	"INPUT_API-TOKEN",
	"INPUT_ACCOUNT-ID",
	"INPUT_SECRETS",
	"ACTIONS_RUNTIME_TOKEN",
	"ACTIONS_ID_TOKEN_REQUEST_TOKEN",
	"GITHUB_ENV",
	"GITHUB_PATH",
	"GITHUB_OUTPUT",
	"GITHUB_STATE",
	"GITHUB_STEP_SUMMARY",
]);

export function buildNpmInstallEnv(
	env: NodeJS.ProcessEnv,
	secretNames: string[] = [],
): Record<string, string> {
	const blocked = new Set([
		...SENSITIVE_NPM_ENV_KEYS,
		...secretNames.map((name) => name.toUpperCase()),
	]);
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) {
			continue;
		}
		const upper = key.toUpperCase();
		if (
			upper.startsWith("INPUT_") ||
			upper.startsWith("CLOUDFLARE_") ||
			upper.startsWith("NPM_CONFIG_") ||
			blocked.has(upper)
		) {
			continue;
		}
		result[key] = value;
	}
	return result;
}

export function buildCfExecEnv(
	env: NodeJS.ProcessEnv,
	overrides: {
		apiToken?: string;
		accountId?: string;
		outputFile: string;
		disableDelegation?: boolean;
	},
): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) {
			continue;
		}
		if (CF_STRIPPED_ENV_KEYS.has(key.toUpperCase())) {
			continue;
		}
		result[key] = value;
	}
	if (overrides.apiToken) {
		result.CLOUDFLARE_API_TOKEN = overrides.apiToken;
	}
	if (overrides.accountId) {
		result.CLOUDFLARE_ACCOUNT_ID = overrides.accountId;
	}
	result.CF_OUTPUT_FILE_PATH = overrides.outputFile;
	result.WRANGLER_OUTPUT_FILE_PATH = overrides.outputFile;
	if (overrides.disableDelegation) {
		result.CF_DELEGATION = "1";
	}
	return result;
}

function getPathEnvValue(env: NodeJS.ProcessEnv): string {
	for (const [key, value] of Object.entries(env)) {
		if (key.toUpperCase() === "PATH" && value) {
			return value;
		}
	}
	return "";
}

export function resolveNodeBin(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string {
	const pathValue = getPathEnvValue(env);
	const delimiter = platform === "win32" ? ";" : ":";
	const pathApi = platform === "win32" ? path.win32 : path.posix;
	const binaryName = platform === "win32" ? "node.exe" : "node";

	for (const rawEntry of pathValue.split(delimiter)) {
		const dir =
			platform === "win32"
				? rawEntry.trim().replace(/^"+|"+$/g, "")
				: rawEntry.trim();
		if (!dir || !pathApi.isAbsolute(dir)) {
			continue;
		}
		const candidate = pathApi.join(dir, binaryName);
		try {
			if (!statSync(candidate).isFile()) {
				continue;
			}
			if (platform !== "win32") {
				accessSync(candidate, fsConstants.X_OK);
			}
			return candidate;
		} catch {
			// Not present or not executable; try next PATH entry.
		}
	}

	return process.execPath;
}

async function installCfIntoDir(
	targetDir: string,
	spec: string,
	npmEnv: Record<string, string>,
): Promise<void> {
	mkdirSync(targetDir, { recursive: true });
	writeFileSync(
		path.join(targetDir, "package.json"),
		JSON.stringify({ name: "cf-action-cli-cache", private: true }),
	);
	const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
	core.startGroup(`Installing ${spec}`);
	try {
		await exec.exec(
			npmCmd,
			["install", "--no-save", "--no-audit", "--no-fund", "--", spec],
			{ cwd: targetDir, env: npmEnv },
		);
	} finally {
		core.endGroup();
	}
}

export async function resolveCfBin(
	cwd: string,
	cfVersion?: string,
	env: NodeJS.ProcessEnv = process.env,
	secretNames: string[] = [],
): Promise<{
	binPath: string;
	disableDelegation: boolean;
	cleanupDir?: string;
}> {
	if (!cfVersion) {
		const local = resolveLocalCfBin(cwd);
		if (local) {
			core.info(`Using locally installed cf at ${local}`);
			return { binPath: local, disableDelegation: false };
		}
	}

	const spec = packageSpecForVersion(cfVersion || DEFAULT_CF_VERSION);
	const npmEnv = buildNpmInstallEnv(env, secretNames);

	if (!env.RUNNER_TEMP) {
		// Without an ephemeral RUNNER_TEMP (e.g. persistent self-hosted runner or
		// local run), avoid sharing a mutable cache in os.tmpdir() across runs.
		const ephemeralDir = mkdtempSync(path.join(os.tmpdir(), "cf-action-cli-"));
		try {
			await installCfIntoDir(ephemeralDir, spec, npmEnv);
			const pkgPath = path.join(
				ephemeralDir,
				"node_modules",
				"cf",
				"package.json",
			);
			return {
				binPath: readCfBinFromPackageJson(pkgPath),
				disableDelegation: Boolean(cfVersion),
				cleanupDir: ephemeralDir,
			};
		} catch (error) {
			rmSync(ephemeralDir, { recursive: true, force: true });
			throw error;
		}
	}

	const cacheKey = cfCacheDirName(spec);
	const cacheRoot = path.join(env.RUNNER_TEMP, "cf-action-cli");
	const installDir = path.join(cacheRoot, cacheKey);
	const cachedPkg = path.join(installDir, "node_modules", "cf", "package.json");

	if (!existsSync(cachedPkg)) {
		mkdirSync(cacheRoot, { recursive: true });
		const stagingDir = path.join(cacheRoot, `${cacheKey}.tmp-${randomUUID()}`);
		const stagedPkg = path.join(
			stagingDir,
			"node_modules",
			"cf",
			"package.json",
		);
		try {
			await installCfIntoDir(stagingDir, spec, npmEnv);
			try {
				renameSync(stagingDir, installDir);
			} catch {
				// Another step in the same job may have populated installDir first, or
				// a transient file lock (e.g. Windows Defender) may block renameSync.
				if (existsSync(cachedPkg)) {
					try {
						rmSync(stagingDir, { recursive: true, force: true });
					} catch {
						// Best-effort cleanup of unused staging directory.
					}
				} else {
					try {
						rmSync(installDir, { recursive: true, force: true });
						renameSync(stagingDir, installDir);
					} catch {
						// Fall back to executing directly from stagingDir and clean it up
						// after the command finishes.
						return {
							binPath: readCfBinFromPackageJson(stagedPkg),
							disableDelegation: Boolean(cfVersion),
							cleanupDir: stagingDir,
						};
					}
				}
			}
		} catch (error) {
			try {
				rmSync(stagingDir, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup on install failure.
			}
			throw error;
		}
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
			maskSecretValue(value);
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
	writeFileSync(filePath, JSON.stringify(secrets), {
		mode: 0o600,
		flag: "wx",
	});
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
	if (
		/\bERR_MODULE_NOT_FOUND\b|\bENOENT\b|Cannot\s+find\s+(?:module|package)\b/i.test(
			combined,
		)
	) {
		return false;
	}
	return (
		/preview[\s\S]{0,80}\b(?:not\s+found|does\s+not\s+exist)\b/i.test(
			combined,
		) ||
		/\b(?:not\s+found|does\s+not\s+exist)\b[\s\S]{0,80}preview/i.test(
			combined,
		) ||
		/(?:\b(?:http|status|api\s+error|error)\s*[:(]?\s*404(?![0-9a-f-])|\(\s*404\s*\))/i.test(
			combined,
		) ||
		/(?:\b(?:code|error)\s*[:=#]?\s*10007(?![0-9a-f-])|\[\s*code\s*:\s*10007\s*\]|\(\s*10007\s*\))/i.test(
			combined,
		)
	);
}

/**
 * Resolve `worker.name` from the project's `cloudflare.config.ts` using `cf`'s
 * own offline dry-run config loader (`cf workers get --dry-run --quiet`), so
 * `cf previews delete` works without `--worker` even on `cf` versions that
 * require `--worker` explicitly.
 */
export async function resolveWorkerFromConfig(options: {
	binPath: string;
	cwd: string;
	mode?: string;
	env: NodeJS.ProcessEnv;
	secretNames?: string[];
	disableDelegation?: boolean;
}): Promise<{ worker?: string; error?: string }> {
	const probeArgs = [
		options.binPath,
		"workers",
		"get",
		"--dry-run",
		"--quiet",
		...(options.mode ? ["--mode", options.mode] : []),
	];
	const probeEnv: Record<string, string> = {
		...buildNpmInstallEnv(options.env, options.secretNames),
		DO_NOT_TRACK: "1",
	};
	if (options.disableDelegation) {
		probeEnv.CF_DELEGATION = "1";
	}

	const nodeBin = resolveNodeBin(options.env);
	let stdout = "";
	let stderr = "";
	const exitCode = await exec.exec(nodeBin, probeArgs, {
		cwd: options.cwd,
		env: probeEnv,
		ignoreReturnCode: true,
		silent: true,
		listeners: {
			stdout: (data) => {
				stdout += data.toString();
			},
			stderr: (data) => {
				stderr += data.toString();
			},
		},
	});

	if (exitCode !== 0) {
		return {
			error:
				(stderr || stdout).trim() ||
				`cf workers get --dry-run exited with code ${exitCode}.`,
		};
	}

	try {
		const parsed = JSON.parse(stdout.trim()) as {
			pathParams?: { worker?: unknown };
		};
		const worker = parsed?.pathParams?.worker;
		if (typeof worker === "string" && worker.length > 0) {
			return { worker };
		}
	} catch {
		// Fall through to generic error below.
	}

	return {
		error: "cf workers get --dry-run did not return a Worker name.",
	};
}

export async function runCf(options: RunCfOptions): Promise<CfResult> {
	const baseEnv = options.env ?? process.env;
	let args = [...options.args];

	assertNoLegacyWranglerOnly(options.cwd, args);

	const mode = classifyCommand(args);
	if (mode === "preview-delete") {
		args = normalizePreviewDeleteWorkerFlags(args);
	}

	const needsSecretsFile =
		Boolean(options.secrets && options.secrets.length > 0) &&
		!hasFlag(args, ["--secrets-file"]);
	if (options.secrets && options.secrets.length > 0) {
		if (!supportsSecretsFile(mode)) {
			throw new Error(
				`The "secrets" input is only supported for deploy, previews deploy, and workers versions create commands (got: cf ${args.join(" ")}).`,
			);
		}
	}

	const tempDir = getTempRoot(baseEnv);
	const outputFile = path.join(tempDir, `cf-output-${randomUUID()}.ndjson`);
	let secretsFile: string | undefined;
	let cleanupCliDir: string | undefined;

	const safeRemove = (target: string, recursive = false) => {
		try {
			rmSync(target, { recursive, force: true });
		} catch {
			// Best-effort cleanup; never block deleting other temp files or signal handling.
		}
	};

	const cleanupTempFiles = () => {
		// Delete secrets first so a locked output file (e.g. on Windows or SIGINT)
		// can never leave plaintext secrets behind on disk.
		if (secretsFile) {
			safeRemove(secretsFile);
		}
		safeRemove(outputFile);
		if (cleanupCliDir) {
			safeRemove(cleanupCliDir, true);
		}
	};

	const onSignal = (signal: NodeJS.Signals) => {
		cleanupTempFiles();
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		if (process.platform === "win32") {
			process.exit(signal === "SIGINT" ? 130 : 143);
		}
		process.kill(process.pid, signal);
	};

	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	try {
		// Resolve (and if needed, npm-install) cf before writing any secrets file
		// to disk so package lifecycle scripts never see secrets on disk or in env.
		const { binPath, disableDelegation, cleanupDir } = await resolveCfBin(
			options.cwd,
			options.cfVersion,
			baseEnv,
			options.secrets,
		);
		cleanupCliDir = cleanupDir;

		let resolvedWorker: string | undefined;
		let workerResolutionError: string | undefined;
		if (
			mode === "preview-delete" &&
			!hasFlag(args, ["--worker", "--help", "-h"])
		) {
			const probe = await resolveWorkerFromConfig({
				binPath,
				cwd: options.cwd,
				mode: getFlagValue(args, ["--mode", "-m"]),
				env: baseEnv,
				secretNames: options.secrets,
				disableDelegation,
			});
			if (probe.worker) {
				resolvedWorker = probe.worker;
				insertArgsBeforeDoubleDash(args, ["--worker", probe.worker]);
				core.info(
					`Using Worker "${probe.worker}" resolved from cloudflare.config.ts.`,
				);
			} else if (probe.error) {
				workerResolutionError = probe.error;
				core.debug(
					`Could not resolve Worker from cloudflare.config.ts: ${probe.error}`,
				);
			}
		}

		if (needsSecretsFile && options.secrets) {
			secretsFile = writeSecretsFile(tempDir, options.secrets, baseEnv);
			insertArgsBeforeDoubleDash(args, ["--secrets-file", secretsFile]);
		}

		const execEnv = buildCfExecEnv(baseEnv, {
			apiToken: options.apiToken,
			accountId: options.accountId,
			outputFile,
			disableDelegation,
		});

		const nodeBin = resolveNodeBin(baseEnv);
		let stdout = "";
		let stderr = "";
		const exitCode = await exec.exec(nodeBin, [binPath, ...args], {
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

		if (
			exitCode !== 0 &&
			workerResolutionError &&
			/Missing required argument:\s*worker/i.test(`${stdout}\n${stderr}`)
		) {
			core.error(workerResolutionError);
			stderr = `${stderr}${stderr && !stderr.endsWith("\n") ? "\n" : ""}${workerResolutionError}\n`;
		}

		const entries = readOutputEntries(outputFile, stdout);
		return { exitCode, stdout, stderr, entries, resolvedWorker };
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		cleanupTempFiles();
	}
}
