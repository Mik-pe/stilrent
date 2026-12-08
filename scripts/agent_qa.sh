#!/usr/bin/env bash
# Stilrent Agent QA, Visual Inspection & Interactive Verification Runner
# Usage:
#   ./scripts/agent_qa.sh <app> [--out <dir>] [-- <extra app flags>]
#   ./scripts/agent_qa.sh --script <file_or_inline> <app> [--out <dir>] [-- <extra app flags>]
#   ./scripts/agent_qa.sh --tree <app> [--out <dir>] [-- <extra app flags>]
#   ./scripts/agent_qa.sh --all [--out <dir>] [--jobs N]

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

MODE="smoke"
SCRIPT_SPEC=""
OUT_DIR=""
JOBS=4
APP_NAME=""
EXTRA_ARGS=()

usage() {
    cat <<'EOF'
Stilrent Agent QA Harness

Usage:
  ./scripts/agent_qa.sh <app> [--out <dir>] [-- <app-flags...>]
      Runs full headless --qa-smoke (desktop 1440x900 -> live clicks/Tab/wheel/settle -> compact 820x720)
      on AppRunner apps, or --headless-snapshot + dunder test on WindowedApp apps.

  ./scripts/agent_qa.sh --script <file_or_inline> <app> [--out <dir>] [-- <app-flags...>]
      Runs a custom interactive --qa-script verification flow against an app.

  ./scripts/agent_qa.sh --tree <app> [--out <dir>] [-- <app-flags...>]
      Dumps structured JSON UI tree + layout invariants & warnings to <dir>/tree.json.

  ./scripts/agent_qa.sh --all [--out <dir>] [--jobs N]
      Runs QA verification across all apps in examples/*/dunder.toml and writes
      <dir>/summary.md and <dir>/summary.json flagging failures, safe-zone issues,
      warnings, and static/non-responsive apps.

Options:
  --out <dir>      Output directory (default: /tmp/stilrent-qa/<app> or /tmp/stilrent-qa/all)
  --jobs <N>       Parallel workers for --all (default: 4)
  -h, --help       Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --script)
            if [[ $# -lt 2 ]]; then
                echo "error: --script requires a file path or inline script string" >&2
                exit 2
            fi
            MODE="script"
            SCRIPT_SPEC="$2"
            shift 2
            ;;
        --tree)
            MODE="tree"
            shift
            ;;
        --all)
            MODE="all"
            shift
            ;;
        --out)
            if [[ $# -lt 2 ]]; then
                echo "error: --out requires a directory path" >&2
                exit 2
            fi
            OUT_DIR="$2"
            shift 2
            ;;
        --jobs)
            if [[ $# -lt 2 ]]; then
                echo "error: --jobs requires a positive integer" >&2
                exit 2
            fi
            JOBS="$2"
            shift 2
            ;;
        --)
            shift
            while [[ $# -gt 0 ]]; do
                EXTRA_ARGS+=("$1")
                shift
            done
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        -*)
            echo "error: unknown flag '$1'" >&2
            usage >&2
            exit 2
            ;;
        *)
            if [[ -z "$APP_NAME" ]]; then
                APP_NAME="$1"
            else
                EXTRA_ARGS+=("$1")
            fi
            shift
            ;;
    esac
done

if ! command -v dunder >/dev/null 2>&1; then
    echo "error: 'dunder' CLI not found in PATH" >&2
    exit 1
fi

detect_app_kind() {
    local main_file="$1"
    if [[ ! -f "$main_file" ]]; then
        echo "missing"
        return
    fi
    if grep -qE '(run_pure|run_with|run_cli_if_requested)' "$main_file" 2>/dev/null; then
        echo "qa_native"
    elif grep -q -- '--headless-snapshot' "$main_file" 2>/dev/null; then
        echo "windowed_legacy"
    else
        echo "cli_only"
    fi
}

json_escape() {
    local s="$1"
    s="${s//\\/\\\\}"
    s="${s//\"/\\\"}"
    s="${s//$'\n'/\\n}"
    s="${s//$'\r'/}"
    printf '%s' "$s"
}

run_single_app() {
    local app="$1"
    local mode="$2"
    local out="$3"
    local script_arg="$4"
    shift 4
    local extra=("$@")

    local app_dir="$ROOT_DIR/examples/$app"
    if [[ ! -f "$app_dir/dunder.toml" ]]; then
        echo "error: app '$app' not found at $app_dir/dunder.toml" >&2
        return 2
    fi

    mkdir -p "$out"
    out="$(cd "$out" && pwd)"

    local kind
    kind="$(detect_app_kind "$app_dir/src/main.ddr")"

    if [[ "$mode" == "script" ]]; then
        if [[ "$kind" != "qa_native" ]]; then
            echo "error: '$app' uses manual WindowedApp without AppRunner/run_cli_if_requested (cannot run --qa-script directly; use './scripts/agent_qa.sh $app' for snapshot + tests)" >&2
            return 2
        fi
        # Resolve script file path if it exists relative to caller cwd
        local resolved_script="$script_arg"
        if [[ -f "$script_arg" ]]; then
            resolved_script="$(cd "$(dirname "$script_arg")" && pwd)/$(basename "$script_arg")"
        fi
        local rc=0
        if [[ ${#extra[@]} -gt 0 ]]; then
            (cd "$app_dir" && dunder run -- --qa-script "$resolved_script" --qa-out "$out" "${extra[@]}")
            rc=$?
        else
            (cd "$app_dir" && dunder run -- --qa-script "$resolved_script" --qa-out "$out")
            rc=$?
        fi
        echo "Artifacts: $out/report.json"
        return "$rc"
    fi

    if [[ "$mode" == "tree" ]]; then
        if [[ "$kind" != "qa_native" ]]; then
            echo "error: '$app' does not expose AppRunner/run_cli_if_requested for --qa-tree" >&2
            return 2
        fi
        local tree_file="$out/tree.json"
        local rc=0
        if [[ ${#extra[@]} -gt 0 ]]; then
            (cd "$app_dir" && dunder run -- --qa-tree "$tree_file" "${extra[@]}")
            rc=$?
        else
            (cd "$app_dir" && dunder run -- --qa-tree "$tree_file")
            rc=$?
        fi
        echo "Tree JSON: $tree_file"
        return "$rc"
    fi

    # Default smoke mode
    if [[ "$kind" == "qa_native" ]]; then
        local rc=0
        if [[ ${#extra[@]} -gt 0 ]]; then
            (cd "$app_dir" && dunder run -- --qa-smoke "$out" "${extra[@]}")
            rc=$?
        else
            (cd "$app_dir" && dunder run -- --qa-smoke "$out")
            rc=$?
        fi
        echo "  desktop:    $out/01_desktop.png  ($out/tree_desktop.json)"
        echo "  interacted: $out/02_interacted.png  ($out/tree_interacted.json)"
        echo "  compact:    $out/03_compact.png  ($out/tree_compact.json)"
        echo "  report:     $out/report.json"
        return "$rc"
    elif [[ "$kind" == "windowed_legacy" ]]; then
        local snap_file="$out/01_desktop.png"
        rm -f "$snap_file"
        local snap_out snap_rc test_out test_rc
        if [[ ${#extra[@]} -gt 0 ]]; then
            snap_out="$( (cd "$app_dir" && dunder run -- --headless-snapshot "$snap_file" "${extra[@]}") 2>&1 )"
            snap_rc=$?
        else
            snap_out="$( (cd "$app_dir" && dunder run -- --headless-snapshot "$snap_file") 2>&1 )"
            snap_rc=$?
        fi
        test_out="$( (cd "$app_dir" && dunder test) 2>&1 )"
        test_rc=$?

        local passed="true"
        local snap_ok="true"
        local warn_json="[]"
        local warns=()
        if [[ "$snap_rc" -ne 0 || ! -s "$snap_file" ]]; then
            passed="false"
            snap_ok="false"
            warns+=("headless snapshot failed (rc=$snap_rc)")
        fi
        if [[ "$test_rc" -ne 0 ]]; then
            passed="false"
            warns+=("dunder test failed (rc=$test_rc)")
        fi
        local test_line
        test_line="$(printf '%s\n' "$test_out" | grep -E '[0-9]+ passed, [0-9]+ failed' | tail -n 1 || true)"
        [[ -z "$test_line" ]] && test_line="0 passed, 0 failed"

        if [[ ${#warns[@]} -gt 0 ]]; then
            warn_json="["
            local wi=0
            for w in "${warns[@]}"; do
                [[ $wi -gt 0 ]] && warn_json+=","
                warn_json+="\"$(json_escape "$w")\""
                wi=$((wi + 1))
            done
            warn_json+="]"
        fi

        cat > "$out/report.json" <<EOF
{"app":"$(json_escape "$app")","mode":"windowed_snapshot_test","passed":$passed,"responsive":null,"out_dir":"$(json_escape "$out")","snapshot":"$(json_escape "$snap_file")","snapshot_ok":$snap_ok,"test_summary":"$(json_escape "$test_line")","files":["$(json_escape "$snap_file")"],"warnings":$warn_json}
EOF
        local status_str="PASS"
        [[ "$passed" != "true" ]] && status_str="FAIL"
        echo "QA WINDOWED $status_str | $app | snapshot_ok=$snap_ok | tests=($test_line) | png=$snap_file | report=$out/report.json"
        if [[ "$passed" != "true" ]]; then
            [[ "$snap_rc" -ne 0 ]] && printf '%s\n' "$snap_out" | tail -n 8 >&2
            [[ "$test_rc" -ne 0 ]] && printf '%s\n' "$test_out" | tail -n 8 >&2
            return 1
        fi
        return 0
    else
        # CLI-only example (e.g. perf_bench)
        local chk_out chk_rc test_out test_rc
        chk_out="$( (cd "$app_dir" && dunder check) 2>&1 )"
        chk_rc=$?
        test_out="$( (cd "$app_dir" && dunder test) 2>&1 )"
        test_rc=$?
        local passed="true"
        local warn_json="[]"
        if [[ "$chk_rc" -ne 0 || "$test_rc" -ne 0 ]]; then
            passed="false"
            warn_json="[\"check_rc=$chk_rc test_rc=$test_rc\"]"
        fi
        local test_line
        test_line="$(printf '%s\n' "$test_out" | grep -E '[0-9]+ passed, [0-9]+ failed' | tail -n 1 || true)"
        [[ -z "$test_line" ]] && test_line="0 passed, 0 failed"
        cat > "$out/report.json" <<EOF
{"app":"$(json_escape "$app")","mode":"cli_test","passed":$passed,"responsive":null,"out_dir":"$(json_escape "$out")","test_summary":"$(json_escape "$test_line")","files":[],"warnings":$warn_json}
EOF
        local status_str="PASS"
        [[ "$passed" != "true" ]] && status_str="FAIL"
        echo "QA CLI $status_str | $app | tests=($test_line) | report=$out/report.json"
        if [[ "$passed" != "true" ]]; then
            printf '%s\n' "$chk_out" "$test_out" | tail -n 8 >&2
            return 1
        fi
        return 0
    fi
}

if [[ "$MODE" != "all" ]]; then
    if [[ -z "$APP_NAME" ]]; then
        echo "error: missing <app> name (or pass --all)" >&2
        usage >&2
        exit 2
    fi
    if [[ -z "$OUT_DIR" ]]; then
        OUT_DIR="/tmp/stilrent-qa/$APP_NAME"
    fi
    if [[ ${#EXTRA_ARGS[@]} -gt 0 ]]; then
        run_single_app "$APP_NAME" "$MODE" "$OUT_DIR" "$SCRIPT_SPEC" "${EXTRA_ARGS[@]}"
    else
        run_single_app "$APP_NAME" "$MODE" "$OUT_DIR" "$SCRIPT_SPEC"
    fi
    exit $?
fi

# --- Fleet-wide --all mode across all examples/*/dunder.toml ---

if [[ -z "$OUT_DIR" ]]; then
    OUT_DIR="/tmp/stilrent-qa/all"
fi
mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"

APPS=()
for manifest in "$ROOT_DIR"/examples/*/dunder.toml; do
    [[ -f "$manifest" ]] || continue
    APPS+=("$(basename "$(dirname "$manifest")")")
done

TOTAL="${#APPS[@]}"
echo "Running Stilrent Agent QA across $TOTAL apps (jobs=$JOBS, out=$OUT_DIR)..."

ACTIVE_PIDS=()
for app in "${APPS[@]}"; do
    while true; do
        # Prune finished PIDs (portable on bash 3.2)
        NEXT_PIDS=()
        for pid in "${ACTIVE_PIDS[@]+"${ACTIVE_PIDS[@]}"}"; do
            if kill -0 "$pid" 2>/dev/null; then
                NEXT_PIDS+=("$pid")
            fi
        done
        ACTIVE_PIDS=("${NEXT_PIDS[@]+"${NEXT_PIDS[@]}"}")
        if [[ "${#ACTIVE_PIDS[@]}" -lt "$JOBS" ]]; then
            break
        fi
        sleep 0.1
    done

    app_out="$OUT_DIR/$app"
    mkdir -p "$app_out"
    (
        run_single_app "$app" "smoke" "$app_out" "" > "$app_out/stdout.log" 2> "$app_out/stderr.log"
        rc=$?
        echo "$rc" > "$app_out/exit_code"
    ) &
    ACTIVE_PIDS+=("$!")
done

wait

# Aggregate summary.json and summary.md
python3 - "$OUT_DIR" "${APPS[@]}" <<'PY'
import json
import os
import sys

out_dir = sys.argv[1]
apps = sys.argv[2:]

entries = []
passed_count = 0
failed_count = 0
warning_apps = []
safe_zone_failures = []
static_apps = []
failed_apps = []

for app in apps:
    app_dir = os.path.join(out_dir, app)
    rep_path = os.path.join(app_dir, "report.json")
    rc_path = os.path.join(app_dir, "exit_code")
    rc = 1
    if os.path.exists(rc_path):
        try:
            rc = int(open(rc_path).read().strip())
        except Exception:
            rc = 1

    rep = {}
    if os.path.exists(rep_path):
        try:
            rep = json.load(open(rep_path))
        except Exception as e:
            rep = {"app": app, "mode": "error", "passed": False, "warnings": [f"invalid report.json: {e}"]}
    else:
        err_txt = ""
        stderr_p = os.path.join(app_dir, "stderr.log")
        if os.path.exists(stderr_p):
            err_txt = open(stderr_p).read().strip().splitlines()[-1:] or [""]
            err_txt = err_txt[0]
        rep = {"app": app, "mode": "error", "passed": False, "warnings": [f"no report.json (rc={rc}): {err_txt}"]}

    mode = rep.get("mode", "unknown")
    passed = bool(rep.get("passed", False)) and rc == 0
    responsive = rep.get("responsive", None)
    warnings = rep.get("warnings", []) or []

    safe_zone_ok = None
    diff_pct = None
    motions = None
    settled = None
    if mode == "smoke":
        d_inv = (rep.get("desktop") or {}).get("invariants") or {}
        c_inv = (rep.get("compact") or {}).get("invariants") or {}
        safe_zone_ok = bool(d_inv.get("safe_zone_ok", True)) and bool(c_inv.get("safe_zone_ok", True))
        inter = rep.get("interacted") or {}
        diff_pct = inter.get("pixel_diff_pct", 0.0)
        motions = inter.get("motion_frames", 0)
        settled = inter.get("settled_cleanly", True)

    if passed:
        passed_count += 1
    else:
        failed_count += 1
        failed_apps.append(app)

    if safe_zone_ok is False:
        safe_zone_failures.append(app)
    if responsive is False:
        static_apps.append(app)
    if warnings:
        warning_apps.append((app, warnings))

    entries.append({
        "app": app,
        "title": rep.get("app", app),
        "mode": mode,
        "passed": passed,
        "exit_code": rc,
        "responsive": responsive,
        "pixel_diff_pct": diff_pct,
        "motion_frames": motions,
        "settled_cleanly": settled,
        "safe_zone_ok": safe_zone_ok,
        "warning_count": len(warnings),
        "warnings": warnings,
        "report": rep_path if os.path.exists(rep_path) else "",
    })

summary = {
    "out_dir": out_dir,
    "total_apps": len(apps),
    "passed": passed_count,
    "failed": failed_count,
    "failed_apps": failed_apps,
    "safe_zone_failures": safe_zone_failures,
    "static_apps": static_apps,
    "apps_with_warnings": [a for a, _ in warning_apps],
    "apps": entries,
}

sum_json = os.path.join(out_dir, "summary.json")
with open(sum_json, "w") as f:
    json.dump(summary, f, indent=2)

lines = []
lines.append("# Stilrent Agent QA Fleet Summary")
lines.append("")
lines.append(
    f"- **Apps**: {passed_count}/{len(apps)} passed | **Failed**: {failed_count} | "
    f"**Safe-zone violations**: {len(safe_zone_failures)} | "
    f"**Static/non-responsive**: {len(static_apps)} | "
    f"**Apps with warnings**: {len(warning_apps)}"
)
lines.append("")

if failed_apps or safe_zone_failures or static_apps:
    lines.append("## Flagged Issues")
    if failed_apps:
        lines.append(f"- **FAILURES**: {', '.join(failed_apps)}")
    if safe_zone_failures:
        lines.append(f"- **SAFE-ZONE VIOLATIONS**: {', '.join(safe_zone_failures)}")
    if static_apps:
        lines.append(f"- **STATIC / NON-RESPONSIVE**: {', '.join(static_apps)}")
    lines.append("")

lines.append("| App | Mode | Status | Responsive | Diff % | Motions | Safe Zone | Warnings |")
lines.append("|---|---|---|---|---:|---:|---|---:|")
for e in entries:
    st = "PASS" if e["passed"] else "FAIL"
    resp = "-" if e["responsive"] is None else ("yes" if e["responsive"] else "STATIC")
    diff = "-" if e["pixel_diff_pct"] is None else f"{e['pixel_diff_pct']:.2f}%"
    mot = "-" if e["motion_frames"] is None else f"{e['motion_frames']}f"
    sz = "-" if e["safe_zone_ok"] is None else ("ok" if e["safe_zone_ok"] else "FAIL")
    lines.append(f"| {e['app']} | {e['mode']} | {st} | {resp} | {diff} | {mot} | {sz} | {e['warning_count']} |")

if warning_apps:
    lines.append("")
    lines.append("## Warnings by App")
    for app, ws in warning_apps:
        lines.append(f"### {app} ({len(ws)})")
        for w in ws[:10]:
            lines.append(f"- {w}")
        if len(ws) > 10:
            lines.append(f"- ... and {len(ws) - 10} more (see `{out_dir}/{app}/report.json`)")

sum_md = os.path.join(out_dir, "summary.md")
with open(sum_md, "w") as f:
    f.write("\n".join(lines) + "\n")

print("\n".join(lines[:30]))
print(f"\nDashboard written:\n  Markdown: {sum_md}\n  JSON:     {sum_json}")
sys.exit(0 if failed_count == 0 else 1)
PY
