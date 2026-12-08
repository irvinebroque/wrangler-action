import * as core from "@actions/core";
import * as github from "@actions/github";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as cf from "./cf";
import * as gh from "./github";
import {
	MAX_COMMAND_OUTPUT_BYTES,
	resolveExecutionPlan,
	resolveWorkingDirectory,
	run,
	truncateOutput,
	type ActionInputs,
} from "./main";

vi.mock("@actions/core", () => ({
	getInput: vi.fn(),
	getBooleanInput: vi.fn(),
	setOutput: vi.fn(),
	setSecret: vi.fn(),
	setFailed: vi.fn(),
	notice: vi.fn(),
	info: vi.fn(),
	warning: vi.fn(),
	debug: vi.fn(),
}));

vi.mock("@actions/github", () => ({
	context: {
		eventName: "push",
		actor: "octocat",
		payload: {},
	},
}));

vi.mock("./cf", async (importOriginal) => {
	const actual = await importOriginal<typeof cf>();
	return {
		...actual,
		runCf: vi.fn(),
	};
});

vi.mock("./github", async (importOriginal) => {
	const actual = await importOriginal<typeof gh>();
	return {
		...actual,
		createGitHubDeployment: vi.fn(),
		deactivatePreviewDeployments: vi.fn(),
		upsertPreviewComment: vi.fn(),
		markPreviewCommentDeleted: vi.fn(),
		writePreviewSummary: vi.fn(),
		writeDeploySummary: vi.fn(),
		writeVersionSummary: vi.fn(),
		writePreviewDeletedSummary: vi.fn(),
	};
});

function baseInputs(overrides: Partial<ActionInputs> = {}): ActionInputs {
	return {
		apiToken: "cf-token",
		accountId: "acct-1",
		command: "",
		workingDirectory: "",
		cfVersion: "",
		worker: "",
		mode: "",
		previewName: "",
		secrets: [],
		githubToken: "gh-token",
		comment: true,
		...overrides,
	};
}

