// System module types (used by Users & Roles, Settings, Activity Log views).
// These are shared with the Node API + PostgreSQL backend.

export type SystemUser = {
  id: string;
  name: string;
  first_name?: string | null;
  last_name?: string | null;
  username: string;
  email: string;
  role: string;
  role_id: string | null;
  status: string;
  force_password_change: boolean;
  account_expires_at: string | null;
  last_login: string | null;
  created_at: string;
};

export type SystemRole = {
  id: string;
  name: string;
  description: string | null;
  permissions: Record<string, string[]>;
  is_system: boolean;
  created_at: string;
};

export type ActivityLog = {
  id: string;
  user_name: string;
  module: string;
  action: string;
  record_id: string | null;
  record_type: string | null;
  status: string;
  previous_value: string | null;
  new_value: string | null;
  remarks: string | null;
  ip_address: string | null;
  device_info: string | null;
  created_at: string;
};

export type SystemSetting = {
  id: string;
  setting_key: string;
  setting_group: string;
  setting_value: { value: unknown };
  description: string | null;
  updated_by: string | null;
  updated_at: string;
};

// ---------------------------------------------------------------------------
// Domain types (product, stock, sales, purchase, customer, shopify).
// Shared with the Node API + PostgreSQL backend.
// ---------------------------------------------------------------------------

export type Product = {
  id: string;
  sku: string;
  name: string;
  category: string;
  collection: string | null;
  purity: string;
  gross_weight: number;
  net_weight: number;
  stone_weight: number;
  making_charge: number;
  stone_charge: number;
  other_charge: number;
  hallmark: string | null;
  gst_rate: number;
  stock_qty: number;
  min_stock_qty: number;
  image_url: string | null;
  barcode: string | null;
  reserved_qty: number;
  sold_qty: number;
  status: string;
  description: string;
  seo_title: string | null;
  seo_description: string | null;
  compare_at_price: number | null;
  vendor: string | null;
  product_type: string | null;
  handle: string | null;
  tags: string[];
  shopify_product_id: string | null;
  shopify_variant_id: string | null;
  shopify_inventory_item_id: string | null;
  shopify_location_id: string | null;
  shopify_sync_status: string;
  shopify_last_sync: string | null;
  stock_updated_at: string;
  /** Primary (position-0) thumbnail variant URL, populated by the list endpoint (S2.7). */
  thumb_url?: string | null;
};

// Storefront media row (S2.3 API payload; position 0 = primary image).
export type ProductMedia = {
  id: string;
  product_id: string;
  upload_id: string | null;
  src: string;
  alt: string | null;
  media_content_type: string;
  position: number;
  width: number | null;
  height: number | null;
  file_size: number | null;
  filename: string | null;
  thumb_url: string | null;
  card_url: string | null;
  large_url: string | null;
  shopify_media_id: string | null;
  sync_status: string;
  synced_at: string | null;
  created_at: string;
  primary?: boolean;
};

export type ProductCollection = {
  id: string;
  name: string;
  handle: string | null;
  shopify_collection_id: string | null;
  product_count?: number;
  created_at: string;
};

export type StockHistory = {
  id: string;
  product_id: string;
  movement_type: string;
  quantity_change: number;
  resulting_qty: number;
  reference: string | null;
  reference_type: string | null;
  notes: string | null;
  created_at: string;
};

export type ShopifySyncLog = {
  id: string;
  sync_type: string;
  entity_id: string | null;
  entity_name: string;
  shopify_id: string | null;
  status: string;
  error_message: string | null;
  attempts: number;
  synced_at: string;
  created_at: string;
  direction: string | null;
  operation: string | null;
  shopify_product_id: string | null;
  shopify_variant_id: string | null;
  shopify_inventory_item_id: string | null;
};

export type ShopifySyncFlag = {
  id: string;
  product_id: string | null;
  product_sku: string | null;
  direction: string;
  category: string;
  severity: string;
  shopify_value: string | null;
  our_value: string | null;
  status: string;
  remarks: string | null;
  created_at: string;
};

