# Idempotency — Architecture Reference Guide

## For Senior Backend Engineers & System Architects

---

## 1. What is Idempotency?

An operation is **idempotent** if performing it N times produces the same result as performing it once.

```
f(x) = f(f(x))    // Mathematical definition
```

In APIs: `POST /payments` with the same idempotency key should create **exactly one** payment, no matter how many times the client calls it.

---

## 2. Why It Matters (The Real-World Problem)

```
Client ──POST /pay──► Server ──────► Payment Provider
                         │                    │
                         │     ✅ Charged      │
                         │◄────────────────────│
                         │
                    ❌ Network dies here
                         │
Client (no response)     │
Client ──RETRY /pay──► Server ──────► Payment Provider
                                          │
                                   💀 DOUBLE CHARGE
```

Without idempotency, the retry creates a **duplicate transaction**.

With idempotency:

```
Client ──RETRY /pay──► [Idempotency Layer]
                           │
                      Key exists? ──YES──► Return cached response ✅
                           │
                          NO
                           │
                      Process normally
```

---

## 3. HTTP Methods & Natural Idempotency

| Method   | Naturally Idempotent? | Needs Idempotency Key? |
|----------|-----------------------|------------------------|
| GET      | ✅ Yes                | No                     |
| PUT      | ✅ Yes (full replace) | Usually No             |
| DELETE   | ✅ Yes                | No                     |
| HEAD     | ✅ Yes                | No                     |
| **POST** | ❌ **No**             | **YES — Critical**     |
| PATCH    | ⚠️ Depends            | Recommended            |

---

## 4. Architecture Patterns

### Pattern A: Redis Middleware (API Edge)
Best for: General API deduplication, non-critical operations

```
Client → API Gateway → [Redis Idempotency Middleware] → Controller → Service → DB
```

**Pros:** Fast (~1ms), simple, works across all routes  
**Cons:** Not ACID, can lose data on Redis failure  

### Pattern B: Database-Level (Service Layer)
Best for: Financial transactions, critical mutations

```
Client → Controller → Service → [DB Transaction with UNIQUE constraint] → DB
```

**Pros:** ACID guaranteed, survives failures  
**Cons:** Slower (~5-10ms), coupled to business logic  

### Pattern C: Belt & Suspenders (Production Best Practice)
Best for: Payment systems, banking, e-commerce

```
Client → [Redis Check (fast reject)] → Controller → [DB Transaction (guarantee)] → DB
```

**Use both layers.** Redis catches obvious retries fast. DB guarantees correctness.

---

## 5. The Idempotency Key Contract

### Client Responsibilities:
1. Generate a UUID v4 **before** the first request attempt
2. **Reuse the SAME key** on every retry of the same logical operation
3. Generate a **NEW key** for each new logical operation
4. Store the key until you get a definitive response

### Server Responsibilities:
1. Validate the key format
2. Check if the key has been seen before
3. Verify the request body matches (fingerprint check)
4. If new: process and store result
5. If seen: return cached result
6. If in-flight: return 409 with retry guidance

### HTTP Headers:
```
Idempotency-Key: 550e8400-e29b-41d4-a716-446655440000
```

### Response Headers (on replay):
```
X-Idempotent-Replayed: true
```

---

## 6. State Machine

```
                    ┌─────────────┐
  New Request ──────►  PROCESSING  │
                    └──────┬──────┘
                           │
               ┌───────────┼───────────┐
               │           │           │
               ▼           ▼           ▼
         ┌──────────┐ ┌────────┐ ┌────────┐
         │COMPLETED │ │ FAILED │ │TIMEOUT │
         └──────────┘ └────────┘ └────────┘
              │           │           │
              │           │           │
         Return cached  Allow retry  Allow retry
         response       (delete key) (delete key)
```

---

## 7. Best Practices

### DO ✅

1. **Use UUID v4 for idempotency keys** — collision-resistant, no coordination needed
2. **Store request fingerprints** — detect misuse (same key, different body)
3. **Set TTL on idempotency records** — 24h is standard (Stripe uses 24h)
4. **Use distributed locks** for concurrent request handling
5. **Return the same HTTP status code** on replay as on original
6. **Mark the response header** when returning a replayed response
7. **Make idempotency REQUIRED on payment endpoints** — no exceptions
8. **Pass idempotency keys downstream** — e.g., to Stripe's own idempotency_key parameter
9. **Handle the "processing" state** — return 409 with Retry-After
10. **Clean up failed keys** — allow retries after failures

### DON'T ❌

1. **Don't generate idempotency keys server-side** — defeats the purpose
2. **Don't use sequential IDs** — predictable, vulnerable to enumeration
3. **Don't skip fingerprint validation** — leads to silent data corruption
4. **Don't make GET requests require idempotency keys** — they're already idempotent
5. **Don't store idempotency records forever** — set TTL and clean up
6. **Don't trust Redis alone for financial transactions** — use DB-level too
7. **Don't return different status codes on replay** — breaks client expectations
8. **Don't allow the same key with different request bodies** — return 422
9. **Don't block on lock acquisition forever** — use timeouts
10. **Don't forget to handle the "still processing" race condition**

---

## 8. Error Handling Matrix

| Scenario                     | HTTP Status | Action                                |
|------------------------------|-------------|---------------------------------------|
| Missing required key         | 400         | Reject with clear error message       |
| Invalid key format           | 400         | Reject with format requirements       |
| Key reuse (different body)   | 422         | Reject — client must use new key      |
| Duplicate (same body)        | Original    | Return cached response                |
| Concurrent (still processing)| 409         | Return with Retry-After header        |
| Lock acquisition failed      | 409         | Return with Retry-After header        |
| Server error during process  | 500         | Delete key, allow retry               |

---

## 9. Testing Checklist

- [ ] First request succeeds and returns 201
- [ ] Retry with same key + same body returns cached 201
- [ ] Retry with same key + different body returns 422
- [ ] Concurrent requests with same key — only one processes
- [ ] After TTL expiry, key can be reused
- [ ] Failed requests allow retry with same key
- [ ] Redis down → graceful degradation (process without caching)
- [ ] Response header `X-Idempotent-Replayed: true` on replays
- [ ] Performance: < 5ms overhead per request

---

## 10. Production Monitoring

Track these metrics:

```
idempotency_cache_hit_total        — How often retries are served from cache
idempotency_cache_miss_total       — New unique requests
idempotency_key_reuse_error_total  — Clients misusing keys (different payload)
idempotency_lock_timeout_total     — Concurrent request contention
idempotency_processing_duration    — Time to check/store idempotency records
```

Alert on:
- `key_reuse_error` spike → Client bug (generating same key for different ops)
- `lock_timeout` spike → Performance issue or hot key
- `cache_hit` > 50% → Client is retrying too aggressively

---

## 11. Industry References

| Company | TTL     | Key Header           | Required On     |
|---------|---------|----------------------|-----------------|
| Stripe  | 24h     | Idempotency-Key      | All POST        |
| PayPal  | 72h     | PayPal-Request-Id    | All mutations   |
| AWS     | Varies  | ClientToken          | Select APIs     |
| Square  | 45 days | Idempotency-Key      | All POST        |
| Adyen   | ∞       | Built into reference | All payments    |
