---
id: CG-AI-003
title: AI model catalogue and model lifecycle
owner: AI Platform team (Office of the Group CTO)
version: 1.3
status: Approved
updated: 2026-08-19
summary: How models get approved, versioned, upgraded and retired; model aliases decouple applications from deployments.
---

# AI model catalogue and model lifecycle

## Catalogue

The approved model catalogue is published in the Citadel developer portal. Only catalogue models can be used in production.
A model enters the catalogue after: availability on PTU in UAE North, Microsoft data-processing terms review (no training on
customer data, no data leaving the UAE), Responsible AI Office review, red-team baseline by Cyber Defence, and a cost estimate.
The **AI Model Review** meets every two weeks; a request with a complete pack takes about **2 weeks**.

Open-weight or third-party models (for example via Foundry Models) follow the same process and must be hosted in UAE North.

## Versioning and upgrades

- Deployments pin a **specific model version**; auto-upgrade is disabled on all PTU deployments.
- Applications reference **aliases** (`chat-standard`, `chat-mini`, `embed-large`); the AI Platform team moves an alias to a
  new version only after each consuming application has passed its regression evaluation in its test environment.
- Upgrade window: an alias is moved at least **30 days before** the retirement date published by Microsoft.
- Applications receive 60 days' notice of an alias change and must run their evaluation suite against the new version
  through the `canary` alias suffix (for example `chat-standard-canary`).

## Questionnaire answers

- developer#3: Versions are pinned and auto-upgrade is disabled on PTU deployments. Apps use aliases; the AI Platform team moves an alias to a new version only after each consuming app passes regression evaluation against the canary alias (60 days' notice, at least 30 days before Microsoft's retirement date).