export type ReconciliationResult = {
  ranAt: string;
  silverRate: number;
  summary: {
    localProducts: number;
    shopifyVariants: number;
    matched: number;
    missingInShopify: number;
    missingInBilling: number;
    priceMismatch: number;
    inventoryMismatch: number;
  };
  details: {
    matched: { sku: string; name: string; ourPrice: number; shopifyPrice: number; priceDiff: number }[];
    missingInShopify: { sku: string; name: string; ourPrice: number; stock: number }[];
    missingInBilling: { sku: string; title: string; price: number; inventoryQuantity: number | null }[];
    priceMismatch: { sku: string; name: string; ourPrice: number; shopifyPrice: number; diff: number }[];
    inventoryMismatch: { sku: string; name: string; ourStock: number; shopifyStock: number | null; difference: number | null }[];
  };
};

export type Expense = {
  id: string;
  expense_number: string;
  category: string;
  expense_date: string;
  amount: number;
  payment_method: string;
  reference_number: string | null;
  description: string | null;
  attachment_url: string | null;
  remarks: string | null;
  status: string;
  created_by: string;
  created_at: string;
};

export type ExpenseCategory = {
  id: string;
  name: string;
  description: string | null;
};

export type Payment = {
  id: string;
  payment_number: string;
  payment_date: string;
  direction: string;
  payment_type: string;
  party_name: string | null;
  party_type: string | null;
  reference: string | null;
  amount: number;
  payment_method: string;
  status: string;
  notes: string | null;
  created_at: string;
};

export type SilverRateHistory = {
  id: string;
  purity: string;
  previous_rate: number;
  new_rate: number;
  rate_change: number;
  effective_date: string;
  effective_time: string;
  remarks: string | null;
  updated_by: string;
  created_at: string;
};

export type Customer = {
  id: string;
  name: string;
  mobile: string | null;
  email: string | null;
  gst_number: string | null;
  customer_type: string;
  billing_address: string | null;
  shipping_address: string | null;
  credit_limit: number;
  outstanding_balance: number;
  loyalty_points: number;
  total_purchases: number;
  notes: string | null;
  created_at: string;
  updated_at?: string | null;
  shopify_customer_id?: string | null;
  customer_code?: string | null;
  status?: string;
  date_of_birth?: string | null;
  address_line1?: string | null;
  address_line2?: string | null;
  city?: string | null;
  state?: string | null;
  country?: string | null;
  pin_code?: string | null;
  shopify_status?: string | null;
  last_shopify_sync_at?: string | null;
  source?: 'Internal' | 'Shopify' | 'Linked';
  invoice_count?: number;
  total_paid?: number;
  shopify_total_orders?: number;
};

export type Invoice = {
  id: string;
  invoice_number: string;
  customer_id: string | null;
  customer_name: string;
  customer_mobile: string | null;
  invoice_type: string;
  invoice_date: string;
  due_date: string | null;
  salesperson: string;
  status: string;
  payment_status: string;
  payment_method: string | null;
  subtotal: number;
  discount: number;
  gst_amount: number;
  round_off: number;
  grand_total: number;
  amount_paid: number;
  outstanding_balance: number;
  silver_rate: number;
  notes: string | null;
  created_at: string;
};

export type InvoiceItem = {
  id: string;
  invoice_id: string;
  product_id: string | null;
  sku: string | null;
  name: string;
  category: string | null;
  purity: string | null;
  gross_weight: number;
  net_weight: number;
  stone_weight: number;
  silver_rate: number;
  making_charge: number;
  stone_charge: number;
  other_charge: number;
  gst_rate: number;
  quantity: number;
  already_returned?: number;
  unit_price: number;
  line_total: number;
};

export type HeldBill = {
  id: string;
  reference: string;
  customer_name: string;
  customer_id: string | null;
  cart: any[];
  subtotal: number;
  discount: number;
  grand_total: number;
  payment_method: string | null;
  amount_paid: number;
  staff_name: string;
  notes: string | null;
  status: string;
  expires_at: string;
  created_at: string;
};

export type SalesReturn = {
  id: string;
  return_number: string;
  invoice_id: string;
  return_type: string;
  refund_type: string;
  return_date: string;
  customer_id: string | null;
  customer_name: string | null;
  reason: string | null;
  subtotal: number;
  gst_amount: number;
  grand_total: number;
  status: string;
  processed_by: string;
  created_at: string;
};

