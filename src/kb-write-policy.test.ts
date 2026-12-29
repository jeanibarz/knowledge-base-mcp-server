import { describe, expect, it } from '@jest/globals';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { KBError } from './errors.js';
import {
  KB_WRITE_POLICY_FILENAME,
  assertKbWritePolicyAllowsMutation,
  assertKbWritePolicyAllowsShelf,
  readKbWritePolicy,
  readKbWritePolicySummary,
} from './kb-write-policy.js';

describe('KB write policy', () => {
  async function makeKb(): Promise<{ tempDir: string; kbDir: string; targetPath: string }> {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-write-policy-'));
    const kbDir = path.join(tempDir, 'alpha');
    const targetPath = path.join(kbDir, 'notes', 'a.md');
    await fsp.mkdir(path.dirname(targetPath), { recursive: true });
    await fsp.writeFile(targetPath, 'note\n', 'utf-8');
    return { tempDir, kbDir, targetPath };
  }

  it('defaults missing policy files to allow', async () => {
    const { tempDir, kbDir, targetPath } = await makeKb();
    try {
      await expect(readKbWritePolicy(kbDir)).resolves.toMatchObject({
        mutations: 'allow',
        present: false,
      });
      await expect(assertKbWritePolicyAllowsMutation(kbDir, targetPath)).resolves.toBeUndefined();
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('denies mutations when the policy says deny', async () => {
    const { tempDir, kbDir, targetPath } = await makeKb();
    try {
      await fsp.writeFile(
        path.join(kbDir, KB_WRITE_POLICY_FILENAME),
        '{"mutations":"deny"}\n',
        'utf-8',
      );

      await expect(assertKbWritePolicyAllowsMutation(kbDir, targetPath)).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringMatching(
          /denies mutations for this shelf.*"mutations": "deny"/s,
        ),
      });
      await expect(readKbWritePolicy(kbDir)).resolves.toMatchObject({
        mutations: 'deny',
        present: true,
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('propagates read errors other than a missing file instead of defaulting to allow', async () => {
    // Only ENOENT/ENOTDIR (a genuinely absent policy) may fall back to allow.
    // Any other read failure must propagate so a transient/permission error
    // is never silently treated as a policy-free (allow) shelf.
    const { tempDir, kbDir } = await makeKb();
    try {
      // Make the policy path a directory so reading it fails with EISDIR.
      await fsp.mkdir(path.join(kbDir, KB_WRITE_POLICY_FILENAME), { recursive: true });

      await expect(readKbWritePolicy(kbDir)).rejects.toMatchObject({ code: 'EISDIR' });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('fails closed for invalid policy JSON with an actionable validation error', async () => {
    const { tempDir, kbDir, targetPath } = await makeKb();
    try {
      await fsp.writeFile(path.join(kbDir, KB_WRITE_POLICY_FILENAME), '{nope', 'utf-8');

      await expect(assertKbWritePolicyAllowsMutation(kbDir, targetPath)).rejects.toMatchObject({
        code: 'VALIDATION',
        message: expect.stringContaining('writes are denied until the policy file is fixed or removed'),
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('reads an explicit allow policy as present and permits mutations', async () => {
    const { tempDir, kbDir, targetPath } = await makeKb();
    try {
      await fsp.writeFile(
        path.join(kbDir, KB_WRITE_POLICY_FILENAME),
        '{"mutations":"allow"}\n',
        'utf-8',
      );

      await expect(readKbWritePolicy(kbDir)).resolves.toMatchObject({
        mutations: 'allow',
        present: true,
      });
      await expect(assertKbWritePolicyAllowsMutation(kbDir, targetPath)).resolves.toBeUndefined();
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('defaults an object without a mutations key to allow while marking it present', async () => {
    const { tempDir, kbDir, targetPath } = await makeKb();
    try {
      await fsp.writeFile(path.join(kbDir, KB_WRITE_POLICY_FILENAME), '{}\n', 'utf-8');

      await expect(readKbWritePolicy(kbDir)).resolves.toMatchObject({
        mutations: 'allow',
        present: true,
      });
      await expect(assertKbWritePolicyAllowsMutation(kbDir, targetPath)).resolves.toBeUndefined();
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  // A parseable but out-of-enum `mutations` value must fail closed (deny by
  // rejecting the policy) rather than being coerced to allow.
  it.each([
    ['unknown string', '{"mutations":"maybe"}'],
    ['capitalized enum', '{"mutations":"Deny"}'],
    ['boolean true', '{"mutations":true}'],
    ['boolean false', '{"mutations":false}'],
    ['number', '{"mutations":1}'],
    ['empty string', '{"mutations":""}'],
  ])('rejects an invalid mutations value (%s)', async (_label, body) => {
    const { tempDir, kbDir } = await makeKb();
    try {
      await fsp.writeFile(path.join(kbDir, KB_WRITE_POLICY_FILENAME), body, 'utf-8');

      await expect(readKbWritePolicy(kbDir)).rejects.toMatchObject({ code: 'VALIDATION' });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('treats an explicit null mutations value as the "allow" default', async () => {
    // `mutations` is read with `?? 'allow'`, so an explicit JSON null is
    // nullish and coerces to the allow default rather than being rejected.
    // Pinned here so a mutation to that operator is caught rather than masked.
    const { tempDir, kbDir } = await makeKb();
    try {
      await fsp.writeFile(
        path.join(kbDir, KB_WRITE_POLICY_FILENAME),
        '{"mutations":null}',
        'utf-8',
      );

      await expect(readKbWritePolicy(kbDir)).resolves.toMatchObject({
        mutations: 'allow',
        present: true,
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  // Well-formed JSON that is not a plain object is not a policy: it must fail
  // closed rather than be treated as an empty (allow) policy.
  it.each([
    ['array', '[]'],
    ['number', '42'],
    ['string', '"deny"'],
    ['null literal', 'null'],
    ['boolean', 'true'],
  ])('rejects non-object JSON (%s)', async (_label, body) => {
    const { tempDir, kbDir } = await makeKb();
    try {
      await fsp.writeFile(path.join(kbDir, KB_WRITE_POLICY_FILENAME), body, 'utf-8');

      await expect(readKbWritePolicy(kbDir)).rejects.toMatchObject({ code: 'VALIDATION' });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects extra keys so the carrier stays strict', async () => {
    const { tempDir, kbDir } = await makeKb();
    try {
      await fsp.writeFile(
        path.join(kbDir, KB_WRITE_POLICY_FILENAME),
        '{"mutations":"allow","other":true}\n',
        'utf-8',
      );

      await expect(readKbWritePolicy(kbDir)).rejects.toBeInstanceOf(KBError);
      await expect(readKbWritePolicy(kbDir)).rejects.toMatchObject({ code: 'VALIDATION' });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('protects the policy file from managed mutation surfaces even when writes are allowed', async () => {
    const { tempDir, kbDir } = await makeKb();
    try {
      const policyPath = path.join(kbDir, KB_WRITE_POLICY_FILENAME);
      await fsp.writeFile(policyPath, '{"mutations":"allow"}\n', 'utf-8');

      await expect(assertKbWritePolicyAllowsMutation(kbDir, policyPath)).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('cannot modify .kb-policy.json'),
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('includes an optional reason string in denial messages and summary', async () => {
    const { tempDir, kbDir, targetPath } = await makeKb();
    try {
      await fsp.writeFile(
        path.join(kbDir, KB_WRITE_POLICY_FILENAME),
        JSON.stringify({ mutations: 'deny', reason: 'auto-generated by n8n cron' }),
        'utf-8',
      );

      await expect(readKbWritePolicy(kbDir)).resolves.toMatchObject({
        mutations: 'deny',
        reason: 'auto-generated by n8n cron',
        present: true,
      });
      await expect(assertKbWritePolicyAllowsMutation(kbDir, targetPath)).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('Reason: auto-generated by n8n cron.'),
      });
      await expect(readKbWritePolicySummary(kbDir)).resolves.toEqual({
        mutations: 'deny',
        reason: 'auto-generated by n8n cron',
        present: true,
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('enforces append-only mode: permits create and append, denies rewrite, delete, and unspecified ops', async () => {
    const { tempDir, kbDir, targetPath } = await makeKb();
    try {
      await fsp.writeFile(
        path.join(kbDir, KB_WRITE_POLICY_FILENAME),
        JSON.stringify({ mutations: 'append-only', reason: 'immutable history' }),
        'utf-8',
      );

      await expect(
        assertKbWritePolicyAllowsMutation(kbDir, targetPath, { operation: 'create' }),
      ).resolves.toBeUndefined();
      await expect(
        assertKbWritePolicyAllowsMutation(kbDir, targetPath, { operation: 'append' }),
      ).resolves.toBeUndefined();
      await expect(
        assertKbWritePolicyAllowsMutation(kbDir, targetPath, { operation: 'rewrite' }),
      ).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringMatching(/denies rewrite.*"append-only".*Reason: immutable history\./s),
      });
      await expect(
        assertKbWritePolicyAllowsMutation(kbDir, targetPath, { operation: 'delete' }),
      ).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('denies delete'),
      });
      await expect(assertKbWritePolicyAllowsShelf(kbDir)).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('enforces per-surface overrides (mcp vs cli) with fallback to mutations', async () => {
    const { tempDir, kbDir, targetPath } = await makeKb();
    try {
      await fsp.writeFile(
        path.join(kbDir, KB_WRITE_POLICY_FILENAME),
        JSON.stringify({
          mutations: 'allow',
          surfaces: { mcp: 'deny', cli: 'append-only' },
        }),
        'utf-8',
      );

      await expect(
        assertKbWritePolicyAllowsMutation(kbDir, targetPath, { surface: 'mcp', operation: 'create' }),
      ).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('"surfaces.mcp": "deny"'),
      });
      await expect(
        assertKbWritePolicyAllowsMutation(kbDir, targetPath, { surface: 'cli', operation: 'append' }),
      ).resolves.toBeUndefined();
      await expect(
        assertKbWritePolicyAllowsMutation(kbDir, targetPath, { surface: 'cli', operation: 'rewrite' }),
      ).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('"surfaces.cli": "append-only"'),
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it.each([
    ['non-string reason', '{"mutations":"deny","reason":123}'],
    ['non-object surfaces', '{"mutations":"allow","surfaces":"deny"}'],
    ['unknown surface key', '{"mutations":"allow","surfaces":{"http":"deny"}}'],
    ['invalid surface value', '{"mutations":"allow","surfaces":{"mcp":"readonly"}}'],
  ])('fails closed on invalid reason or surfaces (%s)', async (_label, body) => {
    const { tempDir, kbDir } = await makeKb();
    try {
      await fsp.writeFile(path.join(kbDir, KB_WRITE_POLICY_FILENAME), body, 'utf-8');
      await expect(readKbWritePolicy(kbDir)).rejects.toMatchObject({ code: 'VALIDATION' });
      await expect(readKbWritePolicySummary(kbDir)).resolves.toEqual({
        mutations: 'invalid',
        present: true,
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  const itSymlink = process.platform === 'win32' ? it.skip : it;

  it('rejects case-variant .kb-policy.json targets regardless of host filesystem case sensitivity', async () => {
    const { tempDir, kbDir } = await makeKb();
    try {
      await expect(
        assertKbWritePolicyAllowsMutation(kbDir, path.join(kbDir, '.KB-POLICY.JSON')),
      ).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('cannot modify .kb-policy.json'),
      });
      await expect(
        assertKbWritePolicyAllowsMutation(kbDir, path.join(kbDir, '.Kb-Policy.Json')),
      ).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('cannot modify .kb-policy.json'),
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  itSymlink('rejects symlink and directory-alias targets pointing at .kb-policy.json', async () => {
    const { tempDir, kbDir } = await makeKb();
    try {
      const policyPath = path.join(kbDir, KB_WRITE_POLICY_FILENAME);
      const fileLink = path.join(kbDir, 'link.md');
      const dirAlias = path.join(kbDir, 'alias');
      await fsp.symlink(policyPath, fileLink);
      await fsp.symlink(kbDir, dirAlias, 'dir');

      // Even before .kb-policy.json exists (dangling file link and parent dir alias)
      await expect(assertKbWritePolicyAllowsMutation(kbDir, fileLink)).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('cannot modify .kb-policy.json'),
      });
      await expect(
        assertKbWritePolicyAllowsMutation(kbDir, path.join(dirAlias, KB_WRITE_POLICY_FILENAME)),
      ).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('cannot modify .kb-policy.json'),
      });

      // And once .kb-policy.json exists
      await fsp.writeFile(policyPath, '{"mutations":"allow"}\n', 'utf-8');
      await expect(assertKbWritePolicyAllowsMutation(kbDir, fileLink)).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('cannot modify .kb-policy.json'),
      });
      await expect(
        assertKbWritePolicyAllowsMutation(kbDir, path.join(dirAlias, '.KB-POLICY.JSON')),
      ).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('cannot modify .kb-policy.json'),
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects .index/ internals, hidden dot-prefixed paths, and the KB root', async () => {
    const { tempDir, kbDir } = await makeKb();
    try {
      const indexDir = path.join(kbDir, '.index');
      const quarantinePath = path.join(indexDir, 'quarantine.jsonl');
      await fsp.mkdir(indexDir, { recursive: true });
      await fsp.writeFile(quarantinePath, '{"relative_path":"secret.md"}\n', 'utf-8');

      await expect(assertKbWritePolicyAllowsMutation(kbDir, quarantinePath)).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('.index/'),
      });
      await expect(
        assertKbWritePolicyAllowsMutation(kbDir, path.join(kbDir, '.INDEX', 'quarantine.jsonl')),
      ).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('.index/'),
      });
      await expect(
        assertKbWritePolicyAllowsMutation(kbDir, path.join(kbDir, 'notes', '.hidden.md')),
      ).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      });
      await expect(assertKbWritePolicyAllowsMutation(kbDir, kbDir)).rejects.toMatchObject({
        code: 'VALIDATION',
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  itSymlink('rejects symlinks and directory aliases targeting .index/ internals', async () => {
    const { tempDir, kbDir } = await makeKb();
    try {
      const indexDir = path.join(kbDir, '.index');
      const quarantinePath = path.join(indexDir, 'quarantine.jsonl');
      await fsp.mkdir(indexDir, { recursive: true });
      await fsp.writeFile(quarantinePath, '{"relative_path":"secret.md"}\n', 'utf-8');
      const quarantineLink = path.join(kbDir, 'q-link.jsonl');
      const indexAlias = path.join(kbDir, 'idx-alias');
      await fsp.symlink(quarantinePath, quarantineLink);
      await fsp.symlink(indexDir, indexAlias, 'dir');

      await expect(assertKbWritePolicyAllowsMutation(kbDir, quarantineLink)).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('.index/'),
      });
      await expect(
        assertKbWritePolicyAllowsMutation(kbDir, path.join(indexAlias, 'new.jsonl')),
      ).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('.index/'),
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  itSymlink('fails closed when .kb-policy.json is a dangling symlink (#1572)', async () => {
    const { tempDir, kbDir, targetPath } = await makeKb();
    try {
      await fsp.symlink(
        path.join(tempDir, 'missing-policy.json'),
        path.join(kbDir, KB_WRITE_POLICY_FILENAME),
      );
      await expect(readKbWritePolicy(kbDir)).rejects.toMatchObject({ code: 'VALIDATION' });
      await expect(assertKbWritePolicyAllowsMutation(kbDir, targetPath)).rejects.toMatchObject({
        code: 'VALIDATION',
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });
});
