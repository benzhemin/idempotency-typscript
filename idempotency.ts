/**
 * =============================================================================
 * PRODUCTION-READY IDEMPOTENCY MIDDLEWARE & SERVICE
 * =============================================================================
 * 
 * Architect-level implementation used in high-traffic payment systems.
 * 
 * Key Design Decisions:
 *   1. Idempotency Key stored in Redis (fast lookups, TTL-based expiry)
 *   2. Distributed locking to prevent race conditions on concurrent retries
 *   3. Fingerprint validation to detect misuse (same key, different payload)
 *   4. Configurable per-route (not all endpoints need idempotency)
 *   5. Cleanup via TTL — no manual garbage collection needed
 * 
 * Flow:
 *   Client → [Idempotency Middleware] → Controller → Service → DB
 *          ↕ Redis (check/store)
 * 
 * Used by: Payment endpoints, order creation, fund transfers, 
 *          any non-idempotent mutation (POST, PATCH)
 */

import { Request, Response, NextFunction } from 'express';
import { createHash } from 'crypto';
import { Redis } from 'ioredis';

// =============================================================================
// TYPES & INTERFACES
// =============================================================================

export interface IdempotencyRecord {
  /** HTTP status code of the original response */
  statusCode: number;
  /** Serialized response body */
  body: string;
  /** SHA-256 hash of the original request body (fingerprint) */
  requestFingerprint: string;
  /** Processing state to handle concurrent requests */
  state: 'processing' | 'completed' | 'failed';
  /** ISO timestamp when this record was created */
  createdAt: string;
}

export interface IdempotencyOptions {
  /** Redis key prefix (default: 'idempotency') */
  keyPrefix?: string;
  /** TTL in seconds for idempotency records (default: 86400 = 24h) */
  ttlSeconds?: number;
  /** Header name for idempotency key (default: 'Idempotency-Key') */
  headerName?: string;
  /** Lock timeout in ms for concurrent request handling (default: 10000) */
  lockTimeoutMs?: number;
  /** Whether the idempotency key is required (default: false) */
  required?: boolean;
  /** Routes/methods to enforce on. If empty, applies to all POST/PATCH/PUT */
  enforceMethods?: string[];
  /**
   * What to do when Redis is unavailable.
   *   false (default) — fail closed: reject requests with 503. Safe for payments.
   *   true            — fail open:  skip idempotency, let request through. Better UX.
   */
  failOpen?: boolean;
}

// =============================================================================
// IDEMPOTENCY SERVICE (Reusable Core Logic — Framework Agnostic)
// =============================================================================

export class IdempotencyService {
  private redis: Redis;
  private options: Required<IdempotencyOptions>;

  constructor(redis: Redis, options: IdempotencyOptions = {}) {
    this.redis = redis;
    this.options = {
      keyPrefix: options.keyPrefix ?? 'idempotency',
      ttlSeconds: options.ttlSeconds ?? 86400,
      headerName: options.headerName ?? 'Idempotency-Key',
      lockTimeoutMs: options.lockTimeoutMs ?? 10000,
      required: options.required ?? false,
      enforceMethods: options.enforceMethods ?? ['POST', 'PATCH', 'PUT'],
      failOpen: options.failOpen ?? false,
    };
  }

  // ---------------------------------------------------------------------------
  // Key Helpers
  // ---------------------------------------------------------------------------

  private redisKey(idempotencyKey: string): string {
    return `${this.options.keyPrefix}:${idempotencyKey}`;
  }

  private lockKey(idempotencyKey: string): string {
    return `${this.options.keyPrefix}:lock:${idempotencyKey}`;
  }

  /**
   * Generate a SHA-256 fingerprint of the request body.
   * This prevents key reuse with a different payload (a common misuse).
   */
  fingerprint(body: unknown): string {
    const serialized = JSON.stringify(body ?? {});
    return createHash('sha256').update(serialized).digest('hex');
  }

  // ---------------------------------------------------------------------------
  // Core Operations
  // ---------------------------------------------------------------------------

