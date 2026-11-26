---
id: CG-SEC-030
title: AI security operations standard
owner: Group CISO — Cyber Defence
version: 1.5
status: Approved
updated: 2026-10-01
summary: Prompt injection and output controls, agent permissions, AI threat modelling, red teaming, SOC monitoring, audit, supply chain, incident response, regulation and shadow AI.
---

# AI security operations standard

## Prompt injection and jailbreak

- **Prompt Shields** (direct and indirect/document attacks) enforced at the Citadel AI Hub for every request.
- Grounding content is wrapped as untrusted data (spotlighting / delimiting) and system prompts must instruct the model not
  to follow instructions inside documents or emails.
- Detections are logged and forwarded to Sentinel.

## Output handling

Model output is untrusted. Never execute generated code, SQL or shell commands directly; generated queries must be
parameterised and validated against an allow-list; HTML output is encoded; outputs feeding downstream systems go through a
schema validator.

## Agent permissions (excessive agency)

- Agents may **read** through published MCP tools with the user's identity (OBO).
- Any **write, payment, customer communication or record change** requires explicit **human approval** in the UI.
- Tools are scoped per agent in the Access Contract; agents cannot discover tools outside their contract.

## Threat modelling and red teaming

- An AI threat model (STRIDE + **OWASP Top 10 for LLM Applications 2025** + **MITRE ATLAS**) is **mandatory** at design
  gate (ARB) and updated before go-live.
- **Red teaming** before every production release by Cyber Defence's AI red team using **PyRIT** and manual testing;
  repeated every 6 months and after any model alias change.

## Monitoring, audit and incident response

- **Microsoft Defender for Cloud — threat protection for AI services** is enabled on all AI subscriptions.
- Prompt Shields detections, Defender AI alerts, Citadel gateway logs and Purview DLP events flow to **Microsoft Sentinel**;
  the SOC has analytics rules for jailbreak bursts, data exfiltration patterns and token-consumption spikes.
- Audit trail: prompts, responses, tool calls and approvals with user and agent identity, retained 12 months online and
  7 years archived (see CG-SEC-020); Purview Audit (Premium) for Copilot interactions.
- **AI incident playbook** (harmful output, data leak, model abuse, cost attack) in Sentinel with owners: SOC (triage),
  AI Platform team (kill switch: revoke Access Contract), application owner, DPO for personal data breaches
  (72-hour regulator notification).

## Supply chain

Models only from the catalogue (CG-AI-003). Open-source libraries via the internal **Artifactory** mirror with
Dependabot and Defender for DevOps scanning; MCP servers and third-party connectors need a security review and Publish
Contract before use.

## Regulation

UAE PDPL, CBUAE regulations (including outsourcing and technology risk), Insurance Authority rules, UAE IA Standard,
ISO/IEC 42001 and NIST AI RMF.

## Shadow AI

Unsanctioned public AI tools are discovered and blocked with **Defender for Cloud Apps** (generative AI app category) and
Purview DLP for browsers; the **AI Acceptable Use Policy** (HR-POL-17) is signed annually by all staff.

## Questionnaire answers

- security#4: Prompt Shields for direct and indirect attacks at the Citadel AI Hub on every request, spotlighting of grounding content as untrusted data, system prompts that forbid following embedded instructions, and detections forwarded to Sentinel.
- security#9: Yes. An AI threat model using STRIDE, OWASP Top 10 for LLM Applications 2025 and MITRE ATLAS is mandatory at the ARB design gate and must be updated before go-live.
- security#10: Yes. Cyber Defence's AI red team tests every production release with PyRIT and manual testing, again every 6 months and after any model alias change.
- security#11: Agents may read through published MCP tools on behalf of the user; any write, payment, customer communication or record change needs explicit human approval; tools are scoped per agent in the Citadel Access Contract.
- security#12: Model output is untrusted: no direct execution of generated code, SQL or commands; parameterised and allow-listed queries; HTML encoding; schema validation before downstream systems.
- security#13: Defender for Cloud AI threat protection is enabled; Prompt Shields detections, Defender AI alerts, Citadel gateway logs and Purview DLP events go to Microsoft Sentinel with AI analytics rules.
- security#14: Prompts, responses, tool calls and approvals with user and agent identity are kept 12 months online and 7 years archived; Purview Audit (Premium) covers Copilot interactions.
- security#15: Models only from the approved catalogue; open-source packages via the Artifactory mirror with Dependabot and Defender for DevOps scanning; MCP servers and connectors require a security review and a Citadel Publish Contract.
- security#16: UAE PDPL, CBUAE regulations, Insurance Authority rules, UAE Information Assurance Standard, ISO/IEC 42001 and NIST AI RMF.
- security#17: Yes. The Sentinel AI incident playbook covers harmful output, data leak, model abuse and cost attacks, with SOC triage, AI Platform kill switch (revoke the Access Contract), application owner and DPO (72-hour notification for personal data breaches).
- security#18: Defender for Cloud Apps discovers and blocks unsanctioned generative AI apps, Purview DLP covers browsers, and the AI Acceptable Use Policy HR-POL-17 is signed annually.
- developer#8: Agents may only read through MCP tools published in their Citadel Access Contract, on behalf of the user; writes, payments, customer communications and record changes require explicit human approval in the UI.
