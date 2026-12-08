import { statSync } from "node:fs";
import path from "node:path";
import * as core from "@actions/core";
import * as github from "@actions/github";
import {
	classifyCommand,
	getFlagValue,
	getPositionalAfter,
	getSubcommandInsertIndex,
	hasFlag,
	insertArgsBeforeDoubleDash,
	isPreviewNotFound,
	maskSecretValue,
	parseSecretsInput,
	runCf,
	splitArgs,
	supportsSecretsFile,
	supportsWorkerFlag,
	type CfOutputEntry,
	type CommandMode,
	type DeployOutputEntry,
	type PreviewOutputEntry,
	type VersionUploadOutputEntry,
} from "./cf";
import {
	buildDeployDashboardUrl,
	buildDeployEnvironmentName,
	buildPreviewDashboardUrl,
	buildPreviewEnvironmentName,
	createGitHubDeployment,
	deactivatePreviewDeployments,
	isProductionMode,
	markPreviewCommentDeleted,
	upsertPreviewComment,
	writeDeploySummary,
	writePreviewDeletedSummary,
	writePreviewSummary,
	writeVersionSummary,
} from "./github";

export interface ActionInputs {
	apiToken: string;
	accountId: string;
	command: string;
	workingDirectory: string;
	cfVersion: string;
	worker: string;
	mode: string;
	previewName: string;
	secrets: string[];
	githubToken: string;
	comment: boolean;
}

export type ExecutionPlan =
	| { skip: true; reason: string; severity?: "notice" | "warning" }
	| {
			skip: false;
			mode: CommandMode;
			cfMode?: string;
			args: string[];
			previewName?: string;
			worker?: string;
			isDryRun: boolean;
	  };

interface EventContext {
	eventName: string;
	actor?: string;
	payload: {
		action?: string;
		pull_request?: {
			number?: number;
			user?: { login?: string | null } | null;
			head?: { repo?: { id?: number; full_name?: string } | null };
		};
		repository?: { id?: number; full_name?: string };
	};
}

export const MAX_COMMAND_OUTPUT_BYTES = 256 * 1024;

export function readInputs(): ActionInputs {
	const commentRaw = core.getInput("comment").trim();
	return {
		apiToken: core.getInput("api-token"),
		accountId: core.getInput("account-id"),
		command: core.getInput("command").trim(),
		workingDirectory: core.getInput("working-directory").trim(),
		cfVersion: core.getInput("cf-version").trim(),
		worker: core.getInput("worker").trim(),
		mode: core.getInput("mode").trim(),
		previewName: core.getInput("preview-name").trim(),
		secrets: parseSecretsInput(core.getInput("secrets")),
		githubToken: core.getInput("github-token"),
		comment: commentRaw === "" ? true : core.getBooleanInput("comment"),
	};
}

export function resolveWorkingDirectory(workingDirectory: string): string {
	const cwd = workingDirectory ? path.resolve(workingDirectory) : process.cwd();
	let stats: ReturnType<typeof statSync>;
	try {
		stats = statSync(cwd);
	} catch {
		throw new Error(
			`Working directory "${workingDirectory || cwd}" does not exist.`,
		);
	}
	if (!stats.isDirectory()) {
		throw new Error(
			`Working directory "${workingDirectory || cwd}" is not a directory.`,
		);
	}
	return cwd;
}

export function truncateOutput(
	value: string,
	maxBytes = MAX_COMMAND_OUTPUT_BYTES,
): { value: string; truncated: boolean } {
	const buf = Buffer.from(value, "utf8");
	if (buf.byteLength <= maxBytes) {
		return { value, truncated: false };
	}
	const prefix = "[output truncated to fit GitHub Actions output limits]\n";
	const prefixBytes = Buffer.byteLength(prefix, "utf8");
	const tailBudget = Math.max(0, maxBytes - prefixBytes);
	let start = buf.byteLength - tailBudget;
	// Advance past any UTF-8 continuation bytes (10xxxxxx) so we never split a
	// multi-byte character into a 3-byte U+FFFD replacement character.
	while (start < buf.byteLength && (buf[start] & 0xc0) === 0x80) {
		start++;
	}
	const tail = buf.subarray(start).toString("utf8");
	return { value: `${prefix}${tail}`, truncated: true };
}

export function validateCliValue(name: string, value: string): string {
	if (!value) {
		return "";
	}
	if (value.startsWith("-") || /[\s\x00-\x1f\x7f]/.test(value)) {
		throw new Error(
			`Invalid "${name}" input "${value}": must not start with "-" or contain whitespace or control characters.`,
		);
	}
	return value;
}

