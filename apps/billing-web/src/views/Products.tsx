import { useEffect, useMemo, useState } from 'react';
import {
  Search, Plus, Gem, X, Eye, Pencil, Download, RefreshCw, Power, Tag, Scale,
  Boxes, TrendingUp, AlertTriangle, Package, ShoppingCart, Trash2, Printer,
} from 'lucide-react';
import { inr } from '@/lib/currency';
import { round2 } from '@/lib/math';
import { type Product, type ProductCollection, type StockHistory } from '@/lib/types';
import { api } from '@/lib/api';
import { useSilverRate } from '@/lib/silver-rate-context';
import { calculateUnitPrice } from '@/lib/pricing';
import { Badge, EmptyState, Panel, statusColor } from '@/components/ui';
import { ProductMediaManager, ProductThumb } from '@/components/product-media';
import { ProductSeoCard } from '@/components/product-seo';
import { ProductLabel } from '@/components/product-label';
import { useBarcodePrint } from '@/components/barcode-print-sheet';

export default function Products() {
  const { currentRate } = useSilverRate();
  const [products, setProducts] = useState<Product[]>([]);
  const [search, setSearch] = useState('');
  const [catFilter, setCatFilter] = useState('All');
  const [stockFilter, setStockFilter] = useState('All');
  const [statusFilter, setStatusFilter] = useState('All');
  const [syncFilter, setSyncFilter] = useState('All');
  const [selected, setSelected] = useState<Product | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [editProduct, setEditProduct] = useState<Product | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ mode: 'single'; product: Product } | { mode: 'all' } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const { print, sheet } = useBarcodePrint();

  useEffect(() => { load(); }, []);
  async function load() {
    try { setProducts(await api<Product[]>('/api/products')); } catch { setProducts([]); }
  }

  async function handleDelete() {
    if (!deleteTarget) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      if (deleteTarget.mode === 'single') {
        await api(`/api/products/${deleteTarget.product.id}`, { method: 'DELETE' });
      } else {
        await api('/api/products/bulk-delete', { method: 'POST', body: JSON.stringify({}) });
      }
      await load();
      setDeleteTarget(null);
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : 'Unable to delete products');
    } finally {
      setDeleting(false);
    }
  }

  const categories = useMemo(() => ['All', ...Array.from(new Set(products.map((p) => p.category)))], [products]);

  const filtered = useMemo(() => {
    const q = search.toLowerCase();
    return products.filter((p) => {
      if (q && !p.name.toLowerCase().includes(q) && !p.sku.toLowerCase().includes(q)) return false;
      if (catFilter !== 'All' && p.category !== catFilter) return false;
      if (statusFilter !== 'All' && p.status !== statusFilter) return false;
      if (syncFilter !== 'All' && p.shopify_sync_status !== syncFilter) return false;
      if (stockFilter !== 'All') {
        if (stockFilter === 'Out of Stock' && p.stock_qty > 0) return false;
        if (stockFilter === 'Low Stock' && (p.stock_qty >= p.min_stock_qty || p.stock_qty === 0)) return false;
        if (stockFilter === 'In Stock' && p.stock_qty < p.min_stock_qty) return false;
      }
      return true;
    });
  }, [products, search, catFilter, stockFilter, statusFilter, syncFilter]);

  if (selected) return <ProductDetail product={selected} onBack={() => { setSelected(null); load(); }} onEdit={() => { setEditProduct(selected); setSelected(null); }} />;
  if (editProduct) return <ProductForm product={editProduct} onClose={() => setEditProduct(null)} onSaved={() => { setEditProduct(null); load(); }} />;

  const totalStock = products.reduce((s, p) => s + p.stock_qty, 0);
  const lowStock = products.filter((p) => p.stock_qty > 0 && p.stock_qty < p.min_stock_qty).length;
  const outStock = products.filter((p) => p.stock_qty === 0).length;
  const synced = products.filter((p) => p.shopify_sync_status === 'Synced').length;
  const printableCount = filtered.filter((p) => p.barcode).length;

  function stockBadge(p: Product) {
    if (p.stock_qty === 0) return <Badge color="red">Out of Stock</Badge>;
    if (p.stock_qty < p.min_stock_qty) return <Badge color="amber">Low Stock</Badge>;
    return <Badge color="green">In Stock</Badge>;
  }

  function syncBadge(s: string) {
    if (s === 'Synced') return <Badge color="green">Synced</Badge>;
    if (s === 'Pending') return <Badge color="amber">Pending</Badge>;
    if (s === 'Failed') return <Badge color="red">Failed</Badge>;
    return <Badge color="slate">Not Synced</Badge>;
  }

  function calcPrice(p: Product, rate: number) {
    return calculateUnitPrice(p, rate);
  }

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4 xl:grid-cols-6">
        {[
          ['Total Products', String(products.length), 'navy', Gem],
          ['Total Stock Items', String(totalStock), 'teal', Boxes],
          ['Low Stock', String(lowStock), 'orange', AlertTriangle],
          ['Out of Stock', String(outStock), 'rose', Package],
          ['Shopify Synced', String(synced), 'blue', RefreshCw],
          ['Active Products', String(products.filter((p) => p.status === 'Active').length), 'green', Power],
        ].map(([label, val, color, Icon]) => {
          const I = Icon as typeof Gem;
          return (
            <div key={label as string} className={`rounded-lg p-3 text-white shadow-sm bg-${color as string}`}>
              <div className="mb-2 flex items-center justify-between"><span className="text-[9px] font-medium">{label as string}</span><I size={14} /></div>
              <p className="text-sm font-bold">{val as string}</p>
            </div>
          );
        })}
      </div>

      <div className="rounded-xl border border-slate-100 bg-white shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
          <p className="text-sm font-bold">Products</p>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex h-8 items-center gap-2 rounded-md bg-slate-50 px-3 text-slate-400"><Search size={14} /><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search name, SKU..." className="w-40 bg-transparent text-xs outline-none" /></div>
            <select value={catFilter} onChange={(e) => setCatFilter(e.target.value)} className="h-8 rounded-md border border-slate-200 px-2 text-[11px] outline-none">
              {categories.map((c) => <option key={c}>{c}</option>)}
            </select>
            <select value={stockFilter} onChange={(e) => setStockFilter(e.target.value)} className="h-8 rounded-md border border-slate-200 px-2 text-[11px] outline-none">
              {['All', 'In Stock', 'Low Stock', 'Out of Stock'].map((s) => <option key={s}>{s}</option>)}
            </select>
            <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="h-8 rounded-md border border-slate-200 px-2 text-[11px] outline-none">
              {['All', 'Active', 'Inactive'].map((s) => <option key={s}>{s}</option>)}
            </select>
            <select value={syncFilter} onChange={(e) => setSyncFilter(e.target.value)} className="h-8 rounded-md border border-slate-200 px-2 text-[11px] outline-none">
              {['All', 'Synced', 'Pending', 'Failed', 'Not Synced'].map((s) => <option key={s}>{s}</option>)}
            </select>
            <button onClick={() => print(filtered.filter((p) => p.barcode).map((p) => ({ product: p })))} disabled={printableCount === 0} title={printableCount === 0 ? 'No products in the current filter have a barcode' : `Print one label per filtered product (${printableCount})`} className="flex h-8 items-center gap-1.5 rounded-md border border-slate-200 px-3 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"><Printer size={14} /> Print Labels{printableCount > 0 ? ` (${printableCount})` : ''}</button>
            <button className="flex h-8 items-center gap-1.5 rounded-md border border-slate-200 px-3 text-[11px] font-semibold text-slate-600 hover:bg-slate-50"><Download size={14} /> Export</button>
            <button onClick={() => setDeleteTarget({ mode: 'all' })} className="flex h-8 items-center gap-1.5 rounded-md border border-red-200 px-3 text-[11px] font-semibold text-red-600 hover:bg-red-50"><Trash2 size={14} /> Delete All</button>
            <button onClick={() => setShowAdd(true)} className="flex h-8 items-center gap-1.5 rounded-md bg-[#4714a1] px-3 text-[11px] font-bold text-white hover:bg-[#5419b5]"><Plus size={14} /> Add Product</button>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-[11px]">
            <thead className="bg-slate-50 text-[9px] uppercase tracking-wider text-slate-400">
              <tr>
                {['Image', 'Name / SKU', 'Barcode', 'Category', 'Purity', 'Gross Wt', 'Net Wt', 'Stone Wt', 'Price', 'Stock', 'Stock Status', 'Shopify', 'Status', 'Actions'].map((h) => <th key={h} className="px-3 py-2.5 text-left font-bold">{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {filtered.map((p) => (
                <tr key={p.id} className="border-t border-slate-50 hover:bg-slate-50/50">
                  <td className="px-3 py-2.5"><ProductThumb src={p.thumb_url ?? p.image_url} alt={p.name} /></td>
                  <td className="px-3 py-2.5"><p className="font-bold">{p.name}</p><p className="text-[9px] text-slate-400">{p.sku}</p></td>
                  <td className="px-3 py-2.5 font-mono text-[10px] text-slate-600">{p.barcode || <span className="font-sans text-slate-300">—</span>}</td>
                  <td className="px-3 py-2.5 text-slate-500">{p.category}</td>
                  <td className="px-3 py-2.5"><Badge color="slate">{p.purity}</Badge></td>
                  <td className="px-3 py-2.5 text-slate-500">{p.gross_weight.toFixed(3)}g</td>
                  <td className="px-3 py-2.5 text-slate-500">{p.net_weight.toFixed(3)}g</td>
                  <td className="px-3 py-2.5 text-slate-500">{p.stone_weight.toFixed(3)}g</td>
                  <td className="px-3 py-2.5 font-bold">{inr(calcPrice(p, currentRate))}</td>
                  <td className="px-3 py-2.5 font-bold">{p.stock_qty}</td>
                  <td className="px-3 py-2.5">{stockBadge(p)}</td>
                  <td className="px-3 py-2.5">{syncBadge(p.shopify_sync_status)}</td>
                  <td className="px-3 py-2.5"><Badge color={p.status === 'Active' ? 'green' : 'slate'}>{p.status}</Badge></td>
                  <td className="px-3 py-2.5"><div className="flex items-center gap-1.5">
                    <button onClick={() => setSelected(p)} className="grid h-6 w-6 place-items-center rounded bg-slate-100 text-slate-500 hover:bg-slate-200"><Eye size={12} /></button>
                    <button onClick={() => print([{ product: p }])} disabled={!p.barcode} title={p.barcode ? `Print label for ${p.sku}` : `${p.sku} has no barcode yet — open it to generate one`} className="grid h-6 w-6 place-items-center rounded bg-slate-100 text-slate-500 hover:bg-slate-200 disabled:cursor-not-allowed disabled:opacity-40"><Printer size={12} /></button>
                    <button onClick={() => setEditProduct(p)} className="grid h-6 w-6 place-items-center rounded bg-slate-100 text-slate-500 hover:bg-slate-200"><Pencil size={12} /></button>
                    <button onClick={() => setDeleteTarget({ mode: 'single', product: p })} className="grid h-6 w-6 place-items-center rounded bg-red-50 text-red-500 hover:bg-red-100"><Trash2 size={12} /></button>
                  </div></td>
                </tr>
              ))}
            </tbody>
          </table>
          {filtered.length === 0 && <EmptyState message="No products found" />}
        </div>
      </div>

      {showAdd && <ProductForm product={null} onClose={() => setShowAdd(false)} onSaved={() => { setShowAdd(false); load(); }} />}

      {deleteTarget && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/30 p-4" onClick={() => !deleting && setDeleteTarget(null)}>
          <div className="w-full max-w-sm rounded-xl bg-white p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <div className="mb-4 flex items-center justify-between"><p className="text-sm font-bold">{deleteTarget.mode === 'all' ? 'Delete All Products' : 'Delete Product'}</p><button onClick={() => !deleting && setDeleteTarget(null)}><X size={16} /></button></div>
            <div className="rounded-lg bg-red-50 p-4 text-center">
              <AlertTriangle size={24} className="mx-auto text-red-500" />
              <p className="mt-2 text-sm font-bold text-red-700">Are you sure?</p>
              <p className="mt-1 text-[11px] text-red-600">
                {deleteTarget.mode === 'all'
                  ? `This archives all ${products.length} products. Historical stock movements and transaction records are preserved.`
                  : `This archives "${deleteTarget.product.name}" (${deleteTarget.product.sku}). Historical stock movements and transaction records are preserved.`}
              </p>
            </div>
            {deleteError && <p className="mt-3 text-[10px] font-semibold text-red-500">{deleteError}</p>}
            <div className="mt-4 flex gap-2">
              <button onClick={() => setDeleteTarget(null)} disabled={deleting} className="flex-1 rounded-md border border-slate-200 py-2.5 text-[11px] font-bold text-slate-600 hover:bg-slate-50 disabled:opacity-50">Cancel</button>
              <button onClick={handleDelete} disabled={deleting} className="flex-1 rounded-md bg-red-600 py-2.5 text-[11px] font-bold text-white hover:bg-red-700 disabled:opacity-50">{deleting ? 'Deleting...' : 'Delete'}</button>
            </div>
          </div>
        </div>
      )}

      {sheet}
    </div>
  );
}

