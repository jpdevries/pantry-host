import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { nameSearchGlobs } from './name-search';
import cases from './name-search-cases.json' with { type: 'json' };

const db = new DatabaseSync(':memory:');
const globMatch = db.prepare("SELECT (' ' || lower(?) || ' ') GLOB ? AS hit");
const likeMatch = db.prepare("SELECT ? LIKE ? COLLATE NOCASE AS hit");

function finds(query: string, name: string): boolean {
  return likeMatch.get(name, `%${query}%`)!.hit === 1
    || nameSearchGlobs(query).some((g) => globMatch.get(name, g)!.hit === 1);
}

for (const { query, finds: wanted, skips } of cases) {
  test(`name search: "${query}"`, () => {
    for (const name of wanted) assert.ok(finds(query, name), `"${query}" should find ${name}`);
    for (const name of skips) assert.ok(!finds(query, name), `"${query}" should not find ${name}`);
  });
}

test('name search: short words and GLOB wildcards add no patterns', () => {
  for (const q of ['', '  ', 's', 'as', 'egg*', 'egg?', '[eggs]']) assert.deepEqual(nameSearchGlobs(q), []);
});
