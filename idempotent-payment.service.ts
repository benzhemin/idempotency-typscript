/**
 * =============================================================================
 * DATABASE-LEVEL IDEMPOTENCY (PostgreSQL)
 * =============================================================================
 *
 * For CRITICAL financial operations, Redis alone isn't enough.
 * This implements idempotency at the database level using PostgreSQL
 * transactions with UNIQUE constraints — the "belt AND suspenders" approach.
 *
 * When to use Database-level vs Redis-level:
 * ┌──────────────────────┬───────────────────┬──────────────────────┐
 * │ Criteria             │ Redis (Middleware) │ PostgreSQL (Service) │
 * ├──────────────────────┼───────────────────┼──────────────────────┤
 * │ Speed                │ ~1ms              │ ~5-10ms              │
 * │ Durability           │ Volatile*         │ ACID guaranteed      │
 * │ Use case             │ API dedup layer   │ Financial txns       │
 * │ Survives restart     │ No (unless AOF)   │ Yes                  │
 * │ Transactional        │ No                │ Yes (same txn)       │
 * └──────────────────────┴───────────────────┴──────────────────────┘
 *
 * Best Practice: Use BOTH layers together.
 *   Redis = fast first-pass dedup at API edge (middleware)
 *   PostgreSQL = guaranteed consistency in business logic (service)
 */

import { Pool, PoolClient } from 'pg';

// =============================================================================
// DATABASE SCHEMA (Run this migration first)
// =============================================================================