function ProductDetail({ product: initialProduct, onBack, onEdit }: { product: Product; onBack: () => void; onEdit: () => void }) {
  const [product, setProduct] = useState(initialProduct);
  const [history, setHistory] = useState<StockHistory[]>([]);
  const [collections, setCollections] = useState<ProductCollection[]>([]);
  const { currentRate: rate } = useSilverRate();
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [barcodeError, setBarcodeError] = useState<string | null>(null);
  const { print, sheet } = useBarcodePrint();

  useEffect(() => {
    api<StockHistory[]>(`/api/products/${product.id}/movements?limit=50`).then(setHistory).catch(() => setHistory([]));
    api<ProductCollection[]>(`/api/products/${product.id}/collections`).then(setCollections).catch(() => setCollections([]));
  }, [product.id]);

  const metalValue = round2(product.net_weight * rate);
  const makingValue = round2(Number(product.making_charge) || 0);
  const stoneValue = round2(Number(product.stone_charge) || 0);
  const otherValue = round2(Number(product.other_charge) || 0);
  const subtotal = calculateUnitPrice(product, rate);

  async function syncToShopify() {
    setSyncing(true);
    setSyncMessage(null);
    try {
      const latest = (await api<Product[]>('/api/products')).find((item) => item.id === product.id);
      if (!latest) throw new Error('Product is no longer available');
      setProduct(latest);
      if (latest.net_weight <= 0) throw new Error('Set Net Weight greater than 0 before syncing');
      const result = await api<{ price: string }>('/api/shopify/sync/product/' + latest.id, { method: 'POST' });
      const refreshed = await api<Product[]>('/api/products');
      const updated = refreshed.find((item) => item.id === product.id);
      if (updated) setProduct(updated);
      setSyncMessage(`Synced to Shopify at ₹${result.price}`);
    } catch (error) {
      setSyncMessage(error instanceof Error ? error.message : 'Shopify sync failed');
    } finally { setSyncing(false); }
  }

  async function generateBarcode() {
    setGenerating(true);
    setBarcodeError(null);
    try {
      const result = await api<{ id: string; barcode: string }>(`/api/products/${product.id}/barcode/generate`, { method: 'POST' });
      setProduct((current) => ({ ...current, barcode: result.barcode }));
    } catch (error) {
      setBarcodeError(error instanceof Error ? error.message : 'Unable to generate a barcode');
    } finally { setGenerating(false); }
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <button onClick={onBack} className="grid h-8 w-8 place-items-center rounded-full border border-slate-200 text-slate-500 hover:bg-slate-50">←</button>
        <h2 className="text-base font-bold">{product.name}</h2>
        <Badge color="slate">{product.sku}</Badge>
        <Badge color={product.status === 'Active' ? 'green' : 'slate'}>{product.status}</Badge>
        <div className="ml-auto flex items-center gap-2">
          <button onClick={() => print([{ product, price: inr(subtotal) }])} disabled={!product.barcode} title={product.barcode ? 'Print a 52mm Code 128 label for this product' : 'Generate a barcode first'} className="flex items-center gap-1.5 rounded-md border border-slate-200 px-3 py-1.5 text-[10px] font-semibold text-slate-600 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"><Printer size={13} /> Print Label</button>
          <button onClick={onEdit} className="flex items-center gap-1.5 rounded-md border border-slate-200 px-3 py-1.5 text-[10px] font-semibold text-slate-600 hover:bg-slate-50"><Pencil size={13} /> Edit</button>
        </div>
      </div>

      <div className="grid gap-3 xl:grid-cols-3">
        <Panel title="Basic Information" icon={Gem}>
          <div className="mb-4 grid place-items-center rounded-lg bg-slate-50 py-8"><div className="grid h-20 w-20 place-items-center rounded-xl bg-purple-50 text-[#6f39bd]"><Gem size={36} /></div></div>
          <div className="space-y-2 text-[11px]">
            {[['Product Name', product.name], ['SKU', product.sku], ['Barcode', product.barcode || '—'], ['Category', product.category], ['Collection', product.collection || '—'], ['Purity', product.purity], ['Hallmark', product.hallmark || '—']].map(([k, v]) => <div key={k} className="flex justify-between border-b border-slate-50 pb-1.5"><span className="text-slate-500">{k}</span><b className="text-right">{v}</b></div>)}
          </div>

          <div className="mt-3 rounded-lg border border-slate-100 p-3">
            <p className="mb-2 text-[9px] font-bold uppercase text-slate-400">Barcode label</p>
            {product.barcode ? (
              <>
                <ProductLabel product={product} price={inr(subtotal)} />
                <p className="mt-2 text-[9px] text-slate-400">52mm Code 128 label. Printing outputs this label only, not the page around it.</p>
              </>
            ) : (
              <div className="space-y-2">
                <p className="text-[11px] text-slate-500">No barcode assigned. Generate one to make this product printable.</p>
                <button onClick={generateBarcode} disabled={generating} className="rounded-md bg-[#4714a1] px-3 py-1.5 text-[10px] font-bold text-white hover:bg-[#5419b5] disabled:opacity-50">{generating ? 'Generating...' : 'Generate Barcode'}</button>
              </div>
            )}
            {barcodeError && <p className="mt-2 text-[10px] font-semibold text-red-500">{barcodeError}</p>}
          </div>
        </Panel>

        <Panel title="Pricing Breakdown" icon={Tag}>
          <div className="space-y-2 text-[11px]">
             {[['Current Silver Rate', `₹${rate.toFixed(2)} / gm`], ['Net Weight', `${product.net_weight.toFixed(3)} gm`], ['Silver / Metal Value', inr(metalValue)], ['Making Charge', inr(makingValue)], ['Stone Charge', inr(stoneValue)], ['Other Charges', inr(otherValue)], ['Unit Price', inr(subtotal)]].map(([k, v]) => <div key={k} className="flex justify-between border-b border-slate-50 pb-1.5"><span className="text-slate-500">{k}</span><b>{v}</b></div>)}
             <div className="flex justify-between pt-2"><span className="font-bold">Selling Price (pre-GST)</span><span className="text-sm font-bold text-[#5419b5]">{inr(subtotal)}</span></div>
             {Number(product.compare_at_price) > 0 && (
               <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2">
                 <p className="text-[10px] font-bold uppercase text-amber-700">Shopify Storefront Compare-at Price</p>
                 <p className="mt-0.5 text-[11px] font-semibold text-amber-700">{inr(Number(product.compare_at_price))}</p>
                 <p className="mt-0.5 text-[9px] text-amber-600">Marketing only — does not affect ERP pricing or invoices.</p>
               </div>
             )}
          </div>
        </Panel>

        <div className="space-y-3">
          <Panel title="Stock Information" icon={Boxes}>
            <div className="grid grid-cols-2 gap-2">
              {[['Current Stock', String(product.stock_qty)], ['Available', String(product.stock_qty - product.reserved_qty)], ['Reserved', String(product.reserved_qty)], ['Sold', String(product.sold_qty)]].map(([k, v]) => <div key={k} className="rounded-lg border border-slate-100 p-2 text-center"><p className="text-[9px] text-slate-400">{k}</p><p className="mt-1 text-base font-bold">{v}</p></div>)}
            </div>
            <div className="mt-3 text-[10px] text-slate-400">Last Updated: {product.stock_updated_at ? new Date(product.stock_updated_at).toLocaleString() : '—'}</div>
          </Panel>

          <Panel title="Shopify Sync" icon={RefreshCw}>
            <div className="space-y-2 text-[11px]">
              <div className="flex justify-between"><span className="text-slate-500">Sync Status</span>{product.shopify_sync_status === 'Synced' ? <Badge color="green">Synced</Badge> : product.shopify_sync_status === 'Failed' ? <Badge color="red">Failed</Badge> : product.shopify_sync_status === 'Pending' ? <Badge color="amber">Pending</Badge> : <Badge color="slate">Not Synced</Badge>}</div>
              {[['Shopify Product ID', product.shopify_product_id || '—'], ['Shopify Variant ID', product.shopify_variant_id || '—'], ['Last Synced', product.shopify_last_sync ? new Date(product.shopify_last_sync).toLocaleString() : '—']].map(([k, v]) => <div key={k} className="flex justify-between border-b border-slate-50 pb-1.5"><span className="text-slate-500">{k}</span><b className="text-right text-[10px]">{v}</b></div>)}
               {syncMessage && <p className={`text-[10px] ${syncMessage.startsWith('Synced') ? 'text-emerald-600' : 'text-red-500'}`}>{syncMessage}</p>}
               <button onClick={syncToShopify} disabled={syncing} className="w-full rounded-md bg-[#4714a1] py-2 text-[10px] font-bold text-white hover:bg-[#5419b5] disabled:opacity-50">{syncing ? 'Syncing...' : 'Sync to Shopify'}</button>
            </div>
          </Panel>
        </div>
      </div>

      <Panel title="Storefront (Shopify)" icon={Tag}>
        {product.description ? <p className="mb-3 text-[11px] text-slate-600">{product.description}</p> : null}
        <div className="space-y-2 text-[11px]">
          {[['Vendor', product.vendor || '—'], ['Product Type', product.product_type || '—'], ['Handle', product.handle || '—']].map(([k, v]) => <div key={k} className="flex justify-between border-b border-slate-50 pb-1.5"><span className="text-slate-500">{k}</span><b className="text-right">{v}</b></div>)}
          <div className="flex flex-wrap gap-1 pt-1">
            {product.tags?.length ? product.tags.map((t) => <Badge key={t} color="slate">{t}</Badge>) : <span className="text-slate-400">No tags</span>}
          </div>
          <div className="flex flex-wrap items-center gap-1 pt-1">
            <span className="text-slate-500">Collections:</span>
            {collections.length ? collections.map((c) => <Badge key={c.id} color="violet">{c.name}</Badge>) : <span className="text-slate-400">None</span>}
          </div>
        </div>
      </Panel>

      <Panel title="Stock History" icon={TrendingUp}>
        {history.length === 0 ? <EmptyState message="No stock movements recorded" /> : (
          <div className="flex items-center gap-1 overflow-x-auto pb-2">
            {history.slice(0, 10).reverse().map((h, i) => (
              <div key={h.id} className="flex items-center">
                <div className="min-w-[110px] rounded-lg border border-slate-100 p-2 text-center">
                  <p className="text-[8px] font-bold uppercase text-slate-400">{h.movement_type}</p>
                  <p className={`mt-1 text-sm font-bold ${h.quantity_change > 0 ? 'text-emerald-600' : h.quantity_change < 0 ? 'text-red-500' : 'text-slate-600'}`}>{h.quantity_change > 0 ? '+' : ''}{h.quantity_change}</p>
                  <p className="text-[8px] text-slate-400">Qty: {h.resulting_qty}</p>
                  <p className="text-[8px] text-slate-400">{new Date(h.created_at).toLocaleDateString()}</p>
                </div>
                {i < history.length - 1 && <div className="h-[2px] w-6 bg-slate-200" />}
              </div>
            ))}
          </div>
        )}
      </Panel>

      {sheet}
    </div>
  );
}