export type ReturnItem = {
  id: string;
  return_id: string;
  invoice_item_id: string | null;
  product_id: string | null;
  sku: string | null;
  name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
};

export type SilverRate = {
  id: string;
  purity: string;
  rate_per_gram: number;
  effective_date: string;
};

export type Shift = {
  id: string;
  staff_name: string;
  shift_date: string;
  opening_cash: number;
  cash_sales: number;
  card_sales: number;
  upi_sales: number;
  expenses: number;
  withdrawals: number;
  closing_cash: number;
  cash_difference: number;
  status: string;
  opened_at: string;
  closed_at: string | null;
};

export type Supplier = {
  id: string;
  name: string;
  contact_person: string | null;
  mobile: string | null;
  email: string | null;
  address: string | null;
  gst_number: string | null;
  pan: string | null;
  bank_details: string | null;
  payment_terms: string;
  credit_limit: number;
  outstanding_balance: number;
  total_purchases: number;
  delivery_performance: number;
  return_percentage: number;
  product_quality: number;
  category: string;
  created_at: string;
};

export type PurchaseOrder = {
  id: string;
  po_number: string;
  supplier_id: string | null;
  supplier_name: string;
  po_date: string;
  expected_delivery: string | null;
  delivery_address: string | null;
  warehouse: string;
  payment_terms: string;
  currency: string;
  status: string;
  subtotal: number;
  discount: number;
  additional_charges: number;
  gst_amount: number;
  grand_total: number;
  notes: string | null;
  created_by: string;
  created_at: string;
};

export type POItem = {
  id: string;
  po_id: string;
  product_id: string | null;
  sku: string | null;
  name: string;
  category: string | null;
  purity: string;
  weight: number;
  quantity: number;
  unit_cost: number;
  expected_silver_rate: number | null;
  making_charge: number;
  stone_charge: number;
  line_total: number;
};

export type PurchaseInvoice = {
  id: string;
  pi_number: string;
  supplier_invoice_number: string | null;
  supplier_id: string | null;
  supplier_name: string;
  pi_date: string;
  due_date: string | null;
  po_reference: string | null;
  grn_reference: string | null;
  status: string;
  payment_status: string;
  subtotal: number;
  discount: number;
  gst_amount: number;
  grand_total: number;
  amount_paid: number;
  outstanding_balance: number;
  silver_weight: number;
  silver_rate: number;
  making_charges: number;
  stone_charges: number;
  hallmark_charges: number;
  labour_charges: number;
  other_charges: number;
  notes: string | null;
  created_at: string;
};

export type PIItem = {
  id: string;
  pi_id: string;
  product_id: string | null;
  sku: string | null;
  name: string;
  quantity: number;
  unit_cost: number;
  line_total: number;
};

export type GRN = {
  id: string;
  grn_number: string;
  po_id: string | null;
  po_number: string | null;
  supplier_id: string | null;
  supplier_name: string;
  grn_date: string;
  warehouse: string;
  batch_number: string | null;
  inspection_status: string;
  status: string;
  total_qty: number;
  notes: string | null;
  created_at: string;
};

export type GRNItem = {
  id: string;
  grn_id: string;
  po_item_id: string | null;
  product_id: string | null;
  sku: string | null;
  name: string;
  ordered_qty: number;
  received_qty: number;
  damaged_qty: number;
  gross_weight: number;
  net_weight: number;
  stone_weight: number;
  purity_check: string;
  hallmark_verification: string;
};

export type PurchaseReturn = {
  id: string;
  pr_number: string;
  supplier_id: string | null;
  supplier_name: string;
  grn_reference: string | null;
  invoice_reference: string | null;
  return_date: string;
  return_type: string;
  refund_type: string;
  reason: string | null;
  subtotal: number;
  gst_amount: number;
  grand_total: number;
  status: string;
  created_at: string;
};

export type PRItem = {
  id: string;
  pr_id: string;
  product_id: string | null;
  sku: string | null;
  name: string;
  quantity: number;
  unit_cost: number;
  line_total: number;
};

export type SupplierPayment = {
  id: string;
  payment_number: string;
  supplier_id: string;
  supplier_name: string;
  payment_date: string;
  method: string;
  amount: number;
  payment_type: string;
  reference: string | null;
  notes: string | null;
  created_at: string;
};
