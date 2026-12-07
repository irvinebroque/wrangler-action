import { defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "cf-action-test-worker",
		entrypoint,
		compatibilityDate: "2026-05-18",
	},
});
