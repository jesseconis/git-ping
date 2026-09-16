const EMBEDDING_MODEL = "@cf/baai/bge-base-en-v1.5";
const REPO_VECTOR_TOP_K = 10;

type EventPayload = Record<string, unknown>;

type RepoIdentity = {
	id: string;
	canonicalUrl: string;
	provider: string | null;
	owner: string | null;
	name: string | null;
};

type HostIdentity = {
	id: string;
	hostName: string;
	hostLabel: string | null;
	platform: string | null;
	arch: string | null;
};

type RepoRow = {
	id: string;
	canonical_url: string;
	provider: string | null;
	owner: string | null;
	name: string | null;
	description: string | null;
	primary_language: string | null;
	topics_json: string | null;
};

type GraphNodeRow = RepoRow & {
	host_ids: string | null;
	host_names: string | null;
	host_labels: string | null;
	instance_count: number;
};

type EdgeRow = {
	repo_id_a: string;
	repo_id_b: string;
	score: number;
	semantic_score: number | null;
	metadata_score: number | null;
	components_json: string | null;
	model_version: string | null;
	computed_at: string;
};

type LegacyEventRow = {
	id: number;
	type: string;
	repo_url: string;
	branch: string | null;
	commit_hash: string | null;
	dir: string | null;
};

type EmbeddingResponse = {
	shape: number[];
	data: number[][];
};

type AppEnv = Env & {
	HOOK_SECRET: string;
};

let schemaReady: Promise<void> | undefined;

const schemaStatements = [
	`CREATE TABLE IF NOT EXISTS events (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		type TEXT NOT NULL,
		repo_url TEXT NOT NULL,
		branch TEXT,
		commit_hash TEXT,
		dir TEXT,
		timestamp TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE TABLE IF NOT EXISTS hosts (
		id TEXT PRIMARY KEY,
		host_name TEXT NOT NULL,
		host_label TEXT,
		platform TEXT,
		arch TEXT,
		first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
		last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE TABLE IF NOT EXISTS repos (
		id TEXT PRIMARY KEY,
		canonical_url TEXT NOT NULL UNIQUE,
		provider TEXT,
		owner TEXT,
		name TEXT,
		description TEXT,
		primary_language TEXT,
		topics_json TEXT,
		readme_summary TEXT,
		embedding_model TEXT,
		embedding_updated_at TEXT,
		created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
		updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE TABLE IF NOT EXISTS repo_instances (
		id TEXT PRIMARY KEY,
		repo_id TEXT NOT NULL,
		host_id TEXT NOT NULL,
		dir TEXT NOT NULL DEFAULT '',
		branch TEXT,
		commit_hash TEXT,
		first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
		last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
		is_present INTEGER NOT NULL DEFAULT 1,
		UNIQUE(repo_id, host_id, dir),
		FOREIGN KEY(repo_id) REFERENCES repos(id),
		FOREIGN KEY(host_id) REFERENCES hosts(id)
	)`,
	`CREATE TABLE IF NOT EXISTS events_v2 (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		type TEXT NOT NULL,
		repo_id TEXT NOT NULL,
		host_id TEXT NOT NULL,
		repo_url TEXT NOT NULL,
		dir TEXT,
		branch TEXT,
		commit_hash TEXT,
		timestamp TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
		FOREIGN KEY(repo_id) REFERENCES repos(id),
		FOREIGN KEY(host_id) REFERENCES hosts(id)
	)`,
	`CREATE TABLE IF NOT EXISTS repo_similarity_edges (
		repo_id_a TEXT NOT NULL,
		repo_id_b TEXT NOT NULL,
		score REAL NOT NULL,
		semantic_score REAL,
		metadata_score REAL,
		components_json TEXT,
		model_version TEXT,
		computed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
		PRIMARY KEY(repo_id_a, repo_id_b),
		FOREIGN KEY(repo_id_a) REFERENCES repos(id),
		FOREIGN KEY(repo_id_b) REFERENCES repos(id)
	)`,
	`CREATE INDEX IF NOT EXISTS idx_repo_instances_host ON repo_instances(host_id, is_present)`,
	`CREATE INDEX IF NOT EXISTS idx_repo_instances_repo ON repo_instances(repo_id)`,
	`CREATE INDEX IF NOT EXISTS idx_events_v2_host ON events_v2(host_id, id DESC)`,
	`CREATE INDEX IF NOT EXISTS idx_events_v2_repo ON events_v2(repo_id, id DESC)`,
	`CREATE INDEX IF NOT EXISTS idx_similarity_score ON repo_similarity_edges(score DESC)`,
];

