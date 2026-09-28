import { useEffect, useRef } from 'react';
import JsBarcode from 'jsbarcode';
import { type Product } from '@/lib/types';

export type LabelData = Pick<Product, 'sku' | 'name' | 'purity' | 'net_weight' | 'barcode'>;

type ProductLabelProps = {
  product: LabelData;
  price?: string;
};

export function ProductLabel({ product, price }: ProductLabelProps) {
  const barcodeRef = useRef<SVGSVGElement>(null);
  const barcode = product.barcode;

  useEffect(() => {
    if (!barcodeRef.current || !barcode) return;
    JsBarcode(barcodeRef.current, barcode, {
      format: 'CODE128',
      width: 1.6,
      height: 34,
      displayValue: true,
      fontSize: 12,
      font: 'monospace',
      textMargin: 2,
      margin: 4,
      lineColor: '#000000',
      background: '#ffffff',
    });
  }, [barcode]);

  return (
    <div className="inline-flex w-[52mm] flex-col gap-1 border border-slate-300 bg-white p-2 text-black">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-sm font-semibold tracking-wide">{product.sku}</span>
        {price ? <span className="text-sm font-semibold">{price}</span> : null}
      </div>
      <div className="line-clamp-2 text-[10px] leading-tight">{product.name}</div>
      {product.purity ? (
        <div className="text-[10px]">
          {product.purity}
          {product.net_weight ? ` · ${product.net_weight}g` : ''}
        </div>
      ) : null}
      {barcode ? (
        <svg ref={barcodeRef} className="h-[42px] w-full" data-testid="barcode-svg" />
      ) : (
        <div className="border border-dashed border-red-400 p-1 text-center text-[10px] text-red-600">
          No barcode
        </div>
      )}
    </div>
  );
}
