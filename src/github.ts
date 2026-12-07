import * as core from "@actions/core";
import * as github from "@actions/github";
import type {
	DeployOutputEntry,
	PreviewOutputEntry,
	VersionUploadOutputEntry,
} from "./cf";

type Octokit = ReturnType<typeof github.getOctokit>;

function commentMarker(
	workerName: string | undefined,
	previewName: string,
): string {
	return `<!-- cf-action-preview worker=${workerName || "default"} preview=${previewName} -->`;
}

function getHttpStatus(error: unknown): number | undefined {
	if (error && typeof error === "object" && "status" in error) {
		const status = (error as { status?: unknown }).status;
		if (typeof status === "number") {
			return status;
		}
	}
	return undefined;
}

function getDeployRef(): string {
	const pr = github.context.payload.pull_request as
		| { head?: { sha?: string } }
		| undefined;
	return (
		pr?.head?.sha ||
		process.env.GITHUB_HEAD_REF ||
		github.context.sha ||
		github.context.ref
	);
}

function shortCommit(): string | undefined {
	const sha = getDeployRef();
	return /^[0-9a-f]{7,}$/i.test(sha) ? sha.slice(0, 7) : undefined;
}

export function buildPreviewDashboardUrl(params: {
	accountId?: string;
	workerName?: string | null;
	previewSlug?: string;
	deploymentId?: string;
}): string | undefined {
	const { accountId, workerName, previewSlug, deploymentId } = params;
	if (!accountId || !workerName || !previewSlug || !deploymentId) {
		return undefined;
	}
	return `https://dash.cloudflare.com/${encodeURIComponent(accountId)}/workers/services/view/${encodeURIComponent(workerName)}/production/previews/${encodeURIComponent(previewSlug)}/deployments/${encodeURIComponent(deploymentId)}`;
}

export function buildDeployDashboardUrl(params: {
	accountId?: string;
	workerName?: string | null;
}): string | undefined {
	const { accountId, workerName } = params;
	if (!accountId || !workerName) {
		return undefined;
	}
	return `https://dash.cloudflare.com/${encodeURIComponent(accountId)}/workers/services/view/${encodeURIComponent(workerName)}/production/deployments`;
}

