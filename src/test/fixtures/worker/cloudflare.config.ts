import { defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => ({
	worker: {
		name:
			mode === "staging"
				? "cf-action-test-worker-staging"
				: "cf-action-test-worker",
		entrypoint,
		compatibilityDate: "2026-05-18",
	},
}));
