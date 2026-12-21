const fs = require('fs');
const path = require('path');
const express = require('express');
const prisma = require('../prisma');
const { authenticateToken, requireRole, optionalAuth } = require('../middleware/auth');
const { generateSku, generateSmartSku, isSmartSku, generateEan13Barcode, isValidEan13 } = require('../utils/barcode');
const { generateCatalogPdf } = require('../utils/catalogPdf');
const { pushZeroMrpLast, findProductsZeroMrpLast } = require('../utils/productSort');

const router = express.Router();

// Helper function to sanitize product objects so only ADMIN can view purchase cost
function filterProductForUser(product, user) {
  if (!product) return product;
  if (user && user.role === 'ADMIN') {
    return product;
  }
  const clean = { ...product };
  delete clean.purchasePrice;
  if (clean.stockMovements && Array.isArray(clean.stockMovements)) {
    clean.stockMovements = clean.stockMovements.map((sm) => {
      const smClean = { ...sm };
      delete smClean.unitCost;
      return smClean;
    });
  }
  return clean;
}

// GET /api/products/categories - List categories
router.get('/categories', async (req, res) => {
  try {
    const categories = await prisma.category.findMany({
      where: { products: { some: { status: { not: 'DISCONTINUED' } } } },
      include: {
        _count: { select: { products: { where: { status: { not: 'DISCONTINUED' } } } } },
      },
      orderBy: { name: 'asc' },
    });
    res.json(categories);
  } catch (err) {
    console.error('Fetch categories error:', err);
    res.status(500).json({ error: 'Failed to retrieve categories.' });
  }
});

// POST /api/products/categories - Create category (ADMIN/MANAGER)
router.post('/categories', authenticateToken, requireRole(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { name, description } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'Category name is required.' });
    }

    const category = await prisma.category.create({
      data: {
        name: name.trim(),
        description: description ? description.trim() : null,
      },
    });

    req.logAudit('CREATE_CATEGORY', 'CATEGORY', category.id, { name: category.name });
    res.status(201).json(category);
  } catch (err) {
    if (err.code === 'P2002') {
      return res.status(400).json({ error: 'Category already exists.' });
    }
    console.error('Create category error:', err);
    res.status(500).json({ error: 'Failed to create category.' });
  }
});

// GET /api/products/generate-sku - Next SKU helper
router.get('/generate-sku', async (req, res) => {
  try {
    const { categoryName, name } = req.query;
    const count = await prisma.product.count();
    const sku = name && name.trim()
      ? generateSmartSku(name, categoryName || 'General', count + 1)
      : generateSku(categoryName || 'General', count + 1);
    res.json({ sku });
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate SKU.' });
  }
});

// POST /api/products/upgrade-skus - Upgrade all legacy SKUs (CA-GN-... or unformatted codes) to Smart [Dept]-[Code]-[Tier]
router.post('/upgrade-skus', authenticateToken, requireRole(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const products = await prisma.product.findMany({
      include: { category: true }
    });

    let updatedCount = 0;
    const usedSkus = new Set();

    for (const p of products) {
      if (isSmartSku(p.sku)) {
        usedSkus.add(p.sku);
      }
    }

    for (let i = 0; i < products.length; i++) {
      const p = products[i];
      if (!isSmartSku(p.sku)) {
        let newSku = generateSmartSku(p.name, p.category?.name || 'General', i + 1);
        let counter = 1;
        let finalSku = newSku;
        while (usedSkus.has(finalSku)) {
          finalSku = `${newSku}-${counter}`;
          counter++;
        }
        usedSkus.add(finalSku);

        await prisma.product.update({
          where: { id: p.id },
          data: { sku: finalSku }
        });
        updatedCount++;
      }
    }

    res.json({ success: true, updatedCount, totalProducts: products.length });
  } catch (err) {
    console.error('Error upgrading SKUs:', err);
    res.status(500).json({ error: 'Failed to upgrade product SKUs.' });
  }
});

// GET /api/products/generate-barcode - Next EAN-13 barcode helper
router.get('/generate-barcode', async (req, res) => {
  try {
    const count = await prisma.product.count();
    let counter = count + 1;
    let barcode = generateEan13Barcode(counter);

    // Ensure barcode is unique
    let exists = await prisma.product.findFirst({ where: { barcode } });
    while (exists) {
      counter++;
      barcode = generateEan13Barcode(counter);
      exists = await prisma.product.findFirst({ where: { barcode } });
    }

    res.json({ barcode });
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate barcode.' });
  }
});