function isForkPullRequest(ctx: EventContext): boolean {
	const headRepoObj = ctx.payload.pull_request?.head?.repo;
	const baseRepoObj = ctx.payload.repository;
	if (headRepoObj === null) {
		return true;
	}
	if (
		typeof headRepoObj?.id === "number" &&
		typeof baseRepoObj?.id === "number"
	) {
		return headRepoObj.id !== baseRepoObj.id;
	}
	if (headRepoObj?.full_name && baseRepoObj?.full_name) {
		return (
			headRepoObj.full_name.toLowerCase() !==
			baseRepoObj.full_name.toLowerCase()
		);
	}
	// Fail closed when repository identity cannot be confirmed on PR events.
	return true;
}

function isDependabotPullRequest(ctx: EventContext): boolean {
	return (
		ctx.actor?.toLowerCase() === "dependabot[bot]" ||
		ctx.payload.pull_request?.user?.login?.toLowerCase() === "dependabot[bot]"
	);
}

export function resolveExecutionPlan(
	inputs: ActionInputs,
	ctx: EventContext,
	env: NodeJS.ProcessEnv = process.env,
): ExecutionPlan {
	const workerInput = validateCliValue("worker", inputs.worker);
	const modeInput = validateCliValue("mode", inputs.mode);
	const previewNameInput = validateCliValue("preview-name", inputs.previewName);
	const isPr =
		ctx.eventName === "pull_request" || ctx.eventName === "pull_request_target";
	const prNumber = ctx.payload.pull_request?.number;
	const isForkPr = isPr && isForkPullRequest(ctx);
	const isDependabotPr = isPr && isDependabotPullRequest(ctx);
	const effectiveToken = inputs.apiToken || env.CLOUDFLARE_API_TOKEN || "";

	if (inputs.command) {
		const args = splitArgs(inputs.command);
		if (args.length === 0) {
			throw new Error("The `command` input cannot be empty.");
		}
		const mode = classifyCommand(args);

		if (
			modeInput &&
			!hasFlag(args, ["--mode", "-m", "--help", "-h", "--version", "-v"])
		) {
			insertArgsBeforeDoubleDash(args, ["--mode", modeInput]);
		}
		if (
			workerInput &&
			supportsWorkerFlag(args) &&
			!hasFlag(args, ["--worker", "--script-name", "--worker-id"])
		) {
			insertArgsBeforeDoubleDash(args, ["--worker", workerInput]);
		}
		if (
			previewNameInput &&
			mode === "preview-deploy" &&
			!hasFlag(args, ["--preview-name"])
		) {
			insertArgsBeforeDoubleDash(args, ["--preview-name", previewNameInput]);
		}
		if (
			previewNameInput &&
			mode === "preview-delete" &&
			!getPositionalAfter(args, 2)
		) {
			args.splice(getSubcommandInsertIndex(args, 2), 0, previewNameInput);
		}

		const previewName =
			mode === "preview-deploy"
				? getFlagValue(args, ["--preview-name"]) ||
					previewNameInput ||
					undefined
				: mode === "preview-delete"
					? getPositionalAfter(args, 2) || previewNameInput || undefined
					: undefined;
		const worker =
			getFlagValue(args, ["--worker", "--script-name", "--worker-id"]) ||
			workerInput ||
			undefined;
		const cfMode = getFlagValue(args, ["--mode", "-m"]) || undefined;

		return {
			skip: false,
			mode,
			cfMode,
			args,
			previewName,
			worker,
			isDryRun: hasFlag(args, ["--dry-run"]),
		};
	}

	if (ctx.eventName === "pull_request_target" && isForkPr) {
		return {
			skip: true,
			severity: "warning",
			reason:
				"Skipping automatic Cloudflare action on fork pull_request_target event to prevent executing untrusted code with repository secrets. Use `pull_request` for previews, or pass an explicit `command` only when running trusted base-branch code.",
		};
	}

	if ((isForkPr || isDependabotPr) && !effectiveToken) {
		return {
			skip: true,
			severity: "notice",
			reason: isForkPr
				? "Skipping Cloudflare deployment on fork pull request because no Cloudflare API token is available."
				: "Skipping Cloudflare deployment on Dependabot pull request because no Cloudflare API token is available.",
		};
	}

	if (isPr && ctx.payload.action === "closed") {
		const previewName =
			previewNameInput || (prNumber ? `pr-${prNumber}` : undefined);
		const args = ["previews", "delete"];
		if (previewName) {
			args.push(previewName);
		}
		args.push("--force");
		if (workerInput) {
			args.push("--worker", workerInput);
		}
		if (modeInput) {
			args.push("--mode", modeInput);
		}
		return {
			skip: false,
			mode: "preview-delete",
			cfMode: modeInput || undefined,
			args,
			previewName,
			worker: workerInput || undefined,
			isDryRun: false,
		};
	}

	if (isPr) {
		const previewName =
			previewNameInput || (prNumber ? `pr-${prNumber}` : undefined);
		const args = ["previews", "deploy"];
		if (previewName) {
			args.push("--preview-name", previewName);
		}
		if (workerInput) {
			args.push("--worker", workerInput);
		}
		if (modeInput) {
			args.push("--mode", modeInput);
		}
		return {
			skip: false,
			mode: "preview-deploy",
			cfMode: modeInput || undefined,
			args,
			previewName,
			worker: workerInput || undefined,
			isDryRun: false,
		};
	}

	const args = ["deploy"];
	if (workerInput) {
		args.push("--worker", workerInput);
	}
	if (modeInput) {
		args.push("--mode", modeInput);
	}
	return {
		skip: false,
		mode: "deploy",
		cfMode: modeInput || undefined,
		args,
		worker: workerInput || undefined,
		isDryRun: false,
	};
}

