interface Env {
	SECRET1?: string;
	SECRET2?: string;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/secret-health-check") {
			if (env.SECRET1 && env.SECRET2) {
				return new Response("OK", { status: 200 });
			}
			return new Response("Missing secrets", { status: 500 });
		}

		return new Response("OK", { status: 200 });
	},
};
