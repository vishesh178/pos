const express = require('express');
const prisma = require('../prisma');
const { authenticateToken, requireRole, optionalAuth } = require('../middleware/auth');
const { calculateInvoiceTotals } = require('../utils/gst');
const { findProductsZeroMrpLast } = require('../utils/productSort');

const router = express.Router();

function sanitizePosProducts(prods, user) {
  if (user && user.role === 'ADMIN') return prods;
  return prods.map((p) => {
    const clean = { ...p };
    delete clean.purchasePrice;
    return clean;
  });
}

// GET /api/pos/search - Fast product search by barcode, SKU, or name (available in-stock products first)
router.get('/search', optionalAuth, async (req, res) => {
  try {
    const { q, categoryId } = req.query;
    const catFilter = categoryId && categoryId !== 'all' ? { categoryId } : {};

    if (!q || !q.trim()) {
      // Return active products with priced (mrp > 0) and highest stock first; 0 MRP last
      const quickProducts = await findProductsZeroMrpLast(prisma, {
        where: {
          status: 'ACTIVE',
          ...catFilter,
        },
        include: { category: { select: { id: true, name: true } } },
        take: 250,
        orderBy: [
          { currentStock: 'desc' },
          { name: 'asc' },
        ],
      });
      return res.json(sanitizePosProducts(quickProducts, req.user));
    }

    const query = q.trim();

    // 1. Check exact barcode match first across entire catalog (barcode scanners work store-wide)
    const exactBarcode = await prisma.product.findFirst({
      where: {
        barcode: query,
        status: 'ACTIVE',
      },
      include: { category: { select: { id: true, name: true } } },
    });

    if (exactBarcode) {
      return res.json(sanitizePosProducts([exactBarcode], req.user));
    }

    // 2. Fuzzy search on title, SKU, or HSN code, with priced & in-stock products first; 0 MRP last
    const matches = await findProductsZeroMrpLast(prisma, {
      where: {
        status: 'ACTIVE',
        ...catFilter,
        OR: [
          { sku: { contains: query } },
          { name: { contains: query } },
          { hsnCode: { contains: query } },
          { barcode: { contains: query } },
        ],
      },
      include: { category: { select: { id: true, name: true } } },
      take: 150,
      orderBy: [
        { currentStock: 'desc' },
        { name: 'asc' },
      ],
    });

    res.json(sanitizePosProducts(matches, req.user));
  } catch (err) {
    console.error('POS search error:', err);
    res.status(500).json({ error: 'Search failed.' });
  }
});

// POST /api/pos/calculate - Preview tax and discount calculation
router.post('/calculate', async (req, res) => {
  try {
    const { items, customerStateCode, invoiceDiscount } = req.body;
    const profile = await prisma.businessProfile.findFirst();
    const businessStateCode = profile ? profile.stateCode : '24';

    const calculation = calculateInvoiceTotals(items, {
      businessStateCode,
      customerStateCode: customerStateCode || businessStateCode,
      invoiceDiscount: invoiceDiscount || 0,
    });

    res.json(calculation);
  } catch (err) {
    console.error('Tax calculate error:', err);
    res.status(500).json({ error: 'Failed to calculate invoice totals.' });
  }
});

async function resolveCheckoutCustomer(tx, { customerId, customerName, customerMobile, customerGstin, customerState, customerStateCode }, business) {
  let resolvedCustomerId = customerId || null;
  const finalCustomerName = customerName && customerName.trim() ? customerName.trim() : 'Walk-in Retail Customer';
  const cStateCode = customerStateCode || (business ? business.stateCode : '24');

  if (!resolvedCustomerId && customerMobile && customerMobile.trim()) {
    const existingCust = await tx.customer.findFirst({
      where: { mobile: customerMobile.trim() },
    });
    if (existingCust) {
      resolvedCustomerId = existingCust.id;
    } else {
      const newCust = await tx.customer.create({
        data: {
          name: finalCustomerName,
          mobile: customerMobile.trim(),
          gstin: customerGstin ? customerGstin.trim() : null,
          state: customerState || (business ? business.state : 'Gujarat'),
          stateCode: cStateCode,
        },
      });
      resolvedCustomerId = newCust.id;
    }
  }

  return { resolvedCustomerId, finalCustomerName, cStateCode };
}

