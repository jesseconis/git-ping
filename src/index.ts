/**
 * Welcome to Cloudflare Workers! This is your first worker.
 *
 * - Run `npm run dev` in your terminal to start a development server
 * - Open a browser tab at http://localhost:8787/ to see your worker in action
 * - Run `npm run deploy` to publish your worker
 *
 * Bind resources to your worker in `wrangler.jsonc`. After adding bindings, a type definition for the
 * `Env` object can be regenerated with `npm run cf-typegen`.
 *
 * Learn more at https://developers.cloudflare.com/workers/
 */

export default {
	async fetch(request, env, ctx): Promise<Response> {
		if (request.method === "GET") {
			  const rows = await env.git_client.prepare(`SELECT * FROM events`).all();
			  return new Response(JSON.stringify(rows.results), {
				headers: { "Content-Type": "application/json" }
			  });
		}

		if (request.method === "POST") {
			const secret = request.headers.get("X-Hook-Secret");
			// const allowed = await env.HOOK_SECRET.get()
			if (secret !== env.HOOK_SECRET) {
		  return new Response("Unauthorized", { status: 401 });
		}

		const data = await request.json()

		await env.git_client.prepare(`
		  INSERT INTO events (type, repo_url, branch, commit_hash, dir, hostname)
		  VALUES (?, ?, ?, ?, ?, ?)
		`)
		.bind(
		  data.type,
		  data.repo_url,
		  data.branch,
		  data.commit_hash,
		  data.dir,
			data.hostname
		)
		.run();
		return new Response(JSON.stringify({ ok: true }));
	  }
	  return new Response("Method Not Allowed", { status: 405 });
	}
	} satisfies ExportedHandler<Env>;
