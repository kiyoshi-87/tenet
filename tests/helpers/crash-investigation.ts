import { readFileSync } from 'node:fs';
import { runInvestigationWorkflow } from '../../src/workflow/investigation-workflow.js';
import type { PinnedDifferentialOptions } from '../../src/contracts/index.js';

const [directory, inputFile] = process.argv.slice(2);
if (!directory || !inputFile) throw new Error('Expected investigation directory and input file');
const input = JSON.parse(readFileSync(inputFile, 'utf8')) as PinnedDifferentialOptions;
await runInvestigationWorkflow(directory, input, { crashAfterPrepare: true });