export async function createGitHubDeployment(params: {
	githubToken?: string;
	environment: string;
	isProduction: boolean;
	description: string;
	environmentUrl?: string;
	logUrl?: string;
}): Promise<void> {
	if (!params.githubToken) {
		return;
	}
	const octokit: Octokit = github.getOctokit(params.githubToken);
	const { owner, repo } = github.context.repo;

	try {
		const deployment = await octokit.rest.repos.createDeployment({
			owner,
			repo,
			ref: getDeployRef(),
			auto_merge: false,
			required_contexts: [],
			environment: params.environment,
			production_environment: params.isProduction,
			transient_environment: !params.isProduction,
			description: params.description,
		});

		if (deployment.status !== 201 || !("id" in deployment.data)) {
			core.info(
				`GitHub Deployment was not created for ${params.environment} (status ${deployment.status}).`,
			);
			return;
		}

		await octokit.rest.repos.createDeploymentStatus({
			owner,
			repo,
			deployment_id: deployment.data.id,
			state: "success",
			environment: params.environment,
			environment_url: params.environmentUrl,
			log_url: params.logUrl,
			description: params.description,
			auto_inactive: true,
		});
	} catch (error) {
		if (getHttpStatus(error) === 403) {
			core.info(
				`Skipping GitHub Deployment for "${params.environment}": token lacks deployments: write permission.`,
			);
			return;
		}
		core.warning(
			`Failed to create GitHub Deployment for "${params.environment}": ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export async function deactivatePreviewDeployments(params: {
	githubToken?: string;
	previewName: string;
}): Promise<void> {
	if (!params.githubToken) {
		return;
	}
	const environment = `preview/${params.previewName}`;
	const octokit: Octokit = github.getOctokit(params.githubToken);
	const { owner, repo } = github.context.repo;

	try {
		const { data: deployments } = await octokit.rest.repos.listDeployments({
			owner,
			repo,
			environment,
			per_page: 20,
		});

		for (const deployment of deployments) {
			await octokit.rest.repos.createDeploymentStatus({
				owner,
				repo,
				deployment_id: deployment.id,
				state: "inactive",
				description: "Cloudflare Worker Preview deleted",
			});
		}
	} catch (error) {
		if (getHttpStatus(error) === 403) {
			core.info(
				`Skipping GitHub Deployment deactivation for "${environment}": token lacks deployments: write permission.`,
			);
			return;
		}
		core.warning(
			`Failed to deactivate GitHub Deployments for "${environment}": ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function formatPreviewCommentBody(params: {
	workerName?: string;
	previewName: string;
	previewUrl?: string;
	deploymentUrl?: string;
	dashboardUrl?: string;
	commit?: string;
}): string {
	const rows: string[] = [];
	if (params.workerName) {
		rows.push(`| **Worker** | \`${params.workerName}\` |`);
	}
	rows.push(`| **Preview** | \`${params.previewName}\` |`);
	if (params.previewUrl) {
		rows.push(`| **Preview URL** | ${params.previewUrl} |`);
	}
	if (params.deploymentUrl) {
		rows.push(`| **Deployment URL** | ${params.deploymentUrl} |`);
	}
	if (params.commit) {
		rows.push(`| **Commit** | \`${params.commit}\` |`);
	}
	if (params.dashboardUrl) {
		rows.push(`| **Dashboard** | [View Preview](${params.dashboardUrl}) |`);
	}

	return [
		commentMarker(params.workerName, params.previewName),
		"## Cloudflare Worker Preview",
		"",
		"| | |",
		"| --- | --- |",
		...rows,
	].join("\n");
}

export async function upsertPreviewComment(params: {
	githubToken?: string;
	prNumber?: number;
	workerName?: string;
	previewName: string;
	previewUrl?: string;
	deploymentUrl?: string;
	dashboardUrl?: string;
}): Promise<void> {
	if (!params.githubToken || !params.prNumber) {
		return;
	}
	const octokit: Octokit = github.getOctokit(params.githubToken);
	const { owner, repo } = github.context.repo;
	const marker = commentMarker(params.workerName, params.previewName);
	const body = formatPreviewCommentBody({
		...params,
		commit: shortCommit(),
	});

	try {
		const { data: comments } = await octokit.rest.issues.listComments({
			owner,
			repo,
			issue_number: params.prNumber,
			per_page: 100,
		});
		const existing = comments.find((c) => c.body?.includes(marker));

		if (existing) {
			await octokit.rest.issues.updateComment({
				owner,
				repo,
				comment_id: existing.id,
				body,
			});
		} else {
			await octokit.rest.issues.createComment({
				owner,
				repo,
				issue_number: params.prNumber,
				body,
			});
		}
	} catch (error) {
		if (getHttpStatus(error) === 403) {
			core.info(
				"Skipping PR preview comment: token lacks pull-requests: write permission.",
			);
			return;
		}
		core.warning(
			`Failed to post PR preview comment: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export async function markPreviewCommentDeleted(params: {
	githubToken?: string;
	prNumber?: number;
	workerName?: string;
	previewName: string;
}): Promise<void> {
	if (!params.githubToken || !params.prNumber) {
		return;
	}
	const octokit: Octokit = github.getOctokit(params.githubToken);
	const { owner, repo } = github.context.repo;

	try {
		const { data: comments } = await octokit.rest.issues.listComments({
			owner,
			repo,
			issue_number: params.prNumber,
			per_page: 100,
		});
		const matching = comments.filter((c) => {
			if (!c.body) {
				return false;
			}
			if (params.workerName) {
				return c.body.includes(
					commentMarker(params.workerName, params.previewName),
				);
			}
			return (
				c.body.includes("<!-- cf-action-preview ") &&
				c.body.includes(` preview=${params.previewName} -->`)
			);
		});

		for (const comment of matching) {
			const markerMatch = comment.body?.match(
				/<!-- cf-action-preview [^>]+ -->/,
			);
			const marker =
				markerMatch?.[0] ??
				commentMarker(params.workerName, params.previewName);
			const body = [
				marker,
				"## Cloudflare Worker Preview",
				"",
				`Preview \`${params.previewName}\` has been deleted.`,
			].join("\n");
			await octokit.rest.issues.updateComment({
				owner,
				repo,
				comment_id: comment.id,
				body,
			});
		}
	} catch (error) {
		if (getHttpStatus(error) === 403) {
			core.info(
				"Skipping PR preview comment cleanup: token lacks pull-requests: write permission.",
			);
			return;
		}
		core.warning(
			`Failed to update PR preview comment after deletion: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

async function writeSummaryTable(
	heading: string,
	rows: [string, string][],
): Promise<void> {
	try {
		const lines = [
			`## ${heading}`,
			"",
			"| | |",
			"| --- | --- |",
			...rows.map(([label, value]) => `| **${label}** | ${value} |`),
			"",
		];
		await core.summary.addRaw(lines.join("\n")).write();
	} catch (error) {
		core.warning(
			`Failed to write job summary: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export async function writePreviewSummary(
	entry: PreviewOutputEntry,
	workerName?: string,
	dashboardUrl?: string,
): Promise<void> {
	const rows: [string, string][] = [];
	const resolvedWorker = entry.worker_name || workerName;
	if (resolvedWorker) {
		rows.push(["Worker", `\`${resolvedWorker}\``]);
	}
	rows.push(["Preview", `\`${entry.preview_name}\``]);
	if (entry.preview_urls?.[0]) {
		rows.push(["Preview URL", entry.preview_urls[0]]);
	}
	if (entry.deployment_urls?.[0]) {
		rows.push(["Deployment URL", entry.deployment_urls[0]]);
	}
	if (dashboardUrl) {
		rows.push(["Dashboard", `[View Preview](${dashboardUrl})`]);
	}
	await writeSummaryTable("Cloudflare Worker Preview", rows);
}

export async function writeDeploySummary(
	entry: DeployOutputEntry,
	workerName?: string,
	dashboardUrl?: string,
): Promise<void> {
	const rows: [string, string][] = [];
	const resolvedWorker = entry.worker_name || workerName;
	if (resolvedWorker) {
		rows.push(["Worker", `\`${resolvedWorker}\``]);
	}
	if (entry.targets && entry.targets.length > 0) {
		rows.push(["URL", entry.targets.join("<br>")]);
	}
	if (entry.version_id) {
		rows.push(["Version ID", `\`${entry.version_id}\``]);
	}
	if (dashboardUrl) {
		rows.push(["Dashboard", `[View Deployments](${dashboardUrl})`]);
	}
	await writeSummaryTable("Cloudflare Worker Deployment", rows);
}

export async function writeVersionSummary(
	entry: VersionUploadOutputEntry,
	workerName?: string,
): Promise<void> {
	const rows: [string, string][] = [];
	const resolvedWorker = entry.worker_name || workerName;
	if (resolvedWorker) {
		rows.push(["Worker", `\`${resolvedWorker}\``]);
	}
	if (entry.version_id) {
		rows.push(["Version ID", `\`${entry.version_id}\``]);
	}
	if (entry.preview_url) {
		rows.push(["Preview URL", entry.preview_url]);
	}
	await writeSummaryTable("Cloudflare Worker Version Upload", rows);
}

export async function writePreviewDeletedSummary(params: {
	previewName: string;
	workerName?: string;
	alreadyDeleted: boolean;
}): Promise<void> {
	const rows: [string, string][] = [];
	if (params.workerName) {
		rows.push(["Worker", `\`${params.workerName}\``]);
	}
	rows.push(["Preview", `\`${params.previewName}\``]);
	rows.push(["Status", params.alreadyDeleted ? "Already deleted" : "Deleted"]);
	await writeSummaryTable("Cloudflare Worker Preview Cleanup", rows);
}
