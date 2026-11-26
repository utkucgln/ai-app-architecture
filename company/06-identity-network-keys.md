---
id: CG-SEC-021
title: Identity, network and key management baseline for AI workloads
owner: Group CISO — Security Architecture
version: 1.8
status: Approved
updated: 2026-06-30
summary: Entra ID for users, workloads and agents, managed identities and Key Vault, Conditional Access, private endpoints, controlled egress and customer-managed keys.
---

# Identity, network and key management baseline for AI workloads

## Identity

- **Microsoft Entra ID** is the only identity provider for users, workloads and agents. Agents get an
  **Entra Agent ID** (agent identity) registered in the agent registry.
- Workloads use **managed identities**; API keys and connection strings with secrets are forbidden. Remaining secrets
  (third-party only) live in **Key Vault** with RBAC and 90-day rotation.
- Access to user data uses **on-behalf-of (OBO)** flows so retrieval runs with the signed-in user's permissions.
- **Conditional Access**: phishing-resistant MFA and compliant device for staff; privileged access through PIM with
  just-in-time elevation; workload identity Conditional Access for service principals.
- Least privilege: data-plane RBAC roles only (for example *Search Index Data Reader*), no Contributor on production.

## Network

- Private endpoints are **mandatory** for Foundry, AI Search, Storage, Key Vault, Cosmos DB and SQL; public network access
  disabled (Azure Policy `deny-public-network-access`).
- Hub-and-spoke: egress only through the hub **Azure Firewall Premium** with an FQDN allow-list; TLS inspection for
  outbound internet; no direct internet egress from AI spokes.
- Inbound for customer-facing apps through **Azure Front Door Premium with WAF** and Private Link origins.

## Encryption and keys

- Encryption at rest with **customer-managed keys (CMK)** in Key Vault Premium (HSM-backed) for Storage, AI Search,
  Cosmos DB and Foundry resources holding Confidential data. Key rotation yearly or on incident.
- TLS 1.2+ everywhere.

## Questionnaire answers

- security#2: Entra ID for users, workloads and agents (Entra Agent ID), managed identities only, phishing-resistant MFA and compliant device via Conditional Access for staff, PIM just-in-time for privileged roles, workload identity Conditional Access, OBO for user-data access, and data-plane least-privilege RBAC.
- security#3: Yes. Private endpoints are mandatory for Foundry, AI Search, Storage, Key Vault, Cosmos DB and SQL with public network access denied by Azure Policy; egress only through the hub Azure Firewall Premium with FQDN allow-list; customer-facing inbound via Front Door Premium with WAF and Private Link.
- security#8: Customer-managed keys (HSM-backed Key Vault Premium) are required for resources holding Confidential data; keys rotate yearly or on incident; third-party secrets in Key Vault rotate every 90 days.
- developer#12: Yes. Managed identities everywhere and Key Vault for any remaining third-party secret; API keys and secret connection strings are forbidden, and Citadel accepts managed identity tokens only.
- architect#9: Yes. Microsoft Entra ID is the standard for user, workload and agent identities (Entra Agent ID), with on-behalf-of flows for permission-aware access to data.
- developer#7: Retrieval runs on behalf of the signed-in user (OBO) and AI Search applies security trimming with ACL and Purview label filter fields, so users never see content they could not open directly.
