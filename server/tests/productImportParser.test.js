const test = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');

const INVOICE_AND_PRODUCTS_CSV = `COMMERCIAL  INVOICE,,,,,,,,,,,,
1.Seller,,,,,,,,8.Invoice  No.  and Date:,,,,
,,,,,,,,,,,,
,,,,,,,,9.Buyer(if other than consignee),,,,
,,,,,,,,,,,,
,,,,,,,,   SAME AS CONSIGNEE,,,,
2.Consignee,2.Consignee,,,,,,,,,,,
,"SHOP 21 INC D/B/A MISS21 IMPORTS,INC",,,,,,,,,,,
,1239 BROADWAY 2ND FL,,,,,,,10.Other references,,,,
,"NEW YORK,NY 10001 U.S.A",,,,,,,,,,,
,TEL: 212-453-5848               FAX:212-453-5846   ,,,,,,,,,,,
3.Notify Party,,,,,,,,,,,,
,SAME AS CONSIGNEE,,,,,,,11.Terms of delivery and payment ,,,,
4. Departure date,,,,,,,,,,,,
,,,,,,,,,,,,
5. VESSEL/FLIGHT : LCL,5. VESSEL/FLIGHT:,,,,,,,F.O.B NINGBO,,,,
"6. From : SHANGHAI, CHINA",6. From :,,,,,,,,,,,
7. TO: NEW YORK. U.S.A,7. TO: NEW YORK. U.S.A,,,,,,,,,,,
12.Shipping marks ,12.Shipping marks ,,,,13.Description of goods,,,14.Quantity,,15.Unit price,,
,(FRONT),,,,,,,,,,,
,,,,,,,,,,,,
,,,,,,,,,,,,
,,,,,IMITATION JEWELRY,,,,,,,
,,,,,,,,,,,,
,,,,PI#,"MODEL NO(500#)
OR MISS21 MODEL#",DESCRIPTION,COMPOSITION,Q'TY,UNIT/PC,PRICE/PC,TOTAL,TOTAL
,MADE IN CHINA,,,,,,,,,,0,0
,,,,,,,,,,,0,0
,,,,,,,,,,,0,0
,,,,,,,,,,,0,0
,,,,,,,,,,,0,0
,,,,,,,,,,,0,0
,,,,,,,,,,,0,0
,TOTAL:,,,,,,,0,PCS,,0,0
PICTURE,ITEM,NAME,MRP,SELL,COST,,,,,
,BK-7481,SHP A760 BK-7481,2280,760,609,24,29,29,NaN,0.18
,BK-7482,SHP A1070 BK-7482,3210,1070,861,24,41,41,NaN,0.22
,BK-7483,SHP A730 BK-7483,2190,730,588,24,,28,NaN,0.14
,BK-7484,SHP A910 BK-7484,2730,910,735,24,35,35,NaN,0.28
,BK-7485,SHP A810 BK-7485,2430,810,651,24,31,31,NaN,0.29
,BK-7486,SHP A680 BK-7486,2040,680,546,24,26,26,NaN,0.3
,BK-7487,SHP A680 BK-7487,2040,680,546,24,26,26,NaN,0.3
,BK-7488,SHP A795 BK-7488,2385,795,651,12,31,31,NaN,0.12
,BK-7489,SHP A910 BK-7489,2730,910,735,12,35,35,NaN,0.18
,BK-7490,SHP A1170 BK-7490,3510,1170,945,12,45,45,NaN,0.29
,BK-7491,SHP A1015 BK-7491,3045,1015,819,12,,39,NaN,0.13
,BK-7492,SHP A1330 BK-7492,3990,1330,1071,12,51,51,NaN,0.17
,BK-7493,SHP A940 BK-7493,2820,940,756,24,36,36,NaN,0.24
,BK-7494,SHP A940 BK-7494,2820,940,756,24,,36,NaN,0.24
,BK-7495,SHP A425 BK-7495,1275,425,336,48,16,16,NaN,0.17
,BK-7496,SHP A680 BK-7496,2040,680,546,48,26,26,NaN,0.22
,BK-7497,SHP A1495 BK-7497,4485,1495,1218,12,58,58,NaN,0.2
,BK-7498,SHP A1770 BK-7498,5310,1770,1428,12,68,68,NaN,0.29
,BK-7499,SHP A990 BK-7499,2970,990,798,12,38,38,NaN,0.17
,BK-7500,SHP A1015 BK-7500,3045,1015,819,12,39,39,NaN,0.2
,BK-7501,SHP A680 BK-7501,2040,680,546,24,26,26,NaN,0.23
,BK-7502,SHP A1350 BK-7502,4050,1350,1092,12,52,52,NaN,0.2
,BK-7503,SHP A710 BK-7503,2130,710,567,48,27,27,NaN,0.24
,BK-7504,SHP A1070 BK-7504,3210,1070,861,48,41,41,NaN,0.28
,BK-7505,SHP A910 BK-7505,2730,910,735,24,35,35,NaN,0.19
TOTAL:,,,,,,,pcs,,NaN,5.4700000000000024
,,,,,,,pcs,,,`;

