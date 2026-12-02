import React, { useState, useRef } from 'react';
import {
  X,
  Upload,
  FileText,
  CheckCircle,
  AlertCircle,
  AlertTriangle,
  Download,
  FileSpreadsheet,
  Check,
  RefreshCw,
  Camera,
  Image as ImageIcon,
} from 'lucide-react';
import * as XLSX from 'xlsx';
import { useAuth } from '../../context/AuthContext';
import {
  parseProductRows,
  parseWorkbookBestSheet,
  parseWorkbookSheet,
} from '../../utils/productImportParser';

export default function ImportModal({ isOpen, onClose, onImported }) {
  const { token, user } = useAuth();
  const isAdmin = user?.role === 'ADMIN';

  const workbookRef = useRef(null);
  const [fileName, setFileName] = useState('');
  const [sheetName, setSheetName] = useState('');
  const [sheetNames, setSheetNames] = useState([]);
  const [csvText, setCsvText] = useState('');
  const [parsedRows, setParsedRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [checkingDuplicates, setCheckingDuplicates] = useState(false);
  const [duplicateMap, setDuplicateMap] = useState({});
  const [duplicateList, setDuplicateList] = useState([]);
  const [progress, setProgress] = useState(null); // { current, total, percent }
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);

  if (!isOpen) return null;

  const checkCatalogDuplicates = async (items) => {
    if (!items || items.length === 0) {
      setDuplicateMap({});
      setDuplicateList([]);
      return;
    }
    setCheckingDuplicates(true);
    try {
      const res = await fetch('/api/products/check-duplicates', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          items: items.map((r) => ({ name: r.name, sku: r.sku, category: r.category })),
        }),
      });
      if (!res.ok) return;
      const data = await res.json();
      const map = {};
      for (const d of data.duplicates || []) {
        map[d.rowIndex] = d;
      }
      setDuplicateMap(map);
      setDuplicateList(data.duplicates || []);
    } catch {
      // Non-blocking preview check
    } finally {
      setCheckingDuplicates(false);
    }
  };

  // Generate and download a formatted Excel template with sample products
  const downloadSampleTemplate = () => {
    try {
      const sampleData = [
        {
          'Product Name': 'Antique Brass Moroccan Urli',
          'Category': 'Brass & Metal Décor',
          'SKU': 'CA-BRASS-001',
          'Barcode': '8908001000017',
          'Purchase Price': 1800,
          'Selling Price': 3200,
          'MRP': 3500,
          'Current Stock': 15,
          'HSN Code': '9701',
          'GST Rate': 18,
        },
        {
          'Product Name': 'Handmade Marble Inlay Platter',
          'Category': 'Marble Accents',
          'SKU': 'CA-MARBLE-002',
          'Barcode': '8908001000024',
          'Purchase Price': 2400,
          'Selling Price': 4500,
          'MRP': 4800,
          'Current Stock': 8,
          'HSN Code': '6802',
          'GST Rate': 18,
        },
        {
          'Product Name': 'Teak Wood Carved Wall Panel',
          'Category': 'Wall Décor',
          'SKU': 'CA-WOOD-003',
          'Barcode': '8908001000031',
          'Purchase Price': 4200,
          'Selling Price': 7900,
          'MRP': 8500,
          'Current Stock': 5,
          'HSN Code': '4420',
          'GST Rate': 12,
        },
      ];

      const ws = XLSX.utils.json_to_sheet(sampleData);
      ws['!cols'] = [
        { wch: 34 }, // Name
        { wch: 22 }, // Category
        { wch: 18 }, // SKU
        { wch: 18 }, // Barcode
        { wch: 16 }, // Purchase Price
        { wch: 16 }, // Selling Price
        { wch: 12 }, // MRP
        { wch: 14 }, // Stock
        { wch: 12 }, // HSN
        { wch: 10 }, // GST
      ];

      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Products');
      XLSX.writeFile(wb, 'Curated_Art_Product_Import_Template.xlsx');
    } catch (err) {
      console.error('Failed to generate template:', err);
      alert('Could not download template: ' + err.message);
    }
  };

  // Handle .xlsx, .xls, .csv, .tsv upload via FileReader + SheetJS
  const handleFileUpload = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setFileName(file.name);
    setError('');
    setResult(null);

    const reader = new FileReader();

    reader.onload = (event) => {
      try {
        const buffer = event.target?.result;
        if (!buffer) return;

        // SheetJS parses binary .xlsx with bookFiles: true to retain drawing/media images
        const workbook = XLSX.read(new Uint8Array(buffer), { type: 'array', bookFiles: true });
        workbookRef.current = workbook;
        const parsed = parseWorkbookBestSheet(workbook, file.name);
        setSheetNames(parsed.sheetNames);
        setSheetName(parsed.sheetName);
        setParsedRows(parsed.items);
        setError('');
        checkCatalogDuplicates(parsed.items);
      } catch (err) {
        console.error('Excel upload read error:', err);
        setError('Could not parse Excel file: ' + (err.message || 'Invalid or corrupted format'));
        setParsedRows([]);
        setDuplicateMap({});
        setDuplicateList([]);
      }
    };

    reader.readAsArrayBuffer(file);
  };

  const handleSheetChange = (e) => {
    const nextSheet = e.target.value;
    setSheetName(nextSheet);
    if (!workbookRef.current) return;
    try {
      const parsed = parseWorkbookSheet(workbookRef.current, nextSheet, fileName);
      setParsedRows(parsed.items);
      setError('');
      checkCatalogDuplicates(parsed.items);
    } catch (err) {
      setError(err.message || 'No valid product rows detected on this sheet.');
      setParsedRows([]);
      setDuplicateMap({});
      setDuplicateList([]);
    }
  };

  // Handle manual paste (tab-separated from Excel or comma-separated CSV)
  const handlePasteChange = (e) => {
    const text = e.target.value;
    setCsvText(text);

    if (!text.trim()) {
      setParsedRows([]);
      setDuplicateMap({});
      setDuplicateList([]);
      return;
    }

    const lines = text.trim().split(/\r?\n/).filter((l) => l.trim().length > 0);
    const firstLine = lines[0] || '';
    const delimiter = firstLine.includes('\t') ? '\t' : ',';

    const rows = lines.map((l) => {
      if (delimiter === '\t') return l.split('\t');
      return (l.match(/(".*?"|[^",\s]+)(?=\s*,|\s*$)/g) || l.split(',')).map((v) => v.trim().replace(/^["']|["']$/g, ''));
    });

    workbookRef.current = null;
    setSheetNames([]);
    setSheetName('');
    setFileName('Pasted Clipboard Data');
    try {
      const parsed = parseProductRows(rows, 'Pasted Data');
      setParsedRows(parsed.items);
      setError('');
      checkCatalogDuplicates(parsed.items);
    } catch (err) {
      setError(err.message || 'Failed to read pasted format.');
      setParsedRows([]);
      setDuplicateMap({});
      setDuplicateList([]);
    }
  };

  // Chunked batch submission to safely handle large catalogs up to 10,000+ items without network timeouts
  const handleImportSubmit = async () => {
    if (parsedRows.length === 0) return;
    setLoading(true);
    setError('');
    setResult(null);

    // If rows contain base64 photos, use smaller chunks (8 items) to prevent exceeding HTTP payload limits.
    // For text-only catalogs (e.g. 9,700 items), use 250 items for rapid bulk insertion.
    const hasImages = parsedRows.some((r) => !!r.imageBase64);
    const BATCH_SIZE = hasImages ? 8 : 250;
    let totalImported = 0;
    let totalCreated = 0;
    let totalUpdated = 0;
    let totalErrors = 0;
    const allDuplicates = [];

    try {
      for (let i = 0; i < parsedRows.length; i += BATCH_SIZE) {
        const chunk = parsedRows.slice(i, i + BATCH_SIZE);
        const currentCount = Math.min(i + BATCH_SIZE, parsedRows.length);
        setProgress({
          current: currentCount,
          total: parsedRows.length,
          percent: Math.round((currentCount / parsedRows.length) * 100),
        });

        const res = await fetch('/api/products/bulk-import', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ items: chunk }),
        });

        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Batch import failed at item ' + i);

        totalImported += data.importedCount || 0;
        totalCreated += data.createdCount || 0;
        totalUpdated += data.updatedCount || 0;
        totalErrors += data.errorsCount || 0;
        if (Array.isArray(data.duplicates)) {
          allDuplicates.push(...data.duplicates);
        }
      }

      setResult({
        importedCount: totalImported,
        createdCount: totalCreated,
        updatedCount: totalUpdated,
        duplicates: allDuplicates,
        errorsCount: totalErrors,
      });

      if (onImported) onImported();
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
      setProgress(null);
    }
  };

  const imagesCount = parsedRows.filter((r) => !!r.imageBase64).length;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 overflow-y-auto animate-in fade-in">
      <div className="bg-stone-900 border border-stone-800 rounded-2xl w-full max-w-4xl shadow-2xl overflow-hidden my-8">
        {/* Top Header */}
        <div className="px-6 py-4 border-b border-stone-800 flex items-center justify-between bg-stone-900/90">
          <div>
            <h3 className="font-serif font-bold text-lg text-stone-100 flex items-center gap-2">
              <FileSpreadsheet className="w-5 h-5 text-amber-500" />
              <span>Bulk Import Products (Excel & CSV)</span>
            </h3>
            <p className="text-xs text-stone-400 mt-0.5">
              Upload existing catalog from Microsoft Excel (.xlsx / .xls) with automatic photo extraction and smart pricing
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close product import dialog"
            title="Close"
            className="p-2 text-stone-400 hover:text-stone-200 hover:bg-stone-800 rounded-lg transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-4">
          {/* Notifications */}
          {error && (
            <div className="p-3.5 bg-rose-950/60 border border-rose-800/80 rounded-xl text-rose-300 text-xs flex items-center gap-2.5">
              <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
              <span>{error}</span>
            </div>
          )}

          {result && (
            <div
              className={`p-4 rounded-xl text-xs space-y-2 border ${
                result.updatedCount > 0 && result.createdCount === 0
                  ? 'bg-amber-950/60 border-amber-700/80 text-amber-200'
                  : 'bg-emerald-950/60 border-emerald-800/80 text-emerald-300'
              }`}
            >
              <div className="flex items-center gap-2 font-bold text-sm">
                {result.updatedCount > 0 && result.createdCount === 0 ? (
                  <>
                    <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                    <span className="text-amber-200">
                      Duplicate Items Found: 0 new added, {result.updatedCount} already in catalog (updated)
                    </span>
                  </>
                ) : (
                  <>
                    <CheckCircle className="w-4 h-4 text-emerald-400 shrink-0" />
                    <span className="text-emerald-200">
                      Import Completed: {result.createdCount} new added
                      {result.updatedCount > 0 ? `, ${result.updatedCount} existing updated` : ''}
                    </span>
                  </>
                )}
              </div>
              {result.updatedCount > 0 && (
                <div className="p-2.5 rounded-lg bg-amber-950/70 border border-amber-700/60 text-amber-200 space-y-1">
                  <div className="font-semibold text-[11px] flex items-center gap-1.5 text-amber-300">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>
                      {result.updatedCount} item{result.updatedCount === 1 ? ' was' : 's were'} already present in your catalog and updated (not duplicated):
                    </span>
                  </div>
                  {result.duplicates?.length > 0 && (
                    <div className="max-h-24 overflow-y-auto text-[11px] font-mono text-amber-100/90 space-y-0.5 pl-5">
                      {result.duplicates.slice(0, 25).map((d, idx) => (
                        <div key={idx}>
                          • {d.sku} — {d.name} <span className="text-amber-400">({d.matchedBy}, stock {d.previousStock} → {d.newStock})</span>
                        </div>
                      ))}
                      {result.duplicates.length > 25 && (
                        <div className="text-amber-400">...and {result.duplicates.length - 25} more existing items</div>
                      )}
                    </div>
                  )}
                </div>
              )}
              {result.errorsCount > 0 && (
                <p className="text-rose-300 text-[11px]">
                  {result.errorsCount} rows skipped due to invalid data.
                </p>
              )}
            </div>
          )}

          {/* Upload Drop Zone & Sample Template */}
          <div className="border-2 border-dashed border-stone-700 hover:border-amber-500/80 rounded-2xl p-6 text-center transition-colors bg-stone-950/50">
            <input
              type="file"
              accept=".xlsx, .xls, .csv, .tsv"
              onChange={handleFileUpload}
              className="hidden"
              id="excel-file-input"
            />
            <label htmlFor="excel-file-input" className="cursor-pointer block">
              <FileSpreadsheet className="w-10 h-10 text-amber-500 mx-auto mb-2.5" />
              <p className="text-sm font-semibold text-stone-100">
                Click to select your <span className="text-amber-400 font-mono">.xlsx</span> / <span className="text-amber-400 font-mono">.xls</span> or <span className="text-amber-400 font-mono">.csv</span> file
              </p>
              <p className="text-[11px] text-stone-400 mt-1">
                Supports embedded product photos, Om Tech exports, and standard catalogs (Name, SKU, Cost, Sale Price, Stock)
              </p>
            </label>

            {/* Template Download & File Status */}
            <div className="mt-4 pt-3 border-t border-stone-800 flex items-center justify-between text-xs">
              <button
                type="button"
                onClick={downloadSampleTemplate}
                className="px-3 py-1.5 rounded-lg bg-stone-900 hover:bg-stone-850 text-amber-400 hover:text-amber-300 border border-stone-800 hover:border-amber-500/50 transition-colors flex items-center gap-1.5 font-medium text-[11px]"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Download Sample .xlsx Template</span>
              </button>

              {fileName && (
                <div className="flex items-center gap-2 flex-wrap justify-end">
                  <span className="text-emerald-400 font-mono text-[11px] flex items-center gap-1">
                    <Check className="w-3.5 h-3.5" />
                    Loaded: {fileName} ({parsedRows.length} items)
                  </span>
                  {sheetNames.length > 1 && (
                    <select
                      aria-label="Select worksheet"
                      value={sheetName}
                      onChange={handleSheetChange}
                      className="px-2 py-0.5 rounded-lg bg-stone-900 border border-stone-700 text-stone-200 font-mono text-[11px] focus:border-amber-500 focus:outline-none"
                    >
                      {sheetNames.map((s) => (
                        <option key={s} value={s}>
                          Sheet: {s}
                        </option>
                      ))}
                    </select>
                  )}
                  {imagesCount > 0 && (
                    <span className="px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40 font-mono text-[11px] flex items-center gap-1">
                      <Camera className="w-3 h-3" />
                      {imagesCount} Photos
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Direct Paste Box */}
          <div>
            <label className="block text-xs font-semibold text-stone-300 mb-1">
              Or Paste Directly from Excel / CSV:
            </label>
            <textarea
              rows={3}
              value={csvText}
              onChange={handlePasteChange}
              placeholder="Copy cells in Excel and paste here (Name, Category, SKU, PurchasePrice, SellingPrice, Stock)..."
              className="w-full px-3 py-2 bg-stone-950 border border-stone-700 rounded-xl text-stone-200 font-mono text-xs focus:border-amber-500 focus:outline-none"
            />
          </div>

          {/* Progress Bar during Batch Upload */}
          {progress && (
            <div className="p-3.5 bg-stone-950 border border-amber-500/40 rounded-xl space-y-2">
              <div className="flex items-center justify-between text-xs font-mono">
                <span className="text-amber-400 font-semibold flex items-center gap-1.5">
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  Importing into database...
                </span>
                <span className="text-stone-300 font-bold">{progress.percent}%</span>
              </div>
              <div className="w-full bg-stone-800 rounded-full h-2 overflow-hidden">
                <div
                  className="bg-amber-500 h-2 transition-all duration-300 rounded-full shadow-sm shadow-amber-500"
                  style={{ width: `${progress.percent}%` }}
                />
              </div>
              <p className="text-[10px] text-stone-400">
                Uploaded {progress.current} of {progress.total} products safely without timeouts
              </p>
            </div>
          )}

          {/* Pre-Import Duplicate Warning */}
          {parsedRows.length > 0 && (checkingDuplicates || duplicateList.length > 0) && (
            <div className="p-3.5 bg-amber-950/60 border border-amber-700/80 rounded-xl text-amber-200 text-xs space-y-2">
              {checkingDuplicates ? (
                <div className="flex items-center gap-2 text-amber-300 font-medium">
                  <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
                  <span>Checking catalog for existing / duplicate products...</span>
                </div>
              ) : (
                <>
                  <div className="flex items-start gap-2 font-bold text-amber-200">
                    <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                    <div>
                      <span>
                        Warning: {duplicateList.length} of {parsedRows.length} product{parsedRows.length === 1 ? '' : 's'} already exist in your catalog!
                      </span>
                      <p className="text-[11px] font-normal text-amber-300/90 mt-0.5">
                        If you proceed, matching items will update existing catalog stock &amp; MRP instead of creating duplicates.
                      </p>
                    </div>
                  </div>
                  <div className="max-h-24 overflow-y-auto bg-stone-950/60 border border-amber-800/50 rounded-lg p-2 space-y-1 text-[11px] font-mono">
                    {duplicateList.slice(0, 20).map((d, idx) => (
                      <div key={idx} className="flex items-center justify-between gap-2 text-amber-100">
                        <span className="truncate">
                          <span className="text-amber-400">{d.existingSku}</span> — {d.existingName}
                        </span>
                        <span className="shrink-0 text-amber-300/90">
                          Matched {d.matchedBy} (Stock: {d.existingStock}, MRP: ₹{d.existingMrp || 0})
                        </span>
                      </div>
                    ))}
                    {duplicateList.length > 20 && (
                      <div className="text-amber-400 pt-0.5">
                        ...and {duplicateList.length - 20} more existing items marked below
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {/* Parsed Rows Preview */}
          {parsedRows.length > 0 && (
            <div>
              <div className="flex items-center justify-between mb-2">
                <h4 className="text-xs font-bold uppercase tracking-wider text-amber-400 flex items-center gap-1.5">
                  <CheckCircle className="w-3.5 h-3.5 text-emerald-400" />
                  Preview: {parsedRows.length} Products Detected
                </h4>
                <div className="flex items-center gap-2">
                  {duplicateList.length > 0 && (
                    <span className="px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40 font-mono text-[11px] flex items-center gap-1">
                      <AlertTriangle className="w-3 h-3" />
                      {duplicateList.length} Already in Catalog
                    </span>
                  )}
                  {imagesCount > 0 && (
                    <span className="text-[11px] text-emerald-400 font-mono flex items-center gap-1">
                      📸 {imagesCount} photos linked automatically
                    </span>
                  )}
                  <span className="text-[11px] text-stone-400 font-mono">
                    Auto-generates barcodes & SKUs if blank
                  </span>
                </div>
              </div>
              <div className="max-h-56 overflow-y-auto border border-stone-800 rounded-xl bg-stone-950 text-xs">
                <table className="w-full text-left">
                  <thead className="bg-stone-900 border-b border-stone-800 text-[10px] uppercase font-bold text-stone-400 sticky top-0">
                    <tr>
                      <th className="px-3 py-2 w-12 text-center">Photo</th>
                      <th className="px-3 py-2">Product Name</th>
                      <th className="px-3 py-2">Category</th>
                      <th className="px-3 py-2">SKU</th>
                      {isAdmin && <th className="px-3 py-2 text-right">Cost (₹)</th>}
                      <th className="px-3 py-2 text-right">MRP (₹)</th>
                      <th className="px-3 py-2 text-right">Stock</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-800 text-stone-300">
                    {parsedRows.slice(0, 15).map((r, i) => {
                      const dupInfo = duplicateMap[i];
                      return (
                        <tr key={i} className={dupInfo ? 'bg-amber-950/25 hover:bg-amber-950/40' : 'hover:bg-stone-900/60'}>
                          <td className="px-3 py-1.5 text-center">
                            {r.imageBase64 ? (
                              <img
                                src={r.imageBase64}
                                alt={r.name}
                                className="w-8 h-8 rounded-lg object-cover border border-amber-500/40 mx-auto"
                              />
                            ) : (
                              <div className="w-8 h-8 rounded-lg bg-stone-900 border border-stone-800 flex items-center justify-center text-stone-600 mx-auto">
                                <ImageIcon className="w-4 h-4 opacity-40" />
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-1.5 font-medium text-stone-100">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span>{r.name}</span>
                              {dupInfo && (
                                <span
                                  title={`Already in catalog (${dupInfo.matchedBy}: ${dupInfo.existingSku})`}
                                  className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40 text-[10px] font-bold uppercase tracking-wide"
                                >
                                  Already Exists
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="px-3 py-1.5 text-stone-400">{r.category || 'General'}</td>
                          <td className="px-3 py-1.5 font-mono text-[11px] text-amber-400">{r.sku || 'Auto-SKU'}</td>
                          {isAdmin && <td className="px-3 py-1.5 text-right font-mono">₹{r.purchasePrice || 0}</td>}
                          <td className="px-3 py-1.5 text-right font-mono text-amber-400 font-bold">₹{r.mrp || r.sellingPrice || 0}</td>
                          <td className="px-3 py-1.5 text-right font-bold text-emerald-400">{r.currentStock || 0}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {parsedRows.length > 15 && (
                <p className="text-[10px] text-stone-400 mt-1">
                  Showing first 15 of {parsedRows.length} items... All {parsedRows.length} items will be imported.
                </p>
              )}
            </div>
          )}

          {/* Bottom Action Buttons */}
          <div className="pt-3 flex items-center justify-end space-x-3 border-t border-stone-800">
            <button
              type="button"
              onClick={onClose}
              disabled={loading}
              className="px-4 py-2 rounded-xl text-xs font-semibold text-stone-300 hover:bg-stone-800 transition-colors disabled:opacity-40"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={loading || parsedRows.length === 0}
              onClick={handleImportSubmit}
              className="px-6 py-2.5 rounded-xl bg-amber-500 text-stone-950 font-bold text-xs tracking-wide hover:bg-amber-400 transition-colors shadow-lg shadow-amber-950/40 disabled:opacity-40 flex items-center gap-2"
            >
              {loading ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  <span>Importing Products...</span>
                </>
              ) : (
                <span>Confirm & Import {parsedRows.length} Products</span>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
