import '@testing-library/jest-dom/vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AltTextEditor, ImageReorderList, ImageUploadZone, ProductMediaManager, ProductThumb } from './product-media';
import type { ProductMedia } from '@/lib/types';

const { apiMock, apiUploadMock } = vi.hoisted(() => ({ apiMock: vi.fn(), apiUploadMock: vi.fn() }));

vi.mock('@/lib/api', () => ({ api: apiMock, apiUpload: apiUploadMock }));

function row(id: string, position: number, overrides: Partial<ProductMedia> = {}): ProductMedia {
  return {
    id,
    product_id: 'p1',
    upload_id: `u-${id}`,
    src: `https://cdn.test/${id}.jpg`,
    alt: `Alt ${id}`,
    media_content_type: 'image/jpeg',
    position,
    width: 800,
    height: 800,
    file_size: 2048,
    filename: `${id}.jpg`,
    thumb_url: `https://cdn.test/${id}-thumb.jpg`,
    card_url: null,
    large_url: null,
    shopify_media_id: null,
    sync_status: 'pending',
    synced_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const rows = [row('a', 0), row('b', 1), row('c', 2)];

beforeEach(() => {
  apiMock.mockReset();
  apiUploadMock.mockReset();
});

describe('ProductThumb', () => {
  it('renders the placeholder when no src is provided', () => {
    const { container } = render(<ProductThumb src={null} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.bg-purple-50')).toBeInTheDocument();
  });

  it('falls back to the placeholder when the image fails to load', () => {
    const { container } = render(<ProductThumb src="https://cdn.test/broken.jpg" alt="broken" />);
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    fireEvent.error(img as HTMLImageElement);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.bg-purple-50')).toBeInTheDocument();
  });
});

describe('ImageUploadZone', () => {
  it('triggers a POST upload with the selected file', async () => {
    const uploaded = vi.fn();
    const onError = vi.fn();
    apiUploadMock.mockResolvedValue(row('d', 3));
    render(<ImageUploadZone productId="p1" existingCount={3} onUploaded={uploaded} onError={onError} />);

    const file = new File(['fake-image-bytes'], 'ring.png', { type: 'image/png' });
    fireEvent.change(screen.getByLabelText('Choose image files'), { target: { files: [file] } });

    await waitFor(() => expect(apiUploadMock).toHaveBeenCalled());
    const [path, form] = apiUploadMock.mock.calls[0] as [string, FormData, (p: number) => void];
    expect(path).toBe('/api/products/p1/media');
    expect(form.get('file')).toBe(file);
    expect(uploaded).toHaveBeenCalledWith(expect.objectContaining({ id: 'd' }));
    expect(onError).not.toHaveBeenCalled();
  });

  it('surfaces an error when the upload fails', async () => {
    const onError = vi.fn();
    apiUploadMock.mockRejectedValue(new Error('Too many images'));
    render(<ImageUploadZone productId="p1" existingCount={0} onUploaded={vi.fn()} onError={onError} />);

    const file = new File(['data'], 'ring.png', { type: 'image/png' });
    fireEvent.change(screen.getByLabelText('Choose image files'), { target: { files: [file] } });

    await waitFor(() => expect(onError).toHaveBeenCalledWith('Too many images'));
  });
});

describe('ImageReorderList', () => {
  it('calls onReorder with the new ordered ids after a drop', () => {
    const onReorder = vi.fn();
    render(<ImageReorderList items={rows} onReorder={onReorder} onAlt={vi.fn()} onDelete={vi.fn()} onRetrySync={vi.fn()} />);

    const lis = screen.getAllByRole('listitem');
    expect(lis).toHaveLength(3);
    fireEvent.dragStart(lis[0]);
    fireEvent.dragOver(lis[2]);
    fireEvent.drop(lis[2]);

    expect(onReorder).toHaveBeenCalledWith(['b', 'c', 'a']);
  });

  it('shows position indicators', () => {
    render(<ImageReorderList items={rows} onReorder={vi.fn()} onAlt={vi.fn()} onDelete={vi.fn()} onRetrySync={vi.fn()} />);
    expect(screen.getByText('Primary')).toBeInTheDocument();
    expect(screen.getByText('2')).toBeInTheDocument();
    expect(screen.getByText('3')).toBeInTheDocument();
  });

  it('shows a Pending sync badge for un-synced rows', () => {
    render(<ImageReorderList items={[row('a', 0, { sync_status: 'pending' })]} onReorder={vi.fn()} onAlt={vi.fn()} onDelete={vi.fn()} onRetrySync={vi.fn()} />);
    expect(screen.getByText('Pending sync')).toBeInTheDocument();
  });

  it('shows Retry for failed sync rows and triggers the retry callback', () => {
    const onRetrySync = vi.fn();
    render(<ImageReorderList items={[row('a', 0, { sync_status: 'failed' })]} onReorder={vi.fn()} onAlt={vi.fn()} onDelete={vi.fn()} onRetrySync={onRetrySync} />);
    expect(screen.getByText('Shopify Sync Failed')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /retry sync/i }));
    expect(onRetrySync).toHaveBeenCalledWith('a');
  });

  it('shows a Synced badge for synced rows (no retry)', () => {
    render(<ImageReorderList items={[row('a', 0, { sync_status: 'synced' })]} onReorder={vi.fn()} onAlt={vi.fn()} onDelete={vi.fn()} onRetrySync={vi.fn()} />);
    expect(screen.getByText('Synced')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry sync/i })).toBeNull();
  });

  it('requires a confirmation click before deleting', () => {
    const onDelete = vi.fn();
    render(<ImageReorderList items={[row('a', 0)]} onReorder={vi.fn()} onAlt={vi.fn()} onDelete={onDelete} onRetrySync={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /delete/i }));
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /confirm delete/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /confirm delete/i }));
    expect(onDelete).toHaveBeenCalledWith('a');
  });
});

