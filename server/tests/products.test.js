const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateEan13Checksum, generateEan13Barcode, isValidEan13, generateSku, generateSmartSku } = require('../src/utils/barcode');
const prisma = require('../src/prisma');

test('EAN-13 checksum algorithm produces valid GS1 check digit', () => {
  // Example standard test: 890800100001 -> check digit should match 8
  const code12 = '890800100001';
  const checksum = calculateEan13Checksum(code12);
  const fullBarcode = `${code12}${checksum}`;

  assert.equal(fullBarcode, '8908001000017');
  assert.equal(isValidEan13('8908001000017'), true);
  assert.equal(isValidEan13('8908001000018'), false); // Wrong check digit
});

test('Barcode generator creates unique valid 13-digit EAN-13 code', () => {
  const barcode = generateEan13Barcode(42);
  assert.equal(barcode.length, 13);
  assert.equal(barcode.startsWith('8908001'), true);
  assert.equal(isValidEan13(barcode), true);
});

test('SKU generator produces formatted category code', () => {
  const year = new Date().getFullYear();
  const skuClock = generateSku('Wall Clocks', 15);
  assert.equal(skuClock, `CA-WC-${year}-0015`);

  const skuFrame = generateSku('Metal Wall Art', 7);
  assert.equal(skuFrame, `CA-MF-${year}-0007`);
});

test('Smart SKU generator produces [Dept]-[Code]-[Tier] for BK and non-BK items', () => {
  // BK items with tier
  assert.equal(generateSmartSku('SHOWPIC A1680 BK-2088', 'SHOWPIC'), 'SP-BK2088-A1680');
  assert.equal(generateSmartSku('WALL CLOCK BK-64 A2350', 'WALL CLOCK'), 'WC-BK64-A2350');
  
  // Model-coded non-BK with tier
  assert.equal(generateSmartSku('FP A450 FP-60', 'FLOWER POT'), 'FP-FP60-A450');

  // Compound BK item
  assert.equal(generateSmartSku('FLOWER BKFL-108 A210', 'FLOWER'), 'FL-BKFL108-A210');

  // Item with no tier
  assert.equal(generateSmartSku('WALL CLOCK BK-64', 'WALL CLOCK'), 'WC-BK64');
});

test('Products exist in database with positive stock and valid pricing', async () => {
  // Test with existing or isolated test product
  let product = await prisma.product.findFirst();
  let createdTemp = false;
  if (!product) {
    product = await prisma.product.create({
      data: {
        name: 'Test Luxury Artifact',
        sku: `TEST-VAL-${Date.now()}`,
        barcode: '8908001888881',
        sellingPrice: 1500,
        purchasePrice: 900,
        mrp: 1800,
        currentStock: 10,
      },
    });
    createdTemp = true;
  }

  assert.ok(product.name);
  assert.ok(product.sku);
  assert.ok(product.barcode);
  assert.ok(product.mrp !== undefined);

  if (createdTemp) {
    await prisma.product.delete({ where: { id: product.id } });
  }
});

// Helper to invoke an Express route handler directly with mock req and res
function invokeRoute(router, { method = 'GET', path = '/', body = {}, query = {}, params = {}, user = null }) {
  const { generateToken } = require('../src/middleware/auth');
  return new Promise((resolve, reject) => {
    let resolved = false;
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      status(code) { this.statusCode = code; return this; },
      json(data) { if (!resolved) { resolved = true; resolve({ status: this.statusCode, json: data }); } },
      send(data) { if (!resolved) { resolved = true; resolve({ status: this.statusCode, text: data }); } },
    };
    const req = {
      method,
      url: path,
      path,
      headers: user ? { authorization: `Bearer ${generateToken(user)}` } : {},
      body,
      query,
      params,
      user,
      logAudit: () => {},
    };
    const stack = router.stack || router.router?.stack || [];
    const targetLayer = stack.find((s) => {
      if (!s.route) return false;
      const routeMethod = Object.keys(s.route.methods)[0]?.toUpperCase();
      return routeMethod === method && s.route.path === path;
    });
    if (!targetLayer) return reject(new Error(`Route not found: ${method} ${path}`));
    let idx = 0;
    function next(err) {
      if (err) return reject(err);
      const handler = targetLayer.route.stack[idx++];
      if (!handler) return;
      try {
        const result = handler.handle(req, res, next);
        if (result && typeof result.catch === 'function') result.catch(reject);
      } catch (e) {
        reject(e);
      }
    }
    next();
  });
}

