import {
  ArgumentsHost,
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { AllExceptionsFilter } from './all-exceptions.filter';

interface Envelope {
  statusCode: number;
  message: string | string[];
  error?: string;
  path: string;
  timestamp: string;
}

/**
 * The real ZodValidationException from nestjs-zod: a BadRequestException whose
 * body has NO `error` key and carries the per-field issues under `errors`.
 * Reproduced here rather than imported so the test pins the shape the filter
 * must cope with, independently of the library's internals.
 */
class FakeZodValidationException extends BadRequestException {
  constructor(issues: { path: (string | number)[]; message: string }[]) {
    super({
      statusCode: HttpStatus.BAD_REQUEST,
      message: 'Validation failed',
      errors: issues,
    });
  }
}

describe('AllExceptionsFilter', () => {
  let filter: AllExceptionsFilter;
  let status: jest.Mock;
  let json: jest.Mock;
  let host: ArgumentsHost;

  beforeEach(() => {
    filter = new AllExceptionsFilter();
    json = jest.fn();
    status = jest.fn().mockReturnValue({ json });

    host = {
      switchToHttp: () => ({
        getResponse: () => ({ status }),
        getRequest: () => ({ url: '/api/test' }),
      }),
    } as unknown as ArgumentsHost;

    // The filter logs unhandled (non-HttpException) errors; keep the suite quiet.
    jest.spyOn(filter['logger'], 'error').mockImplementation(() => undefined);
  });

  const capture = (exception: unknown): Envelope => {
    filter.catch(exception, host);
    const [body] = json.mock.calls[0] as [Envelope];
    return body;
  };

  describe('reason phrase is derived from the status', () => {
    // The regression this whole change is about: these exceptions reach the
    // filter with no `error` key and used to be labelled "Internal Server Error".
    it('labels a bare 401 as Unauthorized, not Internal Server Error', () => {
      const body = capture(new UnauthorizedException());

      expect(body.statusCode).toBe(401);
      expect(body.error).toBe('Unauthorized');
    });

    it('labels a validation 400 as Bad Request, not Internal Server Error', () => {
      const body = capture(
        new FakeZodValidationException([
          {
            path: ['quantity'],
            message: 'Too small: expected number to be >=1',
          },
        ]),
      );

      expect(body.statusCode).toBe(400);
      expect(body.error).toBe('Bad Request');
    });

    it.each([
      [new NotFoundException('nope'), 404, 'Not Found'],
      [new ConflictException('clash'), 409, 'Conflict'],
      [new BadRequestException('bad'), 400, 'Bad Request'],
    ])('maps %#', (exception, expectedStatus, expectedPhrase) => {
      const body = capture(exception);

      expect(body.statusCode).toBe(expectedStatus);
      expect(body.error).toBe(expectedPhrase);
    });

    it('still reports a genuine 500 as Internal Server Error', () => {
      const body = capture(new Error('boom'));

      expect(body.statusCode).toBe(500);
      expect(body.error).toBe('Internal Server Error');
      expect(body.message).toBe('Internal server error');
    });

    it('prefers an explicit error key over the derived phrase', () => {
      const body = capture(
        new BadRequestException({ message: 'custom', error: 'Custom Error' }),
      );

      expect(body.error).toBe('Custom Error');
    });
  });

  describe('validation issues', () => {
    it('surfaces per-field issues as an array of strings', () => {
      const body = capture(
        new FakeZodValidationException([
          { path: ['quantity'], message: 'Too small' },
          { path: ['offerId'], message: 'Invalid UUID' },
        ]),
      );

      expect(body.message).toEqual([
        'quantity: Too small',
        'offerId: Invalid UUID',
      ]);
    });

    it('replaces the generic "Validation failed" summary', () => {
      const body = capture(
        new FakeZodValidationException([
          { path: ['page'], message: 'Too big' },
        ]),
      );

      expect(body.message).not.toBe('Validation failed');
    });

    it('joins nested paths with a dot', () => {
      const body = capture(
        new FakeZodValidationException([
          { path: ['items', 0, 'quantity'], message: 'Required' },
        ]),
      );

      expect(body.message).toEqual(['items.0.quantity: Required']);
    });

    it('omits the prefix for a root-level issue', () => {
      const body = capture(
        new FakeZodValidationException([
          { path: [], message: 'Expected object' },
        ]),
      );

      expect(body.message).toEqual(['Expected object']);
    });

    it('keeps the original message when errors is empty or absent', () => {
      const body = capture(
        new BadRequestException({ message: 'Validation failed', errors: [] }),
      );

      expect(body.message).toBe('Validation failed');
    });
  });

  describe('envelope', () => {
    it('carries path and an ISO timestamp', () => {
      const body = capture(new NotFoundException('nope'));

      expect(body.path).toBe('/api/test');
      expect(new Date(body.timestamp).toISOString()).toBe(body.timestamp);
    });

    it('responds with the same status it reports in the body', () => {
      capture(new ConflictException('clash'));

      expect(status).toHaveBeenCalledWith(409);
    });

    it('derives a phrase even when the exception supplies none', () => {
      // A no-argument exception body carries `message` but no `error` key.
      const body = capture(new NotFoundException());

      expect(body.statusCode).toBe(404);
      expect(body.error).toBe('Not Found');
    });

    it('populates error for a string-only exception response', () => {
      // `getResponse()` returns a bare string only for a raw HttpException;
      // NotFoundException('x') still builds an object body with an error key.
      const body = capture(new HttpException('plain string', 404));

      expect(body.message).toBe('plain string');
      expect(body.error).toBe('Not Found');
    });

    it('preserves an array message that did not come from zod', () => {
      const body = capture(new BadRequestException({ message: ['a', 'b'] }));

      expect(body.message).toEqual(['a', 'b']);
    });
  });
});
