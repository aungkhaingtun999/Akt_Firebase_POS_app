import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildImageNamingGuideRows,
  classifyBulkImageItem,
  computeCatalogPhotoCoverage,
  computeProductConflictMap,
  isSupportedImageFile,
  matchImageFileToProduct,
  suggestImageFilename,
} from '../src/lib/bulkImages';
import type { Category, Product } from '../src/types/erp';

const CATEGORIES: Category[] = [
  { id: 'cat_tea', ownerId: 's1', name: 'Tea & Coffee' },
  { id: 'cat_rice', ownerId: 's1', name: 'Rice & Oil' },
];

const PRODUCTS: Product[] = [
  {
    id: 'p_coffee',
    ownerId: 's1',
    sku: 'NX-COF-02',
    barcode: '885000100102',
    name: 'Eclipse Coffee Beans 250g',
    nameMm: 'ကော်ဖီစေ့အထူး ၂၅၀ ဂရမ်',
    categoryId: 'cat_tea',
    unit: 'bag',
    retailPrice: 18500,
    wholesalePrice: 16500,
    lastCost: 11200,
    stock: 27,
    minStock: 5,
    isActive: true,
  },
  {
    id: 'p_sku10',
    ownerId: 's1',
    sku: 'NX-10',
    barcode: '885000100010',
    name: 'Shan Green Tea Mini',
    categoryId: 'cat_tea',
    unit: 'pack',
    retailPrice: 2500,
    wholesalePrice: 2000,
    lastCost: 1500,
    stock: 15,
    minStock: 5,
    isActive: true,
  },
  {
    id: 'p_sku100',
    ownerId: 's1',
    sku: 'NX-100',
    barcode: '885000100100',
    name: 'Shan Green Tea Family Pack',
    categoryId: 'cat_tea',
    unit: 'pack',
    retailPrice: 8500,
    wholesalePrice: 7500,
    lastCost: 5000,
    stock: 10,
    minStock: 3,
    isActive: true,
  },
  {
    id: 'p_rice',
    ownerId: 's1',
    sku: 'NX-RICE-03',
    barcode: '885000100103',
    name: 'Premium Jasmine Rice 5kg',
    nameMm: 'ပေါ်ဆန်းမွှေးဆန် ၅ ကီလို',
    categoryId: 'cat_rice',
    unit: 'sack',
    retailPrice: 24000,
    wholesalePrice: 22000,
    lastCost: 18000,
    stock: 31,
    minStock: 5,
    isActive: true,
    imageUrl: 'https://example.com/rice.jpg',
  },
];