export default {
	async fetch(request, env): Promise<Response> {
		const url = new URL(request.url);
		const pathname = normalizePath(url.pathname);

		if (request.method === "OPTIONS") {
			return new Response(null, { headers: corsHeaders() });
		}

		try {
			if (request.method === "GET" && pathname === "/") {
				return html(renderSpa());
			}

			if (request.method === "GET" && (pathname === "/raw" || pathname === "/api/events")) {
				await ensureSchema(env.git_client);
				return handleRawEvents(url, env.git_client);
			}

			if (request.method === "GET" && pathname === "/api/hosts") {
				await ensureSchema(env.git_client);
				return handleHosts(env.git_client);
			}

			if (request.method === "GET" && pathname === "/api/graph") {
				await ensureSchema(env.git_client);
				return handleGraph(url, env.git_client);
			}

			if (request.method === "GET" && pathname === "/api/repos") {
				await ensureSchema(env.git_client);
				return handleRepos(env.git_client);
			}

			if (request.method === "POST" && pathname === "/api/backfill-legacy") {
				const unauthorized = requireSecret(request, env);
				if (unauthorized) return unauthorized;

				await ensureSchema(env.git_client);
				return handleBackfillLegacy(request, env.git_client);
			}

			if (request.method === "POST" && pathname === "/api/enrich") {
				const unauthorized = requireSecret(request, env);
				if (unauthorized) return unauthorized;

				await ensureSchema(env.git_client);
				return handleEnrich(request, url, env);
			}

			if (request.method === "POST") {
				const unauthorized = requireSecret(request, env);
				if (unauthorized) return unauthorized;

				await ensureSchema(env.git_client);
				return handleIngest(request, env.git_client);
			}

			return text("Not Found", { status: 404 });
		} catch (error) {
			const message = error instanceof Error ? error.message : "Unknown error";
			return json({ ok: false, error: message }, { status: 500 });
		}
	},
} satisfies ExportedHandler<AppEnv>;

async function ensureSchema(db: D1Database): Promise<void> {
	if (!schemaReady) {
		schemaReady = applySchema(db).catch((error) => {
			schemaReady = undefined;
			throw error;
		});
	}

	await schemaReady;
}

async function applySchema(db: D1Database): Promise<void> {
	for (const statement of schemaStatements) {
		await db.prepare(statement).run();
	}
}

