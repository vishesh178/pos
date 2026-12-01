import * as XLSX from 'xlsx';

const DEPT_2_LETTER_MAP = {
  'SHOWPIC': 'SP', 'SHOWPIECE': 'SP', 'SHOWPIECES': 'SP', 'SCULPTURE': 'SP', 'STATUE': 'SP', 'IDOL': 'SP',
  'WALL CLOCK': 'WC', 'WALL CLOCKS': 'WC', 'CLOCK': 'WC',
  'WALL PIC': 'WP', 'WALL PICTURE': 'WP', 'WALL ART': 'WP', 'CANVAS': 'WP', 'PAINTING': 'WP', 'FRAME': 'WP',
  'FLOWER POT': 'FP', 'POT': 'FP', 'PLANTER': 'FP', 'VASE': 'FP',
  'FLOWER': 'FL', 'GRASS': 'FL', 'BONSAI': 'FL',
  'PLANT': 'PL', 'BAMBOO': 'PL', 'TREE': 'PL',
  'STONE': 'ST', 'PEBBLE': 'ST', 'CHIP': 'ST',
  'PHOTOFRAME': 'PF', 'PHOTO FRAME': 'PF',
  'NIGHTLAMP': 'NL', 'NIGHT LAMP': 'NL', 'LAMP': 'NL',
  'SWIMMING': 'SW', 'SWIM': 'SW',
  'RACKET': 'RC',
  'SCOOTER': 'SC',
  'SKETCHING': 'SK',
  'SCKETING': 'SK', 'SKATING': 'SK',
  'CRYSTAL FISH': 'CF',
  'THORMOS': 'TH', 'THERMOS': 'TH',
  'METAL STAND': 'MS',
  'SERVICES': 'SR', 'FITTING': 'SR', 'TRANSPORT': 'SR',
  'PACKING': 'PK', 'BOX': 'PK', 'TAPE': 'PK',
};

const VALID_DEPTS = new Set([
  'SP', 'WC', 'WP', 'FP', 'FL', 'PL', 'ST', 'PF', 'NL', 'SW', 'RC', 'SC', 'SK', 'CF', 'TH', 'MS', 'SR', 'PK', 'GN',
]);

export function isSmartSku(sku) {
  if (!sku || typeof sku !== 'string') return false;
  const parts = sku.trim().split('-');
  if (parts.length < 2) return false;
  return VALID_DEPTS.has(parts[0].toUpperCase());
}

export function generateSmartSku(productName = '', categoryName = '', fallbackId = '') {
  const name = String(productName || '').trim();
  const cat = String(categoryName || '').trim().toUpperCase();

  let dept = 'GN';
  for (const [k, v] of Object.entries(DEPT_2_LETTER_MAP)) {
    if (cat.includes(k) || name.toUpperCase().startsWith(k)) {
      dept = v;
      break;
    }
  }
  if (dept === 'GN') {
    if (/^SHP\b/i.test(name)) dept = 'SP';
    else if (/^WC\b/i.test(name)) dept = 'WC';
    else if (/^WP\b/i.test(name)) dept = 'WP';
    else if (/^FP\b/i.test(name)) dept = 'FP';
    else if (/^FL\b/i.test(name)) dept = 'FL';
    else if (/^PL\b/i.test(name)) dept = 'PL';
    else if (/^PF\b/i.test(name)) dept = 'PF';
    else if (/^NL\b/i.test(name)) dept = 'NL';
    else if (/^SW\b/i.test(name)) dept = 'SW';
    else if (/^RC\b/i.test(name)) dept = 'RC';
    else if (/^SC\b/i.test(name)) dept = 'SC';
  }

  const tierMatch = name.match(/\bA(\d{2,5})\b/i);
  const tier = tierMatch ? 'A' + tierMatch[1] : '';

  let code = '';
  const bkMatch = name.match(/BK\s*-\s*([A-Za-z0-9\-]+)/i);
  const compoundBk =
    name.match(/\b(BK[A-Za-z]{1,4}-\d+[A-Za-z]?)\b/i) ||
    name.match(/\b(BK\d+[A-Za-z]?)\b/i) ||
    name.match(/\b(BKSP\d+[A-Za-z]?)\b/i);

  if (bkMatch) {
    code = 'BK' + bkMatch[1].replace(/[^A-Za-z0-9]/g, '');
  } else if (compoundBk) {
    code = compoundBk[1].replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  } else {
    let cleanName = name;
    if (tier) {
      cleanName = cleanName.replace(new RegExp('\\b' + tier + '\\b', 'i'), ' ');
    }
    cleanName = cleanName.replace(new RegExp('^' + dept + '\\b', 'i'), ' ');

    const modelMatch =
      cleanName.match(/\b([A-Za-z]{1,4}[- ]?\d+[A-Za-z]?)\b/) ||
      cleanName.match(/\b(\d{4,6})\b/) ||
      cleanName.match(/\b([A-Z]-\d+)\b/);
    if (modelMatch) {
      code = modelMatch[1].replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    } else {
      const words = cleanName.replace(/[^A-Za-z0-9 ]/g, '').trim().split(/\s+/).filter(Boolean);
      if (words.length >= 2) {
        code = (words[0].substring(0, 3) + words[1].substring(0, 3)).toUpperCase();
      } else if (words.length === 1 && words[0]) {
        code = words[0].substring(0, 6).toUpperCase();
      } else {
        code = 'ITM' + (fallbackId || '001');
      }
    }
  }

  return tier ? `${dept}-${code}-${tier}` : `${dept}-${code}`;
}

