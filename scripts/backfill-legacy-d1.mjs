#!/usr/bin/env node

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const args = new Set(process.argv.slice(2));
const remote = args.has("--remote") || !args.has("--local");
const cleanTestData = args.has("--clean-test-data");
const envPath = process.argv.find((arg) => arg.startsWith("--env-file="))?.slice("--env-file=".length) ?? ".archl.env";

const envFile = parseEnvFile(envPath);
const hostId = envFile.GIT_PING_HOST_ID;
const hostName = envFile.GIT_PING_HOST_NAME;
const hostLabel = envFile.GIT_PING_HOST_LABEL || hostName;
const platform = envFile.GIT_PING_PLATFORM || null;
const arch = envFile.GIT_PING_ARCH || null;

if (!hostId || !hostName) {
	throw new Error(`${envPath} must define GIT_PING_HOST_ID and GIT_PING_HOST_NAME`);
}

const locationFlag = remote ? "--remote" : "--local";

if (cleanTestData) {
	execute(`DELETE FROM repo_instances WHERE host_id IN ('test-host-id', 'backfill-host-id', 'legacy:unknown');`);
	execute(`DELETE FROM events_v2 WHERE host_id IN ('test-host-id', 'backfill-host-id', 'legacy:unknown');`);
	execute(`DELETE FROM hosts WHERE id IN ('test-host-id', 'backfill-host-id', 'legacy:unknown');`);
}

execute(`INSERT INTO hosts (id, host_name, host_label, platform, arch)
VALUES (${sql(hostId)}, ${sql(hostName)}, ${sql(hostLabel)}, ${sql(platform)}, ${sql(arch)})
ON CONFLICT(id) DO UPDATE SET
	host_name = excluded.host_name,
	host_label = excluded.host_label,
	platform = COALESCE(excluded.platform, hosts.platform),
	arch = COALESCE(excluded.arch, hosts.arch),
	last_seen_at = CURRENT_TIMESTAMP;`);

const events = query(`SELECT id, type, repo_url, branch, commit_hash, dir
FROM events
WHERE repo_url IS NOT NULL AND repo_url != ''
ORDER BY id ASC;`);

const repos = new Set();
const instances = new Set();
const statements = [];

for (const event of events) {
	const repo = getRepoIdentity(event.repo_url);
	const dir = event.dir || "";
	const instanceId = sha256Hex(`${hostId}\u0000${repo.id}\u0000${dir}`);

	statements.push(`INSERT INTO repos (id, canonical_url, provider, owner, name)
VALUES (${sql(repo.id)}, ${sql(repo.canonicalUrl)}, ${sql(repo.provider)}, ${sql(repo.owner)}, ${sql(repo.name)})
ON CONFLICT(id) DO UPDATE SET
	canonical_url = excluded.canonical_url,
	provider = COALESCE(excluded.provider, repos.provider),
	owner = COALESCE(excluded.owner, repos.owner),
	name = COALESCE(excluded.name, repos.name),
	updated_at = CURRENT_TIMESTAMP;`);

	statements.push(`INSERT INTO repo_instances (id, repo_id, host_id, dir, branch, commit_hash)
VALUES (${sql(instanceId)}, ${sql(repo.id)}, ${sql(hostId)}, ${sql(dir)}, ${sql(event.branch)}, ${sql(event.commit_hash)})
ON CONFLICT(repo_id, host_id, dir) DO UPDATE SET
	branch = excluded.branch,
	commit_hash = excluded.commit_hash,
	is_present = 1,
	last_seen_at = CURRENT_TIMESTAMP;`);

	repos.add(repo.id);
	instances.add(instanceId);
}

for (const chunk of chunked(statements, 40)) {
	execute(chunk.join("\n"));
}

console.log(JSON.stringify({
	ok: true,
	location: remote ? "remote" : "local",
	host_id: hostId,
	host_name: hostName,
	legacy_events_scanned: events.length,
	repos_backfilled: repos.size,
	instances_backfilled: instances.size,
	cleaned_test_data: cleanTestData,
}, null, 2));

function query(command) {
	const output = execFileSync("npx", ["wrangler", "d1", "execute", "git_client", locationFlag, "--json", "--command", command], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	const parsed = JSON.parse(output);
	const first = parsed[0];

	if (!first?.success) {
		throw new Error(`D1 query failed: ${output}`);
	}

	return first.results ?? [];
}

function execute(command) {
	const output = execFileSync("npx", ["wrangler", "d1", "execute", "git_client", locationFlag, "--json", "--command", command], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	const parsed = JSON.parse(output);
	const first = parsed[0];

	if (!first?.success) {
		throw new Error(`D1 execute failed: ${output}`);
	}
}

function chunked(values, size) {
	const chunks = [];
	for (let index = 0; index < values.length; index += size) {
		chunks.push(values.slice(index, index + size));
	}
	return chunks;
}

function parseEnvFile(path) {
	const text = readFileSync(path, "utf8");
	const values = {};

	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;

		const index = trimmed.indexOf("=");
		if (index === -1) continue;

		const key = trimmed.slice(0, index).trim();
		const value = trimmed.slice(index + 1).trim().replace(/^['"]|['"]$/g, "");
		values[key] = value;
	}

	return values;
}

function sql(value) {
	if (value === null || value === undefined) return "NULL";
	return `'${String(value).replace(/'/g, "''")}'`;
}

function sha256Hex(value) {
	return createHash("sha256").update(value).digest("hex");
}

function getRepoIdentity(repoUrl) {
	const identity = canonicalizeRepoUrl(repoUrl);
	return {
		...identity,
		id: sha256Hex(identity.canonicalUrl),
	};
}

function canonicalizeRepoUrl(repoUrl) {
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

function getProvider(host) {
	if (host === "github.com" || host.endsWith(".github.com")) return "github";
	if (host === "gitlab.com" || host.endsWith(".gitlab.com")) return "gitlab";
	return host;
}