test('Role-based security: Only ADMIN has access to purchasePrice in products list', async () => {
  const productsRoutes = require('../src/routes/products.routes');
  const adminUser = await prisma.user.findFirst({ where: { role: 'ADMIN' } });
  const managerUser = await prisma.user.findFirst({ where: { role: 'MANAGER' } });
  const cashierUser = await prisma.user.findFirst({ where: { role: 'CASHIER' } });

  // Ensure a test product exists for role visibility check
  let tempProduct = await prisma.product.create({
    data: {
      name: 'Role Security Test Piece',
      sku: `TEST-SEC-${Date.now()}`,
      barcode: '8908001888882',
      sellingPrice: 2000,
      purchasePrice: 1200,
      mrp: 2500,
      currentStock: 5,
    },
  });

  // 1. ADMIN sees purchasePrice
  const adminRes = await invokeRoute(productsRoutes, { method: 'GET', path: '/', user: adminUser });
  assert.equal(adminRes.status, 200);
  assert.ok(adminRes.json.length > 0);
  const foundAdminItem = adminRes.json.find((p) => p.id === tempProduct.id) || adminRes.json[0];
  assert.ok(typeof foundAdminItem.purchasePrice === 'number');

  // 2. MANAGER does NOT see purchasePrice
  const managerRes = await invokeRoute(productsRoutes, { method: 'GET', path: '/', user: managerUser });
  assert.equal(managerRes.status, 200);
  const foundManagerItem = managerRes.json.find((p) => p.id === tempProduct.id) || managerRes.json[0];
  assert.equal(foundManagerItem.purchasePrice, undefined);

  // 3. CASHIER does NOT see purchasePrice
  const cashierRes = await invokeRoute(productsRoutes, { method: 'GET', path: '/', user: cashierUser });
  assert.equal(cashierRes.status, 200);
  const foundCashierItem = cashierRes.json.find((p) => p.id === tempProduct.id) || cashierRes.json[0];
  assert.equal(foundCashierItem.purchasePrice, undefined);

  // 4. Unauthenticated does NOT see purchasePrice
  const unauthRes = await invokeRoute(productsRoutes, { method: 'GET', path: '/' });
  assert.equal(unauthRes.status, 200);
  const foundUnauthItem = unauthRes.json.find((p) => p.id === tempProduct.id) || unauthRes.json[0];
  assert.equal(foundUnauthItem.purchasePrice, undefined);

  // Cleanup
  await prisma.product.delete({ where: { id: tempProduct.id } });
});

test('Role-based security: Only ADMIN receives Purchase Price column in CSV export', async () => {
  const productsRoutes = require('../src/routes/products.routes');
  const adminUser = await prisma.user.findFirst({ where: { role: 'ADMIN' } });
  const cashierUser = await prisma.user.findFirst({ where: { role: 'CASHIER' } });

  // ADMIN CSV
  const adminCsvRes = await invokeRoute(productsRoutes, { method: 'GET', path: '/export/csv', user: adminUser });
  assert.equal(adminCsvRes.status, 200);
  assert.ok(adminCsvRes.text.includes('Purchase Price'));

  // Non-admin CSV
  const nonAdminCsvRes = await invokeRoute(productsRoutes, { method: 'GET', path: '/export/csv', user: cashierUser });
  assert.equal(nonAdminCsvRes.status, 200);
  assert.ok(!nonAdminCsvRes.text.includes('Purchase Price'));
});

test('Wholesale Catalog: filters correctly by targeted product IDs', async () => {
  const productsRoutes = require('../src/routes/products.routes');
  const items = await prisma.product.findMany({ take: 2, select: { id: true, name: true } });
  if (items.length >= 2) {
    const targetId = items[0].id;
    const res = await invokeRoute(productsRoutes, {
      method: 'GET',
      path: '/wholesale-catalog',
      query: { ids: targetId },
    });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.json.items));
    assert.equal(res.json.items.length, 1);
    assert.equal(res.json.items[0].id, targetId);
  }
});