test('Product Import Parser skips Commercial Invoice header block and parses all 25 products', async () => {
  const { parseWorkbookBestSheet } = await import('../../src/utils/productImportParser.js');
  const wb = XLSX.read(INVOICE_AND_PRODUCTS_CSV, { type: 'string' });
  const result = parseWorkbookBestSheet(wb, 'PPP (1).xlsx');

  assert.equal(result.items.length, 25);
  assert.equal(result.items[0].name, 'SHP A760 BK-7481');
  assert.equal(result.items[0].sku, 'SP-BK7481-A760');
  assert.equal(result.items[0].purchasePrice, 609);
  assert.equal(result.items[0].mrp, 2280);
  assert.equal(result.items[24].name, 'SHP A910 BK-7505');
  assert.equal(result.items[24].purchasePrice, 735);
});

test('Product Import Parser auto-selects catalog sheet in multi-sheet workbook', async () => {
  const { parseWorkbookBestSheet } = await import('../../src/utils/productImportParser.js');
  const wb = XLSX.utils.book_new();

  const invoiceRows = [
    ['COMMERCIAL INVOICE'],
    ['12.Shipping marks', '', '13.Description of goods', '14.Quantity', '15.Unit price'],
    ['', '', 'IMITATION JEWELRY', '', ''],
    ['', 'PI#', 'MODEL NO(500#) OR MISS21 MODEL#', '', ''],
  ];
  const productRows = [
    ['PICTURE', 'ITEM', 'NAME', 'MRP', 'SELL', 'COST'],
    ['', 'BK-7481', 'SHP A760 BK-7481', 2280, 760, 609],
    ['', 'BK-7482', 'SHP A1070 BK-7482', 3210, 1070, 861],
  ];

  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(invoiceRows), 'Invoice');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(productRows), 'Catalog');

  const result = parseWorkbookBestSheet(wb, 'multi.xlsx');
  assert.equal(result.sheetName, 'Catalog');
  assert.deepEqual(result.sheetNames, ['Invoice', 'Catalog']);
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].name, 'SHP A760 BK-7481');
  assert.equal(result.items[1].mrp, 3210);
});

test('Product Import Parser preserves Item-only exports without Name column', async () => {
  const { parseProductRows } = await import('../../src/utils/productImportParser.js');
  const rows = [
    ['Item', 'Group', 'Cost', 'MRP', 'Qty'],
    ['WC-64 WALL CLOCK A2350', 'WALL CLOCK', 950, 2350, 4],
  ];
  const { items } = parseProductRows(rows, 'tally.xlsx');
  assert.equal(items.length, 1);
  assert.equal(items[0].name, 'WC-64 WALL CLOCK A2350');
  assert.equal(items[0].category, 'WALL CLOCK');
  assert.equal(items[0].mrp, 2350);
  assert.equal(items[0].currentStock, 4);
});