async function handleIngest(request: Request, db: D1Database): Promise<Response> {
	const payload = await readPayload(request);
	const repoUrl = optionalString(payload.repo_url) ?? optionalString(payload.repoUrl);

	if (!repoUrl) {
		return json({ ok: false, error: "Missing repo_url" }, { status: 400 });
	}

	const repo = await getRepoIdentity(repoUrl);
	const host = getHostIdentity(payload, request);
	const type = optionalString(payload.type) ?? "unknown";
	const dir = optionalString(payload.dir) ?? optionalString(payload.path) ?? "";
	const branch = optionalString(payload.branch);
	const commitHash = optionalString(payload.commit_hash) ?? optionalString(payload.commitHash);
	const instanceId = await sha256Hex(`${host.id}\u0000${repo.id}\u0000${dir}`);
	const topicsJson = getTopicsJson(payload);

	await upsertHost(db, host);
	await upsertRepo(db, repo, {
		description: optionalString(payload.description),
		primaryLanguage: optionalString(payload.primary_language) ?? optionalString(payload.primaryLanguage),
		topicsJson,
	});
	await upsertRepoInstance(db, {
		id: instanceId,
		repoId: repo.id,
		hostId: host.id,
		dir,
		branch,
		commitHash,
	});

	await db
		.prepare(
			`INSERT INTO events (type, repo_url, branch, commit_hash, dir)
			 VALUES (?, ?, ?, ?, ?)`,
		)
		.bind(type, repoUrl, branch, commitHash, dir)
		.run();

	await db
		.prepare(
			`INSERT INTO events_v2 (type, repo_id, host_id, repo_url, dir, branch, commit_hash)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		)
		.bind(type, repo.id, host.id, repoUrl, dir, branch, commitHash)
		.run();

	return json({ ok: true, repo_id: repo.id, host_id: host.id, instance_id: instanceId });
}

async function handleBackfillLegacy(request: Request, db: D1Database): Promise<Response> {
	const payload = await readPayload(request);
	const hostId = optionalString(payload.host_id) ?? optionalString(payload.hostId);
	const hostName = optionalString(payload.host_name) ?? optionalString(payload.hostName) ?? optionalString(payload.hostname);

	if (!hostId || !hostName) {
		return json({ ok: false, error: "host_id and host_name are required" }, { status: 400 });
	}

	const host: HostIdentity = {
		id: hostId,
		hostName,
		hostLabel: optionalString(payload.host_label) ?? optionalString(payload.hostLabel) ?? hostName,
		platform: optionalString(payload.platform),
		arch: optionalString(payload.arch),
	};
	const limit = getPositiveInteger(optionalString(payload.limit), 10000, 50000);
	const rows = await db
		.prepare(
			`SELECT id, type, repo_url, branch, commit_hash, dir
			 FROM events
			 WHERE repo_url IS NOT NULL AND repo_url != ''
			 ORDER BY id ASC
			 LIMIT ?`,
		)
		.bind(limit)
		.all<LegacyEventRow>();

	let repoCount = 0;
	let instanceCount = 0;
	const reposSeen = new Set<string>();
	const instancesSeen = new Set<string>();

	await upsertHost(db, host);

	for (const row of rows.results ?? []) {
		const repo = await getRepoIdentity(row.repo_url);
		const dir = row.dir ?? "";
		const instanceId = await sha256Hex(`${host.id}\u0000${repo.id}\u0000${dir}`);

		await upsertRepo(db, repo, {
			description: null,
			primaryLanguage: null,
			topicsJson: null,
		});
		await upsertRepoInstance(db, {
			id: instanceId,
			repoId: repo.id,
			hostId: host.id,
			dir,
			branch: row.branch,
			commitHash: row.commit_hash,
		});

		reposSeen.add(repo.id);
		instancesSeen.add(instanceId);
	}

	repoCount = reposSeen.size;
	instanceCount = instancesSeen.size;

	return json({
		ok: true,
		host_id: host.id,
		host_name: host.hostName,
		legacy_events_scanned: rows.results?.length ?? 0,
		repos_backfilled: repoCount,
		instances_backfilled: instanceCount,
	});
}

async function handleRawEvents(url: URL, db: D1Database): Promise<Response> {
	const limit = getPositiveInteger(url.searchParams.get("limit"), 250, 1000);
	const rows = await db.prepare(`SELECT * FROM events ORDER BY id DESC LIMIT ?`).bind(limit).all();

	return json(rows.results ?? []);
}

async function handleHosts(db: D1Database): Promise<Response> {
	const rows = await db
		.prepare(
			`SELECT id, host_name, host_label, platform, arch, first_seen_at, last_seen_at
			 FROM hosts
			 ORDER BY COALESCE(host_label, host_name, id)`,
		)
		.all();

	return json({ hosts: rows.results ?? [] });
}

async function handleRepos(db: D1Database): Promise<Response> {
	const rows = await db
		.prepare(
			`SELECT id, canonical_url, provider, owner, name, description, primary_language, topics_json, updated_at
			 FROM repos
			 ORDER BY COALESCE(owner || '/' || name, canonical_url)`,
		)
		.all();

	return json({ repos: rows.results ?? [] });
}

async function handleGraph(url: URL, db: D1Database): Promise<Response> {
	const hostId = optionalString(url.searchParams.get("host_id"));
	const minScore = getNumber(url.searchParams.get("min_score"), 0);
	const edgeLimit = getPositiveInteger(url.searchParams.get("edge_limit"), 500, 2000);

	const nodeResult = hostId
		? await db
				.prepare(
					`SELECT r.id, r.canonical_url, r.provider, r.owner, r.name, r.description,
						r.primary_language, r.topics_json,
						GROUP_CONCAT(DISTINCT ri.host_id) AS host_ids,
						GROUP_CONCAT(DISTINCT h.host_name) AS host_names,
						GROUP_CONCAT(DISTINCT COALESCE(h.host_label, h.host_name, h.id)) AS host_labels,
						COUNT(DISTINCT ri.id) AS instance_count
					 FROM repos r
					 JOIN repo_instances ri ON ri.repo_id = r.id
					 JOIN hosts h ON h.id = ri.host_id
					 WHERE ri.is_present = 1 AND ri.host_id = ?
					 GROUP BY r.id
					 ORDER BY COALESCE(r.owner || '/' || r.name, r.canonical_url)`,
				)
				.bind(hostId)
				.all<GraphNodeRow>()
		: await db
				.prepare(
					`SELECT r.id, r.canonical_url, r.provider, r.owner, r.name, r.description,
						r.primary_language, r.topics_json,
						GROUP_CONCAT(DISTINCT ri.host_id) AS host_ids,
						GROUP_CONCAT(DISTINCT h.host_name) AS host_names,
						GROUP_CONCAT(DISTINCT COALESCE(h.host_label, h.host_name, h.id)) AS host_labels,
						COUNT(DISTINCT ri.id) AS instance_count
					 FROM repos r
					 JOIN repo_instances ri ON ri.repo_id = r.id
					 JOIN hosts h ON h.id = ri.host_id
					 WHERE ri.is_present = 1
					 GROUP BY r.id
					 ORDER BY COALESCE(r.owner || '/' || r.name, r.canonical_url)`,
				)
				.all<GraphNodeRow>();

	const nodes = (nodeResult.results ?? []).map((row) => ({
		id: row.id,
		label: getRepoLabel(row),
		url: row.canonical_url,
		provider: row.provider,
		owner: row.owner,
		name: row.name,
		description: row.description,
		language: row.primary_language,
		topics: parseTopics(row.topics_json),
		host_ids: splitCsv(row.host_ids),
		host_names: splitCsv(row.host_names),
		host_labels: splitCsv(row.host_labels),
		instance_count: Number(row.instance_count ?? 0),
	}));
	const visibleRepoIds = new Set(nodes.map((node) => node.id));

	const edgeResult = await db
		.prepare(
			`SELECT repo_id_a, repo_id_b, score, semantic_score, metadata_score,
				components_json, model_version, computed_at
			 FROM repo_similarity_edges
			 WHERE score >= ?
			 ORDER BY score DESC
			 LIMIT ?`,
		)
		.bind(minScore, edgeLimit)
		.all<EdgeRow>();
	const edges = (edgeResult.results ?? [])
		.filter((edge) => visibleRepoIds.has(edge.repo_id_a) && visibleRepoIds.has(edge.repo_id_b))
		.map((edge) => ({
			source: edge.repo_id_a,
			target: edge.repo_id_b,
			score: Number(edge.score),
			semantic_score: edge.semantic_score === null ? null : Number(edge.semantic_score),
			metadata_score: edge.metadata_score === null ? null : Number(edge.metadata_score),
			components: parseObject(edge.components_json),
			model_version: edge.model_version,
			computed_at: edge.computed_at,
		}));

	return json({ nodes, edges, filters: { host_id: hostId, min_score: minScore } });
}

async function handleEnrich(request: Request, url: URL, env: AppEnv): Promise<Response> {
	const payload = request.headers.get("Content-Type")?.includes("application/json")
		? await readPayload(request)
		: {};
	const repoId = optionalString(payload.repo_id) ?? optionalString(url.searchParams.get("repo_id"));
	const limit = getPositiveInteger(optionalString(payload.limit) ?? url.searchParams.get("limit"), 25, 50);
	const minScore = getNumber(optionalString(payload.min_score) ?? url.searchParams.get("min_score"), 0.65);

	const repoResult = repoId
		? await env.git_client
				.prepare(
					`SELECT id, canonical_url, provider, owner, name, description, primary_language, topics_json
					 FROM repos
					 WHERE id = ?
					 LIMIT 1`,
				)
				.bind(repoId)
				.all<RepoRow>()
		: await env.git_client
				.prepare(
					`SELECT id, canonical_url, provider, owner, name, description, primary_language, topics_json
					 FROM repos
					 ORDER BY embedding_updated_at IS NOT NULL, updated_at DESC
					 LIMIT ?`,
				)
				.bind(limit)
				.all<RepoRow>();
	const repos = repoResult.results ?? [];

	if (repos.length === 0) {
		return json({ ok: true, enriched: 0, edges_written: 0 });
	}

	const cards = repos.map(buildRepoCard);
	const embeddings = (await env.AI.run(EMBEDDING_MODEL, { text: cards })) as EmbeddingResponse;

	if (!embeddings.data || embeddings.data.length !== repos.length) {
		return json({ ok: false, error: "Embedding response did not match repo count" }, { status: 502 });
	}

	await env.REPO_VECTORS.upsert(
		repos.map((repo, index) => ({
			id: repo.id,
			values: embeddings.data[index],
			metadata: {
				repo_id: repo.id,
				canonical_url: repo.canonical_url,
				provider: repo.provider ?? "",
				owner: repo.owner ?? "",
				name: repo.name ?? "",
				language: repo.primary_language ?? "",
			},
		})),
	);

	let edgesWritten = 0;
	for (const [index, repo] of repos.entries()) {
		await env.git_client
			.prepare(
				`UPDATE repos
				 SET embedding_model = ?, embedding_updated_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
				 WHERE id = ?`,
			)
			.bind(EMBEDDING_MODEL, repo.id)
			.run();

		const matches = await env.REPO_VECTORS.query(embeddings.data[index], {
			topK: REPO_VECTOR_TOP_K,
			returnMetadata: "all",
		});

		for (const match of matches.matches) {
			if (match.id === repo.id) continue;

			const score = Number(match.score);
			if (!Number.isFinite(score) || score < minScore) continue;

			const [repoIdA, repoIdB] = [repo.id, match.id].sort();
			await upsertSimilarityEdge(env.git_client, {
				repoIdA,
				repoIdB,
				score,
				components: {
					semantic: score,
					source: "vectorize",
				},
			});
			edgesWritten += 1;
		}
	}

	return json({
		ok: true,
		enriched: repos.length,
		edges_written: edgesWritten,
		model: EMBEDDING_MODEL,
		min_score: minScore,
	});
}

async function upsertHost(db: D1Database, host: HostIdentity): Promise<void> {
	await db
		.prepare(
			`INSERT INTO hosts (id, host_name, host_label, platform, arch)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
				host_name = excluded.host_name,
				host_label = COALESCE(excluded.host_label, hosts.host_label),
				platform = COALESCE(excluded.platform, hosts.platform),
				arch = COALESCE(excluded.arch, hosts.arch),
				last_seen_at = CURRENT_TIMESTAMP`,
		)
		.bind(host.id, host.hostName, host.hostLabel, host.platform, host.arch)
		.run();
}

async function upsertRepo(
	db: D1Database,
	repo: RepoIdentity,
	metadata: { description: string | null; primaryLanguage: string | null; topicsJson: string | null },
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO repos (id, canonical_url, provider, owner, name, description, primary_language, topics_json)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
				canonical_url = excluded.canonical_url,
				provider = COALESCE(excluded.provider, repos.provider),
				owner = COALESCE(excluded.owner, repos.owner),
				name = COALESCE(excluded.name, repos.name),
				description = COALESCE(excluded.description, repos.description),
				primary_language = COALESCE(excluded.primary_language, repos.primary_language),
				topics_json = COALESCE(excluded.topics_json, repos.topics_json),
				updated_at = CURRENT_TIMESTAMP`,
		)
		.bind(
			repo.id,
			repo.canonicalUrl,
			repo.provider,
			repo.owner,
			repo.name,
			metadata.description,
			metadata.primaryLanguage,
			metadata.topicsJson,
		)
		.run();
}

