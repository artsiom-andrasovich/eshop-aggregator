import type { Seller } from '@prisma/client';
import {
  MAX_PAGE_FETCH_DURATION_MS,
  PageFetchError,
  SellerApiClient,
} from './seller-api.client';

const seller = {
  id: 'seller-1',
  baseUrl: 'http://seller.test',
  apiKey: null,
} as unknown as Seller;

/** Capture the backoff sleeps without actually waiting. */
const captureDelays = (client: SellerApiClient): number[] => {
  const delays: number[] = [];
  jest
    .spyOn(
      client as unknown as { delay: (ms: number) => Promise<void> },
      'delay',
    )
    .mockImplementation((ms: number) => {
      delays.push(ms);
      return Promise.resolve();
    });
  return delays;
};

const jsonResponse = (body: unknown): Response =>
  ({ status: 200, json: () => Promise.resolve(body) }) as unknown as Response;

const bodyFailure = (err: Error): Response =>
  ({ status: 200, json: () => Promise.reject(err) }) as unknown as Response;

const timeoutError = (): Error => {
  const err = new Error('The operation was aborted due to timeout');
  err.name = 'TimeoutError';
  return err;
};

describe('SellerApiClient', () => {
  const realFetch = globalThis.fetch;
  let fetchMock: jest.Mock<Promise<Response>, [string, RequestInit]>;

  beforeEach(() => {
    // `fetch` is a lazy global getter in this runtime, so spyOn cannot see it.
    fetchMock = jest.fn<Promise<Response>, [string, RequestInit]>();
    globalThis.fetch = fetchMock;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    jest.restoreAllMocks();
  });

  describe('retry schedule', () => {
    it('makes 3 attempts with exactly 2 backoff gaps (200ms, 400ms — never 800ms)', async () => {
      const client = new SellerApiClient();
      const delays = captureDelays(client);
      fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));

      await expect(client.fetchPage(seller, 1, 50)).rejects.toBeInstanceOf(
        PageFetchError,
      );

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(delays).toHaveLength(2);
      expect(delays[0]).toBeGreaterThanOrEqual(160);
      expect(delays[0]).toBeLessThanOrEqual(240);
      expect(delays[1]).toBeGreaterThanOrEqual(320);
      expect(delays[1]).toBeLessThanOrEqual(480);
    });

    it('does not retry a 4xx', async () => {
      const client = new SellerApiClient();
      captureDelays(client);
      fetchMock.mockResolvedValue({ status: 403 } as unknown as Response);

      await expect(client.fetchPage(seller, 1, 50)).rejects.toMatchObject({
        retryable: false,
        httpStatus: 403,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('retries a 5xx and succeeds on the third attempt', async () => {
      const client = new SellerApiClient();
      captureDelays(client);
      fetchMock
        .mockResolvedValueOnce({ status: 503 } as unknown as Response)
        .mockResolvedValueOnce({ status: 503 } as unknown as Response)
        .mockResolvedValueOnce(jsonResponse({ items: [{ a: 1 }], total: 1 }));

      await expect(client.fetchPage(seller, 1, 50)).resolves.toEqual({
        items: [{ a: 1 }],
        total: 1,
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
  });

  describe('body-read failures', () => {
    it('treats a timeout while reading the body as retryable, not as malformed JSON', async () => {
      // A seller that flushes headers fast and then stalls: the abort signal
      // fires on the body stream, so the failure surfaces from json().
      const client = new SellerApiClient();
      captureDelays(client);
      fetchMock.mockResolvedValue(bodyFailure(timeoutError()));

      await expect(client.fetchPage(seller, 1, 50)).rejects.toMatchObject({
        retryable: true,
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('unwraps an abort nested in a TypeError cause', async () => {
      const client = new SellerApiClient();
      captureDelays(client);
      fetchMock.mockResolvedValue(
        bodyFailure(new TypeError('terminated', { cause: timeoutError() })),
      );

      await expect(client.fetchPage(seller, 1, 50)).rejects.toMatchObject({
        retryable: true,
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('still treats genuinely malformed JSON as a non-retryable page failure', async () => {
      const client = new SellerApiClient();
      captureDelays(client);
      fetchMock.mockResolvedValue(
        bodyFailure(new SyntaxError('Unexpected token < in JSON')),
      );

      await expect(client.fetchPage(seller, 1, 50)).rejects.toMatchObject({
        retryable: false,
        message: 'response body is not valid JSON',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('does not retry an envelope-schema failure', async () => {
      const client = new SellerApiClient();
      captureDelays(client);
      fetchMock.mockResolvedValue(jsonResponse({ items: 'nope' }));

      await expect(client.fetchPage(seller, 1, 50)).rejects.toMatchObject({
        retryable: false,
        message: 'page envelope failed schema validation',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it('exposes a worst-case page duration matching 3 attempts x 5s plus 2 jittered gaps', () => {
    expect(MAX_PAGE_FETCH_DURATION_MS).toBeGreaterThanOrEqual(3 * 5000 + 600);
    expect(MAX_PAGE_FETCH_DURATION_MS).toBeLessThan(3 * 5000 + 1000);
  });
});
