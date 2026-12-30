import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { findRecipeNode, recipeTags } from './recipe-jsonld';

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

describe('recipeTags', () => {
  it('splits a comma-separated string and adds the categories', () => {
    assert.deepEqual(recipeTags({ keywords: 'dessert, baked,', recipeCategory: 'Pie' }), ['dessert', 'baked', 'Pie']);
    assert.deepEqual(recipeTags({ recipeCategory: ['Pie', 'Snack'] }), ['Pie', 'Snack']);
    assert.deepEqual(recipeTags({ keywords: 'pasta', recipeCategory: 'Dinner, Lunch, Pasta' }), ['pasta', 'Dinner', 'Lunch']);
    assert.deepEqual(recipeTags({}), []);
  });

  it('drops page labels, splits list entries and removes repeats', () => {
    const keywords = [
      'contentId: 751940fe-023d', 'sponsored: false', 'TOTALTIME: 01:50:00', 'OCCASION: Christmas',
      'American, Christmas, appetizers', 'christmas', 'appetizers', 3, null,
    ];
    assert.deepEqual(recipeTags({ keywords, recipeCategory: 'Appetizers' }), ['American', 'Christmas', 'appetizers']);
  });

  it('decodes each value when asked', () => {
    assert.deepEqual(recipeTags({ keywords: ['Mac &amp; Cheese'] }, (s) => s.replace('&amp;', '&')), ['Mac & Cheese']);
  });
});