async function upsertRepoInstance(
	db: D1Database,
	instance: {
		id: string;
		repoId: string;
		hostId: string;
		dir: string;
		branch: string | null;
		commitHash: string | null;
	},
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO repo_instances (id, repo_id, host_id, dir, branch, commit_hash)
			 VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT(repo_id, host_id, dir) DO UPDATE SET
				branch = excluded.branch,
				commit_hash = excluded.commit_hash,
				is_present = 1,
				last_seen_at = CURRENT_TIMESTAMP`,
		)
		.bind(instance.id, instance.repoId, instance.hostId, instance.dir, instance.branch, instance.commitHash)
		.run();
}

async function upsertSimilarityEdge(
	db: D1Database,
	edge: { repoIdA: string; repoIdB: string; score: number; components: Record<string, unknown> },
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO repo_similarity_edges (
				repo_id_a, repo_id_b, score, semantic_score, metadata_score, components_json, model_version
			 ) VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(repo_id_a, repo_id_b) DO UPDATE SET
				score = excluded.score,
				semantic_score = excluded.semantic_score,
				metadata_score = excluded.metadata_score,
				components_json = excluded.components_json,
				model_version = excluded.model_version,
				computed_at = CURRENT_TIMESTAMP`,
		)
		.bind(
			edge.repoIdA,
			edge.repoIdB,
			edge.score,
			edge.score,
			null,
			JSON.stringify(edge.components),
			EMBEDDING_MODEL,
		)
		.run();
}

