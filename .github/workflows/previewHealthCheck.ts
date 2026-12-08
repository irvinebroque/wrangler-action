const rawUrl = process.argv[2];
const pathSuffix = process.argv[3] ?? "";

if (!rawUrl) {
	throw new Error(
		"Please provide the Workers Preview URL as an argument when calling this program.",
	);
}

const targetUrl = new URL(pathSuffix, rawUrl).toString();
const maxAttempts = 5;
const requestTimeoutMs = 10_000;

for (let attempt = 1; attempt <= maxAttempts; attempt++) {
	try {
		const response = await fetch(targetUrl, {
			signal: AbortSignal.timeout(requestTimeoutMs),
		});
		if (response.ok) {
			console.log(
				`Workers Preview is healthy at ${targetUrl}. HTTP status: ${response.status}`,
			);
			process.exit(0);
		}
		throw new Error(
			`Workers Preview is not healthy at ${targetUrl}. HTTP status: ${response.status}`,
		);
	} catch (error) {
		if (attempt === maxAttempts) {
			console.error(error);
			process.exit(1);
		}
		const delayMs = 2000 * 2 ** (attempt - 1);
		await new Promise((resolve) => setTimeout(resolve, delayMs));
	}
}
