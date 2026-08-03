/** Response shapes for the public catalog API (GET /products, /products/:id). */

export interface ProductListItem {
  id: string;
  gtin: string | null;
  name: string;
  categoryPath: string | null;
  images: string[];
  offerCount: number;
  minPriceMinorCents: number | null;
  currency: string | null;
  hasStock: boolean;
}

export interface ProductListResult {
  items: ProductListItem[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface ProductOfferView {
  sellerId: string;
  sellerName: string;
  priceMinorCents: number;
  currency: string;
  stock: number;
  isActive: boolean;
  lastSeenAt: Date;
}

export interface ProductDetail {
  id: string;
  gtin: string | null;
  name: string;
  description: string | null;
  categoryPath: string | null;
  images: string[];
  offerCount: number;
  minPriceMinorCents: number | null;
  currency: string | null;
  hasStock: boolean;
  offers: ProductOfferView[];
}
