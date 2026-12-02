const test = require('node:test');
const assert = require('node:assert/strict');
const prisma = require('../src/prisma');
const { calculateInvoiceTotals } = require('../src/utils/gst');

test('POS invoice generation produces sequential numbering and atomic stock movement', async () => {
  // Find or create an isolated test product
  let product = await prisma.product.findFirst({
    where: { currentStock: { gt: 2 } },
  });
  let createdTemp = false;
  if (!product) {
    product = await prisma.product.create({
      data: {
        name: 'Test POS Item',
        sku: `TEST-POS-${Date.now()}`,
        barcode: '8908001777771',
        sellingPrice: 1500,
        purchasePrice: 900,
        mrp: 1800,
        currentStock: 10,
      },
    });
    createdTemp = true;
  }

  const initialStock = product.currentStock;
  const quantityToBuy = 2;

  const business = await prisma.businessProfile.findFirst();
  assert.ok(business);

  const initialNextNumber = business.invoiceNextNumber;
  const expectedInvoiceNumber = `${business.invoicePrefix}${initialNextNumber}`;

  // Execute checkout simulation directly with Prisma transaction
  const invoice = await prisma.$transaction(async (tx) => {
    // 1. Increment sequence
    await tx.businessProfile.update({
      where: { id: business.id },
      data: { invoiceNextNumber: initialNextNumber + 1 },
    });

    const calc = calculateInvoiceTotals(
      [
        {
          productId: product.id,
          unitPrice: product.sellingPrice,
          quantity: quantityToBuy,
          gstRate: product.gstRate,
        },
      ],
      { businessStateCode: '24', customerStateCode: '24' }
    );

    const newInv = await tx.invoice.create({
      data: {
        invoiceNumber: expectedInvoiceNumber,
        customerName: 'Test Walk-in',
        placeOfSupply: '24-Gujarat',
        subtotal: calc.subtotal,
        discountTotal: 0,
        taxTotal: calc.taxTotal,
        cgstTotal: calc.cgstTotal,
        sgstTotal: calc.sgstTotal,
        igstTotal: 0,
        roundOff: calc.roundOff,
        grandTotal: calc.grandTotal,
        paidAmount: calc.grandTotal,
        balanceAmount: 0,
        paymentStatus: 'PAID',
        paymentMethod: 'UPI',
        status: 'COMPLETED',
      },
    });

    // Deduct stock
    const newStock = initialStock - quantityToBuy;
    await tx.product.update({
      where: { id: product.id },
      data: { currentStock: newStock },
    });

    // Record movement
    await tx.stockMovement.create({
      data: {
        productId: product.id,
        type: 'SALE',
        quantity: -quantityToBuy,
        unitCost: product.purchasePrice,
        balanceAfter: newStock,
        referenceType: 'INVOICE',
        referenceId: expectedInvoiceNumber,
        createdBy: 'Test Suite',
      },
    });

    // Enqueue SyncJob
    await tx.syncJob.create({
      data: {
        entityType: 'INVOICE',
        localRecordId: newInv.id,
        operation: 'CREATE',
        payload: JSON.stringify({ invoice_number: expectedInvoiceNumber }),
        status: 'PENDING',
      },
    });

    return newInv;
  });

  assert.equal(invoice.invoiceNumber, expectedInvoiceNumber);

  // Verify stock was decremented
  const updatedProduct = await prisma.product.findUnique({ where: { id: product.id } });
  assert.equal(updatedProduct.currentStock, initialStock - quantityToBuy);

  // Verify SyncJob was enqueued
  const syncJob = await prisma.syncJob.findFirst({
    where: { localRecordId: invoice.id, entityType: 'INVOICE' },
  });
  assert.ok(syncJob);
  assert.equal(syncJob.status, 'PENDING');

  // Clean up test records
  if (createdTemp) {
    await prisma.syncJob.deleteMany({ where: { localRecordId: invoice.id } });
    await prisma.stockMovement.deleteMany({ where: { productId: product.id } });
    await prisma.invoiceItem.deleteMany({ where: { invoiceId: invoice.id } });
    await prisma.invoice.delete({ where: { id: invoice.id } });
    await prisma.product.delete({ where: { id: product.id } });
    await prisma.businessProfile.update({
      where: { id: business.id },
      data: { invoiceNextNumber: initialNextNumber },
    });
  }
});

