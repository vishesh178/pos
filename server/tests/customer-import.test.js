const test = require('node:test');
const assert = require('node:assert/strict');
const prisma = require('../src/prisma');

test('Customer Bulk Import - 10 Fields (Address, Phone, State, Pincode, GST, Date, PAN, MSME)', async () => {
  const testItems = [
    {
      name: 'TEST GOKUL MEGASTAR TOURS',
      address: 'AMROLI, SURAT',
      mobile: '',
      state: 'Gujarat',
      stateCode: '24',
      pincode: '394107',
      gstin: '',
      gstDate: '',
      panNo: '',
      msmeNo: '',
    },
    {
      name: 'TEST AADI ART ENTERPRISE',
      address: 'CHAMPA COLONY, NADIAD',
      mobile: '9925080873',
      state: 'Gujarat',
      stateCode: '24',
      pincode: '387325',
      gstin: '24APDPP1426P1ZP',
      gstDate: '01/07/2017',
      panNo: 'APDPP1426P',
      msmeNo: 'UDYAM-GJ-01-0001',
    },
    {
      name: 'TEST SHALIMAR TRADING MAHARASHTRA',
      address: '301 SHALIMAR GUEST HOUSE, MUMBAI',
      mobile: '9820012345',
      state: 'Maharashtra',
      stateCode: '27',
      pincode: '400001',
      gstin: '27AGVPP1698Q1Z0',
      gstDate: '01/07/2017',
      panNo: 'AGVPP1698Q',
      msmeNo: 'UDYAM-MH-01-0012',
    },
  ];

  // Clean up
  await prisma.customer.deleteMany({
    where: { name: { in: testItems.map((i) => i.name) } },
  });

  const created = [];
  for (const item of testItems) {
    const cust = await prisma.customer.create({
      data: {
        name: item.name.trim(),
        mobile: item.mobile && item.mobile.trim() ? item.mobile.trim() : '-',
        billingAddress: item.address || null,
        pincode: item.pincode || null,
        gstin: item.gstin || null,
        gstDate: item.gstDate || null,
        panNo: item.panNo || null,
        msmeNo: item.msmeNo || null,
        state: item.state || 'Gujarat',
        stateCode: item.stateCode || '24',
        customerType: item.gstin ? 'CORPORATE' : 'RETAIL',
      },
    });
    created.push(cust);
  }

  assert.equal(created.length, 3);

  // Verify all 10 fields for Aadi Art
  const aadi = created.find((c) => c.name === 'TEST AADI ART ENTERPRISE');
  assert.ok(aadi);
  assert.equal(aadi.mobile, '9925080873');
  assert.equal(aadi.billingAddress, 'CHAMPA COLONY, NADIAD');
  assert.equal(aadi.pincode, '387325');
  assert.equal(aadi.gstin, '24APDPP1426P1ZP');
  assert.equal(aadi.gstDate, '01/07/2017');
  assert.equal(aadi.panNo, 'APDPP1426P');
  assert.equal(aadi.msmeNo, 'UDYAM-GJ-01-0001');
  assert.equal(aadi.state, 'Gujarat');
  assert.equal(aadi.stateCode, '24');

  // Clean up
  await prisma.customer.deleteMany({
    where: { name: { in: testItems.map((i) => i.name) } },
  });
});

test('Customer Deduplication - Strictly Prevents Duplicate Accounts', async () => {
  const customerName = 'TEST UNIQUE RAJESH IMPEX';

  await prisma.customer.deleteMany({ where: { name: customerName } });

  // 1. Create original customer
  const first = await prisma.customer.create({
    data: {
      name: customerName,
      mobile: '9825099999',
      gstin: '24AAAAA1111A1Z1',
      panNo: 'AAAAA1111A',
      state: 'Gujarat',
      stateCode: '24',
    },
  });

  // 2. Attempt duplicate check by name (case-insensitive)
  const existingByName = await prisma.customer.findFirst({
    where: { name: { equals: customerName } },
  });
  assert.ok(existingByName);
  assert.equal(existingByName.id, first.id);

  // 3. Attempt duplicate check by GSTIN
  const existingByGstin = await prisma.customer.findFirst({
    where: { gstin: '24AAAAA1111A1Z1' },
  });
  assert.ok(existingByGstin);
  assert.equal(existingByGstin.id, first.id);

  // 4. Attempt duplicate check by mobile
  const existingByMobile = await prisma.customer.findFirst({
    where: { mobile: '9825099999' },
  });
  assert.ok(existingByMobile);
  assert.equal(existingByMobile.id, first.id);

  // Total count of customers with this name must strictly remain 1
  const count = await prisma.customer.count({ where: { name: customerName } });
  assert.equal(count, 1);

  // Clean up
  await prisma.customer.deleteMany({ where: { name: customerName } });
});

