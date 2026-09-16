CREATE TABLE IF NOT EXISTS events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	type TEXT NOT NULL,
	repo_url TEXT NOT NULL,
	branch TEXT,
	commit_hash TEXT,
	dir TEXT,
	timestamp TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS hosts (
	id TEXT PRIMARY KEY,
	host_name TEXT NOT NULL,
	host_label TEXT,
	platform TEXT,
	arch TEXT,
	first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
	last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS repos (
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
);

CREATE TABLE IF NOT EXISTS repo_instances (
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
);

CREATE TABLE IF NOT EXISTS events_v2 (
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
);

CREATE TABLE IF NOT EXISTS repo_similarity_edges (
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
);

CREATE INDEX IF NOT EXISTS idx_repo_instances_host ON repo_instances(host_id, is_present);
CREATE INDEX IF NOT EXISTS idx_repo_instances_repo ON repo_instances(repo_id);
CREATE INDEX IF NOT EXISTS idx_events_v2_host ON events_v2(host_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_events_v2_repo ON events_v2(repo_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_similarity_score ON repo_similarity_edges(score DESC);
