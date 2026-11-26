---
id: CG-GOV-050
title: AI governance, Responsible AI and value measurement
owner: Enterprise Architecture and Responsible AI Office
version: 1.4
status: Approved
updated: 2026-09-18
summary: Architecture Review Board gates and artefacts, Responsible AI impact assessment and sign-off, ISO/IEC 42001 controls and the AI value (KPI) framework.
---

# AI governance, Responsible AI and value measurement

## Architecture Review Board (ARB) gates

| Gate | When | Required artefacts |
|---|---|---|
| G0 Idea | Before funding | Use-case canvas, strategy pillar, AI Portfolio Board priority |
| G1 Design | Before build | Solution design with ADRs, AI threat model, Responsible AI impact assessment (draft), data sources and access reviews |
| G2 Go-live | Before production | Evaluation report, red-team report, final RAI assessment, transparency note, runbook, DPIA if personal data |
| G3 Run | 90 days after go-live | Value report against KPIs, incident review, cost per transaction |

ARB meets weekly; G1 and G2 decisions are recorded in the ServiceNow architecture register.

## Responsible AI

- The **Responsible AI impact assessment** (based on the Microsoft Responsible AI Standard impact assessment template) is
  started at G0, completed at G1 and finalised at G2.
- Sign-off: **Responsible AI Office** for all AI apps; plus the **Group Chief Risk Officer** for customer-facing or
  high-impact use cases (credit, claims decisions, pricing).
- ISO/IEC 42001 controls are mapped into the gates; the AI system inventory lives in ServiceNow.

## Value measurement

Every AI use case defines at G0 a **baseline** and targets for: adoption (weekly active users), time saved per task,
quality (for example first-contact resolution, error rate), cost per transaction and user satisfaction (CSAT). Telemetry
for these KPIs must be instrumented from day one (Application Insights custom events → Fabric KPI dashboard).

## Questionnaire answers

- architect#15: ARB gates G0 Idea, G1 Design (solution design with ADRs, AI threat model, draft RAI impact assessment, data access reviews), G2 Go-live (evaluation and red-team reports, final RAI assessment, transparency note, runbook, DPIA) and G3 Run (value, incidents, cost). ARB meets weekly.
- architect#16: The RAI impact assessment is started at G0, completed at G1 and finalised at G2; the Responsible AI Office signs off all AI apps and the Group Chief Risk Officer co-signs customer-facing or high-impact use cases; ISO/IEC 42001 controls are mapped into the gates.
- architect#18 (partial): The KPI framework requires a baseline and targets for adoption, time saved, quality, cost per transaction and CSAT, instrumented from day one into the Fabric KPI dashboard; the specific KPIs and targets for this application must be agreed.