describe("resolveExecutionPlan", () => {
	it("runs `deploy` on push events", () => {
		const plan = resolveExecutionPlan(
			baseInputs({ worker: "api" }),
			{ eventName: "push", payload: {} },
			{},
		);
		expect(plan).toEqual({
			skip: false,
			mode: "deploy",
			args: ["deploy", "--worker", "api"],
			worker: "api",
			isDryRun: false,
		});
	});

	it("runs `previews deploy` on pull_request open/sync events", () => {
		const plan = resolveExecutionPlan(
			baseInputs(),
			{
				eventName: "pull_request",
				payload: {
					action: "synchronize",
					pull_request: {
						number: 17,
						head: { repo: { full_name: "org/repo" } },
					},
					repository: { full_name: "org/repo" },
				},
			},
			{},
		);
		expect(plan).toEqual({
			skip: false,
			mode: "preview-deploy",
			args: ["previews", "deploy", "--preview-name", "pr-17"],
			previewName: "pr-17",
			worker: undefined,
			isDryRun: false,
		});
	});

	it("runs `previews delete --force` when a pull request closes", () => {
		const plan = resolveExecutionPlan(
			baseInputs({ worker: "api" }),
			{
				eventName: "pull_request",
				payload: {
					action: "closed",
					pull_request: {
						number: 17,
						head: { repo: { full_name: "org/repo" } },
					},
					repository: { full_name: "org/repo" },
				},
			},
			{},
		);
		expect(plan).toEqual({
			skip: false,
			mode: "preview-delete",
			args: ["previews", "delete", "pr-17", "--force", "--worker", "api"],
			previewName: "pr-17",
			worker: "api",
			isDryRun: false,
		});
	});

	it("skips fork PRs cleanly when no Cloudflare API token is present", () => {
		const plan = resolveExecutionPlan(
			baseInputs({ apiToken: "" }),
			{
				eventName: "pull_request",
				payload: {
					action: "opened",
					pull_request: {
						number: 9,
						head: { repo: { full_name: "contributor/repo" } },
					},
					repository: { full_name: "org/repo" },
				},
			},
			{},
		);
		expect(plan.skip).toBe(true);
	});

	it("skips same-repo Dependabot PRs cleanly when no Cloudflare API token is present, but proceeds when a token exists", () => {
		const byActor = resolveExecutionPlan(
			baseInputs({ apiToken: "" }),
			{
				eventName: "pull_request",
				actor: "dependabot[bot]",
				payload: {
					action: "opened",
					pull_request: {
						number: 12,
						head: { repo: { id: 1, full_name: "org/repo" } },
					},
					repository: { id: 1, full_name: "org/repo" },
				},
			},
			{},
		);
		expect(byActor).toEqual({
			skip: true,
			severity: "notice",
			reason: expect.stringContaining("Dependabot pull request"),
		});

		const byPrAuthor = resolveExecutionPlan(
			baseInputs({ apiToken: "" }),
			{
				eventName: "pull_request",
				actor: "maintainer",
				payload: {
					action: "synchronize",
					pull_request: {
						number: 12,
						user: { login: "dependabot[bot]" },
						head: { repo: { id: 1, full_name: "org/repo" } },
					},
					repository: { id: 1, full_name: "org/repo" },
				},
			},
			{},
		);
		expect(byPrAuthor).toEqual({
			skip: true,
			severity: "notice",
			reason: expect.stringContaining("Dependabot pull request"),
		});

		const withToken = resolveExecutionPlan(
			baseInputs({ apiToken: "dependabot-cf-token" }),
			{
				eventName: "pull_request",
				actor: "dependabot[bot]",
				payload: {
					action: "opened",
					pull_request: {
						number: 12,
						user: { login: "dependabot[bot]" },
						head: { repo: { id: 1, full_name: "org/repo" } },
					},
					repository: { id: 1, full_name: "org/repo" },
				},
			},
			{},
		);
		expect(withToken).toMatchObject({
			skip: false,
			mode: "preview-deploy",
			previewName: "pr-12",
		});
	});

	it("treats deleted fork PRs (head.repo === null) as fork PRs when no token is present", () => {
		const plan = resolveExecutionPlan(
			baseInputs({ apiToken: "" }),
			{
				eventName: "pull_request",
				payload: {
					action: "closed",
					pull_request: {
						number: 9,
						head: { repo: null },
					},
					repository: { full_name: "org/repo" },
				},
			},
			{},
		);
		expect(plan.skip).toBe(true);
	});

	it("skips automatic deployment on fork pull_request_target events with a warning", () => {
		const plan = resolveExecutionPlan(
			baseInputs({ apiToken: "cf-token" }),
			{
				eventName: "pull_request_target",
				payload: {
					action: "opened",
					pull_request: {
						number: 9,
						head: { repo: { full_name: "contributor/repo" } },
					},
					repository: { full_name: "org/repo" },
				},
			},
			{},
		);
		expect(plan).toEqual({
			skip: true,
			severity: "warning",
			reason: expect.stringContaining("pull_request_target"),
		});
	});

	it("skips automatic preview-delete on fork pull_request_target closed events with a warning", () => {
		const plan = resolveExecutionPlan(
			baseInputs({ apiToken: "cf-token" }),
			{
				eventName: "pull_request_target",
				payload: {
					action: "closed",
					pull_request: {
						number: 9,
						head: { repo: { full_name: "contributor/repo" } },
					},
					repository: { full_name: "org/repo" },
				},
			},
			{},
		);
		expect(plan).toEqual({
			skip: true,
			severity: "warning",
			reason: expect.stringContaining("pull_request_target"),
		});
	});

	it("allows automatic preview-delete on same-repo pull_request_target closed events", () => {
		const plan = resolveExecutionPlan(
			baseInputs({ apiToken: "cf-token" }),
			{
				eventName: "pull_request_target",
				payload: {
					action: "closed",
					pull_request: {
						number: 9,
						head: { repo: { id: 1, full_name: "org/repo" } },
					},
					repository: { id: 1, full_name: "org/repo" },
				},
			},
			{},
		);
		expect(plan).toMatchObject({
			skip: false,
			mode: "preview-delete",
			args: ["previews", "delete", "pr-9", "--force"],
		});
	});

	it("runs explicit commands even on fork PRs without a token (for dry-run)", () => {
		const plan = resolveExecutionPlan(
			baseInputs({ apiToken: "", command: "deploy --dry-run" }),
			{
				eventName: "pull_request",
				payload: {
					action: "opened",
					pull_request: {
						number: 9,
						head: { repo: { full_name: "contributor/repo" } },
					},
					repository: { full_name: "org/repo" },
				},
			},
			{},
		);
		expect(plan).toEqual({
			skip: false,
			mode: "deploy",
			args: ["deploy", "--dry-run"],
			previewName: undefined,
			worker: undefined,
			isDryRun: true,
		});
	});

	it("forwards worker and preview-name to explicit preview commands without duplicating", () => {
		const deployPlan = resolveExecutionPlan(
			baseInputs({
				command: "previews deploy",
				worker: "api",
				previewName: "feat-x",
			}),
			{ eventName: "workflow_dispatch", payload: {} },
			{},
		);
		expect(deployPlan).toEqual({
			skip: false,
			mode: "preview-deploy",
			args: [
				"previews",
				"deploy",
				"--worker",
				"api",
				"--preview-name",
				"feat-x",
			],
			previewName: "feat-x",
			worker: "api",
			isDryRun: false,
		});

		const deletePlan = resolveExecutionPlan(
			baseInputs({
				command: "previews delete --force",
				previewName: "feat-x",
			}),
			{ eventName: "workflow_dispatch", payload: {} },
			{},
		);
		expect(deletePlan).toEqual({
			skip: false,
			mode: "preview-delete",
			args: ["previews", "delete", "feat-x", "--force"],
			previewName: "feat-x",
			worker: undefined,
			isDryRun: false,
		});
	});

	it.each(["--help", "-f", "foo bar", "foo\nbar"])(
		"rejects option-injection or whitespace values in worker, mode, and preview-name: %s",
		(badValue) => {
			expect(() =>
				resolveExecutionPlan(
					baseInputs({ worker: badValue }),
					{ eventName: "push", payload: {} },
					{},
				),
			).toThrow(/Invalid "worker" input/);
			expect(() =>
				resolveExecutionPlan(
					baseInputs({ mode: badValue }),
					{ eventName: "push", payload: {} },
					{},
				),
			).toThrow(/Invalid "mode" input/);
			expect(() =>
				resolveExecutionPlan(
					baseInputs({ previewName: badValue }),
					{
						eventName: "pull_request",
						payload: {
							action: "opened",
							pull_request: {
								number: 1,
								head: { repo: { full_name: "org/repo" } },
							},
							repository: { full_name: "org/repo" },
						},
					},
					{},
				),
			).toThrow(/Invalid "preview-name" input/);
		},
	);

	it("forwards mode across automatic lifecycle events and explicit commands without duplicating", () => {
		expect(
			resolveExecutionPlan(
				baseInputs({ mode: "staging", worker: "api" }),
				{ eventName: "push", payload: {} },
				{},
			),
		).toEqual({
			skip: false,
			mode: "deploy",
			cfMode: "staging",
			args: ["deploy", "--worker", "api", "--mode", "staging"],
			worker: "api",
			isDryRun: false,
		});

		const prPayload = {
			action: "opened",
			pull_request: {
				number: 17,
				head: { repo: { full_name: "org/repo" } },
			},
			repository: { full_name: "org/repo" },
		};
		expect(
			resolveExecutionPlan(
				baseInputs({ mode: "staging" }),
				{ eventName: "pull_request", payload: prPayload },
				{},
			),
		).toEqual({
			skip: false,
			mode: "preview-deploy",
			cfMode: "staging",
			args: [
				"previews",
				"deploy",
				"--preview-name",
				"pr-17",
				"--mode",
				"staging",
			],
			previewName: "pr-17",
			worker: undefined,
			isDryRun: false,
		});

		expect(
			resolveExecutionPlan(
				baseInputs({ mode: "staging" }),
				{
					eventName: "pull_request",
					payload: { ...prPayload, action: "closed" },
				},
				{},
			),
		).toEqual({
			skip: false,
			mode: "preview-delete",
			cfMode: "staging",
			args: ["previews", "delete", "pr-17", "--force", "--mode", "staging"],
			previewName: "pr-17",
			worker: undefined,
			isDryRun: false,
		});

		// Explicit command receives --mode before `--`, including custom commands.
		expect(
			resolveExecutionPlan(
				baseInputs({
					mode: "staging",
					command: "previews delete --force -- pr-17",
				}),
				{ eventName: "workflow_dispatch", payload: {} },
				{},
			),
		).toEqual({
			skip: false,
			mode: "preview-delete",
			cfMode: "staging",
			args: [
				"previews",
				"delete",
				"--force",
				"--mode",
				"staging",
				"--",
				"pr-17",
			],
			previewName: "pr-17",
			worker: undefined,
			isDryRun: false,
		});

		expect(
			resolveExecutionPlan(
				baseInputs({ mode: "staging", command: "d1 list" }),
				{ eventName: "workflow_dispatch", payload: {} },
				{},
			),
		).toEqual({
			skip: false,
			mode: "custom",
			cfMode: "staging",
			args: ["d1", "list", "--mode", "staging"],
			previewName: undefined,
			worker: undefined,
			isDryRun: false,
		});

		// Explicit --mode / -m in command takes precedence and is never duplicated.
		expect(
			resolveExecutionPlan(
				baseInputs({ mode: "staging", command: "deploy -m canary" }),
				{ eventName: "workflow_dispatch", payload: {} },
				{},
			),
		).toEqual({
			skip: false,
			mode: "deploy",
			cfMode: "canary",
			args: ["deploy", "-m", "canary"],
			previewName: undefined,
			worker: undefined,
			isDryRun: false,
		});

		// Leading global --mode before subcommand preserves classification and preview-name insertion.
		expect(
			resolveExecutionPlan(
				baseInputs({
					previewName: "feat-x",
					command: "--mode staging previews delete --force",
				}),
				{ eventName: "workflow_dispatch", payload: {} },
				{},
			),
		).toEqual({
			skip: false,
			mode: "preview-delete",
			cfMode: "staging",
			args: ["--mode", "staging", "previews", "delete", "feat-x", "--force"],
			previewName: "feat-x",
			worker: undefined,
			isDryRun: false,
		});

		// --help / --version do not receive --mode injection.
		expect(
			resolveExecutionPlan(
				baseInputs({ mode: "staging", command: "deploy --help" }),
				{ eventName: "workflow_dispatch", payload: {} },
				{},
			),
		).toEqual({
			skip: false,
			mode: "deploy",
			cfMode: undefined,
			args: ["deploy", "--help"],
			previewName: undefined,
			worker: undefined,
			isDryRun: false,
		});
	});

	it("compares repo IDs, matches full_name case-insensitively, and fails closed when head.repo is missing on pull_request_target", () => {
		// Different numeric repo IDs -> treated as fork even if full_name omitted
		const byIdPlan = resolveExecutionPlan(
			baseInputs({ apiToken: "" }),
			{
				eventName: "pull_request",
				payload: {
					action: "opened",
					pull_request: { number: 3, head: { repo: { id: 2 } } },
					repository: { id: 1 },
				},
			},
			{},
		);
		expect(byIdPlan.skip).toBe(true);

		// Case-insensitive full_name match -> same repo
		const casePlan = resolveExecutionPlan(
			baseInputs({ apiToken: "" }),
			{
				eventName: "pull_request",
				payload: {
					action: "opened",
					pull_request: {
						number: 4,
						head: { repo: { full_name: "Org/Repo" } },
					},
					repository: { full_name: "org/repo" },
				},
			},
			{},
		);
		expect(casePlan.skip).toBe(false);

		// Missing head.repo on pull_request_target -> fails closed
		const missingHeadRepoPlan = resolveExecutionPlan(
			baseInputs({ apiToken: "cf-token" }),
			{
				eventName: "pull_request_target",
				payload: {
					action: "opened",
					pull_request: { number: 5 },
					repository: { full_name: "org/repo" },
				},
			},
			{},
		);
		expect(missingHeadRepoPlan).toMatchObject({
			skip: true,
			severity: "warning",
		});
	});
});