export const MIGRATION_SQL = `
-- Idempotency keys table: stores processed request results
CREATE TABLE IF NOT EXISTS idempotency_keys (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    idempotency_key VARCHAR(255) NOT NULL,
    resource_type   VARCHAR(100) NOT NULL,        -- e.g., 'payment', 'transfer', 'order'
    resource_id     VARCHAR(255),                  -- ID of the created resource
    request_hash    VARCHAR(64) NOT NULL,          -- SHA-256 of request body
    response_code   INTEGER NOT NULL DEFAULT 0,
    response_body   JSONB,
    state           VARCHAR(20) NOT NULL DEFAULT 'started',  -- started | completed | failed
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- THIS IS THE KEY CONSTRAINT: prevents duplicate processing
    CONSTRAINT uq_idempotency_key_resource
        UNIQUE (idempotency_key, resource_type)
);

-- Index for fast lookups
CREATE INDEX IF NOT EXISTS idx_idempotency_key
    ON idempotency_keys (idempotency_key, resource_type);

-- Auto-cleanup: delete old records (run via pg_cron or application scheduler)
-- DELETE FROM idempotency_keys WHERE created_at < NOW() - INTERVAL '7 days';

-- Payments table (example)
CREATE TABLE IF NOT EXISTS payments (
    id              VARCHAR(255) PRIMARY KEY,
    customer_id     VARCHAR(255) NOT NULL,
    amount          BIGINT NOT NULL,               -- Store in cents to avoid float issues
    currency        VARCHAR(3) NOT NULL,
    status          VARCHAR(20) NOT NULL DEFAULT 'pending',
    provider_ref    VARCHAR(255),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

// =============================================================================
// IDEMPOTENT PAYMENT SERVICE
// =============================================================================

interface CreatePaymentRequest {
  idempotencyKey: string;
  customerId: string;
  amount: number;        // in cents
  currency: string;
  paymentMethodId: string;
}

interface PaymentResult {
  id: string;
  customerId: string;
  amount: number;
  currency: string;
  status: string;
  createdAt: string;
  isReplay: boolean;     // true if this was a cached response
}

export class IdempotentPaymentService {
  constructor(private pool: Pool) {}

  /**
   * Create a payment with guaranteed exactly-once execution.
   *
   * This uses PostgreSQL's UNIQUE constraint + transactions to ensure
   * that even if two identical requests arrive at the exact same millisecond,
   * only one payment is created.
   */
  async createPayment(req: CreatePaymentRequest): Promise<PaymentResult> {
    const client = await this.pool.connect();

    try {
      await client.query('BEGIN');

      // ------------------------------------------------------------------
      // Step 1: Try to insert the idempotency key (atomic check-and-set)
      // ------------------------------------------------------------------
      // If the key already exists, the UNIQUE constraint causes this to
      // fail gracefully — we catch it and return the stored response.

      const requestHash = this.hashRequest(req);

      try {
        await client.query(
          `INSERT INTO idempotency_keys
             (idempotency_key, resource_type, request_hash, state)
           VALUES ($1, $2, $3, 'started')`,
          [req.idempotencyKey, 'payment', requestHash]
        );
      } catch (error: any) {
        // UNIQUE violation = this key was already used
        if (error.code === '23505') {
          await client.query('ROLLBACK');
          return this.handleExistingKey(client, req.idempotencyKey, requestHash);
        }
        throw error;
      }

      // ------------------------------------------------------------------
      // Step 2: Execute the actual payment (only reaches here ONCE per key)
      // ------------------------------------------------------------------
      const paymentId = this.generatePaymentId();

      await client.query(
        `INSERT INTO payments (id, customer_id, amount, currency, status)
         VALUES ($1, $2, $3, $4, 'pending')`,
        [paymentId, req.customerId, req.amount, req.currency]
      );

      // Call external payment provider here...
      // const charge = await stripe.charges.create({ ... });

      // Update payment to completed
      await client.query(
        `UPDATE payments SET status = 'completed', updated_at = NOW()
         WHERE id = $1`,
        [paymentId]
      );

      // ------------------------------------------------------------------
      // Step 3: Store the result in the idempotency record
      // ------------------------------------------------------------------
      const result: PaymentResult = {
        id: paymentId,
        customerId: req.customerId,
        amount: req.amount,
        currency: req.currency,
        status: 'completed',
        createdAt: new Date().toISOString(),
        isReplay: false,
      };

      await client.query(
        `UPDATE idempotency_keys
         SET resource_id = $1,
             response_code = 201,
             response_body = $2,
             state = 'completed',
             updated_at = NOW()
         WHERE idempotency_key = $3 AND resource_type = 'payment'`,
        [paymentId, JSON.stringify(result), req.idempotencyKey]
      );

      // COMMIT — everything is atomic. Either ALL of this happens, or NONE.
      await client.query('COMMIT');

      return result;
    } catch (error) {
      await client.query('ROLLBACK');

      // Mark the idempotency key as failed so it can be retried
      await client.query(
        `UPDATE idempotency_keys
         SET state = 'failed', updated_at = NOW()
         WHERE idempotency_key = $1 AND resource_type = 'payment'
           AND state = 'started'`,
        [req.idempotencyKey]
      ).catch(() => {}); // Best effort cleanup

      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Handle the case where the idempotency key already exists.
   * Returns the cached response or throws if the request doesn't match.
   */
  private async handleExistingKey(
    client: PoolClient,
    idempotencyKey: string,
    requestHash: string
  ): Promise<PaymentResult> {
    const { rows } = await client.query(
      `SELECT * FROM idempotency_keys
       WHERE idempotency_key = $1 AND resource_type = 'payment'`,
      [idempotencyKey]
    );

    const record = rows[0];

    // Verify the request body matches (prevent key reuse)
    if (record.request_hash !== requestHash) {
      throw new IdempotencyKeyReuseError(
        'This idempotency key was used with a different request body.'
      );
    }

    // If still processing, tell client to retry
    if (record.state === 'started') {
      throw new RequestInProgressError(
        'A request with this idempotency key is still being processed.'
      );
    }

    // If failed, allow retry by removing the failed record
    if (record.state === 'failed') {
      await client.query(
        `DELETE FROM idempotency_keys
         WHERE idempotency_key = $1 AND resource_type = 'payment'`,
        [idempotencyKey]
      );
      throw new RetryableError('Previous request failed. Please retry.');
    }

    // Return the cached successful response
    const cachedResult = record.response_body as PaymentResult;
    return { ...cachedResult, isReplay: true };
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private hashRequest(req: CreatePaymentRequest): string {
    const { createHash } = require('crypto');
    const data = JSON.stringify({
      customerId: req.customerId,
      amount: req.amount,
      currency: req.currency,
      paymentMethodId: req.paymentMethodId,
    });
    return createHash('sha256').update(data).digest('hex');
  }

  private generatePaymentId(): string {
    return `pay_${Date.now()}_${Math.random().toString(36).substring(2, 10)}`;
  }
}

// =============================================================================
// CUSTOM ERRORS
// =============================================================================

export class IdempotencyKeyReuseError extends Error {
  readonly statusCode = 422;
  constructor(message: string) { super(message); this.name = 'IdempotencyKeyReuseError'; }
}

export class RequestInProgressError extends Error {
  readonly statusCode = 409;
  constructor(message: string) { super(message); this.name = 'RequestInProgressError'; }
}

export class RetryableError extends Error {
  readonly statusCode = 409;
  constructor(message: string) { super(message); this.name = 'RetryableError'; }
}