describe('AltTextEditor', () => {
  it('shows the 255 character counter and commits on blur', () => {
    const onCommit = vi.fn();
    render(<AltTextEditor value="hello" onCommit={onCommit} />);

    expect(screen.getByText('5/255')).toBeInTheDocument();
    const input = screen.getByLabelText('Alt text');
    fireEvent.change(input, { target: { value: 'new alt' } });
    fireEvent.blur(input);

    expect(onCommit).toHaveBeenCalledWith('new alt');
  });
});

describe('ProductMediaManager', () => {
  it('loads media and sends a PATCH reorder with orderedIds', async () => {
    apiMock.mockResolvedValue(rows);
    render(<ProductMediaManager productId="p1" />);

    const lis = await screen.findAllByRole('listitem');
    expect(lis).toHaveLength(3);

    fireEvent.dragStart(lis[0]);
    fireEvent.dragOver(lis[2]);
    fireEvent.drop(lis[2]);

    await waitFor(() =>
      expect(apiMock).toHaveBeenCalledWith('/api/products/p1/media/reorder', {
        method: 'PATCH',
        body: JSON.stringify({ orderedIds: ['b', 'c', 'a'] }),
      }),
    );
  });

  it('deletes media through the DELETE endpoint after confirmation', async () => {
    apiMock.mockResolvedValue(rows);
    render(<ProductMediaManager productId="p1" />);

    const lis = await screen.findAllByRole('listitem');
    const deleteButtons = lis[0].querySelectorAll('button');
    const deleteButton = Array.from(deleteButtons).find((button) => button.textContent?.includes('Delete'));
    expect(deleteButton).toBeDefined();

    fireEvent.click(deleteButton as HTMLButtonElement);
    fireEvent.click(screen.getByRole('button', { name: /confirm delete/i }));

    await waitFor(() => expect(apiMock).toHaveBeenCalledWith('/api/products/p1/media/a', { method: 'DELETE' }));
  });
});