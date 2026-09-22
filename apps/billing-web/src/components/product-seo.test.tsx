import '@testing-library/jest-dom/vitest';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ProductSeoCard } from './product-seo';

describe('ProductSeoCard', () => {
  it('shows character counters for description, seo title and seo description', () => {
    render(
      <ProductSeoCard
        description="abc"
        seoTitle="Tiger bangle"
        seoDescription="Handmade"
        onDescriptionChange={vi.fn()}
        onSeoTitleChange={vi.fn()}
        onSeoDescriptionChange={vi.fn()}
      />,
    );
    expect(screen.getByText('3/5000')).toBeInTheDocument();
    expect(screen.getByText('12/70')).toBeInTheDocument();
    expect(screen.getByText('8/320')).toBeInTheDocument();
  });

  it('reports edits through the change callbacks', () => {
    const onSeoTitleChange = vi.fn();
    const onDescriptionChange = vi.fn();
    render(
      <ProductSeoCard
        description=""
        seoTitle=""
        seoDescription=""
        onDescriptionChange={onDescriptionChange}
        onSeoTitleChange={onSeoTitleChange}
        onSeoDescriptionChange={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText('SEO Title'), { target: { value: 'Antique bangle' } });
    expect(onSeoTitleChange).toHaveBeenCalledWith('Antique bangle');
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'A silver bangle' } });
    expect(onDescriptionChange).toHaveBeenCalledWith('A silver bangle');
  });

  it('explains the blank-field fallbacks used at sync time', () => {
    render(
      <ProductSeoCard
        description=""
        seoTitle=""
        seoDescription=""
        onDescriptionChange={vi.fn()}
        onSeoTitleChange={vi.fn()}
        onSeoDescriptionChange={vi.fn()}
      />,
    );
    expect(screen.getByPlaceholderText(/falls back to the product name/i)).toBeInTheDocument();
    expect(screen.getByText(/first 160 characters/i)).toBeInTheDocument();
  });
});