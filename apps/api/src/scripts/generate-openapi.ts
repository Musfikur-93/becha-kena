import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { generateOpenApiDocument } from '../openapi/generator.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const doc = generateOpenApiDocument();
const json = `${JSON.stringify(doc, null, 2)}\n`;

const repoRootPath = path.resolve(__dirname, '../../../../openapi.json');
fs.writeFileSync(repoRootPath, json, 'utf8');
process.stdout.write(`Generated OpenAPI 3.1 specification -> ${repoRootPath}\n`);