describe('bulk product image matching & organization', () => {
  it('validates supported raster image files and skips SVG/non-images', () => {
    assert.equal(isSupportedImageFile({ name: 'NX-COF-02.jpg', type: 'image/jpeg' }), true);
    assert.equal(isSupportedImageFile({ name: 'NX-COF-02.webp', type: '' }), true);
    assert.equal(isSupportedImageFile({ name: 'vector.svg', type: 'image/svg+xml' }), false);
    assert.equal(isSupportedImageFile({ name: 'pricelist.csv', type: 'text/csv' }), false);
  });

  it('matches by exact SKU, barcode, variant suffix, and longest prefix without collisions', () => {
    // Exact SKU with case & separator variance
    assert.deepEqual(
      matchImageFileToProduct('nx_cof_02.png', PRODUCTS),
      { productId: 'p_coffee', method: 'sku_exact', confidence: 1 },
    );
    // Variant / duplicate suffix stripped cleanly
    assert.deepEqual(
      matchImageFileToProduct('NX-COF-02_front (2).jpg', PRODUCTS),
      { productId: 'p_coffee', method: 'sku_exact', confidence: 1 },
    );
    // Structured `SKU - Name` format
    assert.deepEqual(
      matchImageFileToProduct('NX-COF-02 - Eclipse Coffee.jpg', PRODUCTS),
      { productId: 'p_coffee', method: 'sku_exact', confidence: 1 },
    );
    // Exact barcode
    assert.deepEqual(
      matchImageFileToProduct('885000100103.webp', PRODUCTS),
      { productId: 'p_rice', method: 'barcode_exact', confidence: 0.99 },
    );
    // Longest prefix wins: NX-100 must NOT match NX-10
    assert.equal(matchImageFileToProduct('NX-100_box.jpg', PRODUCTS).productId, 'p_sku100');
    assert.equal(matchImageFileToProduct('NX-10_box.jpg', PRODUCTS).productId, 'p_sku10');
    // Exact English & Myanmar product name
    assert.equal(
      matchImageFileToProduct('Premium Jasmine Rice 5kg.png', PRODUCTS).productId,
      'p_rice',
    );
    assert.equal(
      matchImageFileToProduct('ကော်ဖီစေ့အထူး ၂၅၀ ဂရမ်.jpg', PRODUCTS).productId,
      'p_coffee',
    );
    // Fuzzy token overlap name match
    const fuzzy = matchImageFileToProduct('eclipse coffee beans 250g studio.jpg', PRODUCTS);
    assert.equal(fuzzy.productId, 'p_coffee');
    assert.equal(fuzzy.method, 'name_fuzzy');
    // Unrelated filename stays unmatched
    assert.deepEqual(
      matchImageFileToProduct('IMG_9876.JPG', PRODUCTS),
      { productId: null, method: 'none', confidence: 0 },
    );
  });

  it('detects duplicate conflicts and honors overwrite policy and manual skips', () => {
    const productsById = new Map(PRODUCTS.map((p) => [p.id, p]));
    const items = [
      { id: 'a', productId: 'p_coffee', skip: false },
      { id: 'b', productId: 'p_coffee', skip: false },
      { id: 'c', productId: 'p_rice', skip: false },
      { id: 'd', productId: null, skip: false },
      { id: 'e', productId: 'p_sku10', skip: true },
    ];
    const conflicts = computeProductConflictMap(items);
    assert.deepEqual(conflicts.get('p_coffee'), ['a', 'b']);
    assert.equal(classifyBulkImageItem(items[0], conflicts, {}, productsById, false), 'conflict');
    assert.equal(classifyBulkImageItem(items[2], conflicts, {}, productsById, false), 'skip_existing');
    assert.equal(classifyBulkImageItem(items[2], conflicts, {}, productsById, true), 'replace');
    assert.equal(classifyBulkImageItem(items[3], conflicts, {}, productsById, false), 'unmatched');
    assert.equal(classifyBulkImageItem(items[4], conflicts, {}, productsById, false), 'skipped');

    // Once user chooses winner 'a' (skipping 'b'), 'a' becomes ready
    const resolved = items.map((it) => (it.id === 'b' ? { ...it, skip: true } : it));
    const resolvedConflicts = computeProductConflictMap(resolved);
    assert.equal(
      classifyBulkImageItem(resolved[0], resolvedConflicts, {}, productsById, false),
      'ready',
    );
  });

  it('computes catalog photo coverage and builds naming guide CSV rows', () => {
    const localImages = { p_coffee: 'data:image/webp;base64,xxx' };
    const cov = computeCatalogPhotoCoverage(PRODUCTS, localImages);
    assert.deepEqual(cov, { total: 4, withPhoto: 2, missing: 2, coveragePct: 50 });

    const guide = buildImageNamingGuideRows(PRODUCTS, CATEGORIES, localImages);
    assert.equal(guide.headers.includes('Suggested Filename'), true);
    assert.equal(guide.rows.length, 4);
    assert.equal(suggestImageFilename(PRODUCTS[0]), 'NX-COF-02.jpg');

    const coffeeRow = guide.rows.find((r) => r[0] === 'NX-COF-02');
    const sku10Row = guide.rows.find((r) => r[0] === 'NX-10');
    assert.equal(coffeeRow?.[6], 'YES');
    assert.equal(sku10Row?.[6], 'NO');
  });
});
