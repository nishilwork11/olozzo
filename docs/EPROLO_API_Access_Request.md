# EPROLO — API Access Request

**Purpose:** get EPROLO's API document and confirm its capabilities, so the integration described in [EPROLO_Integration_Plan.md](EPROLO_Integration_Plan.md) can be built without guessing.
**Date:** 2026-11-27

EPROLO does not publish API documentation. Per their own [API page](https://eprolo.com/eprolo-api/), the document is sent privately by your account support rep. Until it arrives, the wire-format half of the integration cannot be written.

---

## Step 1 — Create the EPROLO account

1. Register at <https://eprolo.com/app/register.html>. An email address is all that is required; registration is free.
2. Sign in and open **My Dashboard**.
3. Open the **message box** — the avatar in the lower-right corner of the dashboard.

## Step 2 — Send the request

Paste the message below to your Account Support Rep in that message box. It asks for the document and, in the same breath, the specific answers the build depends on — that avoids a week of round trips.

> **Subject: API access request — API document and technical details**
>
> Hello,
>
> I run an ecommerce store and would like to integrate EPROLO directly with my own platform using your API, rather than through the Shopify or WooCommerce apps. Please could you send me the EPROLO API document.
>
> To plan the integration properly, I would also be grateful for answers to the following. If the document already covers any of them, just say so and I will read it there.
>
> **Access and authentication**
> 1. Is API access included in my account as it stands, or does it require a particular plan, order volume, or approval step? Is there any fee?
> 2. What is the API base URL?
> 3. How does authentication work — a static API key, an issued token, OAuth, or request signing? If tokens are issued: how long do they last, how are they refreshed, and is there a rate limit on issuing them?
> 4. Which HTTP header or parameter carries the credential?
>
> **Products**
> 5. Which endpoint lists catalogue products? Does it support keyword search, category filtering and pagination, or is the catalogue only available as a bulk export or feed?
> 6. Which endpoint returns a single product's full detail — description, images, and attributes?
> 7. How are product variants represented? What identifies a variant uniquely (variant id, SKU, or both), and is that identifier stable over time?
> 8. Are images returned as URLs I may hotlink, or must they be downloaded and rehosted? Is there a usage restriction on the product images and descriptions?
>
> **Pricing and inventory**
> 9. Which currency are costs quoted in? Are the quoted prices net or do they include VAT?
> 10. Which endpoint returns current stock, and at what granularity — per product or per variant? How often may I poll it, and are there separate warehouses with separate stock levels?
>
> **Orders**
> 11. Which endpoint creates or submits an order? May I include my own order reference, and will EPROLO reject a duplicate submission that carries a reference it has already seen? (I need to guarantee an order is never placed twice.)
> 12. How is an EPROLO order paid for — a prepaid wallet or balance, an invoice, or a card charge? **Can that payment be triggered through the API, or must it be done by hand in the dashboard?** I will not automate a charge unless you confirm the supported method.
> 13. What happens if an item in a submitted order is out of stock or discontinued? Is the whole order rejected, or the single line?
> 14. Which endpoint returns an order's current status, and which returns its tracking number and carrier?
>
> **Shipping**
> 15. Can I retrieve available shipping methods and their costs for a given destination country and basket **before** creating the order? Which endpoint, and which countries do you ship to from which warehouses?
>
> **Operations**
> 16. Do you support webhooks or callbacks for stock changes, order status or tracking? If so, how is the request signed so I can verify it genuinely came from EPROLO?
> 17. What are the API rate limits, per endpoint if they differ? Which HTTP status and headers do you return when a limit is hit?
> 18. Is there a sandbox or test environment where I can test order creation without placing a real order or spending money? If not, what is the recommended way to test an order end to end?
> 19. What is the error-response format, and which errors are safe to retry?
> 20. Is the API versioned, and how are breaking changes announced?
>
> Thank you very much — once I have the document I can start the integration straight away.
>
> Best regards,

## Step 3 — When the document arrives

1. Save it into `docs/` — e.g. `docs/EPROLO_API_Document.pdf` (keep the original filename if it is clearer).
2. Say so, and the plan moves to **Stage 1**: every requirement in the brief gets marked *supported*, *unsupported*, or *needs a workaround* against the real document, the `EproloCatalogItem` schema question is settled, and implementation begins.

> **Do not paste credentials into chat or into any file in the repo.** The API key goes only into `.env` locally and into your host's environment variables in production, exactly like `BIGBUY_API_KEY` and `STRIPE_SECRET_KEY` today. `.env` is git-ignored.

## If EPROLO declines or stalls

Possible outcomes and what each means:

| Outcome | Consequence |
|---|---|
| API access needs a paid plan or volume commitment | A commercial decision for you; the build plan is unaffected. |
| Document arrives but has no order-create endpoint | EPROLO cannot be automated for fulfilment. Products could still be imported and orders fulfilled by hand in their dashboard — a materially smaller integration, worth re-deciding. |
| Document arrives but has no catalogue/search endpoint | A bulk feed plus a local snapshot table, as already done for BigBuy. Workable. |
| No reply or access refused | EPROLO cannot be integrated. CJdropshipping and BigBuy already cover the same need and both have real API contracts. |
