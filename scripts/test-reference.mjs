// node --experimental-strip-types scripts/test-reference.mjs — checks how the search box reads references (src/lib/bible/reference.ts).
import assert from 'node:assert/strict';
import { parseReference } from '../src/lib/bible/reference.ts';

const is = (text, name, chapter = null, verse = null) =>
  assert.deepEqual(parseReference(text), { name, chapter, verse }, text);

is('', '');
is('John', 'john');
is('1', '1');
is('1 John', '1 john');
is('John 3', 'john', 3);
is('dan. 2', 'dan', 2);
is('psalm 119', 'psalm', 119);
is('Romans 8:28', 'romans', 8, 28);
is('  romans  8 : 28 ', 'romans', 8, 28);
is('romans 8.28', 'romans', 8, 28);
is('romans 8 28', 'romans', 8, 28);
is('romans 8:28-30', 'romans', 8, 28);
is('romans 8:28–', 'romans', 8, 28);
is('romans 8:', 'romans', 8);
is('romans8:28', 'romans', 8, 28);
is('1 john 4:8', '1 john', 4, 8);
is('1john 4:8', '1john', 4, 8);
is('song of solomon 2:1', 'song of solomon', 2, 1);
is('psalm 119:105', 'psalm', 119, 105);
is('요한복음 3:16', '요한복음', 3, 16);
is('约翰福音3：16', '约翰福音', 3, 16);
is('1. mose 1:1', '1. mose', 1, 1);
console.log('reference: all checks passed');
