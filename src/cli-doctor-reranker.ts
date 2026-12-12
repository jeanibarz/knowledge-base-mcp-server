// Reranker readiness probe.
// Split out of cli-doctor.ts (issue #1356); behaviour is unchanged.

import * as fsp from 'fs/promises';
import { realpathSync } from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import { resolveRerankerConfig } from './config/reranker.js';
import { RERANK_ADDON_MISSING_MESSAGE } from './reranker.js';
import { DoctorReport } from './cli-doctor-types.js';

export async function readRerankerHealth(): Promise<DoctorReport['reranker']> {
  let config;
  try {
    config = resolveRerankerConfig();
  } catch (err) {
    return {
      enabled: false,
      model: '<invalid>',
      top_n: 0,
      status: 'error',
      cache_path: null,
      detail: (err as Error).message,
    };
  }

  if (!config.enabled) {
    return {
      enabled: false,
      model: config.model,
      top_n: config.topN,
      status: 'ok',
      cache_path: null,
      detail: 'KB_RERANK is off',
    };
  }

  if (!isTransformersInstalled()) {
    return {
      enabled: true,
      model: config.model,
      top_n: config.topN,
      status: 'warn',
      cache_path: null,
      detail: RERANK_ADDON_MISSING_MESSAGE,
    };
  }

  const cachePath = await findHuggingFaceModelCachePath(config.model);
  return {
    enabled: true,
    model: config.model,
    top_n: config.topN,
    status: cachePath === null ? 'warn' : 'ok',
    cache_path: cachePath,
    detail: cachePath === null
      ? 'reranker model cache not found; first enabled call may download the model or degrade offline'
      : 'reranker model cache found',
  };
}

// #1176: @huggingface/transformers is an optional peer, not installed by default.
// Approximation: this resolves through CommonJS (createRequire), which also honours
// NODE_PATH, whereas the runtime ESM import() does not. It is only a doctor hint.
function isTransformersInstalled(): boolean {
  // Resolve relative to the running CLI (avoids import.meta, which ts-jest rejects);
  // fall back to cwd when argv[1] is missing or not a real file.
  const bases: string[] = [];
  try {
    if (process.argv[1]) bases.push(realpathSync(process.argv[1]));
  } catch {
    // fall through to cwd
  }
  bases.push(path.join(process.cwd(), 'noop.js'));
  for (const base of bases) {
    try {
      createRequire(base).resolve('@huggingface/transformers');
      return true;
    } catch {
      // try next base
    }
  }
  return false;
}

async function findHuggingFaceModelCachePath(model: string): Promise<string | null> {
  const hfHome = process.env.HF_HOME || process.env.TRANSFORMERS_CACHE ||
    (process.env.HOME ? path.join(process.env.HOME, '.cache', 'huggingface') : null);
  if (hfHome === null) return null;
  const modelDirName = `models--${model.replace(/\//g, '--')}`;
  const candidates = [
    path.join(hfHome, 'hub', modelDirName),
    path.join(hfHome, modelDirName),
  ];
  for (const candidate of candidates) {
    try {
      const stat = await fsp.stat(candidate);
      if (stat.isDirectory()) return candidate;
    } catch {
      // best-effort cache probe
    }
  }
  return null;
}