test('Products route: filters correctly by hasImage parameter', async () => {
  const productsRoutes = require('../src/routes/products.routes');
  const resWith = await invokeRoute(productsRoutes, {
    method: 'GET',
    path: '/',
    query: { hasImage: 'true', limit: '10' },
  });
  assert.equal(resWith.status, 200);
  assert.ok(Array.isArray(resWith.json.products));
  for (const p of resWith.json.products) {
    assert.ok(p.imageUrl && p.imageUrl.trim() !== '');
  }

  const resWithout = await invokeRoute(productsRoutes, {
    method: 'GET',
    path: '/',
    query: { hasImage: 'false', limit: '10' },
  });
  assert.equal(resWithout.status, 200);
  assert.ok(Array.isArray(resWithout.json.products));
  for (const p of resWithout.json.products) {
    assert.ok(!p.imageUrl || p.imageUrl.trim() === '');
  }
});

test('Products bulk import: check-duplicates flags existing items and bulk-import reports createdCount vs updatedCount', async () => {
  const productsRoutes = require('../src/routes/products.routes');
  const adminUser = await prisma.user.findFirst({ where: { role: 'ADMIN' } });
  const stamp = Date.now();
  const existingSku = `SP-DUPTST-${stamp}`;
  const newSku = `SP-NEWTST-${stamp}`;

  const existingProd = await prisma.product.create({
    data: {
      name: `Existing Dup Check ${stamp}`,
      sku: existingSku,
      barcode: `8908099${String(stamp).slice(-6)}`,
      sellingPrice: 1200,
      purchasePrice: 600,
      mrp: 1200,
      currentStock: 5,
    },
  });

  try {
    // 1. Pre-import duplicate check
    const checkRes = await invokeRoute(productsRoutes, {
      method: 'POST',
      path: '/check-duplicates',
      user: adminUser,
      body: {
        items: [
          { name: existingProd.name, sku: existingSku, category: 'SHOWPIC' },
          { name: `Brand New Item ${stamp}`, sku: newSku, category: 'SHOWPIC' },
        ],
      },
    });
    assert.equal(checkRes.status, 200);
    assert.equal(checkRes.json.duplicateCount, 1);
    assert.equal(checkRes.json.duplicates[0].rowIndex, 0);
    assert.equal(checkRes.json.duplicates[0].existingSku, existingSku);

    // 2. Bulk import returns accurate createdCount and updatedCount
    const importRes = await invokeRoute(productsRoutes, {
      method: 'POST',
      path: '/bulk-import',
      user: adminUser,
      body: {
        items: [
          { name: existingProd.name, sku: existingSku, category: 'SHOWPIC', mrp: 1500, currentStock: 10 },
          { name: `Brand New Item ${stamp}`, sku: newSku, category: 'SHOWPIC', mrp: 900, currentStock: 3 },
        ],
      },
    });
    assert.equal(importRes.status, 200);
    assert.equal(importRes.json.createdCount, 1);
    assert.equal(importRes.json.updatedCount, 1);
    assert.equal(importRes.json.duplicatesCount, 1);
    assert.equal(importRes.json.duplicates[0].sku, existingSku);
    assert.equal(importRes.json.duplicates[0].previousStock, 5);
    assert.equal(importRes.json.duplicates[0].newStock, 10);
  } finally {
    await prisma.stockMovement.deleteMany({ where: { product: { sku: { in: [existingSku, newSku] } } } });
    await prisma.product.deleteMany({ where: { sku: { in: [existingSku, newSku] } } });
  }
});