// POST /api/pos/checkout - Atomic POS Checkout with Transactional Outbox
router.post('/checkout', authenticateToken, requireRole(['ADMIN', 'MANAGER', 'BILLING']), async (req, res) => {
  try {
    const {
      customerId,
      customerName,
      customerMobile,
      customerGstin,
      customerState,
      customerStateCode,
      items, // array of { productId, productName, sku, hsnCode, quantity, unitPrice, mrp, discountAmount, gstRate, isTaxInclusive }
      paymentMethod, // 'CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'SPLIT'
      paidAmount,
      invoiceDiscount,
      pricebookId,
      pricebookName,
      notes,
      customInvoiceNumber,
    } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Invoice must contain at least one item.' });
    }

    const business = await prisma.businessProfile.findFirst();
    const businessStateCode = business ? business.stateCode : '24';
    const cStateCode = customerStateCode || businessStateCode;

    // Run GST calculations
    const calc = calculateInvoiceTotals(items, {
      businessStateCode,
      customerStateCode: cStateCode,
      invoiceDiscount: invoiceDiscount || 0,
    });

    const isInterState = businessStateCode !== cStateCode;
    const finalPaid = paidAmount !== undefined ? parseFloat(paidAmount) : calc.grandTotal;
    const balanceAmount = Math.max(0, calc.grandTotal - finalPaid);
    const paymentStatus = balanceAmount === 0 ? 'PAID' : finalPaid > 0 ? 'PARTIAL' : 'UNPAID';

    // Execute atomic checkout in a single Prisma transaction
    const invoice = await prisma.$transaction(async (tx) => {
      // 1. Generate or assign requested invoice number (supports recreating deleted gap numbers)
      const prefix = business ? business.invoicePrefix : 'CA-';
      const nextNum = business ? business.invoiceNextNumber : 1001;
      let invoiceNumber = `${prefix}${nextNum}`;

      if (customInvoiceNumber && String(customInvoiceNumber).trim()) {
        const requestedRaw = String(customInvoiceNumber).trim();
        invoiceNumber = /^\d+$/.test(requestedRaw) ? `${prefix}${requestedRaw}` : requestedRaw;

        const conflict = await tx.invoice.findUnique({
          where: { invoiceNumber },
          select: { id: true },
        });
        if (conflict) {
          const dupErr = new Error(`Invoice ${invoiceNumber} already exists.`);
          dupErr.statusCode = 409;
          throw dupErr;
        }

        // Only advance invoiceNextNumber if requested number is >= current nextNum
        const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const m = invoiceNumber.match(new RegExp(`^${escapedPrefix}(\\d+)$`, 'i'));
        const reqNum = m ? parseInt(m[1], 10) : null;
        if (business && reqNum !== null && reqNum >= nextNum) {
          await tx.businessProfile.update({
            where: { id: business.id },
            data: { invoiceNextNumber: reqNum + 1 },
          });
        }
      } else if (business) {
        // Standard sequential billing: increment next bill number
        await tx.businessProfile.update({
          where: { id: business.id },
          data: { invoiceNextNumber: nextNum + 1 },
        });
      }

      // 2. Resolve or create customer
      const { resolvedCustomerId, finalCustomerName } = await resolveCheckoutCustomer(
        tx,
        { customerId, customerName, customerMobile, customerGstin, customerState, customerStateCode: cStateCode },
        business
      );

      // 3. Create Invoice record
      const newInvoice = await tx.invoice.create({
        data: {
          invoiceNumber,
          customerId: resolvedCustomerId,
          customerName: finalCustomerName,
          customerMobile: customerMobile ? customerMobile.trim() : null,
          customerGstin: customerGstin ? customerGstin.trim() : null,
          placeOfSupply: `${cStateCode}-${customerState || 'Gujarat'}`,
          isInterState,
          pricebookId: pricebookId || null,
          pricebookName: pricebookName || null,
          subtotal: calc.subtotal,
          discountTotal: calc.discountTotal,
          taxTotal: calc.taxTotal,
          cgstTotal: calc.cgstTotal,
          sgstTotal: calc.sgstTotal,
          igstTotal: calc.igstTotal,
          roundOff: calc.roundOff,
          grandTotal: calc.grandTotal,
          paidAmount: finalPaid,
          balanceAmount,
          paymentStatus,
          paymentMethod: paymentMethod || 'CASH',
          notes: notes ? notes.trim() : null,
          status: 'COMPLETED',
        },
      });

      // 4. Create InvoiceItems & deduct stock
      for (const item of calc.items) {
        await tx.invoiceItem.create({
          data: {
            invoiceId: newInvoice.id,
            productId: item.productId || null,
            productName: item.name || item.productName,
            sku: item.sku,
            hsnCode: item.hsnCode || '9701',
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            mrp: item.mrp || item.unitPrice,
            discountAmount: item.discountAmount,
            taxRate: item.gstRate,
            taxableAmount: item.taxableAmount,
            cgstAmount: item.cgstAmount,
            sgstAmount: item.sgstAmount,
            igstAmount: item.igstAmount,
            totalAmount: item.totalAmount,
          },
        });

        // Deduct inventory and log stock movement if product exists
        if (item.productId) {
          const product = await tx.product.findUnique({ where: { id: item.productId } });
          if (product) {
            const newStock = product.currentStock - item.quantity;
            await tx.product.update({
              where: { id: item.productId },
              data: { currentStock: newStock },
            });

            await tx.stockMovement.create({
              data: {
                productId: item.productId,
                type: 'SALE',
                quantity: -item.quantity,
                unitCost: product.purchasePrice,
                balanceAfter: newStock,
                referenceType: 'INVOICE',
                referenceId: newInvoice.invoiceNumber,
                notes: `Sold via POS Invoice ${newInvoice.invoiceNumber}`,
                createdBy: req.user.name,
              },
            });
          }
        }
      }

      // 5. Record Payment
      if (finalPaid > 0) {
        await tx.payment.create({
          data: {
            customerId: resolvedCustomerId,
            invoiceId: newInvoice.id,
            type: 'RECEIPT',
            paymentMethod: paymentMethod || 'CASH',
            amount: finalPaid,
            notes: `POS billing receipt for invoice ${invoiceNumber}`,
          },
        });
      }

      // 5b. Update Customer outstanding balance if balance is due
      if (resolvedCustomerId && balanceAmount > 0) {
        await tx.customer.update({
          where: { id: resolvedCustomerId },
          data: {
            currentBalance: { increment: balanceAmount },
          },
        });
      }

      return newInvoice;
    });

    // Fetch complete invoice with items for instant receipt rendering
    const fullInvoice = await prisma.invoice.findUnique({
      where: { id: invoice.id },
      include: {
        items: true,
        payments: true,
      },
    });

    req.logAudit('CREATE_INVOICE', 'INVOICE', invoice.id, {
      invoiceNumber: invoice.invoiceNumber,
      grandTotal: invoice.grandTotal,
      itemsCount: items.length,
    });

    res.status(201).json({
      success: true,
      invoice: fullInvoice,
      businessProfile: business,
    });
  } catch (err) {
    console.error('Checkout error:', err);
    res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : 'Checkout transaction failed: ' + err.message });
  }
});