function isIgnoredHeader(h) {
  return (
    h.includes('image file') ||
    h.includes('tot.image') ||
    h.includes('file size') ||
    h.includes('rack') ||
    h.includes('pallet') ||
    h.includes('packing') ||
    h === 'picture' ||
    h === 'photo' ||
    h === 'image' ||
    h === 'pic' ||
    h === 'img'
  );
}

function isDedicatedNameToken(h) {
  return (
    h.includes('product') ||
    (h.includes('name') && !h.includes('file')) ||
    h.includes('particular') ||
    h.includes('title') ||
    h.includes('desc') ||
    h.includes('article') ||
    h.includes('goods') ||
    h.includes('品名') ||
    h.includes('商品')
  );
}

function isSkuToken(h, hasDedicatedNameHeader) {
  if (h === 'item code' || h.includes('sku')) return true;
  if (h.includes('code') && !h.includes('main') && !h.includes('bar') && !h.includes('file')) return true;
  // When a table has both ITEM (e.g. BK-7481) and NAME (e.g. SHP A760 BK-7481), ITEM is the SKU/code.
  if (hasDedicatedNameHeader && /^(item(\s*(no|#|id))?|model(\s*(no|#))?|art(\s*no)?\.?)$/.test(h)) {
    return true;
  }
  return false;
}

function detectColumns(headers, subHeaders = []) {
  let colName = -1;
  let colCategory = -1;
  let colSku = -1;
  let colBarcode = -1;
  let colPurchase = -1;
  let colSelling = -1;
  let colMrp = -1;
  let colStock = -1;
  let colHsn = -1;
  let colGst = -1;

  const hasDedicatedNameHeader = headers.some((h) => h && !isIgnoredHeader(h) && isDedicatedNameToken(h));

  headers.forEach((h, idx) => {
    const subH = subHeaders[idx] || '';
    if (!h || isIgnoredHeader(h)) return;

    if (colSku === -1 && isSkuToken(h, hasDedicatedNameHeader)) {
      colSku = idx;
    } else if (colName === -1 && (isDedicatedNameToken(h) || h.includes('item'))) {
      colName = idx;
    } else if (colCategory === -1 && (h.includes('group') || h.includes('category') || h.includes('cat') || h.includes('type') || h.includes('department'))) {
      colCategory = idx;
    } else if (colBarcode === -1 && (h.includes('bar') || h.includes('ean') || h.includes('upc'))) {
      colBarcode = idx;
    } else if (colPurchase === -1 && (h.includes('cost') || h.includes('purchase') || h.includes('buy price'))) {
      colPurchase = idx;
    } else if (colMrp === -1 && (h.includes('mrp') || subH.includes('mrp'))) {
      colMrp = idx;
    } else if (colSelling === -1 && (h.includes('sale') || h.includes('sell') || h.includes('rate') || h === 'price' || (h.includes('price') && !h.includes('cost')) || subH.includes('mrp'))) {
      colSelling = idx;
    } else if (colStock === -1 && (h.includes('quntity') || h.includes('stock') || h.includes('closing') || h.includes('qty') || h.includes('quantity') || h.includes('balance') || h.includes('count'))) {
      colStock = idx;
    } else if (colHsn === -1 && (h.includes('hsn') || h.includes('sac'))) {
      colHsn = idx;
    } else if (colGst === -1 && (h.includes('gst') || h.includes('tax'))) {
      colGst = idx;
    }
  });

  return { colName, colCategory, colSku, colBarcode, colPurchase, colSelling, colMrp, colStock, colHsn, colGst };
}

function parseNumericCell(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  const cleaned = String(val || '').replace(/[^0-9.-]+/g, '');
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

const EXACT_CATALOG_TOKENS = new Set([
  'name', 'product name', 'item', 'sku', 'item code', 'mrp', 'sell', 'selling price',
  'sale price', 'cost', 'purchase price', 'stock', 'current stock', 'qty', 'quantity',
  'category', 'barcode', 'picture', 'photo',
]);

function scoreHeaderCandidate(rows, rowIndex, headers, cols) {
  let score = 0;
  if (cols.colName !== -1) score += 4;
  if (cols.colSku !== -1) score += 2;
  if (cols.colPurchase !== -1) score += 2;
  if (cols.colMrp !== -1) score += 2;
  if (cols.colSelling !== -1) score += 2;
  if (cols.colStock !== -1) score += 1;
  if (cols.colCategory !== -1) score += 1;
  if (cols.colBarcode !== -1) score += 1;

  for (const h of headers) {
    if (EXACT_CATALOG_TOKENS.has(h)) score += 3;
  }

  // Verify lookahead rows actually hold real product entries (text name + price/cost/stock/sku)
  let verifiedRows = 0;
  let numericPriceRows = 0;
  const maxLookahead = Math.min(rows.length, rowIndex + 15);
  for (let r = rowIndex + 1; r < maxLookahead; r++) {
    const row = rows[r] || [];
    const nameVal = cols.colName !== -1 ? String(row[cols.colName] || '').trim() : '';
    if (!nameVal || /^(grand\s+|sub\s*)?totals?:?$/i.test(nameVal)) continue;

    const mrp = cols.colMrp !== -1 ? parseNumericCell(row[cols.colMrp]) : 0;
    const sell = cols.colSelling !== -1 ? parseNumericCell(row[cols.colSelling]) : 0;
    const cost = cols.colPurchase !== -1 ? parseNumericCell(row[cols.colPurchase]) : 0;
    const stock = cols.colStock !== -1 ? parseNumericCell(row[cols.colStock]) : 0;
    const sku = cols.colSku !== -1 ? String(row[cols.colSku] || '').trim() : '';

    if (mrp > 0 || sell > 0 || cost > 0) {
      numericPriceRows++;
      verifiedRows++;
    } else if (stock > 0 || sku) {
      verifiedRows++;
    }
  }

  score += verifiedRows * 5 + numericPriceRows * 3;
  return { score, verifiedRows };
}

function resolveCleanCategory(raw) {
  const u = String(raw || '').trim().toUpperCase();
  if (!u || u === 'GENERAL') return '';
  if (u.includes('CRYSTAL FISH')) return 'CRYSTAL FISH';
  if (u.includes('FLOWER POT') || u.includes('POT') || u.includes('PLANTER') || u.includes('VASE')) return 'FLOWER POT';
  if (u.includes('FLOWER') || u.includes('GRASS')) return 'FLOWER';
  if (u.includes('PLANT') || u.includes('BONSAI') || u.includes('BAMBOO')) return 'PLANT';
  if (u.includes('WALL CLOCK') || u.includes('CLOCK')) return 'WALL CLOCK';
  if (u.includes('WALL PIC') || u.includes('PAINTING') || u.includes('CANVAS') || u.includes('WALL ART')) return 'WALL PIC';
  if (u.includes('SHOWPIC') || u.includes('SHOW') || u.includes('SCULPTURE') || u.includes('STATUE') || u.includes('IDOL') || u.includes('FOUNTAIN')) return 'SHOWPIC';
  if (u.includes('STONE') || u.includes('PEBBLE') || u.includes('CHIP')) return 'STONE';
  if (u.includes('SWIM')) return 'SWIMMING';
  if (u.includes('PHOTOFRAME') || u.includes('PHOTO FRAME')) return 'PHOTOFRAME';
  if (u.includes('NIGHTLAMP') || u.includes('LAMP')) return 'NIGHTLAMP';
  if (u.includes('SPORT') || u.includes('BALL')) return 'SPORTS';
  if (u.includes('SCOOTER')) return 'SCOOTER';
  if (u.includes('RACKET')) return 'RACKET';
  if (u.includes('SCKETING') || u.includes('SKATING')) return 'SCKETING';
  if (u.includes('SKETCH')) return 'SKETCHING';
  if (u.includes('THORMOS') || u.includes('THERMOS')) return 'THORMOS';
  if (u.includes('METAL STAND') || u.includes('STAND')) return 'METAL STAND';
  return u;
}

function inferCategoryFromName(nameVal, sourceName = '') {
  const upperName = nameVal.toUpperCase();
  if (upperName.startsWith('SHP') || upperName.includes('SHOWPIECE') || upperName.includes('FOUNTAIN') || upperName.includes('IDOL') || upperName.includes('GANESHA') || upperName.includes('BASKET')) {
    return 'SHOWPIC';
  }
  if (upperName.startsWith('FL ') || upperName.startsWith('FLOWER') || upperName.includes('ARTIFICIAL GRASS') || upperName.includes('ARTFICIAL GRASS')) {
    return 'FLOWER';
  }
  if (upperName.startsWith('FP ') || upperName.includes('POT') || upperName.includes('PLANTER') || upperName.includes('VASE')) {
    return 'FLOWER POT';
  }
  if (upperName.startsWith('PL ') || upperName.includes('PLANT') || upperName.includes('BAMBOO') || upperName.includes('BONSAI')) {
    return 'PLANT';
  }
  if (upperName.startsWith('WC ') || upperName.includes('CLOCK')) {
    return 'WALL CLOCK';
  }
  if (upperName.startsWith('WP') || upperName.includes('WALL ART') || upperName.includes('FRAME') || upperName.includes('PAINTING')) {
    return 'WALL PIC';
  }
  if (upperName.includes('STONE') || upperName.includes('PEBBLES') || upperName.includes('CHIPS')) {
    return 'STONE';
  }
  if (upperName.startsWith('SW') || upperName.includes('SWIMMING') || upperName.includes('GOGGLE')) {
    return 'SWIMMING';
  }
  if (upperName.startsWith('PF') || upperName.includes('PHOTOFRAME')) {
    return 'PHOTOFRAME';
  }
  if (upperName.startsWith('NL') || upperName.includes('NIGHTLAMP') || upperName.includes('LAMP')) {
    return 'NIGHTLAMP';
  }
  if (upperName.includes('SPORTS') || upperName.includes('BASKETBALL')) {
    return 'SPORTS';
  }
  if (upperName.includes('SCOOTER')) {
    return 'SCOOTER';
  }
  if (upperName.includes('RACKET')) {
    return 'RACKET';
  }
  if (upperName.includes('THORMOS') || upperName.includes('THERMOS')) {
    return 'THORMOS';
  }
  if (upperName.includes('METAL STAND')) {
    return 'METAL STAND';
  }
  if (upperName.includes('CRYSTAL FISH')) {
    return 'CRYSTAL FISH';
  }
  const upperFile = sourceName.toUpperCase();
  if (upperFile.includes('WP') || upperFile.includes('WALL PIC')) return 'WALL PIC';
  if (upperFile.includes('SHP')) return 'SHOWPIC';
  if (upperFile.includes('FL')) return 'FLOWER';
  if (upperFile.includes('FP')) return 'FLOWER POT';
  return 'SHOWPIC';
}

export function extractSheetRowImages(bookFiles, sheetIndex = 0) {
  const rowToImage = {};
  if (!bookFiles) return rowToImage;

  try {
    const decoder = new TextDecoder('utf-8');
    // Resolve drawing XML linked to this sheet via worksheet rels, falling back to drawing{N+1} (or drawing1 on first sheet)
    const relPath = `xl/worksheets/_rels/sheet${sheetIndex + 1}.xml.rels`;
    let drawingPath = null;
    if (bookFiles[relPath]) {
      const relXml = decoder.decode(bookFiles[relPath].content);
      const drawMatch = relXml.match(/Target="([^"]*drawings\/drawing\d+\.xml)"/i);
      if (drawMatch) {
        drawingPath = drawMatch[1].replace(/^(\.\.\/)+/, 'xl/');
        if (!drawingPath.startsWith('xl/')) drawingPath = `xl/${drawingPath.replace(/^\/+/, '')}`;
      }
    }
    if (!drawingPath) {
      const candidate = `xl/drawings/drawing${sheetIndex + 1}.xml`;
      if (bookFiles[candidate]) drawingPath = candidate;
      else if (sheetIndex === 0) drawingPath = 'xl/drawings/drawing1.xml';
    }

    const drawingFile = bookFiles[drawingPath];
    const drawingRelsPath = drawingPath.replace(/([^/]+)$/, '_rels/$1.rels');
    const relsFile = bookFiles[drawingRelsPath];

    if (!drawingFile || !relsFile) return rowToImage;

    const relsXml = decoder.decode(relsFile.content);
    const relMap = {};
    const relRegex = /<Relationship[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"/g;
    let rm;
    while ((rm = relRegex.exec(relsXml)) !== null) {
      relMap[rm[1]] = rm[2].replace(/^(\.\.\/)+/, 'xl/');
    }

    const drawingXml = decoder.decode(drawingFile.content);
    const anchorRegex = /<xdr:(?:twoCellAnchor|oneCellAnchor)[^>]*>[\s\S]*?<\/xdr:(?:twoCellAnchor|oneCellAnchor)>/g;
    let aMatch;
    while ((aMatch = anchorRegex.exec(drawingXml)) !== null) {
      const block = aMatch[0];
      const rowMatch = block.match(/<xdr:from>[\s\S]*?<xdr:row>(\d+)<\/xdr:row>/);
      const blipMatch = block.match(/<a:blip[^>]*r:embed="([^"]+)"/);
      if (rowMatch && blipMatch) {
        const rowIdx = parseInt(rowMatch[1], 10);
        const mediaPath = relMap[blipMatch[1]];
        if (mediaPath && bookFiles[mediaPath]) {
          const bytes = new Uint8Array(bookFiles[mediaPath].content);
          const ext = mediaPath.endsWith('.jpeg') || mediaPath.endsWith('.jpg') ? 'jpeg' : 'png';
          let binary = '';
          const chunkSize = 8192;
          for (let ci = 0; ci < bytes.length; ci += chunkSize) {
            binary += String.fromCharCode.apply(null, bytes.subarray(ci, Math.min(ci + chunkSize, bytes.length)));
          }
          rowToImage[rowIdx] = `data:image/${ext};base64,${btoa(binary)}`;
        }
      }
    }
  } catch (imgErr) {
    console.warn('Embedded image extraction note:', imgErr);
  }

  return rowToImage;
}

export function parseProductRows(rows, sourceName = '', rowToImage = {}, startRow = 0) {
  if (!rows || rows.length < 2) {
    throw new Error('File must contain at least a header row and 1 data row.');
  }

  let headerRowIndex = -1;
  let headers = [];
  let bestScore = -1;
  let bestVerifiedRows = 0;

  // Scan up to 200 rows so invoice/report cover blocks at the top don't block the real product header below
  const scanLimit = Math.min(200, rows.length);
  for (let i = 0; i < scanLimit; i++) {
    const candidate = (rows[i] || []).map((c) => String(c || '').trim().toLowerCase());
    if (candidate.filter((c) => c.length > 0).length < 2) continue;

    const hasName = candidate.some(
      (c) => isDedicatedNameToken(c) || c.includes('item')
    );
    const hasOther = candidate.some(
      (c) =>
        c.includes('cost') ||
        c.includes('price') ||
        c.includes('rate') ||
        c.includes('stock') ||
        c.includes('group') ||
        c.includes('category') ||
        c.includes('code') ||
        c.includes('sku') ||
        c.includes('ordinal') ||
        c.includes('sale') ||
        c.includes('sell') ||
        c.includes('mrp') ||
        c.includes('qty') ||
        c.includes('quntity') ||
        c.includes('quantity') ||
        c.includes('count')
    );

    if (!hasName || !hasOther) continue;

    const sub = (rows[i + 1] || []).map((c) => String(c || '').trim().toLowerCase());
    const cols = detectColumns(candidate, sub);
    const { score, verifiedRows } = scoreHeaderCandidate(rows, i, candidate, cols);

    if (score > bestScore) {
      bestScore = score;
      bestVerifiedRows = verifiedRows;
      headerRowIndex = i;
      headers = candidate;
    }
  }

  if (headerRowIndex === -1) {
    for (let i = 0; i < Math.min(10, rows.length); i++) {
      const candidate = (rows[i] || []).map((c) => String(c || '').trim().toLowerCase());
      if (candidate.filter((c) => c.length > 0).length >= 2) {
        headerRowIndex = i;
        headers = candidate;
        break;
      }
    }
    if (headerRowIndex === -1) {
      headerRowIndex = 0;
      headers = (rows[0] || []).map((c) => String(c || '').trim().toLowerCase());
    }
  }

  const subHeaders = (rows[headerRowIndex + 1] || []).map((c) => String(c || '').trim().toLowerCase());
  const cols = detectColumns(headers, subHeaders);
  let { colName } = cols;
  const { colCategory, colSku, colBarcode, colPurchase, colSelling, colMrp, colStock, colHsn, colGst } = cols;

  if (colName === -1 && headers.length > 0) {
    let bestCol = -1;
    for (let c = 0; c < headers.length; c++) {
      if (c === colSku || c === colPurchase || c === colStock || c === colMrp || c === colBarcode) continue;
      let textMatches = 0;
      for (let r = headerRowIndex + 1; r < Math.min(headerRowIndex + 5, rows.length); r++) {
        const val = String(rows[r]?.[c] || '').trim();
        if (val && isNaN(Number(val)) && val.length >= 3) textMatches++;
      }
      if (textMatches >= 2) {
        bestCol = c;
        break;
      }
    }
    colName = bestCol !== -1 ? bestCol : (headers.length > 1 ? 1 : 0);
  }

  const parsed = [];
  for (let r = headerRowIndex + 1; r < rows.length; r++) {
    const row = rows[r];
    if (!row || row.length === 0) continue;

    const nameVal = String(row[colName] || '').trim();
    if (!nameVal) continue;
    if (/^(grand\s+|sub\s*)?totals?:?$/i.test(nameVal)) continue;

    const rawCost = colPurchase !== -1 ? String(row[colPurchase] || '').trim() : '';
    const rawStock = colStock !== -1 ? String(row[colStock] || '').trim() : '';
    const rawSku = colSku !== -1 ? String(row[colSku] || '').trim() : '';
    const barcodeVal = colBarcode !== -1 ? String(row[colBarcode] || '').replace(/['"\s]/g, '') : '';

    const purVal = rawCost ? parseNumericCell(rawCost) : 0;
    let sellVal = colSelling !== -1 ? parseNumericCell(row[colSelling]) : 0;
    let mrpVal = colMrp !== -1 ? parseNumericCell(row[colMrp]) : 0;

    // Skip repeated header rows inside tables when numeric fields are all empty
    if (nameVal.toLowerCase() === headers[colName] && purVal === 0 && sellVal === 0 && mrpVal === 0) {
      continue;
    }

    let catVal = colCategory !== -1 ? resolveCleanCategory(row[colCategory]) : '';
    if (!catVal) {
      catVal = inferCategoryFromName(nameVal, sourceName);
    }

    const skuVal = isSmartSku(rawSku)
      ? rawSku.trim().toUpperCase()
      : generateSmartSku(nameVal, catVal, r);

    // Smart Price Extraction: Real MRP is A<Number> * 3. If no A<Number>, MRP is 0.
    if (mrpVal <= 0) {
      const matches = [...nameVal.matchAll(/\bA(\d{2,6})\b/gi)];
      if (matches && matches.length > 0) {
        const nums = matches.map((m) => parseInt(m[1], 10)).filter((n) => n >= 20);
        if (nums.length > 0) {
          mrpVal = Math.max(...nums) * 3;
        }
      }
    }

    const effectiveMrp = mrpVal > 0 ? mrpVal : (sellVal > 0 ? sellVal : 0);
    sellVal = effectiveMrp;
    mrpVal = effectiveMrp;

    const cleanStock = typeof rawStock === 'number' ? rawStock : String(rawStock || '').replace(/,/g, '').replace(/[^0-9.-]/g, '');
    const stockVal = cleanStock ? (parseFloat(cleanStock) || 0) : 0;
    const hsnVal = colHsn !== -1 ? String(row[colHsn] || '').trim() : '';
    const _gstVal = colGst !== -1 ? parseNumericCell(row[colGst]) : 0;

    const imageBase64 = rowToImage[r + startRow] || null;

    parsed.push({
      name: nameVal,
      sku: skuVal || undefined,
      barcode: barcodeVal || undefined,
      category: catVal || 'General',
      purchasePrice: Math.max(0, purVal),
      sellingPrice: Math.max(0, sellVal),
      mrp: Math.max(0, mrpVal),
      currentStock: stockVal,
      hsnCode: hsnVal || '9701',
      gstRate: 0.0,
      imageBase64: imageBase64 || undefined,
    });
  }

  if (parsed.length === 0) {
    throw new Error('No valid product rows detected. Please check your Excel column headers.');
  }

  return {
    items: parsed,
    headerRowIndex,
    score: bestScore,
    verifiedRows: bestVerifiedRows,
  };
}

export function parseWorkbookSheet(workbook, sheetName, fileName = '') {
  const sheetNames = workbook.SheetNames || [];
  const sheetIndex = Math.max(0, sheetNames.indexOf(sheetName));
  const worksheet = workbook.Sheets[sheetName];
  if (!worksheet) {
    throw new Error(`Sheet "${sheetName}" not found in workbook.`);
  }
  const startRow = worksheet['!ref'] ? XLSX.utils.decode_range(worksheet['!ref']).s.r : 0;
  const rows = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: '' });
  const rowToImage = extractSheetRowImages(workbook.files, sheetIndex);
  const result = parseProductRows(rows, fileName, rowToImage, startRow);
  return { ...result, sheetName, sheetNames };
}

export function parseWorkbookBestSheet(workbook, fileName = '') {
  const sheetNames = workbook.SheetNames || [];
  if (sheetNames.length === 0) {
    throw new Error('No sheets found in this Excel workbook.');
  }

  let best = null;
  let lastError = null;

  for (const name of sheetNames) {
    try {
      const candidate = parseWorkbookSheet(workbook, name, fileName);
      const rank = candidate.score + candidate.items.length * 2;
      if (!best || rank > best.rank) {
        best = { ...candidate, rank };
      }
    } catch (err) {
      lastError = err;
    }
  }

  if (!best) {
    throw lastError || new Error('No valid product rows detected in workbook.');
  }

  return best;
}
