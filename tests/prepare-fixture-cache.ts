import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { prepareFixtureCache } from '../src/runner/fixture-cache.js';

const directory = resolve('runs/cache-preparation');
mkdirSync(directory, { recursive: true, mode: 0o700 });
const result = await prepareFixtureCache(resolve('tests/fixtures/maven'), directory);
console.log(JSON.stringify(result, null, 2));