// GET /api/pos/missing-invoice-numbers - Detect deleted/missing gap numbers before next sequence
router.get('/missing-invoice-numbers', async (req, res) => {
  try {
    const business = await prisma.businessProfile.findFirst();
    const prefix = business ? business.invoicePrefix : 'CA-';
    const nextNum = business ? business.invoiceNextNumber : 1001;
    const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prefixRegex = new RegExp(`^${escapedPrefix}(\\d+)$`);

    const [invoices, deletedLogs] = await Promise.all([
      prisma.invoice.findMany({ select: { invoiceNumber: true } }),
      prisma.auditLog.findMany({
        where: { action: 'DELETE_INVOICE', entityType: 'INVOICE' },
        select: { details: true },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
    ]);

    const existingNums = new Set();
    for (const inv of invoices) {
      const m = (inv.invoiceNumber || '').match(prefixRegex);
      if (m) {
        const n = parseInt(m[1], 10);
        if (n < nextNum) existingNums.add(n);
      }
    }

    const missingSet = new Set();
    if (existingNums.size > 0) {
      const minExisting = Math.min(...existingNums);
      const scanStart = Math.max(minExisting, nextNum - 5000);
      for (let n = scanStart; n < nextNum; n++) {
        if (!existingNums.has(n)) {
          missingSet.add(n);
        }
      }
    }

    for (const log of deletedLogs) {
      if (!log.details) continue;
      try {
        const parsed = JSON.parse(log.details);
        const m = (parsed?.invoiceNumber || '').match(prefixRegex);
        if (m) {
          const n = parseInt(m[1], 10);
          if (n < nextNum && !existingNums.has(n)) {
            missingSet.add(n);
          }
        }
      } catch {
        // Ignore unparseable audit details
      }
    }

    const missingNumbers = [...missingSet]
      .sort((a, b) => a - b)
      .map((n) => ({ number: n, invoiceNumber: `${prefix}${n}` }));

    res.json({
      prefix,
      nextNumber: nextNum,
      nextInvoiceNumber: `${prefix}${nextNum}`,
      missingNumbers,
    });
  } catch (err) {
    console.error('Fetch missing invoice numbers error:', err);
    res.status(500).json({ error: 'Failed to detect missing invoice numbers.' });
  }
});

// GET /api/pos/invoices - Invoices list with search & status filters
router.get('/invoices', async (req, res) => {
  try {
    const { limit = 100, search, status } = req.query;
    const where = {};

    if (status && status !== 'ALL') {
      where.paymentStatus = status;
    }

    if (search && search.trim()) {
      const q = search.trim();
      where.OR = [
        { invoiceNumber: { contains: q } },
        { customerName: { contains: q } },
        { customerMobile: { contains: q } },
      ];
    }

    const invoices = await prisma.invoice.findMany({
      where,
      include: {
        items: true,
        payments: true,
        customer: true,
        salesReturns: { include: { items: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: parseInt(limit, 10),
    });

    res.json(invoices);
  } catch (err) {
    console.error('Fetch invoices error:', err);
    res.status(500).json({ error: 'Failed to retrieve invoices.' });
  }
});

// GET /api/pos/invoices/:id - Single invoice with full details (Supports Smart Exact + Fuzzy Nearest Match)
router.get('/invoices/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const rawQuery = (id || '').trim();
    if (!rawQuery) {
      return res.status(400).json({ error: 'Invoice query is required.' });
    }

    const business = await prisma.businessProfile.findFirst();
    const activePrefix = business?.invoicePrefix || 'CA-';

    const includeOptions = {
      items: true,
      payments: true,
      customer: true,
      salesReturns: { include: { items: true } },
    };

    // 1. Direct match: by ID or invoiceNumber (exact)
    let invoice = await prisma.invoice.findFirst({
      where: {
        OR: [{ id: rawQuery }, { invoiceNumber: rawQuery }],
      },
      include: includeOptions,
    });

    // 2. Normalized auto-resolution:
    // If user typed lowercase (ca-1028), typo'd prefix (C-1028, GT-1028, CA 1028), or pure digits (1028)
    if (!invoice) {
      const upperQuery = rawQuery.toUpperCase().replace(/\s+/g, '-');
      const numMatch = rawQuery.match(/\d+/);
      const digits = numMatch ? numMatch[0] : null;

      const candidatesToTry = [
        upperQuery,
        digits ? `${activePrefix}${digits}` : null,
        digits ? `CA-${digits}` : null,
        digits ? `GT-${digits}` : null,
        digits ? `${digits}` : null,
      ].filter(Boolean);

      for (const candidate of candidatesToTry) {
        invoice = await prisma.invoice.findFirst({
          where: {
            OR: [
              { invoiceNumber: candidate },
              { invoiceNumber: { endsWith: candidate } },
            ],
          },
          include: includeOptions,
        });
        if (invoice) break;
      }
    }

    // If an exact or cleanly normalized invoice was resolved, return it!
    if (invoice) {
      const enrichedItems = invoice.items.map((it) => {
        const alreadyReturned = (invoice.salesReturns || []).reduce((sum, sr) => {
          const matches = (sr.items || []).filter((ri) => ri.productId === it.productId);
          return sum + matches.reduce((s, ri) => s + ri.quantity, 0);
        }, 0);
        const remainingReturnable = Math.max(0, it.quantity - alreadyReturned);
        return {
          ...it,
          alreadyReturned,
          remainingReturnable,
          isFullyReturned: remainingReturnable === 0,
        };
      });

      return res.json({
        success: true,
        invoice: { ...invoice, items: enrichedItems },
        businessProfile: business,
      });
    }

    // 3. No exact match found -> Find NEAREST matches every time!
    // Fetch recent candidate pool to compute distance
    const candidatePool = await prisma.invoice.findMany({
      take: 50,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        invoiceNumber: true,
        customerName: true,
        grandTotal: true,
        paymentStatus: true,
        paymentMethod: true,
        createdAt: true,
      },
    });

    const queryNum = parseInt((rawQuery.match(/\d+/) || [])[0], 10);
    const upperRaw = rawQuery.toUpperCase();

    // Distance calculation:
    // - If both have numbers: numeric delta |queryNum - invNum|
    // - Substring match on invoiceNumber: small penalty (5)
    // - Substring match on customerName: medium penalty (15)
    // - Default distance: large (999999)
    const scoredCandidates = candidatePool.map((inv) => {
      const invNum = parseInt((inv.invoiceNumber.match(/\d+/) || [])[0], 10);
      let distance = 999999;

      if (!isNaN(queryNum) && !isNaN(invNum)) {
        distance = Math.abs(queryNum - invNum);
      } else if (inv.invoiceNumber.toUpperCase().includes(upperRaw)) {
        distance = 5;
      } else if (inv.customerName && inv.customerName.toUpperCase().includes(upperRaw)) {
        distance = 15;
      }

      return {
        ...inv,
        distance,
      };
    });

    scoredCandidates.sort((a, b) => a.distance - b.distance || b.createdAt - a.createdAt);
    const nearestMatches = scoredCandidates.slice(0, 5);

    return res.status(404).json({
      error: `Invoice "${rawQuery}" not found.`,
      searchedQuery: rawQuery,
      nearestMatches,
      businessProfile: business,
    });
  } catch (err) {
    console.error('Fetch invoice details error:', err);
    res.status(500).json({ error: 'Failed to retrieve invoice.' });
  }
});

// PUT /api/pos/invoices/:id - Edit an already created invoice atomically (reconciles stock, payments & customer balance)
router.put('/invoices/:id', authenticateToken, requireRole(['ADMIN', 'MANAGER', 'BILLING']), async (req, res) => {
  try {
    const rawId = (req.params.id || '').trim();
    if (!rawId) {
      return res.status(400).json({ error: 'Invoice ID is required.' });
    }

    const {
      customerId,
      customerName,
      customerMobile,
      customerGstin,
      customerState,
      customerStateCode,
      items,
      paymentMethod,
      paidAmount,
      invoiceDiscount,
      pricebookId,
      pricebookName,
      notes,
    } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Invoice must contain at least one item.' });
    }

    const existing = await prisma.invoice.findFirst({
      where: { OR: [{ id: rawId }, { invoiceNumber: rawId }] },
      include: {
        items: true,
        payments: true,
        salesReturns: { include: { items: true } },
      },
    });

    if (!existing) {
      return res.status(404).json({ error: `Invoice "${rawId}" not found.` });
    }

    if (existing.status === 'RETURNED' || (existing.salesReturns && existing.salesReturns.length > 0)) {
      return res.status(400).json({
        error: `Invoice ${existing.invoiceNumber} already has sales returns / credit notes and cannot be edited.`,
      });
    }

    const business = await prisma.businessProfile.findFirst();
    const businessStateCode = business ? business.stateCode : '24';
    const fallbackStateCode = existing.placeOfSupply?.includes('-') ? existing.placeOfSupply.split('-')[0] : businessStateCode;
    const cStateCode = customerStateCode || fallbackStateCode || businessStateCode;

    const calc = calculateInvoiceTotals(items, {
      businessStateCode,
      customerStateCode: cStateCode,
      invoiceDiscount: invoiceDiscount || 0,
    });

    const isInterState = businessStateCode !== cStateCode;
    const rawPaid = paidAmount !== undefined ? parseFloat(paidAmount) : existing.paidAmount;
    const finalPaid = isNaN(rawPaid) ? 0 : Math.max(0, rawPaid);
    const balanceAmount = Math.max(0, calc.grandTotal - finalPaid);
    const paymentStatus = balanceAmount === 0 ? 'PAID' : finalPaid > 0 ? 'PARTIAL' : 'UNPAID';

    const updated = await prisma.$transaction(async (tx) => {
      const { resolvedCustomerId, finalCustomerName } = await resolveCheckoutCustomer(
        tx,
        { customerId, customerName, customerMobile, customerGstin, customerState, customerStateCode: cStateCode },
        business
      );

      // 1. Reconcile inventory via net sold-quantity delta per productId
      const oldQtyByProd = new Map();
      for (const oldItem of existing.items) {
        if (!oldItem.productId) continue;
        oldQtyByProd.set(oldItem.productId, (oldQtyByProd.get(oldItem.productId) || 0) + (parseFloat(oldItem.quantity) || 0));
      }

      const newQtyByProd = new Map();
      for (const newItem of calc.items) {
        if (!newItem.productId) continue;
        newQtyByProd.set(newItem.productId, (newQtyByProd.get(newItem.productId) || 0) + (parseFloat(newItem.quantity) || 0));
      }

      const touchedProductIds = new Set([...oldQtyByProd.keys(), ...newQtyByProd.keys()]);
      for (const pid of touchedProductIds) {
        const soldDelta = (newQtyByProd.get(pid) || 0) - (oldQtyByProd.get(pid) || 0);
        if (soldDelta === 0) continue;

        const product = await tx.product.findUnique({ where: { id: pid } });
        if (!product) continue;

        const newStock = product.currentStock - soldDelta;
        await tx.product.update({
          where: { id: pid },
          data: { currentStock: newStock },
        });

        await tx.stockMovement.create({
          data: {
            productId: pid,
            type: soldDelta > 0 ? 'SALE' : 'ADJUSTMENT_INWARD',
            quantity: -soldDelta,
            unitCost: product.purchasePrice,
            balanceAfter: newStock,
            referenceType: 'INVOICE_EDIT',
            referenceId: existing.invoiceNumber,
            notes:
              soldDelta > 0
                ? `Edited invoice ${existing.invoiceNumber}: added ${soldDelta} unit(s)`
                : `Edited invoice ${existing.invoiceNumber}: restored ${Math.abs(soldDelta)} unit(s)`,
            createdBy: req.user?.name || 'Admin',
          },
        });
      }

      // 2. Replace invoice line items (verify productId still exists to satisfy FK)
      await tx.invoiceItem.deleteMany({ where: { invoiceId: existing.id } });
      for (const item of calc.items) {
        let validProductId = null;
        if (item.productId) {
          const existsProd = await tx.product.findUnique({ where: { id: item.productId }, select: { id: true } });
          if (existsProd) validProductId = existsProd.id;
        }
        await tx.invoiceItem.create({
          data: {
            invoiceId: existing.id,
            productId: validProductId,
            productName: item.name || item.productName,
            sku: item.sku || 'GEN',
            hsnCode: item.hsnCode || '9701',
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            mrp: item.mrp || item.unitPrice,
            discountAmount: item.discountAmount,
            taxRate: item.gstRate,
            taxableAmount: item.taxableAmount,
            cgstAmount: item.cgstAmount,
            sgstAmount: item.sgstAmount,
            igstAmount: item.igstAmount,
            totalAmount: item.totalAmount,
          },
        });
      }

      // 3. Reconcile payment records
      const receiptPayments = (existing.payments || []).filter((p) => p.type === 'RECEIPT');
      const oldReceiptSum = receiptPayments.reduce((s, p) => s + (p.amount || 0), 0);
      const nextMethod = paymentMethod || existing.paymentMethod || 'CASH';

      if (receiptPayments.length <= 1) {
        await tx.payment.deleteMany({ where: { invoiceId: existing.id, type: 'RECEIPT' } });
        if (finalPaid > 0) {
          await tx.payment.create({
            data: {
              customerId: resolvedCustomerId,
              invoiceId: existing.id,
              type: 'RECEIPT',
              paymentMethod: nextMethod,
              amount: finalPaid,
              notes: `POS billing receipt for edited invoice ${existing.invoiceNumber}`,
            },
          });
        }
      } else {
        if (resolvedCustomerId !== existing.customerId) {
          await tx.payment.updateMany({
            where: { invoiceId: existing.id, type: 'RECEIPT' },
            data: { customerId: resolvedCustomerId },
          });
        }
        const paidDelta = Math.round((finalPaid - oldReceiptSum) * 100) / 100;
        if (Math.abs(paidDelta) > 0.001) {
          await tx.payment.create({
            data: {
              customerId: resolvedCustomerId,
              invoiceId: existing.id,
              type: paidDelta > 0 ? 'RECEIPT' : 'REFUND',
              paymentMethod: nextMethod,
              amount: paidDelta,
              notes: `Payment adjustment on editing invoice ${existing.invoiceNumber}`,
            },
          });
        }
      }

      // 4. Reconcile customer outstanding balance
      if (existing.customerId && resolvedCustomerId && existing.customerId === resolvedCustomerId) {
        const balanceDelta = balanceAmount - (existing.balanceAmount || 0);
        if (Math.abs(balanceDelta) > 0.001) {
          await tx.customer.update({
            where: { id: resolvedCustomerId },
            data: { currentBalance: { increment: balanceDelta } },
          });
        }
      } else {
        if (existing.customerId && existing.balanceAmount > 0) {
          await tx.customer.update({
            where: { id: existing.customerId },
            data: { currentBalance: { decrement: existing.balanceAmount } },
          });
        }
        if (resolvedCustomerId && balanceAmount > 0) {
          await tx.customer.update({
            where: { id: resolvedCustomerId },
            data: { currentBalance: { increment: balanceAmount } },
          });
        }
      }

      // 5. Update Invoice header
      return tx.invoice.update({
        where: { id: existing.id },
        data: {
          customerId: resolvedCustomerId,
          customerName: finalCustomerName,
          customerMobile: customerMobile ? customerMobile.trim() : null,
          customerGstin: customerGstin ? customerGstin.trim() : null,
          placeOfSupply: `${cStateCode}-${customerState || (business ? business.state : 'Gujarat')}`,
          isInterState,
          pricebookId: pricebookId !== undefined ? pricebookId : existing.pricebookId,
          pricebookName: pricebookName !== undefined ? pricebookName : existing.pricebookName,
          subtotal: calc.subtotal,
          discountTotal: calc.discountTotal,
          taxTotal: calc.taxTotal,
          cgstTotal: calc.cgstTotal,
          sgstTotal: calc.sgstTotal,
          igstTotal: calc.igstTotal,
          roundOff: calc.roundOff,
          grandTotal: calc.grandTotal,
          paidAmount: finalPaid,
          balanceAmount,
          paymentStatus,
          paymentMethod: nextMethod,
          notes: notes !== undefined ? (notes ? notes.trim() : null) : existing.notes,
        },
        include: {
          items: true,
          payments: true,
          customer: true,
        },
      });
    });

    if (req.logAudit) {
      req.logAudit('EDIT_INVOICE', 'INVOICE', existing.id, {
        invoiceNumber: existing.invoiceNumber,
        previousTotal: existing.grandTotal,
        newTotal: updated.grandTotal,
        itemsCount: updated.items.length,
      });
    }

    res.json({
      success: true,
      invoice: updated,
      businessProfile: business,
    });
  } catch (err) {
    console.error('Edit invoice error:', err);
    res.status(500).json({ error: 'Failed to update invoice: ' + err.message });
  }
});

// DELETE /api/pos/invoices/:id - Permanently delete invoice, restore stock, and roll back next bill sequence if most recent
router.delete('/invoices/:id', authenticateToken, requireRole(['ADMIN', 'MANAGER', 'BILLING']), async (req, res) => {
  try {
    const { id } = req.params;
    const rawId = (id || '').trim();
    if (!rawId) {
      return res.status(400).json({ error: 'Invoice ID is required.' });
    }

    // 1. Find invoice with all relational records
    const invoice = await prisma.invoice.findFirst({
      where: {
        OR: [{ id: rawId }, { invoiceNumber: rawId }],
      },
      include: {
        items: true,
        payments: true,
        salesReturns: { include: { items: true } },
      },
    });

    if (!invoice) {
      return res.status(404).json({ error: `Invoice "${rawId}" not found.` });
    }

    const business = await prisma.businessProfile.findFirst();

    // 2. Perform deletion and stock/sequence updates inside an atomic transaction
    const deletionResult = await prisma.$transaction(async (tx) => {
      // A. Restore inventory for sold items (excluding what was already returned in credit notes)
      for (const item of invoice.items) {
        if (item.productId) {
          const prod = await tx.product.findUnique({ where: { id: item.productId } });
          if (prod) {
            const alreadyReturned = (invoice.salesReturns || []).reduce((sum, sr) => {
              const matched = (sr.items || []).filter((ri) => ri.productId === item.productId);
              return sum + matched.reduce((s, ri) => s + ri.quantity, 0);
            }, 0);

            const netUnitsToRestore = Math.max(0, item.quantity - alreadyReturned);
            if (netUnitsToRestore > 0) {
              const newStock = prod.currentStock + netUnitsToRestore;
              await tx.product.update({
                where: { id: item.productId },
                data: { currentStock: newStock },
              });

              await tx.stockMovement.create({
                data: {
                  productId: item.productId,
                  type: 'ADJUSTMENT_INWARD',
                  quantity: netUnitsToRestore,
                  unitCost: prod.purchasePrice,
                  balanceAfter: newStock,
                  referenceType: 'INVOICE_DELETE',
                  referenceId: invoice.invoiceNumber,
                  notes: `Restored stock from permanently deleted invoice ${invoice.invoiceNumber}`,
                  createdBy: req.user?.name || 'Admin',
                },
              });
            }
          }
        }
      }

      // B. If invoice had a customer and balance, reverse the balance impact
      if (invoice.customerId && invoice.balanceAmount > 0) {
        await tx.customer.update({
          where: { id: invoice.customerId },
          data: {
            currentBalance: { decrement: invoice.balanceAmount },
          },
        });
      }

      // C. Delete cascade records
      // SyncJobs
      await tx.syncJob.deleteMany({
        where: {
          OR: [
            { localRecordId: invoice.id },
            { entityType: 'INVOICE', payload: { contains: invoice.invoiceNumber } },
          ],
        },
      });

      // SalesReturns & SalesReturnItems
      for (const sr of invoice.salesReturns || []) {
        await tx.salesReturnItem.deleteMany({ where: { salesReturnId: sr.id } });
      }
      await tx.salesReturn.deleteMany({ where: { invoiceId: invoice.id } });

      // Payments
      await tx.payment.deleteMany({ where: { invoiceId: invoice.id } });

      // InvoiceItems
      await tx.invoiceItem.deleteMany({ where: { invoiceId: invoice.id } });

      // Invoice itself
      await tx.invoice.delete({ where: { id: invoice.id } });

      // D. Sequence Rollback:
      // If the deleted bill was the most recent bill, roll back invoiceNextNumber so the next bill takes its place!
      let rolledBackTo = null;
      if (business) {
        const remainingInvoices = await tx.invoice.findMany({
          select: { invoiceNumber: true },
        });

        const remainingNumbers = remainingInvoices
          .map((inv) => {
            const m = inv.invoiceNumber.match(/\d+/);
            return m ? parseInt(m[0], 10) : null;
          })
          .filter((n) => n !== null && !isNaN(n));

        const maxRemaining = remainingNumbers.length > 0 ? Math.max(...remainingNumbers) : 1000;
        const targetNext = maxRemaining + 1;

        if (targetNext < business.invoiceNextNumber) {
          await tx.businessProfile.update({
            where: { id: business.id },
            data: { invoiceNextNumber: targetNext },
          });
          rolledBackTo = targetNext;
        }
      }

      return { rolledBackTo };
    });

    if (req.logAudit) {
      req.logAudit('DELETE_INVOICE', 'INVOICE', invoice.id, {
        invoiceNumber: invoice.invoiceNumber,
        grandTotal: invoice.grandTotal,
        rolledBackTo: deletionResult.rolledBackTo,
      });
    }

    res.json({
      success: true,
      message: `Invoice ${invoice.invoiceNumber} permanently deleted.${
        deletionResult.rolledBackTo
          ? ` Next bill sequence rolled back to #${deletionResult.rolledBackTo}.`
          : ''
      }`,
      deletedInvoiceNumber: invoice.invoiceNumber,
      nextInvoiceNumber: deletionResult.rolledBackTo || business?.invoiceNextNumber,
    });
  } catch (err) {
    console.error('Delete invoice error:', err);
    res.status(500).json({ error: 'Failed to delete invoice: ' + err.message });
  }
});

// POST /api/pos/invoices/:id/payment - Record follow-up payment on partial/unpaid invoice
router.post('/invoices/:id/payment', authenticateToken, requireRole(['ADMIN', 'MANAGER', 'BILLING']), async (req, res) => {
  try {
    const { amount, paymentMethod = 'CASH', notes } = req.body;
    const payAmt = parseFloat(amount);
    if (!payAmt || payAmt <= 0) {
      return res.status(400).json({ error: 'Valid payment amount greater than zero is required.' });
    }

    const invoice = await prisma.invoice.findFirst({
      where: { OR: [{ id: req.params.id }, { invoiceNumber: req.params.id }] },
      include: { customer: true },
    });

    if (!invoice) {
      return res.status(404).json({ error: 'Invoice not found.' });
    }

    if (invoice.balanceAmount <= 0 || invoice.paymentStatus === 'PAID') {
      return res.status(400).json({ error: 'This invoice is already fully paid.' });
    }

    if (payAmt > invoice.balanceAmount) {
      return res.status(400).json({
        error: `Payment amount (₹${payAmt}) cannot exceed balance due (₹${invoice.balanceAmount}).`,
      });
    }

    const result = await prisma.$transaction(async (tx) => {
      const newPaid = invoice.paidAmount + payAmt;
      const newBalance = Math.max(0, invoice.balanceAmount - payAmt);
      const newStatus = newBalance === 0 ? 'PAID' : 'PARTIAL';

      // 1. Record Payment receipt
      const payment = await tx.payment.create({
        data: {
          customerId: invoice.customerId || null,
          invoiceId: invoice.id,
          type: 'RECEIPT',
          paymentMethod,
          amount: payAmt,
          notes: notes || `Follow-up settlement for invoice ${invoice.invoiceNumber}`,
        },
      });

      // 2. Update Invoice
      const updatedInvoice = await tx.invoice.update({
        where: { id: invoice.id },
        data: {
          paidAmount: newPaid,
          balanceAmount: newBalance,
          paymentStatus: newStatus,
        },
        include: { payments: true, customer: true, items: true },
      });

      // 3. Decrement customer outstanding balance
      if (invoice.customerId) {
        await tx.customer.update({
          where: { id: invoice.customerId },
          data: {
            currentBalance: { decrement: payAmt },
          },
        });
      }

      return { payment, updatedInvoice };
    });

    if (req.logAudit) {
      req.logAudit('RECORD_INVOICE_PAYMENT', 'INVOICE', invoice.id, {
        amount: payAmt,
        paymentMethod,
        balanceRemaining: result.updatedInvoice.balanceAmount,
      });
    }

    res.json({
      success: true,
      message: `Payment of ₹${payAmt} recorded successfully. Balance remaining: ₹${result.updatedInvoice.balanceAmount}`,
      invoice: result.updatedInvoice,
      payment: result.payment,
    });
  } catch (err) {
    console.error('Record invoice payment error:', err);
    res.status(500).json({ error: 'Failed to record payment: ' + err.message });
  }
});

// POST /api/pos/returns - Process Sales Return & Refund
router.post('/returns', authenticateToken, requireRole(['ADMIN', 'MANAGER', 'BILLING']), async (req, res) => {
  try {
    const { invoiceId, reason, refundMethod, items } = req.body;
    // items: array of { productId, quantity, refundAmount, condition: 'RESTOCKABLE' | 'DAMAGED' }

    if (!invoiceId || !items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Invoice ID and return items are required.' });
    }

    const invoice = await prisma.invoice.findFirst({
      where: { OR: [{ id: invoiceId }, { invoiceNumber: invoiceId }] },
      include: {
        items: true,
        salesReturns: { include: { items: true } },
      },
    });

    if (!invoice) {
      return res.status(404).json({ error: 'Referenced invoice not found.' });
    }

    // Strict Return Quantity Validation:
    // Prevent duplicate or excess returns of the same items beyond original invoiced quantities
    for (const item of items) {
      const invItem = invoice.items.find((i) => i.productId === item.productId);
      if (!invItem) {
        return res.status(400).json({
          error: `Product "${item.productId}" was not part of invoice ${invoice.invoiceNumber}.`,
        });
      }

      const reqQty = parseFloat(item.quantity);
      if (isNaN(reqQty) || reqQty <= 0) {
        return res.status(400).json({
          error: `Invalid return quantity (${item.quantity}) for "${invItem.productName}".`,
        });
      }

      // Calculate previously returned quantity for this product across all returns for this invoice
      const previouslyReturned = (invoice.salesReturns || []).reduce((sum, sr) => {
        const matchingItems = (sr.items || []).filter((ri) => ri.productId === item.productId);
        return sum + matchingItems.reduce((s, ri) => s + ri.quantity, 0);
      }, 0);

      const maxReturnable = invItem.quantity - previouslyReturned;

      if (maxReturnable <= 0) {
        return res.status(400).json({
          error: `Item "${invItem.productName}" has already been completely returned (${previouslyReturned} of ${invItem.quantity} units returned). Cannot return again.`,
        });
      }

      if (reqQty > maxReturnable) {
        return res.status(400).json({
          error: `Cannot return ${reqQty} unit(s) of "${invItem.productName}". Maximum returnable is ${maxReturnable} (${previouslyReturned} already returned from original ${invItem.quantity} sold).`,
        });
      }
    }

    const totalRefund = items.reduce((sum, it) => sum + (parseFloat(it.refundAmount) || 0), 0);
    const returnNumber = `CR-${Date.now().toString().slice(-6)}`;

    const result = await prisma.$transaction(async (tx) => {
      // 1. Create SalesReturn record
      const salesReturn = await tx.salesReturn.create({
        data: {
          returnNumber,
          invoiceId: invoice.id,
          reason: reason || 'Customer return',
          totalRefundAmount: totalRefund,
          refundMethod: refundMethod || 'CASH',
          status: 'COMPLETED',
        },
      });

      // 2. Process returned items
      for (const item of items) {
        await tx.salesReturnItem.create({
          data: {
            salesReturnId: salesReturn.id,
            productId: item.productId,
            quantity: item.quantity,
            refundAmount: parseFloat(item.refundAmount) || 0,
            condition: item.condition || 'RESTOCKABLE',
          },
        });

        // If restockable, restore stock
        const prod = await tx.product.findUnique({ where: { id: item.productId } });
        if (prod) {
          if (item.condition === 'RESTOCKABLE') {
            const restoredStock = prod.currentStock + item.quantity;
            await tx.product.update({
              where: { id: item.productId },
              data: { currentStock: restoredStock },
            });

            await tx.stockMovement.create({
              data: {
                productId: item.productId,
                type: 'RETURN_INWARD',
                quantity: item.quantity,
                unitCost: prod.purchasePrice,
                balanceAfter: restoredStock,
                referenceType: 'RETURN',
                referenceId: returnNumber,
                notes: `Restocked from customer return ${returnNumber} (Invoice ${invoice.invoiceNumber})`,
                createdBy: req.user.name,
              },
            });
          } else {
            // Damaged goods: log damaged stock movement
            await tx.stockMovement.create({
              data: {
                productId: item.productId,
                type: 'DAMAGE_OUTWARD',
                quantity: -item.quantity,
                unitCost: prod.purchasePrice,
                balanceAfter: prod.currentStock,
                referenceType: 'RETURN',
                referenceId: returnNumber,
                notes: `Damaged return not restocked (Credit ${returnNumber})`,
                createdBy: req.user.name,
              },
            });
          }
        }
      }

      // 3. Record Refund Payment
      await tx.payment.create({
        data: {
          invoiceId: invoice.id,
          type: 'REFUND',
          paymentMethod: refundMethod || 'CASH',
          amount: -totalRefund,
          notes: `Refund issued for sales return ${returnNumber}`,
        },
      });

      // 4. Check if all items on the invoice are now fully returned
      let allFullyReturned = true;
      for (const invItem of invoice.items) {
        const prevReturned = (invoice.salesReturns || []).reduce((sum, sr) => {
          const match = (sr.items || []).filter((ri) => ri.productId === invItem.productId);
          return sum + match.reduce((s, ri) => s + ri.quantity, 0);
        }, 0);
        const thisReturn = items
          .filter((ri) => ri.productId === invItem.productId)
          .reduce((s, ri) => s + (parseFloat(ri.quantity) || 0), 0);
        if (prevReturned + thisReturn < invItem.quantity) {
          allFullyReturned = false;
          break;
        }
      }

      if (allFullyReturned) {
        await tx.invoice.update({
          where: { id: invoice.id },
          data: { status: 'RETURNED' },
        });
      }

      return salesReturn;
    });

    req.logAudit('CREATE_SALES_RETURN', 'SALES_RETURN', result.id, {
      returnNumber,
      invoiceNumber: invoice.invoiceNumber,
      totalRefund,
    });

    res.status(201).json({
      success: true,
      salesReturn: result,
      message: `Return ${returnNumber} processed successfully.`,
    });
  } catch (err) {
    console.error('Sales return error:', err);
    res.status(500).json({ error: 'Failed to process return: ' + err.message });
  }
});

module.exports = router;

