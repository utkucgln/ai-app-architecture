---
id: CG-000
title: Contoso Gulf Group — company profile and AI strategy
owner: Office of the Group CTO
version: 3.0
status: Approved
updated: 2026-09-30
summary: Who we are, our regulatory context, AI strategy pillars, portfolio prioritisation and the teams that own AI standards.
---

# Contoso Gulf Group — company profile and AI strategy

> Fictional organisation used for the AI App Architecture forum demo.

## Who we are

Contoso Gulf Group is a diversified financial services group headquartered in Abu Dhabi, United Arab Emirates, with three
regulated businesses: **Contoso Gulf Bank** (retail and SME banking), **Contoso Takaful & Insurance** and **Contoso Wealth**.
About 9,500 employees, 2.1 million customers, operations in the UAE only.

- Cloud: Microsoft Azure is the strategic cloud. Primary region **UAE North**, disaster recovery region **UAE Central**.
- Productivity: Microsoft 365 E5 with Microsoft 365 Copilot for all knowledge workers.
- Core systems: Temenos core banking, Guidewire (insurance), SAP S/4HANA (finance and HR), Dynamics 365 Customer Service,
  ServiceNow (ITSM), Microsoft Fabric / OneLake (enterprise data platform).

## Regulatory context

UAE Personal Data Protection Law (Federal Decree-Law No. 45 of 2021), Central Bank of the UAE (CBUAE) regulations including
outsourcing and cloud guidance, Insurance Authority rules, and the UAE Information Assurance (IA) Standard. The group has
adopted **ISO/IEC 42001** (AI management system) and uses the **NIST AI RMF** as its AI risk vocabulary.

## AI strategy 2026–2028: four pillars

1. **Customer excellence** — faster, more accurate service and claims handling.
2. **Employee productivity** — Copilot for every employee, agents for repetitive knowledge work.
3. **Risk and compliance intelligence** — AML, fraud, regulatory reporting.
4. **Engineering acceleration** — AI-assisted software delivery.

Every AI use case must map to one pillar and to a measurable business KPI before it is funded.

## AI portfolio prioritisation

The **AI Portfolio Board** (monthly, chaired by the Group CTO) scores use cases on value, feasibility, risk and data
readiness. Priority 1 use cases get PTU capacity and platform-team support first. Use cases are tracked in the AI portfolio
register in ServiceNow SPM.

## Who owns what

| Area | Owner |
|---|---|
| Citadel AI Hub, PTU capacity, model catalogue | AI Platform team (Office of the Group CTO) |
| Architecture standards, Architecture Review Board (ARB) | Enterprise Architecture |
| AI security standards, SOC, red teaming | Group CISO — Cyber Defence |
| Data governance, Purview, Fabric / OneLake | Group Data Office (CDO) |
| Responsible AI, ISO/IEC 42001 | Responsible AI Office (under Group Risk) |
| Run and support of AI apps | Technology Operations (ServiceNow assignment groups) |

## Questionnaire answers

- architect#1 (partial): Every AI use case must map to one of four AI strategy pillars (customer excellence, employee productivity, risk and compliance intelligence, engineering acceleration) and is prioritised by the monthly AI Portfolio Board; which pillar and priority this application has is project-specific.
