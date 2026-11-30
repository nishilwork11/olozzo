# Olozzo.com documentation

**New developer? Start with the [Developer Setup Guide](Olozzo_Stripe_Developer_Setup_Guide.md).**

| Document | For | Contents |
|---|---|---|
| [Developer Setup Guide](Olozzo_Stripe_Developer_Setup_Guide.md) | Developers | Clone → local setup → Stripe sandbox → test payments |
| [Integration Guide](Olozzo_Stripe_Live_Integration_Guide.md) | Developers | Architecture, findings, test matrix, troubleshooting, references |
| [Live Deployment Guide](Olozzo_Stripe_Live_Deployment_Guide.md) | Developers, DevOps, PM | Blockers, production configuration, webhooks, command catalog, rollback |
| [Production Runbook](Olozzo_Stripe_Production_Runbook.md) | Developers, DevOps | Step-by-step deployment with approval gates |
| [Launch Checklist](Olozzo_Stripe_Launch_Checklist.md) | Client, PM, developer, DevOps | Tasks and sign-offs before live payments |
| [Test/Live Mode Guide](Olozzo_Stripe_Test_Live_Mode_Guide.md) | Developers, DevOps | Sandbox vs live keys, staging, safe switching |
| [Client Setup Guide](Olozzo_Stripe_Client_Setup_Guide.md) | Business owner | Stripe account, verification, bank account, payouts |

## Supplier integrations

| Document | For | Contents |
|---|---|---|
| [CJdropshipping — Connect API Guide](Olozzo_CJdropshipping_Connect_API_Guide.md) | Business owner | Create CJ account, get API key, connect to Olozzo |
| [CJdropshipping — Setup Guide](Olozzo_CJdropshipping_Setup_Guide.md) | Developers | Env, migration, import, background jobs, wallet |
| [CJdropshipping — Integration Plan](CJdropshipping_Integration_Plan.md) | Developers | Architecture and design |
| [BigBuy — Connect API Guide](Olozzo_BigBuy_Connect_API_Guide.md) | Business owner | Create BigBuy account (API pack), get key, connect to Olozzo |
| [BigBuy — Setup Guide](Olozzo_BigBuy_Setup_Guide.md) | Developers | Env, migration, catalogue cache, import, background jobs, balance |
| [EPROLO — Setup Guide](Olozzo_EPROLO_Setup_Guide.md) | Developers | Local env, migration, and step-by-step local testing (incl. testing without EPROLO's API) |
| [EPROLO — Integration Plan](EPROLO_Integration_Plan.md) | Developers | Architecture, design and build status — **built except `src/lib/eprolo/api.ts`, which needs EPROLO's API document** |
| [EPROLO — API Access Request](EPROLO_API_Access_Request.md) | Business owner | How to obtain EPROLO API access and the document, with the questions to ask |

PDF copies of each document are in this folder. `Olozzo_Stripe_Documentation.zip` contains all PDFs and Markdown sources for sharing.
