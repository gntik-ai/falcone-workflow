import { readFile } from 'node:fs/promises';
import { createLoader, validateMatrix } from '@falcone-workflow/contract-fixtures';

// Pass a path to your edited copy, or use the bundled authoring example.
const source = process.argv[2] ?? new URL('./repository.json', import.meta.url);
const matrix = validateMatrix(JSON.parse(await readFile(source, 'utf8')));
const loader = createLoader([matrix]);
// Keep these explicit; update both if you change the example's id or version.
const entry = loader.loadFixture('synthetic-repository', 'authoring-repository-v1');
console.log(JSON.stringify(entry, null, 2));
