import { after, before, beforeEach, describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { graphql, type GraphQLSchema } from 'graphql';
import { gql } from './helpers/gql.ts';
import { resetDb } from './helpers/reset.ts';

// The pantry and recipe title searches have three resolvers each: Rust (the harness server), Node and
// the web PWA. All of them must answer the shared cases the same way.
const ROOT = join(import.meta.dirname, '..', '..');
type Case = { query: string; finds: string[]; skips: string[] };
const CASES: Case[] = JSON.parse(
  readFileSync(join(ROOT, 'packages/shared/src/name-search-cases.json'), 'utf8'),
);
const NAMES = [...new Set(CASES.flatMap((c) => [...c.finds, ...c.skips]))];

type Run = <T>(query: string, variables?: Record<string, unknown>) => Promise<T>;
const ADD = `mutation($inputs: [IngredientInput!]!) { addIngredients(inputs: $inputs) { id } }`;
const SEARCH = `query($name: String, $tags: [String!]) { ingredients(name: $name, tags: $tags) { name } }`;

const ADD_RECIPE = `mutation($title: String!) { createRecipe(title: $title, instructions: "Cook.", ingredients: []) { id } }`;
const SEARCH_RECIPES = `query($title: String) { recipes(title: $title) { title } }`;

async function checkRecipeTitles(run: Run) {
  for (const title of NAMES) await run(ADD_RECIPE, { title });
  for (const { query, finds, skips } of CASES) {
    const { recipes } = await run<{ recipes: { title: string }[] }>(SEARCH_RECIPES, { title: query });
    const found = recipes.map((r) => r.title);
    for (const title of finds) assert.ok(found.includes(title), `"${query}" should find ${title}`);
    for (const title of skips) assert.ok(!found.includes(title), `"${query}" should not find ${title}`);
    assert.equal(new Set(found).size, found.length, `"${query}" lists a recipe twice`);
  }
}

async function checkCases(run: Run) {
  await run(ADD, { inputs: NAMES.map((name) => ({ name, tags: ['seeded'] })) });
  for (const tags of [undefined, ['seeded']]) {
    for (const { query, finds, skips } of CASES) {
      const { ingredients } = await run<{ ingredients: { name: string }[] }>(SEARCH, { name: query, tags });
      const found = ingredients.map((i) => i.name);
      for (const name of finds) assert.ok(found.includes(name), `"${query}" should find ${name}`);
      for (const name of skips) assert.ok(!found.includes(name), `"${query}" should not find ${name}`);
      assert.equal(new Set(found).size, found.length, `"${query}" lists a row twice`);
    }
  }
  const { ingredients } = await run<{ ingredients: unknown[] }>(SEARCH, { name: 'berry', tags: ['other'] });
  assert.equal(ingredients.length, 0, 'the tag filter still applies');
}

describe('name search: Rust server', () => {
  beforeEach(() => resetDb());
  it('matches singular and plural pantry names', () => checkCases(gql));
  it('matches singular and plural recipe titles', () => checkRecipeTitles(gql));
});

// Bundle each TypeScript schema over the app's node:sqlite wrapper. The web
// tier's own db.ts needs a browser worker, but its `sql` API is the same.
describe('name search: TypeScript schemas', () => {
  const cache = join(ROOT, 'node_modules', '.cache');
  let out: string;
  let data: string;
  const savedDbPath = process.env.SQLITE_DB_PATH;
  before(() => {
    mkdirSync(cache, { recursive: true });
    out = mkdtempSync(join(cache, 'name-search-')); // under the repo, so bare imports resolve
    data = mkdtempSync(join(tmpdir(), 'pantry-name-search-'));
  });
  after(() => {
    rmSync(out, { recursive: true, force: true });
    rmSync(data, { recursive: true, force: true });
    if (savedDbPath === undefined) delete process.env.SQLITE_DB_PATH;
    else process.env.SQLITE_DB_PATH = savedDbPath;
  });

  for (const pkg of ['app', 'web']) {
    it(`matches singular and plural names (packages/${pkg})`, async () => {
      const appDir = join(ROOT, 'packages', 'app');
      const { build } = createRequire(join(appDir, 'package.json'))('esbuild');
      const outfile = join(out, `${pkg}.mjs`);
      await build({
        entryPoints: [join(ROOT, 'packages', pkg, 'lib/schema/index.ts')],
        outfile,
        bundle: true,
        format: 'esm',
        platform: 'node',
        logLevel: 'error',
        alias: { '@/lib/db': join(appDir, 'lib/db.ts'), '@': join(ROOT, 'packages', pkg) },
        external: ['graphql', '@pothos/*', '@anthropic-ai/*', 'sharp'],
      });
      process.env.SQLITE_DB_PATH = join(data, `${pkg}.db`);
      const { schema } = (await import(pathToFileURL(outfile).href)) as { schema: GraphQLSchema };
      const run: Run = async <T>(source: string, variableValues?: Record<string, unknown>) => {
        const r = await graphql({ schema, source, variableValues });
        assert.equal(r.errors, undefined, r.errors?.map((e) => e.message).join('\n'));
        return r.data as T;
      };
      await checkCases(run);
      await checkRecipeTitles(run);
    });
  }
});