  /**
   * Try to acquire a distributed lock for this idempotency key.
   * Prevents race conditions when the same request arrives concurrently.
   */
  async acquireLock(idempotencyKey: string): Promise<boolean> {
    const result = await this.redis.set(
      this.lockKey(idempotencyKey),
      '1',
      'PX',
      this.options.lockTimeoutMs,
      'NX' // Only set if not exists
    );
    return result === 'OK';
  }

  async releaseLock(idempotencyKey: string): Promise<void> {
    await this.redis.del(this.lockKey(idempotencyKey));
  }

  /**
   * Check if we already have a stored response for this idempotency key.
   */
  async getExistingRecord(
    idempotencyKey: string
  ): Promise<IdempotencyRecord | null> {
    const data = await this.redis.get(this.redisKey(idempotencyKey));
    if (!data) return null;
    return JSON.parse(data) as IdempotencyRecord;
  }

  /**
   * Store the "processing" state so concurrent requests know work is in-flight.
   */
  async markProcessing(
    idempotencyKey: string,
    requestFingerprint: string
  ): Promise<void> {
    const record: IdempotencyRecord = {
      statusCode: 0,
      body: '',
      requestFingerprint,
      state: 'processing',
      createdAt: new Date().toISOString(),
    };
    await this.redis.set(
      this.redisKey(idempotencyKey),
      JSON.stringify(record),
      'EX',
      this.options.ttlSeconds
    );
  }

  /**
   * Store the final response so future retries get the cached result.
   */
  async storeResponse(
    idempotencyKey: string,
    statusCode: number,
    body: unknown,
    requestFingerprint: string
  ): Promise<void> {
    const record: IdempotencyRecord = {
      statusCode,
      body: JSON.stringify(body),
      requestFingerprint,
      state: 'completed',
      createdAt: new Date().toISOString(),
    };
    await this.redis.set(
      this.redisKey(idempotencyKey),
      JSON.stringify(record),
      'EX',
      this.options.ttlSeconds
    );
  }

  /**
   * Mark a request as failed so the key can be retried.
   */
  async markFailed(idempotencyKey: string): Promise<void> {
    await this.redis.del(this.redisKey(idempotencyKey));
  }

  get headerName(): string {
    return this.options.headerName;
  }

  get isRequired(): boolean {
    return this.options.required;
  }

  get enforcedMethods(): string[] {
    return this.options.enforceMethods;
  }

  get shouldFailOpen(): boolean {
    return this.options.failOpen;
  }
}

// =============================================================================
// EXPRESS MIDDLEWARE (Pluggable into any Express app)
// =============================================================================

/**
 * Creates an Express middleware that enforces idempotency on mutations.
 *
 * Usage:
 *   const redis = new Redis();
 *   const idempotencyService = new IdempotencyService(redis, { ttlSeconds: 3600 });
 *
 *   // Apply globally to all POST/PATCH/PUT
 *   app.use(idempotencyMiddleware(idempotencyService));
 *
 *   // Or apply to specific routes
 *   app.post('/payments', idempotencyMiddleware(idempotencyService, { required: true }), paymentController);
 */
