import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { statIndexStorage } from './index-storage.js';

describe('statIndexStorage', () => {
  it('stats the resolved versioned index binary and sibling docstore.json', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-index-storage-test-'));
    try {
      const versionDir = path.join(tmp, 'models', 'fake__model', 'index.v2');
      await fsp.mkdir(versionDir, { recursive: true });
      const indexFile = path.join(versionDir, 'faiss.index');
      const docstoreFile = path.join(versionDir, 'docstore.json');
      await fsp.writeFile(indexFile, Buffer.alloc(1024, 1));
      await fsp.writeFile(docstoreFile, Buffer.alloc(512, 2));

      const result = await statIndexStorage(indexFile, 64);

      expect(result).toEqual({
        vector_binary_bytes: 1024,
        docstore_bytes: 512,
        total_bytes: 1536,
        bytes_per_vector: 24,
        vectors: 64,
      });
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('returns zero byte sizes when no active index binary exists', async () => {
    await expect(statIndexStorage(null, 600)).resolves.toEqual({
      vector_binary_bytes: 0,
      docstore_bytes: 0,
      total_bytes: 0,
      bytes_per_vector: 0,
      vectors: 600,
    });
  });

  it('returns zero bytes_per_vector when vector count is zero', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-index-storage-empty-'));
    try {
      const indexFile = path.join(tmp, 'faiss.index');
      await fsp.writeFile(indexFile, Buffer.alloc(256, 1));
      const result = await statIndexStorage(indexFile, 0);
      expect(result).toEqual({
        vector_binary_bytes: 256,
        docstore_bytes: 0,
        total_bytes: 256,
        bytes_per_vector: 0,
        vectors: 0,
      });
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
