import { useId } from 'react';

export const SEO_TITLE_MAX = 70;
export const SEO_DESCRIPTION_MAX = 320;
export const STOREFRONT_DESCRIPTION_MAX = 5000;

export function ProductSeoCard(props: {
  description: string;
  seoTitle: string;
  seoDescription: string;
  onDescriptionChange: (value: string) => void;
  onSeoTitleChange: (value: string) => void;
  onSeoDescriptionChange: (value: string) => void;
}) {
  const { description, seoTitle, seoDescription, onDescriptionChange, onSeoTitleChange, onSeoDescriptionChange } = props;
  const descriptionId = useId();
  const seoTitleId = useId();
  const seoDescriptionId = useId();
  return (
    <div className="rounded-lg border border-slate-100 p-3">
      <p className="text-[10px] font-bold uppercase text-slate-400">Storefront & SEO</p>
      <div className="mt-2 space-y-3">
        <div>
          <div className="flex items-center justify-between">
            <label htmlFor={descriptionId} className="text-[9px] font-bold uppercase text-slate-400">Description</label>
            <span className="text-[9px] text-slate-400">{description.length}/{STOREFRONT_DESCRIPTION_MAX}</span>
          </div>
          <textarea id={descriptionId} value={description} maxLength={STOREFRONT_DESCRIPTION_MAX} onChange={(e) => onDescriptionChange(e.target.value)} rows={2} className="mt-1 w-full rounded-md border border-slate-200 px-3 py-2 text-[11px] outline-none focus:border-[#6f39bd]" />
          <p className="mt-0.5 text-[9px] text-slate-400">Plain text — rendered as HTML on the Shopify storefront at sync.</p>
        </div>
        <div>
          <div className="flex items-center justify-between">
            <label htmlFor={seoTitleId} className="text-[9px] font-bold uppercase text-slate-400">SEO Title</label>
            <span className="text-[9px] text-slate-400">{seoTitle.length}/{SEO_TITLE_MAX}</span>
          </div>
          <input id={seoTitleId} value={seoTitle} maxLength={SEO_TITLE_MAX} onChange={(e) => onSeoTitleChange(e.target.value)} placeholder="Blank falls back to the product name at sync" className="mt-1 h-9 w-full rounded-md border border-slate-200 px-3 text-[11px] outline-none focus:border-[#6f39bd]" />
          <p className="mt-0.5 text-[9px] text-slate-400">Search shows ~60-70 characters. Keep the key words front-loaded.</p>
        </div>
        <div>
          <div className="flex items-center justify-between">
            <label htmlFor={seoDescriptionId} className="text-[9px] font-bold uppercase text-slate-400">SEO Description</label>
            <span className="text-[9px] text-slate-400">{seoDescription.length}/{SEO_DESCRIPTION_MAX}</span>
          </div>
          <textarea id={seoDescriptionId} value={seoDescription} maxLength={SEO_DESCRIPTION_MAX} onChange={(e) => onSeoDescriptionChange(e.target.value)} rows={3} className="mt-1 w-full rounded-md border border-slate-200 px-3 py-2 text-[11px] outline-none focus:border-[#6f39bd]" />
          <p className="mt-0.5 text-[9px] text-slate-400">Blank falls back to the first 160 characters of the description at sync. Search shows ~155-320 characters.</p>
        </div>
      </div>
    </div>
  );
}