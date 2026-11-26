---
id: CG-EA-010
title: AI reference architecture and AI landing zone
owner: Enterprise Architecture
version: 2.1
status: Approved
updated: 2026-09-03
summary: Build/buy/extend rule, mandatory AI landing zone, standard platform services, integration patterns, NFR tiers and shared components for every AI workload.
---

# AI reference architecture and AI landing zone

## Build, buy or extend

1. **Microsoft 365 Copilot first** — if the need is personal productivity over Microsoft 365 content, use Copilot.
2. **Extend** — Copilot Studio agents or declarative agents when the data is reachable through approved connectors and the
   logic is low-code.
3. **Build (pro-code)** — Azure AI Foundry Agent Service and Semantic Kernel when you need core-system integration,
   custom retrieval, complex orchestration, or customer-facing channels.
The decision and its rationale are recorded in the solution design (ADR-001 of every AI solution).

## AI landing zone (mandatory)

Every AI workload is deployed into an **AI application landing zone** spoke (Cloud Adoption Framework AI landing zone,
Layer 2 "agent operations" spoke of the AI Citadel Blueprint), peered to the connectivity hub, with:
Azure AI Foundry project, Azure AI Search (Standard S1+), Storage, Key Vault, App Service or Container Apps, Application
Insights — all with private endpoints, provisioned by the `ai-spoke` Terraform module from the platform registry.
Model access is **only** through the Citadel AI Hub in the hub subscription.

## Standard platform services

| Capability | Standard |
|---|---|
| Models | PTU deployments behind Citadel AI Hub (CG-AI-002) |
| Orchestration and agents | Azure AI Foundry Agent Service + Semantic Kernel (.NET or Python) |
| Retrieval | Azure AI Search (hybrid + semantic ranker), vector fields with `embed-large` |
| Data | Microsoft Fabric / OneLake (governed source), Azure SQL for app state, Cosmos DB for conversation history |
| Hosting | Azure Container Apps (default) or App Service |
| Integration | Azure API Management (enterprise APIs), Service Bus and Event Grid (events), Logic Apps (SaaS connectors) |
| Identity | Microsoft Entra ID |
| Monitoring | Azure Monitor, Application Insights, Log Analytics; Microsoft Sentinel for security |

## Integration patterns

- Synchronous calls to core systems (Temenos, Guidewire, SAP, Dynamics 365, ServiceNow) only through the **enterprise APIM**
  APIs owned by the system teams; no direct database access.
- Events through Service Bus topics; reads for analytics through OneLake shortcuts.
- Agents expose tools as MCP servers published via Citadel Publish Contracts (CG-AI-001).

## Non-functional tiers

| Tier | Availability | RTO / RPO | Topology |
|---|---|---|---|
| Tier 1 (customer-facing, critical) | 99.9% | 4 h / 15 min | Active in UAE North, warm standby in UAE Central |
| Tier 2 (internal, business-important) | 99.5% | 24 h / 4 h | UAE North, IaC redeploy to UAE Central |
| Tier 3 (internal, non-critical) | 99% | 72 h / 24 h | UAE North only |

## Shared, reusable components

Citadel AI Hub, the `ai-spoke` landing zone module, the **prompt library** and **evaluation harness** (GenAIOps template,
CG-ENG-040), shared AI Search indexes for policy documents, the Purview-integrated document ingestion pipeline, and MCP
tools published in API Center (for example `customer-lookup`, `policy-search`, `servicenow-ticket`).

## Questionnaire answers

- architect#2: Copilot first for personal productivity over Microsoft 365 content; extend with Copilot Studio or declarative agents when approved connectors and low-code logic suffice; build pro-code on Azure AI Foundry Agent Service and Semantic Kernel for core-system integration, custom retrieval, complex orchestration or customer channels. Recorded as ADR-001.
- architect#3: Yes. Every AI workload uses the AI application landing zone spoke (CAF AI landing zone / AI Citadel Layer 2) provisioned with the ai-spoke Terraform module, with private endpoints and model access only via the Citadel AI Hub.
- architect#4: Models on PTU via Citadel AI Hub; Azure AI Foundry Agent Service with Semantic Kernel; Azure AI Search; Microsoft Fabric/OneLake, Azure SQL and Cosmos DB; Azure Container Apps or App Service; APIM, Service Bus, Event Grid and Logic Apps for integration; Entra ID; Azure Monitor and Sentinel.
- architect#7: Core systems only through enterprise APIM APIs owned by the system teams (no direct DB access), events via Service Bus topics, analytics reads via OneLake shortcuts, and agent tools as MCP servers published through Citadel Publish Contracts.
- architect#10 (partial): Three NFR tiers apply: Tier 1 99.9% with RTO 4 h / RPO 15 min active in UAE North with warm standby in UAE Central; Tier 2 99.5% with RTO 24 h / RPO 4 h; Tier 3 99% with RTO 72 h / RPO 24 h. The tier of this application must be decided.
- architect#14: Shared components are the Citadel AI Hub, the ai-spoke landing zone module, the prompt library and evaluation harness in the GenAIOps template, shared AI Search policy indexes, the Purview-integrated ingestion pipeline and reusable MCP tools registered in API Center.
- developer#4: Standard is Azure AI Foundry Agent Service with Semantic Kernel (.NET or Python). The GenAIOps starter template (genaiops-template in GitHub Enterprise) includes the Citadel client, prompt library, evaluation harness, CI/CD workflows and the ai-spoke Terraform module.
