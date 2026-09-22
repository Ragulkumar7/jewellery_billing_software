import { useEffect, useId, useRef, useState } from 'react';
import { Gem, GripVertical, RefreshCw, Trash2, UploadCloud } from 'lucide-react';
import { api, apiUpload } from '@/lib/api';
import type { ProductMedia } from '@/lib/types';

const MAX_MEDIA = 10;
const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const MAX_ALT = 255;
const ACCEPTED_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

function Placeholder({ size }: { size: number }) {
  return (
    <div className="grid place-items-center rounded-md bg-purple-50 text-[#6f39bd]" style={{ width: size, height: size }}>
      <Gem size={Math.round(size * 0.35)} />
    </div>
  );
}

export function ProductThumb({ src, alt, size = 48 }: { src: string | null | undefined; alt?: string | null; size?: number }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) return <Placeholder size={size} />;
  return (
    <img
      src={src}
      alt={alt ?? ''}
      width={size}
      height={size}
      loading="lazy"
      onError={() => setFailed(true)}
      className="rounded-md object-cover"
      style={{ width: size, height: size }}
    />
  );
}

export function ImageUploadZone({
  productId,
  existingCount,
  onUploaded,
  onError,
}: {
  productId: string;
  existingCount: number;
  onUploaded: (row: ProductMedia) => void;
  onError: (message: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [jobs, setJobs] = useState<{ id: string; name: string; percent: number; failed: boolean }[]>([]);

  const remaining = MAX_MEDIA - existingCount - jobs.length;

  async function uploadFiles(files: File[]) {
    for (const file of files) {
      if (remaining <= 0) {
        onError(`A product can have at most ${MAX_MEDIA} images`);
        break;
      }
      if (file.size > MAX_MEDIA_BYTES) {
        onError(`"${file.name}" exceeds the 10MB upload limit`);
        continue;
      }
      if (!ACCEPTED_TYPES.includes(file.type)) {
        onError(`"${file.name}" is not a supported image (JPEG, PNG or WebP)`);
        continue;
      }
      const jobId = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      setJobs((jobs) => [...jobs, { id: jobId, name: file.name, percent: 0, failed: false }]);
      const form = new FormData();
      form.append('file', file);
      try {
        const row = await apiUpload<ProductMedia>(`/api/products/${productId}/media`, form, (percent) =>
          setJobs((jobs) => jobs.map((job) => (job.id === jobId ? { ...job, percent } : job))),
        );
        setJobs((jobs) => jobs.filter((job) => job.id !== jobId));
        onUploaded(row);
      } catch (error) {
        setJobs((jobs) => jobs.map((job) => (job.id === jobId ? { ...job, failed: true } : job)));
        onError(error instanceof Error ? error.message : 'Image upload failed');
      }
    }
  }

  return (
    <div>
      <div
        role="button"
        tabIndex={0}
        aria-label="Upload product images — drag and drop or click to browse"
        onClick={() => inputRef.current?.click()}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            inputRef.current?.click();
          }
        }}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          void uploadFiles(Array.from(event.dataTransfer.files));
        }}
        className={`cursor-pointer rounded-lg border-2 border-dashed px-3 py-5 text-center ${dragging ? 'border-[#6f39bd] bg-purple-50' : 'border-slate-200 hover:border-[#6f39bd]'}`}
      >
        <UploadCloud size={20} className="mx-auto text-slate-400" />
        <p className="mt-1 text-[10px] font-semibold text-slate-500">Drag & drop images here, or click to browse</p>
        <p className="mt-0.5 text-[9px] text-slate-400">JPEG / PNG / WebP · up to 10MB each · max {MAX_MEDIA} images</p>
        <input
          ref={inputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          multiple
          className="hidden"
          aria-label="Choose image files"
          onChange={(event) => {
            void uploadFiles(Array.from(event.target.files ?? []));
            event.target.value = '';
          }}
        />
      </div>
      {jobs.length > 0 && (
        <ul className="mt-2 space-y-1">
          {jobs.map((job) => (
            <li key={job.id} className="flex items-center gap-2 text-[10px]">
              <span className="w-32 truncate text-slate-600">{job.name}</span>
              <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100">
                <div
                  className={`h-full rounded-full ${job.failed ? 'bg-red-400' : 'bg-[#6f39bd]'}`}
                  style={{ width: `${job.failed ? 100 : job.percent}%` }}
                />
              </div>
              <span className={`w-28 text-right ${job.failed ? 'text-red-500' : job.percent >= 100 ? 'font-semibold text-[#6f39bd]' : 'text-slate-400'}`}>
                {job.failed ? 'Failed' : job.percent >= 100 ? 'Uploading to Shopify…' : `Uploading… ${job.percent}%`}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function AltTextEditor({ value, onCommit }: { value: string | null; onCommit: (alt: string) => void }) {
  const [draft, setDraft] = useState(value ?? '');
  const inputId = useId();
  const dirty = draft !== (value ?? '');

  return (
    <div>
      <label className="text-[8px] font-bold uppercase text-slate-400" htmlFor={inputId}>Alt text</label>
      <input
        id={inputId}
        value={draft}
        maxLength={MAX_ALT}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          if (dirty) onCommit(draft.trim());
        }}
        className="mt-0.5 h-6 w-full rounded border border-slate-200 px-1.5 text-[9px] outline-none focus:border-[#6f39bd]"
      />
      <p className={`mt-0.5 text-right text-[8px] ${draft.length > 230 ? 'font-semibold text-amber-600' : 'text-slate-400'}`}>{draft.length}/{MAX_ALT}</p>
    </div>
  );
}

export function ImageReorderList({
  items,
  onReorder,
  onAlt,
  onDelete,
  onRetrySync,
}: {
  items: ProductMedia[];
  onReorder: (orderedIds: string[]) => void;
  onAlt: (mediaId: string, alt: string) => void;
  onDelete: (mediaId: string) => void;
  onRetrySync: (mediaId: string) => void;
}) {
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);
  const [armingDelete, setArmingDelete] = useState<string | null>(null);

  function statusBadge(row: ProductMedia) {
    if (row.sync_status === 'synced') return <span className="rounded bg-emerald-100 px-1 py-0.5 text-[8px] font-bold text-emerald-700">Synced</span>;
    if (row.sync_status === 'failed') return (
      <span className="flex items-center gap-1 rounded bg-red-100 px-1 py-0.5 text-[8px] font-bold text-red-600">
        Shopify Sync Failed
        <button
          type="button"
          title="Retry sync"
          aria-label={`Retry sync for ${row.filename ?? 'image'}`}
          onClick={(event) => { event.stopPropagation(); onRetrySync(row.id); }}
          className="flex items-center gap-0.5 rounded bg-red-600 px-1 py-0.5 text-[8px] font-bold text-white hover:bg-red-700"
        >
          <RefreshCw size={8} /> Retry
        </button>
      </span>
    );
    return <span className="rounded bg-amber-100 px-1 py-0.5 text-[8px] font-bold text-amber-700">Pending sync</span>;
  }

  return (
    <div>
      <ul className="mt-2 grid grid-cols-3 gap-2">
        {items.map((item, index) => (
          <li
            key={item.id}
            draggable
            onDragStart={() => setDragIndex(index)}
            onDragOver={(event) => {
              event.preventDefault();
              if (dragIndex !== null) setOverIndex(index);
            }}
            onDrop={() => {
              if (dragIndex !== null && overIndex !== null && dragIndex !== overIndex) {
                const next = [...items];
                const [moved] = next.splice(dragIndex, 1);
                next.splice(overIndex, 0, moved);
                onReorder(next.map((row) => row.id));
              }
              setDragIndex(null);
              setOverIndex(null);
            }}
            onDragEnd={() => {
              setDragIndex(null);
              setOverIndex(null);
            }}
            className={`rounded-lg border p-1.5 ${overIndex === index && dragIndex !== null ? 'border-[#6f39bd] bg-purple-50' : 'border-slate-100'}`}
          >
            <div className="relative">
              <ProductThumb src={item.src} alt={item.alt} size={64} />
              <span className="absolute left-1 top-1 flex items-center gap-1 rounded bg-black/60 px-1 py-0.5 text-[8px] font-bold text-white">
                <GripVertical size={9} />
                {index + 1}
              </span>
              {item.position === 0 && <span className="absolute right-1 top-1 rounded bg-[#4714a1] px-1 py-0.5 text-[8px] font-bold text-white">Primary</span>}
            </div>
            <div className="mt-1 flex items-center gap-1">{statusBadge(item)}</div>
            <div className="mt-1">
              <AltTextEditor value={item.alt} onCommit={(alt) => onAlt(item.id, alt)} />
            </div>
            <button
              onClick={() => {
                if (armingDelete === item.id) {
                  onDelete(item.id);
                  setArmingDelete(null);
                } else {
                  setArmingDelete(item.id);
                }
              }}
              className={`mt-1 flex w-full items-center justify-center gap-1 rounded py-1 text-[9px] font-semibold ${armingDelete === item.id ? 'bg-red-600 text-white' : 'border border-red-200 text-red-500 hover:bg-red-50'}`}
            >
              <Trash2 size={10} />
              {armingDelete === item.id ? 'Confirm delete' : 'Delete'}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ProductMediaManager({ productId }: { productId: string }) {
  const [media, setMedia] = useState<ProductMedia[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    try {
      setMedia(await api<ProductMedia[]>(`/api/products/${productId}/media`));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Unable to load product images');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, [productId]);

  async function reorder(orderedIds: string[]) {
    try {
      setMedia(await api<ProductMedia[]>(`/api/products/${productId}/media/reorder`, { method: 'PATCH', body: JSON.stringify({ orderedIds }) }));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Unable to reorder images');
    }
  }

  async function updateAlt(mediaId: string, alt: string) {
    try {
      setMedia((rows) => rows.map((row) => (row.id === mediaId ? { ...row, alt } : row)));
      await api<ProductMedia>(`/api/products/${productId}/media/${mediaId}`, { method: 'PATCH', body: JSON.stringify({ alt }) });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Unable to update alt text');
      void load();
    }
  }

  async function remove(mediaId: string) {
    try {
      await api(`/api/products/${productId}/media/${mediaId}`, { method: 'DELETE' });
      void load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Unable to delete image');
    }
  }

  // Row-level retry re-runs the product sync: the sync pushes the stored
  // Shopify media id (or re-uploads the stored src for legacy rows) and flips
  // sync_status back to synced on success.
  async function retrySync(_mediaId: string) {
    try {
      await api(`/api/shopify/sync/product/${productId}`, { method: 'POST' });
      void load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Unable to retry Shopify sync');
    }
  }

  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <p className="text-[9px] font-bold uppercase text-slate-400">Storefront Images</p>
        <span className="text-[9px] text-slate-400">{media.length}/{MAX_MEDIA}</span>
      </div>
      {error && <p className="mb-1 rounded-md bg-red-50 px-2 py-1 text-[9px] font-semibold text-red-600">{error}</p>}
      {loading ? (
        <p className="text-[10px] text-slate-400">Loading images…</p>
      ) : (
        <>
          <ImageUploadZone productId={productId} existingCount={media.length} onUploaded={(row) => setMedia((rows) => [...rows, row])} onError={setError} />
          {media.length > 0 && <ImageReorderList items={media} onReorder={(ids) => void reorder(ids)} onAlt={(id, alt) => void updateAlt(id, alt)} onDelete={(id) => void remove(id)} onRetrySync={(id) => void retrySync(id)} />}
        </>
      )}
    </div>
  );
}