test('Smart Invoice Search resolves exact, lowercase, prefix-typo, pure digits, and returns nearest matches for non-existent queries', async () => {
  let existingInv = await prisma.invoice.findFirst();
  if (!existingInv) {
    existingInv = await prisma.invoice.create({
      data: {
        invoiceNumber: 'CA-1001',
        customerName: 'Test Walk-in',
        subtotal: 1000,
        grandTotal: 1000,
      },
    });
  }
  const targetNum = existingInv.invoiceNumber;
  const digitsOnly = targetNum.replace(/\D/g, '');
  const prefix = targetNum.split('-')[0] || 'CA';

  const posRouter = require('../src/routes/pos.routes');
  const route = posRouter.stack.find((s) => s.route && s.route.path === '/invoices/:id');
  assert.ok(route, 'GET /invoices/:id route handler must exist');
  const handler = route.route.stack[0].handle;

  const callHandler = (id) =>
    new Promise((resolve) => {
      let statusCode = 200;
      const req = { params: { id } };
      const res = {
        status(code) {
          statusCode = code;
          return this;
        },
        json(data) {
          resolve({ status: statusCode, body: data });
        },
      };
      handler(req, res);
    });

  // 1. Exact match lookup
  const resExact = await callHandler(targetNum);
  assert.equal(resExact.status, 200);
  assert.equal(resExact.body.invoice.invoiceNumber, targetNum);

  // 2. Lowercase match lookup (e.g. ca-1001)
  const resLower = await callHandler(targetNum.toLowerCase());
  assert.equal(resLower.status, 200);
  assert.equal(resLower.body.invoice.invoiceNumber, targetNum);

  // 3. Typo with missing 'A' (e.g. C-1001)
  const resTypo = await callHandler(`${prefix.charAt(0)}-${digitsOnly}`);
  assert.equal(resTypo.status, 200);
  assert.equal(resTypo.body.invoice.invoiceNumber, targetNum);

  // 4. Pure digits lookup (e.g. 1001)
  const resDigits = await callHandler(digitsOnly);
  assert.equal(resDigits.status, 200);
  assert.equal(resDigits.body.invoice.invoiceNumber, targetNum);

  // 5. Typo with missing 'A' for second invoice if present
  const allInvs = await prisma.invoice.findMany({ take: 2 });
  if (allInvs.length > 1) {
    const secondNum = allInvs[1].invoiceNumber;
    const secondDigits = secondNum.replace(/\D/g, '');
    const resTypoSecond = await callHandler(`C-${secondDigits}`);
    assert.equal(resTypoSecond.status, 200);
    assert.equal(resTypoSecond.body.invoice.invoiceNumber, secondNum);
  }

  // 6. Non-existent query (9999) -> Must return 404 with nearest matches sorted by proximity!
  const resNearest = await callHandler('9999');
  assert.equal(resNearest.status, 404);
  assert.ok(resNearest.body.nearestMatches && resNearest.body.nearestMatches.length > 0);
  assert.ok(resNearest.body.nearestMatches[0].distance < 9000);
});

