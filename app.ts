/**
 * =============================================================================
 * REAL-WORLD USAGE: Payment Service with Idempotency
 * =============================================================================
 *
 * This file demonstrates how a senior backend engineer would wire
 * idempotency into a payment system — the #1 use case in production.
 *
 * Architecture:
 *   Client (mobile/web)
 *     → API Gateway
 *       → Express + Idempotency Middleware (Redis check)
 *         → PaymentService (business logic)
 *           → Database (PostgreSQL) + Payment Provider (Stripe/Adyen)
 *
 * The idempotency layer sits BEFORE your business logic so:
 *   - Retries never cause duplicate charges
 *   - Network failures are safe to retry
 *   - Exactly-once semantics at the API boundary
 */

import express from 'express';
import Redis from 'ioredis';
import {
  IdempotencyService,
  idempotencyMiddleware,
} from './middleware/idempotency';

// =============================================================================
// APP SETUP
// =============================================================================

const app = express();
app.use(express.json());

const redis = new Redis({
  host: process.env.REDIS_HOST || 'localhost',
  port: Number(process.env.REDIS_PORT) || 6379,
  maxRetriesPerRequest: 3,
  retryStrategy: (times) => Math.min(times * 200, 2000),
});

// Create the idempotency service with production settings
const idempotencyService = new IdempotencyService(redis, {
  keyPrefix: 'payment-api:idempotency',
  ttlSeconds: 86400,       // 24 hours — matches Stripe's behavior
  lockTimeoutMs: 10000,    // 10s lock timeout for slow operations
  required: false,         // Default: optional (override per route)
});

// =============================================================================
// ROUTE: Create Payment (Idempotency REQUIRED)
// =============================================================================

app.post(
  '/api/v1/payments',

  // Idempotency is REQUIRED on payment endpoints — no exceptions
  idempotencyMiddleware(idempotencyService, { required: true }),

  async (req, res) => {
    try {
      const { amount, currency, customerId, paymentMethodId } = req.body;

      // Input validation
      if (!amount || !currency || !customerId) {
        return res.status(400).json({
          error: 'VALIDATION_ERROR',
          message: 'amount, currency, and customerId are required.',
        });
      }

      // ---------------------------------------------------------------
      // Business Logic — this only runs ONCE per idempotency key
      // ---------------------------------------------------------------

      // 1. Create payment record in YOUR database (pending state)
      const paymentId = generateId();
      // await db.payments.create({ id: paymentId, amount, currency, customerId, status: 'pending' });

      // 2. Charge via payment provider (Stripe, Adyen, etc.)
      // const charge = await stripe.charges.create({
      //   amount,
      //   currency,
      //   customer: customerId,
      //   payment_method: paymentMethodId,
      //   idempotency_key: req.headers['idempotency-key'], // Pass through!
      // });

      // 3. Update payment record to completed
      // await db.payments.update(paymentId, { status: 'completed', providerRef: charge.id });

      // ---------------------------------------------------------------
      // If the client retries with the SAME idempotency key,
      // the middleware returns this cached response — none of the
      // above code runs again. No double-charge. No duplicate records.
      // ---------------------------------------------------------------

      return res.status(201).json({
        id: paymentId,
        amount,
        currency,
        customerId,
        status: 'completed',
        createdAt: new Date().toISOString(),
      });
    } catch (error) {
      console.error('Payment failed:', error);
      return res.status(500).json({
        error: 'PAYMENT_FAILED',
        message: 'An unexpected error occurred while processing the payment.',
      });
    }
  }
);

// =============================================================================
// ROUTE: Create Order (Idempotency OPTIONAL but recommended)
// =============================================================================

app.post(
  '/api/v1/orders',

  // Optional — clients CAN send an idempotency key, but don't have to
  idempotencyMiddleware(idempotencyService),

  async (req, res) => {
    const { items, customerId, shippingAddress } = req.body;

    // Business logic...
    const orderId = generateId();

    return res.status(201).json({
      id: orderId,
      items,
      customerId,
      shippingAddress,
      status: 'confirmed',
      createdAt: new Date().toISOString(),
    });
  }
);

// =============================================================================
// ROUTE: Get Payment (Naturally idempotent — no middleware needed)
// =============================================================================

app.get('/api/v1/payments/:id', async (req, res) => {
  // GET is already idempotent — same request always returns same data
  // No middleware needed here
  return res.status(200).json({ id: req.params.id, status: 'completed' });
});

// =============================================================================
// CLIENT-SIDE USAGE EXAMPLE (How the frontend/mobile app should call this)
// =============================================================================

/*
  // React / Mobile / Any HTTP client:
  import { v4 as uuidv4 } from 'uuid';

  async function createPayment(amount, currency) {
    // Generate the key ONCE, before the first attempt
    const idempotencyKey = uuidv4();

    // Retry logic — safe because of idempotency
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const response = await fetch('/api/v1/payments', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': idempotencyKey,  // <-- Same key on every retry
          },
          body: JSON.stringify({ amount, currency, customerId: 'cus_123' }),
        });

        if (response.ok) return await response.json();

        // 409 = still processing, wait and retry
        if (response.status === 409) {
          await sleep(2000);
          continue;
        }

        // Other errors — don't retry
        throw new Error(`Payment failed: ${response.status}`);
      } catch (err) {
        if (attempt === 3) throw err;
        await sleep(1000 * attempt); // Exponential backoff
      }
    }
  }
*/

// =============================================================================
// HELPER
// =============================================================================

function generateId(): string {
  return `pay_${Date.now()}_${Math.random().toString(36).substring(2, 10)}`;
}

// Start server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
