#!/bin/sh

set -u

event_type=${GIT_PING_EVENT_TYPE:-${1:-ping}}
endpoint=${GIT_PING_ENDPOINT:-}
secret=${GIT_PING_HOOK_SECRET:-${GIT_PING_SECRET:-}}
timeout=${GIT_PING_TIMEOUT:-5}

fail() {
	printf '%s\n' "git-ping: $1" >&2
	if [ "${GIT_PING_STRICT:-}" = "1" ]; then
		exit 1
	fi
	exit 0
}

command_exists() {
	command -v "$1" >/dev/null 2>&1
}

first_line() {
	IFS= read -r line < "$1" || line=
	printf '%s' "$line"
}

config_dir() {
	if [ -n "${GIT_PING_CONFIG_DIR:-}" ]; then
		printf '%s' "$GIT_PING_CONFIG_DIR"
		return
	fi

	if [ -n "${XDG_CONFIG_HOME:-}" ]; then
		printf '%s/git-ping' "$XDG_CONFIG_HOME"
		return
	fi

	printf '%s/.config/git-ping' "${HOME:-.}"
}

new_host_id() {
	if command_exists uuidgen; then
		uuidgen | tr '[:upper:]' '[:lower:]'
		return
	fi

	if [ -r /proc/sys/kernel/random/uuid ]; then
		first_line /proc/sys/kernel/random/uuid
		return
	fi

	if command_exists openssl; then
		hex=$(openssl rand -hex 16 2>/dev/null || true)
		if [ -n "$hex" ]; then
			printf '%s-%s-%s-%s-%s' \
				"$(printf '%s' "$hex" | cut -c 1-8)" \
				"$(printf '%s' "$hex" | cut -c 9-12)" \
				"$(printf '%s' "$hex" | cut -c 13-16)" \
				"$(printf '%s' "$hex" | cut -c 17-20)" \
				"$(printf '%s' "$hex" | cut -c 21-32)"
			return
		fi
	fi

	fail "could not generate host id; install uuidgen or openssl"
}

get_host_id() {
	if [ -n "${GIT_PING_HOST_ID:-}" ]; then
		printf '%s' "$GIT_PING_HOST_ID"
		return
	fi

	dir=$(config_dir)
	path="$dir/host-id"
	mkdir -p "$dir" 2>/dev/null || fail "could not create config directory $dir"

	if [ ! -s "$path" ]; then
		new_host_id > "$path" || fail "could not write $path"
		chmod 600 "$path" 2>/dev/null || true
	fi

	first_line "$path"
}

get_host_label() {
	if [ -n "${GIT_PING_HOST_LABEL:-}" ]; then
		printf '%s' "$GIT_PING_HOST_LABEL"
		return
	fi

	label_path="$(config_dir)/host-label"
	if [ -r "$label_path" ]; then
		first_line "$label_path"
	fi
}

json_escape() {
	printf '%s' "$1" | sed \
		-e 's/\\/\\\\/g' \
		-e 's/"/\\"/g' \
		-e 's/	/\\t/g' \
		-e 's//\\r/g'
}

json_field() {
	name=$1
	value=$2
	printf '"%s":"%s"' "$name" "$(json_escape "$value")"
}

git_value() {
	git "$@" 2>/dev/null || true
}

infer_event_type() {
	case "$event_type" in
		post-checkout)
			old_ref=${2:-}
			if [ "$old_ref" = "0000000000000000000000000000000000000000" ]; then
				printf '%s' clone
			else
				printf '%s' checkout
			fi
			;;
		post-merge)
			printf '%s' merge
			;;
		*)
			printf '%s' "$event_type"
			;;
	esac
}

[ -n "$endpoint" ] || fail "GIT_PING_ENDPOINT is not set"
[ -n "$secret" ] || fail "GIT_PING_HOOK_SECRET or GIT_PING_SECRET is not set"
command_exists git || fail "git is not available"
command_exists curl || fail "curl is not available"

repo_url=$(git_value config --get remote.origin.url)
[ -n "$repo_url" ] || fail "remote.origin.url is not set"

host_id=$(get_host_id)
host_name=$(hostname 2>/dev/null || uname -n 2>/dev/null || printf '%s' unknown)
host_label=$(get_host_label)
platform=$(uname -s 2>/dev/null || true)
arch=$(uname -m 2>/dev/null || true)
branch=$(git_value rev-parse --abbrev-ref HEAD)
commit_hash=$(git_value rev-parse HEAD)
dir=$(git_value rev-parse --show-toplevel)
resolved_event_type=$(infer_event_type "$@")

payload="{$(json_field type "$resolved_event_type"),$(json_field repo_url "$repo_url"),$(json_field branch "$branch"),$(json_field commit_hash "$commit_hash"),$(json_field dir "$dir"),$(json_field host_id "$host_id"),$(json_field host_name "$host_name"),$(json_field host_label "$host_label"),$(json_field platform "$platform"),$(json_field arch "$arch")}"

curl -fsS \
	--max-time "$timeout" \
	-H "Content-Type: application/json" \
	-H "X-Hook-Secret: $secret" \
	-H "X-Git-Ping-Host-Id: $host_id" \
	-H "X-Git-Ping-Host-Name: $host_name" \
	--data "$payload" \
	"$endpoint" >/dev/null || fail "failed to send event to $endpoint"

exit 0