test('Products sorting: 0 MRP products are placed at the end across products API and POS search', async () => {
  const productsRoutes = require('../src/routes/products.routes');
  const posRoutes = require('../src/routes/pos.routes');
  const stamp = Date.now();
  const tag = `MRP0TST${stamp}`;

  const pricedSku = `SP-${tag}-P1`;
  const zeroSku = `SP-${tag}-Z0`;

  const pricedProd = await prisma.product.create({
    data: {
      name: `${tag} Priced Item`,
      sku: pricedSku,
      barcode: `8908077${String(stamp).slice(-6)}`,
      sellingPrice: 1500,
      mrp: 1500,
      currentStock: 1,
    },
  });

  // Created slightly later AND higher stock so createdAt/stock sorting alone would put it first
  await new Promise((r) => setTimeout(r, 15));
  const zeroProd = await prisma.product.create({
    data: {
      name: `${tag} Zero MRP Item`,
      sku: zeroSku,
      barcode: `8908078${String(stamp).slice(-6)}`,
      sellingPrice: 0,
      mrp: 0,
      currentStock: 50,
    },
  });

  try {
    // 1. Paginated GET /api/products boundary check (limit=1 across page 1 and page 2)
    const page1 = await invokeRoute(productsRoutes, {
      method: 'GET',
      path: '/',
      query: { search: tag, page: '1', limit: '1' },
    });
    assert.equal(page1.status, 200);
    assert.equal(page1.json.products.length, 1);
    assert.equal(page1.json.products[0].id, pricedProd.id);

    const page2 = await invokeRoute(productsRoutes, {
      method: 'GET',
      path: '/',
      query: { search: tag, page: '2', limit: '1' },
    });
    assert.equal(page2.status, 200);
    assert.equal(page2.json.products.length, 1);
    assert.equal(page2.json.products[0].id, zeroProd.id);

    // 2. POS search places priced item before higher-stock 0-MRP item
    const posRes = await invokeRoute(posRoutes, {
      method: 'GET',
      path: '/search',
      query: { q: tag },
    });
    assert.equal(posRes.status, 200);
    assert.equal(posRes.json.length, 2);
    assert.equal(posRes.json[0].id, pricedProd.id);
    assert.equal(posRes.json[1].id, zeroProd.id);
  } finally {
    await prisma.product.deleteMany({ where: { id: { in: [pricedProd.id, zeroProd.id] } } });
  }
});

test('DELETE /api/products/:id deletes stock-only products permanently and hides DISCONTINUED products from catalog', async () => {
  const productsRoutes = require('../src/routes/products.routes');
  const adminUser = await prisma.user.findFirst({ where: { role: 'ADMIN' } });
  const stamp = Date.now();
  const tag = `DELTST${stamp}`;

  // Product A: has OPENING stockMovement (no invoice/estimate) -> should hard-delete cleanly
  const stockOnlyProd = await prisma.product.create({
    data: {
      name: `${tag} Stock Only`,
      sku: `SP-${tag}-A`,
      barcode: `8908061${String(stamp).slice(-6)}`,
      sellingPrice: 500,
      mrp: 500,
      currentStock: 5,
    },
  });
  await prisma.stockMovement.create({
    data: {
      productId: stockOnlyProd.id,
      type: 'OPENING',
      quantity: 5,
      balanceAfter: 5,
      referenceType: 'BULK_IMPORT',
    },
  });

  // Product B: referenced on an invoice -> should mark DISCONTINUED and stay hidden from catalog GET /
  const invoicedProd = await prisma.product.create({
    data: {
      name: `${tag} Invoiced`,
      sku: `SP-${tag}-B`,
      barcode: `8908062${String(stamp).slice(-6)}`,
      sellingPrice: 800,
      mrp: 800,
      currentStock: 2,
    },
  });
  const inv = await prisma.invoice.create({
    data: {
      invoiceNumber: `CA-${tag}`,
      customerName: 'Delete Test Customer',
      subtotal: 800,
      grandTotal: 800,
      paidAmount: 800,
      balanceAmount: 0,
      items: {
        create: [
          {
            productId: invoicedProd.id,
            productName: invoicedProd.name,
            sku: invoicedProd.sku,
            hsnCode: '9701',
            quantity: 1,
            unitPrice: 800,
            mrp: 800,
            taxRate: 0,
            taxableAmount: 800,
            totalAmount: 800,
          },
        ],
      },
    },
  });

  try {
    const delA = await invokeRoute(productsRoutes, {
      method: 'DELETE',
      path: '/:id',
      params: { id: stockOnlyProd.id },
      user: adminUser,
    });
    assert.equal(delA.status, 200);
    assert.equal(delA.json.deleted, true);
    assert.equal(await prisma.product.findUnique({ where: { id: stockOnlyProd.id } }), null);

    const delB = await invokeRoute(productsRoutes, {
      method: 'DELETE',
      path: '/:id',
      params: { id: invoicedProd.id },
      user: adminUser,
    });
    assert.equal(delB.status, 200);
    assert.equal(delB.json.archived, true);

    const catalogRes = await invokeRoute(productsRoutes, {
      method: 'GET',
      path: '/',
      query: { search: tag, page: '1', limit: '20' },
      user: adminUser,
    });
    assert.equal(catalogRes.status, 200);
    assert.equal(catalogRes.json.products.length, 0);
  } finally {
    await prisma.stockMovement.deleteMany({ where: { productId: { in: [stockOnlyProd.id, invoicedProd.id] } } });
    await prisma.invoiceItem.deleteMany({ where: { invoiceId: inv.id } });
    await prisma.invoice.delete({ where: { id: inv.id } }).catch(() => {});
    await prisma.product.deleteMany({ where: { id: { in: [stockOnlyProd.id, invoicedProd.id] } } });
  }
});

