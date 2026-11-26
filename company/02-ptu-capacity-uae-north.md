---
id: CG-AI-002
title: Model capacity — Provisioned Throughput Units (PTU) in UAE North
owner: AI Platform team (Office of the Group CTO)
version: 1.6
status: Approved
updated: 2026-10-28
summary: Generative AI capacity is provisioned throughput (PTU) in UAE North only; pay-as-you-go is not available in the UAE and other regions are not allowed. How capacity is allocated, monitored and protected.
---

# Model capacity — Provisioned Throughput Units (PTU) in UAE North

## Why PTU only

Pay-as-you-go (Standard) deployments of the models we use are **not offered by Microsoft in the UAE regions**. Provisioned
throughput is the only option that keeps inference inside the country. Because data residency (CG-SEC-020) forbids
processing outside the UAE, **there is no spillover to other regions and no pay-as-you-go fallback**. Every application must
live within the PTU capacity allocated to it.

## Current deployments (UAE North, behind Citadel AI Hub)

| Model alias | Deployment | Capacity | Notes |
|---|---|---|---|
| `chat-standard` | gpt-4.1 (regional provisioned) | 500 PTU shared pool | Default for reasoning-heavy chat and RAG |
| `chat-mini` | gpt-4.1-mini (regional provisioned) | 200 PTU shared pool | Classification, routing, extraction, summaries |
| `embed-large` | text-embedding-3-large | Managed by AI Platform team | Indexing and retrieval embeddings |

A warm standby PTU reservation of 25% of the production pool exists in **UAE Central** for disaster recovery only.

## Allocation rules

- Capacity is allocated per application in **Citadel Access Contracts** as TPM quota plus a monthly token budget.
- Priority 1 use cases (AI Portfolio Board) get guaranteed lanes; others share best-effort capacity.
- New or larger allocations are requested through the **monthly AI Capacity Review**; buying extra PTU takes 4–6 weeks
  (procurement plus Microsoft capacity confirmation).
- Batch and indexing jobs must run **between 22:00 and 06:00 GST** or use `chat-mini`.

## Behaviour under load (mandatory application patterns)

- Expect **HTTP 429** when the pool is saturated. Retry with exponential backoff honouring `retry-after-ms`, at most 3 retries.
- Degrade gracefully: switch to `chat-mini` for non-critical steps, shorten context, or queue the request and tell the user.
- Keep prompts lean: max **8,000 input tokens** per call by default; larger contexts need an approved exception.
- Utilisation above 80% for 15 minutes raises a capacity alert to the AI Platform team.

## Questionnaire answers

- developer#2: Approved models are the aliases chat-standard (gpt-4.1), chat-mini (gpt-4.1-mini) and embed-large (text-embedding-3-large), all on provisioned throughput (PTU) in UAE North behind the Citadel AI Hub. New models are requested through the AI Capacity Review and the model catalogue process in CG-AI-003.
- developer#15: Under PTU saturation the gateway returns 429. Apps must retry with exponential backoff honouring retry-after (max 3), degrade to chat-mini or shorter context for non-critical steps, or queue and inform the user. There is no pay-as-you-go or cross-region fallback because PTU in UAE North is the only allowed capacity; UAE Central holds a DR-only standby reservation.
- architect#12: Applications use model aliases through the Citadel AI Hub, so models can be swapped without code changes. Capacity is PTU-only in UAE North (pay-as-you-go is not available in the UAE and other regions are not allowed); multi-model routing between chat-standard and chat-mini is done at the gateway. Model deprecations follow the lifecycle in CG-AI-003.
- architect#13 (partial): AI cost is the PTU reservation cost, charged back monthly to cost centres in proportion to tokens consumed per Access Contract (Fabric chargeback report). The target cost per transaction for this application must be set in its business case.
