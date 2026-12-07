import { statSync } from "node:fs";
import path from "node:path";
import * as core from "@actions/core";
import * as github from "@actions/github";
import {
	classifyCommand,
	getFlagValue,
	getPositionalAfter,
	hasFlag,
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
	buildPreviewDashboardUrl,
	buildPreviewEnvironmentName,
	buildProductionEnvironmentName,
	createGitHubDeployment,
	deactivatePreviewDeployments,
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
			args: string[];
			previewName?: string;
			worker?: string;
			isDryRun: boolean;
	  };

interface EventContext {
	eventName: string;
	payload: {
		action?: string;
		pull_request?: {
			number?: number;
			head?: { repo?: { full_name?: string } | null };
		};
		repository?: { full_name?: string };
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
	const tail = buf.subarray(buf.byteLength - tailBudget).toString("utf8");
	return { value: `${prefix}${tail}`, truncated: true };
}

export function resolveExecutionPlan(
	inputs: ActionInputs,
	ctx: EventContext,
	env: NodeJS.ProcessEnv = process.env,
): ExecutionPlan {
	const isPr =
		ctx.eventName === "pull_request" || ctx.eventName === "pull_request_target";
	const prNumber = ctx.payload.pull_request?.number;
	const headRepoObj = ctx.payload.pull_request?.head?.repo;
	const headRepo = headRepoObj?.full_name;
	const baseRepo = ctx.payload.repository?.full_name;
	const isDeletedForkPr = isPr && headRepoObj === null;
	const isForkPr =
		isDeletedForkPr ||
		(isPr && Boolean(headRepo) && Boolean(baseRepo) && headRepo !== baseRepo);
	const effectiveToken = inputs.apiToken || env.CLOUDFLARE_API_TOKEN || "";

	if (inputs.command) {
		const args = splitArgs(inputs.command);
		if (args.length === 0) {
			throw new Error("The `command` input cannot be empty.");
		}
		const mode = classifyCommand(args);

		if (
			inputs.worker &&
			supportsWorkerFlag(args) &&
			!hasFlag(args, ["--worker", "--script-name", "--worker-id"])
		) {
			args.push("--worker", inputs.worker);
		}
		if (
			inputs.previewName &&
			mode === "preview-deploy" &&
			!hasFlag(args, ["--preview-name"])
		) {
			args.push("--preview-name", inputs.previewName);
		}
		if (
			inputs.previewName &&
			mode === "preview-delete" &&
			!getPositionalAfter(args, 2)
		) {
			args.splice(2, 0, inputs.previewName);
		}

		const previewName =
			mode === "preview-deploy"
				? getFlagValue(args, ["--preview-name"]) ||
					inputs.previewName ||
					undefined
				: mode === "preview-delete"
					? getPositionalAfter(args, 2) || inputs.previewName || undefined
					: undefined;
		const worker =
			getFlagValue(args, ["--worker", "--script-name", "--worker-id"]) ||
			inputs.worker ||
			undefined;

		return {
			skip: false,
			mode,
			args,
			previewName,
			worker,
			isDryRun: hasFlag(args, ["--dry-run"]),
		};
	}

	if (
		ctx.eventName === "pull_request_target" &&
		isForkPr &&
		ctx.payload.action !== "closed"
	) {
		return {
			skip: true,
			severity: "warning",
			reason:
				"Skipping automatic Cloudflare deployment on fork pull_request_target event to prevent executing untrusted code with repository secrets. Use `pull_request` for previews, or pass an explicit `command` only when running trusted base-branch code.",
		};
	}

	if (isForkPr && !effectiveToken) {
		return {
			skip: true,
			severity: "notice",
			reason:
				"Skipping Cloudflare deployment on fork pull request because no Cloudflare API token is available.",
		};
	}

	if (isPr && ctx.payload.action === "closed") {
		const previewName =
			inputs.previewName || (prNumber ? `pr-${prNumber}` : undefined);
		const args = ["previews", "delete"];
		if (previewName) {
			args.push(previewName);
		}
		args.push("--force");
		if (inputs.worker) {
			args.push("--worker", inputs.worker);
		}
		return {
			skip: false,
			mode: "preview-delete",
			args,
			previewName,
			worker: inputs.worker || undefined,
			isDryRun: false,
		};
	}

	if (isPr) {
		const previewName =
			inputs.previewName || (prNumber ? `pr-${prNumber}` : undefined);
		const args = ["previews", "deploy"];
		if (previewName) {
			args.push("--preview-name", previewName);
		}
		if (inputs.worker) {
			args.push("--worker", inputs.worker);
		}
		return {
			skip: false,
			mode: "preview-deploy",
			args,
			previewName,
			worker: inputs.worker || undefined,
			isDryRun: false,
		};
	}

	const args = ["deploy"];
	if (inputs.worker) {
		args.push("--worker", inputs.worker);
	}
	return {
		skip: false,
		mode: "deploy",
		args,
		worker: inputs.worker || undefined,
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
						),
						isProduction: false,
						description: "Cloudflare Worker Preview",
						environmentUrl: previewUrl,
						logUrl: dashboardUrl,
					}),
					writePreviewSummary(previewEntry, workerName, dashboardUrl),
				];
				if (inputs.comment && prNumber) {
					tasks.push(
						upsertPreviewComment({
							githubToken: inputs.githubToken || undefined,
							prNumber,
							workerName,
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
						environment: buildProductionEnvironmentName(plan.worker),
						isProduction: true,
						description: "Cloudflare Worker",
						environmentUrl: deploymentUrl,
						logUrl: dashboardUrl,
					}),
					writeDeploySummary(deployEntry, workerName, dashboardUrl),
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
				await writeVersionSummary(versionEntry, workerName);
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
					}),
					writePreviewDeletedSummary({
						previewName: plan.previewName,
						workerName,
						alreadyDeleted,
					}),
				];
				if (inputs.comment && prNumber) {
					tasks.push(
						markPreviewCommentDeleted({
							githubToken: inputs.githubToken || undefined,
							prNumber,
							workerName: plan.worker,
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

if (!process.env.VITEST) {
	void run();
}