export function idempotencyMiddleware(
  service: IdempotencyService,
  overrides?: Partial<IdempotencyOptions>
) {
  const isRequired = overrides?.required ?? service.isRequired;
  const enforceMethods = overrides?.enforceMethods ?? service.enforcedMethods;

  return async (req: Request, res: Response, next: NextFunction) => {
    // -----------------------------------------------------------------------
    // Step 1: Should this request be checked for idempotency?
    // -----------------------------------------------------------------------
    if (!enforceMethods.includes(req.method.toUpperCase())) {
      return next(); // GET, DELETE, OPTIONS, HEAD are naturally idempotent
    }

    const idempotencyKey = req.headers[
      service.headerName.toLowerCase()
    ] as string;

    if (!idempotencyKey) {
      if (isRequired) {
        return res.status(400).json({
          error: 'MISSING_IDEMPOTENCY_KEY',
          message: `Header '${service.headerName}' is required for ${req.method} requests.`,
        });
      }
      return next(); // Key not provided and not required — skip
    }

    // Validate key format (UUID v4 recommended)
    if (!isValidIdempotencyKey(idempotencyKey)) {
      return res.status(400).json({
        error: 'INVALID_IDEMPOTENCY_KEY',
        message: 'Idempotency key must be a valid UUID v4.',
      });
    }

    const requestFingerprint = service.fingerprint(req.body);

    // -----------------------------------------------------------------------
    // Step 2: Check for existing record (all Redis ops wrapped — if Redis is
    // down, fail open (skip) or fail closed (503) based on configuration)
    try {
    // -----------------------------------------------------------------------
    const existing = await service.getExistingRecord(idempotencyKey);

    if (existing) {
      // CASE A: A completed response exists — return it
      if (existing.state === 'completed') {
        // Verify the request body matches (prevent key reuse with different data)
        if (existing.requestFingerprint !== requestFingerprint) {
          return res.status(422).json({
            error: 'IDEMPOTENCY_KEY_REUSE',
            message:
              'This idempotency key was already used with a different request body. ' +
              'Generate a new key for different requests.',
          });
        }

        // Return the cached response (this is the magic — no re-execution)
        res.setHeader('X-Idempotent-Replayed', 'true');
        return res
          .status(existing.statusCode)
          .json(JSON.parse(existing.body));
      }

      // CASE B: Still processing — tell client to wait and retry
      if (existing.state === 'processing') {
        res.setHeader('Retry-After', '2');
        return res.status(409).json({
          error: 'REQUEST_IN_PROGRESS',
          message:
            'A request with this idempotency key is currently being processed. ' +
            'Please retry after a short delay.',
          retryAfterSeconds: 2,
        });
      }
    }

    // -----------------------------------------------------------------------
    // Step 3: New request — acquire lock and process
    // -----------------------------------------------------------------------
    const lockAcquired = await service.acquireLock(idempotencyKey);
    if (!lockAcquired) {
      res.setHeader('Retry-After', '1');
      return res.status(409).json({
        error: 'CONCURRENT_REQUEST',
        message: 'Another request with this key is being processed.',
        retryAfterSeconds: 1,
      });
    }

    try {
      // Mark as processing (so concurrent retries see the in-flight state)
      await service.markProcessing(idempotencyKey, requestFingerprint);

      // -----------------------------------------------------------------------
      // Step 4: Intercept the response to capture and store it
      // -----------------------------------------------------------------------
      const originalJson = res.json.bind(res);
      res.json = function (body: unknown) {
        // Store the response asynchronously (don't block the response)
        service
          .storeResponse(
            idempotencyKey,
            res.statusCode,
            body,
            requestFingerprint
          )
          .then(() => service.releaseLock(idempotencyKey))
          .catch((err) => {
            console.error('[Idempotency] Failed to store response:', err);
            service.releaseLock(idempotencyKey);
          });

        return originalJson(body);
      } as Response['json'];

      next();
    } catch (error) {
      // Clean up on failure so the key can be retried
      await service.markFailed(idempotencyKey);
      await service.releaseLock(idempotencyKey);
      next(error);
    }

    } catch (redisError) {
      // -----------------------------------------------------------------------
      // Redis is unavailable — honour the failOpen/failClosed policy
      // -----------------------------------------------------------------------
      console.error('[Idempotency] Redis unavailable:', redisError);

      if (service.shouldFailOpen) {
        // Fail open: skip idempotency entirely, let the request through.
        // Risk: duplicate executions possible. Acceptable for non-critical endpoints.
        return next();
      }

      // Fail closed: reject with 503 so the client knows to retry later.
      // Safe default for payments / fund transfers.
      return res.status(503).json({
        error: 'IDEMPOTENCY_UNAVAILABLE',
        message: 'Service temporarily unavailable. Please retry shortly.',
      });
    }
  };
}

// =============================================================================
// VALIDATION HELPER
// =============================================================================

function isValidIdempotencyKey(key: string): boolean {
  // Accept UUID v4 format
  const uuidV4Regex =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  return uuidV4Regex.test(key);
}
