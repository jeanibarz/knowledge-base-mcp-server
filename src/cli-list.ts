import * as path from 'path';
import { KNOWLEDGE_BASES_ROOT_DIR } from './config/paths.js';
import { describeKnowledgeBase, listKnowledgeBases } from './kb-fs.js';
import {
  readKbWritePolicySummary,
  type KbWritePolicySummary,
} from './kb-write-policy.js';

export const LIST_HELP = `kb list — list available knowledge bases

Usage:
  kb list [--describe|-v] [--format=md|json]

Reads \`KNOWLEDGE_BASES_ROOT_DIR\` and prints one knowledge-base name per
line (text format) or a JSON array (\`--format=json\`). Strictly read-only —
does not touch the FAISS index.

Options:
  --describe, -v        Append a one-line description sourced from each
                        KB's README.md and surface non-default write policies
                        from \`.kb-policy.json\`. With \`--format=json\`, adds
                        \`description\` (and \`write_policy\` when present).
  --format=md|json      Output format (default: md). \`md\` is plain text;
                        \`json\` is a stable shape suitable for agent shells.
  --help, -h            Show this help.

Examples:
  kb list
  kb list --describe
  kb list --format=json
`;

interface ListArgs {
  describe: boolean;
  format: 'md' | 'json';
}

function parseListArgs(rest: string[]): ListArgs {
  let describe = false;
  let format: 'md' | 'json' = 'md';
  for (const arg of rest) {
    if (arg === '--describe' || arg === '-v') {
      describe = true;
      continue;
    }
    if (arg.startsWith('--format=')) {
      const value = arg.slice('--format='.length);
      if (value !== 'md' && value !== 'json') {
        throw new Error(`invalid --format value '${value}' (expected md or json)`);
      }
      format = value;
      continue;
    }
    throw new Error(`unknown option '${arg}'`);
  }
  return { describe, format };
}

function toJsonWritePolicy(
  policy: KbWritePolicySummary,
): Record<string, unknown> | undefined {
  if (!policy.present) return undefined;
  return {
    mutations: policy.mutations,
    ...(policy.reason !== undefined ? { reason: policy.reason } : {}),
    ...(policy.surfaces !== undefined ? { surfaces: policy.surfaces } : {}),
  };
}

function formatPolicyBadge(policy: KbWritePolicySummary): string {
  if (!policy.present) return '';
  const hasSurfaces =
    policy.surfaces !== undefined && Object.keys(policy.surfaces).length > 0;
  if (policy.mutations === 'allow' && !hasSurfaces) return '';

  const parts: string[] = [];
  if (policy.mutations === 'deny') {
    parts.push('read-only');
  } else if (policy.mutations === 'append-only') {
    parts.push('append-only');
  } else if (policy.mutations === 'invalid') {
    parts.push('policy: invalid');
  } else if (hasSurfaces) {
    parts.push('mutations: allow');
  }

  if (hasSurfaces && policy.surfaces !== undefined) {
    const surfaceList = Object.entries(policy.surfaces)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([surface, mode]) => `${surface}=${mode}`)
      .join(', ');
    parts.push(surfaceList);
  }

  const label = `[${parts.join('; ')}]`;
  return policy.reason !== undefined ? `${label} (${policy.reason})` : label;
}

export async function runList(rest: string[] = []): Promise<number> {
  let parsed: ListArgs;
  try {
    parsed = parseListArgs(rest);
  } catch (err) {
    process.stderr.write(`kb list: ${(err as Error).message}\n`);
    return 2;
  }

  try {
    const kbs = await listKnowledgeBases(KNOWLEDGE_BASES_ROOT_DIR);

    if (parsed.format === 'json') {
      const items = parsed.describe
        ? await Promise.all(
            kbs.map(async (name) => {
              const [description, policy] = await Promise.all([
                describeKnowledgeBase(KNOWLEDGE_BASES_ROOT_DIR, name),
                readKbWritePolicySummary(path.join(KNOWLEDGE_BASES_ROOT_DIR, name)),
              ]);
              const writePolicy = toJsonWritePolicy(policy);
              return {
                name,
                description,
                ...(writePolicy !== undefined ? { write_policy: writePolicy } : {}),
              };
            }),
          )
        : kbs.map((name) => ({ name }));
      process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
      return 0;
    }

    if (!parsed.describe) {
      for (const name of kbs) {
        process.stdout.write(`${name}\n`);
      }
      return 0;
    }

    const details = await Promise.all(
      kbs.map(async (name) => {
        const [description, policy] = await Promise.all([
          describeKnowledgeBase(KNOWLEDGE_BASES_ROOT_DIR, name),
          readKbWritePolicySummary(path.join(KNOWLEDGE_BASES_ROOT_DIR, name)),
        ]);
        return { description, badge: formatPolicyBadge(policy) };
      }),
    );
    const longest = kbs.reduce((max, n) => Math.max(max, n.length), 0);
    for (let i = 0; i < kbs.length; i++) {
      const { description, badge } = details[i];
      const suffix = [description, badge].filter((part) => part.length > 0).join(' ');
      if (suffix.length === 0) {
        process.stdout.write(`${kbs[i]}\n`);
      } else {
        process.stdout.write(`${kbs[i].padEnd(longest)}   ${suffix}\n`);
      }
    }
    return 0;
  } catch (err) {
    process.stderr.write(`kb list: ${(err as Error).message}\n`);
    return 1;
  }
}