async function readPayload(request: Request): Promise<EventPayload> {
	try {
		const payload = await request.json();
		return payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as EventPayload) : {};
	} catch {
		return {};
	}
}

async function getRepoIdentity(repoUrl: string): Promise<RepoIdentity> {
	const identity = canonicalizeRepoUrl(repoUrl);
	return {
		...identity,
		id: await sha256Hex(identity.canonicalUrl),
	};
}

function canonicalizeRepoUrl(repoUrl: string): Omit<RepoIdentity, "id"> {
	let text = repoUrl.trim().replace(/\/+$/g, "").replace(/\.git$/i, "");
	const scpLike = text.match(/^(?:ssh:\/\/)?git@([^:/]+)[:/]([^/]+)\/(.+)$/i);

	if (scpLike) {
		const host = scpLike[1].toLowerCase();
		const owner = scpLike[2];
		const name = scpLike[3].replace(/\/+$/g, "").replace(/\.git$/i, "");
		return {
			canonicalUrl: `https://${host}/${owner}/${name}`,
			provider: getProvider(host),
			owner,
			name,
		};
	}

	if (!/^[a-z][a-z\d+.-]*:\/\//i.test(text)) {
		text = `https://${text}`;
	}

	try {
		const url = new URL(text);
		const host = url.hostname.toLowerCase();
		const parts = url.pathname.split("/").filter(Boolean);
		const owner = parts[0] ?? null;
		const name = parts[1]?.replace(/\.git$/i, "") ?? null;
		const canonicalUrl = owner && name ? `https://${host}/${owner}/${name}` : text;

		return {
			canonicalUrl,
			provider: getProvider(host),
			owner,
			name,
		};
	} catch {
		return {
			canonicalUrl: repoUrl.trim(),
			provider: null,
			owner: null,
			name: null,
		};
	}
}

function getHostIdentity(payload: EventPayload, request: Request): HostIdentity {
	const hostName =
		optionalString(payload.host_name) ??
		optionalString(payload.hostname) ??
		optionalString(request.headers.get("X-Git-Ping-Host-Name")) ??
		"unknown";
	const explicitHostId =
		optionalString(payload.host_id) ??
		optionalString(payload.host_uuid) ??
		optionalString(payload.machine_id) ??
		optionalString(request.headers.get("X-Git-Ping-Host-Id"));

	return {
		id: explicitHostId ?? `legacy:${slugify(hostName)}`,
		hostName,
		hostLabel: optionalString(payload.host_label) ?? optionalString(request.headers.get("X-Git-Ping-Host-Label")),
		platform: optionalString(payload.platform),
		arch: optionalString(payload.arch),
	};
}

