# git-ping Cloudflare POC Implementation Plan

## Final Choices

- Keep the system Cloudflare-native for now: D1 for canonical facts, Vectorize for semantic similarity, Workers AI for embeddings, and Workers as the API plus SPA host.
- Do not introduce Neo4j in this phase. Store graph edges as materialized similarity rows in D1 and let the SPA render them.
- Use a persisted git-ping installation UUID as the stable host identity. Use OS hostname only as a display label because multiple machines can report `localhost`.
- Keep raw event access, but move it away from `/` so `/` can become the SPA.
- Preserve backwards compatibility for old event payloads, but treat payloads without `host_id` as legacy data with weak host attribution.

## Phase 1: Host-Aware Ingestion And SPA POC

Status: POC implemented, pending user review.

Goals:

- Add normalized D1 tables for hosts, repositories, repo instances, similarity edges, and v2 events.
- Keep the existing `events` table intact for raw legacy event storage.
- Accept host metadata in POST payloads and headers:
  - `host_id` or `X-Git-Ping-Host-Id`
  - `host_name` or `X-Git-Ping-Host-Name`
  - `host_label`, `platform`, and `arch` when available
- Canonicalize GitHub repo URLs so the same repo is one logical node across hosts.
- Serve the SPA from `/`.
- Move raw JSON data to `/raw` and `/api/events`.
- Add `/api/hosts` and `/api/graph` for the SPA.

Expected result:

- Multiple machines can submit clone/ping events to the same Worker.
- The front end can filter graph visibility by host.
- Existing legacy raw data remains inspectable.

## Phase 2: Client Host Identity

Status: POC implemented, pending external hook installation.

Goals:

- Add or document the local shell/client change that creates a stable host UUID once and reuses it.
- Proposed local storage path:
  - `$XDG_CONFIG_HOME/git-ping/host-id` when `XDG_CONFIG_HOME` is set
  - `~/.config/git-ping/host-id` otherwise
- Continue sending `hostname` as `host_name`, but never depend on it for identity.
- Add an optional user-editable `host_label` for names like `nuc`, `vps-east`, or `mbp`.

Expected result:

- `localhost` collisions stop mattering because host filtering uses the UUID.

Implementation notes:

- Added `scripts/git-ping-client.sh` as the local ingestion client.
- Added `git-template/hooks/post-checkout` and `git-template/hooks/post-merge` wrappers.
- The client persists its host ID at `$XDG_CONFIG_HOME/git-ping/host-id` or `~/.config/git-ping/host-id`.
- Optional display label can be supplied with `GIT_PING_HOST_LABEL` or a one-line `host-label` file in the same config directory.
- Required local environment:
  - `GIT_PING_ENDPOINT`, the deployed Worker ingest URL
  - `GIT_PING_HOOK_SECRET` or `GIT_PING_SECRET`
  - `GIT_PING_CLIENT`, unless `git-ping-client.sh` is on `PATH`
- The hook wrappers fail open by default. Set `GIT_PING_STRICT=1` if hook failures should fail the Git operation.

## Phase 3: Vectorize And Workers AI Enrichment

Status: POC wiring complete.

Goals:

- Add Cloudflare AI and Vectorize bindings.
- Add an enrichment endpoint that builds a compact repo text card and embeds it with Workers AI.
- Store vectors in Vectorize with repo metadata.
- Query Vectorize for nearest neighbors and materialize high-confidence edges into D1.

Expected result:

- The SPA can display similarity links between repositories.
- Edge scores are persisted, versioned, and fast to load.

## Phase 4: GitHub Metadata Enrichment

Status: pending user review.

Goals:

- Fetch GitHub repository metadata for public repos:
  - description
  - topics
  - primary language
  - README text or README summary
- Store raw/large README data in R2 only if needed; otherwise keep compact metadata in D1.
- Recompute embeddings when meaningful metadata changes.

Expected result:

- Similarity becomes much better than URL/name-only clustering.

## Phase 5: Graph Quality And Visualization

Status: pending user review.

Goals:

- Tune edge scoring with a hybrid formula:
  - README/description embedding cosine similarity
  - GitHub topic overlap
  - language/runtime match
  - dependency overlap when available
  - local usage/path grouping as a low-weight personal signal
- Add graph UI controls:
  - host filter
  - minimum score slider
  - edge count/top-K control
  - language/topic filters
  - node search

Expected result:

- Related projects cluster visually, while noisy edges remain hidden.

## Blockers And Critical Decisions For Review

- The ingestion client now sends a persisted `host_id`. The client was not previously in this repo, so install/copy `scripts/git-ping-client.sh` and the `git-template/hooks` wrappers onto the other machines or into your external git template.

- Vectorize index has been created for the POC: `git-ping-repos`, 768 dimensions, cosine metric. No review action needed unless you want a different index name or embedding dimensionality.


- Workers AI model choice for the POC is `@cf/baai/bge-base-en-v1.5` because it produces 768-dimensional embeddings compatible with the Vectorize index. No review action needed unless you want to use a different embedding model.

- If you want private GitHub repo metadata, we need to decide how to store and scope a GitHub token.

Try and extract from `gh auth token` or see if github credential helper can resolve this, should none of those be viable the user can define one or a path to it. 

- Explicit D1 migration added and applied remotely: `migrations/0001_host_repo_graph.sql`. The Worker still keeps runtime schema bootstrap as a POC/local safety net; remove that fallback during production hardening once local/CI migration setup is settled.