test('Strict Return Quantity Limits - strictly prevents duplicate and excess returns of same items', async () => {
  const posRouter = require('../src/routes/pos.routes');
  const returnRoute = posRouter.stack.find((s) => s.route && s.route.path === '/returns');
  assert.ok(returnRoute, 'POST /returns route handler must exist');
  const returnHandler = returnRoute.route.stack[returnRoute.route.stack.length - 1].handle;

  // Create isolated product and invoice
  const product = await prisma.product.create({
    data: {
      name: 'Test Return Protection Vase',
      sku: `VASE-${Date.now()}`,
      barcode: `890${Date.now().toString().slice(-10)}`,
      sellingPrice: 1000,
      purchasePrice: 600,
      mrp: 1200,
      currentStock: 10,
    },
  });

  const invoice = await prisma.invoice.create({
    data: {
      invoiceNumber: `TEST-INV-${Date.now()}`,
      customerName: 'Return Tester',
      subtotal: 2000,
      grandTotal: 2000,
      paidAmount: 2000,
      balanceAmount: 0,
      paymentStatus: 'PAID',
      paymentMethod: 'CASH',
      items: {
        create: [
          {
            productId: product.id,
            productName: product.name,
            sku: product.sku,
            hsnCode: '9701',
            quantity: 2, // 2 units sold
            unitPrice: 1000,
            mrp: 1200,
            taxRate: 18,
            taxableAmount: 1694.92,
            totalAmount: 2000,
          },
        ],
      },
    },
  });

  const callReturn = (body) =>
    new Promise((resolve) => {
      let statusCode = 200;
      const req = {
        body,
        user: { name: 'Admin Tester', role: 'ADMIN' },
        logAudit: () => {},
      };
      const res = {
        status(code) {
          statusCode = code;
          return this;
        },
        json(data) {
          resolve({ status: statusCode, body: data });
        },
      };
      returnHandler(req, res);
    });

  try {
    // 1. First return: Return 1 unit (allowed, 1 remaining)
    const ret1 = await callReturn({
      invoiceId: invoice.id,
      reason: 'Exchange 1 unit',
      refundMethod: 'CASH',
      items: [{ productId: product.id, quantity: 1, refundAmount: 1000, condition: 'RESTOCKABLE' }],
    });
    assert.equal(ret1.status, 201);
    const prodAfterRet1 = await prisma.product.findUnique({ where: { id: product.id } });
    assert.equal(prodAfterRet1.currentStock, 11); // Initial 10 + 1 restocked

    // 2. Second return: Try returning 2 units (must FAIL because only 1 unit is remaining)
    const ret2 = await callReturn({
      invoiceId: invoice.id,
      reason: 'Greedy return 2 units',
      refundMethod: 'CASH',
      items: [{ productId: product.id, quantity: 2, refundAmount: 2000, condition: 'RESTOCKABLE' }],
    });
    assert.equal(ret2.status, 400);
    assert.match(ret2.body.error, /Maximum returnable is 1/i);

    // 3. Third return: Return the remaining 1 unit (allowed, now 0 remaining)
    const ret3 = await callReturn({
      invoiceId: invoice.id,
      reason: 'Exchange remaining 1 unit',
      refundMethod: 'CASH',
      items: [{ productId: product.id, quantity: 1, refundAmount: 1000, condition: 'RESTOCKABLE' }],
    });
    assert.equal(ret3.status, 201);
    const prodAfterRet3 = await prisma.product.findUnique({ where: { id: product.id } });
    assert.equal(prodAfterRet3.currentStock, 12); // Initial 10 + 2 restocked

    // 4. Fourth return: Try returning 1 unit AGAIN (must FAIL because completely returned!)
    const ret4 = await callReturn({
      invoiceId: invoice.id,
      reason: 'Duplicate return again',
      refundMethod: 'CASH',
      items: [{ productId: product.id, quantity: 1, refundAmount: 1000, condition: 'RESTOCKABLE' }],
    });
    assert.equal(ret4.status, 400);
    assert.match(ret4.body.error, /already been completely returned/i);

    // Verify stock has not changed from 12
    const finalProd = await prisma.product.findUnique({ where: { id: product.id } });
    assert.equal(finalProd.currentStock, 12);
  } finally {
    // Cleanup
    await prisma.stockMovement.deleteMany({ where: { productId: product.id } });
    await prisma.salesReturnItem.deleteMany({ where: { productId: product.id } });
    await prisma.salesReturn.deleteMany({ where: { invoiceId: invoice.id } });
    await prisma.payment.deleteMany({ where: { invoiceId: invoice.id } });
    await prisma.invoiceItem.deleteMany({ where: { invoiceId: invoice.id } });
    await prisma.invoice.delete({ where: { id: invoice.id } });
    await prisma.product.delete({ where: { id: product.id } });
  }
});

