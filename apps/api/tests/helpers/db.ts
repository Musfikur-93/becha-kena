import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const sharedBinaryDir = path.resolve(
  __dirname,
  '../../../../node_modules/.cache/mongodb-memory-server'
);

let replSet: MongoMemoryReplSet | null = null;

export async function connectTestDb(): Promise<string> {
  if (!replSet) {
    fs.mkdirSync(sharedBinaryDir, { recursive: true });
    replSet = await MongoMemoryReplSet.create({
      binary: {
        downloadDir: sharedBinaryDir
      },
      replSet: {
        count: 1,
        storageEngine: 'wiredTiger'
      }
    });
  }

  const uri = replSet.getUri();
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(uri);
  }
  return uri;
}

export async function clearTestDb(): Promise<void> {
  if (mongoose.connection.readyState !== 1) return;
  const collections = mongoose.connection.collections;
  for (const key of Object.keys(collections)) {
    const collection = collections[key];
    if (collection) {
      await collection.deleteMany({});
    }
  }
}

export async function disconnectTestDb(): Promise<void> {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  if (replSet) {
    await replSet.stop();
    replSet = null;
  }
}
