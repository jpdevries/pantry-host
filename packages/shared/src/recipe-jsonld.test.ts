import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { findRecipeNode } from './recipe-jsonld';

const recipe = { '@type': 'Recipe', name: 'Cheese Ball' };

describe('findRecipeNode', () => {
  it('returns a block that is the recipe itself', () => {
    assert.equal(findRecipeNode(recipe), recipe);
  });

  it('accepts a list of types', () => {
    const node = { '@type': ['Recipe', 'NewsArticle'], name: 'X' };
    assert.equal(findRecipeNode(node), node);
    assert.equal(findRecipeNode({ '@graph': [node] }), node);
  });

  it('finds the recipe in an @graph list', () => {
    assert.equal(findRecipeNode({ '@graph': [{ '@type': 'WebSite' }, recipe] }), recipe);
  });

  it('finds the recipe when the whole block is a list', () => {
    assert.equal(findRecipeNode([recipe]), recipe);
    assert.equal(findRecipeNode([{ '@type': 'BreadcrumbList' }, recipe]), recipe);
    assert.equal(findRecipeNode([{ '@graph': [recipe] }]), recipe);
  });

  it('returns null when there is no recipe', () => {
    for (const data of [null, 'Recipe', 3, [], {}, { '@type': 'WebSite', name: 'Blog' }, { '@graph': [{ '@type': 'WebPage' }] }]) {
      assert.equal(findRecipeNode(data), null);
    }
  });
});
