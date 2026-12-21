import React, { useState, useEffect } from 'react';
import { Search, X } from 'lucide-react';

/**
 * Reusable searchable product picker backed by /api/pos/search (handles 9,500+ items).
 */
export default function ProductSearchPicker({
  selectedProduct,
  onSelect,
  token,
  placeholder = 'Search by product name, SKU, or barcode...',
  autoFocus = false,
  compact = false,
}) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (selectedProduct) return;
    const timer = setTimeout(async () => {
      setSearching(true);
      try {
        const res = await fetch(`/api/pos/search?q=${encodeURIComponent(query.trim())}`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        const data = await res.json();
        setResults(Array.isArray(data) ? data : []);
      } catch (err) {
        console.error('Product search failed:', err);
      } finally {
        setSearching(false);
      }
    }, 180);
    return () => clearTimeout(timer);
  }, [query, selectedProduct, token]);

  if (selectedProduct) {
    return (
      <div
        className={`flex items-center justify-between gap-2 bg-stone-950 border border-amber-500/60 rounded-xl ${
          compact ? 'px-2.5 py-1.5' : 'p-2.5'
        }`}
      >
        <div className="min-w-0">
          <p className={`font-semibold text-stone-100 truncate ${compact ? 'text-xs' : 'text-sm'}`}>
            {selectedProduct.name}
          </p>
          <p className="text-[11px] font-mono text-stone-400 truncate">
            {selectedProduct.sku} — Stock:{' '}
            <span className="text-amber-400 font-bold">{selectedProduct.currentStock}</span>
          </p>
        </div>
        <button
          type="button"
          onClick={() => onSelect(null)}
          className="px-2 py-1 rounded-lg bg-stone-800 hover:bg-stone-700 text-stone-300 text-[11px] font-semibold shrink-0 cursor-pointer"
        >
          Change
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      <div className="relative">
        <Search className="w-3.5 h-3.5 text-stone-400 absolute left-3 top-2.5" />
        <input
          type="text"
          autoFocus={autoFocus}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={placeholder}
          className={`w-full pl-8 pr-8 bg-stone-950 border border-stone-700 rounded-xl text-stone-100 focus:border-amber-500 focus:outline-none ${
            compact ? 'py-1.5 text-xs' : 'py-2 text-sm'
          }`}
        />
        {query && (
          <button
            type="button"
            onClick={() => setQuery('')}
            className="absolute right-2.5 top-2 text-stone-400 hover:text-stone-200 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      <div
        className={`overflow-y-auto bg-stone-950 border border-stone-800 rounded-xl divide-y divide-stone-800/70 ${
          compact ? 'max-h-36' : 'max-h-48'
        }`}
      >
        {searching ? (
          <p className="p-2.5 text-center text-stone-400 text-xs">Searching products...</p>
        ) : results.length === 0 ? (
          <p className="p-2.5 text-center text-stone-500 text-xs">No matching products found.</p>
        ) : (
          results.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => onSelect(p)}
              className="w-full px-3 py-2 text-left hover:bg-stone-800/70 transition-colors flex items-center justify-between gap-2 cursor-pointer"
            >
              <div className="min-w-0">
                <p className="font-medium text-stone-100 text-xs truncate">{p.name}</p>
                <p className="text-[10px] font-mono text-stone-400 truncate">{p.sku}</p>
              </div>
              <span className="shrink-0 text-[10px] font-mono px-2 py-0.5 rounded bg-stone-900 border border-stone-800 text-amber-400">
                Stock: {p.currentStock}
              </span>
            </button>
          ))
        )}
      </div>
    </div>
  );
}