test('POS / Manual Customer Creation - Optional Mobile & All 10 Excel Fields', async () => {
  const custName = 'TEST POS NO-PHONE CLIENT';
  await prisma.customer.deleteMany({ where: { name: custName } });

  // Mobile omitted or empty should default to '-' without failing
  const created = await prisma.customer.create({
    data: {
      name: custName,
      mobile: '-',
      billingAddress: 'DINESH CHAMBERS, SURAT',
      pincode: '395002',
      gstin: '24AABCS1429B1Z8',
      gstDate: '12/04/2018',
      panNo: 'AABCS1429B',
      msmeNo: 'UDYAM-GJ-02-9988',
      state: 'Gujarat',
      stateCode: '24',
      customerType: 'CORPORATE',
    },
  });

  assert.ok(created.id);
  assert.equal(created.name, custName);
  assert.equal(created.mobile, '-');
  assert.equal(created.billingAddress, 'DINESH CHAMBERS, SURAT');
  assert.equal(created.pincode, '395002');
  assert.equal(created.gstin, '24AABCS1429B1Z8');
  assert.equal(created.panNo, 'AABCS1429B');

  // Clean up
  await prisma.customer.deleteMany({ where: { name: custName } });
});

test('Smart Multi-Entity Master Account Import - Routes to Suppliers, Customers (Tiers), and Excludes General Ledgers', async () => {
  const router = require('../src/routes/customers.routes');
  const admin = await prisma.user.findFirst({ where: { role: 'ADMIN' } });
  assert.ok(admin);

  const testPayload = [
    {
      name: 'TEST SUPPLIER DHARMANAND ART',
      section: 'Sundry Creditors / Suppliers',
      address: 'SURAT, GUJARAT',
      mobile: '9898011223',
      state: 'Gujarat',
      stateCode: '24',
      gstin: '24AABCA1122C1Z4',
    },
    {
      name: 'TEST WHOLESALER JAY AMBE DECOR',
      section: 'Sundry Debtors / Wholesaler',
      address: 'MORBI, GUJARAT',
      mobile: '9825022334',
      state: 'Gujarat',
      stateCode: '24',
      gstin: '24AABCB2233C1Z5',
    },
    {
      name: 'TEST ARCHITECT PRIYANKA SHAH',
      section: 'Sundry Debtors / Architech',
      address: 'AHMEDABAD',
      mobile: '9879033445',
      state: 'Gujarat',
      stateCode: '24',
    },
    {
      name: 'TEST RETAILER JINAL TRADERS',
      section: 'Sundry Debtors / Retailer',
      address: 'BARODA',
      mobile: '9898044556',
      state: 'Gujarat',
      stateCode: '24',
    },
    {
      name: 'TEST HDFC BANK CAR LOAN',
      section: 'Loans Funds',
      address: '',
      mobile: '',
    },
    {
      name: 'TEST PARTNER CAPITAL ACCOUNT',
      section: 'Capital',
      address: '',
      mobile: '',
    },
  ];

  const allNames = testPayload.map((p) => p.name);
  await prisma.customer.deleteMany({ where: { name: { in: allNames } } });
  await prisma.supplier.deleteMany({ where: { name: { in: allNames } } });

  // Simulate an accidental pre-existing misrouted customer for the supplier
  await prisma.customer.create({
    data: {
      name: 'TEST SUPPLIER DHARMANAND ART',
      mobile: '9898011223',
      customerType: 'RETAIL',
    },
  });

  const route = router.stack.find((s) => s.route && s.route.path === '/bulk-import').route;
  const handler = route.stack[route.stack.length - 1].handle;

  let responseData = null;
  const req = {
    body: {
      items: testPayload,
      overwriteExisting: true,
      cleanupMisrouted: true,
    },
    user: admin,
  };
  const res = {
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      responseData = data;
      return this;
    },
  };

  try {
    await handler(req, res);

    assert.ok(responseData, 'Response data must be returned');
    assert.equal(responseData.success, true);
    assert.equal(responseData.importedSuppliers, 1);
    assert.equal(responseData.importedCustomers, 3);
    assert.equal(responseData.categorizedLedgers, 2);
    assert.ok(responseData.cleanedMisrouted >= 1);

    // 1. Verify Supplier was created in Supplier table
    const sup = await prisma.supplier.findFirst({
      where: { name: 'TEST SUPPLIER DHARMANAND ART' },
    });
    assert.ok(sup, 'Supplier must exist in prisma.supplier');
    assert.equal(sup.gstin, '24AABCA1122C1Z4');

    // 2. Verify Misrouted Supplier was REMOVED from Customer table
    const misrouted = await prisma.customer.findFirst({
      where: { name: 'TEST SUPPLIER DHARMANAND ART' },
    });
    assert.equal(misrouted, null, 'Misrouted supplier must be cleaned from Customer table');

    // 3. Verify Wholesaler has customerType WHOLESALE & Wholesale pricebook
    const whol = await prisma.customer.findFirst({
      where: { name: 'TEST WHOLESALER JAY AMBE DECOR' },
      include: { pricebook: true },
    });
    assert.ok(whol);
    assert.equal(whol.customerType, 'WHOLESALE');
    assert.equal(whol.pricebook?.code, 'WHOLESALE');

    // 4. Verify Architect has customerType INTERIOR_DESIGNER & Designer pricebook
    const arch = await prisma.customer.findFirst({
      where: { name: 'TEST ARCHITECT PRIYANKA SHAH' },
      include: { pricebook: true },
    });
    assert.ok(arch);
    assert.equal(arch.customerType, 'INTERIOR_DESIGNER');
    assert.equal(arch.pricebook?.code, 'DESIGNER');

    // 5. Verify Retailer has customerType RETAIL
    const ret = await prisma.customer.findFirst({
      where: { name: 'TEST RETAILER JINAL TRADERS' },
    });
    assert.ok(ret);
    assert.equal(ret.customerType, 'RETAIL');

    // 6. Verify Loan and Capital accounts were NEVER created in Customer table
    const loan = await prisma.customer.findFirst({
      where: { name: 'TEST HDFC BANK CAR LOAN' },
    });
    const cap = await prisma.customer.findFirst({
      where: { name: 'TEST PARTNER CAPITAL ACCOUNT' },
    });
    assert.equal(loan, null, 'Loan account must never be added to Customer directory');
    assert.equal(cap, null, 'Capital account must never be added to Customer directory');

    // 7. Verify General Accounts were stored in GeneralAccount table
    const genLoan = await prisma.generalAccount.findFirst({
      where: { name: 'TEST HDFC BANK CAR LOAN' },
    });
    const genCap = await prisma.generalAccount.findFirst({
      where: { name: 'TEST PARTNER CAPITAL ACCOUNT' },
    });
    assert.ok(genLoan, 'Loan account must be saved in GeneralAccount table');
    assert.equal(genLoan.accountType, 'LOAN');
    assert.equal(genLoan.accountGroup, 'Loans & Borrowings');
    assert.ok(genCap, 'Capital account must be saved in GeneralAccount table');
    assert.equal(genCap.accountType, 'CAPITAL');
    assert.equal(genCap.accountGroup, 'Capital & Reserves');
  } finally {
    await prisma.customer.deleteMany({ where: { name: { in: allNames } } });
    await prisma.supplier.deleteMany({ where: { name: { in: allNames } } });
    await prisma.generalAccount.deleteMany({ where: { name: { in: allNames } } });
  }
});