async function sha256Hex(value: string): Promise<string> {
	const data = new TextEncoder().encode(value);
	const hash = await crypto.subtle.digest("SHA-256", data);
	return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function buildRepoCard(repo: RepoRow): string {
	const topics = parseTopics(repo.topics_json);
	return [
		`Repository: ${getRepoLabel(repo)}`,
		`URL: ${repo.canonical_url}`,
		repo.provider ? `Provider: ${repo.provider}` : null,
		repo.primary_language ? `Language: ${repo.primary_language}` : null,
		topics.length > 0 ? `Topics: ${topics.join(", ")}` : null,
		repo.description ? `Description: ${repo.description}` : null,
	]
		.filter(Boolean)
		.join("\n");
}

function getRepoLabel(repo: Pick<RepoRow, "canonical_url" | "owner" | "name">): string {
	return repo.owner && repo.name ? `${repo.owner}/${repo.name}` : repo.name ?? repo.canonical_url;
}

function getProvider(host: string): string {
	if (host === "github.com" || host.endsWith(".github.com")) return "github";
	if (host === "gitlab.com" || host.endsWith(".gitlab.com")) return "gitlab";
	return host;
}

function getTopicsJson(payload: EventPayload): string | null {
	if (Array.isArray(payload.topics)) {
		return JSON.stringify(payload.topics.map((topic) => String(topic)).filter(Boolean));
	}

	return optionalString(payload.topics_json) ?? optionalString(payload.topicsJson);
}

function parseTopics(value: string | null): string[] {
	if (!value) return [];

	try {
		const parsed = JSON.parse(value) as unknown;
		return Array.isArray(parsed) ? parsed.map((topic) => String(topic)).filter(Boolean) : [];
	} catch {
		return [];
	}
}

function parseObject(value: string | null): Record<string, unknown> | null {
	if (!value) return null;

	try {
		const parsed = JSON.parse(value) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

function splitCsv(value: string | null): string[] {
	return value ? value.split(",").map((item) => item.trim()).filter(Boolean) : [];
}

function optionalString(value: unknown): string | null {
	if (typeof value === "string") {
		const trimmed = value.trim();
		return trimmed.length > 0 ? trimmed : null;
	}

	if (typeof value === "number" || typeof value === "boolean") {
		return String(value);
	}

	return null;
}

function slugify(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_.:-]+/g, "-")
		.replace(/^-+|-+$/g, "") || "unknown";
}

function getPositiveInteger(value: unknown, fallback: number, max: number): number {
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed <= 0) return fallback;
	return Math.min(parsed, max);
}

function getNumber(value: unknown, fallback: number): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizePath(pathname: string): string {
	return pathname.length > 1 ? pathname.replace(/\/+$/g, "") : pathname;
}

function requireSecret(request: Request, env: AppEnv): Response | null {
	const secret = request.headers.get("X-Hook-Secret");
	return secret === env.HOOK_SECRET ? null : text("Unauthorized", { status: 401 });
}

function json(data: unknown, init: ResponseInit = {}): Response {
	return Response.json(data, {
		...init,
		headers: {
			...corsHeaders(),
			...init.headers,
		},
	});
}

function html(body: string, init: ResponseInit = {}): Response {
	return new Response(body, {
		...init,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			...corsHeaders(),
			...init.headers,
		},
	});
}

function text(body: string, init: ResponseInit = {}): Response {
	return new Response(body, {
		...init,
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
			...corsHeaders(),
			...init.headers,
		},
	});
}

function corsHeaders(): HeadersInit {
	return {
		"Access-Control-Allow-Origin": "*",
		"Access-Control-Allow-Methods": "GET,POST,OPTIONS",
		"Access-Control-Allow-Headers": "Content-Type,X-Hook-Secret,X-Git-Ping-Host-Id,X-Git-Ping-Host-Name,X-Git-Ping-Host-Label",
	};
}

