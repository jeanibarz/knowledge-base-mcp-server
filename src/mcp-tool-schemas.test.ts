import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { KnowledgeBaseServer } from './KnowledgeBaseServer.js';
import { ASK_KNOWLEDGE_INPUT, RETRIEVE_KNOWLEDGE_INPUT } from './mcp-tool-specs.js';

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

function withoutDescriptions(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(withoutDescriptions);
  if (value === null || typeof value !== 'object') return value;

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'description')
      .map(([key, child]) => [key, withoutDescriptions(child)]),
  );
}

describe('MCP tool JSON Schema contract', () => {
  it('still strips unknown fields from search and ask inputs at runtime', () => {
    for (const input of [RETRIEVE_KNOWLEDGE_INPUT, ASK_KNOWLEDGE_INPUT]) {
      const schema = z.object(input);

      expect(schema.parse({ query: 'test query', unexpected: true })).toEqual({
        query: 'test query',
      });
    }
  });

  it('pins structurally meaningful schemas emitted by a real listTools round trip', async () => {
    const fixturePath = resolve('src/__fixtures__/mcp-tool-schemas.json');
    const server = new KnowledgeBaseServer();
    const mcp = (server as unknown as { mcp: McpServer }).mcp;
    const client = new Client({ name: 'schema-contract-test', version: '0.0.0-test' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await mcp.connect(serverTransport);
      await client.connect(clientTransport);

      const response = await client.listTools();
      expect(response.tools).toHaveLength(13);

      const emitted = Object.fromEntries(
        response.tools
          .map((tool) => [tool.name, withoutDescriptions(tool.inputSchema as JsonValue)] as const)
          .sort(([left], [right]) => left.localeCompare(right)),
      );

      if (process.argv.includes('-u') || process.argv.includes('--updateSnapshot')) {
        await writeFile(fixturePath, `${JSON.stringify(emitted, null, 2)}\n`);
      }
      const expected = JSON.parse(await readFile(fixturePath, 'utf8')) as JsonValue;
      expect(emitted).toEqual(expected);

      // Issue #1372 — export_citations fails closed on malformed frontmatter
      // and resource-read policy / quarantine / ingest-filter denials; keep
      // the model-facing description aligned with runtime enforcement.
      const exportCitationsTool = response.tools.find((tool) => tool.name === 'export_citations');
      expect(exportCitationsTool?.description).toBeDefined();
      expect(exportCitationsTool?.description).not.toMatch(/missing or invalid frontmatter/i);
      expect(exportCitationsTool?.description).toMatch(/malformed/i);
      expect(exportCitationsTool?.description).toContain('PERMISSION_DENIED');
      expect(exportCitationsTool?.description).toContain('kb_policy.resource_read');
    } finally {
      await client.close();
      await mcp.close();
    }
  });
});
