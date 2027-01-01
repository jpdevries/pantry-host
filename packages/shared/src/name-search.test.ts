import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { nameMatcher, nameSearchGlobs } from './name-search';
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
  test(`name matcher: "${query}"`, () => {
    const matches = nameMatcher(query);
    for (const name of wanted) assert.ok(matches(name), `"${query}" should find ${name}`);
    for (const name of skips) assert.ok(!matches(name), `"${query}" should not find ${name}`);
  });
}

test('name search: short words and GLOB wildcards add no patterns', () => {
  for (const q of ['', '  ', 's', 'as', 'egg*', 'egg?', '[eggs]']) assert.deepEqual(nameSearchGlobs(q), []);
});

test('name matcher: an empty query matches everything', () => {
  for (const q of ['', '  ']) assert.ok(nameMatcher(q)('Eggs'));
});

test('name matcher: punctuation in the query is literal', () => {
  assert.ok(nameMatcher('1.5% (organic) eggs')('1.5% (Organic) Egg'));
  assert.ok(!nameMatcher('1.5 eggs')('145 Egg'));
  assert.ok(!nameMatcher('egg|beans')('Green Bean'));
});
