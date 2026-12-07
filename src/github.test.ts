import * as core from "@actions/core";
import * as github from "@actions/github";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	buildDeployDashboardUrl,
	buildPreviewDashboardUrl,
	createGitHubDeployment,
	deactivatePreviewDeployments,
	formatPreviewCommentBody,
	markPreviewCommentDeleted,
	upsertPreviewComment,
	writeDeploySummary,
	writePreviewDeletedSummary,
	writePreviewSummary,
} from "./github";

vi.mock("@actions/core", () => ({
	info: vi.fn(),
	warning: vi.fn(),
	summary: {
		addRaw: vi.fn(),
		write: vi.fn(),
	},
}));

vi.mock("@actions/github", () => ({
	context: {
		repo: { owner: "cloudflare", repo: "demo-worker" },
		sha: "1234567890abcdef",
		ref: "refs/heads/main",
		payload: {
			pull_request: {
				number: 42,
				head: { sha: "abcdef1234567890" },
			},
		},
	},
	getOctokit: vi.fn(),
}));

function makeMockOctokit() {
	return {
		rest: {
			repos: {
				createDeployment: vi.fn(),
				createDeploymentStatus: vi.fn(),
				listDeployments: vi.fn(),
			},
			issues: {
				listComments: vi.fn(),
				createComment: vi.fn(),
				updateComment: vi.fn(),
			},
		},
	};
}

