import type { Response } from 'express';
import type { SellerProduct } from '@eshop/shared';

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A product object that deliberately violates SellerProductSchema. */
export function schemaViolatingProduct(): Record<string, unknown> {
  return {
    // externalId intentionally MISSING
    name: 'Contract-Violating Product',
    price: { priceMinorCents: '19.99', currency: 'PLN' }, // float string, not int cents
    stock: -5, // negative
    images: [],
  };
}

/**
 * Raw text served with 200 that is NOT valid JSON — a broken PAGE envelope, for
 * the list endpoint. Trailing commas and the trailing garbage are deliberate.
 */
export const MALFORMED_PAGE_BODY =
  '{ "items": [ { "externalId": "broken", "name": "oops", ' +
  '"price": { "priceMinorCents": 100, "currency": "PLN" } , ' +
  '"stock": 3, }, ]  <<< this is deliberately not valid JSON';

/**
 * The same fault shaped as a broken single ITEM, for the detail endpoint. A
 * detail response is not a page, so serving the page envelope there would hand
 * the client a body of the wrong shape on top of the syntax error and hide
 * which of the two the client actually choked on.
 */
export const MALFORMED_ITEM_BODY =
  '{ "externalId": "broken", "name": "oops", ' +
  '"price": { "priceMinorCents": 100, "currency": "PLN" } , ' +
  '"stock": 3,  <<< this is deliberately not valid JSON';

/**
 * Apply the transport-level faults that do not depend on the payload shape
 * (500 / 503 / timeout / slow / malformed). Returns true when the response has
 * been (or will be) fully handled here; false means the caller should build and
 * send its normal/contract-specific payload.
 *
 * `malformedBody` lets each endpoint supply a syntactically-broken body of the
 * shape IT would otherwise have returned.
 */
export async function applyTransportFault(
  res: Response,
  mode: string,
  malformedBody: string = MALFORMED_PAGE_BODY,
): Promise<boolean> {
  switch (mode) {
    case '500':
      res
        .status(500)
        .json({ error: 'Internal Server Error', message: 'Injected 500 fault' });
      return true;
    case '503':
      res
        .status(503)
        .json({ error: 'Service Unavailable', message: 'Injected 503 fault' });
      return true;
    case 'timeout':
      await sleep(60_000);
      return false; // fall through to normal payload after the long sleep
    case 'slow':
      await sleep(3_000);
      return false;
    case 'malformed':
      res.status(200).type('application/json').send(malformedBody);
      return true;
    default:
      return false;
  }
}

export type { SellerProduct };