test('DELETE /api/pos/invoices/:id - permanently deletes invoice, restores stock, and rolls back sequence for most recent bill', async () => {
  const posRouter = require('../src/routes/pos.routes');
  const deleteRoute = posRouter.stack.find((s) => s.route && s.route.path === '/invoices/:id' && s.route.methods.delete);
  assert.ok(deleteRoute, 'DELETE /invoices/:id route handler must exist');
  const deleteHandler = deleteRoute.route.stack[deleteRoute.route.stack.length - 1].handle;

  const business = await prisma.businessProfile.findFirst();
  const originalNextNumber = business.invoiceNextNumber;

  // Create isolated test product
  const product = await prisma.product.create({
    data: {
      name: 'Test Deletion Painting',
      sku: `PAINT-${Date.now()}`,
      barcode: `890${Date.now().toString().slice(-10)}`,
      sellingPrice: 3000,
      purchasePrice: 1500,
      mrp: 3500,
      currentStock: 5,
    },
  });

  // Create an invoice simulating the most recent bill
  const simulatedBillNum = originalNextNumber;
  const invNumber = `${business.invoicePrefix}${simulatedBillNum}`;

  // Advance business next number to simulatedBillNum + 1 (simulating next bill would be billNum + 1)
  await prisma.businessProfile.update({
    where: { id: business.id },
    data: { invoiceNextNumber: simulatedBillNum + 1 },
  });

  const invoice = await prisma.invoice.create({
    data: {
      invoiceNumber: invNumber,
      customerName: 'Sequence Rollback Customer',
      subtotal: 3000,
      grandTotal: 3000,
      paidAmount: 3000,
      balanceAmount: 0,
      paymentStatus: 'PAID',
      paymentMethod: 'CASH',
      items: {
        create: [
          {
            productId: product.id,
            productName: product.name,
            sku: product.sku,
            hsnCode: '9701',
            quantity: 2,
            unitPrice: 1500,
            mrp: 1800,
            taxRate: 18,
            taxableAmount: 2542.37,
            totalAmount: 3000,
          },
        ],
      },
      payments: {
        create: [
          {
            type: 'RECEIPT',
            paymentMethod: 'CASH',
            amount: 3000,
          },
        ],
      },
    },
  });

  const callDelete = (id) =>
    new Promise((resolve) => {
      let statusCode = 200;
      const req = {
        params: { id },
        user: { name: 'Admin Tester', role: 'ADMIN' },
        logAudit: () => {},
      };
      const res = {
        status(code) {
          statusCode = code;
          return this;
        },
        json(data) {
          resolve({ status: statusCode, body: data });
        },
      };
      deleteHandler(req, res);
    });

  try {
    // Current stock is 5.
    // Deleting the invoice should permanently delete it, restore 2 units to stock (5 + 2 = 7),
    // and roll back invoiceNextNumber to simulatedBillNum!
    const delRes = await callDelete(invoice.id);
    assert.equal(delRes.status, 200);
    assert.equal(delRes.body.success, true);
    assert.equal(delRes.body.deletedInvoiceNumber, invNumber);
    assert.equal(delRes.body.nextInvoiceNumber, simulatedBillNum);

    // Verify invoice is completely deleted
    const checkInvoice = await prisma.invoice.findUnique({ where: { id: invoice.id } });
    assert.equal(checkInvoice, null);

    // Verify stock was restored from 5 to 7
    const checkProduct = await prisma.product.findUnique({ where: { id: product.id } });
    assert.equal(checkProduct.currentStock, 7);

    // Verify businessProfile next invoice number rolled back to simulatedBillNum!
    const checkProfile = await prisma.businessProfile.findFirst();
    assert.equal(checkProfile.invoiceNextNumber, simulatedBillNum);
  } finally {
    // Cleanup
    await prisma.stockMovement.deleteMany({ where: { productId: product.id } });
    await prisma.product.delete({ where: { id: product.id } }).catch(() => {});
    await prisma.businessProfile.update({
      where: { id: business.id },
      data: { invoiceNextNumber: originalNextNumber },
    });
  }
});