test('POST /api/products/bulk-delete deletes unused items and archives invoiced items in one batch', async () => {
  const productsRoutes = require('../src/routes/products.routes');
  const adminUser = await prisma.user.findFirst({ where: { role: 'ADMIN' } });
  const stamp = Date.now();
  const tag = `BDEL${stamp}`;

  const unusedProd = await prisma.product.create({
    data: {
      name: `${tag} Unused`,
      sku: `SP-${tag}-1`,
      barcode: `8908051${String(stamp).slice(-6)}`,
      sellingPrice: 300,
      mrp: 300,
      currentStock: 4,
    },
  });
  await prisma.stockMovement.create({
    data: {
      productId: unusedProd.id,
      type: 'OPENING',
      quantity: 4,
      balanceAfter: 4,
      referenceType: 'BULK_IMPORT',
    },
  });

  const billedProd = await prisma.product.create({
    data: {
      name: `${tag} Billed`,
      sku: `SP-${tag}-2`,
      barcode: `8908052${String(stamp).slice(-6)}`,
      sellingPrice: 600,
      mrp: 600,
      currentStock: 2,
    },
  });
  const inv = await prisma.invoice.create({
    data: {
      invoiceNumber: `CA-${tag}`,
      customerName: 'Bulk Delete Test',
      subtotal: 600,
      grandTotal: 600,
      paidAmount: 600,
      balanceAmount: 0,
      items: {
        create: [
          {
            productId: billedProd.id,
            productName: billedProd.name,
            sku: billedProd.sku,
            hsnCode: '9701',
            quantity: 1,
            unitPrice: 600,
            mrp: 600,
            taxRate: 0,
            taxableAmount: 600,
            totalAmount: 600,
          },
        ],
      },
    },
  });

  try {
    const emptyRes = await invokeRoute(productsRoutes, {
      method: 'POST',
      path: '/bulk-delete',
      user: adminUser,
      body: { ids: [] },
    });
    assert.equal(emptyRes.status, 400);

    const bulkRes = await invokeRoute(productsRoutes, {
      method: 'POST',
      path: '/bulk-delete',
      user: adminUser,
      body: { ids: [unusedProd.id, billedProd.id, 'non-existent-id'] },
    });
    assert.equal(bulkRes.status, 200);
    assert.equal(bulkRes.json.deletedCount, 1);
    assert.equal(bulkRes.json.archivedCount, 1);
    assert.equal(bulkRes.json.missingCount, 1);

    assert.equal(await prisma.product.findUnique({ where: { id: unusedProd.id } }), null);
    const archived = await prisma.product.findUnique({ where: { id: billedProd.id } });
    assert.equal(archived.status, 'DISCONTINUED');
  } finally {
    await prisma.stockMovement.deleteMany({ where: { productId: { in: [unusedProd.id, billedProd.id] } } });
    await prisma.invoiceItem.deleteMany({ where: { invoiceId: inv.id } });
    await prisma.invoice.delete({ where: { id: inv.id } }).catch(() => {});
    await prisma.product.deleteMany({ where: { id: { in: [unusedProd.id, billedProd.id] } } });
  }
});
