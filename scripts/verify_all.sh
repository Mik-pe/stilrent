#!/usr/bin/env bash
# Stilrent Master Verification & Retina Snapshot Harness
# Verifies:
#   1. 100% Pure-Dunder guarantee (zero .c / .m / .mm / .cpp / .rs / .swift shim files)
#   2. Root framework `dunder check --timings` (all 16 subsystems) + all framework `@test` suites
#   3. Every `examples/*/dunder.toml` flagship app (`dunder check`, `dunder check --tests`, `dunder test`)
#   4. Optional `--snapshots <out_dir>` rendering every flagship app's 2880x1800 2x Retina PNG

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT_DIR"

SNAPSHOT_DIR=""
SKIP_ROOT=0
FILTER_APPS=""

usage() {
    cat <<'EOF'
Usage: ./scripts/verify_all.sh [options]

Options:
  --snapshots <dir>   Also render each app's 2880x1800 2x Retina PNG into <dir>/<app>.png
  --only <a,b,...>    Comma-separated list of example app names to verify (default: all)
  --skip-root         Skip root Stilrent framework checks and tests
  -h, --help          Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --snapshots)
            if [[ $# -lt 2 ]]; then
                echo "error: --snapshots requires an output directory" >&2
                exit 2
            fi
            SNAPSHOT_DIR="$2"
            shift 2
            ;;
        --only)
            if [[ $# -lt 2 ]]; then
                echo "error: --only requires a comma-separated app list" >&2
                exit 2
            fi
            FILTER_APPS="$2"
            shift 2
            ;;
        --skip-root)
            SKIP_ROOT=1
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            echo "error: unknown argument '$1'" >&2
            usage
            exit 2
            ;;
    esac
done

if ! command -v dunder >/dev/null 2>&1; then
    echo "error: 'dunder' CLI not found in PATH" >&2
    exit 1
fi

if [[ -n "$SNAPSHOT_DIR" ]]; then
    mkdir -p "$SNAPSHOT_DIR"
    SNAPSHOT_DIR="$(cd "$SNAPSHOT_DIR" && pwd)"
fi

extract_total_ms() {
    local txt="$1"
    local ms
    ms="$(printf '%s\n' "$txt" | sed -nE 's/.*total=([0-9]+ms).*/\1/p' | head -n 1)"
    if [[ -z "$ms" ]]; then
        echo "-"
    else
        echo "$ms"
    fi
}

extract_test_summary() {
    local txt="$1"
    local line
    line="$(printf '%s\n' "$txt" | grep -E '[0-9]+ passed, [0-9]+ failed' | tail -n 1 || true)"
    if [[ -z "$line" ]]; then
        echo "0 passed"
    else
        echo "$line"
    fi
}

extract_passed_num() {
    local summary="$1"
    local n
    n="$(printf '%s\n' "$summary" | sed -nE 's/^([0-9]+) passed.*/\1/p')"
    if [[ -z "$n" ]]; then echo 0; else echo "$n"; fi
}

should_include_app() {
    local name="$1"
    if [[ -z "$FILTER_APPS" ]]; then
        return 0
    fi
    [[ ",$FILTER_APPS," == *",$name,"* ]]
}

FAILURES=0
TOTAL_TESTS_PASSED=0
TOTAL_APPS_CHECKED=0
TOTAL_APPS_PASSED=0
TOTAL_SNAPSHOTS_OK=0
TOTAL_SNAPSHOTS_EXPECTED=0

echo "================================================================================"
echo "  Stilrent — Pure-Dunder Metal GUI Framework & Flagship App Verification Suite"
echo "  Compiler: $(dunder --version 2>&1 | head -n 1)"
echo "================================================================================"
echo

# 1. Pure-Dunder Zero-Shim Audit
echo "[1/3] Pure-Dunder Zero-Shim Audit (src/ & examples/)"
SHIM_FILES="$(find "$ROOT_DIR/src" "$ROOT_DIR/examples" -type f \( -name '*.c' -o -name '*.m' -o -name '*.mm' -o -name '*.cpp' -o -name '*.cc' -o -name '*.rs' -o -name '*.swift' \) 2>/dev/null || true)"
if [[ -n "$SHIM_FILES" ]]; then
    echo "  FAIL: Found non-Dunder native shim files:"
    printf '    %s\n' "$SHIM_FILES"
    FAILURES=$((FAILURES + 1))
else
    DDR_SRC_COUNT="$(find "$ROOT_DIR/src" -name '*.ddr' | wc -l | tr -d ' ')"
    DDR_EX_COUNT="$(find "$ROOT_DIR/examples" -name '*.ddr' | wc -l | tr -d ' ')"
    DDR_TOTAL_LOC="$(find "$ROOT_DIR/src" "$ROOT_DIR/examples" "$ROOT_DIR/tests" -name '*.ddr' -print0 | xargs -0 cat | wc -l | tr -d ' ')"
    echo "  PASS: 0 C/ObjC/C++/Rust/Swift shim files ($DDR_SRC_COUNT core + $DDR_EX_COUNT example .ddr files, $DDR_TOTAL_LOC total LOC)"
fi
echo

# 2. Root Framework Verification
if [[ "$SKIP_ROOT" -eq 0 ]]; then
    echo "[2/3] Root Framework Checks & Tests ($ROOT_DIR)"
    ROOT_CHK_OUT="$(dunder check --timings 2>&1)"
    ROOT_CHK_RC=$?
    ROOT_CHK_MS="$(extract_total_ms "$ROOT_CHK_OUT")"
    ROOT_MODS="$(printf '%s\n' "$ROOT_CHK_OUT" | sed -nE 's/.*\(([0-9]+ modules)\).*/\1/p' | head -n 1)"
    if [[ "$ROOT_CHK_RC" -eq 0 ]]; then
        echo "  PASS: src/lib.ddr check ($ROOT_CHK_MS, ${ROOT_MODS:-all modules})"
    else
        echo "  FAIL: src/lib.ddr check failed:"
        printf '%s\n' "$ROOT_CHK_OUT" | sed 's/^/    /'
        FAILURES=$((FAILURES + 1))
    fi

    ROOT_SUITES=(
        "tests/suite.ddr"
        "src/edit/editor.ddr"
        "src/runtime/tests.ddr"
        "src/runtime/touch.ddr"
        "src/audio/tests.ddr"
        "src/gpu3d/tests.ddr"
        "src/rhi/tests.ddr"
        "src/vector/tests.ddr"
        "src/a11y/tests.ddr"
        "src/devtools/tests.ddr"
        "src/metal/smoke_test.ddr"
        "src/layout/tests.ddr"
        "src/dock/model.ddr"
        "src/dock/view.ddr"
        "src/kit/tests.ddr"
        "src/pro/process.ddr"
        "src/pro/terminal.ddr"
        "src/pro/virtual_grid.ddr"
        "src/pro/world_canvas.ddr"
        "src/extra/tests.ddr"
        "src/macos/macos.ddr"
        "src/ios/runtime.ddr"
        "src/web/runtime.ddr"
        "src/vulkan/shaders_prisma.ddr"
    )

    ROOT_SUITE_PASSED=0
    ROOT_SUITE_FAILED=0
    for suite in "${ROOT_SUITES[@]}"; do
        if [[ ! -f "$ROOT_DIR/$suite" ]]; then
            continue
        fi
        OUT="$(dunder test "$suite" 2>&1)"
        RC=$?
        SUM="$(extract_test_summary "$OUT")"
        PNUM="$(extract_passed_num "$SUM")"
        TOTAL_TESTS_PASSED=$((TOTAL_TESTS_PASSED + PNUM))
        if [[ "$RC" -eq 0 ]]; then
            ROOT_SUITE_PASSED=$((ROOT_SUITE_PASSED + 1))
            printf "  PASS: %-28s %s\n" "$suite" "$SUM"
        else
            ROOT_SUITE_FAILED=$((ROOT_SUITE_FAILED + 1))
            FAILURES=$((FAILURES + 1))
            printf "  FAIL: %-28s %s\n" "$suite" "$SUM"
            printf '%s\n' "$OUT" | grep -E "FAIL|error|assertion" | head -n 6 | sed 's/^/    /'
        fi
    done
    echo "  Root suites: $ROOT_SUITE_PASSED passed, $ROOT_SUITE_FAILED failed"
    echo
else
    echo "[2/3] Root Framework Checks skipped (--skip-root)"
    echo
fi

# 3. Flagship Apps Verification (`examples/*/dunder.toml`)
echo "[3/3] Flagship Apps Verification (examples/*/dunder.toml)"
printf "  %-14s %-10s %-11s %-20s %-12s %s\n" "APP" "CHECK" "TEST-CHK" "TESTS" "SNAPSHOT" "STATUS"
printf "  %-14s %-10s %-11s %-20s %-12s %s\n" "--------------" "----------" "-----------" "--------------------" "------------" "------"

for manifest in "$ROOT_DIR"/examples/*/dunder.toml; do
    [[ -f "$manifest" ]] || continue
    APP_DIR="$(dirname "$manifest")"
    APP_NAME="$(basename "$APP_DIR")"
    if ! should_include_app "$APP_NAME"; then
        continue
    fi
    TOTAL_APPS_CHECKED=$((TOTAL_APPS_CHECKED + 1))

    APP_OK=1
    ERR_DETAIL=""

    # 3a. Check main binary
    CHK_OUT="$( (cd "$APP_DIR" && dunder check --timings) 2>&1 )"
    CHK_RC=$?
    CHK_MS="$(extract_total_ms "$CHK_OUT")"
    if [[ "$CHK_RC" -ne 0 ]]; then
        APP_OK=0
        ERR_DETAIL="$CHK_OUT"
    fi

    # 3b. Check test suite
    TCHK_OUT="$( (cd "$APP_DIR" && dunder check --tests --timings) 2>&1 )"
    TCHK_RC=$?
    TCHK_MS="$(extract_total_ms "$TCHK_OUT")"
    if [[ "$TCHK_RC" -ne 0 ]]; then
        APP_OK=0
        ERR_DETAIL="${ERR_DETAIL:+$ERR_DETAIL$'\n'}$TCHK_OUT"
    fi

    # 3c. Run headless test suite
    TEST_OUT="$( (cd "$APP_DIR" && dunder test) 2>&1 )"
    TEST_RC=$?
    TEST_SUM="$(extract_test_summary "$TEST_OUT")"
    PNUM="$(extract_passed_num "$TEST_SUM")"
    TOTAL_TESTS_PASSED=$((TOTAL_TESTS_PASSED + PNUM))
    if [[ "$TEST_RC" -ne 0 ]]; then
        APP_OK=0
        ERR_DETAIL="${ERR_DETAIL:+$ERR_DETAIL$'\n'}$TEST_OUT"
    fi

    # 3d. Optional Retina PNG snapshot (skip CLI-only benchmarks without --headless-snapshot / AppRunner)
    SNAP_COL="-"
    if [[ -n "$SNAPSHOT_DIR" ]]; then
        if ! grep -qE '(--headless-snapshot|AppRunner::new|run_pure)' "$APP_DIR/src/main.ddr" 2>/dev/null; then
            SNAP_COL="N/A (CLI)"
        else
            TOTAL_SNAPSHOTS_EXPECTED=$((TOTAL_SNAPSHOTS_EXPECTED + 1))
            SNAP_FILE="$SNAPSHOT_DIR/${APP_NAME}.png"
            rm -f "$SNAP_FILE"
            SNAP_OUT="$( (cd "$APP_DIR" && dunder run -- --headless-snapshot "$SNAP_FILE") 2>&1 )"
            SNAP_RC=$?
            if [[ "$SNAP_RC" -eq 0 && -s "$SNAP_FILE" ]]; then
                SNAP_SZ="$(du -h "$SNAP_FILE" | awk '{print $1}')"
                SNAP_COL="OK ($SNAP_SZ)"
                TOTAL_SNAPSHOTS_OK=$((TOTAL_SNAPSHOTS_OK + 1))
            else
                SNAP_COL="FAIL"
                APP_OK=0
                ERR_DETAIL="${ERR_DETAIL:+$ERR_DETAIL$'\n'}$SNAP_OUT"
            fi
        fi
    fi

    if [[ "$APP_OK" -eq 1 ]]; then
        TOTAL_APPS_PASSED=$((TOTAL_APPS_PASSED + 1))
        printf "  %-14s %-10s %-11s %-20s %-12s %s\n" "$APP_NAME" "$CHK_MS" "$TCHK_MS" "$TEST_SUM" "$SNAP_COL" "PASS"
    else
        FAILURES=$((FAILURES + 1))
        printf "  %-14s %-10s %-11s %-20s %-12s %s\n" "$APP_NAME" "$CHK_MS" "$TCHK_MS" "$TEST_SUM" "$SNAP_COL" "FAIL"
        printf '%s\n' "$ERR_DETAIL" | grep -E "error\[|FAIL|assertion|panic" | head -n 6 | sed 's/^/    /'
    fi
done

echo
echo "================================================================================"
echo "  Summary: Apps $TOTAL_APPS_PASSED/$TOTAL_APPS_CHECKED passed | Total tests passed: $TOTAL_TESTS_PASSED | Failures: $FAILURES"
if [[ -n "$SNAPSHOT_DIR" ]]; then
    echo "  Retina Snapshots: $TOTAL_SNAPSHOTS_OK/$TOTAL_SNAPSHOTS_EXPECTED rendered to $SNAPSHOT_DIR"
fi
echo "================================================================================"

if [[ "$FAILURES" -ne 0 ]]; then
    exit 1
fi
exit 0