test('PUT /api/pos/invoices/:id - edits bill items, reconciles net stock delta, payments, and customer balance', async () => {
  const posRouter = require('../src/routes/pos.routes');
  const editRoute = posRouter.stack.find((s) => s.route && s.route.path === '/invoices/:id' && s.route.methods.put);
  assert.ok(editRoute, 'PUT /invoices/:id route handler must exist');
  const editHandler = editRoute.route.stack[editRoute.route.stack.length - 1].handle;

  const stamp = Date.now();
  const business = await prisma.businessProfile.findFirst();
  const customerA = await prisma.customer.create({
    data: { name: `Edit Cust A ${stamp}`, mobile: `999${String(stamp).slice(-7)}`, currentBalance: 500 },
  });
  const customerB = await prisma.customer.create({
    data: { name: `Edit Cust B ${stamp}`, mobile: `888${String(stamp).slice(-7)}`, currentBalance: 0 },
  });
  const prod1 = await prisma.product.create({
    data: {
      name: `Edit Lamp ${stamp}`,
      sku: `SP-ED1-${stamp}`,
      barcode: `8908011${String(stamp).slice(-6)}`,
      sellingPrice: 1000,
      purchasePrice: 500,
      mrp: 1000,
      currentStock: 8, // 10 - 2 already sold on original bill
    },
  });
  const prod2 = await prisma.product.create({
    data: {
      name: `Edit Vase ${stamp}`,
      sku: `SP-ED2-${stamp}`,
      barcode: `8908022${String(stamp).slice(-6)}`,
      sellingPrice: 500,
      purchasePrice: 250,
      mrp: 500,
      currentStock: 10,
    },
  });

  // Original invoice: Cust A bought 2 x prod1 (2000), paid 1500, balance 500
  const invoice = await prisma.invoice.create({
    data: {
      invoiceNumber: `CA-EDIT-${stamp}`,
      customerId: customerA.id,
      customerName: customerA.name,
      customerMobile: customerA.mobile,
      subtotal: 2000,
      grandTotal: 2000,
      paidAmount: 1500,
      balanceAmount: 500,
      paymentStatus: 'PARTIAL',
      paymentMethod: 'CASH',
      items: {
        create: [
          {
            productId: prod1.id,
            productName: prod1.name,
            sku: prod1.sku,
            hsnCode: '9701',
            quantity: 2,
            unitPrice: 1000,
            mrp: 1000,
            taxRate: 0,
            taxableAmount: 2000,
            totalAmount: 2000,
          },
        ],
      },
      payments: {
        create: [{ customerId: customerA.id, type: 'RECEIPT', paymentMethod: 'CASH', amount: 1500 }],
      },
    },
  });

  const callEdit = (id, body) =>
    new Promise((resolve) => {
      let statusCode = 200;
      const req = {
        params: { id },
        body,
        user: { name: 'Admin Tester', role: 'ADMIN' },
        logAudit: () => {},
      };
      const res = {
        status(code) {
          statusCode = code;
          return this;
        },
        json(data) {
          resolve({ status: statusCode, body: data });
        },
      };
      editHandler(req, res);
    });

  try {
    // Edit bill: switch customer to B, reduce prod1 qty 2 -> 1 (restores 1), add 3 x prod2 (deducts 3)
    // New grandTotal = 1*1000 + 3*500 = 2500; paidAmount = 2000 -> balanceAmount = 500
    const editRes = await callEdit(invoice.id, {
      customerId: customerB.id,
      customerName: customerB.name,
      customerMobile: customerB.mobile,
      customerStateCode: business?.stateCode || '24',
      items: [
        { productId: prod1.id, productName: prod1.name, sku: prod1.sku, quantity: 1, unitPrice: 1000, mrp: 1000, gstRate: 0 },
        { productId: prod2.id, productName: prod2.name, sku: prod2.sku, quantity: 3, unitPrice: 500, mrp: 500, gstRate: 0 },
      ],
      paymentMethod: 'UPI',
      paidAmount: 2000,
      invoiceDiscount: 0,
    });

    assert.equal(editRes.status, 200);
    assert.equal(editRes.body.success, true);
    assert.equal(editRes.body.invoice.invoiceNumber, `CA-EDIT-${stamp}`);
    assert.equal(editRes.body.invoice.grandTotal, 2500);
    assert.equal(editRes.body.invoice.paidAmount, 2000);
    assert.equal(editRes.body.invoice.balanceAmount, 500);
    assert.equal(editRes.body.invoice.paymentStatus, 'PARTIAL');
    assert.equal(editRes.body.invoice.paymentMethod, 'UPI');
    assert.equal(editRes.body.invoice.items.length, 2);

    // Stock checks: prod1 restored +1 (8 -> 9), prod2 deducted -3 (10 -> 7)
    const p1After = await prisma.product.findUnique({ where: { id: prod1.id } });
    const p2After = await prisma.product.findUnique({ where: { id: prod2.id } });
    assert.equal(p1After.currentStock, 9);
    assert.equal(p2After.currentStock, 7);

    // Customer balance checks: customerA decremented 500 -> 0, customerB incremented +500
    const custAAfter = await prisma.customer.findUnique({ where: { id: customerA.id } });
    const custBAfter = await prisma.customer.findUnique({ where: { id: customerB.id } });
    assert.equal(custAAfter.currentBalance, 0);
    assert.equal(custBAfter.currentBalance, 500);
  } finally {
    await prisma.stockMovement.deleteMany({ where: { productId: { in: [prod1.id, prod2.id] } } });
    await prisma.payment.deleteMany({ where: { invoiceId: invoice.id } });
    await prisma.invoiceItem.deleteMany({ where: { invoiceId: invoice.id } });
    await prisma.invoice.delete({ where: { id: invoice.id } }).catch(() => {});
    await prisma.product.deleteMany({ where: { id: { in: [prod1.id, prod2.id] } } });
    await prisma.customer.deleteMany({ where: { id: { in: [customerA.id, customerB.id] } } });
  }
});