function findLastEntry<T extends CfOutputEntry>(
	entries: CfOutputEntry[],
	type: T["type"],
): T | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i].type === type) {
			return entries[i] as T;
		}
	}
	return undefined;
}

function setOutputIfPresent(
	name: string,
	value: string | null | undefined,
): void {
	if (value) {
		core.setOutput(name, value);
	}
}

function setBoundedOutput(name: string, value: string): void {
	const { value: bounded, truncated } = truncateOutput(value);
	if (truncated) {
		core.warning(
			`Output "${name}" exceeded ${MAX_COMMAND_OUTPUT_BYTES} bytes and was truncated to avoid exceeding GitHub Actions output limits.`,
		);
	}
	core.setOutput(name, bounded);
}

async function awaitTasks(tasks: Promise<void>[]): Promise<void> {
	const results = await Promise.allSettled(tasks);
	for (const result of results) {
		if (result.status === "rejected") {
			core.warning(
				`Post-deploy GitHub integration failed: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`,
			);
		}
	}
}

export async function run(): Promise<void> {
	try {
		const inputs = readInputs();
		maskSecretValue(inputs.apiToken);
		maskSecretValue(process.env.CLOUDFLARE_API_TOKEN);
		maskSecretValue(inputs.githubToken);
		for (const secretName of inputs.secrets) {
			maskSecretValue(process.env[secretName]);
		}

		const plan = resolveExecutionPlan(inputs, github.context, process.env);

		if (plan.skip) {
			if (plan.severity === "warning") {
				core.warning(plan.reason);
			} else {
				core.notice(plan.reason);
			}
			return;
		}

		const cwd = resolveWorkingDirectory(inputs.workingDirectory);
		const secrets =
			!inputs.command && !supportsSecretsFile(plan.mode)
				? undefined
				: inputs.secrets;

		core.debug(
			JSON.stringify({
				eventName: github.context.eventName,
				mode: plan.mode,
				cfMode: plan.cfMode,
				args: plan.args,
				cwd,
				cfVersion: inputs.cfVersion || "auto",
				isDryRun: plan.isDryRun,
				secretCount: secrets?.length ?? 0,
			}),
		);

		const result = await runCf({
			args: plan.args,
			cwd,
			apiToken: inputs.apiToken || undefined,
			accountId: inputs.accountId || undefined,
			cfVersion: inputs.cfVersion || undefined,
			secrets,
		});

		setBoundedOutput("command-output", result.stdout);
		setBoundedOutput("command-stderr", result.stderr);

		const alreadyDeleted =
			result.exitCode !== 0 &&
			plan.mode === "preview-delete" &&
			isPreviewNotFound(result.stdout, result.stderr);

		if (result.exitCode !== 0 && !alreadyDeleted) {
			throw new Error(
				`cf ${plan.args.join(" ")} failed with exit code ${result.exitCode}.`,
			);
		}

		if (alreadyDeleted) {
			core.info(
				"Worker Preview was not found (already deleted or never deployed); continuing cleanup.",
			);
		}

		const previewEntry = findLastEntry<PreviewOutputEntry>(
			result.entries,
			"preview",
		);
		const deployEntry = findLastEntry<DeployOutputEntry>(
			result.entries,
			"deploy",
		);
		const versionEntry = findLastEntry<VersionUploadOutputEntry>(
			result.entries,
			"version-upload",
		);

		const effectiveAccountId =
			inputs.accountId || process.env.CLOUDFLARE_ACCOUNT_ID || undefined;
		const prNumber = github.context.payload.pull_request?.number as
			| number
			| undefined;

		if (previewEntry) {
			const previewUrl = previewEntry.preview_urls?.[0];
			const previewDeploymentUrl = previewEntry.deployment_urls?.[0];
			const workerName = previewEntry.worker_name || plan.worker;

			setOutputIfPresent("deployment-url", previewUrl);
			setOutputIfPresent("preview-url", previewUrl);
			setOutputIfPresent("preview-deployment-url", previewDeploymentUrl);
			setOutputIfPresent("preview-name", previewEntry.preview_name);
			setOutputIfPresent("preview-id", previewEntry.preview_id);
			setOutputIfPresent("preview-deployment-id", previewEntry.deployment_id);
			setOutputIfPresent("worker-name", workerName);

			if (!plan.isDryRun) {
				const dashboardUrl = buildPreviewDashboardUrl({
					accountId: effectiveAccountId,
					workerName,
					previewSlug: previewEntry.preview_slug,
					deploymentId: previewEntry.deployment_id,
				});
				const tasks: Promise<void>[] = [
					createGitHubDeployment({
						githubToken: inputs.githubToken || undefined,
						environment: buildPreviewEnvironmentName(
							previewEntry.preview_name,
							plan.worker,
							plan.cfMode,
						),
						isProduction: false,
						isTransient: true,
						description: "Cloudflare Worker Preview",
						environmentUrl: previewUrl,
						logUrl: dashboardUrl,
					}),
					writePreviewSummary(
						previewEntry,
						workerName,
						dashboardUrl,
						plan.cfMode,
					),
				];
				if (inputs.comment && prNumber) {
					tasks.push(
						upsertPreviewComment({
							githubToken: inputs.githubToken || undefined,
							prNumber,
							workerName,
							mode: plan.cfMode,
							previewName: previewEntry.preview_name,
							previewUrl,
							deploymentUrl: previewDeploymentUrl,
							dashboardUrl,
						}),
					);
				}
				await awaitTasks(tasks);
			}
			return;
		}

		if (deployEntry) {
			const deploymentUrl = deployEntry.targets?.[0];
			const workerName = deployEntry.worker_name || plan.worker;

			setOutputIfPresent("deployment-url", deploymentUrl);
			setOutputIfPresent("worker-name", workerName);
			setOutputIfPresent("version-id", deployEntry.version_id);

			if (!plan.isDryRun) {
				const dashboardUrl = buildDeployDashboardUrl({
					accountId: effectiveAccountId,
					workerName,
				});
				await awaitTasks([
					createGitHubDeployment({
						githubToken: inputs.githubToken || undefined,
						environment: buildDeployEnvironmentName(plan.worker, plan.cfMode),
						isProduction: isProductionMode(plan.cfMode),
						isTransient: false,
						description: "Cloudflare Worker",
						environmentUrl: deploymentUrl,
						logUrl: dashboardUrl,
					}),
					writeDeploySummary(
						deployEntry,
						workerName,
						dashboardUrl,
						plan.cfMode,
					),
				]);
			}
			return;
		}

		if (versionEntry) {
			const workerName = versionEntry.worker_name || plan.worker;
			setOutputIfPresent("deployment-url", versionEntry.preview_url);
			setOutputIfPresent("worker-name", workerName);
			setOutputIfPresent("version-id", versionEntry.version_id);

			if (!plan.isDryRun) {
				await writeVersionSummary(versionEntry, workerName, plan.cfMode);
			}
			return;
		}

		if (plan.mode === "preview-delete") {
			const workerName = result.resolvedWorker || plan.worker;
			setOutputIfPresent("preview-name", plan.previewName);
			setOutputIfPresent("worker-name", workerName);

			if (plan.previewName && !plan.isDryRun) {
				const tasks: Promise<void>[] = [
					deactivatePreviewDeployments({
						githubToken: inputs.githubToken || undefined,
						previewName: plan.previewName,
						workerName: plan.worker,
						mode: plan.cfMode,
					}),
					writePreviewDeletedSummary({
						previewName: plan.previewName,
						workerName,
						mode: plan.cfMode,
						alreadyDeleted,
					}),
				];
				if (inputs.comment && prNumber) {
					tasks.push(
						markPreviewCommentDeleted({
							githubToken: inputs.githubToken || undefined,
							prNumber,
							workerName,
							allowDefaultWorkerFallback: !plan.worker,
							mode: plan.cfMode,
							previewName: plan.previewName,
						}),
					);
				}
				await awaitTasks(tasks);
			}
		}
	} catch (error) {
		core.setFailed(error instanceof Error ? error.message : String(error));
	}
}
