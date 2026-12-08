import * as core from "@actions/core";
import * as github from "@actions/github";
import type {
	DeployOutputEntry,
	PreviewOutputEntry,
	VersionUploadOutputEntry,
} from "./cf";

type Octokit = ReturnType<typeof github.getOctokit>;

function sanitizeMarkerValue(value: string): string {
	return (
		value
			.replace(/[^a-zA-Z0-9._/-]+/g, "-")
			// HTML comments must not contain "--" inside the body.
			.replace(/-{2,}/g, "-")
			.replace(/^-+|-+$/g, "") || "default"
	);
}

function escapeMarkdownCell(value: string): string {
	return value
		.replace(/\r?\n/g, " ")
		.replace(/\|/g, "\\|")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

function formatInlineCode(value: string): string {
	const clean = value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
	const runs = clean.match(/`+/g);
	const fenceLength = runs ? Math.max(...runs.map((r) => r.length)) + 1 : 1;
	const fence = "`".repeat(fenceLength);
	const padded =
		clean.startsWith("`") || clean.endsWith("`") ? ` ${clean} ` : clean;
	return `${fence}${padded}${fence}`;
}

function isHttpUrl(url: string): boolean {
	try {
		const parsed = new URL(url.trim());
		return parsed.protocol === "https:" || parsed.protocol === "http:";
	} catch {
		return false;
	}
}

function escapeMarkdownLinkChars(value: string): string {
	return escapeMarkdownCell(value)
		.replace(/\[/g, "\\[")
		.replace(/\]/g, "\\]")
		.replace(/!/g, "\\!");
}

function formatSafeUrl(url: string): string {
	const trimmed = url.trim();
	if (!isHttpUrl(trimmed)) {
		return formatInlineCode(trimmed);
	}
	return escapeMarkdownLinkChars(trimmed);
}

function formatMarkdownLink(label: string, url: string): string {
	const trimmed = url.trim();
	if (!isHttpUrl(trimmed)) {
		return escapeMarkdownLinkChars(label);
	}
	const safeUrl = trimmed
		.replace(/\(/g, "%28")
		.replace(/\)/g, "%29")
		.replace(/[\s<>]/g, encodeURIComponent);
	return `[${escapeMarkdownLinkChars(label)}](${safeUrl})`;
}

export function buildPreviewEnvironmentName(
	previewName: string,
	workerName?: string,
	mode?: string,
): string {
	const segments = ["preview"];
	if (workerName) {
		segments.push(workerName);
	}
	if (mode) {
		segments.push(mode);
	}
	segments.push(previewName);
	return segments.join("/");
}

export function buildDeployEnvironmentName(
	workerName?: string,
	mode?: string,
): string {
	const base = mode || "production";
	return workerName ? `${base}/${workerName}` : base;
}

export function isProductionMode(mode?: string): boolean {
	return !mode || mode.toLowerCase() === "production";
}

const COMMENT_MARKER_REGEX =
	/<!-- cf-action-preview worker=([a-zA-Z0-9._/-]+)(?: mode=([a-zA-Z0-9._/-]+))? preview=([a-zA-Z0-9._/-]+) -->/g;

function commentMarker(
	workerName: string | undefined,
	previewName: string,
	mode?: string,
): string {
	const safeWorker = sanitizeMarkerValue(workerName || "default");
	const safePreview = sanitizeMarkerValue(previewName);
	if (mode) {
		const safeMode = sanitizeMarkerValue(mode);
		return `<!-- cf-action-preview worker=${safeWorker} mode=${safeMode} preview=${safePreview} -->`;
	}
	return `<!-- cf-action-preview worker=${safeWorker} preview=${safePreview} -->`;
}

function findMatchingMarker(
	body: string,
	params: {
		workerName?: string;
		allowDefaultWorkerFallback?: boolean;
		previewName: string;
		mode?: string;
	},
): string | undefined {
	const safeWorker = params.workerName
		? sanitizeMarkerValue(params.workerName)
		: undefined;
	const safeMode = params.mode ? sanitizeMarkerValue(params.mode) : undefined;
	const safePreview = sanitizeMarkerValue(params.previewName);

	for (const match of body.matchAll(COMMENT_MARKER_REGEX)) {
		const [fullMarker, markerWorker, markerMode, markerPreview] = match;
		if (markerPreview !== safePreview) {
			continue;
		}
		if (
			safeWorker !== undefined &&
			markerWorker !== safeWorker &&
			!(params.allowDefaultWorkerFallback && markerWorker === "default")
		) {
			continue;
		}
		if (safeMode !== undefined) {
			if (markerMode !== safeMode) {
				continue;
			}
		} else if (markerMode !== undefined) {
			continue;
		}
		return fullMarker;
	}
	return undefined;
}

function isBotComment(comment: {
	user?: { type?: string | null; login?: string | null } | null;
}): boolean {
	return (
		comment.user?.type === "Bot" ||
		Boolean(comment.user?.login?.endsWith("[bot]"))
	);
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

function isRateLimitError(error: unknown): boolean {
	if (!error || typeof error !== "object") {
		return false;
	}
	const headers = (
		error as { response?: { headers?: Record<string, unknown> } }
	).response?.headers;
	if (headers && typeof headers === "object") {
		for (const [key, value] of Object.entries(headers)) {
			const lower = key.toLowerCase();
			if (lower === "x-ratelimit-remaining" && String(value) === "0") {
				return true;
			}
			if (lower === "retry-after" && value !== undefined && value !== "") {
				return true;
			}
		}
	}
	const message =
		error instanceof Error
			? error.message
			: typeof (error as { message?: unknown }).message === "string"
				? (error as { message: string }).message
				: "";
	return /rate\s*limit|secondary\s+rate|abuse\s+detection/i.test(message);
}

function isPermissionDeniedError(error: unknown): boolean {
	return getHttpStatus(error) === 403 && !isRateLimitError(error);
}

function getDeployRef(): string {
	const pr = github.context.payload.pull_request as
		| { head?: { sha?: string } }
		| undefined;
	return pr?.head?.sha || github.context.sha || github.context.ref;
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
	isTransient: boolean;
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
			transient_environment: params.isTransient,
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
			environment_url:
				params.environmentUrl && isHttpUrl(params.environmentUrl)
					? params.environmentUrl.trim()
					: undefined,
			log_url:
				params.logUrl && isHttpUrl(params.logUrl)
					? params.logUrl.trim()
					: undefined,
			description: params.description,
			auto_inactive: true,
		});
	} catch (error) {
		if (isPermissionDeniedError(error)) {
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
	workerName?: string;
	mode?: string;
}): Promise<void> {
	if (!params.githubToken) {
		return;
	}
	const environment = buildPreviewEnvironmentName(
		params.previewName,
		params.workerName,
		params.mode,
	);
	const octokit: Octokit = github.getOctokit(params.githubToken);
	const { owner, repo } = github.context.repo;

	try {
		let reachedInactive = false;
		for await (const { data: deployments } of octokit.paginate.iterator(
			octokit.rest.repos.listDeployments,
			{
				owner,
				repo,
				environment,
				per_page: 100,
			},
		)) {
			for (const deployment of deployments) {
				const { data: statuses } =
					await octokit.rest.repos.listDeploymentStatuses({
						owner,
						repo,
						deployment_id: deployment.id,
						per_page: 1,
					});
				if (statuses[0]?.state === "inactive") {
					// listDeployments returns newest-first and auto_inactive marks prior
					// deployments inactive on each new deploy, so older ones are done.
					reachedInactive = true;
					break;
				}
				await octokit.rest.repos.createDeploymentStatus({
					owner,
					repo,
					deployment_id: deployment.id,
					state: "inactive",
					description: "Cloudflare Worker Preview deleted",
				});
			}
			if (reachedInactive) {
				break;
			}
		}
	} catch (error) {
		if (isPermissionDeniedError(error)) {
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
	mode?: string;
	previewName: string;
	previewUrl?: string;
	deploymentUrl?: string;
	dashboardUrl?: string;
	commit?: string;
}): string {
	const rows: string[] = [];
	if (params.workerName) {
		rows.push(`| **Worker** | ${formatInlineCode(params.workerName)} |`);
	}
	if (params.mode) {
		rows.push(`| **Mode** | ${formatInlineCode(params.mode)} |`);
	}
	rows.push(`| **Preview** | ${formatInlineCode(params.previewName)} |`);
	if (params.previewUrl) {
		rows.push(`| **Preview URL** | ${formatSafeUrl(params.previewUrl)} |`);
	}
	if (params.deploymentUrl) {
		rows.push(
			`| **Deployment URL** | ${formatSafeUrl(params.deploymentUrl)} |`,
		);
	}
	if (params.commit) {
		rows.push(`| **Commit** | ${formatInlineCode(params.commit)} |`);
	}
	if (params.dashboardUrl) {
		rows.push(
			`| **Dashboard** | ${formatMarkdownLink("View Preview", params.dashboardUrl)} |`,
		);
	}

	return [
		commentMarker(params.workerName, params.previewName, params.mode),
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
	mode?: string;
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
	const marker = commentMarker(
		params.workerName,
		params.previewName,
		params.mode,
	);
	const body = formatPreviewCommentBody({
		...params,
		commit: shortCommit(),
	});

	try {
		const matchingIds: number[] = [];
		for await (const { data: comments } of octokit.paginate.iterator(
			octokit.rest.issues.listComments,
			{
				owner,
				repo,
				issue_number: params.prNumber,
				per_page: 100,
			},
		)) {
			for (const c of comments) {
				if (isBotComment(c) && c.body?.includes(marker)) {
					matchingIds.push(c.id);
				}
			}
		}

		let updated = false;
		for (const commentId of matchingIds) {
			try {
				await octokit.rest.issues.updateComment({
					owner,
					repo,
					comment_id: commentId,
					body,
				});
				updated = true;
				break;
			} catch (error) {
				if (isPermissionDeniedError(error)) {
					core.info(
						`Skipping PR preview comment update for comment ${commentId}: token cannot edit this comment.`,
					);
					continue;
				}
				throw error;
			}
		}

		if (!updated) {
			await octokit.rest.issues.createComment({
				owner,
				repo,
				issue_number: params.prNumber,
				body,
			});
		}
	} catch (error) {
		if (isPermissionDeniedError(error)) {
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
	allowDefaultWorkerFallback?: boolean;
	mode?: string;
	previewName: string;
}): Promise<void> {
	if (!params.githubToken || !params.prNumber) {
		return;
	}
	const octokit: Octokit = github.getOctokit(params.githubToken);
	const { owner, repo } = github.context.repo;

	try {
		const matching: Array<{ id: number; marker: string }> = [];
		for await (const { data: comments } of octokit.paginate.iterator(
			octokit.rest.issues.listComments,
			{
				owner,
				repo,
				issue_number: params.prNumber,
				per_page: 100,
			},
		)) {
			for (const c of comments) {
				if (!c.body || !isBotComment(c)) {
					continue;
				}
				const marker = findMatchingMarker(c.body, {
					workerName: params.workerName,
					allowDefaultWorkerFallback: params.allowDefaultWorkerFallback,
					previewName: params.previewName,
					mode: params.mode,
				});
				if (marker) {
					matching.push({ id: c.id, marker });
				}
			}
		}

		for (const comment of matching) {
			const deletedMessage = params.mode
				? `Preview ${formatInlineCode(params.previewName)} (mode ${formatInlineCode(params.mode)}) has been deleted.`
				: `Preview ${formatInlineCode(params.previewName)} has been deleted.`;
			const body = [
				comment.marker,
				"## Cloudflare Worker Preview",
				"",
				deletedMessage,
			].join("\n");
			try {
				await octokit.rest.issues.updateComment({
					owner,
					repo,
					comment_id: comment.id,
					body,
				});
			} catch (error) {
				if (isPermissionDeniedError(error)) {
					core.info(
						`Skipping PR preview comment cleanup for comment ${comment.id}: token cannot edit this comment.`,
					);
					continue;
				}
				throw error;
			}
		}
	} catch (error) {
		if (isPermissionDeniedError(error)) {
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
	if (!process.env.GITHUB_STEP_SUMMARY) {
		return;
	}
	try {
		const lines = [
			`## ${heading}`,
			"",
			"| | |",
			"| --- | --- |",
			...rows.map(
				([label, value]) => `| **${escapeMarkdownCell(label)}** | ${value} |`,
			),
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
	mode?: string,
): Promise<void> {
	const rows: [string, string][] = [];
	const resolvedWorker = entry.worker_name || workerName;
	if (resolvedWorker) {
		rows.push(["Worker", formatInlineCode(resolvedWorker)]);
	}
	if (mode) {
		rows.push(["Mode", formatInlineCode(mode)]);
	}
	rows.push(["Preview", formatInlineCode(entry.preview_name)]);
	if (entry.preview_urls?.[0]) {
		rows.push(["Preview URL", formatSafeUrl(entry.preview_urls[0])]);
	}
	if (entry.deployment_urls?.[0]) {
		rows.push(["Deployment URL", formatSafeUrl(entry.deployment_urls[0])]);
	}
	if (dashboardUrl) {
		rows.push(["Dashboard", formatMarkdownLink("View Preview", dashboardUrl)]);
	}
	await writeSummaryTable("Cloudflare Worker Preview", rows);
}

export async function writeDeploySummary(
	entry: DeployOutputEntry,
	workerName?: string,
	dashboardUrl?: string,
	mode?: string,
): Promise<void> {
	const rows: [string, string][] = [];
	const resolvedWorker = entry.worker_name || workerName;
	if (resolvedWorker) {
		rows.push(["Worker", formatInlineCode(resolvedWorker)]);
	}
	if (mode) {
		rows.push(["Mode", formatInlineCode(mode)]);
	}
	if (entry.targets && entry.targets.length > 0) {
		rows.push(["URL", entry.targets.map(formatSafeUrl).join("<br>")]);
	}
	if (entry.version_id) {
		rows.push(["Version ID", formatInlineCode(entry.version_id)]);
	}
	if (dashboardUrl) {
		rows.push([
			"Dashboard",
			formatMarkdownLink("View Deployments", dashboardUrl),
		]);
	}
	await writeSummaryTable("Cloudflare Worker Deployment", rows);
}

export async function writeVersionSummary(
	entry: VersionUploadOutputEntry,
	workerName?: string,
	mode?: string,
): Promise<void> {
	const rows: [string, string][] = [];
	const resolvedWorker = entry.worker_name || workerName;
	if (resolvedWorker) {
		rows.push(["Worker", formatInlineCode(resolvedWorker)]);
	}
	if (mode) {
		rows.push(["Mode", formatInlineCode(mode)]);
	}
	if (entry.version_id) {
		rows.push(["Version ID", formatInlineCode(entry.version_id)]);
	}
	if (entry.preview_url) {
		rows.push(["Preview URL", formatSafeUrl(entry.preview_url)]);
	}
	await writeSummaryTable("Cloudflare Worker Version Upload", rows);
}

export async function writePreviewDeletedSummary(params: {
	previewName: string;
	workerName?: string;
	mode?: string;
	alreadyDeleted: boolean;
}): Promise<void> {
	const rows: [string, string][] = [];
	if (params.workerName) {
		rows.push(["Worker", formatInlineCode(params.workerName)]);
	}
	if (params.mode) {
		rows.push(["Mode", formatInlineCode(params.mode)]);
	}
	rows.push(["Preview", formatInlineCode(params.previewName)]);
	rows.push(["Status", params.alreadyDeleted ? "Already deleted" : "Deleted"]);
	await writeSummaryTable("Cloudflare Worker Preview Cleanup", rows);
}
