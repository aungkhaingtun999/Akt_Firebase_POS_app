import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_LABEL_HEIGHT_MM,
  MAX_LABEL_WIDTH_MM,
  MIN_LABEL_HEIGHT_MM,
  MIN_LABEL_WIDTH_MM,
  clampLabelSizeMm,
  labelMmToCanvasPx,
  resolveProductBarcode,
} from '../src/lib/barcode';

test('clampLabelSizeMm clamps custom label sizes within safe thermal bounds', () => {
  assert.deepEqual(clampLabelSizeMm(60, 40), { widthMm: 60, heightMm: 40 });
  assert.deepEqual(clampLabelSizeMm(5, 3), {
    widthMm: MIN_LABEL_WIDTH_MM,
    heightMm: MIN_LABEL_HEIGHT_MM,
  });
  assert.deepEqual(clampLabelSizeMm(500, 400), {
    widthMm: MAX_LABEL_WIDTH_MM,
    heightMm: MAX_LABEL_HEIGHT_MM,
  });
  assert.deepEqual(clampLabelSizeMm(Number.NaN, Number.NaN), {
    widthMm: 50,
    heightMm: 30,
  });
});

test('labelMmToCanvasPx matches presets and preserves landscape and portrait aspect ratios', () => {
  assert.deepEqual(labelMmToCanvasPx(50, 30), {
    widthPx: 600,
    heightPx: 360,
    widthMm: 50,
    heightMm: 30,
  });
  assert.deepEqual(labelMmToCanvasPx(40, 25), {
    widthPx: 480,
    heightPx: 300,
    widthMm: 40,
    heightMm: 25,
  });
  const large = labelMmToCanvasPx(200, 100);
  assert.equal(large.widthPx, 1800);
  assert.equal(large.heightPx, 900);
  assert.equal(large.widthPx / large.heightPx, 2);

  const portrait = labelMmToCanvasPx(20, 200);
  assert.equal(portrait.widthPx, 180);
  assert.equal(portrait.heightPx, 1800);
  assert.equal(portrait.widthPx / portrait.heightPx, 0.1);
});

test('resolveProductBarcode uses barcode first, then SKU, then ID fallback', () => {
  assert.equal(
    resolveProductBarcode({ id: 'p1', sku: 'NX-1', barcode: '885000100102' }),
    '885000100102',
  );
  assert.equal(resolveProductBarcode({ id: 'p1', sku: 'nx-cof-02' }), 'NX-COF-02');
  assert.equal(resolveProductBarcode({ id: 'abc123', sku: '' }), 'NX-ABC123');
});
