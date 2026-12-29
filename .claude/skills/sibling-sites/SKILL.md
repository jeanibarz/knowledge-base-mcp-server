---
name: sibling-sites
description: Run a fast ripgrep sweep for same-class sibling bugs after fixing a defect or before opening a PR (LLM call sites, URL path joins, hardcoded index filenames, hand-rolled temp files, symlink-following copies, unclamped setTimeout delays).
keywords: [bug-fix, sibling-check, ripgrep, audit, regression, review]
applies_to:
  - claude-code
  - claude-desktop
  - codex-cli
  - cursor
  - continue
  - cline
last_verified: 2026-12-29
---

# Sibling-Sites Sweep

After fixing a bug (and before declaring a fix complete), check the rest of the codebase for other sites sharing the same failure class. Use `rg` — it finishes in tens of milliseconds and finds injected calls (e.g. `deps.callChatCompletion`) that TypeScript LS and `graphify` miss.

> **Host notes:**
> - `/usr/bin/sg` on Linux is `newgrp`, **not** `ast-grep`. Do not invoke `sg` expecting an AST search.
> - `graphify` is for high-level orientation only; it can miss injected callers and reverse edge direction, so never treat it as proof that no other call site exists.

## 4-step procedure

1. **Name the invariant** that failed (e.g., "outbound LLM messages are redacted", "base URL path prefixes are preserved", "atomic writes use `writeFileAtomicDurable`", "delays are clamped to `MAX_SETTIMEOUT_MS`").
2. **Run the matching `rg` recipe** below across `src/` (add `benchmarks/` or `scripts/` when the bug lives there).
3. **Classify every match** in your working notes as one of:
   - *fixed* (covered by your change),
   - *safe* (with a one-line reason), or
   - *sibling bug*.
4. **Close the loop:** fix obvious same-class siblings inside your PR's scope; for out-of-scope siblings, file a tracking GitHub issue following the rule in `CLAUDE.md` rather than silently skipping them.

## 6 `rg` recipes for repeat bug classes

### 1. Outbound LLM call sites (including injected `deps.*`)

```bash
rg -n '\bcallChatCompletion(Once)?\b|deps\.callChat|/chat/completions' src --glob '!*.test.ts'
```

Check: redaction policy, streaming idle timeout clamping, fake-LLM routing, and error mapping.

### 2. Root-relative `new URL('/...', base)` (strips path prefixes)

```bash
rg -n "new URL\(['\"\`]/" src --glob '!*.test.ts'
```

Check: `new URL('/v1/...', 'https://proxy.example/api')` drops `/api`. Join relative to the normalized base pathname instead.

### 3. Hardcoded `'faiss.index'` outside layout owners

```bash
rg -n "['\"\`]faiss\.index['\"\`]" src --glob '!*.test.ts'
```

Check: only `src/faiss-store-layout.ts` (`FAISS_INDEX_FILENAME`, `LEGACY_INDEX_NAME`) and `src/hnsw-index-adapter.ts` (`HNSW_INDEX_FILENAME`) should define dense index filenames (HNSW uses `hnsw.index`).

### 4. Hand-rolled `.tmp` temp-file templates

```bash
rg -n '\.tmp\b' src --glob '!*.test.ts'
```

Check: prefer `writeFileAtomicDurable` (`src/file-utils.ts`, which uses `.kb-tmp.`). Any custom temp path must clean up on both write and rename failures.

### 5. Symlink-following copy / recursive copy options

```bash
rg -n 'dereference:\s*true|fsp\.copyFile\(' src --glob '!*.test.ts'
```

Check: backups, exports, and restores must not follow escaping symlinks (`dereference: false` or explicit `lstat` / containment check).

### 6. Unclamped `setTimeout` delays / 32-bit signed max literals

```bash
rg -n 'setTimeout\(|2_147_483_647|timeoutMs' src --glob '!*.test.ts'
```

Check: Node overflows `setTimeout` delays above `MAX_SETTIMEOUT_MS` (`2_147_483_647` ms, exported from `src/config/provider.ts`) to `1 ms`. Reuse `MAX_SETTIMEOUT_MS` instead of scattering raw literals.
