import { defineConfig } from "vite-plus";

export default defineConfig({
	fmt: {
		printWidth: 80,
		singleQuote: false,
		semi: true,
		useTabs: true,
		trailingComma: "all",
		sortImports: {
			groups: ["builtin", "external", "parent", "sibling", "index", "type"],
			newlinesBetween: false,
		},
		sortPackageJson: {},
		ignorePatterns: [
			// Changesets owns this prerelease state file and writes its own JSON style.
			".changeset/pre.json",
			// Lockfiles are managed by npm.
			"**/package-lock.json",
		],
	},
	lint: {
		plugins: ["oxc", "typescript", "import", "unicorn", "node"],
		categories: {
			correctness: "error",
		},
		options: {
			typeAware: true,
			typeCheck: true,
			denyWarnings: true,
		},
		rules: {
			"typescript/no-explicit-any": "error",
			"typescript/no-non-null-assertion": "error",
			"typescript/consistent-type-imports": "error",
			"no-shadow": [
				"error",
				{
					allow: ["expect"],
				},
			],
			"no-unused-vars": [
				"error",
				{
					argsIgnorePattern: "^_",
					varsIgnorePattern: "^_",
					ignoreRestSiblings: true,
					fix: {
						imports: "fix",
					},
				},
			],
			curly: ["error", "all"],
			"vite-plus/prefer-vite-plus-imports": "error",
		},
		ignorePatterns: ["dist/**", "src/test/fixtures/**"],
		jsPlugins: [
			{
				name: "vite-plus",
				specifier: "vite-plus/oxlint-plugin",
			},
		],
	},
	test: {
		include: ["src/**/*.test.ts"],
	},
	pack: {
		entry: { index: "src/index.ts" },
		format: ["esm"],
		platform: "node",
		target: "node24",
		outDir: "dist",
		clean: true,
		dts: false,
		sourcemap: false,
		minify: true,
		shims: true,
		deps: {
			alwaysBundle: [/.*/],
			onlyBundle: false,
		},
		outputOptions: {
			codeSplitting: false,
			comments: {
				legal: true,
			},
		},
	},
});
