#!/usr/bin/env bash
# Shared transient Git HTTP auth and remote tag lookup helpers for release scripts.

configure_git_auth() {
  local token="${1:-}"
  if [[ -z "${token}" ]]; then
    return 0
  fi

  local server_url="${GITHUB_SERVER_URL:-https://github.com}"
  server_url="${server_url%/}"

  local basic_auth
  basic_auth="$(printf 'x-access-token:%s' "${token}" | base64 | tr -d '\n')"
  if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
    printf '::add-mask::%s\n' "${basic_auth}"
  fi

  local count="${GIT_CONFIG_COUNT:-0}"
  if [[ ! "${count}" =~ ^[0-9]+$ ]]; then
    echo "Error: Invalid GIT_CONFIG_COUNT value: ${count}" >&2
    return 1
  fi

  local auth_header="AUTHORIZATION: basic ${basic_auth}"
  local -a keys=("http.${server_url}/.extraheader")

  local remote_urls
  remote_urls="$(git remote get-url --push --all origin 2>/dev/null || true)"
  local remote_url http_url existing seen
  while IFS= read -r remote_url; do
    [[ -n "${remote_url}" ]] || continue
    http_url="$(
      REMOTE_URL="${remote_url}" node -e '
        try {
          const url = new URL(process.env.REMOTE_URL || "");
          if (url.protocol === "http:" || url.protocol === "https:") {
            url.password = "";
            url.search = "";
            url.hash = "";
            process.stdout.write(url.href);
          }
        } catch {}
      '
    )"
    [[ -n "${http_url}" ]] || continue
    seen=0
    for existing in "${keys[@]}"; do
      if [[ "${existing}" == "http.${http_url}.extraheader" ]]; then
        seen=1
        break
      fi
    done
    if [[ "${seen}" -eq 0 ]]; then
      keys+=("http.${http_url}.extraheader")
    fi
  done <<< "${remote_urls}"

  local key reset_idx auth_idx
  for key in "${keys[@]}"; do
    reset_idx="${count}"
    auth_idx=$((count + 1))
    export "GIT_CONFIG_KEY_${reset_idx}=${key}"
    export "GIT_CONFIG_VALUE_${reset_idx}="
    export "GIT_CONFIG_KEY_${auth_idx}=${key}"
    export "GIT_CONFIG_VALUE_${auth_idx}=${auth_header}"
    count=$((count + 2))
  done
  export GIT_CONFIG_COUNT="${count}"
}

resolve_remote_tag_commit() {
  local tag="$1"
  git ls-remote --tags origin "refs/tags/${tag}" "refs/tags/${tag}^{}" \
    | awk -v direct="refs/tags/${tag}" -v peeled="refs/tags/${tag}^{}" '
        $2 == direct { d = $1 }
        $2 == peeled { p = $1 }
        END {
          if (p != "") print p;
          else if (d != "") print d;
        }
      '
}

# Check whether a GitHub Release exists for a tag.
# Returns 0 if found, 1 if HTTP 404 (absent), and 2 on API/auth/network errors.
check_github_release_exists() {
  local tag="$1"
  local token="${2:-}"
  local repo="${3:-${GITHUB_REPOSITORY:-}}"

  if [[ -z "${repo}" ]]; then
    if [[ -n "${token}" ]]; then
      repo="$(GH_TOKEN="${token}" gh repo view --json nameWithOwner --jq '.nameWithOwner' 2>/dev/null || true)"
    else
      repo="$(gh repo view --json nameWithOwner --jq '.nameWithOwner' 2>/dev/null || true)"
    fi
  fi
  if [[ -z "${repo}" ]]; then
    echo "Error: Could not determine repository name to check GitHub Release ${tag}." >&2
    return 2
  fi

  local err_file
  err_file="$(mktemp)"
  local status=0
  if [[ -n "${token}" ]]; then
    GH_TOKEN="${token}" gh api "/repos/${repo}/releases/tags/${tag}" >/dev/null 2>"${err_file}" || status=$?
  else
    gh api "/repos/${repo}/releases/tags/${tag}" >/dev/null 2>"${err_file}" || status=$?
  fi

  if [[ "${status}" -eq 0 ]]; then
    rm -f "${err_file}"
    return 0
  fi
  if grep -qE 'HTTP 404\b' "${err_file}"; then
    rm -f "${err_file}"
    return 1
  fi

  cat "${err_file}" >&2
  rm -f "${err_file}"
  return 2
}
