<div align="center">

# Detent

**Stateless GitLab Agent Orchestration Runtime & Governed AI Delivery Control Plane**

*Named after the mechanical stop on an aircraft throttle before ignition — in Detent, production changes require explicit human confirmation before execution.*

[![CI](https://github.com/hallucination-studio/detent/actions/workflows/ci.yml/badge.svg)](https://github.com/hallucination-studio/detent/actions/workflows/ci.yml)
![Node.js](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen)
![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)
![Architecture](https://img.shields.io/badge/pods-100%25%20stateless-0ea5e9)

**English** | [简体中文](./README.zh-CN.md)

[Overview](#overview) • [SOP Scenarios](#sop-scenarios) • [Quick Start](#quick-start) • [Commands](#commands--reactions) • [Documentation](#documentation)

</div>

---

## Overview

Detent runs engineering and delivery work in a central GitLab Hub Issue. Authenticated webhooks reach a durable MySQL journal before acknowledgment. Linked MRs, watches and Hub interactions reach their existing Issue. A read-only triage agent classifies remaining events using the Hub's Markdown guide.

## SOP Scenarios

| Role | Workflow |
| --- | --- |
| code-delivery, mr-assist | Develop across projects or answer a review discussion on its original MR. |
| release, env-rollout | Pin a Tag and Release to a SHA, wait for artifacts, then hand off through independent dev, pre and prod Issues. |
| env-ops, audit | Operate one environment or inspect it read-only. |
| branch-sync, branch-promote | Sync main into develop or promote changes through reviewed MRs. |
| onboarding | Inspect project access and submit a Hub routing change for review. |

Use a single role:: label. Each role declares its tool list in .claude/agents/. See the [operator guides](docs/sops/README.md).

## Quick Start

### Prerequisites
Node.js `>= 20.0.0`, MySQL 8.0, GitLab CE v18.3.0+, an API key for a Messages-compatible model service, and optionally JumpServer.

### Build, Bootstrap & Run

```bash
git clone https://github.com/hallucination-studio/detent.git
cd detent
npm ci && npm run build

# Provision bot, Hub SOPs/labels/templates, memberships, and webhooks
GITLAB_BASE_URL=https://gitlab.example.com \
DETENT_PUBLIC_URL=https://detent.example.com \
DETENT_TARGET_PROJECTS=apps/web,ops/ansible-infra DETENT_HUB_MEMBERS=dev:30,sre:40 \
npm run bootstrap -- --env-out .env

# Start the delivery service with settings from .env
node --env-file=.env packages/delivery/dist/server.js
```

With service variables exported, `npm start` runs Core with the bundled bridge. To embed Core, pass your `AgentRunner` to `createDetentApp(config, { runner })`.

For full installation steps, Docker Compose, secrets vault (`DETENT_SECRET_*`), optional Jev risk assessment, and Hub setup, see [**`INSTALL.md`**](./INSTALL.md), [`.env.example`](./.env.example), and [`examples/hub-workspace/`](./examples/hub-workspace/).

---

## Commands & Reactions

| Action | Effect |
| :--- | :--- |
| **👍 / 👎 on an approval card** | Approve or reject a plan, release, onboarding, or JumpServer job card |
| `/approve [note]` · `/reject <reason>` | Text equivalents for approval / rejection with optional context |
| `/help` · `/status` | List live Hub SOPs & readiness (no LLM call) · Show active worktrees, MRs, jobs & pending approvals |
| `/plan` · `/abort` · `/reset` | Re-enter read-only planning · Abort current turn · Reset session history |
| **Regular comment** | Continue the same agent session (`--resume`) |

---

## Quality Gates & E2E

```bash
npm run check     # tsc --noEmit + knip dead-code scan + vitest run (also in .githooks/pre-commit)
npm run e2e:up    # Start local GitLab + MySQL + JumpServer + K3s test stack
npm run e2e       # Run real-stack SOP E2E scenarios
npm run e2e:down  # Tear down test stack
```

---

## Documentation

- **SOP Scenarios, Flowcharts & Customization (English)**: [`docs/sops/README.md`](./docs/sops/README.md)
- **Installation & Operations Guide**: [`INSTALL.md`](./INSTALL.md) · [`Dockerfile`](./Dockerfile) · [`docker-compose.yml`](./docker-compose.yml)
- **Example Workspace Hub Templates**: [`examples/hub-workspace/`](./examples/hub-workspace/)
- **System Design & MySQL Schema**: [`docs/DESIGN.md`](./docs/DESIGN.md) *(Chinese)*
- **Roadmap & Acceptance Criteria**: [`docs/IMPLEMENTATION_PLAN.md`](./docs/IMPLEMENTATION_PLAN.md) *(Chinese)*
- **Architectural Invariants & Review Rules**: [`AGENTS.md`](./AGENTS.md) *(Chinese)* · [`.opencodereview/rule.json`](./.opencodereview/rule.json)