// POST /api/products/upload-image - Upload local product image file
router.post('/upload-image', authenticateToken, async (req, res) => {
  try {
    const { imageBase64 } = req.body;
    if (!imageBase64 || !imageBase64.startsWith('data:image/')) {
      return res.status(400).json({ error: 'Valid image base64 data URL is required.' });
    }

    const matches = imageBase64.match(/^data:image\/([a-zA-Z0-9]+);base64,(.+)$/);
    if (!matches) {
      return res.status(400).json({ error: 'Invalid image format.' });
    }

    const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
    const dataBuffer = Buffer.from(matches[2], 'base64');

    const uploadsDir = path.resolve(__dirname, '../../uploads/products');
    if (!fs.existsSync(uploadsDir)) {
      fs.mkdirSync(uploadsDir, { recursive: true });
    }

    const safeName = `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`;
    const filePath = path.join(uploadsDir, safeName);
    fs.writeFileSync(filePath, dataBuffer);

    res.json({
      imageUrl: `/uploads/products/${safeName}`,
      success: true,
    });
  } catch (err) {
    console.error('Upload product image error:', err);
    res.status(500).json({ error: 'Failed to save product image.' });
  }
});

// GET /api/products - List products with optional search, category, low stock, photo presence, and pagination
router.get('/', optionalAuth, async (req, res) => {
  try {
    const { search, categoryId, status, lowStock, hasImage, page, limit } = req.query;
    const where = {};
    const andClauses = [];

    if (search && search.trim()) {
      const q = search.trim();
      andClauses.push({
        OR: [
          { name: { contains: q } },
          { sku: { contains: q } },
          { barcode: { contains: q } },
          { hsnCode: { contains: q } },
          { brand: { contains: q } },
        ],
      });
    }

    if (hasImage === 'true') {
      andClauses.push({ imageUrl: { not: null, gt: '' } });
    } else if (hasImage === 'false') {
      andClauses.push({
        OR: [
          { imageUrl: null },
          { imageUrl: '' },
        ],
      });
    }

    if (andClauses.length > 0) {
      where.AND = andClauses;
    }

    if (categoryId && categoryId !== 'all') {
      where.categoryId = categoryId;
    }

    if (status && status !== 'all') {
      where.status = status;
    } else if (!status) {
      // Hide soft-deleted (DISCONTINUED) products from active catalog views by default
      where.status = { not: 'DISCONTINUED' };
    }

    if (lowStock === 'true') {
      const lowRows = await prisma.$queryRaw`SELECT id FROM "Product" WHERE "currentStock" <= "minStock"`;
      const lowIds = lowRows.map((r) => r.id);
      where.id = { in: lowIds };
    }

    const isPaginated = page !== undefined || limit !== undefined;

    if (isPaginated) {
      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const pageSize = Math.max(1, Math.min(200, parseInt(limit, 10) || 50));
      const skip = (pageNum - 1) * pageSize;

      const [total, products] = await Promise.all([
        prisma.product.count({ where }),
        findProductsZeroMrpLast(prisma, {
          where,
          include: {
            category: { select: { id: true, name: true } },
            supplier: { select: { id: true, name: true } },
          },
          orderBy: { createdAt: 'desc' },
          skip,
          take: pageSize,
        }),
      ]);

      const filtered = products.map((p) => filterProductForUser(p, req.user));

      return res.json({
        products: filtered,
        pagination: {
          total,
          page: pageNum,
          limit: pageSize,
          totalPages: Math.max(1, Math.ceil(total / pageSize)),
        },
      });
    }

    const products = await findProductsZeroMrpLast(prisma, {
      where,
      include: {
        category: { select: { id: true, name: true } },
        supplier: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json(products.map((p) => filterProductForUser(p, req.user)));
  } catch (err) {
    console.error('Fetch products error:', err);
    res.status(500).json({ error: 'Failed to retrieve products.' });
  }
});

// GET /api/products/wholesale-catalog - Daily available in-stock items with wholesale pricing
router.get('/wholesale-catalog', async (req, res) => {
  try {
    const { categoryId, minStock = 1, ids } = req.query;
    const minStockParsed = (minStock !== undefined && minStock !== '') ? parseFloat(minStock) : 0.0001;
    const where = {
      status: 'ACTIVE',
    };

    if (ids) {
      const idList = String(ids)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (idList.length > 0) {
        where.id = { in: idList };
      }
    } else {
      where.currentStock = { gte: isNaN(minStockParsed) ? 0.0001 : minStockParsed };
      if (categoryId && categoryId !== 'all') {
        where.categoryId = categoryId;
      }
    }

    const rawItems = await prisma.product.findMany({
      where,
      select: {
        id: true,
        name: true,
        sku: true,
        barcode: true,
        brand: true,
        description: true,
        imageUrl: true,
        sellingPrice: true,
        mrp: true,
        gstRate: true,
        hsnCode: true,
        currentStock: true,
        unit: true,
        category: { select: { id: true, name: true } },
      },
      orderBy: [
        { category: { name: 'asc' } },
        { name: 'asc' },
      ],
    });
    const items = pushZeroMrpLast(rawItems);

    const business = await prisma.businessProfile.findFirst();

    res.json({
      generatedAt: new Date().toISOString(),
      dateFormatted: new Date().toLocaleDateString('en-IN', {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      }),
      business: business || {
        businessName: 'Curated Art',
        legalName: 'Curated Art Luxury Decor Pvt Ltd',
        gstin: '24AAAAA0000A1Z5',
        phone: '+91 98765 43210',
        email: 'contact@curatedart.in',
        address: 'Showroom #104, Design District, SG Highway, Ahmedabad, Gujarat - 380054',
      },
      totalItems: items.length,
      totalStockPieces: items.reduce((sum, it) => sum + it.currentStock, 0),
      totalWholesaleValue: items.reduce((sum, it) => sum + (it.sellingPrice * it.currentStock), 0),
      items: items.map((p) => {
        const marginPercent =
          p.mrp > 0 && p.mrp > p.sellingPrice
            ? Math.round(((p.mrp - p.sellingPrice) / p.mrp) * 100)
            : 0;
        return {
          id: p.id,
          name: p.name,
          sku: p.sku,
          barcode: p.barcode,
          categoryName: p.category?.name || 'General',
          brand: p.brand || 'Curated Art',
          description: p.description,
          imageUrl: p.imageUrl,
          wholesalePrice: p.mrp || p.sellingPrice,
          mrp: p.mrp || p.sellingPrice,
          retailMarginPercent: marginPercent,
          gstRate: p.gstRate,
          hsnCode: p.hsnCode,
          currentStock: p.currentStock,
          unit: p.unit || 'PCS',
        };
      }),
    });
  } catch (err) {
    console.error('Fetch wholesale catalog error:', err);
    res.status(500).json({ error: 'Failed to generate wholesale catalog.' });
  }
});

// POST & GET /api/products/catalog-pdf - Generate downloadable binary PDF catalog
const handleCatalogPdf = async (req, res) => {
  try {
    const isPost = req.method === 'POST';
    const params = isPost ? (req.body || {}) : req.query;

    let productIds = [];
    if (Array.isArray(params.productIds)) {
      productIds = params.productIds;
    } else if (params.ids && typeof params.ids === 'string') {
      productIds = params.ids.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (params.productIds && typeof params.productIds === 'string') {
      productIds = params.productIds.split(',').map((s) => s.trim()).filter(Boolean);
    }

    const priceType = params.priceType || 'mrp';
    const gridCols = Number(params.gridCols) || 1;
    const minimalist = params.minimalist === true || params.minimalist === 'true';
    const showSku = params.showSku !== false && params.showSku !== 'false';
    const showBusinessHeader = params.showBusinessHeader !== false && params.showBusinessHeader !== 'false';

    const where = {};
    if (productIds.length > 0) {
      where.id = { in: productIds };
    } else {
      where.status = 'ACTIVE';
    }

    const products = await prisma.product.findMany({
      where,
      include: { category: true },
      orderBy: { name: 'asc' },
    });

    // If specific productIds were requested, preserve that exact selection order; otherwise push 0 MRP last
    let sortedProducts = products;
    if (productIds.length > 0) {
      const idMap = new Map(products.map((p) => [p.id, p]));
      sortedProducts = productIds.map((id) => idMap.get(id)).filter(Boolean);
    } else {
      sortedProducts = pushZeroMrpLast(products);
    }

    const bizProfile = await prisma.businessProfile.findFirst();

    const pdfBuffer = await generateCatalogPdf(
      sortedProducts,
      {
        gridCols,
        priceType,
        minimalist,
        showSku,
        showBusinessHeader,
      },
      bizProfile || {}
    );

    const filename = gridCols === 1
      ? `Curated_Art_Catalog_Lookbook_${new Date().toISOString().slice(0, 10)}.pdf`
      : `Curated_Art_Catalog_${gridCols}Col_${new Date().toISOString().slice(0, 10)}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', pdfBuffer.length);
    res.end(pdfBuffer);
  } catch (err) {
    console.error('Catalog PDF generation error:', err);
    res.status(500).json({ error: 'Failed to generate PDF catalog.' });
  }
};

router.post('/catalog-pdf', optionalAuth, handleCatalogPdf);
router.get('/catalog-pdf', optionalAuth, handleCatalogPdf);

// GET /api/products/:id - Single product with stock movement history
router.get('/:id', optionalAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const product = await prisma.product.findUnique({
      where: { id },
      include: {
        category: true,
        supplier: true,
        stockMovements: {
          orderBy: { createdAt: 'desc' },
          take: 20,
        },
      },
    });

    if (!product) {
      return res.status(404).json({ error: 'Product not found.' });
    }

    res.json(filterProductForUser(product, req.user));
  } catch (err) {
    console.error('Fetch product error:', err);
    res.status(500).json({ error: 'Failed to retrieve product.' });
  }
});

// POST /api/products - Create new product
router.post('/', authenticateToken, requireRole(['ADMIN', 'MANAGER', 'INVENTORY']), async (req, res) => {
  try {
    const {
      name,
      sku,
      barcode,
      categoryId,
      subcategory,
      brand,
      description,
      imageUrl,
      purchasePrice,
      sellingPrice,
      mrp,
      gstRate,
      hsnCode,
      currentStock,
      minStock,
      unit,
      supplierId,
      status,
    } = req.body;

    if (!name || !sku || !barcode) {
      return res.status(400).json({ error: 'Product name, SKU, and barcode are required.' });
    }

    // Check SKU and Barcode uniqueness
    const existingSku = await prisma.product.findUnique({ where: { sku: sku.trim() } });
    if (existingSku) {
      return res.status(400).json({ error: `SKU '${sku}' is already in use.` });
    }

    const existingBarcode = await prisma.product.findUnique({ where: { barcode: barcode.trim() } });
    if (existingBarcode) {
      return res.status(400).json({ error: `Barcode '${barcode}' is already in use.` });
    }

    const parsedStock = currentStock !== undefined && currentStock !== '' ? parseFloat(currentStock) : 0.0;
    const stockQty = isNaN(parsedStock) ? 0.0 : Math.max(0, parsedStock);
    const isAdmin = req.user && req.user.role === 'ADMIN';
    const cost = (isAdmin && purchasePrice) ? parseFloat(purchasePrice) : 0.0;
    const price = sellingPrice ? parseFloat(sellingPrice) : 0.0;
    const maxRetail = mrp ? parseFloat(mrp) : price;
    const gst = gstRate !== undefined ? parseFloat(gstRate) : 0.0;

    // Transaction to create product + initial opening stock movement
    const product = await prisma.$transaction(async (tx) => {
      const newProduct = await tx.product.create({
        data: {
          name: name.trim(),
          sku: sku.trim(),
          barcode: barcode.trim(),
          categoryId: categoryId || null,
          subcategory: subcategory ? subcategory.trim() : null,
          brand: brand ? brand.trim() : 'Curated Art',
          description: description ? description.trim() : null,
          imageUrl: imageUrl || null,
          purchasePrice: cost,
          sellingPrice: price,
          mrp: maxRetail,
          gstRate: gst,
          hsnCode: hsnCode ? hsnCode.trim() : '9701',
          currentStock: stockQty,
          minStock: minStock !== undefined && minStock !== '' ? parseFloat(minStock) : 5.0,
          unit: unit ? unit.trim().toUpperCase() : 'PCS',
          supplierId: supplierId || null,
          status: status || 'ACTIVE',
        },
      });

      // Record opening stock if stockQty > 0
      if (stockQty > 0) {
        await tx.stockMovement.create({
          data: {
            productId: newProduct.id,
            type: 'OPENING',
            quantity: stockQty,
            unitCost: cost,
            balanceAfter: stockQty,
            referenceType: 'MANUAL',
            notes: 'Initial opening stock upon product creation',
            createdBy: req.user.name,
          },
        });
      }

      return newProduct;
    });

    req.logAudit('CREATE_PRODUCT', 'PRODUCT', product.id, { name: product.name, sku: product.sku });
    res.status(201).json(filterProductForUser(product, req.user));
  } catch (err) {
    console.error('Create product error:', err);
    res.status(500).json({ error: 'Failed to create product.' });
  }
});

// PUT /api/products/:id - Update product
router.put('/:id', authenticateToken, requireRole(['ADMIN', 'MANAGER', 'INVENTORY']), async (req, res) => {
  try {
    const { id } = req.params;
    const {
      name,
      sku,
      barcode,
      categoryId,
      subcategory,
      brand,
      description,
      imageUrl,
      purchasePrice,
      sellingPrice,
      mrp,
      gstRate,
      hsnCode,
      minStock,
      unit,
      supplierId,
      status,
    } = req.body;

    const existing = await prisma.product.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ error: 'Product not found.' });
    }

    if (sku && sku !== existing.sku) {
      const duplicateSku = await prisma.product.findUnique({ where: { sku: sku.trim() } });
      if (duplicateSku) {
        return res.status(400).json({ error: `SKU '${sku}' is already in use by another product.` });
      }
    }

    if (barcode && barcode !== existing.barcode) {
      const duplicateBarcode = await prisma.product.findUnique({ where: { barcode: barcode.trim() } });
      if (duplicateBarcode) {
        return res.status(400).json({ error: `Barcode '${barcode}' is already in use by another product.` });
      }
    }

    const isAdmin = req.user && req.user.role === 'ADMIN';

    const updated = await prisma.$transaction(async (tx) => {
      const p = await tx.product.update({
        where: { id },
        data: {
          name: name ? name.trim() : undefined,
          sku: sku ? sku.trim() : undefined,
          barcode: barcode ? barcode.trim() : undefined,
          categoryId: categoryId !== undefined ? categoryId : undefined,
          subcategory: subcategory !== undefined ? subcategory : undefined,
          brand: brand !== undefined ? brand : undefined,
          description: description !== undefined ? description : undefined,
          imageUrl: imageUrl !== undefined ? imageUrl : undefined,
          purchasePrice: (isAdmin && purchasePrice !== undefined) ? parseFloat(purchasePrice) : undefined,
          sellingPrice: sellingPrice !== undefined ? parseFloat(sellingPrice) : undefined,
          mrp: mrp !== undefined ? parseFloat(mrp) : undefined,
          gstRate: gstRate !== undefined ? parseFloat(gstRate) : undefined,
          hsnCode: hsnCode !== undefined ? hsnCode.trim() : undefined,
          currentStock: (req.body.currentStock !== undefined && req.body.currentStock !== '') ? Math.max(0, parseFloat(req.body.currentStock) || 0) : undefined,
          minStock: (minStock !== undefined && minStock !== '') ? parseFloat(minStock) : undefined,
          unit: unit !== undefined ? unit.trim().toUpperCase() : undefined,
          supplierId: supplierId !== undefined ? supplierId : undefined,
          status: status !== undefined ? status : undefined,
        },
      });

      return p;
    });

    req.logAudit('UPDATE_PRODUCT', 'PRODUCT', updated.id, { name: updated.name, sku: updated.sku });
    res.json(filterProductForUser(updated, req.user));
  } catch (err) {
    console.error('Update product error:', err);
    res.status(500).json({ error: 'Failed to update product.' });
  }
});

const SQLITE_IN_CHUNK = 250;

/**
 * Hard-deletes products with no transaction documents (clearing standalone stock movements),
 * and archives (DISCONTINUED) products referenced by invoices, estimates, returns, or purchases.
 */
async function removeProductsByIds(rawIds, req) {
  const uniqueIds = [...new Set(rawIds.map((id) => String(id || '').trim()).filter(Boolean))];
  if (uniqueIds.length === 0) {
    return { existing: [], deletedCount: 0, archivedCount: 0, missingCount: 0 };
  }

  const existing = [];
  const referencedIds = new Set();

  for (let i = 0; i < uniqueIds.length; i += SQLITE_IN_CHUNK) {
    const chunk = uniqueIds.slice(i, i + SQLITE_IN_CHUNK);
    const found = await prisma.product.findMany({
      where: { id: { in: chunk } },
      select: { id: true, name: true, sku: true },
    });
    if (found.length === 0) continue;
    existing.push(...found);

    const foundIds = found.map((p) => p.id);
    const [invRefs, estRefs, retRefs, poRefs, pbRefs] = await Promise.all([
      prisma.invoiceItem.findMany({ where: { productId: { in: foundIds } }, select: { productId: true }, distinct: ['productId'] }),
      prisma.estimateItem.findMany({ where: { productId: { in: foundIds } }, select: { productId: true }, distinct: ['productId'] }),
      prisma.salesReturnItem.findMany({ where: { productId: { in: foundIds } }, select: { productId: true }, distinct: ['productId'] }),
      prisma.purchaseOrderItem.findMany({ where: { productId: { in: foundIds } }, select: { productId: true }, distinct: ['productId'] }),
      prisma.purchaseBillItem.findMany({ where: { productId: { in: foundIds } }, select: { productId: true }, distinct: ['productId'] }),
    ]);

    for (const row of [...invRefs, ...estRefs, ...retRefs, ...poRefs, ...pbRefs]) {
      if (row.productId) referencedIds.add(row.productId);
    }
  }

  const toArchiveIds = [];
  const toDeleteIds = [];
  for (const prod of existing) {
    if (referencedIds.has(prod.id)) toArchiveIds.push(prod.id);
    else toDeleteIds.push(prod.id);
  }

  await prisma.$transaction(async (tx) => {
    for (let i = 0; i < toArchiveIds.length; i += SQLITE_IN_CHUNK) {
      const chunk = toArchiveIds.slice(i, i + SQLITE_IN_CHUNK);
      await tx.product.updateMany({ where: { id: { in: chunk } }, data: { status: 'DISCONTINUED' } });
    }
    for (let i = 0; i < toDeleteIds.length; i += SQLITE_IN_CHUNK) {
      const chunk = toDeleteIds.slice(i, i + SQLITE_IN_CHUNK);
      await tx.stockMovement.deleteMany({ where: { productId: { in: chunk } } });
      await tx.product.deleteMany({ where: { id: { in: chunk } } });
    }
  });

  if (existing.length === 1) {
    const prod = existing[0];
    if (toArchiveIds.length === 1) {
      req.logAudit('ARCHIVE_PRODUCT', 'PRODUCT', prod.id, { sku: prod.sku, reason: 'Has historical transaction documents' });
    } else {
      req.logAudit('DELETE_PRODUCT', 'PRODUCT', prod.id, { name: prod.name, sku: prod.sku });
    }
  } else if (existing.length > 1) {
    req.logAudit('BULK_DELETE_PRODUCTS', 'PRODUCT', null, {
      deletedCount: toDeleteIds.length,
      archivedCount: toArchiveIds.length,
    });
  }

  return {
    existing,
    deletedCount: toDeleteIds.length,
    archivedCount: toArchiveIds.length,
    missingCount: uniqueIds.length - existing.length,
  };
}

// DELETE /api/products/:id - Delete or archive product
router.delete('/:id', authenticateToken, requireRole(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const result = await removeProductsByIds([req.params.id], req);
    if (result.existing.length === 0) {
      return res.status(404).json({ error: 'Product not found.' });
    }

    if (result.archivedCount > 0) {
      return res.json({
        success: true,
        archived: true,
        message: 'Product removed from catalog (marked DISCONTINUED to preserve past bills/records).',
      });
    }

    res.json({ success: true, deleted: true, message: 'Product deleted permanently.' });
  } catch (err) {
    console.error('Delete product error:', err);
    res.status(500).json({ error: 'Failed to delete product: ' + err.message });
  }
});

// POST /api/products/bulk-delete - Delete or archive multiple selected products in one request
router.post('/bulk-delete', authenticateToken, requireRole(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'Select at least one product to delete.' });
    }

    const result = await removeProductsByIds(ids, req);
    const parts = [];
    if (result.deletedCount > 0) parts.push(`${result.deletedCount} deleted permanently`);
    if (result.archivedCount > 0) parts.push(`${result.archivedCount} discontinued (linked to bills/records)`);
    if (parts.length === 0) parts.push('No matching products found');

    res.json({
      success: true,
      deletedCount: result.deletedCount,
      archivedCount: result.archivedCount,
      missingCount: result.missingCount,
      message: `${parts.join(', ')}.`,
    });
  } catch (err) {
    console.error('Bulk delete products error:', err);
    res.status(500).json({ error: 'Failed to bulk delete products: ' + err.message });
  }
});

function resolveImportSku(row, fallbackIndex) {
  return isSmartSku(row.sku)
    ? row.sku.trim().toUpperCase()
    : generateSmartSku(row.name, row.category || 'General', fallbackIndex);
}

// POST /api/products/check-duplicates - Preview which rows already exist in catalog before importing
router.post('/check-duplicates', authenticateToken, requireRole(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { items } = req.body;
    if (!Array.isArray(items)) {
      return res.status(400).json({ error: 'Invalid items array.' });
    }
    if (items.length === 0) {
      return res.json({ totalChecked: 0, duplicateCount: 0, duplicates: [] });
    }

    const existing = await prisma.product.findMany({
      where: { status: { not: 'DISCONTINUED' } },
      select: { id: true, name: true, sku: true, currentStock: true, sellingPrice: true, mrp: true },
    });

    const bySku = new Map();
    const byName = new Map();
    for (const p of existing) {
      if (p.sku) bySku.set(p.sku.trim().toUpperCase(), p);
      if (p.name) byName.set(p.name.trim().toLowerCase(), p);
    }

    const duplicates = [];
    for (let i = 0; i < items.length; i++) {
      const row = items[i] || {};
      const trimmedName = String(row.name || '').trim();
      if (!trimmedName) continue;

      const sku = resolveImportSku(row, i + 1);
      const skuMatch = bySku.get(sku);
      const nameMatch = byName.get(trimmedName.toLowerCase());
      const match = skuMatch || nameMatch;

      if (match) {
        duplicates.push({
          rowIndex: i,
          name: trimmedName,
          sku,
          matchedBy: skuMatch && nameMatch ? 'SKU & Name' : skuMatch ? 'SKU' : 'Name',
          existingId: match.id,
          existingSku: match.sku,
          existingName: match.name,
          existingStock: match.currentStock,
          existingMrp: match.mrp ?? match.sellingPrice,
        });
      }
    }

    res.json({
      totalChecked: items.length,
      duplicateCount: duplicates.length,
      duplicates,
    });
  } catch (err) {
    console.error('Check duplicates error:', err);
    res.status(500).json({ error: 'Failed to check catalog duplicates.' });
  }
});

// POST /api/products/bulk-import - Bulk import with duplicate detection and image handling
router.post('/bulk-import', authenticateToken, requireRole(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { items } = req.body; // array of product rows
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Invalid or empty items array.' });
    }

    const imported = [];
    const duplicates = [];
    const errors = [];
    let createdCount = 0;
    let updatedCount = 0;

    // Pre-cache categories in memory for speed
    const existingCats = await prisma.category.findMany();
    const categoryMap = new Map(existingCats.map((c) => [c.name.trim().toLowerCase(), c.id]));

    const uploadsDir = path.resolve(__dirname, '../../uploads/products');
    if (!fs.existsSync(uploadsDir)) {
      fs.mkdirSync(uploadsDir, { recursive: true });
    }

    // Get current max barcode seed
    let barcodeSeq = (Date.now() % 80000) + 1000;

    for (let i = 0; i < items.length; i++) {
      const row = items[i];
      try {
        if (!row.name || !row.name.trim()) {
          errors.push({ row: i + 1, error: 'Product name is required.' });
          continue;
        }

        // Auto-assign SKU: uses Smart SKU [Dept]-[BK-number/code]-[Tier]
        // If raw code in Excel is missing or raw supplier code (E226, BK2129), generate full smart SKU
        const sku = resolveImportSku(row, i + 1);
        
        let barcode = row.barcode && String(row.barcode).trim() ? String(row.barcode).trim() : null;
        if (!barcode) {
          barcodeSeq = (barcodeSeq + 1) % 89999 + 1;
          barcode = generateEan13Barcode(barcodeSeq);
        }

        // Category resolution mapping to canonical showroom categories
        let categoryId = null;
        let catName = row.category ? row.category.trim() : 'SHOWPIC';
        const upperCat = catName.toUpperCase();
        if (upperCat.includes('CRYSTAL FISH')) catName = 'CRYSTAL FISH';
        else if (upperCat.includes('FLOWER POT') || upperCat.includes('POT') || upperCat.includes('PLANTER')) catName = 'FLOWER POT';
        else if (upperCat.includes('FLOWER') || upperCat.includes('GRASS')) catName = 'FLOWER';
        else if (upperCat.includes('PLANT') || upperCat.includes('BONSAI') || upperCat.includes('BAMBOO')) catName = 'PLANT';
        else if (upperCat.includes('WALL CLOCK') || upperCat.includes('CLOCK')) catName = 'WALL CLOCK';
        else if (upperCat.includes('WALL PIC') || upperCat.includes('PAINTING') || upperCat.includes('CANVAS') || upperCat.includes('WALL ART')) catName = 'WALL PIC';
        else if (upperCat.includes('SHOWPIC') || upperCat.includes('SHOW') || upperCat.includes('SCULPTURE') || upperCat.includes('STATUE') || upperCat.includes('IDOL') || upperCat.includes('FOUNTAIN')) catName = 'SHOWPIC';
        else if (upperCat.includes('STONE') || upperCat.includes('PEBBLE') || upperCat.includes('CHIP')) catName = 'STONE';
        else if (upperCat.includes('SWIM')) catName = 'SWIMMING';
        else if (upperCat.includes('PHOTOFRAME') || upperCat.includes('PHOTO FRAME')) catName = 'PHOTOFRAME';
        else if (upperCat.includes('NIGHTLAMP') || upperCat.includes('LAMP')) catName = 'NIGHTLAMP';
        else if (upperCat.includes('SPORT') || upperCat.includes('BALL')) catName = 'SPORTS';
        else if (upperCat.includes('SCOOTER')) catName = 'SCOOTER';
        else if (upperCat.includes('RACKET')) catName = 'RACKET';
        else if (upperCat.includes('SCKETING') || upperCat.includes('SKATING')) catName = 'SCKETING';
        else if (upperCat.includes('SKETCH')) catName = 'SKETCHING';
        else if (upperCat.includes('THORMOS') || upperCat.includes('THERMOS')) catName = 'THORMOS';
        else if (upperCat.includes('METAL STAND') || upperCat.includes('STAND')) catName = 'METAL STAND';
        else catName = 'SHOWPIC';

        const lowerCat = catName.toLowerCase();
        if (categoryMap.has(lowerCat)) {
          categoryId = categoryMap.get(lowerCat);
        } else {
          const cat = await prisma.category.create({ data: { name: catName } });
          categoryId = cat.id;
          categoryMap.set(lowerCat, categoryId);
        }

        // Handle embedded photo if base64 data URL provided
        let imageUrl = row.imageUrl || null;
        if (row.imageBase64 && typeof row.imageBase64 === 'string' && row.imageBase64.startsWith('data:image/')) {
          try {
            const matches = row.imageBase64.match(/^data:image\/([a-zA-Z0-9.+]+);base64,(.+)$/);
            if (matches) {
              const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
              const dataBuffer = Buffer.from(matches[2], 'base64');
              const safeSku = sku.replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
              const safeName = `prod-${safeSku}-${Date.now().toString(36)}.${ext}`;
              const filePath = path.join(uploadsDir, safeName);
              fs.writeFileSync(filePath, dataBuffer);
              imageUrl = `/uploads/products/${safeName}`;
            }
          } catch (imgErr) {
            console.error('Failed to save embedded image for', sku, imgErr);
          }
        }

        const rawStock = (row.currentStock !== undefined && row.currentStock !== '') ? parseFloat(String(row.currentStock).replace(/,/g, '')) : 0.0;
        const currentStock = isNaN(rawStock) ? 0.0 : Math.max(0, rawStock);
        const isAdmin = req.user && req.user.role === 'ADMIN';
        const purchasePrice = (isAdmin && row.purchasePrice) ? parseFloat(row.purchasePrice) : 0.0;
        const sellingPrice = row.sellingPrice ? parseFloat(row.sellingPrice) : 0.0;

        // If product already exists with this SKU or Name, update it with the new Excel data (stock, prices, unit, image)
        const dupProd = await prisma.product.findFirst({
          where: {
            OR: [
              { sku },
              { name: row.name.trim() },
            ],
          },
        });
        if (dupProd) {
          const matchedBy =
            dupProd.sku === sku && dupProd.name.trim().toLowerCase() === row.name.trim().toLowerCase()
              ? 'SKU & Name'
              : dupProd.sku === sku
                ? 'SKU'
                : 'Name';
          const updateData = {
            name: row.name.trim(),
            currentStock,
            unit: row.unit ? row.unit.trim().toUpperCase() : dupProd.unit,
            status: 'ACTIVE',
          };
          const effectivePrice = row.mrp !== undefined ? parseFloat(row.mrp) : sellingPrice;
          updateData.mrp = effectivePrice;
          updateData.sellingPrice = effectivePrice;
          if (isAdmin && purchasePrice > 0) updateData.purchasePrice = purchasePrice;
          if (imageUrl) updateData.imageUrl = imageUrl;
          updateData.gstRate = 0.0;
          if (row.hsnCode) updateData.hsnCode = String(row.hsnCode).trim();
          if (categoryId) updateData.categoryId = categoryId;

          const updatedProd = await prisma.product.update({
            where: { id: dupProd.id },
            data: updateData,
          });

          updatedCount++;
          duplicates.push({
            name: row.name.trim(),
            sku,
            matchedBy,
            previousStock: dupProd.currentStock,
            newStock: currentStock,
          });
          imported.push(updatedProd);
          continue;
        }

        // Check Barcode duplicate (loop until unique barcode found)
        let attempts = 0;
        while (attempts < 100 && (await prisma.product.findUnique({ where: { barcode }, select: { id: true } }))) {
          barcodeSeq = (barcodeSeq + 1000) % 89999 + 1;
          barcode = generateEan13Barcode(barcodeSeq);
          attempts++;
        }

        const prod = await prisma.product.create({
          data: {
            name: row.name.trim(),
            sku,
            barcode,
            categoryId,
            brand: row.brand ? row.brand.trim() : 'Curated Art',
            description: row.description ? row.description.trim() : null,
            imageUrl,
            purchasePrice,
            sellingPrice,
            mrp: row.mrp ? parseFloat(row.mrp) : sellingPrice,
            gstRate: row.gstRate !== undefined ? parseFloat(row.gstRate) : 0.0,
            hsnCode: row.hsnCode ? String(row.hsnCode).trim() : '9701',
            currentStock,
            minStock: (row.minStock !== undefined && row.minStock !== '') ? parseFloat(String(row.minStock).replace(/,/g, '')) : 5.0,
            unit: row.unit ? row.unit.trim().toUpperCase() : 'PCS',
            status: 'ACTIVE',
          },
        });

        if (currentStock > 0) {
          await prisma.stockMovement.create({
            data: {
              productId: prod.id,
              type: 'OPENING',
              quantity: currentStock,
              unitCost: purchasePrice,
              balanceAfter: currentStock,
              referenceType: 'BULK_IMPORT',
              notes: 'Imported via CSV/Excel migration',
              createdBy: req.user.name,
            },
          });
        }

        createdCount++;
        imported.push(prod);
      } catch (rowErr) {
        errors.push({ row: i + 1, error: rowErr.message });
      }
    }

    req.logAudit('BULK_IMPORT_PRODUCTS', 'PRODUCT', null, {
      importedCount: imported.length,
      createdCount,
      updatedCount,
      errorsCount: errors.length,
    });

    res.json({
      success: true,
      importedCount: imported.length,
      createdCount,
      updatedCount,
      duplicatesCount: duplicates.length,
      duplicates,
      errorsCount: errors.length,
      errors,
    });
  } catch (err) {
    console.error('Bulk import error:', err);
    res.status(500).json({ error: 'Bulk import failed.' });
  }
});

// GET /api/products/export/csv - Export all products as CSV
router.get('/export/csv', optionalAuth, async (req, res) => {
  try {
    const rawProducts = await prisma.product.findMany({
      where: { status: { not: 'DISCONTINUED' } },
      include: { category: true },
      orderBy: { name: 'asc' },
    });
    const products = pushZeroMrpLast(rawProducts);

    const isAdmin = req.user && req.user.role === 'ADMIN';

    const headers = [
      'ID',
      'Name',
      'SKU',
      'Barcode',
      'Category',
      'Brand',
      ...(isAdmin ? ['Purchase Price'] : []),
      'Selling Price',
      'MRP',
      'GST %',
      'HSN Code',
      'Current Stock',
      'Min Stock',
      'Unit',
      'Status',
    ];

    const rows = products.map((p) => [
      p.id,
      `"${p.name.replace(/"/g, '""')}"`,
      p.sku,
      `'${p.barcode}'`,
      `"${(p.category?.name || '').replace(/"/g, '""')}"`,
      `"${(p.brand || '').replace(/"/g, '""')}"`,
      ...(isAdmin ? [p.purchasePrice] : []),
      p.sellingPrice,
      p.mrp,
      p.gstRate,
      p.hsnCode,
      p.currentStock,
      p.minStock,
      p.unit,
      p.status,
    ]);

    const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const timestamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="Curated_Art_Products_${timestamp}.csv"`);
    res.send('\uFEFF' + csvContent);
  } catch (err) {
    console.error('Export CSV error:', err);
    res.status(500).json({ error: 'Failed to export products.' });
  }
});

// POST /api/products/sync-all - Standalone mode (sync not required)
router.post('/sync-all', authenticateToken, requireRole(['ADMIN', 'MANAGER']), async (req, res) => {
  res.json({ message: 'Catalog is stored locally in standalone mode.', queuedCount: 0 });
});

module.exports = router;