describe("github helpers", () => {
	let octokit: ReturnType<typeof makeMockOctokit>;

	beforeEach(() => {
		vi.clearAllMocks();
		octokit = makeMockOctokit();
		vi.mocked(github.getOctokit).mockReturnValue(
			octokit as unknown as ReturnType<typeof github.getOctokit>,
		);
		vi.mocked(core.summary.addRaw).mockReturnValue(core.summary);
		vi.mocked(core.summary.write).mockResolvedValue(core.summary);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("builds Cloudflare Dashboard URLs only when required fields exist", () => {
		expect(
			buildPreviewDashboardUrl({
				accountId: "acct-1",
				workerName: "api",
				previewSlug: "pr-42",
				deploymentId: "dep-9",
			}),
		).toBe(
			"https://dash.cloudflare.com/acct-1/workers/services/view/api/production/previews/pr-42/deployments/dep-9",
		);
		expect(buildPreviewDashboardUrl({ accountId: "acct-1" })).toBeUndefined();
		expect(
			buildDeployDashboardUrl({ accountId: "acct-1", workerName: "api" }),
		).toBe(
			"https://dash.cloudflare.com/acct-1/workers/services/view/api/production/deployments",
		);
	});

	it("creates a preview GitHub Deployment with preview/<name> environment", async () => {
		octokit.rest.repos.createDeployment.mockResolvedValue({
			status: 201,
			data: { id: 99 },
		});
		octokit.rest.repos.createDeploymentStatus.mockResolvedValue({});

		await createGitHubDeployment({
			githubToken: "gh-token",
			environment: "preview/pr-42",
			isProduction: false,
			description: "Cloudflare Worker Preview",
			environmentUrl: "https://pr-42.api.workers.dev",
			logUrl: "https://dash.cloudflare.com/log",
		});

		expect(octokit.rest.repos.createDeployment).toHaveBeenCalledWith(
			expect.objectContaining({
				owner: "cloudflare",
				repo: "demo-worker",
				ref: "abcdef1234567890",
				environment: "preview/pr-42",
				production_environment: false,
				transient_environment: true,
			}),
		);
		expect(octokit.rest.repos.createDeploymentStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				deployment_id: 99,
				state: "success",
				environment: "preview/pr-42",
				environment_url: "https://pr-42.api.workers.dev",
				log_url: "https://dash.cloudflare.com/log",
				auto_inactive: true,
			}),
		);
	});

	it("handles 403 gracefully when creating a GitHub Deployment", async () => {
		octokit.rest.repos.createDeployment.mockRejectedValue(
			Object.assign(new Error("Resource not accessible by integration"), {
				status: 403,
			}),
		);

		await expect(
			createGitHubDeployment({
				githubToken: "gh-token",
				environment: "production",
				isProduction: true,
				description: "Cloudflare Worker",
			}),
		).resolves.toBeUndefined();

		expect(core.info).toHaveBeenCalledWith(
			expect.stringContaining("deployments: write"),
		);
		expect(core.warning).not.toHaveBeenCalled();
	});

	it("deactivates preview deployments on PR close", async () => {
		octokit.rest.repos.listDeployments.mockResolvedValue({
			data: [{ id: 10 }, { id: 11 }],
		});
		octokit.rest.repos.createDeploymentStatus.mockResolvedValue({});

		await deactivatePreviewDeployments({
			githubToken: "gh-token",
			previewName: "pr-42",
		});

		expect(octokit.rest.repos.listDeployments).toHaveBeenCalledWith(
			expect.objectContaining({ environment: "preview/pr-42" }),
		);
		expect(octokit.rest.repos.createDeploymentStatus).toHaveBeenCalledTimes(2);
		expect(octokit.rest.repos.createDeploymentStatus).toHaveBeenCalledWith(
			expect.objectContaining({ deployment_id: 10, state: "inactive" }),
		);
	});

	it("creates and updates sticky PR comments scoped per worker", async () => {
		octokit.rest.issues.listComments.mockResolvedValueOnce({ data: [] });
		octokit.rest.issues.createComment.mockResolvedValue({});

		await upsertPreviewComment({
			githubToken: "gh-token",
			prNumber: 42,
			workerName: "api",
			previewName: "pr-42",
			previewUrl: "https://pr-42.api.workers.dev",
			deploymentUrl: "https://dep.api.workers.dev",
		});

		expect(octokit.rest.issues.createComment).toHaveBeenCalledWith(
			expect.objectContaining({
				issue_number: 42,
				body: expect.stringContaining(
					"<!-- cf-action-preview worker=api preview=pr-42 -->",
				),
			}),
		);

		// Second call updates existing comment for "api", ignoring another worker's comment.
		octokit.rest.issues.listComments.mockResolvedValueOnce({
			data: [
				{
					id: 1,
					body: "<!-- cf-action-preview worker=web preview=pr-42 -->\nweb",
				},
				{
					id: 2,
					body: "<!-- cf-action-preview worker=api preview=pr-42 -->\nold",
				},
			],
		});
		octokit.rest.issues.updateComment.mockResolvedValue({});

		await upsertPreviewComment({
			githubToken: "gh-token",
			prNumber: 42,
			workerName: "api",
			previewName: "pr-42",
			previewUrl: "https://pr-42.api.workers.dev",
		});

		expect(octokit.rest.issues.updateComment).toHaveBeenCalledWith(
			expect.objectContaining({
				comment_id: 2,
				body: expect.stringContaining("https://pr-42.api.workers.dev"),
			}),
		);
	});

	it("updates matching sticky PR comments on deletion without creating new ones", async () => {
		octokit.rest.issues.listComments.mockResolvedValueOnce({
			data: [
				{
					id: 7,
					body: formatPreviewCommentBody({
						workerName: "api",
						previewName: "pr-42",
						previewUrl: "https://pr-42.api.workers.dev",
					}),
				},
			],
		});
		octokit.rest.issues.updateComment.mockResolvedValue({});

		await markPreviewCommentDeleted({
			githubToken: "gh-token",
			prNumber: 42,
			previewName: "pr-42",
		});

		expect(octokit.rest.issues.updateComment).toHaveBeenCalledWith(
			expect.objectContaining({
				comment_id: 7,
				body: expect.stringContaining("Preview `pr-42` has been deleted."),
			}),
		);
		expect(octokit.rest.issues.createComment).not.toHaveBeenCalled();
	});

	it("writes job summaries for preview, deploy, and cleanup", async () => {
		await writePreviewSummary(
			{
				type: "preview",
				worker_name: "api",
				preview_id: "p1",
				preview_name: "pr-42",
				preview_slug: "pr-42",
				preview_urls: ["https://pr-42.api.workers.dev"],
				deployment_id: "d1",
				deployment_urls: ["https://d1.api.workers.dev"],
			},
			"api",
		);
		await writeDeploySummary({
			type: "deploy",
			worker_name: "api",
			version_id: "v1",
			targets: ["https://api.workers.dev"],
		});
		await writePreviewDeletedSummary({
			previewName: "pr-42",
			workerName: "api",
			alreadyDeleted: true,
		});

		expect(core.summary.addRaw).toHaveBeenCalledTimes(3);
		expect(core.summary.write).toHaveBeenCalledTimes(3);
		expect(vi.mocked(core.summary.addRaw).mock.calls[2][0]).toContain(
			"Already deleted",
		);
	});
});
