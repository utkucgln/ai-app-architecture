---
id: CG-AI-001
title: Citadel AI Hub — enterprise AI gateway standard
owner: AI Platform team (Office of the Group CTO)
version: 2.4
status: Approved
updated: 2026-10-12
summary: All model, tool (MCP) and agent (A2A) traffic goes through the Citadel AI Hub, our APIM-based AI gateway built on the Microsoft AI Citadel Governance Hub. Onboarding via Access Contracts.
---

# Citadel AI Hub — enterprise AI gateway standard

The **Citadel AI Hub** is Contoso Gulf's central AI gateway and governance plane. It is our deployment of the Microsoft
**AI Citadel Governance Hub** accelerator (Layer 1 of the AI Citadel Blueprint), built on **Azure API Management (Premium,
UAE North, internal VNet mode)** in the platform hub subscription, with a standby gateway unit in UAE Central.

## Mandatory use

- **All** generative AI traffic — chat, embeddings, responses and realtime — from any application, agent or Copilot Studio
  custom connector **must** go through the Citadel AI Hub. Direct calls to Azure OpenAI / Foundry endpoints are blocked by
  Azure Policy (`deny-direct-openai-access`) and network rules.
- Applications call **model aliases** (see CG-AI-003), never deployment names. The hub maps aliases to PTU deployments.

## Onboarding: Access Contracts

A team onboards by raising an **Access Contract** pull request in the `citadel-contracts` repository:

- application ID and Entra workload identity (managed identity) of the caller;
- allowed model aliases, MCP tools and agents;
- tokens-per-minute (TPM) quota and monthly token budget, derived from the PTU allocation (CG-AI-002);
- content safety and PII policy profile (`standard`, `confidential`, `customer-facing`);
- cost centre for chargeback.

The AI Platform team reviews within **5 working days**. Merging the PR creates the APIM product and subscription.

## Publishing tools and agents: Publish Contracts

MCP servers (tools) and A2A agents that other teams may reuse are published through **Citadel Publish Contracts** and
registered in **Azure API Center**, which is our **agent and tool registry**. Unregistered MCP servers must not be called
from production.

## Policies enforced at the gateway

- Entra ID JWT validation (managed identity tokens only, no subscription keys in production).
- Per-contract TPM throttling and monthly quotas; priority lanes for Priority 1 use cases.
- **Azure AI Content Safety** with **Prompt Shields** (direct and indirect attacks) on every request; PII detection and
  redaction according to the policy profile.
- Token usage emitted per contract to Log Analytics → **chargeback** report in Microsoft Fabric.
- Full prompt and completion logging to the AI audit workspace with masking (see CG-SEC-030 for retention).
- Semantic caching is available on request for FAQ-type workloads.

## Questionnaire answers

- architect#5: Yes. All model, embedding, MCP tool and A2A agent traffic must go through the Citadel AI Hub (Azure API Management based on the AI Citadel Governance Hub), which enforces Entra ID auth, TPM quotas, content safety and PII policies, logging and per-cost-centre chargeback. Direct model endpoint access is blocked by Azure Policy.
- architect#8: Model Context Protocol for tools and A2A for agents. Shared tools and agents are published through Citadel Publish Contracts and registered in Azure API Center, which is the central agent and tool registry; unregistered MCP servers are not allowed in production.
- developer#14 (partial): Throughput comes from the shared PTU pool in UAE North and is allocated per application through a Citadel Access Contract (TPM quota and monthly token budget). Default targets: first token under 2 seconds for chat; the application's own latency target and token budget per request must be set in the Access Contract.
