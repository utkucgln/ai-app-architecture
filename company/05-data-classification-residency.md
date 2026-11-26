---
id: CG-SEC-020
title: Data classification, residency and protection for AI
owner: Group Data Office (CDO) with Group CISO
version: 2.0
status: Approved
updated: 2026-07-21
summary: Which classification levels AI may process, Purview labelling, UAE data residency, retention and no-training terms, DLP and oversharing controls.
---

# Data classification, residency and protection for AI

## Classification levels

| Level | Purview label | May AI process it? |
|---|---|---|
| Public | Public | Yes |
| Internal | General | Yes |
| Confidential | Confidential | Yes, in AI landing zones with the `confidential` policy profile |
| Restricted (customer PII at scale, health, card data) | Highly Confidential | Only with an approved exception from the CISO and DPO; never in prompts sent to agents with external tools |

Purview sensitivity labels are **mandatory** and enforced end to end: ingestion pipelines read labels, Azure AI Search
indexes carry the label as a filterable field, and responses inherit the highest label of their grounding sources.

## Residency

All data, indexes, logs, prompts and completions, and model inference stay in the **UAE (UAE North, DR in UAE Central)**.
No data may leave the country. Microsoft processing terms for Azure OpenAI / Foundry in-region deployments were reviewed by
Legal: customer data is **not used to train** models and abuse monitoring data stays in the region.

## Retention

Prompts and completions are stored in the AI audit workspace (Log Analytics, UAE North) for **12 months**, then archived
for **7 years** for regulated businesses (CBUAE record-keeping). Conversation history in apps: 90 days unless the business
case justifies longer.

## Leakage and oversharing controls

- **Microsoft Purview DSPM for AI** and Purview DLP policies on Copilot and Citadel traffic; PII redaction at the gateway.
- Before a data source is used for grounding, the data owner completes an **access review** (SharePoint Advanced Management
  site access reviews, restricted content discovery for overshared sites) and the Group Data Office signs it off.
- Masking of PII in application logs and traces is mandatory.

## Questionnaire answers

- security#1: Public, Internal and Confidential data may be processed (Confidential only with the confidential policy profile); Restricted/Highly Confidential needs a CISO and DPO exception. Purview sensitivity labels are mandatory and enforced end to end, including as a filter field in search indexes and inherited by responses.
- security#5: Purview DSPM for AI and DLP policies cover Copilot and Citadel traffic, the Citadel AI Hub redacts PII according to the policy profile, and masking of personal data in application logs and traces is mandatory.
- security#6 (partial): Every grounding source needs a data-owner access review (SharePoint Advanced Management access reviews, restricted content discovery) signed off by the Group Data Office before use; the specific sources of this application still need that review.
- security#7: Prompts and completions are kept in the UAE North AI audit workspace for 12 months, then archived 7 years for regulated businesses; app conversation history 90 days by default. Legal confirmed that in-region Azure OpenAI / Foundry data is not used for model training.
- architect#11: All data, indexes, logs, prompts and inference must stay in the UAE (UAE North primary, UAE Central DR). No data may leave the country.
- architect#6 (partial): Microsoft Fabric / OneLake is the governed source for grounding data, catalogued in Purview with mandatory sensitivity labels; the data owner and quality checks for this application's sources must be named.
