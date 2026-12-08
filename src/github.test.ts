import * as core from "@actions/core";
import * as github from "@actions/github";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	buildDeployDashboardUrl,
	buildDeployEnvironmentName,
	buildPreviewDashboardUrl,
	buildPreviewEnvironmentName,
	createGitHubDeployment,
	deactivatePreviewDeployments,
	formatPreviewCommentBody,
	isProductionMode,
	markPreviewCommentDeleted,
	upsertPreviewComment,
	writeDeploySummary,
	writePreviewDeletedSummary,
	writePreviewSummary,
	writeVersionSummary,
} from "./github";

const { summaryAddRaw, summaryWrite } = vi.hoisted(() => ({
	summaryAddRaw: vi.fn(),
	summaryWrite: vi.fn(),
}));

vi.mock("@actions/core", () => ({
	info: vi.fn(),
	warning: vi.fn(),
	summary: {
		addRaw: summaryAddRaw,
		write: summaryWrite,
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
		paginate: {
			iterator: vi.fn(),
		},
		rest: {
			repos: {
				createDeployment: vi.fn(),
				createDeploymentStatus: vi.fn(),
				listDeployments: vi.fn(),
				listDeploymentStatuses: vi.fn(),
			},
			issues: {
				listComments: vi.fn(),
				createComment: vi.fn(),
				updateComment: vi.fn(),
			},
		},
	};
}

function asyncPages<T>(pages: T[][]) {
	return (async function* () {
		for (const data of pages) {
			yield { data };
		}
	})();
}

describe("github helpers", () => {
	let octokit: ReturnType<typeof makeMockOctokit>;

	beforeEach(() => {
		vi.clearAllMocks();
		octokit = makeMockOctokit();
		vi.mocked(github.getOctokit).mockReturnValue(
			octokit as unknown as ReturnType<typeof github.getOctokit>,
		);
		summaryAddRaw.mockReturnValue(core.summary);
		summaryWrite.mockResolvedValue(core.summary);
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
			isTransient: true,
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

	it("creates non-production, non-transient GitHub Deployments for staging deploys", async () => {
		octokit.rest.repos.createDeployment.mockResolvedValue({
			status: 201,
			data: { id: 100 },
		});
		octokit.rest.repos.createDeploymentStatus.mockResolvedValue({});

		await createGitHubDeployment({
			githubToken: "gh-token",
			environment: "staging",
			isProduction: false,
			isTransient: false,
			description: "Cloudflare Worker",
			environmentUrl: "https://staging.example.workers.dev",
		});

		expect(octokit.rest.repos.createDeployment).toHaveBeenCalledWith(
			expect.objectContaining({
				environment: "staging",
				production_environment: false,
				transient_environment: false,
			}),
		);
	});

	it("handles 403 permission errors gracefully but warns on 403 rate limits", async () => {
		octokit.rest.repos.createDeployment.mockRejectedValueOnce(
			Object.assign(new Error("Resource not accessible by integration"), {
				status: 403,
			}),
		);

		await expect(
			createGitHubDeployment({
				githubToken: "gh-token",
				environment: "production",
				isProduction: true,
				isTransient: false,
				description: "Cloudflare Worker",
			}),
		).resolves.toBeUndefined();

		expect(core.info).toHaveBeenCalledWith(
			expect.stringContaining("deployments: write"),
		);
		expect(core.warning).not.toHaveBeenCalled();

		vi.clearAllMocks();
		octokit.rest.repos.createDeployment.mockRejectedValueOnce(
			Object.assign(new Error("API rate limit exceeded"), {
				status: 403,
				response: { headers: { "x-ratelimit-remaining": "0" } },
			}),
		);

		await createGitHubDeployment({
			githubToken: "gh-token",
			environment: "production",
			isProduction: true,
			isTransient: false,
			description: "Cloudflare Worker",
		});

		expect(core.warning).toHaveBeenCalledWith(
			expect.stringContaining("API rate limit exceeded"),
		);
		expect(core.info).not.toHaveBeenCalled();

		vi.clearAllMocks();
		octokit.rest.repos.createDeployment.mockRejectedValueOnce({
			status: 403,
			message: "You have exceeded a secondary rate limit",
		});

		await createGitHubDeployment({
			githubToken: "gh-token",
			environment: "production",
			isProduction: true,
			isTransient: false,
			description: "Cloudflare Worker",
		});

		expect(core.warning).toHaveBeenCalledTimes(1);
		expect(core.info).not.toHaveBeenCalled();
	});

	it("omits non-HTTP URLs when creating a GitHub Deployment status", async () => {
		octokit.rest.repos.createDeployment.mockResolvedValue({
			status: 201,
			data: { id: 101 },
		});
		octokit.rest.repos.createDeploymentStatus.mockResolvedValue({});

		await createGitHubDeployment({
			githubToken: "gh-token",
			environment: "production",
			isProduction: true,
			isTransient: false,
			description: "Cloudflare Worker",
			environmentUrl: "javascript:alert(1)",
			logUrl: "ftp://example.com/log",
		});

		expect(octokit.rest.repos.createDeploymentStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				deployment_id: 101,
				environment_url: undefined,
				log_url: undefined,
			}),
		);
	});

	it("scopes deployment environment names per worker and mode", () => {
		expect(buildPreviewEnvironmentName("pr-42")).toBe("preview/pr-42");
		expect(buildPreviewEnvironmentName("pr-42", "api")).toBe(
			"preview/api/pr-42",
		);
		expect(buildPreviewEnvironmentName("pr-42", undefined, "staging")).toBe(
			"preview/staging/pr-42",
		);
		expect(buildPreviewEnvironmentName("pr-42", "api", "staging")).toBe(
			"preview/api/staging/pr-42",
		);

		expect(buildDeployEnvironmentName()).toBe("production");
		expect(buildDeployEnvironmentName("api")).toBe("production/api");
		expect(buildDeployEnvironmentName(undefined, "production")).toBe(
			"production",
		);
		expect(buildDeployEnvironmentName("api", "production")).toBe(
			"production/api",
		);
		expect(buildDeployEnvironmentName(undefined, "staging")).toBe("staging");
		expect(buildDeployEnvironmentName("api", "staging")).toBe("staging/api");

		expect(isProductionMode()).toBe(true);
		expect(isProductionMode("production")).toBe(true);
		expect(isProductionMode("Production")).toBe(true);
		expect(isProductionMode("staging")).toBe(false);
	});

	it("deactivates active preview deployments across pages and stops at already-inactive deployments", async () => {
		octokit.paginate.iterator.mockReturnValueOnce(
			asyncPages([[{ id: 10 }], [{ id: 11 }, { id: 12 }, { id: 13 }]]),
		);
		octokit.rest.repos.listDeploymentStatuses
			.mockResolvedValueOnce({ data: [{ state: "success" }] })
			.mockResolvedValueOnce({ data: [{ state: "success" }] })
			.mockResolvedValueOnce({ data: [{ state: "inactive" }] });
		octokit.rest.repos.createDeploymentStatus.mockResolvedValue({});

		await deactivatePreviewDeployments({
			githubToken: "gh-token",
			previewName: "pr-42",
			workerName: "api",
		});

		expect(octokit.paginate.iterator).toHaveBeenCalledWith(
			octokit.rest.repos.listDeployments,
			expect.objectContaining({
				environment: "preview/api/pr-42",
				per_page: 100,
			}),
		);
		expect(octokit.rest.repos.listDeploymentStatuses).toHaveBeenCalledTimes(3);
		expect(octokit.rest.repos.createDeploymentStatus).toHaveBeenCalledTimes(2);
		expect(octokit.rest.repos.createDeploymentStatus).toHaveBeenCalledWith(
			expect.objectContaining({ deployment_id: 10, state: "inactive" }),
		);
		expect(octokit.rest.repos.createDeploymentStatus).toHaveBeenCalledWith(
			expect.objectContaining({ deployment_id: 11, state: "inactive" }),
		);
	});

	it("creates and updates sticky PR comments scoped per worker across pages while ignoring non-bot spoofing", async () => {
		octokit.paginate.iterator.mockReturnValueOnce(asyncPages([[]]));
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

		// Second call finds bot comment on page 2, ignoring another worker and a human spoof.
		octokit.paginate.iterator.mockReturnValueOnce(
			asyncPages([
				[
					{
						id: 99,
						user: { type: "User", login: "attacker" },
						body: "<!-- cf-action-preview worker=api preview=pr-42 -->\nspoofed",
					},
					{
						id: 1,
						user: { type: "Bot", login: "github-actions[bot]" },
						body: "<!-- cf-action-preview worker=web preview=pr-42 -->\nweb",
					},
				],
				[
					{
						id: 2,
						user: { type: "Bot", login: "github-actions[bot]" },
						body: "<!-- cf-action-preview worker=api preview=pr-42 -->\nold",
					},
				],
			]),
		);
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

	it("recovers from 403 on another bot's comment when upserting sticky PR comments", async () => {
		// Another bot quoted the marker before our own bot comment; update ours.
		octokit.paginate.iterator.mockReturnValueOnce(
			asyncPages([
				[
					{
						id: 10,
						user: { type: "Bot", login: "other-bot[bot]" },
						body: "<!-- cf-action-preview worker=api preview=pr-42 -->\nquoted",
					},
					{
						id: 11,
						user: { type: "Bot", login: "github-actions[bot]" },
						body: "<!-- cf-action-preview worker=api preview=pr-42 -->\nours",
					},
				],
			]),
		);
		octokit.rest.issues.updateComment
			.mockRejectedValueOnce(
				Object.assign(new Error("Forbidden"), { status: 403 }),
			)
			.mockResolvedValueOnce({});

		await upsertPreviewComment({
			githubToken: "gh-token",
			prNumber: 42,
			workerName: "api",
			previewName: "pr-42",
			previewUrl: "https://pr-42.api.workers.dev",
		});

		expect(octokit.rest.issues.updateComment).toHaveBeenCalledTimes(2);
		expect(octokit.rest.issues.updateComment).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ comment_id: 11 }),
		);
		expect(octokit.rest.issues.createComment).not.toHaveBeenCalled();

		// Only another bot's comment matched -> fall back to creating our own comment.
		vi.clearAllMocks();
		octokit.paginate.iterator.mockReturnValueOnce(
			asyncPages([
				[
					{
						id: 10,
						user: { type: "Bot", login: "other-bot[bot]" },
						body: "<!-- cf-action-preview worker=api preview=pr-42 -->\nquoted",
					},
				],
			]),
		);
		octokit.rest.issues.updateComment.mockRejectedValueOnce(
			Object.assign(new Error("Forbidden"), { status: 403 }),
		);
		octokit.rest.issues.createComment.mockResolvedValueOnce({});

		await upsertPreviewComment({
			githubToken: "gh-token",
			prNumber: 42,
			workerName: "api",
			previewName: "pr-42",
			previewUrl: "https://pr-42.api.workers.dev",
		});

		expect(octokit.rest.issues.createComment).toHaveBeenCalledWith(
			expect.objectContaining({
				issue_number: 42,
				body: expect.stringContaining("https://pr-42.api.workers.dev"),
			}),
		);
		expect(core.warning).not.toHaveBeenCalled();
	});

	it("updates matching bot PR comments on deletion, skips non-bot comments, and tolerates per-comment 403", async () => {
		octokit.paginate.iterator.mockReturnValueOnce(
			asyncPages([
				[
					{
						id: 5,
						user: { type: "User", login: "someone" },
						body: formatPreviewCommentBody({
							workerName: "api",
							previewName: "pr-42",
							previewUrl: "https://pr-42.api.workers.dev",
						}),
					},
					{
						id: 6,
						user: { type: "Bot", login: "other-app[bot]" },
						body: formatPreviewCommentBody({
							workerName: "web",
							previewName: "pr-42",
							previewUrl: "https://pr-42.web.workers.dev",
						}),
					},
				],
				[
					{
						id: 7,
						user: { type: "Bot", login: "github-actions[bot]" },
						body: formatPreviewCommentBody({
							workerName: "api",
							previewName: "pr-42",
							previewUrl: "https://pr-42.api.workers.dev",
						}),
					},
				],
			]),
		);
		octokit.rest.issues.updateComment
			.mockRejectedValueOnce(
				Object.assign(new Error("Forbidden"), { status: 403 }),
			)
			.mockResolvedValueOnce({});

		await markPreviewCommentDeleted({
			githubToken: "gh-token",
			prNumber: 42,
			previewName: "pr-42",
		});

		expect(octokit.rest.issues.updateComment).toHaveBeenCalledTimes(2);
		expect(octokit.rest.issues.updateComment).toHaveBeenCalledWith(
			expect.objectContaining({
				comment_id: 7,
				body: expect.stringContaining("Preview `pr-42` has been deleted."),
			}),
		);
		expect(octokit.rest.issues.createComment).not.toHaveBeenCalled();
	});

	it("scopes sticky PR comments and deletion cleanup by mode", async () => {
		octokit.paginate.iterator.mockReturnValueOnce(asyncPages([[]]));
		octokit.rest.issues.createComment.mockResolvedValue({});

		await upsertPreviewComment({
			githubToken: "gh-token",
			prNumber: 42,
			workerName: "api-us",
			mode: "us",
			previewName: "pr-42",
			previewUrl: "https://pr-42.api-us.workers.dev",
		});

		expect(octokit.rest.issues.createComment).toHaveBeenCalledWith(
			expect.objectContaining({
				issue_number: 42,
				body: expect.stringContaining(
					"<!-- cf-action-preview worker=api-us mode=us preview=pr-42 -->",
				),
			}),
		);
		expect(octokit.rest.issues.createComment).toHaveBeenCalledWith(
			expect.objectContaining({
				body: expect.stringContaining("| **Mode** | `us` |"),
			}),
		);

		// Deleting mode=us only updates the mode=us comment, leaving mode=eu and unscoped comments intact.
		vi.clearAllMocks();
		octokit.paginate.iterator.mockReturnValueOnce(
			asyncPages([
				[
					{
						id: 20,
						user: { type: "Bot", login: "github-actions[bot]" },
						body: formatPreviewCommentBody({
							workerName: "api",
							previewName: "pr-42",
							previewUrl: "https://pr-42.api.workers.dev",
						}),
					},
					{
						id: 21,
						user: { type: "Bot", login: "github-actions[bot]" },
						body: formatPreviewCommentBody({
							workerName: "api-eu",
							mode: "eu",
							previewName: "pr-42",
							previewUrl: "https://pr-42.api-eu.workers.dev",
						}),
					},
					{
						id: 22,
						user: { type: "Bot", login: "github-actions[bot]" },
						body: formatPreviewCommentBody({
							workerName: "api-us",
							mode: "us",
							previewName: "pr-42",
							previewUrl: "https://pr-42.api-us.workers.dev",
						}),
					},
				],
			]),
		);
		octokit.rest.issues.updateComment.mockResolvedValue({});

		await markPreviewCommentDeleted({
			githubToken: "gh-token",
			prNumber: 42,
			mode: "us",
			previewName: "pr-42",
		});

		expect(octokit.rest.issues.updateComment).toHaveBeenCalledTimes(1);
		expect(octokit.rest.issues.updateComment).toHaveBeenCalledWith(
			expect.objectContaining({
				comment_id: 22,
				body: expect.stringContaining(
					"<!-- cf-action-preview worker=api-us mode=us preview=pr-42 -->",
				),
			}),
		);
		expect(octokit.rest.issues.updateComment).toHaveBeenCalledWith(
			expect.objectContaining({
				body: expect.stringContaining(
					"Preview `pr-42` (mode `us`) has been deleted.",
				),
			}),
		);

		// Deleting unscoped comment leaves mode-scoped comments untouched.
		vi.clearAllMocks();
		octokit.paginate.iterator.mockReturnValueOnce(
			asyncPages([
				[
					{
						id: 20,
						user: { type: "Bot", login: "github-actions[bot]" },
						body: formatPreviewCommentBody({
							workerName: "api",
							previewName: "pr-42",
							previewUrl: "https://pr-42.api.workers.dev",
						}),
					},
					{
						id: 21,
						user: { type: "Bot", login: "github-actions[bot]" },
						body: formatPreviewCommentBody({
							workerName: "api-eu",
							mode: "eu",
							previewName: "pr-42",
							previewUrl: "https://pr-42.api-eu.workers.dev",
						}),
					},
				],
			]),
		);
		octokit.rest.issues.updateComment.mockResolvedValue({});

		await markPreviewCommentDeleted({
			githubToken: "gh-token",
			prNumber: 42,
			previewName: "pr-42",
		});

		expect(octokit.rest.issues.updateComment).toHaveBeenCalledTimes(1);
		expect(octokit.rest.issues.updateComment).toHaveBeenCalledWith(
			expect.objectContaining({ comment_id: 20 }),
		);
	});

	it("scopes preview deletion comments by resolved worker with optional legacy default fallback", async () => {
		octokit.paginate.iterator.mockReturnValueOnce(
			asyncPages([
				[
					{
						id: 30,
						user: { type: "Bot", login: "github-actions[bot]" },
						body: formatPreviewCommentBody({
							workerName: "api-worker",
							previewName: "pr-42",
							previewUrl: "https://pr-42.api-worker.workers.dev",
						}),
					},
					{
						id: 31,
						user: { type: "Bot", login: "github-actions[bot]" },
						body: formatPreviewCommentBody({
							workerName: "web-worker",
							previewName: "pr-42",
							previewUrl: "https://pr-42.web-worker.workers.dev",
						}),
					},
					{
						id: 32,
						user: { type: "Bot", login: "github-actions[bot]" },
						body: formatPreviewCommentBody({
							previewName: "pr-42",
							previewUrl: "https://pr-42.legacy.workers.dev",
						}),
					},
				],
			]),
		);
		octokit.rest.issues.updateComment.mockResolvedValue({});

		await markPreviewCommentDeleted({
			githubToken: "gh-token",
			prNumber: 42,
			workerName: "api-worker",
			allowDefaultWorkerFallback: true,
			previewName: "pr-42",
		});

		expect(octokit.rest.issues.updateComment).toHaveBeenCalledTimes(2);
		expect(octokit.rest.issues.updateComment).toHaveBeenCalledWith(
			expect.objectContaining({ comment_id: 30 }),
		);
		expect(octokit.rest.issues.updateComment).toHaveBeenCalledWith(
			expect.objectContaining({ comment_id: 32 }),
		);
		expect(octokit.rest.issues.updateComment).not.toHaveBeenCalledWith(
			expect.objectContaining({ comment_id: 31 }),
		);

		// Without fallback (explicit worker input), legacy worker=default comments stay untouched.
		vi.clearAllMocks();
		octokit.paginate.iterator.mockReturnValueOnce(
			asyncPages([
				[
					{
						id: 30,
						user: { type: "Bot", login: "github-actions[bot]" },
						body: formatPreviewCommentBody({
							workerName: "api-worker",
							previewName: "pr-42",
						}),
					},
					{
						id: 32,
						user: { type: "Bot", login: "github-actions[bot]" },
						body: formatPreviewCommentBody({
							previewName: "pr-42",
						}),
					},
				],
			]),
		);
		octokit.rest.issues.updateComment.mockResolvedValue({});

		await markPreviewCommentDeleted({
			githubToken: "gh-token",
			prNumber: 42,
			workerName: "api-worker",
			allowDefaultWorkerFallback: false,
			previewName: "pr-42",
		});

		expect(octokit.rest.issues.updateComment).toHaveBeenCalledTimes(1);
		expect(octokit.rest.issues.updateComment).toHaveBeenCalledWith(
			expect.objectContaining({ comment_id: 30 }),
		);
	});

	it("sanitizes HTML comment markers, Markdown table cells, and non-HTTP URLs", () => {
		const body = formatPreviewCommentBody({
			workerName: "api --> <b>x</b>|y`z",
			previewName: "pr-42\n|injected",
			previewUrl: "https://pr-42.api.workers.dev/a|b[c]!d",
			deploymentUrl: "javascript:alert(1)",
			dashboardUrl: "https://dash.cloudflare.com/a)b",
		});

		const firstLine = body.split("\n")[0];
		expect(firstLine).toBe(
			"<!-- cf-action-preview worker=api-b-x-/b-y-z preview=pr-42-injected -->",
		);
		expect(body).toContain("``api --> <b>x</b>\\|y`z``");
		expect(body).toContain("`pr-42 \\|injected`");
		expect(body).toContain("https://pr-42.api.workers.dev/a\\|b\\[c\\]\\!d");
		expect(body).toContain("`javascript:alert(1)`");
		expect(body).toContain("[View Preview](https://dash.cloudflare.com/a%29b)");

		const badDashboard = formatPreviewCommentBody({
			previewName: "pr-42",
			dashboardUrl: "javascript:alert(1)",
		});
		expect(badDashboard).not.toContain("](javascript:");
		expect(badDashboard).toContain("| **Dashboard** | View Preview |");
	});

	it("writes job summaries only when GITHUB_STEP_SUMMARY is set", async () => {
		const prevSummary = process.env.GITHUB_STEP_SUMMARY;
		try {
			delete process.env.GITHUB_STEP_SUMMARY;
			await writeDeploySummary({
				type: "deploy",
				worker_name: "api",
				version_id: "v1",
			});
			expect(summaryAddRaw).not.toHaveBeenCalled();
			expect(core.warning).not.toHaveBeenCalled();

			process.env.GITHUB_STEP_SUMMARY = "/tmp/step-summary.md";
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
			await writeDeploySummary(
				{
					type: "deploy",
					worker_name: "api",
					version_id: "v1",
					targets: ["https://api.workers.dev"],
				},
				"api",
				undefined,
				"staging",
			);
			await writeVersionSummary(
				{
					type: "version-upload",
					worker_name: "api",
					version_id: "v2",
				},
				"api",
				"staging",
			);
			await writePreviewDeletedSummary({
				previewName: "pr-42",
				workerName: "api",
				mode: "staging",
				alreadyDeleted: true,
			});

			expect(summaryAddRaw).toHaveBeenCalledTimes(4);
			expect(summaryWrite).toHaveBeenCalledTimes(4);
			expect(summaryAddRaw.mock.calls[1][0]).toContain(
				"| **Mode** | `staging` |",
			);
			expect(summaryAddRaw.mock.calls[2][0]).toContain(
				"| **Mode** | `staging` |",
			);
			expect(summaryAddRaw.mock.calls[3][0]).toContain("Already deleted");
			expect(summaryAddRaw.mock.calls[3][0]).toContain(
				"| **Mode** | `staging` |",
			);
		} finally {
			if (prevSummary === undefined) {
				delete process.env.GITHUB_STEP_SUMMARY;
			} else {
				process.env.GITHUB_STEP_SUMMARY = prevSummary;
			}
		}
	});
});