describe("run()", () => {
	let inputs: Record<string, string>;

	beforeEach(() => {
		vi.clearAllMocks();
		inputs = {
			"api-token": "cf-token",
			"account-id": "acct-1",
			"github-token": "gh-token",
			comment: "true",
		};
		vi.mocked(core.getInput).mockImplementation((name) => inputs[name] ?? "");
		vi.mocked(core.getBooleanInput).mockImplementation((name) => {
			const val = inputs[name] ?? "";
			if (val === "true" || val === "True" || val === "TRUE") {
				return true;
			}
			if (val === "false" || val === "False" || val === "FALSE") {
				return false;
			}
			throw new TypeError(
				`Input does not meet YAML 1.2 "Core Schema" specification: ${name}`,
			);
		});
		(
			github.context as { eventName: string; actor: string; payload: unknown }
		).eventName = "push";
		(
			github.context as { eventName: string; actor: string; payload: unknown }
		).actor = "octocat";
		(
			github.context as { eventName: string; actor: string; payload: unknown }
		).payload = {};
	});

	it("deploys a preview on PR open, sets outputs, posts comment, and creates preview deployment", async () => {
		(github.context as { eventName: string; payload: unknown }).eventName =
			"pull_request";
		(github.context as { eventName: string; payload: unknown }).payload = {
			action: "opened",
			pull_request: {
				number: 42,
				head: { repo: { full_name: "org/repo" } },
			},
			repository: { full_name: "org/repo" },
		};

		vi.mocked(cf.runCf).mockResolvedValue({
			exitCode: 0,
			stdout: "{}",
			stderr: "",
			entries: [
				{
					type: "preview",
					worker_name: "my-worker",
					preview_id: "prev-1",
					preview_name: "pr-42",
					preview_slug: "pr-42",
					preview_urls: ["https://pr-42.my-worker.workers.dev"],
					deployment_id: "dep-1",
					deployment_urls: ["https://dep-1.my-worker.workers.dev"],
				},
			],
		});

		await run();

		expect(core.setFailed).not.toHaveBeenCalled();
		expect(core.setOutput).toHaveBeenCalledWith(
			"deployment-url",
			"https://pr-42.my-worker.workers.dev",
		);
		expect(core.setOutput).toHaveBeenCalledWith(
			"preview-url",
			"https://pr-42.my-worker.workers.dev",
		);
		expect(core.setOutput).toHaveBeenCalledWith(
			"preview-deployment-url",
			"https://dep-1.my-worker.workers.dev",
		);
		expect(core.setOutput).toHaveBeenCalledWith("preview-name", "pr-42");
		expect(core.setOutput).toHaveBeenCalledWith("preview-id", "prev-1");
		expect(core.setOutput).toHaveBeenCalledWith(
			"preview-deployment-id",
			"dep-1",
		);
		expect(core.setOutput).toHaveBeenCalledWith("worker-name", "my-worker");

		expect(gh.createGitHubDeployment).toHaveBeenCalledWith(
			expect.objectContaining({
				environment: "preview/pr-42",
				isProduction: false,
				environmentUrl: "https://pr-42.my-worker.workers.dev",
			}),
		);
		expect(gh.upsertPreviewComment).toHaveBeenCalledWith(
			expect.objectContaining({
				prNumber: 42,
				workerName: "my-worker",
				previewName: "pr-42",
			}),
		);
		expect(gh.writePreviewSummary).toHaveBeenCalled();
	});

	it("respects comment: false on PR previews", async () => {
		inputs.comment = "false";
		(github.context as { eventName: string; payload: unknown }).eventName =
			"pull_request";
		(github.context as { eventName: string; payload: unknown }).payload = {
			action: "opened",
			pull_request: {
				number: 42,
				head: { repo: { full_name: "org/repo" } },
			},
			repository: { full_name: "org/repo" },
		};

		vi.mocked(cf.runCf).mockResolvedValue({
			exitCode: 0,
			stdout: "",
			stderr: "",
			entries: [
				{
					type: "preview",
					worker_name: "my-worker",
					preview_id: "prev-1",
					preview_name: "pr-42",
					preview_slug: "pr-42",
					preview_urls: ["https://pr-42.my-worker.workers.dev"],
					deployment_id: "dep-1",
					deployment_urls: [],
				},
			],
		});

		await run();

		expect(gh.upsertPreviewComment).not.toHaveBeenCalled();
		expect(gh.createGitHubDeployment).toHaveBeenCalled();
	});

	it("handles 404 gracefully on PR-close preview deletion and cleans up GitHub state", async () => {
		(github.context as { eventName: string; payload: unknown }).eventName =
			"pull_request";
		(github.context as { eventName: string; payload: unknown }).payload = {
			action: "closed",
			pull_request: {
				number: 42,
				head: { repo: { full_name: "org/repo" } },
			},
			repository: { full_name: "org/repo" },
		};

		vi.mocked(cf.runCf).mockResolvedValue({
			exitCode: 1,
			stdout: "",
			stderr: "Error 404: Preview not found",
			entries: [],
		});

		await run();

		expect(core.setFailed).not.toHaveBeenCalled();
		expect(gh.deactivatePreviewDeployments).toHaveBeenCalledWith(
			expect.objectContaining({ previewName: "pr-42" }),
		);
		expect(gh.markPreviewCommentDeleted).toHaveBeenCalledWith(
			expect.objectContaining({ prNumber: 42, previewName: "pr-42" }),
		);
		expect(gh.writePreviewDeletedSummary).toHaveBeenCalledWith(
			expect.objectContaining({ previewName: "pr-42", alreadyDeleted: true }),
		);
	});

	it("creates production deployment on push and skips deployments on --dry-run", async () => {
		vi.mocked(cf.runCf).mockResolvedValue({
			exitCode: 0,
			stdout: "ok",
			stderr: "",
			entries: [
				{
					type: "deploy",
					worker_name: "prod-worker",
					version_id: "ver-9",
					targets: ["https://prod-worker.workers.dev"],
				},
			],
		});

		await run();

		expect(core.setOutput).toHaveBeenCalledWith(
			"deployment-url",
			"https://prod-worker.workers.dev",
		);
		expect(core.setOutput).toHaveBeenCalledWith("version-id", "ver-9");
		expect(gh.createGitHubDeployment).toHaveBeenCalledWith(
			expect.objectContaining({
				environment: "production",
				isProduction: true,
			}),
		);

		vi.clearAllMocks();
		inputs.command = "deploy --dry-run";
		vi.mocked(cf.runCf).mockResolvedValue({
			exitCode: 0,
			stdout: "dry run",
			stderr: "",
			entries: [
				{ type: "deploy", worker_name: "prod-worker", version_id: null },
			],
		});

		await run();

		expect(gh.createGitHubDeployment).not.toHaveBeenCalled();
		expect(gh.writeDeploySummary).not.toHaveBeenCalled();
	});

	it("fails the action on non-404 cf command failures", async () => {
		vi.mocked(cf.runCf).mockResolvedValue({
			exitCode: 1,
			stdout: "",
			stderr: "Authentication error",
			entries: [],
		});

		await run();

		expect(core.setFailed).toHaveBeenCalledWith(
			expect.stringContaining("failed with exit code 1"),
		);
	});

	it("skips fork PRs without a Cloudflare API token and emits a notice", async () => {
		inputs["api-token"] = "";
		(github.context as { eventName: string; payload: unknown }).eventName =
			"pull_request";
		(github.context as { eventName: string; payload: unknown }).payload = {
			action: "opened",
			pull_request: {
				number: 7,
				head: { repo: { full_name: "contributor/repo" } },
			},
			repository: { full_name: "org/repo" },
		};

		await run();

		expect(cf.runCf).not.toHaveBeenCalled();
		expect(core.notice).toHaveBeenCalledWith(
			expect.stringContaining("fork pull request"),
		);
		expect(core.setFailed).not.toHaveBeenCalled();
	});

	it("skips Dependabot PRs without a Cloudflare API token and emits a notice", async () => {
		inputs["api-token"] = "";
		(
			github.context as { eventName: string; actor: string; payload: unknown }
		).eventName = "pull_request";
		(
			github.context as { eventName: string; actor: string; payload: unknown }
		).actor = "dependabot[bot]";
		(
			github.context as { eventName: string; actor: string; payload: unknown }
		).payload = {
			action: "opened",
			pull_request: {
				number: 8,
				user: { login: "dependabot[bot]" },
				head: { repo: { id: 1, full_name: "org/repo" } },
			},
			repository: { id: 1, full_name: "org/repo" },
		};

		await run();

		expect(cf.runCf).not.toHaveBeenCalled();
		expect(core.notice).toHaveBeenCalledWith(
			expect.stringContaining("Dependabot pull request"),
		);
		expect(core.setFailed).not.toHaveBeenCalled();
	});

	it("ignores secrets input during automatic PR-close preview deletion while still masking env values", async () => {
		inputs.secrets = "DATABASE_URL\nAPI_KEY";
		const prevDbUrl = process.env.DATABASE_URL;
		process.env.DATABASE_URL = "postgres://secret-value";
		try {
			(github.context as { eventName: string; payload: unknown }).eventName =
				"pull_request";
			(github.context as { eventName: string; payload: unknown }).payload = {
				action: "closed",
				pull_request: {
					number: 42,
					head: { repo: { full_name: "org/repo" } },
				},
				repository: { full_name: "org/repo" },
			};

			vi.mocked(cf.runCf).mockResolvedValue({
				exitCode: 0,
				stdout: "",
				stderr: "",
				entries: [],
			});

			await run();

			expect(core.setSecret).toHaveBeenCalledWith("postgres://secret-value");
			expect(core.setFailed).not.toHaveBeenCalled();
			expect(cf.runCf).toHaveBeenCalledWith(
				expect.objectContaining({
					args: ["previews", "delete", "pr-42", "--force"],
					secrets: undefined,
				}),
			);
		} finally {
			if (prevDbUrl === undefined) {
				delete process.env.DATABASE_URL;
			} else {
				process.env.DATABASE_URL = prevDbUrl;
			}
		}
	});

	it("passes secrets through when explicit command is given so unsupported commands still fail", async () => {
		inputs.command = "previews delete pr-42 --force";
		inputs.secrets = "DATABASE_URL";

		vi.mocked(cf.runCf).mockRejectedValue(
			new Error(
				'The "secrets" input is only supported for deploy, previews deploy, and workers versions create commands',
			),
		);

		await run();

		expect(cf.runCf).toHaveBeenCalledWith(
			expect.objectContaining({
				secrets: ["DATABASE_URL"],
			}),
		);
		expect(core.setFailed).toHaveBeenCalledWith(
			expect.stringContaining("only supported for deploy"),
		);
	});

	it("emits a warning and skips fork pull_request_target open events", async () => {
		(github.context as { eventName: string; payload: unknown }).eventName =
			"pull_request_target";
		(github.context as { eventName: string; payload: unknown }).payload = {
			action: "opened",
			pull_request: {
				number: 7,
				head: { repo: { full_name: "contributor/repo" } },
			},
			repository: { full_name: "org/repo" },
		};

		await run();

		expect(cf.runCf).not.toHaveBeenCalled();
		expect(core.warning).toHaveBeenCalledWith(
			expect.stringContaining("pull_request_target"),
		);
		expect(core.setFailed).not.toHaveBeenCalled();
	});

	it("masks sensitive tokens, rejects invalid boolean comment input, and validates working-directory", async () => {
		vi.mocked(cf.runCf).mockResolvedValue({
			exitCode: 0,
			stdout: "ok",
			stderr: "",
			entries: [],
		});

		await run();
		expect(core.setSecret).toHaveBeenCalledWith("cf-token");
		expect(core.setSecret).toHaveBeenCalledWith("gh-token");

		vi.clearAllMocks();
		inputs.comment = "fasle";
		await run();
		expect(core.setFailed).toHaveBeenCalledWith(
			expect.stringContaining('YAML 1.2 "Core Schema"'),
		);

		vi.clearAllMocks();
		inputs.comment = "true";
		inputs["working-directory"] = "/path/that/does/not/exist-cf-action";
		await run();
		expect(core.setFailed).toHaveBeenCalledWith(
			expect.stringContaining("does not exist"),
		);
		expect(() => resolveWorkingDirectory("./package.json")).toThrow(
			/is not a directory/,
		);
	});

	it("truncates oversized command output to stay within GitHub Actions limits without splitting UTF-8 chars", async () => {
		const big = "a".repeat(MAX_COMMAND_OUTPUT_BYTES + 1024) + "END_MARKER";
		const res = truncateOutput(big);
		expect(res.truncated).toBe(true);
		expect(Buffer.byteLength(res.value, "utf8")).toBeLessThanOrEqual(
			MAX_COMMAND_OUTPUT_BYTES,
		);
		expect(res.value.endsWith("END_MARKER")).toBe(true);

		// Multi-byte UTF-8 boundary check (4-byte emoji repeated)
		const multiByte = "🚀".repeat(50);
		const mbRes = truncateOutput(multiByte, 75);
		expect(mbRes.truncated).toBe(true);
		expect(Buffer.byteLength(mbRes.value, "utf8")).toBeLessThanOrEqual(75);
		expect(mbRes.value).not.toContain("\uFFFD");

		vi.mocked(cf.runCf).mockResolvedValue({
			exitCode: 0,
			stdout: big,
			stderr: "",
			entries: [],
		});

		await run();

		expect(core.warning).toHaveBeenCalledWith(
			expect.stringContaining("truncated"),
		);
		expect(core.setOutput).toHaveBeenCalledWith(
			"command-output",
			expect.stringContaining("END_MARKER"),
		);
	});

	it("scopes GitHub Deployment environments by worker when worker input is provided and logs unexpected task rejections", async () => {
		inputs.worker = "api";
		(github.context as { eventName: string; payload: unknown }).eventName =
			"pull_request";
		(github.context as { eventName: string; payload: unknown }).payload = {
			action: "opened",
			pull_request: {
				number: 42,
				head: { repo: { full_name: "org/repo" } },
			},
			repository: { full_name: "org/repo" },
		};

		vi.mocked(cf.runCf).mockResolvedValue({
			exitCode: 0,
			stdout: "",
			stderr: "",
			entries: [
				{
					type: "preview",
					worker_name: "api",
					preview_id: "prev-1",
					preview_name: "pr-42",
					preview_slug: "pr-42",
					preview_urls: ["https://pr-42.api.workers.dev"],
					deployment_id: "dep-1",
					deployment_urls: [],
				},
			],
		});
		vi.mocked(gh.upsertPreviewComment).mockRejectedValueOnce(
			new Error("unexpected octokit crash"),
		);

		await run();

		expect(gh.createGitHubDeployment).toHaveBeenCalledWith(
			expect.objectContaining({
				environment: "preview/api/pr-42",
			}),
		);
		expect(core.warning).toHaveBeenCalledWith(
			expect.stringContaining("unexpected octokit crash"),
		);

		vi.clearAllMocks();
		(github.context as { eventName: string; payload: unknown }).payload = {
			action: "closed",
			pull_request: {
				number: 42,
				head: { repo: { full_name: "org/repo" } },
			},
			repository: { full_name: "org/repo" },
		};
		vi.mocked(cf.runCf).mockResolvedValue({
			exitCode: 0,
			stdout: "",
			stderr: "",
			entries: [],
		});

		await run();

		expect(gh.deactivatePreviewDeployments).toHaveBeenCalledWith(
			expect.objectContaining({
				previewName: "pr-42",
				workerName: "api",
			}),
		);
	});

	it("sets outputs and writes summary for workers versions create", async () => {
		inputs.command = "workers versions create";
		vi.mocked(cf.runCf).mockResolvedValue({
			exitCode: 0,
			stdout: "",
			stderr: "",
			entries: [
				{
					type: "version-upload",
					worker_name: "api",
					version_id: "ver-42",
					preview_url: "https://ver-42-api.workers.dev",
				},
			],
		});

		await run();

		expect(core.setOutput).toHaveBeenCalledWith(
			"deployment-url",
			"https://ver-42-api.workers.dev",
		);
		expect(core.setOutput).toHaveBeenCalledWith("worker-name", "api");
		expect(core.setOutput).toHaveBeenCalledWith("version-id", "ver-42");
		expect(gh.writeVersionSummary).toHaveBeenCalled();
		expect(gh.createGitHubDeployment).not.toHaveBeenCalled();
	});

	it("emits resolved worker-name on preview-delete while preserving unscoped deployment cleanup", async () => {
		(github.context as { eventName: string; payload: unknown }).eventName =
			"pull_request";
		(github.context as { eventName: string; payload: unknown }).payload = {
			action: "closed",
			pull_request: {
				number: 42,
				head: { repo: { full_name: "org/repo" } },
			},
			repository: { full_name: "org/repo" },
		};

		vi.mocked(cf.runCf).mockResolvedValue({
			exitCode: 0,
			stdout: "",
			stderr: "",
			entries: [],
			resolvedWorker: "config-worker",
		});

		await run();

		expect(core.setOutput).toHaveBeenCalledWith("preview-name", "pr-42");
		expect(core.setOutput).toHaveBeenCalledWith("worker-name", "config-worker");
		expect(gh.deactivatePreviewDeployments).toHaveBeenCalledWith(
			expect.objectContaining({
				previewName: "pr-42",
				workerName: undefined,
			}),
		);
		expect(gh.markPreviewCommentDeleted).toHaveBeenCalledWith(
			expect.objectContaining({
				prNumber: 42,
				previewName: "pr-42",
				workerName: "config-worker",
				allowDefaultWorkerFallback: true,
			}),
		);
		expect(gh.writePreviewDeletedSummary).toHaveBeenCalledWith(
			expect.objectContaining({
				previewName: "pr-42",
				workerName: "config-worker",
				alreadyDeleted: false,
			}),
		);
	});

	it("scopes deploy GitHub Deployments and summaries by mode (from input or command flag)", async () => {
		inputs.mode = "staging";
		inputs.worker = "api";
		vi.mocked(cf.runCf).mockResolvedValue({
			exitCode: 0,
			stdout: "ok",
			stderr: "",
			entries: [
				{
					type: "deploy",
					worker_name: "api-staging",
					version_id: "ver-1",
					targets: ["https://api-staging.workers.dev"],
				},
			],
		});

		await run();

		expect(cf.runCf).toHaveBeenCalledWith(
			expect.objectContaining({
				args: ["deploy", "--worker", "api", "--mode", "staging"],
			}),
		);
		expect(gh.createGitHubDeployment).toHaveBeenCalledWith(
			expect.objectContaining({
				environment: "staging/api",
				isProduction: false,
				isTransient: false,
			}),
		);
		expect(gh.writeDeploySummary).toHaveBeenCalledWith(
			expect.objectContaining({ worker_name: "api-staging" }),
			"api-staging",
			expect.any(String),
			"staging",
		);

		// Explicit `command: deploy --mode staging` without `mode:` input also reports staging, not production.
		vi.clearAllMocks();
		inputs.mode = "";
		inputs.worker = "";
		inputs.command = "deploy --mode staging";
		vi.mocked(cf.runCf).mockResolvedValue({
			exitCode: 0,
			stdout: "ok",
			stderr: "",
			entries: [
				{
					type: "deploy",
					worker_name: "api-staging",
					version_id: "ver-2",
					targets: ["https://api-staging.workers.dev"],
				},
			],
		});

		await run();

		expect(gh.createGitHubDeployment).toHaveBeenCalledWith(
			expect.objectContaining({
				environment: "staging",
				isProduction: false,
				isTransient: false,
			}),
		);

		// Explicit `mode: production` marks deployment as production_environment: true.
		vi.clearAllMocks();
		inputs.mode = "production";
		inputs.command = "";
		vi.mocked(cf.runCf).mockResolvedValue({
			exitCode: 0,
			stdout: "ok",
			stderr: "",
			entries: [
				{
					type: "deploy",
					worker_name: "api",
					version_id: "ver-3",
					targets: ["https://api.workers.dev"],
				},
			],
		});

		await run();

		expect(gh.createGitHubDeployment).toHaveBeenCalledWith(
			expect.objectContaining({
				environment: "production",
				isProduction: true,
				isTransient: false,
			}),
		);
	});

	it("scopes PR preview deployments, comments, and cleanup by mode", async () => {
		inputs.mode = "staging";
		(github.context as { eventName: string; payload: unknown }).eventName =
			"pull_request";
		(github.context as { eventName: string; payload: unknown }).payload = {
			action: "opened",
			pull_request: {
				number: 42,
				head: { repo: { full_name: "org/repo" } },
			},
			repository: { full_name: "org/repo" },
		};

		vi.mocked(cf.runCf).mockResolvedValue({
			exitCode: 0,
			stdout: "",
			stderr: "",
			entries: [
				{
					type: "preview",
					worker_name: "api-staging",
					preview_id: "prev-1",
					preview_name: "pr-42",
					preview_slug: "pr-42",
					preview_urls: ["https://pr-42.api-staging.workers.dev"],
					deployment_id: "dep-1",
					deployment_urls: [],
				},
			],
		});

		await run();

		expect(gh.createGitHubDeployment).toHaveBeenCalledWith(
			expect.objectContaining({
				environment: "preview/staging/pr-42",
				isProduction: false,
				isTransient: true,
			}),
		);
		expect(gh.upsertPreviewComment).toHaveBeenCalledWith(
			expect.objectContaining({
				prNumber: 42,
				workerName: "api-staging",
				mode: "staging",
				previewName: "pr-42",
			}),
		);
		expect(gh.writePreviewSummary).toHaveBeenCalledWith(
			expect.objectContaining({ preview_name: "pr-42" }),
			"api-staging",
			expect.any(String),
			"staging",
		);

		vi.clearAllMocks();
		(github.context as { eventName: string; payload: unknown }).payload = {
			action: "closed",
			pull_request: {
				number: 42,
				head: { repo: { full_name: "org/repo" } },
			},
			repository: { full_name: "org/repo" },
		};
		vi.mocked(cf.runCf).mockResolvedValue({
			exitCode: 0,
			stdout: "",
			stderr: "",
			entries: [],
			resolvedWorker: "api-staging",
		});

		await run();

		expect(cf.runCf).toHaveBeenCalledWith(
			expect.objectContaining({
				args: ["previews", "delete", "pr-42", "--force", "--mode", "staging"],
			}),
		);
		expect(gh.deactivatePreviewDeployments).toHaveBeenCalledWith(
			expect.objectContaining({
				previewName: "pr-42",
				workerName: undefined,
				mode: "staging",
			}),
		);
		expect(gh.markPreviewCommentDeleted).toHaveBeenCalledWith(
			expect.objectContaining({
				prNumber: 42,
				previewName: "pr-42",
				workerName: "api-staging",
				allowDefaultWorkerFallback: true,
				mode: "staging",
			}),
		);
		expect(gh.writePreviewDeletedSummary).toHaveBeenCalledWith(
			expect.objectContaining({
				previewName: "pr-42",
				workerName: "api-staging",
				mode: "staging",
				alreadyDeleted: false,
			}),
		);
	});
});