function ProductForm({ product, onClose, onSaved }: { product: Product | null; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState({
    name: product?.name || '', sku: product?.sku || '', barcode: product?.barcode || '', category: product?.category || 'Silver',
    collection: product?.collection || '', purity: '92.5', hallmark: product?.hallmark || '',
    gross_weight: product?.gross_weight || 0, net_weight: product?.net_weight || 0, stone_weight: product?.stone_weight || 0,
    making_charge: product?.making_charge || 0, stone_charge: product?.stone_charge || 0, other_charge: product?.other_charge || 0,
    gst_rate: 3, stock_qty: product?.stock_qty || 0, min_stock_qty: product?.min_stock_qty || 5,
    status: product?.status || 'Active',
    description: product?.description || '',
    seo_title: product?.seo_title || '',
    seo_description: product?.seo_description || '',
    compare_at_price: Number(product?.compare_at_price) > 0 ? Number(product?.compare_at_price) : 0,
    vendor: product?.vendor || '',
    product_type: product?.product_type || '',
    handle: product?.handle || '',
    tags: Array.isArray(product?.tags) ? product.tags.join(', ') : '',
  });
  const [allCollections, setAllCollections] = useState<ProductCollection[]>([]);
  const [selectedCollections, setSelectedCollections] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api<ProductCollection[]>('/api/collections').then(setAllCollections).catch(() => setAllCollections([]));
    if (product) {
      api<ProductCollection[]>(`/api/products/${product.id}/collections`).then((rows) => setSelectedCollections(rows.map((c) => c.id))).catch(() => setSelectedCollections([]));
    }
  }, [product]);

  async function save() {
    if (!form.name || !form.sku) { setErr('Name and SKU are required'); return; }
    if (form.handle && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(form.handle)) { setErr('Handle must be URL-safe (lowercase letters, digits and hyphens)'); return; }
    setSaving(true);
    // `barcode` is deliberately excluded from the generic product write: the
    // API rejects it there and only accepts a change through the audited
    // PUT /api/products/:id/barcode endpoint, so a label swap is always
    // attributable to a user rather than an incidental form submit.
    const { barcode, ...rest } = form;
    const payload: any = {
      ...rest,
      vendor: form.vendor || null,
      product_type: form.product_type || null,
      handle: form.handle || null,
      compare_at_price: Number(form.compare_at_price) > 0 ? Number(form.compare_at_price) : null,
      seo_title: form.seo_title.trim() || null,
      seo_description: form.seo_description.trim() || null,
      tags: form.tags.split(',').map((t) => t.trim()).filter(Boolean),
    };
    let savedId = product?.id;
    try {
      if (product) {
        await api(`/api/products/${product.id}`, { method: 'PUT', body: JSON.stringify(payload) });
        if (barcode.trim() !== (product.barcode || '')) {
          await api(`/api/products/${product.id}/barcode`, { method: 'PUT', body: JSON.stringify({ barcode }) });
        }
      } else {
        const created = await api<Product>('/api/products', { method: 'POST', body: JSON.stringify({ ...payload, barcode }) });
        savedId = created.id;
      }
      if (savedId) {
        await api(`/api/products/${savedId}/collections`, { method: 'PUT', body: JSON.stringify({ collectionIds: selectedCollections }) });
      }
    } catch (error) {
      setErr(error instanceof Error ? error.message : 'Unable to save product');
      setSaving(false);
      return;
    }
    setSaving(false);
    onSaved();
  }

  const field = (key: string, label: string, type: string = 'text') => (
    <div><label className="text-[9px] font-bold uppercase text-slate-400">{label}</label>
      <input type={type} value={(form as any)[key]} onChange={(e) => setForm({ ...form, [key]: type === 'number' ? +e.target.value : e.target.value })} className="mt-1 h-9 w-full rounded-md border border-slate-200 px-3 text-[11px] outline-none focus:border-[#6f39bd]" /></div>
  );

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/30 p-4" onClick={onClose}>
      <div className="w-full max-w-2xl rounded-xl bg-white p-5 shadow-xl max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-center justify-between"><p className="text-sm font-bold">{product ? 'Edit Product' : 'Add New Product'}</p><button onClick={onClose}><X size={16} /></button></div>
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">{field('name', 'Product Name *')}{field('sku', 'SKU *')}</div>
          <div className="grid grid-cols-3 gap-3">{field('category', 'Category')}{field('collection', 'Collection')}
            <div><label className="text-[9px] font-bold uppercase text-slate-400">Barcode</label>
              <input value={form.barcode} onChange={(e) => setForm({ ...form, barcode: e.target.value })} placeholder="Leave blank to auto-assign" className="mt-1 h-9 w-full rounded-md border border-slate-200 px-3 text-[11px] outline-none focus:border-[#6f39bd]" />
              <p className="mt-1 text-[9px] text-slate-400">Codes starting with OPL are reserved for the system. Replacing a barcode is recorded in the audit log.</p>
            </div>
          </div>
          {form.barcode.trim() ? (
            <div className="rounded-lg border border-slate-100 p-3">
              <p className="mb-2 text-[9px] font-bold uppercase text-slate-400">Label preview</p>
              <ProductLabel product={{ name: form.name, sku: form.sku, purity: form.purity, net_weight: form.net_weight, barcode: form.barcode.trim() }} />
            </div>
          ) : null}
          <div className="grid grid-cols-3 gap-3">
            <div><label className="text-[9px] font-bold uppercase text-slate-400">Purity</label>
              <div className="mt-1 flex h-9 items-center rounded-md border border-slate-200 bg-slate-50 px-3 text-[11px] text-slate-700">92.5 (Sterling Silver)</div></div>
            {field('hallmark', 'Hallmark Info')}
            <div><label className="text-[9px] font-bold uppercase text-slate-400">GST Rate %</label>
              <div className="mt-1 flex h-9 items-center rounded-md border border-slate-200 bg-slate-50 px-3 text-[11px] text-slate-700">3%</div></div>
          </div>
          <div className="grid grid-cols-3 gap-3">{field('gross_weight', 'Gross Weight (g)', 'number')}{field('net_weight', 'Net Weight (g)', 'number')}{field('stone_weight', 'Stone Weight (g)', 'number')}</div>
          <div className="grid grid-cols-3 gap-3">{field('making_charge', 'Making Charge', 'number')}{field('stone_charge', 'Stone Charge', 'number')}{field('other_charge', 'Other Charges', 'number')}</div>
          <div className="grid grid-cols-3 gap-3">{field('stock_qty', 'Stock Qty', 'number')}{field('min_stock_qty', 'Min Stock Level', 'number')}
            <div><label className="text-[9px] font-bold uppercase text-slate-400">Status</label>
              <select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })} className="mt-1 h-9 w-full rounded-md border border-slate-200 px-2 text-[11px] outline-none">
                {['Active', 'Inactive'].map((s) => <option key={s}>{s}</option>)}
              </select>
            </div>
          </div>
          <div className="grid grid-cols-3 gap-3">{field('vendor', 'Vendor')}{field('product_type', 'Product Type')}{field('handle', 'Handle (URL-safe)')}</div>
          <div className="grid grid-cols-2 gap-3">{field('tags', 'Tags (comma separated)')}{field('compare_at_price', 'Compare-at Price', 'number')}</div>
          <ProductSeoCard
            description={form.description}
            seoTitle={form.seo_title}
            seoDescription={form.seo_description}
            onDescriptionChange={(description) => setForm({ ...form, description })}
            onSeoTitleChange={(seo_title) => setForm({ ...form, seo_title })}
            onSeoDescriptionChange={(seo_description) => setForm({ ...form, seo_description })}
          />
          {product?.id && (
            <div className="rounded-lg border border-slate-100 p-3">
              <ProductMediaManager productId={product.id} />
            </div>
          )}
          {allCollections.length > 0 && (
            <div>
              <label className="text-[9px] font-bold uppercase text-slate-400">Collections</label>
              <div className="mt-1 grid grid-cols-2 gap-1.5">
                {allCollections.map((c) => (
                  <label key={c.id} className="flex cursor-pointer items-center gap-2 rounded-md border border-slate-100 px-2 py-1.5 text-[11px]">
                    <input type="checkbox" checked={selectedCollections.includes(c.id)} onChange={(e) => setSelectedCollections(e.target.checked ? [...selectedCollections, c.id] : selectedCollections.filter((id) => id !== c.id))} className="accent-[#4714a1]" />
                    <span className="truncate">{c.name}</span>
                  </label>
                ))}
              </div>
            </div>
          )}
          {err && <p className="text-[10px] font-semibold text-red-500">{err}</p>}
          <button onClick={save} disabled={saving} className="w-full rounded-md bg-[#4714a1] py-2.5 text-[11px] font-bold text-white hover:bg-[#5419b5] disabled:opacity-50">{saving ? 'Saving...' : product ? 'Update Product' : 'Create Product'}</button>
        </div>
      </div>
    </div>
  );
}