function renderSpa(): string {
	return `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>git-ping graph</title>
	<style>
		:root {
			color-scheme: dark;
			font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
			background: #080b12;
			color: #e7edf7;
		}
		* { box-sizing: border-box; }
		body { margin: 0; min-height: 100vh; background: radial-gradient(circle at 20% 20%, #17213a 0, transparent 28rem), #080b12; }
		a { color: #8ec5ff; }
		.shell { display: grid; grid-template-rows: auto 1fr; min-height: 100vh; }
		header { display: flex; gap: 1rem; align-items: center; justify-content: space-between; padding: 1rem clamp(1rem, 3vw, 2rem); border-bottom: 1px solid rgba(255,255,255,.08); background: rgba(8,11,18,.78); backdrop-filter: blur(18px); }
		h1 { margin: 0; font-size: clamp(1.35rem, 4vw, 2.2rem); letter-spacing: -.04em; }
		.subtitle { color: #9aa9bd; margin-top: .2rem; font-size: .92rem; }
		.controls { display: flex; gap: .8rem; align-items: end; flex-wrap: wrap; }
		label { display: grid; gap: .35rem; color: #9aa9bd; font-size: .78rem; text-transform: uppercase; letter-spacing: .08em; }
		select, input { background: rgba(255,255,255,.07); border: 1px solid rgba(255,255,255,.16); color: #e7edf7; border-radius: .7rem; padding: .65rem .75rem; min-width: 11rem; }
		input[type="range"] { padding-inline: 0; min-width: 9rem; accent-color: #7dd3fc; }
		button { cursor: pointer; background: linear-gradient(135deg, #67e8f9, #818cf8); color: #06101b; border: 0; border-radius: .7rem; padding: .72rem .95rem; font-weight: 700; }
		main { display: grid; grid-template-columns: minmax(0, 1fr) 22rem; gap: 1rem; padding: 1rem; min-height: 0; }
		.panel, .graph { border: 1px solid rgba(255,255,255,.1); background: rgba(10,15,25,.72); box-shadow: 0 1rem 4rem rgba(0,0,0,.28); border-radius: 1rem; overflow: hidden; }
		.graph { min-height: calc(100vh - 8rem); position: relative; }
		svg { width: 100%; height: 100%; min-height: calc(100vh - 8rem); display: block; }
		.empty { position: absolute; inset: 0; display: grid; place-items: center; color: #9aa9bd; text-align: center; padding: 2rem; pointer-events: none; }
		.panel { padding: 1rem; align-self: start; max-height: calc(100vh - 8rem); overflow: auto; }
		.statgrid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .7rem; margin-bottom: 1rem; }
		.stat { background: rgba(255,255,255,.06); border-radius: .8rem; padding: .8rem; }
		.stat b { display: block; font-size: 1.35rem; }
		.stat span { color: #9aa9bd; font-size: .78rem; text-transform: uppercase; letter-spacing: .08em; }
		.repo { padding: .75rem 0; border-top: 1px solid rgba(255,255,255,.08); }
		.repo strong { display: block; font-size: .95rem; }
		.repo small { color: #9aa9bd; overflow-wrap: anywhere; }
		.legend { display: flex; flex-wrap: wrap; gap: .45rem; margin: .7rem 0 1rem; }
		.pill { border: 1px solid rgba(255,255,255,.12); color: #c9d7ea; border-radius: 999px; padding: .25rem .55rem; font-size: .78rem; }
		.edge { stroke: rgba(142,197,255,.38); }
		.node { cursor: pointer; stroke: rgba(255,255,255,.78); stroke-width: 1.2; }
		.node-label { fill: #d9e7f7; font-size: 12px; paint-order: stroke; stroke: #08101c; stroke-width: 4px; stroke-linejoin: round; pointer-events: none; }
		@media (max-width: 880px) {
			header { align-items: stretch; flex-direction: column; }
			main { grid-template-columns: 1fr; }
			.graph, svg { min-height: 65vh; }
			.panel { max-height: none; }
		}
	</style>
</head>
<body>
	<div class="shell">
		<header>
			<div>
				<h1>git-ping graph</h1>
				<div class="subtitle">Host-filtered repository map powered by D1 edges and Vectorize similarity.</div>
			</div>
			<div class="controls">
				<label>Host<select id="hostFilter"><option value="">All hosts</option></select></label>
				<label>Min score <span id="scoreValue">0.65</span><input id="scoreFilter" type="range" min="0" max="1" value="0.65" step="0.01"></label>
				<button id="refreshButton" type="button">Refresh</button>
				<a href="/raw">Raw</a>
			</div>
		</header>
		<main>
			<section class="graph">
				<svg id="graph" role="img" aria-label="Repository graph"></svg>
				<div id="empty" class="empty">Loading graph...</div>
			</section>
			<aside class="panel">
				<div class="statgrid">
					<div class="stat"><b id="nodeCount">0</b><span>repos</span></div>
					<div class="stat"><b id="edgeCount">0</b><span>edges</span></div>
				</div>
				<div><strong>Languages</strong><div id="legend" class="legend"></div></div>
				<div><strong>Visible repositories</strong><div id="repoList"></div></div>
			</aside>
		</main>
	</div>
	<script>
		const state = { hosts: [], graph: { nodes: [], edges: [] } };
		const hostFilter = document.getElementById('hostFilter');
		const scoreFilter = document.getElementById('scoreFilter');
		const scoreValue = document.getElementById('scoreValue');
		const refreshButton = document.getElementById('refreshButton');
		const svg = document.getElementById('graph');
		const empty = document.getElementById('empty');
		const colors = ['#67e8f9', '#a78bfa', '#f472b6', '#facc15', '#4ade80', '#fb7185', '#60a5fa', '#f59e0b'];

		refreshButton.addEventListener('click', loadGraph);
		hostFilter.addEventListener('change', loadGraph);
		scoreFilter.addEventListener('input', () => { scoreValue.textContent = Number(scoreFilter.value).toFixed(2); });
		scoreFilter.addEventListener('change', loadGraph);

		async function loadHosts() {
			const res = await fetch('/api/hosts');
			const data = await res.json();
			state.hosts = data.hosts || [];
			hostFilter.innerHTML = '<option value="">All hosts</option>' + state.hosts.map((host) => {
				const label = host.host_label || host.host_name || host.id;
				return '<option value="' + escapeHtml(host.id) + '">' + escapeHtml(label) + '</option>';
			}).join('');
		}

		async function loadGraph() {
			empty.textContent = 'Loading graph...';
			empty.style.display = 'grid';
			const params = new URLSearchParams();
			if (hostFilter.value) params.set('host_id', hostFilter.value);
			params.set('min_score', scoreFilter.value);
			const res = await fetch('/api/graph?' + params.toString());
			state.graph = await res.json();
			renderGraph();
		}

		function renderGraph() {
			const nodes = state.graph.nodes || [];
			const edges = state.graph.edges || [];
			document.getElementById('nodeCount').textContent = nodes.length;
			document.getElementById('edgeCount').textContent = edges.length;
			renderLegend(nodes);
			renderRepoList(nodes);

			if (!nodes.length) {
				svg.replaceChildren();
				empty.textContent = 'No repositories are visible for this filter yet.';
				empty.style.display = 'grid';
				return;
			}

			empty.style.display = 'none';

			const width = svg.clientWidth || 900;
			const height = svg.clientHeight || 650;
			const layout = buildLayout(nodes, edges, width, height);
			const byId = new Map(layout.map((node) => [node.id, node]));
			const langColors = languageColors(nodes);
			const children = [];

			for (const edge of edges) {
				const source = byId.get(edge.source);
				const target = byId.get(edge.target);
				if (!source || !target) continue;
				const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
				line.setAttribute('class', 'edge');
				line.setAttribute('x1', source.x);
				line.setAttribute('y1', source.y);
				line.setAttribute('x2', target.x);
				line.setAttribute('y2', target.y);
				line.setAttribute('stroke-width', String(1 + Math.max(0, edge.score - 0.5) * 5));
				children.push(line);
			}

			for (const node of layout) {
				const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
				circle.setAttribute('class', 'node');
				circle.setAttribute('cx', node.x);
				circle.setAttribute('cy', node.y);
				circle.setAttribute('r', String(8 + Math.min(node.instance_count || 1, 5) * 1.5));
				circle.setAttribute('fill', langColors.get(node.language || 'Unknown'));
				circle.addEventListener('click', () => window.open(node.url, '_blank', 'noopener,noreferrer'));
				const title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
				title.textContent = node.label + '\\n' + node.url + '\\nHosts: ' + (node.host_labels || []).join(', ');
				circle.appendChild(title);
				children.push(circle);

				const label = document.createElementNS('http://www.w3.org/2000/svg', 'text');
				label.setAttribute('class', 'node-label');
				label.setAttribute('x', String(node.x + 12));
				label.setAttribute('y', String(node.y + 4));
				label.textContent = node.name || node.label;
				children.push(label);
			}

			svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
			svg.replaceChildren(...children);
		}

		function buildLayout(nodes, edges, width, height) {
			const centerX = width / 2;
			const centerY = height / 2;
			const radius = Math.max(80, Math.min(width, height) * 0.34);
			const layout = nodes.map((node, index) => {
				const angle = (index / Math.max(nodes.length, 1)) * Math.PI * 2;
				return Object.assign({}, node, {
					x: centerX + Math.cos(angle) * radius,
					y: centerY + Math.sin(angle) * radius,
					vx: 0,
					vy: 0,
				});
			});
			const byId = new Map(layout.map((node) => [node.id, node]));

			for (let step = 0; step < 120; step++) {
				for (let i = 0; i < layout.length; i++) {
					for (let j = i + 1; j < layout.length; j++) {
						const a = layout[i];
						const b = layout[j];
						let dx = a.x - b.x;
						let dy = a.y - b.y;
						let dist = Math.sqrt(dx * dx + dy * dy) || 1;
						const force = 420 / (dist * dist);
						a.vx += (dx / dist) * force;
						a.vy += (dy / dist) * force;
						b.vx -= (dx / dist) * force;
						b.vy -= (dy / dist) * force;
					}
				}

				for (const edge of edges) {
					const a = byId.get(edge.source);
					const b = byId.get(edge.target);
					if (!a || !b) continue;
					const dx = b.x - a.x;
					const dy = b.y - a.y;
					const dist = Math.sqrt(dx * dx + dy * dy) || 1;
					const desired = 170 - Math.max(0, edge.score - 0.5) * 120;
					const force = (dist - desired) * 0.0025;
					a.vx += (dx / dist) * force;
					a.vy += (dy / dist) * force;
					b.vx -= (dx / dist) * force;
					b.vy -= (dy / dist) * force;
				}

				for (const node of layout) {
					node.vx += (centerX - node.x) * 0.0009;
					node.vy += (centerY - node.y) * 0.0009;
					node.x = clamp(node.x + node.vx, 28, width - 120);
					node.y = clamp(node.y + node.vy, 28, height - 28);
					node.vx *= 0.86;
					node.vy *= 0.86;
				}
			}
			return layout;
		}

		function renderLegend(nodes) {
			const legend = document.getElementById('legend');
			const languages = Array.from(new Set(nodes.map((node) => node.language || 'Unknown'))).sort();
			const langColors = languageColors(nodes);
			legend.innerHTML = languages.map((language) => '<span class="pill" style="border-color:' + langColors.get(language) + '">' + escapeHtml(language) + '</span>').join('') || '<span class="pill">None</span>';
		}

		function renderRepoList(nodes) {
			const repoList = document.getElementById('repoList');
			repoList.innerHTML = nodes.map((node) => '<div class="repo"><strong>' + escapeHtml(node.label) + '</strong><small>' + escapeHtml(node.url) + '</small></div>').join('');
		}

		function languageColors(nodes) {
			const languages = Array.from(new Set(nodes.map((node) => node.language || 'Unknown'))).sort();
			return new Map(languages.map((language, index) => [language, colors[index % colors.length]]));
		}

		function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }
		function escapeHtml(value) {
			return String(value || '').replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[char]));
		}

		loadHosts().then(loadGraph).catch((error) => {
			empty.textContent = 'Failed to load graph: ' + error.message;
		});
	</script>
</body>
</html>`;
}
