import { useRef, useState } from 'react';
import { ScanLine } from 'lucide-react';
import { type Product } from '@/lib/types';
import { describeScan, resolveScan, type BarcodeLookup, type ScanResolution } from '@/lib/barcode-lookup';

type BarcodeScannerProps = {
  onFound: (product: Product) => void;
  lookup?: BarcodeLookup;
  disabled?: boolean;
  placeholder?: string;
};

export function BarcodeScanner({ onFound, lookup, disabled, placeholder }: BarcodeScannerProps) {
  const [value, setValue] = useState('');
  const [result, setResult] = useState<ScanResolution | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const raw = value.trim();
    if (!raw || busy) return;
    setBusy(true);
    const resolution = await resolveScan(raw, lookup);
    setResult(resolution);
    if (resolution.kind === 'found') {
      onFound(resolution.product);
      setValue('');
    }
    setBusy(false);
    inputRef.current?.focus();
  }

  const failed = result !== null && result.kind !== 'found' && result.kind !== 'empty';

  return (
    <form onSubmit={handleSubmit} className="flex w-full flex-col gap-1 sm:flex-row sm:items-start">
      <div className="flex items-center gap-2">
        <div className="flex h-9 items-center gap-2 rounded-md border border-slate-200 bg-white px-2 focus-within:border-emerald-400">
          <ScanLine size={15} className="shrink-0 text-slate-400" />
          <input
            ref={inputRef}
            aria-label="Scan barcode"
            value={value}
            disabled={disabled}
            onChange={(e) => { setValue(e.target.value); setResult(null); }}
            placeholder={placeholder || 'Scan barcode...'}
            className="w-40 bg-transparent text-xs outline-none disabled:opacity-50"
          />
        </div>
        <button
          type="submit"
          disabled={disabled || busy || !value.trim()}
          className="h-9 rounded-md bg-[#5419b5] px-3 text-xs font-semibold text-white disabled:opacity-50"
        >
          {busy ? '...' : 'Add'}
        </button>
      </div>
      {result !== null && result.kind !== 'empty' ? (
        <p
          role="status"
          className={`self-center text-[11px] font-semibold ${failed ? 'text-red-600' : 'text-emerald-700'}`}
        >
          {describeScan(result)}
        </p>
      ) : null}
    </form>
  );
}