test('GET /api/pos/missing-invoice-numbers and POST /checkout customInvoiceNumber fill deleted bill gaps without incrementing sequence', async () => {
  const posRouter = require('../src/routes/pos.routes');
  const missingRoute = posRouter.stack.find((s) => s.route && s.route.path === '/missing-invoice-numbers' && s.route.methods.get);
  const checkoutRoute = posRouter.stack.find((s) => s.route && s.route.path === '/checkout' && s.route.methods.post);
  assert.ok(missingRoute && checkoutRoute);

  const missingHandler = missingRoute.route.stack[missingRoute.route.stack.length - 1].handle;
  const checkoutHandler = checkoutRoute.route.stack[checkoutRoute.route.stack.length - 1].handle;

  const business = await prisma.businessProfile.findFirst();
  const originalNext = business.invoiceNextNumber;
  const prefix = business.invoicePrefix || 'CA-';
  const gapBase = originalNext + 100;
  const numA = `${prefix}${gapBase}`;
  const numGap = `${prefix}${gapBase + 1}`;
  const numC = `${prefix}${gapBase + 2}`;

  const prod = await prisma.product.create({
    data: {
      name: `Gap Bill Prod ${Date.now()}`,
      sku: `SP-GAP-${Date.now()}`,
      barcode: `8908033${String(Date.now()).slice(-6)}`,
      sellingPrice: 500,
      purchasePrice: 200,
      mrp: 500,
      currentStock: 10,
    },
  });

  // Create numA and numC, leaving numGap missing while next sequence is gapBase + 3
  const invA = await prisma.invoice.create({
    data: { invoiceNumber: numA, customerName: 'Gap A', subtotal: 500, grandTotal: 500, paidAmount: 500, balanceAmount: 0 },
  });
  const invC = await prisma.invoice.create({
    data: { invoiceNumber: numC, customerName: 'Gap C', subtotal: 500, grandTotal: 500, paidAmount: 500, balanceAmount: 0 },
  });
  await prisma.businessProfile.update({
    where: { id: business.id },
    data: { invoiceNextNumber: gapBase + 3 },
  });

  const invoke = (handler, body = {}) =>
    new Promise((resolve) => {
      let statusCode = 200;
      const req = { body, params: {}, query: {}, user: { name: 'Admin', role: 'ADMIN' }, logAudit: () => {} };
      const res = {
        status(code) { statusCode = code; return this; },
        json(data) { resolve({ status: statusCode, body: data }); },
      };
      handler(req, res);
    });

  let createdGapInvId = null;
  try {
    const missingRes = await invoke(missingHandler);
    assert.equal(missingRes.status, 200);
    assert.ok(missingRes.body.missingNumbers.some((m) => m.invoiceNumber === numGap));

    const checkoutRes = await invoke(checkoutHandler, {
      customerName: 'Recreated Gap Customer',
      items: [{ productId: prod.id, productName: prod.name, sku: prod.sku, quantity: 1, unitPrice: 500, mrp: 500, gstRate: 0 }],
      paymentMethod: 'CASH',
      paidAmount: 500,
      customInvoiceNumber: numGap,
    });
    assert.equal(checkoutRes.status, 201);
    assert.equal(checkoutRes.body.invoice.invoiceNumber, numGap);
    createdGapInvId = checkoutRes.body.invoice.id;

    // Sequence must remain gapBase + 3 (did not skip forward)
    const bizAfter = await prisma.businessProfile.findFirst();
    assert.equal(bizAfter.invoiceNextNumber, gapBase + 3);

    // Duplicate bill number must be rejected with 409
    const dupRes = await invoke(checkoutHandler, {
      customerName: 'Duplicate Check',
      items: [{ productId: prod.id, productName: prod.name, sku: prod.sku, quantity: 1, unitPrice: 500, mrp: 500, gstRate: 0 }],
      customInvoiceNumber: numA,
    });
    assert.equal(dupRes.status, 409);
  } finally {
    await prisma.stockMovement.deleteMany({ where: { productId: prod.id } });
    if (createdGapInvId) {
      await prisma.payment.deleteMany({ where: { invoiceId: createdGapInvId } });
      await prisma.invoiceItem.deleteMany({ where: { invoiceId: createdGapInvId } });
      await prisma.invoice.delete({ where: { id: createdGapInvId } }).catch(() => {});
    }
    await prisma.invoice.deleteMany({ where: { id: { in: [invA.id, invC.id] } } });
    await prisma.product.delete({ where: { id: prod.id } }).catch(() => {});
    await prisma.businessProfile.update({
      where: { id: business.id },
      data: { invoiceNextNumber: originalNext },
    });
  }
});
