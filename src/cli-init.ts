import { SUPPORTED_CLIENTS } from './cli-config-client.js';
import { KNOWLEDGE_BASES_ROOT_DIR } from './config/paths.js';
import { KBError } from './errors.js';
import { KnowledgeBaseExistsError, createKnowledgeBase } from './kb-fs.js';

export const INIT_HELP = `kb init — create a new, empty knowledge base

Usage:
  kb init <name> [--format=md|json]

Creates a new knowledge-base directory named <name> under
\`KNOWLEDGE_BASES_ROOT_DIR\` so that \`kb remember\`, \`kb capture\`, and the MCP
\`add_document\` tool can immediately write into it. Until now the only way to
start a fresh shelf was a manual \`mkdir\`; every write path throws
\`KB_NOT_FOUND\` for a directory that does not exist yet.

The shelf is left empty — no index is built and no files are added — so the
first write behaves exactly as it would for any existing KB (least surprise).

The name is validated with the same rules the read and write surfaces use to
address a KB: it must be 1-64 characters matching \`^[a-z0-9][a-z0-9._-]*$\`
(lowercase letters, digits, \`.\`, \`_\`, or \`-\`, starting with a lowercase letter
or digit). Re-running with a name that already exists errors instead of
clobbering the existing shelf.

Options:
  --format=md|json      Output format (default: md). \`md\` prints the created
                        directory path on its first line, then a short
                        "Next steps" block with copy-pasteable commands that
                        name the new shelf: add a note, build the index and
                        search it, and connect an MCP client. \`json\` prints
                        only an object with \`knowledge_base_name\`, \`path\`,
                        and \`created\`.
  --help, -h            Show this help.

Exit codes:
  0   the knowledge base was created
  1   a knowledge base with that name already exists (or another runtime error)
  2   missing / extra arguments, or an unsafe name

Examples:
  kb init new-topic
  kb init research --format=json
`;

interface InitArgs {
  name: string;
  format: 'md' | 'json';
}

function parseInitArgs(rest: string[]): InitArgs {
  let name: string | undefined;
  let format: 'md' | 'json' = 'md';
  for (const arg of rest) {
    if (arg.startsWith('--format=')) {
      const value = arg.slice('--format='.length);
      if (value !== 'md' && value !== 'json') {
        throw new Error(`invalid --format value '${value}' (expected md or json)`);
      }
      format = value;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`unknown option '${arg}'`);
    }
    if (name !== undefined) {
      throw new Error(`unexpected argument '${arg}' (kb init takes a single <name>)`);
    }
    name = arg;
  }
  if (name === undefined || name === '') {
    throw new Error('missing <name> (usage: kb init <name>)');
  }
  return { name, format };
}

export async function runInit(rest: string[] = []): Promise<number> {
  let parsed: InitArgs;
  try {
    parsed = parseInitArgs(rest);
  } catch (err) {
    process.stderr.write(`kb init: ${(err as Error).message}\n`);
    return 2;
  }

  let kbDir: string;
  try {
    kbDir = await createKnowledgeBase(KNOWLEDGE_BASES_ROOT_DIR, parsed.name);
  } catch (err) {
    if (err instanceof KnowledgeBaseExistsError) {
      process.stderr.write(`kb init: ${err.message}\n`);
      return 1;
    }
    if (err instanceof KBError && err.code === 'VALIDATION') {
      // Unsafe / malformed name — an argument problem, not a runtime failure.
      process.stderr.write(`kb init: ${err.message}\n`);
      return 2;
    }
    process.stderr.write(`kb init: ${(err as Error).message}\n`);
    return 1;
  }

  if (parsed.format === 'json') {
    process.stdout.write(`${JSON.stringify({
      knowledge_base_name: parsed.name,
      path: kbDir,
      created: true,
    }, null, 2)}\n`);
  } else {
    process.stdout.write(`Created knowledge base "${parsed.name}" at ${kbDir}\n`);
    process.stdout.write(renderNextSteps(parsed.name, kbDir));
  }
  return 0;
}

/** The client named in the "connect an MCP client" hint. */
const HINT_CLIENT = 'claude-code';

/**
 * The commands the md "Next steps" block prints, as argv arrays (without the
 * leading `kb`). Exported so tests can run each one through the real parser.
 */
export function nextStepCommands(name: string): {
  remember: string[];
  search: string[];
  client: string[];
} {
  return {
    remember: ['remember', `--kb=${name}`, `--title=First note`, `--stdin`, `--yes`, `--no-check-similar`],
    search: ['search', 'your question', `--kb=${name}`, `--refresh`],
    client: ['config', 'client', HINT_CLIENT],
  };
}

export function renderNextSteps(name: string, kbDir: string): string {
  const cmd = nextStepCommands(name);
  const kb = (argv: string[]): string => ['kb', ...argv.map(shellQuote)].join(' ');
  const otherClients = SUPPORTED_CLIENTS.filter((c) => c !== HINT_CLIENT).join(', ');
  return [
    '',
    'Next steps:',
    `  1. Add a note (or drop .md files into ${kbDir}):`,
    `       echo '# First note' | ${kb(cmd.remember)}`,
    '  2. Build the index and search it (the first search needs --refresh):',
    `       ${kb(cmd.search)}`,
    `  3. Print the setup for an MCP client (also: ${otherClients}):`,
    `       ${kb(cmd.client)}`,
    '',
  ].join('\n');
}

function shellQuote(arg: string): string {
  if (arg.length === 0) return "''";
  if (/^[A-Za-z0-9_./:@%+=-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}