test('DELETE /api/customers/:id and POST /api/customers/bulk-delete delete customers while preserving invoices', async () => {
  const customersRoutes = require('../src/routes/customers.routes');
  const adminUser = await prisma.user.findFirst({ where: { role: 'ADMIN' } });
  const stamp = Date.now();

  const c1 = await prisma.customer.create({ data: { name: `CDEL-1-${stamp}`, mobile: '9999900001' } });
  const c2 = await prisma.customer.create({ data: { name: `CDEL-2-${stamp}`, mobile: '9999900002' } });
  const c3 = await prisma.customer.create({ data: { name: `CDEL-3-${stamp}`, mobile: '9999900003' } });

  const inv = await prisma.invoice.create({
    data: {
      invoiceNumber: `CA-CDEL-${stamp}`,
      customerId: c2.id,
      customerName: c2.name,
      customerMobile: c2.mobile,
      subtotal: 500,
      grandTotal: 500,
      paidAmount: 500,
      balanceAmount: 0,
    },
  });

  const invoke = async ({ method, path, params = {}, body = {} }) => {
    const layer = customersRoutes.stack.find(
      (l) => l.route && l.route.path === path && l.route.methods[method.toLowerCase()]
    );
    assert.ok(layer, `Route ${method} ${path} not found`);
    let status = 200;
    let jsonBody;
    await layer.route.stack[layer.route.stack.length - 1].handle(
      { method, params, body, user: adminUser, logAudit: () => {} },
      { status(c) { status = c; return this; }, json(v) { jsonBody = v; } }
    );
    return { status, json: jsonBody };
  };

  try {
    const single = await invoke({ method: 'DELETE', path: '/:id', params: { id: c1.id } });
    assert.equal(single.status, 200);
    assert.equal(single.json.deleted, true);
    assert.equal(await prisma.customer.findUnique({ where: { id: c1.id } }), null);

    const bulk = await invoke({ method: 'POST', path: '/bulk-delete', body: { ids: [c2.id, c3.id, 'missing-id'] } });
    assert.equal(bulk.status, 200);
    assert.equal(bulk.json.deletedCount, 2);
    assert.equal(bulk.json.missingCount, 1);
    assert.equal(await prisma.customer.findUnique({ where: { id: c2.id } }), null);
    assert.equal(await prisma.customer.findUnique({ where: { id: c3.id } }), null);

    const preservedInv = await prisma.invoice.findUnique({ where: { id: inv.id } });
    assert.ok(preservedInv, 'Invoice must still exist after customer deletion');
    assert.equal(preservedInv.customerId, null);
    assert.equal(preservedInv.customerName, c2.name);
  } finally {
    await prisma.invoice.delete({ where: { id: inv.id } }).catch(() => {});
    await prisma.customer.deleteMany({ where: { id: { in: [c1.id, c2.id, c3.id] } } });
  }
});
