import { env, createExecutionContext, waitOnExecutionContext, SELF } from "cloudflare:test";
import { afterAll, describe, expect, it } from "vitest";
import worker from "../src/index";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;
const testHostIds = ["test-host-id", "backfill-host-id", "legacy:unknown"];

afterAll(async () => {
	const placeholders = testHostIds.map(() => "?").join(", ");
	await env.git_client.prepare(`DELETE FROM repo_instances WHERE host_id IN (${placeholders})`).bind(...testHostIds).run();
	await env.git_client.prepare(`DELETE FROM events_v2 WHERE host_id IN (${placeholders})`).bind(...testHostIds).run();
	await env.git_client.prepare(`DELETE FROM hosts WHERE id IN (${placeholders})`).bind(...testHostIds).run();
	await env.git_client.prepare(`DELETE FROM events WHERE repo_url LIKE ?`).bind("%git-ping-test/%").run();
	await env.git_client.prepare(`DELETE FROM repo_instances WHERE repo_id IN (SELECT id FROM repos WHERE owner = ?)`).bind("git-ping-test").run();
	await env.git_client.prepare(`DELETE FROM repo_similarity_edges WHERE repo_id_a IN (SELECT id FROM repos WHERE owner = ?) OR repo_id_b IN (SELECT id FROM repos WHERE owner = ?)`).bind("git-ping-test", "git-ping-test").run();
	await env.git_client.prepare(`DELETE FROM repos WHERE owner = ?`).bind("git-ping-test").run();
});

describe("git-ping worker", () => {
	it("serves the SPA at /", async () => {
		const request = new IncomingRequest("http://example.com/");
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);

		expect(response.headers.get("Content-Type")).toContain("text/html");
		expect(await response.text()).toContain("git-ping graph");
	});

	it("serves the SPA through the integration worker", async () => {
		const response = await SELF.fetch("https://example.com/");

		expect(response.headers.get("Content-Type")).toContain("text/html");
		expect(await response.text()).toContain("git-ping graph");
	});

	it("ingests host-aware repo events", async () => {
		const testEnv = { ...env, HOOK_SECRET: "test-secret" };
		const request = new IncomingRequest("http://example.com/", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Hook-Secret": "test-secret",
			},
			body: JSON.stringify({
				type: "clone",
				repo_url: "git@github.com:git-ping-test/host-aware-demo.git",
				branch: "main",
				commit_hash: "abcdef1234567890",
				dir: "/home/example/demo",
				host_id: "test-host-id",
				host_name: "localhost",
				host_label: "test-host",
				platform: "Linux",
				arch: "x86_64",
			}),
		});
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, testEnv, ctx);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ ok: true, host_id: "test-host-id" });

		const graphResponse = await worker.fetch(
			new IncomingRequest("http://example.com/api/graph?host_id=test-host-id"),
			testEnv,
			createExecutionContext(),
		);
		const graph = await graphResponse.json() as { nodes: Array<{ label: string; host_ids: string[] }> };

		expect(graph.nodes).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ label: "git-ping-test/host-aware-demo", host_ids: ["test-host-id"] }),
			]),
		);
	}, 15_000);

	it("backfills legacy events into host graph records", async () => {
		const testEnv = { ...env, HOOK_SECRET: "test-secret" };
		const legacyRequest = new IncomingRequest("http://example.com/", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Hook-Secret": "test-secret",
			},
			body: JSON.stringify({
				type: "clone",
				repo_url: "https://github.com/git-ping-test/legacy-demo.git",
				branch: "main",
				commit_hash: "1234567890abcdef",
				dir: "/home/example/legacy-demo",
			}),
		});
		await worker.fetch(legacyRequest, testEnv, createExecutionContext());

		const backfillRequest = new IncomingRequest("http://example.com/api/backfill-legacy", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Hook-Secret": "test-secret",
			},
			body: JSON.stringify({
				host_id: "backfill-host-id",
				host_name: "archl",
				host_label: "archl",
				platform: "Linux",
				arch: "x86_64",
				limit: 1,
			}),
		});
		const response = await worker.fetch(backfillRequest, testEnv, createExecutionContext());

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ ok: true, host_id: "backfill-host-id" });
	}, 15_000);
});
